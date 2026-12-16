/* renderer/features/renderer-ide-git-status-store.js - the single source of
 * truth for git status in the Workspace IDE. Wraps the thin workspace-git
 * client, caches the last getStatus() result, and derives the per-file
 * decoration map + folder roll-ups the tree reads, the branch/dirty-count the
 * statusbar reads, and the grouped file list the Source Control panel reads.
 *
 * Refresh is debounced and throttled (coalesces bursts from save/watch/activate,
 * at most one run per minIntervalMs) with an immediate refreshNow() after
 * mutations. A failed read keeps the previous snapshot (bounded retry). A single in-flight fetch is tracked
 * so an overlapping request re-runs exactly once afterwards - a stale snapshot
 * never overwrites a fresher one. Subscribers are notified only when the
 * derived state actually changes, so the tree/statusbar/panel don't churn. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeGitStatusStore = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function noop() {}

  // Worst-wins precedence for folder roll-ups: a directory shows the most
  // urgent state among its descendants.
  const STATE_RANK = {
    conflicted: 5,
    deleted: 4,
    modified: 3,
    renamed: 3,
    copied: 3,
    added: 2,
    untracked: 1,
  };

  function parentDirsOf(path) {
    const segments = String(path || '').split('/').filter(Boolean);
    const dirs = [];
    let prefix = '';
    // Stop before the last segment (the file itself).
    for (let index = 0; index < segments.length - 1; index += 1) {
      prefix = prefix ? `${prefix}/${segments[index]}` : segments[index];
      dirs.push(prefix);
    }
    return dirs;
  }

  // A file has a working-tree change the dev still needs to deal with when its
  // worktree column is non-space (modified-on-disk, deleted, or '?' untracked).
  // Index-only changes ('M ' = fully staged) are "ready", not "dirty".
  function hasWorktreeChange(file) {
    const worktree = String(file && file.worktree || '');
    return worktree !== '' && worktree !== ' ';
  }

  // UIUX-032: "bound the render" - a pathological dirty tree (an accidentally
  // untracked build directory, a huge merge) must not hand the Source Control
  // panel an unbounded array to paint into DOM rows one-for-one. This caps only
  // the PANEL-facing view (files/dirtyCount/byPath/folderRollup stay full-
  // fidelity for the tree decorations and statusbar count, which must stay
  // correct for every file, not just the first N rendered).
  const MAX_PANEL_FILES = 500;

  function emptySnapshot(extra) {
    return Object.assign({
      available: false,
      isRepo: false,
      unborn: false,
      branch: '',
      detached: false,
      ahead: 0,
      behind: 0,
      // '' | 'merge' | 'rebase' | 'cherry-pick' | 'revert' (getStatus's state-file read).
      operation: '',
      files: [],
      panelFiles: [],
      panelFilesOmitted: 0,
      byPath: new Map(),
      folderRollup: new Map(),
      dirtyCount: 0,
      stagedCount: 0,
      // Every changed file, staged or not: the Git tab badge (a fully staged
      // tree has dirtyCount 0 but still has work waiting to be committed).
      uncommittedCount: 0,
      // The panel says "Checking…" before the first status and explains a refusal.
      loading: false,
      loadedOnce: true,
      errorReason: '',
      errorMessage: '',
      // getStatus's own 8MB execFile-buffer truncation (workspace-git-
      // service.js) - surfaced here (not silently dropped) so the panel can
      // tell the user the status it is rendering may be partial.
      truncated: false,
      droppedBytes: 0,
    }, extra || {});
  }

  function buildSnapshot(result) {
    if (!result || result.available !== true) {
      return emptySnapshot();
    }
    if (result.isRepo !== true) {
      return emptySnapshot({ available: true });
    }
    const files = Array.isArray(result.files) ? result.files.filter((file) => file && file.path) : [];
    const byPath = new Map();
    const folderRollup = new Map();
    let dirtyCount = 0;
    for (const file of files) {
      byPath.set(file.path, file.state || 'modified');
      if (hasWorktreeChange(file)) {
        dirtyCount += 1;
      }
      const rank = STATE_RANK[file.state] || 0;
      for (const dir of parentDirsOf(file.path)) {
        const current = folderRollup.get(dir);
        if (!current || (STATE_RANK[current] || 0) < rank) {
          folderRollup.set(dir, file.state || 'modified');
        }
      }
    }
    const summary = result.summary || {};
    // UIUX-032: staged files ("Ready to commit") are ALWAYS shown in full -
    // that's what the user is about to commit, and hiding part of it would be
    // actively harmful. Only the (usually much larger, and lower-stakes)
    // unstaged "Changed" group is capped against the remaining budget.
    const staged = files.filter((file) => file.staged);
    const unstaged = files.filter((file) => !file.staged);
    const unstagedBudget = Math.max(0, MAX_PANEL_FILES - staged.length);
    const panelFiles = staged.concat(unstaged.slice(0, unstagedBudget));
    return {
      available: true,
      isRepo: true,
      unborn: result.unborn === true,
      branch: String(result.branch || ''),
      detached: result.detached === true,
      ahead: Number(result.ahead) || 0,
      behind: Number(result.behind) || 0,
      operation: typeof result.operation === 'string' ? result.operation : '',
      files,
      panelFiles,
      panelFilesOmitted: Math.max(0, files.length - panelFiles.length),
      byPath,
      folderRollup,
      dirtyCount,
      stagedCount: Number(summary.staged_count) || 0,
      uncommittedCount: files.length,
      truncated: result.truncated === true,
      droppedBytes: Math.max(0, Number(result.droppedBytes) || 0),
      loading: false,
      loadedOnce: true,
      errorReason: '',
      errorMessage: '',
    };
  }

  // One line of the backend's (already masked) message for a state card.
  function oneLine(value) {
    const text = String(value || '').replace(/\s+/g, ' ').trim();
    return text.length > 240 ? `${text.slice(0, 237)}...` : text;
  }

  // A refusal that a retry will not change: shown at once, never retried.
  const PERMANENT_REASONS = new Set(['not_repo_toplevel', 'config_unverified']);

  function errorSnapshot(reason, result) {
    return emptySnapshot({ available: true, errorReason: reason, errorMessage: oneLine(result && result.message) });
  }

  // A getStatus that RAN but failed ({ ok:false } from the service's
  // _execFailure / the client's callFailed, or a thrown bridge call) says
  // nothing about the working tree. Publishing it would read as "working tree
  // is clean" (and skip the branch switcher's dirty guard), so it is
  // transient: the previous snapshot stays and a bounded retry follows.
  function isTransientFailure(result) {
    return result === undefined
      || (Boolean(result) && result.ok === false && result.available === true && result.isRepo === true
        && !PERMANENT_REASONS.has(result.reason));
  }
  const MAX_TRANSIENT_RETRIES = 3;

  // Cheap change signature so notify only fires on a real state change.
  function signatureOf(snapshot) {
    const rows = snapshot.files
      .map((file) => `${file.path}:${file.index || ''}${file.worktree || ''}:${file.state || ''}:${file.staged ? 1 : 0}`)
      .join('|');
    const summary = [
      snapshot.available ? 1 : 0, snapshot.isRepo ? 1 : 0, snapshot.unborn ? 1 : 0,
      snapshot.branch, snapshot.detached ? 1 : 0, snapshot.ahead, snapshot.behind, snapshot.operation,
      snapshot.dirtyCount, snapshot.stagedCount, snapshot.uncommittedCount, snapshot.panelFilesOmitted,
      snapshot.truncated ? 1 : 0, snapshot.droppedBytes,
      snapshot.loading ? 1 : 0, snapshot.loadedOnce ? 1 : 0, snapshot.errorReason, snapshot.errorMessage,
    ].join('/');
    return `${summary}/${rows}`;
  }

  function createIdeGitStatusStore(deps) {
    const options = deps || {};
    const client = options.client || null;
    const appendClientLog = typeof options.appendClientLog === 'function' ? options.appendClientLog : noop;
    const debounceMs = Number.isFinite(options.debounceMs) ? Number(options.debounceMs) : 120;
    // Watcher-driven refresh() runs at most once per minIntervalMs (leading +
    // trailing): a build streams fs batches back-to-back, and a pure trailing
    // debounce re-ran getStatus after every one of them.
    const minIntervalMs = Number.isFinite(options.minIntervalMs) ? Number(options.minIntervalMs) : 1000;
    const now = typeof options.now === 'function' ? options.now : () => Date.now();
    const setTimeoutFn = typeof options.setTimeoutFn === 'function'
      ? options.setTimeoutFn
      : (typeof setTimeout === 'function' ? setTimeout : null);
    const clearTimeoutFn = typeof options.clearTimeoutFn === 'function'
      ? options.clearTimeoutFn
      : (typeof clearTimeout === 'function' ? clearTimeout : null);

    let snapshot = emptySnapshot({ loading: true, loadedOnce: false });
    let signature = signatureOf(snapshot);
    const subscribers = new Set();
    let pending = null;
    let dirtyAgain = false;
    let timer = null;
    let disposed = false;
    let refreshHoldCount = 0;
    let refreshBarrier = 0;
    let lastRunAt = -Infinity;
    let eagerSettledAt = -Infinity;
    let transientRetries = 0;

    function cancelTimer() {
      if (timer && clearTimeoutFn) clearTimeoutFn(timer);
      timer = null;
    }

    function notify() {
      for (const fn of [...subscribers]) {
        try {
          fn(snapshot);
        } catch (error) {
          appendClientLog('WARN', 'ide.git_store_subscriber_failed', {
            message: String((error && error.message) || error || ''),
          });
        }
      }
    }

    function applyResult(result) {
      const reason = result && result.ok === false && result.available === true ? result.reason : '';
      applySnapshot(PERMANENT_REASONS.has(reason) ? errorSnapshot(reason, result) : buildSnapshot(result));
    }

    // Retries spent: a prior list stays (never pretend the tree is clean) with
    // a refresh-failed mark; with none, the panel says status could not be read.
    function applyExhausted(result) {
      const message = oneLine(result && result.message);
      applySnapshot(snapshot.isRepo === true
        ? Object.assign({}, snapshot, { loading: false, loadedOnce: true, errorReason: 'status_failed', errorMessage: message })
        : emptySnapshot({ available: true, errorReason: 'status_failed', errorMessage: message }));
    }

    function applySnapshot(next) {
      const nextSignature = signatureOf(next);
      snapshot = next;
      if (nextSignature !== signature) {
        signature = nextSignature;
        notify();
      }
    }

    async function run() {
      if (disposed) {
        return undefined;
      }
      if (refreshHoldCount > 0) {
        dirtyAgain = true;
        return pending || undefined;
      }
      if (pending) {
        dirtyAgain = true;
        return pending;
      }
      pending = (async () => {
        do {
          dirtyAgain = false;
          const barrier = refreshBarrier;
          lastRunAt = now();
          let result;
          try {
            result = client ? await client.getStatus({}) : null;
          } catch (error) {
            result = undefined;
            appendClientLog('WARN', 'ide.git_status_failed', {
              message: String((error && error.message) || error || ''),
            });
          }
          if (disposed) break;
          if (refreshHoldCount !== 0 || barrier !== refreshBarrier) {
            dirtyAgain = true;
          } else if (!isTransientFailure(result)) {
            transientRetries = 0;
            applyResult(result);
          } else if (transientRetries < MAX_TRANSIENT_RETRIES) {
            transientRetries += 1;
            refresh();
          } else {
            // Budget spent: stop polling, but the next triggered refresh
            // (watcher, mutation) gets its own bounded retries.
            transientRetries = 0;
            applyExhausted(result);
          }
        } while (dirtyAgain && !disposed && refreshHoldCount === 0);
      })().finally(() => {
        pending = null;
      });
      return pending;
    }

    // Debounced + throttled: a pending timer is never pushed back (so a
    // continuous event stream cannot starve the refresh), and the next run
    // waits out minIntervalMs since the last one. unlessRefreshedWithinMs
    // skips the request when an eager refreshNow() (the app's own mutation)
    // settled that recently - the git-meta echo of that same mutation.
    function refresh(opts) {
      if (disposed || !setTimeoutFn) {
        return;
      }
      const quietMs = Number(opts && opts.unlessRefreshedWithinMs) || 0;
      if (quietMs > 0 && now() - eagerSettledAt < quietMs) {
        return;
      }
      if (refreshHoldCount > 0) {
        dirtyAgain = true;
        return;
      }
      if (timer) {
        return;
      }
      const delay = Math.max(debounceMs, lastRunAt + minIntervalMs - now());
      timer = setTimeoutFn(() => {
        timer = null;
        run();
      }, delay);
    }

    function refreshNow() {
      if (refreshHoldCount > 0) {
        dirtyAgain = true;
        return pending || Promise.resolve();
      }
      cancelTimer();
      return Promise.resolve(run()).then(() => {
        eagerSettledAt = now();
      });
    }

    async function runMutation(method, payload, { refreshAfter = true } = {}) {
      const result = client && typeof client[method] === 'function'
        ? await client[method](payload)
        : { ok: false, available: false, op: method, reason: 'bridge_unavailable' };
      if (refreshAfter) await refreshNow();
      return result;
    }

    // Root switch (JCA-002): synchronously install the empty snapshot so no
    // consumer (tree decorations, statusbar, Source Control rows) can render
    // or act on the previous root's repository truth, invalidate any in-flight
    // or debounced refresh via the barrier, then pull status for the committed
    // root. An in-flight getStatus result from the old root is discarded by
    // the barrier check inside run().
    function resetForRoot() {
      if (disposed) {
        return Promise.resolve();
      }
      refreshBarrier += 1;
      cancelTimer();
      dirtyAgain = false;
      transientRetries = 0;
      applySnapshot(emptySnapshot({ loading: true, loadedOnce: false }));
      return refreshNow();
    }

    function beginRefreshHold() {
      refreshHoldCount += 1;
      refreshBarrier += 1;
      cancelTimer();
      let released = false;
      return async () => {
        if (released) return undefined;
        released = true;
        refreshHoldCount = Math.max(0, refreshHoldCount - 1);
        if (refreshHoldCount > 0 || disposed) return undefined;
        dirtyAgain = false;
        return refreshNow();
      };
    }

    return {
      refresh,
      refreshNow,
      resetForRoot,
      beginRefreshHold,
      subscribe(fn) {
        if (typeof fn !== 'function') {
          return noop;
        }
        subscribers.add(fn);
        return () => subscribers.delete(fn);
      },
      getSnapshot: () => snapshot,
      getBranch: () => snapshot.branch,
      getDirtyCount: () => snapshot.dirtyCount,
      getUncommittedCount: () => snapshot.uncommittedCount,
      isAvailable: () => snapshot.available,
      isRepo: () => snapshot.isRepo,
      getDecoration: (relPath) => snapshot.byPath.get(relPath) || null,
      getFolderRollup: (relPath) => snapshot.folderRollup.get(relPath) || null,
      stage: (payload) => runMutation('stage', payload),
      unstage: (payload) => runMutation('unstage', payload),
      commit: (payload) => runMutation('commit', payload),
      discardFile: (payload, options2) => runMutation('discardFile', payload, options2),
      resolveDelete: (payload) => runMutation('resolveDelete', payload),
      getFileAtHead: (payload) => runMutation('getFileAtHead', payload, { refreshAfter: false }),
      dispose() {
        disposed = true;
        cancelTimer();
        subscribers.clear();
      },
    };
  }

  return {
    createIdeGitStatusStore,
    buildSnapshot,
    // The ancestor walk ('a/b/c.js' -> ['a', 'a/b']), shared with the tree badges.
    parentDirsOf,
    STATE_RANK,
  };
});
