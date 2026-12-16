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
 * a conflict says so and reads again. The JENNY.md switch (a Settings row) saves at once with the saved text unchanged. One call at a time (every write control
 * is disabled while one is out), the focus goes back to the control that was used, a `brain_changed` push reads both again when its
 * revision is newer and leaves an open editor or form alone. Off on this host (`team_brain_off`): one fact line, no controls.
 * Nothing is kept outside this instance; `dispose()` drops it all and ignores late answers. Host and member text is untrusted: the
 * brief goes through the sanitizing markdown path (`markdownUtils.renderMarkdown`), everything else through `escapeHtml`.
 *
 * `createBrain({ teamId, projectId, call, reader, isAdmin(), canWrite(), projectName(), nameOf(id), conversationTitle(sessionId), timeText(ms),
 * errorText(error), onChange(), channelName(channelId), open(intent) })` -> { html(), onClick(event), onInput(target), onKeydown(event),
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

  const { BRIEF_MAX, TITLE_MAX, BODY_MAX, DECISIONS_MAX } = dataModule.BOUNDS; // the host's text bounds, counted in code points: one table
  const { points } = dataModule;
  const HELD_MAX = 60;
  const JUMP_MS = 2400; // the tint a revealed decision keeps (the channel's jump rule)
  const SLOT = '⁣';
  const MARKDOWN_OPTIONS = Object.freeze({ mermaid: 'plain', images: 'omit', inlinePaths: false }); // renderer-team-message-row.js
  const ID = Object.freeze({ edit: 'teamBrainEdit', field: 'teamBrainField', md: 'teamBrainJennyMd', add: 'teamBrainNew', heading: 'teamBrainTitle',
    body: 'teamBrainBody', save: 'teamBrainFormSave', sure: 'teamBrainDeleteCancel', row: 'teamBrainEdit-', briefSave: 'teamBrainSave' });

  function inv() { return globalThis.inventory || {}; }
  const settingsRow = (options) => (inv().settingsField || (typeof require === 'function' ? require('../inventory/settings-field') : null))({ variant: 'row', ...options });
  // The inventory text field (a Node test that builds its own inventory reaches the primitive directly).
  function textField(options) {
    const draw = globalThis.inventoryTextField || (typeof require === 'function' ? require('../inventory/text-field') : null);
    return draw(options);
  }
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
    const html = String((render ? render.call(md, source, MARKDOWN_OPTIONS) : '<p>' + escapeHtml(source) + '</p>') || '');
    rendered.set(source, { render, html });
    if (rendered.size > 8) rendered.delete(rendered.keys().next().value);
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
      if (answer.ok) { editor = null; redraw(ID.edit); return; }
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
      if (!id) { void decide('projectDecisionAdd', { title, body }, done, ID.add); return; }
      const held = data.decisions.find((d) => d.id === id);
      const changes = { ...(held && held.title !== title ? { title } : {}), ...(held && held.body !== body ? { body } : {}) };
      if (!Object.keys(changes).length) { done(); redraw(ID.row + id); return; }
      void decide('projectDecisionUpdate', { decision_id: id, ...changes }, done, ID.row + id);
    }

    // ------------------------------------------------------------ drawing

    // Redraws the page's part; `focusId` names the control that takes the focus after it.
    function redraw(focusId = '') {
      if (disposed) return;
      onChange();
      const next = focusId && globalThis.document ? globalThis.document.getElementById(focusId) : null;
      if (next && !next.disabled && typeof next.focus === 'function') next.focus({ preventScroll: true });
    }

    // Every draw of the part (this part's own, or the page's for another reason) may replace the node a person is typing in: when
    // this part's control held the focus, it is back on its new node, with its caret, once the draw has finished.
    function keepFocus() {
      const doc = globalThis.document;
      const held = doc && doc.activeElement;
      if (!held || typeof held.id !== 'string' || !held.id.startsWith('teamBrain')) return;
      const was = { id: held.id, from: held.selectionStart, to: held.selectionEnd };
      queueMicrotask(() => {
        if (disposed) return;
        const now = doc.activeElement;
        const target = now && now.id === was.id ? now : (!now || now === doc.body ? doc.getElementById(was.id) : null);
        if (!target || target === held || target.disabled) return;
        if (target !== now) target.focus({ preventScroll: true });
        if (Number.isInteger(was.from) && typeof target.setSelectionRange === 'function') target.setSelectionRange(was.from, was.to);
      });
    }

    const note = (...lines) => lines.filter(Boolean).map((line) => '<p class="team-set-note" role="status">' + escapeHtml(line) + '</p>').join('');
    const fact = (line) => '<p class="team-page__fact">' + escapeHtml(line) + '</p>';
    const section = (name, heading, body, count = '') => '<section data-team-project-section="' + name + '"><h4>' + escapeHtml(heading)
      + (count ? ' <span class="team-set-count">' + escapeHtml(count) + '</span>' : '') + '</h4>' + body + '</section>';
    function btn(action, label, { variant = 'secondary', title = label, disabled = false, id = '', dataset = {}, pressed } = {}) {
      return inv().actionButton({ label, variant, size: 'sm', title, disabled, domId: id, ariaPressed: pressed, dataset: { 'project-action': action, ...dataset } });
    }
    const readerWhy = (what) => (what === 'brief' ? jt('team.brain.readerBrief', 'Only {project}’s writers and admins can change the brief.', { project: project() })
      : jt('team.brain.readerDecisions', 'Only {project}’s writers and admins can change decisions.', { project: project() }));
    const hintText = (value) => (points(value) > BRIEF_MAX ? jt('team.brain.hintOver', '{count} of {max} characters. That is too long to save.', { count: number(points(value)), max: number(BRIEF_MAX) })
      : jt('team.brain.hint', '{count} of {max} characters. Jenny reads the saved brief, from the next turn.', { count: number(points(value)), max: number(BRIEF_MAX) }));
    const overText = () => (formOver() ? jt('team.brain.tooLong', 'That is too long to save.') : '');

    function editorHtml() {
      const c = editor.conflict;
      const theirs = c && c.show ? '<div class="team-brief__theirs chat-bubble-markdown" role="region" dir="auto" aria-label="' + escapeHtml(jt('team.brain.theirs', '{name}’s version', { name: c.by })) + '">' + markdown(c.text) + '</div>' : '';
      const conflict = c ? '<p class="team-brief__conflict" role="alert">' + escapeHtml(jt('team.brain.conflict', '{name} saved the brief while you were editing. Your text is still here.', { name: c.by })) + '</p>' : '';
      const long = points(editor.text) > BRIEF_MAX;
      const acts = c ? btn('brain-show', jt('team.brain.show', 'Show {name}’s version', { name: c.by }), { pressed: c.show })
        + btn('brain-over', jt('team.brain.over', 'Save over it'), { variant: 'primary', disabled: busy || long, id: ID.briefSave })
        : btn('brain-save', jt('team.brain.save', 'Save'), { variant: 'primary', disabled: busy || long, id: ID.briefSave });
      // No `maxlength`: the field counts UTF-16 units, the host code points; the hint and Save follow the code points.
      return '<div class="team-brief__editor">' + textField({ id: ID.field, label: jt('team.brain.briefLabel', 'Brief for Jenny'), value: editor.text, multiline: true, rows: 7,
        readonly: busy, hint: hintText(editor.text), dataset: { 'brain-field': 'brief' } }) + theirs + conflict
        + '<div class="team-page__acts">' + acts + btn('brain-cancel', jt('team.brain.cancel', 'Cancel'), { disabled: busy }) + '</div></div>';
    }

    function briefSection() {
      const brief = data.brief;
      const may = canWrite();
      const who = brief.text && brief.updated_by ? jt('team.brain.savedBy', '{name} · {date}', { name: nameOf(brief.updated_by), date: timeText(isoMs(brief.updated_at)) }) : '';
      let body;
      if (editor) body = editorHtml();
      else {
        const edit = btn('brain-edit', jt('team.brain.edit', 'Edit brief'), { disabled: !may || busy, id: ID.edit, title: may ? jt('team.brain.edit', 'Edit brief') : readerWhy('brief') });
        body = (brief.text ? '<div class="team-brief__text chat-bubble-markdown" dir="auto">' + markdown(brief.text) + '</div>'
          : fact(jt('team.brain.briefEmpty', 'No brief yet. Tell Jenny what this project is, its conventions and what to avoid.')))
          + '<div class="team-page__acts">' + edit + '</div>';
      }
      // A reader's reason is the page's group line (the Edit button and the switch keep it as their title); no project files is this row's own.
      const noFiles = data.mdAvailable ? '' : jt('team.brain.noFiles', 'This team’s host offers no project files, so there is no JENNY.md to read.');
      const mdWhy = !may ? readerWhy('brief') : noFiles;
      const label = jt('team.brain.mdLabel', 'Also read JENNY.md from the project folder');
      const switchHtml = settingsRow({ id: 'teamBrainMdRow', titleId: 'teamBrainMdTitle', label, className: mdWhy ? 'settings-field--unavailable' : '', reason: noFiles,
        help: jt('team.brain.mdDescription', 'JENNY.md at the top of {project}’s files, up to 8 KB.', { project: project() }),
        controlHtml: inv().toggleSwitch({ id: ID.md, domId: ID.md, bare: true, labelledBy: 'teamBrainMdTitle', checked: brief.include_jenny_md, disabled: Boolean(mdWhy) || busy, tooltip: mdWhy || label }) });
      const intro = fact(jt('team.brain.briefFact', 'Jenny reads this in every Project Chat here and when someone asks @Jenny in this project’s channels.'));
      return section('brief', jt('team.brain.briefHeading', 'Brief for Jenny'), intro + body + switchHtml + note(readError, notes.brief), who);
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

    // The form's fields carry no `maxlength` (it counts UTF-16 units): the note and Save follow the host's code points. A decision that
    // was deleted meanwhile keeps its text, read-only, and says so, until Cancel dismisses it.
    function formHtml(label) {
      const gone = form.gone === true;
      return '<div class="team-brain__form" role="group" aria-label="' + escapeHtml(label) + '">'
        + (gone ? '<p class="team-set-note" role="alert">' + escapeHtml(jt('team.brain.deletedEditing', 'This decision was deleted while you were editing it.')) + '</p>' : '')
        + textField({ id: ID.heading, label: jt('team.brain.titleLabel', 'Decision title'), value: form.title, readonly: busy || gone, dataset: { 'brain-field': 'title' } })
        + textField({ id: ID.body, label: jt('team.brain.bodyLabel', 'What was agreed'), value: form.body, multiline: true, rows: 3, readonly: busy || gone, dataset: { 'brain-field': 'body' } })
        + '<p class="team-set-note team-brain__over" role="status" data-brain-over>' + escapeHtml(overText()) + '</p>'
        + '<div class="team-set-inline">' + btn('decision-save', jt('team.brain.save', 'Save'), { variant: 'primary', disabled: busy || gone || !form.title.trim() || formOver(), id: ID.save })
        + btn('decision-cancel', jt('team.brain.cancel', 'Cancel'), { disabled: busy }) + '</div></div>';
    }
    // One decision: its text and where it came from, then its buttons; `inside` replaces both (the edit form), `after` follows (a confirm).
    function row(d, acts, { inside = '', after = '' } = {}) {
      return '<li class="team-set-person team-brain__decision" tabindex="-1" data-decision-id="' + escapeHtml(d.id) + '"' + (jumped === d.id ? ' data-jumped="true"' : '') + '>' + (inside || '<div class="team-set-person__who"><span class="team-set-person__name" dir="auto">'
        + escapeHtml(column.clean(d.title, TITLE_MAX)) + '</span>' + (d.body ? '<span class="team-brain__body" dir="auto">' + escapeHtml(column.clean(d.body, BODY_MAX)) + '</span>' : '')
        + '<span class="team-set-person__fact">' + factHtml(d) + '</span></div><div class="team-set-person__acts">' + acts + '</div>') + after + '</li>';
    }

    function decisionsSection() {
      const active = data.decisions.filter((d) => !d.archived);
      const archived = data.decisions.filter((d) => d.archived);
      const may = canWrite();
      const why = readerWhy('decisions');
      const act = (action, label, d, extra = {}) => btn(action, label, { disabled: !may || busy, title: may ? label : why, dataset: { 'decision-id': d.id }, ...extra });
      const rows = active.map((d) => (form && form.id === d.id ? row(d, '', { inside: formHtml(d.title) })
        : row(d, act('decision-edit', jt('team.brain.editDecision', 'Edit'), d, { id: ID.row + d.id }) + act('decision-archive', jt('team.brain.archive', 'Archive'), d)))).join('');
      // The host holds 30 decisions in all, archived ones too.
      const full = data.decisions.length >= DECISIONS_MAX ? errorText({ reason: 'team_brain_full' }) : '';
      // A form whose decision was deleted has no row to sit in: it stands under the list.
      const orphan = form && form.gone ? formHtml(column.clean(form.title, TITLE_MAX)) : '';
      const add = orphan + (form && !form.id ? formHtml(jt('team.brain.new', 'New decision')) : '<div class="team-page__acts">'
        + btn('decision-new', jt('team.brain.new', 'New decision'), { disabled: !may || busy || Boolean(full), title: !may ? why : full || jt('team.brain.new', 'New decision'), id: ID.add })
        + '</div>' + (may && full ? fact(full) : ''));
      return section('decisions', jt('team.brain.decisionsHeading', 'Decisions'), fact(jt('team.brain.decisionsFact', 'What the team agreed. Jenny reads them, newest first.'))
        + (rows ? '<ul class="team-set-list">' + rows + '</ul>' : fact(jt('team.brain.decisionsEmpty', 'No decisions yet. Save one from a message’s menu, or add one here.')))
        + add + archivedFold(archived) + note(notes.decisions), jt('team.brain.decisionsCount', '{n} of {max}', { n: number(data.decisions.length), max: number(DECISIONS_MAX) }));
    }

    function archivedFold(archived) {
      if (!archived.length) return '';
      const admin = isAdmin();
      const why = jt('team.brain.adminOnly', 'Only {project}’s admins can restore or delete decisions.', { project: project() });
      const rows = archived.map((d) => {
        const asking = confirm === d.id;
        const act = (action, label) => btn(action, label, { disabled: !admin || busy, title: admin ? label : why, dataset: { 'decision-id': d.id } });
        const sentence = jt('team.brain.deleteConfirm', 'Delete “{title}”? This can’t be undone.', { title: column.clean(d.title, TITLE_MAX) });
        const sure = asking ? column.confirmBlock(jt('team.brain.deleteGo', 'Delete'), sentence, btn('decision-delete-go', jt('team.brain.deleteGo', 'Delete'),
          { variant: 'danger', disabled: busy, dataset: { 'decision-id': d.id } }) + btn('decision-delete-cancel', jt('team.brain.cancel', 'Cancel'), { disabled: busy, id: ID.sure })) : '';
        return row(d, act('decision-restore', jt('team.brain.restore', 'Restore')) + (asking ? '' : act('decision-delete', jt('team.brain.deleteGo', 'Delete'))), { after: sure });
      }).join('');
      return '<details class="settings-fold team-brain__archived inv-disclosure" data-brain-fold="archived"' + (archivedOpen ? ' open' : '') + '><summary>' + escapeHtml(jt('team.brain.archived', 'Archived'))
        + '<span class="settings-fold-count">' + escapeHtml(number(archived.length)) + '</span></summary><ul class="team-set-list">' + rows + '</ul>'
        + fact(jt('team.brain.archivedFact', 'Archived decisions no longer reach Jenny.')) + (admin ? '' : fact(why)) + '</details>';
    }

    function html() {
      if (disposed) return '';
      keepFocus();
      const heading = jt('team.brain.briefHeading', 'Brief for Jenny');
      if (off) return section('brief', heading, fact(jt('team.brain.off', 'The brief and decisions are turned off on this team.')));
      if (!data) return readError ? section('brief', heading, note(readError)) : '';
      return briefSection() + decisionsSection();
    }

    // ------------------------------------------------------------ events

    function openEditor() {
      if (!mayWrite() || !data || editor) return;
      editor = { text: data.brief.text, rev: data.rev, conflict: null, base: data.brief.text, baseAt: data.brief.updated_at };
      notes.brief = '';
      redraw(ID.field);
    }
    function closeEditor() { editor = null; notes.brief = ''; redraw(ID.edit); }
    function openForm(id) {
      if (!mayWrite() || !data) return;
      const held = id ? data.decisions.find((d) => d.id === id && !d.archived) : null;
      if (id && !held) return;
      form = { id: held ? held.id : '', title: held ? held.title : '', body: held ? held.body : '' };
      notes.decisions = '';
      redraw(ID.heading);
    }
    function closeForm() { const id = form && !form.gone ? form.id : ''; form = null; notes.decisions = ''; redraw(id ? ID.row + id : ID.add); }

    function onClick(event) {
      const target = event.target && event.target.closest ? event.target.closest('[data-inv-toggle="' + ID.md + '"], [data-project-action^="brain-"], [data-project-action^="decision-"]') : null;
      if (!target) return false;
      if (target.disabled) return true;
      if (target.dataset.invToggle) { void toggleMd(); return true; }
      const d = target.dataset.decisionId;
      switch (target.dataset.projectAction) {
        case 'brain-edit': openEditor(); break;
        case 'brain-save': case 'brain-over': void saveBrief(false); break;
        case 'brain-cancel': if (!busy) closeEditor(); break;
        case 'brain-show': if (editor && editor.conflict) { editor.conflict.show = !editor.conflict.show; redraw(); } break;
        case 'brain-source': { // the message the decision came from rides along: the chat or channel opens at it
          const messageId = target.dataset.messageId ? { messageId: target.dataset.messageId } : {};
          if (target.dataset.channelId) open({ kind: 'open', teamId, channelId: target.dataset.channelId, ...messageId });
          else if (target.dataset.sessionId) open({ kind: 'conversation', teamId, sessionId: target.dataset.sessionId, ...messageId });
          break;
        }
        case 'decision-new': openForm(''); break;
        case 'decision-edit': openForm(d); break;
        case 'decision-save': saveForm(); break;
        case 'decision-cancel': if (!busy) closeForm(); break;
        case 'decision-archive': if (mayWrite()) void decide('projectDecisionArchive', { decision_id: d }, () => { if (form && form.id === d) form = null; }, ID.add); break;
        case 'decision-restore': if (isAdmin() && !busy) void decide('projectDecisionRestore', { decision_id: d }, null, ID.add); break;
        case 'decision-delete': if (isAdmin() && !busy) { confirm = d; redraw(ID.sure); } break;
        case 'decision-delete-go': if (isAdmin() && !busy && confirm === d) void decide('projectDecisionDelete', { decision_id: d }, () => { confirm = ''; }, ID.add); break;
        case 'decision-delete-cancel': if (!busy) { confirm = ''; redraw(); } break;
        default:
      }
      return true;
    }

    // Typing keeps the person's text here without a redraw; the count and the form's Save follow it in place.
    function onInput(target) {
      const kind = target && target.dataset ? target.dataset.brainField : '';
      if (!kind) return false;
      const doc = globalThis.document;
      if (kind === 'brief' && editor) {
        editor.text = target.value;
        const label = target.closest('label');
        const hint = label && label.querySelector('.inv-text-field-hint');
        if (hint) hint.textContent = hintText(editor.text);
        const long = points(editor.text) > BRIEF_MAX;
        if (doc) for (const save of doc.querySelectorAll('#' + ID.briefSave)) save.disabled = busy || long;
      } else if (form && !form.gone && (kind === 'title' || kind === 'body')) {
        form[kind] = target.value;
        const save = doc ? doc.getElementById(ID.save) : null;
        if (save) save.disabled = busy || !form.title.trim() || formOver();
        const over = doc ? doc.querySelector('[data-brain-over]') : null;
        if (over) over.textContent = overText();
      }
      return true;
    }

    // Escape cancels what is open; Ctrl+Enter (or Cmd+Enter) saves it; Enter in the title field saves the form.
    function onKeydown(event) {
      const target = event.target;
      if (!target || !target.closest) return false;
      const field = target.dataset ? target.dataset.brainField : '';
      const escape = event.key === 'Escape' || event.key === 'Esc';
      const save = event.key === 'Enter' && (event.ctrlKey || event.metaKey || (field === 'title' && !event.shiftKey));
      if (escape && confirm && target.closest('.team-set-confirm') && target.closest('[data-team-project-section="decisions"]')) {
        event.preventDefault();
        if (!busy) { confirm = ''; redraw(); }
        return true;
      }
      if (!field || !(escape || save)) return false;
      event.preventDefault();
      if (field === 'brief') { if (!escape) void saveBrief(false); else if (!busy) closeEditor(); } else if (!escape) saveForm(); else if (!busy) closeForm();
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

    void read();
    return { html, onClick, onInput, onKeydown, onToggle, refresh, reveal, dispose() { disposed = true; data = null; editor = null; form = null; confirm = ''; want = ''; clearTimeout(jumpTimer); } };
  }

  return { createBrain, shapeDecisions, markdown, BRIEF_MAX, DECISIONS_MAX };
});
