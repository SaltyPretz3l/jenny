/* renderer/features/renderer-ide-commit-history.js - the friendly, read-only
 * commit History view folded into the Source Control panel. Renders recent commits as
 * readable cards - subject / author / relative time ("3 hours ago") / short
 * hash - from workspaceGit.getLog. Beginner-friendly: no git jargon, no
 * mutations.
 *
 * DETERMINISTIC ONLY: relative-time + card formatting are pure functions; there
 * are NO model calls anywhere (commits are never summarized/narrated by a
 * model). The pure helpers are exported for unit tests.
 *
 * Mirrors the panel's delegation pattern: the controller owns no part of this -
 * the Source Control panel constructs it, embeds a [data-ide-scm-history]
 * container in its markup, paints cached state into the fresh container after
 * each panel re-render, and re-pulls the log on git changes. The collapsible
 * "History" header toggle + Retry route through the panel's existing
 * data-ide-scm-action click delegation (history-toggle / history-retry). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../shared/async-fence'));
    return;
  }
  root.rendererIdeCommitHistory = factory(root.rendererAsyncFence);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (asyncFence) {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };
  function noop() {}

  const SECOND = 1000;
  const MINUTE = 60 * SECOND;
  const HOUR = 60 * MINUTE;
  const DAY = 24 * HOUR;
  const MONTH = 30 * DAY;
  const YEAR = 365 * DAY;

  // Largest-unit-first ladder. Weeks are intentionally omitted (days roll
  // straight into months) to keep the phrasing simple for non-experts.
  const RELATIVE_UNITS = [
    [YEAR, (count) => jtn('ide.commitHistory.yearsAgo', count, { count }, '{count} year ago', '{count} years ago')],
    [MONTH, (count) => jtn('ide.commitHistory.monthsAgo', count, { count }, '{count} month ago', '{count} months ago')],
    [DAY, (count) => jtn('ide.commitHistory.daysAgo', count, { count }, '{count} day ago', '{count} days ago')],
    [HOUR, (count) => jtn('ide.commitHistory.hoursAgo', count, { count }, '{count} hour ago', '{count} hours ago')],
    [MINUTE, (count) => jtn('ide.commitHistory.minutesAgo', count, { count }, '{count} minute ago', '{count} minutes ago')],
  ];

  const DEFAULT_LIMIT = 20;
  // Spec C8: "Show 20 more" grows the page up to this many commits.
  const MAX_LOG_LIMIT = 200;
  // Row 82 G1: file lists of expanded cards, cached per commit (FIFO).
  const MAX_CACHED_FILE_LISTS = 20;
  const MAX_LISTED_FILES = 300;

  // The shared leading chevron (inventory-disclosure.css); it turns with .is-open.
  const chevronMarkup = (open) => `<span class="inv-disclosure-chevron${open ? ' is-open' : ''}" aria-hidden="true"></span>`;

  const defaultEscapeHtml = (globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  function firstLine(value) {
    return String(value == null ? '' : value).split('\n')[0].trim();
  }

  function shortHashOf(commit) {
    const short = String((commit && commit.shortSha) || '').trim();
    if (short) {
      return short;
    }
    const full = String((commit && commit.sha) || '').trim();
    return full ? full.slice(0, 7) : '';
  }

  // Pure: ISO date -> "just now" / "5 minutes ago" / "3 hours ago" / "2 days
  // ago" / "1 month ago" / "2 years ago". nowMs is injectable for deterministic
  // tests; production passes the current clock. A future-dated commit (clock
  // skew) clamps to "just now" rather than a negative span.
  function formatRelativeTime(dateISO, nowMs) {
    const then = Date.parse(String(dateISO || ''));
    if (!Number.isFinite(then)) {
      return '';
    }
    const now = Number.isFinite(nowMs) ? Number(nowMs) : Date.now();
    let diff = now - then;
    if (diff < 0) {
      diff = 0;
    }
    if (diff < MINUTE) {
      return jt('ide.commitHistory.justNow', 'just now');
    }
    for (let i = 0; i < RELATIVE_UNITS.length; i += 1) {
      const span = RELATIVE_UNITS[i][0];
      if (diff >= span) {
        const count = Math.floor(diff / span);
        const format = RELATIVE_UNITS[i][1];
        return format(count);
      }
    }
    return jt('ide.commitHistory.justNow', 'just now');
  }

  // Best-effort absolute timestamp for the card's hover tooltip. Locale/timezone
  // dependent on purpose (it's a human hint, never asserted); falls back to the
  // raw ISO string if Date formatting throws.
  // One formatter per locale tag (F12): toLocaleString builds a new one per call.
  const exactFormatters = new Map();
  function formatExactTime(dateISO) {
    const then = Date.parse(String(dateISO || ''));
    if (!Number.isFinite(then)) {
      return '';
    }
    try {
      const tag = globalThis.jennyI18n?.tag?.() || '';
      if (!exactFormatters.has(tag)) {
        exactFormatters.set(tag, new Intl.DateTimeFormat(tag || undefined, { dateStyle: 'short', timeStyle: 'medium' }));
      }
      return exactFormatters.get(tag).format(then);
    } catch (_error) {
      return String(dateISO || '');
    }
  }

  // Pure: a raw getLog commit -> the display model a card renders. Empty/odd
  // fields degrade to friendly placeholders rather than blanks.
  function toCardModel(commit, nowMs) {
    const c = commit || {};
    const dateISO = String(c.dateISO || '');
    return {
        subject: firstLine(c.subject) || jt('ide.commitHistory.noCommitMessage', '(no commit message)'),
        author: String(c.author || '').trim() || jt('ide.commitHistory.unknownAuthor', 'Unknown author'),
      shortHash: shortHashOf(c),
      // Full SHA (when present) is the unambiguous ref passed to getCommitDiff;
      // shortHash is the fallback (git resolves abbreviated hashes too).
      sha: String(c.sha || '').trim(),
      dateISO,
      relativeTime: formatRelativeTime(dateISO, nowMs),
      exactTime: formatExactTime(dateISO),
      isMerge: c.isMerge === true,
    };
  }

  function toCardModels(commits, nowMs) {
    return (Array.isArray(commits) ? commits : []).map((commit) => toCardModel(commit, nowMs));
  }

  function createIdeCommitHistory(deps) {
    const options = deps || {};
    const disposalFence = asyncFence.createDisposalFence();
    const refreshGate = asyncFence.createGenerationGate();
    const onGetLog = typeof options.onGetLog === 'function' ? options.onGetLog : null;
    // Optional: open a commit's read-only diff tab. When wired the cards become
    // clickable; absent -> the cards render as static (read-only) cards.
    const onGetCommitDiff = typeof options.onGetCommitDiff === 'function' ? options.onGetCommitDiff : null;
    // Row 82 G1 (all optional): a card expands to the commit's files instead of
    // opening the whole-commit text diff; a file opens its own Monaco diff tab.
    const onGetCommitFiles = typeof options.onGetCommitFiles === 'function' ? options.onGetCommitFiles : null;
    const onOpenCommitFile = typeof options.onOpenCommitFile === 'function' ? options.onOpenCommitFile : null;
    const onCopyText = typeof options.onCopyText === 'function' ? options.onCopyText : null;
    // The panel's file-row inner markup (badge, name, folder), fed a name-status entry.
    const fileRowInner = typeof options.fileRowInner === 'function' ? options.fileRowInner : null;
    const filesGate = asyncFence.createGenerationGate();
    const fileLists = new Map(); // sha -> { files, truncated } | { error: true } | { loading: true }
    let expandedRef = '';
    const getMount = typeof options.getMount === 'function' ? options.getMount : () => null;
    const escapeHtml = typeof options.escapeHtml === 'function' ? options.escapeHtml : defaultEscapeHtml;
    const actionButton = typeof options.actionButton === 'function' ? options.actionButton : null;
    const appendClientLog = typeof options.appendClientLog === 'function' ? options.appendClientLog : noop;
    const nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();
    const limit = Number.isFinite(options.limit) && options.limit > 0
      ? Math.floor(options.limit)
      : DEFAULT_LIMIT;
    let currentLimit = limit;
    let filesVersion = 0; // bumped when an expanded card's file list lands
    let memo = null; // F12: the last [key, markup], so an unchanged render skips toCardModels

    // commits === null means "never loaded"; an array (possibly empty) means a
    // result has landed. `silenced` is set for any no-repo degrade shape
    // (unavailable / not-a-repo) so the History renders nothing - the panel
    // already explains those states.
    let commits = null;
    let silenced = false;
    let loadError = false;
    let loading = false;
    let expanded = true;
    // Single-in-flight coalescing (mirrors the git status store): an overlapping
    // refresh request re-runs exactly once afterwards, so a burst of panel
    // re-renders collapses into at most one trailing fetch.
    let inFlight = null;
    let refreshAgain = false;
    // Set when HEAD moved while the panel was hidden: the cached cards stay
    // visible, but the next ensureLoaded() re-pulls the log.
    let stale = false;

    function applyLogResult(result) {
      if (!result || result.available === false || result.isRepo === false) {
        silenced = true;
        loadError = false;
        commits = [];
        return;
      }
      silenced = false;
      if (result.ok === true && Array.isArray(result.commits)) {
        commits = result.commits.slice(0, currentLimit);
        loadError = false;
        return;
      }
      // A degraded { ok:false } (exec failure / validation). Keep the last good
      // list if we have one (transient hiccup); only surface an error when we
      // have nothing to show.
      if (commits && commits.length) {
        return;
      }
      loadError = true;
      commits = [];
    }

    // A full page may have older commits behind it (spec C8).
    const hasMore = () => Array.isArray(commits) && commits.length > 0 && commits.length === currentLimit && currentLimit < MAX_LOG_LIMIT;

    function headerMarkup() {
      const count = Array.isArray(commits) ? commits.length : 0;
      const label = jt('ide.commitHistory.historyCount', 'History{count}', { count: count ? ` (${count}${hasMore() ? '+' : ''})` : '' });
      if (!actionButton) {
        return `<div class="ide-scm-history-head"><span class="ide-scm-history-title">${escapeHtml(label)}</span></div>`;
      }
      const toggle = actionButton({
        plain: true,
        className: 'ide-scm-history-toggle',
        ariaExpanded: expanded ? 'true' : 'false',
        ariaLabel: jt('ide.commitHistory.toggleLabel', 'Toggle commit history'),
        title: expanded ? jt('ide.commitHistory.hide', 'Hide recent commits') : jt('ide.commitHistory.show', 'Show recent commits'),
        dataset: { 'ide-scm-action': 'history-toggle' },
        trustedHtml: chevronMarkup(expanded)
          + `<span class="ide-scm-history-title">${escapeHtml(label)}</span>`,
      });
      return `<div class="ide-scm-history-head">${toggle}</div>`;
    }

    function cardMarkup(modelEntry) {
      const mergeTag = modelEntry.isMerge
        ? '<span class="ide-scm-card-merge" title="' + escapeHtml(jt('ide.commitHistory.mergeCommitTitle', 'Merge commit')) + '">merge</span>'
        : '';
      const hash = modelEntry.shortHash
        ? `<span class="ide-scm-card-hash" title="${escapeHtml(jt('ide.commitHistory.commitHash', 'Commit {hash}', { hash: modelEntry.shortHash }))}">${escapeHtml(modelEntry.shortHash)}</span>`
        : '';
      // Clickable only when both a diff opener is wired and we have a ref to
      // pass; the panel's click delegation routes the data-ide-scm-action.
      const ref = String(modelEntry.sha || modelEntry.shortHash || '').trim();
      const expandable = Boolean(onGetCommitFiles && fileRowInner && ref);
      const clickable = (onGetCommitDiff || expandable) && ref;
      const expanded = expandable && expandedRef === ref;
      const cardAttrs = clickable
        ? ` class="ide-scm-card ide-scm-card--flat ide-scm-card--clickable${expanded ? ' ide-scm-card--expanded' : ''}" role="button" tabindex="0"`
          + ` data-ide-scm-action="history-open" data-ide-scm-hash="${escapeHtml(ref)}"`
          + (expandable ? ` aria-expanded="${expanded ? 'true' : 'false'}"` : '')
          + ` aria-label="${escapeHtml(expandable
            ? jt('ide.commitHistory.showCommitFiles', 'Show the files changed in commit {ref}', { ref: modelEntry.shortHash || ref })
            : jt('ide.commitHistory.viewCommit', 'View changes in commit {ref}', { ref: modelEntry.shortHash || ref }))}"`
        : ' class="ide-scm-card"';
      const chevron = expandable ? chevronMarkup(expanded) : '';
      const card = cardBody(cardAttrs, modelEntry, mergeTag, hash, chevron);
      return expandable ? `<div class="ide-scm-card-wrap">${card}${expanded ? filesMarkup(ref) : ''}</div>` : card;
    }

    function cardBody(cardAttrs, modelEntry, mergeTag, hash, chevron) {
      return `<div${cardAttrs}>`
        + `<div class="ide-scm-card-top">${chevron}<div class="ide-scm-card-subject" title="${escapeHtml(modelEntry.subject)}">${escapeHtml(modelEntry.subject)}</div></div>`
        + '<div class="ide-scm-card-meta">'
        + `<span class="ide-scm-card-author">${escapeHtml(modelEntry.author)}</span>`
        + '<span class="ide-scm-card-dot" aria-hidden="true">·</span>'
        + `<span class="ide-scm-card-time" title="${escapeHtml(modelEntry.exactTime)}">${escapeHtml(modelEntry.relativeTime)}</span>`
        + mergeTag
        + hash
        + '</div>'
        + '</div>';
    }

    function fileRowMarkup(ref, entry, index) {
      const path = String(entry.path || '');
      return actionButton({
        plain: true,
        className: 'ide-scm-file ide-scm-card-file',
        title: entry.origPath ? `${entry.origPath} → ${path}` : path,
        dataset: { 'ide-scm-action': 'history-file', 'ide-scm-hash': ref, 'ide-scm-file-index': String(index) },
        trustedHtml: fileRowInner(entry),
      });
    }

    function filesMarkup(ref) {
      const list = fileLists.get(ref);
      let body;
      if (!list || list.loading) {
        body = `<div class="ide-scm-history-loading">${escapeHtml(jt('ide.commitHistory.loadingFiles', 'Loading files…'))}</div>`;
      } else if (list.error) {
        body = `<div class="ide-scm-history-error" role="status">${escapeHtml(jt('ide.commitHistory.filesFailed', 'Couldn’t load the files in this commit.'))}</div>`;
      } else if (!list.files.length) {
        body = `<div class="ide-scm-history-empty">${escapeHtml(jt('ide.commitHistory.noFiles', 'No file changes (an empty or merge commit).'))}</div>`;
      } else {
        body = list.files.map((entry, index) => fileRowMarkup(ref, entry, index)).join('')
          + (list.truncated ? `<div class="ide-scm-history-empty">${escapeHtml(jt('ide.commitHistory.moreFiles', 'More files are not listed. View the full diff to see them.'))}</div>` : '');
      }
      const footer = (onGetCommitDiff ? actionButton({
        plain: true, className: 'ide-scm-action', label: jt('ide.commitHistory.viewFullDiff', 'View full diff'),
        dataset: { 'ide-scm-action': 'history-commit-diff', 'ide-scm-hash': ref },
      }) : '') + (onCopyText ? actionButton({
        plain: true, className: 'ide-scm-action', label: jt('ide.commitHistory.copyHash', 'Copy hash'),
        title: jt('ide.commitHistory.copyHashTitle', 'Copy the full commit hash'),
        dataset: { 'ide-scm-action': 'history-copy-hash', 'ide-scm-hash': ref },
      }) : '');
      return `<div class="ide-scm-card-files" role="group" aria-label="${escapeHtml(jt('ide.commitHistory.filesLabel', 'Files in this commit'))}">${body}`
        + (footer ? `<div class="ide-scm-card-files-actions">${footer}</div>` : '') + '</div>';
    }

    async function loadFiles(ref) {
      if (fileLists.has(ref) && !fileLists.get(ref).error) return;
      const token = filesGate.capture();
      fileLists.set(ref, { loading: true });
      filesVersion += 1;
      let result = null;
      try {
        result = await onGetCommitFiles(ref);
      } catch (error) {
        appendClientLog('WARN', 'ide.scm_history_files_failed', { message: String((error && error.message) || error || '').slice(0, 200) });
      }
      if (disposalFence.isDisposed() || !filesGate.isCurrent(token)) return;
      fileLists.set(ref, result && result.ok === true && Array.isArray(result.files)
        ? { files: result.files.slice(0, MAX_LISTED_FILES), truncated: result.truncated === true || result.files.length > MAX_LISTED_FILES }
        : { error: true });
      while (fileLists.size > MAX_CACHED_FILE_LISTS) fileLists.delete(fileLists.keys().next().value);
      filesVersion += 1;
      render();
    }

    function toggleExpanded(ref) {
      expandedRef = expandedRef === ref ? '' : ref;
      render();
      return expandedRef ? loadFiles(expandedRef) : Promise.resolve();
    }

    // Every history-* click (the panel delegates them here). Returns true when handled.
    function handleAction(action, actionEl) {
      const ref = String(actionEl?.dataset?.ideScmHash || '');
      if (action === 'history-toggle') { toggle(); return true; }
      if (action === 'history-retry') { refresh(); return true; }
      if (action === 'history-more') { showMore(); return true; }
      if (action === 'history-open') { openCommit(ref); return true; }
      if (action === 'history-file') {
        const entry = fileLists.get(ref)?.files?.[Number(actionEl.dataset.ideScmFileIndex)];
        if (entry && onOpenCommitFile) onOpenCommitFile({ hash: ref, path: entry.path, origPath: entry.origPath, status: entry.status });
        return true;
      }
      if (action === 'history-commit-diff') {
        if (ref && onGetCommitDiff) onGetCommitDiff({ hash: ref });
        return true;
      }
      if (action === 'history-copy-hash') {
        if (ref && onCopyText) onCopyText(ref);
        return true;
      }
      return false;
    }

    function cardsMarkup() {
      const models = toCardModels(commits, nowFn());
      const more = hasMore() && actionButton ? actionButton({
        plain: true, className: 'ide-scm-history-more', label: jt('ide.commitHistory.showMore', 'Show {count} more', { count: DEFAULT_LIMIT }),
        dataset: { 'ide-scm-action': 'history-more' },
      }) : '';
      return `<div class="ide-scm-history-list ide-scm-history-list--flat">${models.map(cardMarkup).join('')}</div>${more}`;
    }

    function showMore() {
      if (!hasMore()) return Promise.resolve();
      currentLimit = Math.min(MAX_LOG_LIMIT, currentLimit + DEFAULT_LIMIT);
      return refresh();
    }

    function errorMarkup() {
      const retry = actionButton
        ? actionButton({
          variant: 'secondary',
          size: 'sm',
          className: 'ide-scm-history-retry',
          dataset: { 'ide-scm-action': 'history-retry' },
          label: jt('ide.commitHistory.tryAgain', 'Try again'),
        })
        : '';
      return '<div class="ide-scm-history-error" role="status">' + escapeHtml(jt('ide.commitHistory.loadFailed', 'Couldn’t load recent commits.')) + '</div>' + retry;
    }

    function buildMarkup() {
      // No repo -> stay silent; the panel itself already explains the state.
      if (silenced) {
        return '';
      }
      if (commits === null) {
        return loading ? '<div class="ide-scm-history-loading">' + escapeHtml(jt('ide.commitHistory.loading', 'Loading recent commits…')) + '</div>' : '';
      }
      const header = headerMarkup();
      if (!expanded) {
        return header;
      }
      if (loadError && commits.length === 0) {
        return header + errorMarkup();
      }
      if (commits.length === 0) {
        return header + '<div class="ide-scm-history-empty">' + escapeHtml(jt('ide.commitHistory.empty', 'No commits yet.')) + '</div>';
      }
      return header + cardsMarkup();
    }

    function render() {
      if (disposalFence.isDisposed()) {
        return;
      }
      const mount = getMount();
      if (!mount) {
        return;
      }
      // F12: the panel re-renders often (staging, Amend, hints); skip the card
      // models when nothing History shows has changed (relative times by the minute).
      const key = [commits, expandedRef, expanded, loading, loadError, silenced, filesVersion, currentLimit,
        Math.floor(nowFn() / MINUTE), globalThis.jennyI18n?.tag?.() || ''];
      if (!memo || key.some((value, index) => !Object.is(value, memo[0][index]))) memo = [key, buildMarkup()];
      const markup = memo[1];
      if (mount.__jennyScmHistoryMarkup === markup) {
        return;
      }
      mount.innerHTML = markup;
      mount.__jennyScmHistoryMarkup = markup;
    }

    function refresh() {
      if (!onGetLog || disposalFence.isDisposed()) {
        return Promise.resolve();
      }
      // Show the loading line only on the very first load; later refreshes keep
      // the current cards visible (no flash) and swap in place when they land.
      if (commits === null && !loading) {
        loading = true;
        render();
      }
      // Single-in-flight: a refresh requested while one is running re-runs once
      // more after it settles (mirrors the git status store). The loop - rather
      // than a recursive call - keeps the RETURNED promise pending until every
      // queued re-run has settled, so `await refresh()` reflects the final
      // state; the finally resets loading/inFlight even on an unexpected throw.
      if (inFlight) {
        refreshAgain = true;
        return inFlight;
      }
      inFlight = (async () => {
        try {
          do {
            refreshAgain = false;
            const token = refreshGate.capture();
            let result;
            try {
              result = await onGetLog({ limit: currentLimit });
            } catch (error) {
              appendClientLog('WARN', 'ide.scm_history_load_failed', {
                message: String((error && error.message) || error || ''),
              });
              result = { ok: false, available: true, isRepo: true, op: 'getLog' };
            }
            if (!disposalFence.isDisposed() && refreshGate.isCurrent(token)) {
              applyLogResult(result);
            }
          } while (refreshAgain);
        } finally {
          // Render once, after the loop: intermediate (already-superseded)
          // results never paint, and the content-hash guard makes this a no-op
          // when nothing changed.
          loading = false;
          inFlight = null;
          if (!disposalFence.isDisposed()) {
            render();
          }
        }
      })();
      return inFlight;
    }

    // First-load gate: fetch only when the log has never loaded and none is in
    // flight. The panel calls this on every re-render so opening the panel loads
    // the History once, while staging/unstaging (which re-render the panel but
    // don't move HEAD) repaint cached cards with no wasted git call. Actual
    // re-pulls come from the events that move HEAD - a commit and onGitMetaChange
    // (the same signal the tree/statusbar/gutter trust).
    function ensureLoaded() {
      if ((commits === null || stale) && !inFlight) {
        stale = false;
        return refresh();
      }
      return Promise.resolve();
    }

    function markStale() {
      stale = true;
    }

    // Root switch (JCA-002): forget the previous root's log entirely so the
    // next panel render pulls the NEW root's history instead of repainting the
    // old root's cards. An in-flight load belongs to the old root — queue one
    // more loop run so its stale result is re-pulled before the final paint.
    function reset() {
      refreshGate.bump();
      filesGate.bump();
      fileLists.clear();
      expandedRef = '';
      currentLimit = limit;
      commits = null;
      stale = false;
      silenced = false;
      loadError = false;
      if (inFlight) {
        refreshAgain = true;
      }
    }

    function dispose() {
      refreshGate.bump();
      filesGate.bump();
      refreshAgain = false;
      disposalFence.dispose();
    }

    function toggle() {
      expanded = !expanded;
      render();
    }

    // Open the clicked commit's read-only diff tab. The git feature's
    // onGetCommitDiff owns the fetch + tab plumbing (and the error toast); this
    // only forwards the ref and logs an unexpected throw. Never throws.
    async function openCommit(hash) {
      const ref = String(hash || '').trim();
      if (ref && onGetCommitFiles) {
        return toggleExpanded(ref);
      }
      if (!ref || !onGetCommitDiff) {
        return;
      }
      try {
        await onGetCommitDiff({ hash: ref });
      } catch (error) {
        appendClientLog('WARN', 'ide.scm_history_open_commit_failed', {
          message: String((error && error.message) || error || ''),
        });
      }
    }

    return {
      render,
      refresh,
      ensureLoaded,
      markStale,
      reset,
      dispose,
      toggle,
      openCommit,
      handleAction,
    };
  }

  return {
    createIdeCommitHistory,
    MAX_LOG_LIMIT,
    formatRelativeTime,
    formatExactTime,
    toCardModel,
    toCardModels,
  };
});
