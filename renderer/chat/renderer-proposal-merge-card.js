/* renderer/chat/renderer-proposal-merge-card.js -- the merge card (row 286 slice C, UMD): Jenny offers a writing helper's edits.

   Loaded on the first merge card a chat shows, after renderer-subagent-edits.js, whose words and file rows it shares, so a chat
   without one loads neither. The record (renderer-proposal-card-store.js) says how the edits stand; the files and their diffs
   are read from the helper's own copy (`subagentControl.reviewHelperEdits`), as the Helpers panel reads them, and kept only
   here. Merge is offered only for exactly the edits Jenny proposed, all shown and without a conflict; otherwise the button opens
   the helper's Diff tab. Electron checks all of it again when Merge is pressed. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-subagent-edits'), require('./renderer-file-diff-bindings'));
    return;
  }
  root.rendererProposalMergeCard = factory(root.rendererSubagentEdits, root.rendererFileDiffBindings);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (edits, diffBindings) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };

  const KIND = 'helper_merge';
  const SHOWN_FILES = 5;
  const MAX_REVIEWS = 128; // past every pending card two panes can hold, or each repaint would read one again
  const REREAD_MS = 5000;
  const reviews = new Map(); // proposal id -> { res, pending, stamp, at, reread }
  const unfolded = new Set(); // the proposals whose whole file list shows
  const windowOf = () => globalThis.window || globalThis;
  const listOf = (value) => (Array.isArray(value) ? value : []);

  // ---- reading the edits --------------------------------------------------------------------------------------------
  /** What the card shows of the edits: `{ res }`, null until read. Reads on first sight, on a new revision, after a refusal and in `look`. */
  function read({ sessionId, proposal, wake }) {
    const id = proposal.proposal_id;
    if (proposal.display.state !== 'pending') { reviews.delete(id); return null; }
    const held = reviews.get(id);
    if (held && (held.pending || held.stamp === proposal.revision)) return held;
    const api = windowOf().jennyShell && windowOf().jennyShell.subagentControl;
    const next = { res: held ? held.res : null, pending: false, stamp: proposal.revision, at: 0 };
    next.reread = () => {
      next.pending = true;
      void Promise.resolve().then(() => api.reviewHelperEdits({ sessionId, helperSessionId: proposal.display.helper_session_id }))
        .catch(() => null).then((answer) => {
          const res = answer && typeof answer === 'object' ? answer : { ok: false, reason: 'unavailable' };
          const same = JSON.stringify(res) === JSON.stringify(next.res);
          Object.assign(next, { pending: false, at: Date.now(), res });
          if (!same) wake();
        });
    };
    reviews.delete(id);
    reviews.set(id, next);
    while (reviews.size > MAX_REVIEWS) reviews.delete(reviews.keys().next().value);
    next.reread();
    return next;
  }

  /** The project may have changed since the card was read, and nothing says so: read again as the owner turns to the card. */
  function look(event) {
    const card = event.target && event.target.closest ? event.target.closest('[data-proposal-kind="helper_merge"]') : null;
    const held = card && reviews.get(card.dataset.proposalId);
    if (held && !held.pending && Date.now() - held.at >= REREAD_MS) held.reread();
  }
  if (globalThis.document) for (const type of ['pointerover', 'focusin']) globalThis.document.addEventListener(type, look, { passive: true });

  /** After Merge was refused: read the edits again. -> the words for the card, '' when its new state says it. */
  function refused(proposalId, response) {
    const held = reviews.get(proposalId);
    if (held) held.stamp = 0;
    if (response && response.detail) return edits.refusalCopy(response.detail);
    return !response || response.reason === 'unavailable' ? edits.refusalCopy('') : '';
  }

  // ---- markup -------------------------------------------------------------------------------------------------------
  const link = (deps, action, label) => deps.actionButton({ plain: true, className: 'proposal-link', label, dataset: { 'proposal-action': action } });
  const reviewLabel = () => jt('chat.proposal.merge.review', 'Review edits');

  function receiptView(display, state) {
    const files = Number(display.files) || 0;
    const review = ['merge-review', reviewLabel()];
    const open = ['merge-open', jt('chat.proposal.merge.openHelper', 'Open helper')];
    const waits = jt('chat.proposal.merge.stillWaits', 'The edits still wait in Helpers.');
    switch (state) {
      case 'merged': return { tone: 'ok', word: jt('chat.proposal.merge.merged', 'Merged'), link: ['merge-changes', jt('chat.proposal.merge.seeChanges', 'See changes')],
        detail: jtn('chat.proposal.merge.mergedDetail', files, { count: files }, '{count} file is in your project, not committed yet.', '{count} files are in your project, not committed yet.') };
      case 'kept': return { tone: 'muted', word: jt('chat.proposal.merge.kept', 'Kept'),
        detail: jt('chat.proposal.merge.keptDetail', 'On its own branch, {branch}. Decided in the Helpers panel.', { branch: display.branch || '' }) };
      case 'discarded': return { tone: 'muted', word: jt('chat.proposal.merge.discarded', 'Discarded'),
        detail: jt('chat.proposal.merge.discardedDetail', "The helper's copy and its branch are gone. Your project is unchanged.") };
      case 'dismissed': return { tone: 'muted', word: jt('chat.proposal.dismissed', 'Dismissed'), detail: waits, link: review };
      case 'expired': return { tone: 'muted', word: jt('chat.proposal.expired', 'Expired after 7 days'), detail: waits, link: review };
      case 'withdrawn': return { tone: 'muted', word: jt('chat.proposal.merge.replaced', 'Replaced'), detail: jt('chat.proposal.merge.replacedDetail', 'Jenny offered these edits again further down.') };
      case 'running': return { tone: 'active', running: true, word: jt('chat.proposal.merge.running', 'The helper is working on these again'),
        detail: jt('chat.proposal.merge.runningDetail', 'Jenny asks again when it finishes.'), link: open };
      case 'taken_over': return { tone: 'muted', word: jt('chat.proposal.merge.takenOver', 'A follow-up took these edits over'),
        detail: jt('chat.proposal.merge.takenOverDetail', 'Decide on them there.'), link: open };
      case 'stale': return { tone: 'warn', word: jt('chat.proposal.outOfDate', 'Out of date'),
        detail: jt('chat.proposal.merge.staleDetail', 'The edits changed after Jenny asked. Nothing was merged.'), link: review };
      case 'restored': return { tone: 'muted', word: jt('chat.proposal.restoredWord', 'Restored from a backup'),
        detail: jt('chat.proposal.merge.restoredDetail', "A backup does not hold the helper's copy, so this can't be merged from here.") };
      case 'gone': return { tone: 'muted', word: jt('chat.proposal.merge.gone', 'No longer offered'),
        detail: jt('chat.proposal.merge.goneDetail', "This helper was deleted or opened as a chat, so its edits can't be merged from here.") };
      default: return { tone: 'muted', word: jt('chat.proposal.merge.missing', 'Nothing to merge'), detail: jt('chat.proposal.merge.missingDetail', "The helper's copy of the project is gone.") };
    }
  }

  function receipt(deps, ctx, display, state) {
    const view = receiptView(display, state);
    const { proposal, busy } = ctx.lookup;
    // Nothing to merge here, but the record still waits: it can be put away.
    const dismiss = display.state === 'pending' && !busy && proposal.actions.dismiss && proposal.actions.dismiss.available ? link(deps, 'dismiss', jt('chat.proposal.dismiss', 'Dismiss')) : '';
    return `${deps.cardOpen(deps, ctx, KIND, state, 'proposal-receipt')}<span class="user-questions-receipt-rule"></span>`
      + `<p class="proposal-question">${deps.escapeHtml(jt('chat.proposal.merge.question', 'Merge the edits of “{title}” into the project', { title: display.title || '' }))}</p>`
      + `${deps.statusLineMarkup(deps, { ...view, links: {}, controls: (view.link ? link(deps, ...view.link) : '') + dismiss })}${deps.noticeMarkup(deps, ctx.lookup.notice)}</section>`;
  }

  function fileList(ctx, res, deps) {
    const files = listOf(res.files);
    const all = files.length <= SHOWN_FILES || unfolded.has(ctx.proposalId);
    const rows = (all ? files : files.slice(0, SHOWN_FILES)).map((file) => {
      const diffId = `merge:${ctx.proposalId}:${file.path}`;
      const row = edits.fileRow(file, diffId, diffBindings.getFileDiffExpanded(diffId));
      if (row.body) diffBindings.registerFileDiffContext({ diffId, sessionId: ctx.sessionId, materialize: row.body });
      return row.markup;
    }).join('');
    const more = files.length - SHOWN_FILES;
    const fold = all ? '' : `<div class="merge-card-more">${link(deps, 'merge-all',
      jtn('chat.proposal.merge.more', more, { count: more }, 'Show {count} more file', 'Show {count} more files'))}</div>`;
    return `<div class="merge-card-files file-diff-list">${rows}${fold}</div>`;
  }

  // Why one click is not enough, or '' when it is.
  function lookFirst(res) {
    if (res.ok !== true) return edits.refusalCopy(res.reason);
    const merge = res.merge || {};
    const unseen = merge.unseen || {};
    const [conflicts, hidden, partial, unlisted] = [listOf(merge.conflicts), listOf(unseen.hidden), listOf(unseen.partial), Number(unseen.unlisted) || 0];
    if (conflicts.length) return jt('chat.proposal.merge.conflict', 'You also changed {files}, on the same lines.', { files: edits.names(conflicts) });
    if (merge.ready !== true) return edits.refusalCopy(merge.reason);
    return [
      hidden.length ? jtn('chat.proposal.merge.hidden', hidden.length, { files: edits.names(hidden) }, '{files} may hold secrets, so it is not shown.', '{files} may hold secrets, so they are not shown.') : '',
      partial.length ? jtn('chat.proposal.merge.partial', partial.length, { files: edits.names(partial) }, "{files} can't be shown in full.", "{files} can't be shown in full.") : '',
      unlisted ? jtn('chat.proposal.merge.unlisted', unlisted, { count: unlisted }, '{count} more file is not in the list.', '{count} more files are not in the list.') : '',
      edits.leftCopy(unseen),
    ].filter(Boolean).join(' ');
  }

  /** deps: the card kit of renderer-proposal-cards.js. ctx.lookup.merge is what `read` answered. */
  function buildMergeMarkup(deps, ctx) {
    const { escapeHtml } = deps;
    const { lookup } = ctx;
    const { proposal } = lookup;
    const display = proposal.display;
    if (display.state === 'pending' && deps.restoreInfo(proposal)) return receipt(deps, ctx, display, 'restored');
    if (display.state !== 'pending') return receipt(deps, ctx, display, display.state);
    const res = lookup.merge && lookup.merge.res;
    if (res && res.ok === true && res.merge && res.merge.digest && res.merge.digest !== display.digest) return receipt(deps, ctx, display, 'stale');
    const look = res ? lookFirst(res) : '';
    const merge = proposal.actions.merge || {};
    const muted = (word, detail) => deps.statusLineMarkup(deps, { tone: 'muted', word, detail, links: {} });
    const withheld = !merge.available && !look;
    const why = !withheld ? '' : merge.reason === 'plan_mode' ? jt('chat.proposal.merge.planMode', "Merge isn't available in Plan mode.")
      : merge.reason === 'read_only' ? jt('chat.proposal.merge.readOnly', "Merge isn't available in a read-only chat.") : jt('chat.proposal.merge.unavailable', "Merge isn't available right now.");
    const eyebrow = look ? jt('chat.proposal.merge.toReview', 'Edits to review') : jt('chat.proposal.merge.ready', 'Ready to merge');
    const source = look ? jt('chat.proposal.merge.sourceLook', 'From the helper “{title}”. Nothing is in your project yet.', { title: display.title })
      : jt('chat.proposal.merge.source', 'From the helper “{title}”. Merge puts the edits in your project, uncommitted.', { title: display.title });
    const diverged = look || !res ? [] : listOf(res.merge.diverged);
    const line = (text) => (text ? `<p class="merge-card-source">${escapeHtml(text)}</p>` : '');
    const button = look
      ? deps.actionButton({ variant: 'primary', size: 'sm', label: reviewLabel(), title: jt('chat.proposal.merge.reviewTitle', 'Open the Diff tab in Helpers'), dataset: { 'proposal-action': 'merge-review' } })
      : deps.actionButton({ variant: 'primary', size: 'sm', disabled: !res || Boolean(lookup.busy) || !merge.available, dataset: { 'proposal-action': 'merge' },
        label: lookup.busy === 'merge' ? jt('chat.proposal.merge.merging', 'Merging…') : jt('chat.subagentEdits.merge', 'Merge'),
        title: jt('chat.subagentEdits.mergeTitle', 'Put these edits into the project folder, uncommitted') });
    return `${deps.cardOpen(deps, ctx, KIND, 'pending', 'proposal-decision')}`
      + `<div class="user-questions-header" aria-hidden="true"><span class="user-questions-eyebrow">${escapeHtml(eyebrow)}</span><span class="user-questions-rule"></span></div>`
      + `<p class="proposal-summary">${escapeHtml(display.summary)}</p>${line(source)}`
      + line(diverged.length ? jt('chat.proposal.merge.combined', 'You also changed {files}, on other lines. Both sets of changes are kept.', { files: edits.names(diverged) }) : '')
      + (look ? deps.statusLineMarkup(deps, { tone: 'warn', word: jt('chat.proposal.merge.look', 'Look before merging'), detail: look, links: {}, className: 'merge-card-look' }) : '')
      + (res ? (res.ok === true ? fileList(ctx, res, deps) : '') : muted(jt('chat.subagentEdits.loading', 'Reading its changes…')))
      + `<div class="proposal-actions">${button}</div>${deps.dismissButton(deps, Boolean(lookup.busy) || !(proposal.actions.dismiss && proposal.actions.dismiss.available))}`
      + (res && why ? muted(why, jt('chat.proposal.dismissStill', 'You can still dismiss this.')) : '') + `${deps.noticeMarkup(deps, lookup.notice)}</section>`;
  }

  // ---- links ---------------------------------------------------------------------------------------------------------
  /** The card's buttons that decide nothing. `wake` repaints the card. */
  function follow(action, { sessionId, proposalId, proposal, opener, container, wake }) {
    const win = windowOf();
    if (action === 'merge-all') {
      unfolded.add(proposalId);
      wake();
      const card = [...container.querySelectorAll('[data-proposal-id]')].find((node) => node.dataset.proposalId === proposalId);
      const row = card && card.querySelectorAll('.merge-card-files > .file-diff')[SHOWN_FILES]; // the first one that was folded
      if (row) (row.querySelector('button') || card.querySelector('.merge-card-files button') || row).focus();
    } else if (action === 'merge-changes') {
      const detail = win.rendererChatWorkspaceDetail;
      if (detail && typeof detail.open === 'function') detail.open({ surface: 'changes', ownerSessionId: sessionId, opener });
    } else if (win.rendererSubagentHelpers && typeof win.rendererSubagentHelpers.openRun === 'function') {
      win.rendererSubagentHelpers.openRun('', { sessionId, helperSessionId: proposal.display.helper_session_id, ...(action === 'merge-review' ? { view: 'diff' } : {}) });
    }
  }

  return { buildMergeMarkup, follow, look, read, refused };
});
