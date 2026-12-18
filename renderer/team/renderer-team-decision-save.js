/* "Save as decision" from a message menu (row 223 Phase 4, change C6): the menu item, the small form under the message and the
 * save, shared by a channel's message menu (renderer-team-message-actions.js) and a Project Chat row's menu
 * (renderer-team-project-actions.js). Those two files only add the item and ask this module for the form.
 *
 * - `menuItem` is the item: greyed (never hidden) with its reason outside a project, for a reader, on an answer not saved yet
 *   and while this view knows the project holds 30 decisions (read when a form opens or saves, through the one reader of
 *   renderer-team-project-data.js, kept until a `brain` push of the store says the decisions changed, never read on a menu open).
 * - `open` fills the form: the title is the first non-empty line of the message's plain text (cut to 120 code points), the
 *   body its plain text (cut to 1000). `plainText` is the displayed text: mentions as names, link tokens gone, never raw wire tokens.
 * - One form is open at a time per view, mounted in the shared centered Team modal (`renderer-team-modal.js`) so the row
 *   behind it never shifts. `html` and `sig` remain empty strings for caller compatibility; typing updates the Save button
 *   in place without redrawing. Esc and Cancel close it without a call and give the focus back to the row.
 * - Save reads the brief's rev (`projectDecisionsList`), then `projectDecisionAdd` with it and the message's `source_ref`.
 *   A `team_brain_conflict` reads again and sends once more; a second one, or any refusal, keeps the form and its text and
 *   says the reason under it. Success closes the form and says so in the caller's toast.
 * Message text and names are data: values set through the inventory text field, sentences escaped. No text in any log. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-common'));
    return;
  }
  root.rendererTeamDecisionSave = factory(root.rendererTeamCommon);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (common) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  const WIRE = /<@(member_[A-Za-z0-9_-]{1,64}|jenny|channel)>/g;
  const LINK_TOKEN = /jenny-team:[A-Za-z0-9_/-]+/gu;
  const NO_ANSWER = { code: '', reason: 'team_chat_answer_invalid' };

  const { load, isolate } = common;
  const teamModal = () => globalThis.rendererTeamModal || (typeof module === 'object' && module.exports ? require('./renderer-team-modal') : null);
  const dataModule = load('rendererTeamProjectData', './renderer-team-project-data');
  const { TITLE_MAX, BODY_MAX, DECISIONS_MAX } = dataModule.BOUNDS;
  // The project store's `subscribe`, when the caller names none: the pushes that outdate the count.
  function storeListen() {
    try {
      const holder = load('rendererTeamProjectStore', './renderer-team-project-store');
      const store = holder && holder.getProjectStore ? holder.getProjectStore() : null;
      return store && typeof store.subscribe === 'function' ? (fn) => store.subscribe(fn) : null;
    } catch (_error) { return null; }
  }
  // At most `max` code points: a surrogate pair is never cut in two.
  function cut(text, max) {
    const whole = String(text == null ? '' : text);
    const chars = Array.from(whole);
    return chars.length > max ? chars.slice(0, max).join('') : whole;
  }
  const firstLine = (text) => common.firstLine(text).replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim();

  // The text as it is shown: a mention as `@Name` (`nameOf(id)` may answer ''), a link to another message gone.
  function plainText(text, nameOf = () => '') {
    return String(text == null ? '' : text).replace(WIRE, (token, id) => {
      if (id === 'jenny') return '@Jenny';
      if (id === 'channel') return '@channel';
      return '@' + (nameOf(id) || jt('team.chat.formerMember', 'Former member'));
    }).replace(LINK_TOKEN, '').replace(/[ \t]+$/gmu, '').trim();
  }

  function findRow(root, key) {
    if (!root || !key) return null;
    const isTurn = key.startsWith('turn:');
    const isMsg = key.startsWith('msg:');
    const id = isTurn ? key.slice(5) : isMsg ? key.slice(4) : key;
    for (const el of root.querySelectorAll('[data-message-id], [data-turn-id], [data-key]')) {
      if (isTurn ? el.dataset.turnId === id : isMsg ? el.dataset.messageId === id : (el.dataset.messageId === id || el.dataset.key === id)) return el;
    }
    return null;
  }

  // `root`: the view element that owns the target rows. `call(method, payload)`: the team's call (adds the team id).
  // `errorText(error)`: a refusal's sentence. `say(text)`: the toast. `focusRow(key)`: restores focus to the message's row.
  // `listen(fn) -> unsubscribe`: the project store's `subscribe` (default: the app's).
  function createDecisionSave({ root, call, errorText, say, focusRow, listen = storeListen(), hasTarget = null }) {
    let form = null; // { seq, key, tracked, project: { id, name }, ref, title, body, busy, error }
    let seq = 0;
    let count = null; // { projectId, n }: the decisions the last read counted, until a brain push drops it
    let disposed = false;
    const reader = dataModule.createReader({ call });
    const targetGone = (f) => !root || root.isConnected === false || (typeof hasTarget === 'function' && !hasTarget(f.key)) || (f.tracked && !findRow(root, f.key));
    const modalApi = teamModal();
    const modal = modalApi ? modalApi.createModalHost({
      id: 'team-decision-save',
      doc: () => root.ownerDocument,
      onAction: (id) => { if (id === 'save') void save(); },
      onClose: () => { form = null; },
      onInput,
      canClose: () => !(form && form.busy),
    }) : null;
    const unlisten = typeof listen === 'function' ? listen((change) => {
      reader.hear(change);
      if (change && change.type === 'brain' && count && count.projectId === change.project_id) count = null;
      if (form && !form.busy && targetGone(form)) close(false);
    }) : null;

    const fieldHtml = (options) => { const field = load('inventoryTextField', '../inventory/text-field'); return field ? field(options) : ''; };

    const fullWords = () => errorText({ code: '', reason: 'team_brain_full' });
    // The decisions held at the last read of this project, until a brain push; null when unknown.
    const knownCount = (projectId) => (count && count.projectId === projectId ? count.n : null);
    function noteList(projectId, answer) {
      if (answer && answer.ok === true && Array.isArray(answer.decisions)) count = { projectId, n: answer.decisions.length };
    }
    async function ask(method, payload) {
      try { return await call(method, payload); } catch (_error) { return null; }
    }

    // ---------------------------------------------------------------- the menu item

    // `project`: { id, name } or null outside a project; `writer`: this person writes in it; `unsaved`: why the message has no id yet.
    function menuItem({ project, writer, unsaved = '', open }) {
      let why = '';
      if (!project || !project.id) why = jt('team.decision.notProject', 'Decisions belong to a project. Save one from a project’s channel or a Project Chat.');
      else if (!writer) why = jt('team.decision.onlyWriters', 'Only {project}’s writers and admins can save decisions.', { project: isolate(project.name) });
      else if (unsaved) why = unsaved;
      else if (knownCount(project.id) >= DECISIONS_MAX) why = fullWords();
      return { value: 'save-decision', label: jt('team.decision.save', 'Save as decision'), ...(why ? { disabled: true, description: why } : {}), action: open };
    }

    // ---------------------------------------------------------------- the form

    const saveOff = (f) => f.busy || !f.title.trim();
    const html = () => '';
    const sig = () => '';

    function modalSpec() {
      const f = form;
      if (!f || disposed) return null;
      const bodyHtml = '<div class="team-modal-form" data-decision-form>'
        + fieldHtml({ id: 'team-decision-title', dataset: { 'decision-field': 'title' }, spellcheck: false, value: f.title, disabled: f.busy, label: jt('team.decision.title', 'Decision title') })
        + fieldHtml({ id: 'team-decision-body', dataset: { 'decision-field': 'body' }, multiline: true, rows: 3, spellcheck: true, value: f.body, disabled: f.busy, label: jt('team.decision.body', 'What was agreed'),
          hint: jt('team.decision.hint', 'Saved to {project}’s decisions with a link to this message. Jenny reads it from the next turn.', { project: isolate(f.project.name) }) })
        + (f.error ? '<p class="team-promote__error team-set-note" role="alert">' + escapeHtml(f.error) + '</p>' : '')
        + '</div>';
      return {
        key: 'decision:' + f.seq,
        title: jt('team.decision.group', 'Save as decision'),
        bodyHtml,
        actions: [
          { id: 'cancel', label: jt('team.decision.cancel', 'Cancel'), disabled: f.busy },
          { id: 'save', label: jt('team.decision.submit', 'Save decision'), variant: 'primary', disabled: saveOff(f) },
        ],
        initialFocus: 'field',
        submitAction: 'save',
        canClose: () => !(form && form.busy),
        restoreFocus: () => { if (!disposed && f.key && typeof focusRow === 'function') focusRow(f.key); },
      };
    }

    function syncModal() { if (modal) modal.sync(modalSpec()); }

    function focusField(name) {
      const mount = modal && modal.mount();
      const el = mount && mount.querySelector('[data-decision-form] [data-decision-field="' + name + '"]');
      if (el && !el.disabled) el.focus();
    }

    function close(refocus) {
      form = null;
      if (modal) modal.close({ restore: Boolean(refocus) });
    }

    // Reads the project's decisions once for the count; a form already full says so at once.
    async function readCount(f) {
      const answer = await reader.read('decisions', { project_id: f.project.id });
      if (disposed) return;
      noteList(f.project.id, answer);
      if (form === f && !f.busy && targetGone(f)) { close(false); return; }
      if (form === f && !f.busy && !f.error && knownCount(f.project.id) >= DECISIONS_MAX) { f.error = fullWords(); syncModal(); }
    }

    // `key`: the row's key in the caller's view; `project`: { id, name }; `ref`: the `source_ref`; `text`: the message's text as sent;
    // `nameOf(id)`: a member's name or ''.
    function open({ key, project, ref, text, nameOf }) {
      if (disposed || !project || !project.id) return false;
      const plain = plainText(text, nameOf);
      const f = { seq: (seq += 1), key, tracked: Boolean(findRow(root, key)), project: { id: project.id, name: project.name }, ref, title: cut(firstLine(plain), TITLE_MAX), body: cut(plain, BODY_MAX), busy: false, error: '' };
      form = f;
      syncModal();
      void readCount(f);
      return true;
    }

    // Reads the rev, then adds. A conflict is the caller's to retry.
    async function attempt(f) {
      const ids = { project_id: f.project.id };
      reader.invalidate(ids, ['decisions']); // the rev sent must be the host's now, never a cached one
      const listed = await reader.read('decisions', ids);
      noteList(f.project.id, listed);
      if (!listed || listed.ok !== true || !Number.isSafeInteger(listed.rev)) return listed || { ok: false, error: NO_ANSWER };
      const added = await ask('projectDecisionAdd', { ...ids, expected_rev: listed.rev, title: f.title.trim(), body: f.body.trim(), source_ref: f.ref });
      reader.invalidate(ids, ['brief', 'decisions']); // the host has answered: what was read is outdated
      return added;
    }

    async function save() {
      const f = form;
      if (!f || f.busy || !f.title.trim()) return;
      if (targetGone(f)) { close(false); return; }
      f.busy = true;
      f.error = '';
      syncModal();
      let answer = await attempt(f);
      if (answer && answer.ok === false && answer.error && answer.error.reason === 'team_brain_conflict' && !disposed) answer = await attempt(f);
      if (disposed || form !== f) return;
      f.busy = false;
      if (answer && answer.ok === true) {
        noteList(f.project.id, answer);
        close(true);
        say(jt('team.decision.saved', 'Saved to {project}’s decisions.', { project: isolate(f.project.name) }));
        return;
      }
      f.error = errorText((answer && answer.error) || NO_ANSWER);
      syncModal();
      focusField('title');
    }

    function onInput(event, mountRoot) {
      const field = event.target && event.target.dataset ? event.target.dataset.decisionField : '';
      if (!form || !field) return;
      if (field === 'title') form.title = cut(event.target.value, TITLE_MAX); else form.body = cut(event.target.value, BODY_MAX);
      const button = mountRoot && mountRoot.querySelector('[data-step-modal-action="save"]');
      if (button) button.disabled = saveOff(form);
    }

    return {
      menuItem, open, html, sig,
      close: () => close(false),
      isOpen: () => Boolean(form),
      key: () => (form ? form.key : ''),
      dispose() {
        disposed = true;
        form = null;
        if (modal) modal.dispose();
        if (typeof unlisten === 'function') unlisten();
        reader.dispose();
      },
    };
  }

  return { createDecisionSave, plainText, cut, TITLE_MAX, BODY_MAX, DECISIONS_MAX };
});
