/* renderer/chat/renderer-subagent-edits.js -- a writing helper's edits in its detail (row 257 Wave 4, UMD).

   The Diff tab of a helper that writes. One that works on its own copy (a worktree) shows every file it changed, and once it has
   ended the owner decides: Merge puts all the edits into the project folder (or none, when a file changed on both sides), Keep
   leaves the copy to the owner as an ordinary worktree, Discard drops it after a confirmation. One that edits the project folder
   itself has nothing to decide here. Electron decides and checks everything (`subagentControl.reviewHelperEdits`, `mergeHelperEdits`,
   `keepHelperEdits`, `discardHelperEdits`); this module asks and says what it answered. A greyed button says its reason.
   The controller (renderer-subagent-monitor-controller.js) builds one instance per pane over its own `api`. Loaded lazily. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../inventory/action-button'), require('./renderer-file-diff-view'), require('../../shared/string-utils'));
    return;
  }
  root.rendererSubagentEdits = factory(root.inventoryActionButton, root.rendererFileDiffView, root.stringUtils);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (actionButton, diffView, stringUtils) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };
  const { escapeHtml } = stringUtils;

  const MAX_REVIEWS = 8;
  const MAX_NAMED = 5;
  const ACTIONS = { merge: 'mergeHelperEdits', keep: 'keepHelperEdits', discard: 'discardHelperEdits' };
  const dialogs = new WeakMap(); // document -> its confirm dialog

  // ---- Copy ---------------------------------------------------------------------------------------------------------
  function refusalCopy(reason) {
    switch (reason) {
      case 'conflict': return jt('chat.subagentEdits.refusal.conflict', 'Not merged. The same files changed in the project, and nothing was written.');
      case 'still_running': return jt('chat.subagentEdits.refusal.running', 'Available when this helper finishes.');
      case 'already_settled': return jt('chat.subagentEdits.refusal.settled', 'These edits were already dealt with.');
      case 'project_unavailable': return jt('chat.subagentEdits.refusal.project', "This chat's project folder isn't available.");
      case 'project_changed': return jt('chat.subagentEdits.refusal.projectChanged', 'A project file changed while merging, so everything was put back. Try again.');
      case 'worktree_missing': return jt('chat.subagentEdits.refusal.missing', "This helper's copy can't be found. If it is on a drive that is away, connect it again.");
      case 'too_large': case 'too_many_files': return jt('chat.subagentEdits.refusal.tooLarge', 'These edits are too large to merge here. Keep the copy and merge it with Git.');
      case 'unsupported_file': case 'unsafe_path': return jt('chat.subagentEdits.refusal.unsupported', "One of these files can't be merged here (a link or a submodule). Keep the copy and merge it with Git.");
      case 'review_outdated': return jt('chat.subagentEdits.refusal.outdated', 'These edits changed after you read them, so nothing was merged. Read them again, then merge.');
      case 'unseen_files': return jt('chat.subagentEdits.refusal.unseen', 'Nothing was merged: some of its files were not shown, or would be left out.');
      case 'not_recorded': return jt('chat.subagentEdits.refusal.notRecorded', 'The edits are in the project, but Jenny could not note that. Press Merge again to finish.');
      case 'mode_only': return jt('chat.subagentEdits.refusal.modeOnly', "Only a file's permission to run changed, and Windows has none, so there is nothing to merge.");
      case 'restore_failed': return jt('chat.subagentEdits.refusal.restore', 'The merge failed and some project files could not be put back. Check the project before going on.');
      case 'disabled': return jt('chat.subagentEdits.refusal.disabled', 'Helper edits are not available here.');
      default: return jt('chat.subagentEdits.refusal.failed', 'That did not work. Try again.');
    }
  }

  function outcomeCopy(write) {
    switch (write.outcome) {
      case 'merged': return jt('chat.subagentEdits.outcome.merged', 'Merged into the project.');
      case 'kept': return jt('chat.subagentEdits.outcome.kept', 'Kept as a worktree on branch {branch}.', { branch: write.branch });
      case 'discarded': return jt('chat.subagentEdits.outcome.discarded', 'Discarded.');
      case 'unchanged': return jt('chat.subagentEdits.outcome.unchanged', 'It changed nothing, so its copy was removed.');
      case 'missing': return jt('chat.subagentEdits.outcome.missing', "Its copy is no longer on disk, so there is nothing to merge.");
      case 'taken_over': return jt('chat.subagentEdits.outcome.takenOver', 'Its follow-up goes on with these edits. Decide on them there.');
      default: return '';
    }
  }

  function doneCopy(kind, res, write) {
    if (kind === 'merge') {
      const files = Number(res.files) || 0;
      return jtn('chat.subagentEdits.mergedFiles', files, { count: files }, 'Merged {count} file into the project.', 'Merged {count} files into the project.');
    }
    return kind === 'keep' ? outcomeCopy({ ...write, outcome: 'kept' }) : jt('chat.subagentEdits.discardedNow', 'Edits discarded.');
  }

  const names = (paths) => {
    const list = (Array.isArray(paths) ? paths : []).map(String);
    const shown = list.slice(0, MAX_NAMED).join(', ');
    return list.length > MAX_NAMED ? jt('chat.subagentEdits.andMore', '{files} and {count} more', { files: shown, count: list.length - MAX_NAMED }) : shown;
  };

  /** The helper's own files that Merge leaves out, or ''. Also the merge card's. */
  const leftCopy = (unseen) => (unseen && unseen.left === true
    ? jt('chat.subagentEdits.unseenLeft', 'The helper may have written files that Merge leaves out, because Git ignores them or they are in the .jenny folder. They are deleted with its copy.') : '');

  // JB-338: what Merge would write without the owner having seen it, or '' when everything was shown.
  function unseenCopy(unseen) {
    const hidden = unseen && Array.isArray(unseen.hidden) ? unseen.hidden : [];
    const partial = unseen && Array.isArray(unseen.partial) ? unseen.partial : [];
    const unlisted = Number(unseen && unseen.unlisted) || 0;
    return [
      hidden.length ? jt('chat.subagentEdits.unseenHidden', 'These may hold secrets, so their contents were not shown: {files}.', { files: names(hidden) }) : '',
      partial.length ? jt('chat.subagentEdits.unseenPartial', 'Not shown in full: {files}.', { files: names(partial) }) : '',
      unlisted ? jtn('chat.subagentEdits.unseenMore', unlisted, { count: unlisted }, '{count} more file is not in the list.', '{count} more files are not in the list.') : '',
    ].filter(Boolean).join(' ');
  }

  function confirmWith(windowRef, documentRef) {
    let dialog = dialogs.get(documentRef);
    const factory = windowRef.rendererIdeConfirmDialog && windowRef.rendererIdeConfirmDialog.createIdeConfirmDialog;
    const overlay = windowRef.inventoryHelpOverlay && windowRef.inventoryHelpOverlay.createHelpOverlay;
    if (!dialog && typeof factory === 'function' && typeof overlay === 'function') {
      dialog = factory({ document: documentRef, actionButton: windowRef.inventoryActionButton || actionButton, helpOverlayFactory: overlay, hostId: 'subagentEditsConfirmOverlay' });
      dialogs.set(documentRef, dialog);
    }
    return (spec) => (dialog ? dialog.confirm(spec) : Promise.resolve(false));
  }

  // ---- Markup -------------------------------------------------------------------------------------------------------
  const note = (text, warn = false) => (text ? `<p class="${warn ? 'helper-edits-warning' : 'subagent-step-note'}">${escapeHtml(text)}</p>` : '');

  function noteWords(file) {
    const words = [];
    if (file.status === 'created') words.push(jt('chat.subagentEdits.file.new', 'new'));
    if (file.status === 'deleted') words.push(jt('chat.subagentEdits.file.deleted', 'deleted'));
    if (file.hidden) words.push(jt('chat.subagentEdits.file.hidden', 'may hold secrets, not shown'));
    else if (file.binary) words.push(jt('chat.fileDiff.reason.binary', 'binary file'));
    else if (file.truncated) words.push(jt('chat.subagentEdits.file.cut', 'cut'));
    return words;
  }

  /** One changed file's row, also the merge card's (renderer-proposal-merge-card.js): `{ markup, body }`, `body` drawing the diff of a closed row, or null. */
  function fileRow(file, diffId, expanded) {
    const settings = {
      path: file.path, diffId, notes: noteWords(file), additions: file.additions, deletions: file.deletions, expanded, escapeHtml, actionButton,
      hunks: (Array.isArray(file.hunks) ? file.hunks : []).map((hunk) => ({ oldStart: hunk.old_start, oldLines: hunk.old_lines, newStart: hunk.new_start, newLines: hunk.new_lines, lines: hunk.lines })),
    };
    return { markup: diffView.buildFileDiffMarkup(settings), body: settings.hunks.length ? () => diffView.buildFileDiffBodyMarkup(settings) : null };
  }
  function fileMarkup(file, id, open) {
    const diffId = `helper:${id}:${file.path}`;
    return fileRow(file, diffId, open.has(diffId)).markup;
  }

  // `c` is the controller's view of itself: windowRef, documentRef, announce, render, root, sessionId, model, views, isDisposed.
  function createHelperEdits(c) {
    const windowRef = c.windowRef || globalThis;
    const bridge = () => (windowRef.jennyShell && windowRef.jennyShell.subagentControl) || null;
    const reviews = new Map(); // helper session -> { res, pending, stamp }
    const open = new Set(); // the files whose diff is open
    let busy = ''; // the helper whose Merge, Keep or Discard is out
    let version = 0; // moves with everything here that a paint shows
    let disposed = false;
    const stopped = () => disposed || (typeof c.isDisposed === 'function' && c.isDisposed());
    const repaint = () => { version += 1; if (!stopped()) c.render({ force: true }); };

    const idOf = (child) => String((child && child.write && child.helperSessionId) || '');
    const stampOf = (child) => `${child.terminal ? 1 : 0}|${child.write.outcome}|${child.write.needsAttention ? 1 : 0}`;
    const reviewable = (child) => Boolean(idOf(child)) && child.write.kind === 'worktree' && !child.write.outcome;

    function actionsMarkup(child, review) {
      const ready = Boolean(review && review.merge && review.merge.ready === true);
      const running = !child.terminal || Boolean(review && review.live);
      const none = Boolean(review) && !review.total;
      const reason = running ? refusalCopy('still_running') : none ? jt('chat.subagentEdits.noFiles', 'It has not changed any file.')
        : review && review.merge && !ready ? refusalCopy(review.merge.reason) : '';
      const button = (kind, label, variant, off, why, title) => actionButton({ id: `subagent-edits-${kind}`, label, variant, size: 'sm', className: 'subagent-detail-stop',
        title: off ? why : title, ariaDescription: off ? why : '', attrs: { 'aria-disabled': off || busy === idOf(child) }, dataset: { 'subagent-edits': kind } });
      const wait = running ? refusalCopy('still_running') : '';
      return '<div class="helper-edits-actions">'
        + button('merge', jt('chat.subagentEdits.merge', 'Merge'), 'primary', running || !ready, reason, jt('chat.subagentEdits.mergeTitle', 'Put these edits into the project folder, uncommitted'))
        + button('keep', jt('chat.subagentEdits.keep', 'Keep'), 'secondary', running, wait, jt('chat.subagentEdits.keepTitle', 'Leave them on their own branch as an ordinary worktree'))
        + button('discard', jt('chat.subagentEdits.discard', 'Discard'), 'danger', running, wait, jt('chat.subagentEdits.discardTitle', 'Delete this copy and its branch'))
        + '</div>';
    }

    /** The Diff tab of a helper that writes; '' when this child is none of ours (the old worktree report is the view's own). */
    function markup(child) {
      const write = child && child.write;
      if (!write) return '';
      if (write.kind === 'shared') {
        return note(jt('chat.subagentEdits.shared', 'This helper edits the project folder itself. Its changes are in Changes, with everything else changed there.'));
      }
      if (write.outcome) return note(outcomeCopy(write));
      const entry = reviews.get(idOf(child));
      const res = entry && entry.res;
      if (!res) return note(jt('chat.subagentEdits.loading', 'Reading its changes…'));
      if (res.ok !== true) return note(refusalCopy(res.reason), true) + actionsMarkup(child, { merge: { ready: false, reason: res.reason }, total: 1 });
      const total = Number(res.total) || 0;
      const lead = total
        ? jtn('chat.subagentEdits.lead', total, { count: total, branch: res.branch }, '{count} file changed on its own copy, branch {branch}.', '{count} files changed on its own copy, branch {branch}.')
        : jt('chat.subagentEdits.noFiles', 'It has not changed any file.');
      const conflicts = res.merge && res.merge.conflicts && res.merge.conflicts.length ? res.merge.conflicts : null;
      const diverged = !conflicts && res.merge && res.merge.diverged && res.merge.diverged.length ? res.merge.diverged : null;
      return `<div class="helper-edits"><p class="helper-edits-lead">${escapeHtml(lead)}</p>`
        + note(conflicts ? jt('chat.subagentEdits.conflicts', "Can't merge: also changed in the project, on the same lines: {files}. Follow up to have the helper redo them, or keep the copy and merge it with Git.", { files: names(conflicts) }) : '', true)
        + note(res.merge && !res.merge.ready && !conflicts && total ? refusalCopy(res.merge.reason) : '', true)
        + note(diverged ? jt('chat.subagentEdits.diverged', 'Also changed in the project, and combined on merge: {files}.', { files: names(diverged) }) : '')
        + note(res.parentDirty ? jt('chat.subagentEdits.parentDirty', 'The project had uncommitted changes when this helper started. It did not see them.') : '')
        + note(res.ignored ? jt('chat.subagentEdits.ignored', 'It also made files that Git ignores. Merge leaves those behind, and they are deleted with this copy.') : '')
        + note(res.jennyFiles ? jtn('chat.subagentEdits.jennyFiles', res.jennyFiles, { count: res.jennyFiles }, 'It also changed {count} file in the .jenny folder. Merge leaves it behind, and it is deleted with this copy.', 'It also changed {count} files in the .jenny folder. Merge leaves those behind, and they are deleted with this copy.') : '')
        + actionsMarkup(child, res)
        + `<div class="helper-edits-files file-diff-list">${(Array.isArray(res.files) ? res.files : []).map((file) => fileMarkup(file, idOf(child), open)).join('')}</div>`
        + note(res.truncated ? jt('chat.subagentEdits.moreFiles', 'Showing {shown} of {count} files.', { shown: res.files.length, count: total }) : '') + '</div>';
    }

    // ---- Reading ----------------------------------------------------------------------------------------------------
    const shownChild = (model) => {
      const child = model && model.selected;
      return child && reviewable(child) && c.views.get(child.key) === 'diff' ? child : null;
    };
    function read(child) {
      const api = bridge();
      const id = idOf(child);
      const before = reviews.get(id);
      if ((before && before.pending) || typeof (api && api.reviewHelperEdits) !== 'function') return;
      const next = { res: before && before.res, pending: true, stamp: stampOf(child) };
      reviews.delete(id);
      reviews.set(id, next);
      while (reviews.size > MAX_REVIEWS) reviews.delete(reviews.keys().next().value);
      void Promise.resolve().then(() => api.reviewHelperEdits({ sessionId: c.sessionId(), helperSessionId: id })).catch(() => null).then((res) => {
        next.pending = false;
        next.res = res && typeof res === 'object' ? res : { ok: false, reason: 'unavailable' };
        if (!before || !before.res || JSON.stringify(before.res) !== JSON.stringify(next.res)) repaint(); // a live helper is read at each step
      });
    }
    /** After a paint: read the shown helper's edits once, and again when it ended or its edits were dealt with. */
    function sync(model) {
      const child = stopped() ? null : shownChild(model);
      const entry = child && reviews.get(idOf(child));
      if (child && (!entry || (!entry.pending && entry.stamp !== stampOf(child)))) read(child);
    }
    /** The helper took another step (a list refresh): a shown live helper's edits are read again. */
    function refresh() {
      const child = stopped() ? null : shownChild(c.model());
      if (child && !child.terminal) read(child);
    }

    // ---- Actions ----------------------------------------------------------------------------------------------------
    async function act(kind, child) {
      const api = bridge();
      const id = idOf(child);
      if (busy || typeof (api && api[ACTIONS[kind]]) !== 'function') return;
      busy = id;
      try {
        const confirm = typeof c.confirm === 'function' ? c.confirm : confirmWith(windowRef, c.documentRef);
        const plan = kind === 'merge' ? reviews.get(id)?.res?.merge : null;
        const unseen = plan ? unseenCopy(plan.unseen) : '';
        const left = plan ? leftCopy(plan.unseen) : '';
        if (unseen || left) {
          const yes = await Promise.resolve().then(() => confirm({
            title: unseen ? jt('chat.subagentEdits.unseenAsk', 'Merge files you have not seen?') : jt('chat.subagentEdits.leftAsk', 'Merge without these files?'),
            message: [unseen && `${unseen} ${jt('chat.subagentEdits.unseenWhy', 'Files like these can hold settings that run programs. To look first, choose Keep and open the copy.')}`,
              left && (unseen ? left : `${left} ${jt('chat.subagentEdits.leftWhy', 'To save them, choose Keep instead.')}`)].filter(Boolean).join(' '),
            confirmLabel: jt('chat.subagentEdits.mergeAnyway', 'Merge anyway'), cancelLabel: jt('common.cancel', 'Cancel'), variant: 'danger' })).catch(() => false);
          if (yes !== true || stopped()) return;
        }
        if (kind === 'discard') {
          const gone = reviews.get(id)?.res?.reason === 'worktree_missing';
          const yes = await Promise.resolve().then(() => confirm({ title: jt('chat.subagentEdits.discardAsk', 'Discard these edits?'),
            message: gone ? jt('chat.subagentEdits.discardGone', "Jenny can't reach this helper's copy, so nothing on disk is deleted. She stops asking about these edits.")
              : jt('chat.subagentEdits.discardMessage', "This helper's copy and its branch are deleted. This can't be undone."),
            confirmLabel: jt('chat.subagentEdits.discard', 'Discard'), cancelLabel: jt('common.cancel', 'Cancel'), variant: 'danger' })).catch(() => false);
          if (yes !== true || stopped()) return;
        }
        repaint();
        const res = await Promise.resolve().then(() => api[ACTIONS[kind]]({ sessionId: c.sessionId(), helperSessionId: id, ...(kind === 'discard' ? { confirmed: true } : {}),
          ...(plan ? { reviewed: plan.digest, ...(unseen || left ? { confirmedUnseen: true } : {}) } : {}) })).catch(() => null);
        if (stopped()) return;
        const words = res && res.ok === true ? doneCopy(kind, res, child.write) : refusalCopy(res && res.reason);
        reviews.delete(id); // what it showed is out of date either way
        busy = '';
        repaint();
        c.announce(words); // after the repaint, which would clear the region
      } finally {
        if (busy === id) { busy = ''; repaint(); }
        const root = c.root();
        const doc = c.documentRef;
        if (root && doc && doc.activeElement === doc.body) (root.querySelector(`[data-subagent-edits="${kind}"]`) || root.querySelector('[data-subagent-view] [aria-checked="true"]'))?.focus?.();
      }
    }

    function handleClick(event) {
      const hit = (selector) => (event && event.target && event.target.closest ? event.target.closest(selector) : null);
      const file = hit('.helper-edits [data-file-diff-toggle]');
      if (file) {
        event.preventDefault();
        const id = file.getAttribute('data-diff-id');
        if (open.has(id)) open.delete(id); else open.add(id);
        repaint();
        [...(c.root()?.querySelectorAll('.helper-edits [data-file-diff-toggle]') || [])].find((el) => el.getAttribute('data-diff-id') === id)?.focus?.();
        return true;
      }
      const trigger = hit('[data-subagent-edits]');
      if (!trigger) return false;
      event.preventDefault();
      const child = c.model() && c.model().selected;
      if (trigger.getAttribute('aria-disabled') === 'true') c.announce(trigger.getAttribute('title') || '');
      else if (child && reviewable(child)) void act(trigger.getAttribute('data-subagent-edits'), child);
      return true;
    }

    return { dispose() { disposed = true; reviews.clear(); open.clear(); }, handleClick, markup, refresh, sync, version: () => version };
  }

  return { createHelperEdits, fileRow, leftCopy, names, refusalCopy };
});
