/* Team tab: a project's Changes in the conversation's side column (row 223 Phase 6, spec TEAM_PROJECT_CHANGES_SPEC section 3).
 *
 * The host keeps a copy of each project file before it changes and lists those changes: who asked, who allowed, when. This
 * pane draws that list (`projectChangesList`) newest first, "This chat" or "Project", and one change at a time (D1 A): a row
 * replaces the list with the change's head, its by-line and the chat's diff look (renderer-diff-hunks-render.js), and Back
 * returns to the list at its scroll position without a new read. Revert (D2 B) asks in the app's confirm dialog, then calls
 * `projectChangeRevert`; any writer may (D3 A), and the host decides whether this change can still be put back. A revert is
 * a change itself, so it shows in the list.
 *
 * Reads happen on open, on a `changes` push for this project (`listen`), after a revert and on Try again; never on a timer.
 * A token drops an answer that a newer read superseded, and everything after `dispose()`. Host text (paths, titles, names,
 * error sentences) is escaped and `dir="auto"`, never markup, and is never logged. Lazy with the Team tab's column. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-chat-writes'));
    return;
  }
  root.rendererTeamProjectChanges = factory(root.rendererTeamChatWrites);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (writes) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, Object.assign({ count }, params || {})); };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  let nodeButton;
  const inv = () => globalThis.inventory || {};
  const actionButton = (o) => (inv().actionButton || nodeButton || (nodeButton = require('../inventory/action-button')))(o);
  function lazy(global, file) { if (globalThis[global]) return globalThis[global]; try { return require(file); } catch (_error) { return null; } }
  // The inventory's segmented control: the app's global (a function), or under Node the module's.
  function segmentedHtml(opts) {
    if (typeof inv().segmentedControl === 'function') return inv().segmentedControl(opts);
    const m = lazy('inventorySegmentedControl', '../inventory/segmented-control');
    if (typeof m === 'function') return m(opts); // the module exports the function itself
    return m && typeof m.segmentedControl === 'function' ? m.segmentedControl(opts) : '';
  }

  const BACK = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3.5 5.5 8l4.5 4.5"/></svg>'; // the Files pane's Back glyph
  const PERSON = new Set(['revert', 'inline_edit', 'upload']); // a member's own change: no asked or allowed part
  const str = (v) => (typeof v === 'string' ? v : '');
  const count = (v) => (Number.isFinite(v) ? Math.max(0, Math.trunc(v)) : null);
  const baseName = (path) => path.slice(path.lastIndexOf('/') + 1);
  const folderOf = (path) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');
  const sameFile = (a, b) => a.toLowerCase() === b.toLowerCase();
  let panes = 0;
  // The host's bounds this pane's sentences repeat (server/team/collab-contract.js SNAPSHOTS_PER_PROJECT_MAX_BYTES; the snapshot store's
  // per-file keep limit): exported so one parity test can hold them to the host.
  const SNAPSHOT_PROJECT_MAX_BYTES = 536_870_912;
  const SNAPSHOT_KEEP_FILE_MAX_BYTES = 33_554_432;

  /** True for a `changes` push about this project: the one guard every listener on the change feed repeats. */
  const isChangesPush = (event, teamId, projectId) => Boolean(event) && event.type === 'changes' && event.team_id === teamId && event.project_id === projectId;

  // ------------------------------------------------------------ words

  function whatOf(change) {
    if (change.source === 'revert') return jt('team.changes.whatReverted', 'Reverted');
    if (change.source === 'upload') return jt('team.changes.whatUploaded', 'Uploaded');
    return change.status === 'created' ? jt('team.changes.whatCreated', 'Created') : jt('team.changes.whatEdited', 'Edited');
  }

  // The by-line in parts: what happened and who (`head`), the time, and the reverted tag. `o`: { me, nameOf, timeText, scope, sessionId }.
  function lineParts(change, o) {
    const name = (id) => str(o.nameOf ? o.nameOf(id) : '') || jt('team.changes.aMember', 'a member');
    const mine = (id) => Boolean(o.me) && id === o.me;
    const head = [];
    if (PERSON.has(change.source)) {
      const who = name(change.prompter_member_id);
      if (change.source === 'revert') head.push(jt('team.changes.byRevert', 'Reverted by {name}', { name: who }));
      else head.push(change.source === 'upload' ? jt('team.changes.byUpload', 'Uploaded by {name}', { name: who }) : jt('team.changes.byInline', 'Edited by {name} in Files', { name: who }));
    } else {
      head.push(whatOf(change));
      if (o.scope === 'project' && change.session_title && change.session_id !== o.sessionId) head.push(jt('team.changes.inChat', 'In {title}', { title: change.session_title }));
      if (change.prompter_member_id) head.push(mine(change.prompter_member_id) ? jt('team.changes.youAsked', 'you asked') : jt('team.changes.asked', '{name} asked', { name: name(change.prompter_member_id) }));
      if (change.rule) head.push(jt('team.changes.byRule', 'allowed by a project rule'));
      else if (change.approver_member_id) head.push(mine(change.approver_member_id) ? jt('team.changes.youAllowed', 'you allowed') : jt('team.changes.allowed', '{name} allowed', { name: name(change.approver_member_id) }));
    }
    const time = o.timeText ? str(o.timeText(change.at)) : '';
    const tail = change.reverted ? jt('team.changes.revertedTag', 'reverted by {name}', { name: name(change.reverted.by) }) : '';
    return { head, time, tail };
  }

  /** A change's second line: "What · [In chat ·] who asked · who allowed · time[ · reverted by name]". Plain text. */
  function byLine(change, o) {
    const p = lineParts(change, o || {});
    return [...p.head, p.time, p.tail].filter(Boolean).join(' · ');
  }

  /** Why Revert is greyed, or '' when it is allowed. `newer`: the newest later change of the same file the list holds. */
  function revertNote(change, o) {
    const name = (id) => str(o.nameOf ? o.nameOf(id) : '') || jt('team.changes.aMember', 'a member');
    const file = baseName(str(change.path));
    if (!(typeof o.mayWrite === 'function' ? o.mayWrite() : o.mayWrite)) return jt('team.changes.noWrite', 'Only writers can revert changes in {project}.', { project: str(typeof o.projectName === 'function' ? o.projectName() : o.projectName) });
    if (!o.dialogAvailable) return jt('team.changes.noDialog', 'Revert is not available in this window.');
    switch (change.revert) {
      case null: case undefined: return '';
      case 'reverted': return jt('team.changes.alreadyReverted', 'Already reverted by {name} at {time}.', { name: name(change.reverted && change.reverted.by), time: o.timeText ? str(o.timeText(change.reverted && change.reverted.at)) : '' });
      case 'not_kept': return jt('team.changes.notKept', 'No copy was kept: the file was over 32 MB.');
      case 'cleared': return jt('team.changes.copyCleared', 'The copy was cleared to make room.');
      case 'pending': return jt('team.changes.pending', 'Jenny is waiting for approval to change this file. Answer that first.');
      default:
        if (!o.newer) return jt('team.changes.changedAfter', 'This file changed after this edit. Revert the newer change first.');
        return jt('team.changes.changedAfterBy', '{file} changed after this edit ({what} at {time}). Revert that change first, or ask Jenny to undo this one.',
          { file, what: lineParts(o.newer, { me: o.me, nameOf: o.nameOf, scope: 'session' }).head.join(' · '), time: o.timeText ? str(o.timeText(o.newer.at)) : '' });
    }
  }

  // One confirm dialog per document, or null when the app's dialog, its overlay or its button are not loaded here.
  const dialogs = new WeakMap();
  function dialogFor(doc) {
    if (dialogs.has(doc)) return dialogs.get(doc);
    const make = globalThis.rendererIdeConfirmDialog && globalThis.rendererIdeConfirmDialog.createIdeConfirmDialog;
    const overlay = globalThis.inventoryHelpOverlay && globalThis.inventoryHelpOverlay.createHelpOverlay;
    if (typeof make !== 'function' || typeof overlay !== 'function' || typeof globalThis.inventoryActionButton !== 'function') return null;
    const dialog = make({ document: doc, actionButton: globalThis.inventoryActionButton, helpOverlayFactory: overlay, hostId: 'teamChangesRevertConfirmOverlay' });
    dialogs.set(doc, dialog);
    return dialog;
  }

  const stateHtml = (heading, copy, extra = '', status = false) => '<div class="team-preview__state"' + (status ? ' role="status"' : '') + '><b dir="auto">' + escapeHtml(heading) + '</b>' + escapeHtml(copy) + extra + '</div>';
  const noteHtml = (text, role = '') => '<p class="team-change__note"' + (role ? ' role="' + role + '"' : '') + ' dir="auto">' + escapeHtml(text) + '</p>';
  const textBtn = (action, label, o = {}) => actionButton({ variant: o.variant || 'ghost', size: 'sm', className: o.className || '', title: label, label, dataset: { 'changes-action': action }, trustedHtml: (o.glyph || '') + escapeHtml(label) });
  const valid = (c) => Boolean(c) && typeof c === 'object' && typeof c.snapshot_id === 'string' && typeof c.path === 'string' && c.path !== '';

  // ------------------------------------------------------------ the pane

  // `o`: { el, teamId, projectId, sessionId, projectName(), call(method, payload), listen(fn) -> unsubscribe, mayWrite(), online(), me(),
  // nameOf(id), timeText(iso), errorText(error), onClose() }.
  function createChangesPane(o) {
    const { el, teamId, projectId, sessionId } = o;
    const doc = el.ownerDocument;
    const segId = 'team-changes-scope-' + (panes += 1);
    const me = () => (typeof o.me === 'function' ? str(o.me()) : '');
    const errorText = (error) => (typeof o.errorText === 'function' ? str(o.errorText(error)) : '');
    const project = () => (typeof o.projectName === 'function' && o.projectName()) || jt('team.projects.unnamed', 'A project');
    const lineOf = (scope) => ({ me: me(), nameOf: o.nameOf, timeText: o.timeText, scope, sessionId });
    const live = { scope: 'session', view: 'list', disposed: false, listToken: 0, changeToken: 0, listTop: 0, changeId: '', after: null, busy: false, announce: '', alert: '' };
    const list = { status: 'idle', changes: [], more: false, paging: false, moreError: null, error: null, stale: false };
    const one = { status: 'idle', answer: null, error: null, hint: null };
    let drawn = '';

    const part = (name) => el.querySelector('[data-team-changes-part="' + name + '"]');
    const withScope = (extra) => ({ team_id: teamId, project_id: projectId, ...extra });
    async function ask(method, payload) {
      try { return await call(method, payload); } catch (_error) { return null; }
    }
    const call = typeof o.call === 'function' ? o.call : async () => null;
    const failure = (answer) => (answer && answer.error) || { reason: '' };

    // ---------------------------------------------------------- reads

    function resetList(scope) {
      live.scope = scope;
      live.listToken += 1;
      Object.assign(list, { status: 'idle', changes: [], more: false, paging: false, moreError: null, error: null, stale: false });
    }
    // `quiet`: a read behind a list already drawn keeps it on screen. `before`: the next page, appended.
    async function loadList({ quiet = false, before = '' } = {}) {
      const mine = (live.listToken += 1);
      const scope = live.scope;
      list.moreError = null;
      list.paging = Boolean(before);
      if (!before && !(quiet && list.status === 'ready')) list.status = 'loading';
      if (live.view === 'list') draw();
      const payload = withScope({ scope, ...(scope === 'session' ? { session_id: sessionId } : {}), ...(before ? { before } : {}) });
      const answer = await ask('projectChangesList', payload);
      if (live.disposed || mine !== live.listToken) return;
      list.paging = false;
      if (answer && answer.ok === true && Array.isArray(answer.changes)) {
        const rows = answer.changes.filter(valid);
        const have = new Set(before ? list.changes.map((c) => c.snapshot_id) : []);
        list.changes = before ? list.changes.concat(rows.filter((c) => !have.has(c.snapshot_id))) : rows;
        Object.assign(list, { status: 'ready', more: answer.more === true, error: null, stale: false });
      } else if (before) {
        list.moreError = failure(answer);
      } else if (quiet && list.status === 'ready') {
        list.stale = true; // the old list stays; the next open reads again
      } else {
        Object.assign(list, { status: 'failed', error: failure(answer) });
      }
      if (live.view === 'list') draw();
    }

    async function loadChange({ quiet = false } = {}) {
      const id = live.changeId;
      const mine = (live.changeToken += 1);
      if (!(quiet && one.status === 'ready')) { one.status = 'loading'; draw(); }
      const answer = await ask('projectChangesList', withScope({ scope: 'project', snapshot_id: id }));
      if (live.disposed || mine !== live.changeToken) return;
      if (answer && answer.ok === true && valid(answer.change)) Object.assign(one, { status: 'ready', answer, error: null });
      else if (!(quiet && one.status === 'ready')) Object.assign(one, { status: 'failed', answer: null, error: failure(answer) });
      if (live.view === 'change') draw();
    }

    // ---------------------------------------------------------- drawing

    function scopeHtml() {
      return segmentedHtml({ id: segId, className: 'inv-segmented--compact', value: live.scope, ariaLabel: jt('team.changes.scopeLabel', 'Show changes from'),
        options: [{ value: 'session', label: jt('team.changes.scopeSession', 'This chat') }, { value: 'project', label: jt('team.changes.scopeProject', 'Project') }] });
    }

    function rowHtml(c) {
      const add = count(c.lines_added);
      const del = count(c.lines_removed);
      const stat = add === null && del === null ? '' : '<span class="team-change__stat">' + (add === null ? '' : '<span class="team-change__add">+' + add + '</span>')
        + (del === null ? '' : '<span class="team-change__del">−' + del + '</span>') + '</span>';
      return '<div role="listitem">' + actionButton({ plain: true, className: 'team-row team-row--link team-change', title: c.path, dataset: { 'changes-action': 'open', 'snapshot-id': c.snapshot_id },
        trustedHtml: '<span class="team-change__line"><span class="team-row__name" dir="auto">' + escapeHtml(baseName(c.path)) + '</span><span class="team-row__meta" dir="auto">'
          + escapeHtml(folderOf(c.path) || project()) + '</span>' + stat + '</span><span class="team-change__by" dir="auto">' + escapeHtml(byLine(c, lineOf(live.scope))) + '</span>' }) + '</div>';
    }

    function listView() {
      const ready = list.status === 'ready';
      const meta = ready ? jtn('team.changes.count', list.changes.length, {}, '{count} file change', '{count} file changes') : '';
      const head = '<div class="team-preview__title"><span class="team-preview__name">' + escapeHtml(jt('team.changes.title', 'Changes')) + '</span><span class="team-preview__meta" dir="auto">'
        + escapeHtml(meta) + '</span></div><div class="team-preview__acts">' + scopeHtml() + '</div>';
      let body;
      if (!ready && list.status !== 'failed') body = stateHtml(jt('team.changes.loading', 'Loading changes…'), '', '', true);
      else if (!ready) body = stateHtml(errorText(list.error), '', '<br>' + textBtn('retry', jt('team.chat.tryAgain', 'Try again'), { variant: 'secondary' }));
      else if (!list.changes.length) {
        body = stateHtml(live.scope === 'project' ? jt('team.changes.emptyProject', 'No files changed in this project yet') : jt('team.changes.emptySession', 'No files changed in this chat yet'),
          jt('team.changes.emptyMore', 'When Jenny or a teammate changes a project file, it shows here with a way to put it back.'));
      } else {
        const more = list.more ? (list.moreError ? noteHtml(errorText(list.moreError), 'alert') : '')
          + actionButton({ variant: 'secondary', size: 'sm', label: jt('team.changes.more', 'Show older changes'), ariaBusy: list.paging, dataset: { 'changes-action': 'more' } }) : '';
        body = '<div class="team-changes" role="list">' + list.changes.map(rowHtml).join('') + '</div>' + more
          + '<p class="team-change__keep" dir="auto">' + escapeHtml(jt('team.changes.keep', 'The host keeps a copy of each file before it changes, up to 512 MB for this project; the oldest go first.')) + '</p>';
      }
      return { head, body, open: '<div class="team-preview__body team-preview__body--tree" tabindex="-1" data-team-changes-part="body">' };
    }

    // The newest later change of the same file in the loaded list (the list is newest first).
    function newerThan(change) {
      const at = Date.parse(change.at);
      return list.changes.find((c) => c.snapshot_id !== change.snapshot_id && sameFile(c.path, change.path) && Date.parse(c.at) > at) || null;
    }
    const noteFor = (change) => revertNote(change, { me: me(), nameOf: o.nameOf, timeText: o.timeText, mayWrite: typeof o.mayWrite === 'function' && o.mayWrite(), projectName: project(),
      dialogAvailable: Boolean(dialogFor(doc)), newer: newerThan(change) });

    function changeView() {
      const answer = one.answer;
      const c = answer ? answer.change : one.hint;
      const back = textBtn('back', jt('team.changes.back', 'Back to changes'), { glyph: BACK, className: 'team-preview__back' });
      const add = c ? count(c.lines_added) : null;
      const del = c ? count(c.lines_removed) : null;
      const meta = c ? [folderOf(c.path) || project(), whatOf(c), add === null && del === null ? '' : [add === null ? '' : '+' + add, del === null ? '' : '−' + del].filter(Boolean).join(' ')].filter(Boolean).join(' · ') : '';
      const note = answer ? noteFor(answer.change) : '';
      const revert = answer ? actionButton({ variant: 'secondary', size: 'sm', label: jt('team.changes.revert', 'Revert'), disabled: Boolean(note) || live.busy, ariaBusy: live.busy, title: note || undefined,
        dataset: { 'changes-action': 'revert' } }) : '';
      const head = '<div class="team-preview__title">' + back + '<span class="team-preview__name" dir="auto">' + escapeHtml(c ? baseName(c.path) : jt('team.changes.title', 'Changes')) + '</span>'
        + '<span class="team-preview__meta" dir="auto">' + escapeHtml(meta) + '</span></div><div class="team-preview__acts">' + revert + '</div>';
      let body;
      if (one.status === 'failed') body = stateHtml(errorText(one.error), '', '<br>' + textBtn('retry', jt('team.chat.tryAgain', 'Try again'), { variant: 'secondary' }));
      else if (!answer) body = stateHtml(jt('team.changes.loading', 'Loading changes…'), '', '', true);
      else {
        const by = byLine(answer.change, lineOf('session')) + (answer.change.session_title ? ' · ' + jt('team.changes.inChatLower', 'in {title}', { title: answer.change.session_title }) : '');
        body = '<p class="team-change__by team-change__by--head" dir="auto">' + escapeHtml(by) + '</p>' + (live.announce ? noteHtml(live.announce, 'status') : '')
          + (live.alert ? noteHtml(live.alert, 'alert') : '') + (note && !live.busy ? noteHtml(note) : '') + diffHtml(answer);
      }
      return { head, body, open: '<div class="team-preview__body" tabindex="0" data-team-changes-part="body">' };
    }

    function diffHtml(answer) {
      const diff = lazy('rendererDiffHunksRender', '../chat/renderer-diff-hunks-render');
      if (answer.diff && Array.isArray(answer.diff.hunks) && diff) return '<div class="file-diff-body">' + diff.renderDiffHunks(answer.diff.hunks, escapeHtml, { path: answer.change.path }) + '</div>';
      switch (answer.diff_reason) {
        case 'cleared': return noteHtml(jt('team.changes.diffCleared', 'The copy of the earlier version was cleared to make room, so the changes cannot be shown.'));
        case 'too_large': return noteHtml(jt('team.changes.diffTooLarge', 'This change is too large to show here.'));
        case 'binary': return noteHtml(jt('team.changes.diffBinary', 'This file is not text, so the changes cannot be shown.'));
        default: return noteHtml(jt('team.changes.diffUnknown', 'The newer version of this file was not kept, so the changes cannot be shown.'));
      }
    }

    function focusOf() {
      const a = doc.activeElement;
      if (!a || !el.contains(a)) return null;
      if (a.dataset && a.dataset.changesAction) return { action: a.dataset.changesAction, id: a.dataset.snapshotId || '' };
      return a.closest && a.closest('.inv-segmented') ? { action: 'scope', id: '' } : { action: 'body', id: '' };
    }
    function refocus(k) {
      if (!k) return;
      const actions = Array.from(el.querySelectorAll('[data-changes-action]'));
      let next = k.action === 'scope' ? el.querySelector('.inv-segmented-option[aria-checked="true"]') : actions.find((b) => b.dataset.changesAction === k.action && (b.dataset.snapshotId || '') === k.id);
      if (!next || next.disabled) next = actions.find((b) => b.dataset.changesAction === 'back') || part('body');
      if (next) next.focus({ preventScroll: true });
    }

    function draw() {
      if (live.disposed) return;
      const keep = focusOf();
      const was = part('body');
      const top = was && drawn === live.view ? was.scrollTop : 0;
      const v = live.view === 'list' ? listView() : changeView();
      el.innerHTML = '<div class="team-preview__head" data-team-changes-part="head">' + v.head + '</div>' + v.open + v.body + '</div>';
      drawn = live.view;
      const body = part('body');
      body.scrollTop = top;
      refocus(keep);
      if (live.view === 'list' && list.status === 'ready' && live.after) arrive(body);
    }

    // The first drawn list after Back or an approval card's link: the scroll it had and the row to focus.
    function arrive(body) {
      const a = live.after;
      live.after = null;
      if (typeof a.scroll === 'number') body.scrollTop = a.scroll;
      const target = a.focusId ? a.focusId : (a.focusPath ? (list.changes.find((c) => sameFile(c.path, a.focusPath)) || {}).snapshot_id : '');
      const row = target ? Array.from(el.querySelectorAll('[data-changes-action="open"]')).find((b) => b.dataset.snapshotId === target) : null;
      if (!row) return;
      row.focus({ preventScroll: true });
      if (a.focusPath && typeof row.scrollIntoView === 'function') row.scrollIntoView({ block: 'nearest' });
    }

    // ---------------------------------------------------------- actions

    function openChange(id, hint) {
      const body = part('body');
      live.listTop = live.view === 'list' && body ? body.scrollTop : 0;
      Object.assign(live, { view: 'change', changeId: id, announce: '', alert: '', after: null });
      Object.assign(one, { status: 'loading', answer: null, error: null, hint: hint || null });
      draw();
      const back = el.querySelector('[data-changes-action="back"]');
      if (back) back.focus({ preventScroll: true });
      void loadChange();
    }

    function back() {
      const id = live.changeId;
      live.changeToken += 1; // a change read still out is dropped
      Object.assign(live, { view: 'list', announce: '', alert: '', after: { scroll: live.listTop, focusId: id } });
      draw();
      if (list.status === 'idle' || list.status === 'failed') void loadList();
      else if (list.stale) void loadList({ quiet: true });
    }

    async function revert() {
      const answer = one.answer;
      const dialog = dialogFor(doc);
      if (live.busy || !answer || !dialog || noteFor(answer.change)) return;
      const c = answer.change;
      const file = baseName(c.path);
      const who = str(o.nameOf ? o.nameOf(c.prompter_member_id) : '') || jt('team.changes.aMember', 'a member');
      const time = o.timeText ? str(o.timeText(c.at)) : '';
      const message = c.status === 'created' ? jt('team.changes.confirmCreated', 'Remove {file}? {who} created it at {time}. The revert shows in Changes too, so you can undo it.', { file, who, time })
        : jt('team.changes.confirmModified', 'Put {file} back as it was before {who}’s edit at {time}? The revert shows in Changes too, so you can undo it.', { file, who, time });
      live.busy = true; // the dialog is open: a second press does nothing
      let yes;
      try {
        yes = await dialog.confirm({ title: jt('team.changes.confirmTitle', 'Revert this change?'), message, confirmLabel: jt('team.changes.confirmLabel', 'Revert file'),
          cancelLabel: jt('common.cancel', 'Cancel'), variant: 'danger' });
      } catch (_error) { yes = false; }
      if (live.disposed) return;
      if (!yes) { live.busy = false; return; }
      draw();
      const result = await ask('projectChangeRevert', withScope({ snapshot_id: c.snapshot_id }));
      if (live.disposed) return;
      live.busy = false;
      if (result && result.ok === true) { live.announce = jt('team.changes.reverted', 'Reverted {file}.', { file }); live.alert = ''; list.stale = true; } else { live.alert = errorText(failure(result)); live.announce = ''; }
      if (live.view === 'change' && live.changeId === c.snapshot_id) { draw(); await loadChange({ quiet: true }); }
    }

    function onClick(event) {
      const target = event.target && event.target.closest ? event.target.closest('[data-changes-action]') : null;
      if (!target || target.disabled || !el.contains(target)) return;
      switch (target.dataset.changesAction) {
        case 'open': openChange(target.dataset.snapshotId, list.changes.find((c) => c.snapshot_id === target.dataset.snapshotId)); return;
        case 'more': if (!list.paging && list.changes.length) void loadList({ quiet: true, before: list.changes[list.changes.length - 1].snapshot_id }); return;
        case 'retry': if (live.view === 'list') void loadList(); else void loadChange(); return;
        case 'back': back(); return;
        case 'revert': void revert(); return;
        default:
      }
    }
    function onScope(event) {
      const d = event.detail;
      if (!d || d.id !== segId || (d.value !== 'session' && d.value !== 'project') || d.value === live.scope) return;
      resetList(d.value);
      void loadList();
    }
    // The host says this project's changes moved: this chat's list reads again when the change was here (or the project's), and an open change too.
    // A turn that writes many files sends a push per file: a hidden pane only notes it (`show` reads again), and a read
    // already out takes the pushes that came meanwhile as one more read when it lands.
    const flying = { list: false, change: false };
    const queued = { list: false, change: false };
    function soon(kind) {
      if (flying[kind]) { queued[kind] = true; return; }
      flying[kind] = true;
      (kind === 'list' ? loadList({ quiet: true }) : loadChange({ quiet: true })).finally(() => {
        flying[kind] = false;
        if (queued[kind] && !live.disposed) { queued[kind] = false; soon(kind); }
      });
    }
    function onPush(event) {
      if (live.disposed || !isChangesPush(event, teamId, projectId) || list.status === 'idle') return;
      if (el.hidden) { list.stale = true; return; }
      if (live.scope === 'project' || event.session_id == null || event.session_id === sessionId) soon('list');
      if (live.view === 'change') soon('change');
    }

    el.addEventListener('click', onClick);
    el.addEventListener('inv-segmented-change', onScope);
    const off = typeof o.listen === 'function' ? o.listen(onPush) : null;

    return {
      /** No argument: the list in the scope last used. `{ scope: 'project', path }`: that list, the newest row for the path focused. `{ snapshotId }`: that change. */
      show(opts) {
        if (live.disposed) return;
        const a = opts && typeof opts === 'object' ? opts : {};
        el.setAttribute('aria-label', jt('team.changes.label', 'Changes in {project}', { project: project() }));
        if (typeof a.snapshotId === 'string' && a.snapshotId) { openChange(a.snapshotId, null); return; }
        const fresh = (a.scope === 'session' || a.scope === 'project') && a.scope !== live.scope;
        if (fresh) resetList(a.scope);
        live.changeToken += 1;
        Object.assign(live, { view: 'list', announce: '', alert: '', after: typeof a.path === 'string' && a.path ? { focusPath: a.path } : null });
        void loadList({ quiet: !fresh });
      },
      refresh() {
        if (live.disposed || list.status === 'idle') return;
        void loadList({ quiet: true });
        if (live.view === 'change') void loadChange({ quiet: true });
      },
      /** Esc while a change is open goes back to the list; otherwise false (the column's own Esc closes it). */
      key(event) {
        if (live.disposed || live.view !== 'change' || !writes.isCloseKey(event)) return false;
        event.preventDefault();
        back();
        return true;
      },
      focus() {
        if (live.after && live.after.focusPath) return;
        const target = live.view === 'change' ? el.querySelector('[data-changes-action="back"]') : el.querySelector('.inv-segmented-option[aria-checked="true"]');
        if (target) target.focus({ preventScroll: true });
      },
      dispose() {
        if (live.disposed) return;
        live.disposed = true;
        live.listToken += 1;
        live.changeToken += 1;
        el.removeEventListener('click', onClick);
        el.removeEventListener('inv-segmented-change', onScope);
        if (typeof off === 'function') off();
        el.innerHTML = '';
      },
    };
  }

  return { createChangesPane, byLine, lineParts, revertNote, isChangesPush, SNAPSHOT_PROJECT_MAX_BYTES, SNAPSHOT_KEEP_FILE_MAX_BYTES };
});
