/* Team tab: a project page's "Brief for Jenny" and "Decisions" (row 223 Phase 4, C5; TEAM_PROJECT_BRAIN_SPEC 3.1, D1 A, D2 A).
 *
 * Two sections for every member of the project, first in Settings. The brief is one text Jenny reads in every Project Chat of the
 * project and when someone asks @Jenny in its channels, plus one switch that adds JENNY.md from the project folder. The decisions are
 * short agreed items (at most 30), newest first by the day they last changed, each with where it came from. Writers and admins edit
 * the brief and add, edit and archive decisions; only project admins restore and delete (delete asks first); readers read, and every
 * control that does not apply is greyed with its reason as its title, never hidden (the page says a role's reason once for the whole
 * group, row 231 D4 A: no visible line here; a missing precondition, no project files, is the JENNY.md row's own help).
 *
 * The brief and the decisions are one document on the host with one revision. Every write names the revision last read (`expected_rev`).
 * The brief editor sends the revision read when it opened; a `team_brain_conflict` keeps the person's text, reads again, says who
 * saved first and offers "Show {name}’s version", "Save over it" (sends the re-read revision) and Cancel. A decision write that meets
 * a conflict says so and reads again. The JENNY.md switch saves at once with the saved text unchanged. One call at a time, the focus goes back to the control that was used, a `brain_changed` push reads both again when its
 * revision is newer and leaves an open editor or form alone. Off on this host (`team_brain_off`): one fact line, no controls.
 * Nothing is kept outside this instance; `dispose()` drops it all and ignores late answers. Host and member text is untrusted: the
 * brief goes through the sanitizing markdown path (`markdownUtils.renderMarkdown`), everything else through `escapeHtml`.
 *
 * `createBrain({ teamId, projectId, call, reader, isAdmin(), canWrite(), projectName(), nameOf(id), conversationTitle(sessionId), timeText(ms),
 * errorText(error), onChange(), channelName(channelId), open(intent) })` -> { rows(), onClick(event), onInput(target), onKeydown(event),
 * onToggle(event), refresh(rev), reveal(decisionId), dispose() }; the handlers answer true when the event was this part's. `reader` is the page's
 * one read of the brief and the decisions (renderer-team-project-data.js); alone the part makes its own. `channelName` and `open` default
 * to the chat store's names and the notify module's intents. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-project-column'), require('./renderer-team-project-data'));
    return;
  }
  root.rendererTeamProjectBrain = factory(root.rendererTeamProjectColumn, root.rendererTeamProjectData);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (column, dataModule) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const teamModal = () => globalThis.rendererTeamModal || (typeof module === 'object' && module.exports ? require('./renderer-team-modal') : null);

  const { BRIEF_MAX, TITLE_MAX, BODY_MAX, DECISIONS_MAX } = dataModule.BOUNDS; // the host's text bounds, counted in code points: one table
  const { points } = dataModule;
  const HELD_MAX = 60;
  const JUMP_MS = 2400; // the tint a revealed decision keeps (the channel's jump rule)
  const SLOT = '⁣';
  const MARKDOWN_OPTIONS = Object.freeze({ mermaid: 'plain', images: 'omit', inlinePaths: false }); // renderer-team-message-row.js
  const ID = Object.freeze({ edit: 'teamBrainEdit', field: 'teamBrainField', md: 'teamBrainJennyMd', add: 'teamBrainNew', heading: 'teamBrainTitle',
    body: 'teamBrainBody', row: 'teamBrainEdit-', show: 'teamBrainShow' });
  let brainSeq = 0;

  function inv() { return globalThis.inventory || {}; }
  const panelMenus = () => globalThis.rendererTeamPanelMenus || (typeof require === 'function' ? (() => { try { return require('./renderer-team-panel-menus'); } catch (_e) { return null; } })() : null);
  const settingsRow = (options) => (inv().settingsField || (typeof require === 'function' ? require('../inventory/settings-field') : null))({ variant: 'row', ...options });
  const textField = (options) => (globalThis.inventoryTextField || (typeof require === 'function' ? require('../inventory/text-field') : null))(options);
  const tag = () => globalThis.jennyI18n?.tag?.() || undefined;
  const number = (n) => Number(n || 0).toLocaleString(tag());
  const isoMs = (iso) => { const ms = Date.parse(iso); return Number.isFinite(ms) ? ms : 0; };
  const str = (value) => (typeof value === 'string' ? value : '');

  // The brief as sanitized markdown. The last few are kept, so a redraw of the same brief renders nothing again.
  const rendered = new Map();
  function markdown(source) {
    const md = (globalThis.window && globalThis.window.markdownUtils) || globalThis.markdownUtils || null;
    const render = md && typeof md.renderMarkdown === 'function' ? md.renderMarkdown : null;
    const held = rendered.get(source);
    if (held && held.render === render) return held.html;
    const html = String((render ? render.call(md, source, MARKDOWN_OPTIONS) : '<p>' + escapeHtml(source) + '</p>') || '').trim();
    rendered.set(source, { render, html });
    if (rendered.size > 40) rendered.delete(rendered.keys().next().value);
    return html;
  }
  function channelNameOf(channelId) {
    try {
      const chat = globalThis.rendererTeamChatStore && globalThis.rendererTeamChatStore.getChatStore();
      return chat ? chat.nameOf(channelId) : '';
    } catch (_error) { return ''; }
  }
  function openIntent(intent) {
    const notify = globalThis.rendererTeamNotify;
    if (notify && typeof notify.request === 'function') notify.request(intent);
  }

  // ------------------------------------------------------------ what the host sent, checked

  function shapeBrief(brief) {
    return { text: str(brief.text), updated_by: str(brief.updated_by), updated_at: str(brief.updated_at), include_jenny_md: brief.include_jenny_md === true };
  }
  // The message the decision was saved from rides along, so its link opens the chat or channel at that message.
  const messageOf = (ref) => (typeof ref.message_id === 'string' && ref.message_id.length > 0 && ref.message_id.length <= 200 ? ref.message_id : '');
  function shapeSource(ref) {
    if (ref && ref.kind === 'message' && typeof ref.channel_id === 'string') return { kind: 'message', channel_id: ref.channel_id, message_id: messageOf(ref) };
    if (ref && ref.kind === 'turn' && typeof ref.session_id === 'string') return { kind: 'turn', session_id: ref.session_id, message_id: messageOf(ref) };
    return null;
  }
  // Newest first by `updated_at`; the later one in the host's list first when two share a moment.
  function shapeDecisions(list) {
    return list.slice(0, HELD_MAX).map((d, index) => (d && typeof d === 'object' && typeof d.id === 'string' ? { id: d.id, title: str(d.title), body: str(d.body),
      created_by: str(d.created_by), updated_at: str(d.updated_at), source: shapeSource(d.source_ref), gone: d.source_gone === true, archived: d.archived === true, index } : null))
      .filter(Boolean).sort((a, b) => isoMs(b.updated_at) - isoMs(a.updated_at) || b.index - a.index);
  }

  function createBrain({ teamId, projectId, call, reader, isAdmin, canWrite, projectName, nameOf, conversationTitle, timeText, errorText, onChange,
    // The project's own channel (`chan_<project id>`) is named after the project, as the rail names it; the chat store names a sub-channel.
    channelName = (channelId) => (channelId === 'chan_' + projectId && typeof projectName === 'function' ? projectName() : channelNameOf(channelId)), open = openIntent }) {
    const ids = { team_id: teamId, project_id: projectId };
    // The page's reader holds one read of the brief and of the decisions for every section; with none, this part reads alone.
    const own = !reader;
    const rd = reader || dataModule.createReader({ call });
    let data = null; // { rev, brief, decisions, mdAvailable } from the last good answer
    let off = false;
    let readError = '';
    let busy = false;
    let reading = null;
    let again = false;
    let disposed = false;
    let editor = null; // { text, rev, conflict: null | { rev, by, text, show } }
    let form = null; // { id ('' for a new one), title, body }
    let confirm = ''; // the archived decision whose delete is being asked about
    let archivedOpen = false;
    let want = ''; // a decision to bring into view once the read has landed
    let jumped = ''; // the decision that keeps the jump tint
    let jumpTimer = null;
    let unchanged = false; // the last read brought what is already held
    let modalSig = '';
    let lastModal = null;
    let inNotify = false;
    const brainId = String(++brainSeq);
    let boundDoc = null;
    const notes = { brief: '', decisions: '' };

    const said = (answer) => errorText(answer && answer.error ? answer.error : { reason: 'team_unavailable' });
    const reasonOf = (answer) => (answer && answer.error && answer.error.reason) || '';
    const project = () => column.clean(projectName());
    const mayWrite = () => canWrite() && !busy;

    // ------------------------------------------------------------ reading

    function goOff() { off = true; data = null; editor = null; form = null; confirm = ''; readError = ''; }

    function absorb(brief, list) {
      unchanged = false;
      const refused = [brief, list].find((answer) => !answer || answer.ok !== true);
      if (refused) {
        if (reasonOf(refused) === 'team_brain_off') goOff(); else readError = said(refused);
        return false;
      }
      if (!brief.brief || typeof brief.brief !== 'object' || !Array.isArray(list.decisions) || !Number.isSafeInteger(brief.rev) || !Number.isSafeInteger(list.rev)) {
        readError = said(null);
        return false;
      }
      // The older revision of the two: a write between the reads then meets the conflict path instead of hiding a change.
      const next = { rev: Math.min(brief.rev, list.rev), brief: shapeBrief(brief.brief), decisions: shapeDecisions(list.decisions), mdAvailable: brief.jenny_md_available === true };
      let same = Boolean(data) && !off && !readError && JSON.stringify([next.brief, next.decisions, next.mdAvailable]) === JSON.stringify([data.brief, data.decisions, data.mdAvailable]);
      off = false;
      readError = '';
      data = next;
      // Its decision is gone: deleted, the typed text stays (selectable) until dismissed; archived, the form closes.
      if (form && form.id && !form.gone) {
        const held = data.decisions.find((d) => d.id === form.id);
        if (!held) { form.gone = true; same = false; } else if (held.archived) { form = null; same = false; }
      }
      if (confirm && !data.decisions.some((d) => d.id === confirm && d.archived)) { confirm = ''; same = false; }
      unchanged = same;
      return true;
    }

    // Resolves to whether both answers were good. A read asked for while one is out reads again after it.
    function read() {
      if (disposed) return Promise.resolve(false);
      if (reading) { again = true; return reading; }
      reading = Promise.all([rd.read('brief', ids), rd.read('decisions', ids)]).then(([brief, list]) => {
        reading = null;
        if (disposed) return false;
        const ok = absorb(brief, list);
        if (again) { again = false; void read(); }
        if (!unchanged) redraw();
        apply();
        return ok;
      });
      return reading;
    }

    // `rev`: the pushed revision; one this part already holds reads nothing. Alone (no page reader) it reads afresh.
    function refresh(rev) {
      if (disposed || (Number.isSafeInteger(rev) && data && rev <= data.rev)) return null;
      if (own) rd.invalidate(ids, ['brief', 'decisions']);
      return read();
    }

    // ------------------------------------------------------------ writing

    function take(answer) {
      if (!answer || answer.ok !== true || !answer.brief || typeof answer.brief !== 'object' || !Array.isArray(answer.decisions) || !Number.isSafeInteger(answer.rev)) return false;
      data = { rev: answer.rev, brief: shapeBrief(answer.brief), decisions: shapeDecisions(answer.decisions), mdAvailable: data ? data.mdAvailable : false };
      return true;
    }

    // One write. The good answer is the new state (the caller closes what it opened and redraws); a refusal comes back as is.
    async function send(scope, method, extra) {
      if (busy || disposed || !data) return null;
      const synced = Boolean(editor) && !editor.conflict && editor.rev === data.rev; // nobody else wrote since the editor opened
      busy = true;
      notes[scope] = '';
      redraw();
      const answer = await call(method, { ...ids, ...extra });
      if (disposed) return null;
      busy = false;
      rd.invalidate(ids, ['brief', 'decisions']); // what the host holds has moved (or may have): the next read asks afresh
      if (take(answer)) {
        if (synced && editor) editor.rev = data.rev; // this person's own write does not make their open editor stale
        return answer;
      }
      return answer && answer.ok === false ? answer : { ok: false, error: { reason: 'team_unavailable' } };
    }

    async function refused(scope, answer, focusId) {
      const reason = reasonOf(answer);
      if (reason === 'team_brain_off') goOff(); else notes[scope] = said(answer);
      if (reason === 'team_brain_conflict') await read();
      redraw(focusId);
    }

    async function saveBrief(again = false) {
      if (!editor || !canWrite() || busy || !data || points(editor.text) > BRIEF_MAX) return;
      const sent = editor;
      const answer = await send('brief', 'projectBriefSet', { expected_rev: sent.conflict ? sent.conflict.rev : sent.rev, text: sent.text, include_jenny_md: data.brief.include_jenny_md });
      if (!answer || disposed) return;
      if (answer.ok) { editor = null; redraw(); return; }
      if (reasonOf(answer) !== 'team_brain_conflict') { await refused('brief', answer, ID.field); return; }
      // Someone saved first: their text is read, this person's stays.
      const ok = await read();
      if (disposed) return;
      // Only the decisions moved (the brief is as it was at open): no conflict to show, the save goes again once.
      if (ok && editor === sent && !again && !sent.conflict && data.brief.text === sent.base && data.brief.updated_at === sent.baseAt) { sent.rev = data.rev; await saveBrief(true); return; }
      if (ok && editor === sent) {
        const by = data.brief.updated_by ? nameOf(data.brief.updated_by) : jt('team.brain.teammate', 'A teammate');
        sent.conflict = { rev: data.rev, by, text: data.brief.text, show: Boolean(sent.conflict && sent.conflict.show) };
      } else notes.brief = said(answer);
      redraw(ID.field);
    }

    async function toggleMd() {
      if (!mayWrite() || !data || !data.mdAvailable) return;
      const answer = await send('brief', 'projectBriefSet', { expected_rev: data.rev, text: data.brief.text, include_jenny_md: !data.brief.include_jenny_md });
      if (answer && answer.ok) redraw(ID.md); else if (answer) await refused('brief', answer, ID.md);
    }

    async function decide(method, extra, after, focusId) {
      if (!data) return;
      const answer = await send('decisions', method, { expected_rev: data.rev, ...extra });
      if (!answer) return;
      if (answer.ok) { if (after) after(); redraw(focusId); } else await refused('decisions', answer, focusId);
    }

    const formOver = () => Boolean(form) && (points(form.title) > TITLE_MAX || points(form.body) > BODY_MAX);
    function saveForm() {
      if (!form || form.gone || !canWrite() || busy || !data) return;
      const title = form.title.trim();
      if (!title || formOver()) return;
      const { id, body } = form;
      const done = () => { form = null; };
      if (!id) { void decide('projectDecisionAdd', { title, body }, done, ''); return; }
      const held = data.decisions.find((d) => d.id === id);
      const changes = { ...(held && held.title !== title ? { title } : {}), ...(held && held.body !== body ? { body } : {}) };
      if (!Object.keys(changes).length) { done(); redraw(); return; }
      void decide('projectDecisionUpdate', { decision_id: id, ...changes }, done, '');
    }

    // ------------------------------------------------------------ drawing

    const note = (...lines) => lines.filter(Boolean).map((line) => '<p class="team-set-note" role="status">' + escapeHtml(line) + '</p>').join('');
    const fact = (line) => '<p class="team-page__fact">' + escapeHtml(line) + '</p>';
    const section = (name, heading, body, count = '') => '<section data-team-project-section="' + name + '" data-brain-id="' + brainId + '"><h4 class="team-sec-quiet">' + escapeHtml(heading)
      + (count ? ' <span class="team-set-count">' + escapeHtml(count) + '</span>' : '') + '</h4>' + body + '</section>';
    function btn(action, label, { variant = 'secondary', title = label, disabled = false, id = '', dataset = {}, pressed } = {}) {
      return inv().actionButton({ label, variant, size: 'sm', title, disabled, domId: id, ariaPressed: pressed, dataset: { 'project-action': action, ...dataset } });
    }
    const readerWhy = (what) => (what === 'brief' ? jt('team.brain.readerBrief', 'Only {project}’s writers and admins can change the brief.', { project: project() })
      : jt('team.brain.readerDecisions', 'Only {project}’s writers and admins can change decisions.', { project: project() }));
    const hintText = (value) => (points(value) > BRIEF_MAX ? jt('team.brain.hintOver', '{count} of {max} characters. That is too long to save.', { count: number(points(value)), max: number(BRIEF_MAX) })
      : jt('team.brain.hint', '{count} of {max} characters. Jenny reads the saved brief, from the next turn.', { count: number(points(value)), max: number(BRIEF_MAX) }));
    const overText = () => (formOver() ? jt('team.brain.tooLong', 'That is too long to save.') : '');
    const archivedOf = (id) => (data ? data.decisions.find((d) => d.id === id && d.archived) || null : null);
    const hasModal = () => Boolean(editor || form || confirm);
    function prune() {
      if (disposed || off || !data) { editor = null; form = null; confirm = ''; return; }
      if (busy) return;
      if (editor && !canWrite()) editor = null;
      if (form && (!canWrite() || (!form.id && data.decisions.length >= DECISIONS_MAX))) form = null;
      if (confirm && (!isAdmin() || !archivedOf(confirm))) confirm = '';
    }
    function modalEntry() {
      const pair = (id, label, disabled) => [{ id: 'cancel', label: jt('team.brain.cancel', 'Cancel'), disabled: busy }, { id, label, variant: 'primary', disabled }];
      if (editor) {
        const c = editor.conflict;
        const theirs = c && c.show ? '<div class="team-brief__theirs chat-bubble-markdown" role="region" dir="auto" aria-label="' + escapeHtml(jt('team.brain.theirs', '{name}’s version', { name: c.by })) + '">' + markdown(c.text) + '</div>' : '';
        const conflict = c ? '<p class="team-brief__conflict" role="alert">' + escapeHtml(jt('team.brain.conflict', '{name} saved the brief while you were editing. Your text is still here.', { name: c.by })) + '</p>' : '';
        const long = points(editor.text) > BRIEF_MAX;
        const footerLeadHtml = c ? btn('brain-show', jt('team.brain.show', 'Show {name}’s version', { name: c.by }), { id: ID.show, pressed: c.show }) : '';
        const bodyHtml = '<div class="team-modal-form team-brief__editor">' + textField({ id: ID.field, label: jt('team.brain.briefLabel', 'Brief for Jenny'), value: editor.text, multiline: true, rows: 7,
          readonly: busy, hint: hintText(editor.text), dataset: { 'brain-field': 'brief' } }) + theirs + conflict + note(notes.brief) + '</div>';
        return { sig: ['brief', busy, notes.brief, c ? [c.rev, c.by, c.show, c.text].join(':') : ''].join('\0'), meta: { kind: 'brief' },
          spec: { key: 'brief', wide: true, title: jt('team.brain.edit', 'Edit brief'), bodyHtml, footerLeadHtml, initialFocus: '#' + ID.field, submitAction: c ? 'over' : 'save',
            actions: pair(c ? 'over' : 'save', c ? jt('team.brain.over', 'Save over it') : jt('team.brain.save', 'Save'), busy || long) } };
      }
      if (form) {
        const gone = form.gone === true;
        const bodyHtml = '<div class="team-modal-form team-brain__form">'
          + (gone ? '<p class="team-set-note" role="alert">' + escapeHtml(jt('team.brain.deletedEditing', 'This decision was deleted while you were editing it.')) + '</p>' : '')
          + textField({ id: ID.heading, label: jt('team.brain.titleLabel', 'Decision title'), value: form.title, readonly: busy || gone, dataset: { 'brain-field': 'title' } })
          + textField({ id: ID.body, label: jt('team.brain.bodyLabel', 'What was agreed'), value: form.body, multiline: true, rows: 3, readonly: busy || gone, dataset: { 'brain-field': 'body' } })
          + '<p class="team-set-note team-brain__over" role="status" data-brain-over>' + escapeHtml(overText()) + '</p>' + note(notes.decisions) + '</div>';
        return { sig: ['form', form.id, gone, busy, notes.decisions].join('\0'), meta: { kind: 'form', id: gone ? '' : form.id },
          spec: { key: 'form:' + (form.id || 'new'), title: form.id ? jt('team.brain.editDecisionTitle', 'Edit decision') : jt('team.brain.new', 'New decision'), bodyHtml,
            initialFocus: '#' + ID.heading, submitAction: gone ? '' : 'save', actions: pair('save', jt('team.brain.save', 'Save'), busy || gone || !form.title.trim() || formOver()) } };
      }
      if (!confirm) return null;
      const held = archivedOf(confirm);
      const title = held ? column.clean(held.title, TITLE_MAX) : '';
      return { sig: ['delete', confirm, title, busy, notes.decisions].join('\0'), meta: { kind: 'delete', id: confirm },
        spec: { key: 'delete:' + confirm, tone: 'danger', title: jt('team.brain.deleteDecisionTitle', 'Delete decision'), bodyHtml: note(notes.decisions),
          summary: jt('team.brain.deleteConfirm', 'Delete “{title}”? This can’t be undone.', { title }), actions: pair('delete', jt('team.brain.deleteGo', 'Delete'), busy) } };
    }
    function restoreFocus() {
      const prev = lastModal;
      lastModal = null;
      const doc = globalThis.document;
      if (!prev || !doc || disposed) return null;
      const ok = (el) => (el && !el.disabled ? el : null);
      const head = (sec) => { const h = doc.querySelector('[data-team-project-section="' + sec + '"] > h4'); if (h) h.setAttribute('tabindex', '-1'); return h; };
      if (prev.kind === 'brief') return ok(doc.getElementById(ID.edit)) || head('brief');
      if (prev.kind === 'delete') {
        const btns = [...doc.querySelectorAll('[data-project-action="decision-delete"]')].filter((b) => !b.disabled);
        const hit = btns.find((b) => b.dataset.decisionId === prev.id) || btns[0] || doc.querySelector('details.team-brain__archived summary');
        if (hit) return hit;
      }
      return (prev.kind === 'form' && prev.id && ok(doc.getElementById(ID.row + prev.id))) || ok(doc.getElementById(ID.add)) || head('decisions');
    }
    const modal = teamModal().createModalHost({
      id: 'team-project-brain-modal', doc: () => globalThis.document, canClose: () => !busy, restoreFocus,
      onInput: (event) => onInput(event.target),
      onAction(actionId) {
        if (editor && (actionId === 'save' || actionId === 'over')) void saveBrief(false);
        else if (form && actionId === 'save') saveForm();
        else if (confirm && actionId === 'delete' && isAdmin() && !busy && archivedOf(confirm)) void decide('projectDecisionDelete', { decision_id: confirm }, () => { confirm = ''; }, '');
        else if (['save', 'over', 'delete'].includes(actionId)) syncModal();
      },
      onClick(event) {
        if (!event.target || !event.target.closest || !event.target.closest('[data-project-action="brain-show"]') || !editor || !editor.conflict) return;
        editor.conflict.show = !editor.conflict.show;
        syncModal();
      },
      onClose() {
        if (editor) { editor = null; notes.brief = ''; }
        if (form || confirm) { form = null; confirm = ''; notes.decisions = ''; }
        modalSig = '';
        redraw();
      },
    });
    function syncModal() {
      if (disposed) return;
      prune();
      const entry = modalEntry();
      if (!entry) { modalSig = ''; if (modal.isOpen()) modal.sync(null); return; }
      if (modal.isOpen() && entry.sig === modalSig) return;
      lastModal = entry.meta;
      modalSig = entry.sig;
      modal.open(entry.spec);
    }
    function redraw(focusId = '') {
      if (disposed) return;
      prune();
      inNotify = true;
      try { onChange(); } finally { inNotify = false; }
      syncModal();
      const next = focusId && globalThis.document ? globalThis.document.getElementById(focusId) : null;
      if (next && !next.disabled && typeof next.focus === 'function') next.focus({ preventScroll: true });
    }

    function briefRows() {
      const brief = data.brief;
      const may = canWrite();
      const who = brief.text && brief.updated_by ? jt('team.brain.savedBy', '{name} · {date}', { name: nameOf(brief.updated_by), date: timeText(isoMs(brief.updated_at)) }) : '';
      const edit = btn('brain-edit', jt('team.brain.edit', 'Edit brief'), { disabled: !may || busy, id: ID.edit, title: may ? jt('team.brain.edit', 'Edit brief') : readerWhy('brief') });
      const body = (brief.text ? '<div class="team-brief__text chat-bubble-markdown" dir="auto">' + markdown(brief.text) + '</div>'
        : fact(jt('team.brain.briefAsk', 'Tell Jenny what this project is, its conventions and what to avoid.'))) + '<div class="team-page__acts">' + edit + '</div>';
      // A reader's reason is the page's group line (the Edit button and the switch keep it as their title); no project files is this row's own.
      const noFiles = data.mdAvailable ? '' : jt('team.brain.noFiles', 'This team’s host offers no project files, so there is no JENNY.md to read.');
      const mdWhy = !may ? jt('team.brain.readerMd', 'Only {project}’s writers and admins can turn reading JENNY.md on or off.', { project: project() }) : noFiles;
      const label = jt('team.brain.mdLabel', 'Also read JENNY.md from the project folder');
      const switchHtml = settingsRow({ id: 'teamBrainMdRow', titleId: 'teamBrainMdTitle', label, className: mdWhy ? 'settings-field--unavailable' : '', reason: noFiles,
        help: jt('team.brain.mdDescription', 'JENNY.md at the top of {project}’s files, up to 8 KB.', { project: project() }),
        controlHtml: inv().toggleSwitch({ id: ID.md, domId: ID.md, bare: true, labelledBy: 'teamBrainMdTitle', checked: brief.include_jenny_md, disabled: Boolean(mdWhy) || busy, tooltip: mdWhy || label }) });
      const said = note(readError, editor ? '' : notes.brief);
      const first = brief.text.split('\n').map((line) => line.replace(/^[\s#>*-]+|[*_`]{1,3}(?=\S)|(?<=\S)[*_`]{1,3}(?!\w)/g, '').trim()).find(Boolean);
      return { brief: { now: first ? column.clean(first, 200) : jt('team.brain.nowNone', 'Nothing yet'), may, body: section('brief', jt('team.brain.briefHeading', 'Brief for Jenny'), fact(jt('team.brain.briefFact', 'Jenny reads this in every Project Chat here and when someone asks @Jenny in this project’s channels.')) + body + (who ? '<p class="team-group__who">' + escapeHtml(who) + '</p>' : '') + said) },
        notes: { now: brief.include_jenny_md ? jt('team.brain.nowMd', 'JENNY.md is read') : jt('team.brain.nowNoMd', 'JENNY.md is not read'), may, body: section('notes', label, switchHtml + said) } };
    }

    // `{name} · {date} · {source}`: the source is a link that opens the channel or the conversation, or plain words.
    function factHtml(d) {
      const ref = d.source;
      let source = escapeHtml(jt('team.brain.byHand', 'added by hand'));
      if (ref && d.gone) source = escapeHtml(jt('team.brain.sourceGone', 'The source message is gone.'));
      else if (ref) {
        const label = ref.kind === 'message' ? jt('team.brain.fromChannel', 'from #{channel}', { channel: column.clean(channelName(ref.channel_id)) || jt('team.brain.aChannel', 'a channel') })
          : jt('team.brain.fromChat', 'from {conversation}', { conversation: column.clean(conversationTitle(ref.session_id)) || jt('team.brain.aChat', 'a Project Chat') });
        source = inv().actionButton({ plain: true, className: 'team-brain__src', label, title: label,
          dataset: { 'project-action': 'brain-source', ...(ref.kind === 'message' ? { 'channel-id': ref.channel_id } : { 'session-id': ref.session_id }), ...(ref.message_id ? { 'message-id': ref.message_id } : {}) } });
      }
      const parts = escapeHtml(jt('team.brain.fact', '{name} · {date} · {source}', { name: nameOf(d.created_by), date: timeText(isoMs(d.updated_at)), source: SLOT })).split(SLOT);
      return parts.length === 2 ? parts[0] + source + parts[1] : parts[0] + ' · ' + source;
    }

    function row(d, acts) {
      return '<li class="team-set-person team-brain__decision" tabindex="-1" data-decision-id="' + escapeHtml(d.id) + '"' + (jumped === d.id ? ' data-jumped="true"' : '') + '><div class="team-set-person__who"><span class="team-set-person__name" dir="auto">'
        + escapeHtml(column.clean(d.title, TITLE_MAX)) + '</span>' + (d.body ? '<div class="team-brain__body chat-bubble-markdown" dir="auto">' + markdown(d.body) + '</div>' : '')
        + '<span class="team-set-person__fact">' + factHtml(d) + '</span></div><div class="team-set-person__acts">' + acts + '</div></li>';
    }

    function decisionsRow() {
      const active = data.decisions.filter((d) => !d.archived);
      const archived = data.decisions.filter((d) => d.archived);
      const may = canWrite();
      const why = readerWhy('decisions');
      const act = (action, label, d, extra = {}) => btn(action, label, { disabled: !may || busy, title: may ? label : why, dataset: { 'decision-id': d.id }, ...extra });
      const rows = active.map((d) => row(d, act('decision-edit', jt('team.brain.editDecision', 'Edit'), d, { id: ID.row + d.id }) + act('decision-archive', jt('team.brain.archive', 'Archive'), d))).join('');
      const full = data.decisions.length >= DECISIONS_MAX ? errorText({ reason: 'team_brain_full' }) : '';
      const add = '<div class="team-page__acts">' + btn('decision-new', jt('team.brain.new', 'New decision'), { disabled: !may || busy || Boolean(full), title: !may ? why : full || jt('team.brain.new', 'New decision'), id: ID.add }) + '</div>' + (may && full ? fact(full) : '');
      return { may, now: active.length ? jt('team.brain.nowDecisions', '{n} agreed. Latest: {title}', { n: number(active.length), title: column.clean(active[0].title, TITLE_MAX) }) : jt('team.brain.nowNoDecisions', 'None yet'),
        body: section('decisions', jt('team.brain.decisionsHeading', 'Decisions'), fact(jt('team.brain.decisionsFact', 'What the team agreed. Jenny reads them, newest first.'))
        + (rows ? '<ul class="team-set-list">' + rows + '</ul>' : fact(jt('team.brain.decisionsEmpty', 'No decisions yet. Save one from a message’s menu, or add one here.')))
        + add + archivedFold(archived) + note(form || confirm ? '' : notes.decisions), jt('team.brain.decisionsCount', '{n} of {max}', { n: number(data.decisions.length), max: number(DECISIONS_MAX) })) };
    }

    function archivedFold(archived) {
      if (!archived.length) return '';
      const admin = isAdmin();
      const why = jt('team.brain.adminOnly', 'Only {project}’s admins can restore or delete decisions.', { project: project() });
      const rows = archived.map((d) => {
        const act = (action, label) => btn(action, label, { disabled: !admin || busy, title: admin ? label : why, dataset: { 'decision-id': d.id } });
        return row(d, act('decision-restore', jt('team.brain.restore', 'Restore')) + act('decision-delete', jt('team.brain.deleteGo', 'Delete')));
      }).join('');
      return '<details class="settings-fold team-brain__archived inv-disclosure" data-brain-fold="archived"' + (archivedOpen ? ' open' : '') + '><summary>' + escapeHtml(jt('team.brain.archived', 'Archived'))
        + '<span class="settings-fold-count">' + escapeHtml(number(archived.length)) + '</span></summary><ul class="team-set-list">' + rows + '</ul>'
        + fact(jt('team.brain.archivedFact', 'Archived decisions no longer reach Jenny.')) + (admin ? '' : fact(why)) + '</details>';
    }

    function rows() { // the page's lines (renderer-team-project-groups.js): one without a body only says why
      if (disposed) return {};
      bindDoc();
      prune();
      if (!inNotify && modal.isOpen() && !hasModal()) Promise.resolve().then(() => { if (!disposed) syncModal(); });
      if (off) return { brief: { now: jt('team.brain.off', 'The brief and decisions are turned off on this team.') } };
      if (!data) return readError ? { brief: { now: readError } } : {};
      return { ...briefRows(), decisions: decisionsRow() };
    }

    // ------------------------------------------------------------ events

    function openEditor() {
      if (!mayWrite() || !data || hasModal()) return;
      editor = { text: data.brief.text, rev: data.rev, conflict: null, base: data.brief.text, baseAt: data.brief.updated_at };
      notes.brief = '';
      redraw();
    }
    function openForm(id) {
      if (!mayWrite() || !data || hasModal()) return;
      const held = id ? data.decisions.find((d) => d.id === id && !d.archived) : null;
      if (id && !held) return;
      form = { id: held ? held.id : '', title: held ? held.title : '', body: held ? held.body : '' };
      notes.decisions = '';
      redraw();
    }

    function onClick(event) {
      const target = event.target && event.target.closest ? event.target.closest('[data-inv-toggle="' + ID.md + '"], [data-project-action^="brain-"], [data-project-action^="decision-"]') : null;
      if (!target) return false;
      if (target.disabled) return true;
      if (target.dataset.invToggle) { void toggleMd(); return true; }
      const d = target.dataset.decisionId;
      switch (target.dataset.projectAction) {
        case 'brain-edit': openEditor(); break;
        case 'brain-source': openSource({ kind: target.dataset.channelId ? 'message' : 'turn', channel_id: target.dataset.channelId, session_id: target.dataset.sessionId, message_id: target.dataset.messageId }); break;
        case 'decision-new': openForm(''); break;
        case 'decision-edit': openForm(d); break;
        case 'decision-archive': if (mayWrite()) void decide('projectDecisionArchive', { decision_id: d }, () => { if (form && form.id === d) form = null; }, ID.add); break;
        case 'decision-restore': if (isAdmin() && !busy) void decide('projectDecisionRestore', { decision_id: d }, null, ID.add); break;
        case 'decision-delete': if (isAdmin() && !busy && !hasModal() && archivedOf(d)) { confirm = d; notes.decisions = ''; redraw(); } break;
        default:
      }
      return true;
    }

    // Typing keeps the person's text here without a redraw; the count and the modal's Save follow it in place.
    function onInput(target) {
      const kind = target && target.dataset ? target.dataset.brainField : '';
      if (!kind) return false;
      const mount = modal.mount();
      if (kind === 'brief' && editor) {
        editor.text = target.value;
        const label = target.closest('label');
        const hint = label && label.querySelector('.inv-text-field-hint');
        if (hint) hint.textContent = hintText(editor.text);
        const save = mount && mount.querySelector('[data-step-modal-action="save"], [data-step-modal-action="over"]');
        if (save) save.disabled = busy || points(editor.text) > BRIEF_MAX;
      } else if (form && !form.gone && (kind === 'title' || kind === 'body')) {
        form[kind] = target.value;
        const save = mount && mount.querySelector('[data-step-modal-action="save"]');
        if (save) save.disabled = busy || !form.title.trim() || formOver();
        const over = mount && mount.querySelector('[data-brain-over]');
        if (over) over.textContent = overText();
      }
      return true;
    }

    function onToggle(event) {
      const el = event.target;
      if (!el || el.tagName !== 'DETAILS' || !el.dataset || el.dataset.brainFold !== 'archived') return false;
      archivedOpen = el.open;
      return true;
    }

    // Brings a decision into view for a link to it (a Home row, a search hit): an archived one opens its fold, the row takes the focus and
    // the jump tint for 2.4 s. Asked before the read has landed, it waits for it.
    function apply() {
      if (!want || !data || disposed) return;
      const id = want;
      want = '';
      const held = data.decisions.find((d) => d.id === id);
      if (!held) return;
      if (held.archived) archivedOpen = true;
      jumped = id;
      redraw();
      const doc = globalThis.document;
      const el = doc ? [...doc.querySelectorAll('li[data-decision-id]')].find((li) => li.dataset.decisionId === id) : null;
      if (el) {
        el.focus({ preventScroll: true });
        if (typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' });
      }
      clearTimeout(jumpTimer);
      jumpTimer = setTimeout(() => {
        jumpTimer = null;
        if (jumped === id) jumped = '';
        const tinted = !disposed && doc ? [...doc.querySelectorAll('li[data-jumped]')] : [];
        for (const li of tinted) li.removeAttribute('data-jumped');
      }, JUMP_MS);
      if (jumpTimer && typeof jumpTimer.unref === 'function') jumpTimer.unref();
    }
    function reveal(id) { want = typeof id === 'string' ? id : ''; apply(); }

    function openSource(ref) {
      if (!ref) return;
      const messageId = ref.message_id ? { messageId: ref.message_id } : {};
      if (ref.kind === 'message' && ref.channel_id) open({ kind: 'open', teamId, channelId: ref.channel_id, ...messageId });
      else if (ref.kind === 'turn' && ref.session_id) open({ kind: 'conversation', teamId, sessionId: ref.session_id, ...messageId });
    }
    function onContextMenu(event) {
      if (disposed || !data || !event || event.defaultPrevented) return false;
      const pm = panelMenus();
      const target = event.target;
      if (!pm || !target || typeof target.closest !== 'function' || pm.isEditable(target)) return false;
      if (!target.closest('[data-brain-id="' + brainId + '"]')) return false;
      const doc = target.ownerDocument || globalThis.document;
      const briefEl = target.closest('.team-brief__text');
      if (briefEl && data.brief.text) {
        const items = [{ value: 'copy-brief', label: jt('team.brain.menu.copyBrief', 'Copy brief'), action: () => { void pm.copyText(data.brief.text, doc); } }];
        if (canWrite()) items.push({ value: 'edit-brief', label: jt('team.brain.edit', 'Edit brief'), disabled: busy, action: () => openEditor() });
        return pm.openMenu(event, items, { ariaLabel: jt('team.brain.menu.briefLabel', 'Brief actions'), restoreFocusTo: briefEl, stopPropagation: true });
      }
      const card = target.closest('li.team-brain__decision[data-decision-id]');
      if (!card) return false;
      const d = data.decisions.find((x) => x.id === card.dataset.decisionId);
      if (!d) return false;
      const text = d.body ? d.title + '\n\n' + d.body : d.title;
      const items = [{ value: 'copy-decision', label: jt('team.brain.menu.copyDecision', 'Copy decision'), action: () => { void pm.copyText(text, doc); } }];
      if (canWrite() && !d.archived) {
        items.push({ value: 'edit-decision', label: jt('team.brain.editDecision', 'Edit'), disabled: busy, action: () => openForm(d.id) });
        items.push({ value: 'archive-decision', label: jt('team.brain.archive', 'Archive'), disabled: busy, action: () => { if (mayWrite()) void decide('projectDecisionArchive', { decision_id: d.id }, () => { if (form && form.id === d.id) form = null; }, ID.add); } });
      }
      if (d.source && !d.gone) items.push({ value: 'jump-source', label: jt('team.brain.menu.jumpSource', 'Jump to source'), action: () => openSource(d.source) });
      return pm.openMenu(event, items, { ariaLabel: jt('team.brain.menu.decisionLabel', 'Decision actions'), restoreFocusTo: card, stopPropagation: true });
    }
    function bindDoc() {
      const doc = globalThis.document;
      if (boundDoc === doc || disposed) return;
      if (boundDoc && typeof boundDoc.removeEventListener === 'function') boundDoc.removeEventListener('contextmenu', onContextMenu);
      boundDoc = doc && typeof doc.addEventListener === 'function' ? doc : null;
      if (boundDoc) boundDoc.addEventListener('contextmenu', onContextMenu);
    }

    bindDoc();
    void read();
    return { rows, onClick, onContextMenu, onInput, onKeydown: () => false, onToggle, refresh, reveal, sync: syncModal, dispose() {
      disposed = true;
      modalSig = '';
      modal.dispose();
      if (boundDoc && typeof boundDoc.removeEventListener === 'function') boundDoc.removeEventListener('contextmenu', onContextMenu);
      boundDoc = null; data = null; editor = null; form = null; confirm = ''; want = ''; clearTimeout(jumpTimer);
    } };
  }

  return { createBrain, shapeDecisions, markdown, BRIEF_MAX, DECISIONS_MAX };
});
