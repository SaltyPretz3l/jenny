'use strict';
// new-test-file: a new surface (row 272 slice S2: one ticket, its forms and its notice; renderer/team/renderer-team-ticket*.js
// and the `ticket_news` candidate). The notify test file is at its line cap, so the ticket notice is proved here.

const test = require('node:test');
const assert = require('node:assert/strict');

const { P1, P2, OTHER, DOT, MAYA, LENA, project, listAnswer, openProjects, projectRow, region, flush, memberTeam } = require('./helpers/team-project-renderer-host');

const AT = '2026-12-01T10:00:00.000Z';
const SESSION = 'sess_' + 'e'.repeat(32);
const row = (number, over = {}) => ({ number, rev: 1, title: 'Ticket number ' + number, state: 'todo', assignee: null, holder_left: false, label: null, due: null,
  created_by: MAYA, created_at: AT, updated_at: AT, closed_at: null, comments: 0, suggested: false, following: false, news: null, ...over });
const whole = (r) => ({ text: '', source: null, chats: [], work: [], suggestion: null, activity: [{ seq: 1, at: AT, by: MAYA, kind: 'created' }], more: false, ...r });
const comment = (seq, by, text, over = {}) => ({ seq, at: AT, by, kind: 'comment', text, edited_at: null, gone: false, ...over });
const refuse = (reason) => ({ ok: false, error: { code: 'CMP-TEAM-0001', reason } });

// The host's answers over one mutable set of tickets.
function host(tickets) {
  const of = (number) => tickets.find((t) => t.number === number);
  const change = (p, fields) => { const t = of(p.number); Object.assign(t, fields, { rev: t.rev + 1 }); return { ok: true, ticket: structuredClone(t) }; };
  return {
    ticketsList: (p) => ({ ok: true, tickets: p.group === 'open' ? tickets.filter((t) => t.state !== 'done').map((t) => structuredClone(t)) : [], next: null,
      counts: { todo: tickets.length, doing: 0, review: 0, done: 0, wont: 0 }, labels: ['site'] }),
    ticketGet: (p) => (of(p.number) ? { ok: true, ticket: structuredClone(of(p.number)) } : refuse('team_ticket_not_found')),
    ticketUpdate: (p) => { const { team_id: _t, project_id: _p, number: _n, expected_rev: _r, ...fields } = p; return change(p, fields); },
    ticketComment: (p) => change(p, { activity: [...of(p.number).activity, comment(of(p.number).activity.length + 1, DOT, p.text)] }),
    ticketCommentEdit: (p) => change(p, { activity: of(p.number).activity.map((e) => (e.seq === p.seq ? { ...e, text: p.text, edited_at: AT } : e)) }),
    ticketCommentDelete: (p) => change(p, { activity: of(p.number).activity.map((e) => (e.seq === p.seq ? { ...e, text: '', gone: true } : e)) }),
    ticketFollow: (p) => { of(p.number).following = p.on; return { ok: true, following: p.on }; },
    ticketSeen: { ok: true },
    ticketsMine: { ok: true, tickets: [], partial: false },
    ticketsTrash: { ok: true, tickets: [] },
    ticketSources: { ok: true, tickets: [], drafts: [], read: [], ticket: null }, // the chat's chips (renderer-team-ticket-links.js)
  };
}

const intents = [];
async function openTicket(t, { tickets, answers = {}, list = listAnswer({ tickets: true }), projectId = P1, team, number = 14 } = {}) {
  for (const name of ['tickets-data', 'ticket', 'ticket-form', 'tickets', 'tickets-mine']) {
    try { delete require.cache[require.resolve('../renderer/team/renderer-team-' + name)]; } catch (_error) { /* not written yet */ }
  }
  const held = tickets || [whole(row(14, { title: 'Ship the footer', text: 'First line\nsecond line' }))];
  const opened = await openProjects({ ...(team ? { team } : {}), list, answers: { ...host(held), ...answers } });
  const { h } = opened;
  globalThis.DOMPurify = require('dompurify')(h.window);
  globalThis.DOMPurify.addHook('afterSanitizeAttributes', require('../shared/safe-markdown').hardenAttributes); // as on the app's page
  globalThis.rendererTeamNotify = { request: (intent) => intents.push(intent) };
  intents.length = 0;
  t.after(() => { h.restore(); delete globalThis.DOMPurify; delete globalThis.rendererTeamNotify; });
  projectRow(h, projectId).click();
  await flush();
  h.window.document.querySelector('[data-inv-segmented="teamProjectView"] [data-value="tickets"]').click();
  await flush();
  if (number) { q(h, `[data-tk-act="open"][data-n="${number}"]`).click(); await flush(); }
  return { ...opened, tickets: held };
}
const q = (h, selector) => region(h).querySelector(selector);
const qa = (h, selector) => [...region(h).querySelectorAll(selector)];
const doc = (h) => h.window.document;
const act = (h, name, extra = '') => q(h, `[data-tk-act="${name}"]${extra}`);
const field = (h, name) => q(h, `[data-tk-field="${name}"]`);
const set = async (h, name, value) => { const el = field(h, name); el.value = value; el.dispatchEvent(new h.window.Event('change', { bubbles: true })); await flush(); };
const type = (h, el, value) => { el.value = value; el.dispatchEvent(new h.window.Event('input', { bubbles: true })); };
const box = (h) => q(h, '[data-tk-comment-field]');
const modal = (h, selector) => doc(h).querySelector('[data-step-modal] ' + selector);
const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };

test('each field sends one change with the revision held, is disabled while it runs, and Follow is its own call', async (t) => {
  const gate = deferred();
  let hold = true;
  const tickets = [whole(row(14))];
  const base = host(tickets);
  const { h } = await openTicket(t, { tickets, answers: { ticketUpdate: (p) => (hold ? gate.promise.then(() => base.ticketUpdate(p)) : base.ticketUpdate(p)) } });
  assert.match(q(h, '.tk-title').textContent, /Ticket number 14 #14/);
  assert.deepEqual([...field(h, 'assignee').querySelectorAll('option')].map((o) => o.textContent), ['Nobody', 'Dot (you)', 'Maya'], 'only writers and admins can hold a ticket');
  await set(h, 'state', 'doing');
  assert.equal(field(h, 'state').disabled, true);
  assert.equal(field(h, 'due').disabled, true);
  assert.equal(field(h, 'state').value, 'doing', 'the pick stays while it runs');
  gate.resolve();
  await flush();
  hold = false;
  assert.equal(field(h, 'state').disabled, false);
  await set(h, 'assignee', DOT);
  await set(h, 'label', 'site');
  await set(h, 'due', '2027-01-05');
  await set(h, 'assignee', '');
  assert.deepEqual(h.sent('ticketUpdate').map((c) => { const { team_id: _a, project_id: _b, number: _c, ...rest } = c.payload; return rest; }),
    [{ expected_rev: 1, state: 'doing' }, { expected_rev: 2, assignee: DOT }, { expected_rev: 3, label: 'site' }, { expected_rev: 4, due: '2027-01-05' }, { expected_rev: 5, assignee: null }]);
  act(h, 'follow').click();
  await flush();
  assert.deepEqual(h.sent('ticketFollow').map((c) => c.payload.on), [true]);
  assert.equal(act(h, 'follow').textContent, 'Following');
});

test('a conflict reads the ticket again, says so, and keeps what is typed in the comment box', async (t) => {
  const tickets = [whole(row(14))];
  const { h } = await openTicket(t, { tickets, answers: { ticketUpdate: () => { Object.assign(tickets[0], { state: 'review', rev: 2 }); return refuse('team_ticket_conflict'); } } });
  type(h, box(h), 'half a thought');
  const reads = h.sent('ticketGet').length;
  await set(h, 'state', 'done');
  assert.equal(q(h, '[data-tp="note"]').textContent, 'Someone changed this ticket just now. Here is the latest.');
  assert.equal(h.sent('ticketGet').length, reads + 1);
  assert.equal(field(h, 'state').value, 'review');
  assert.equal(box(h).value, 'half a thought');
});

test('the typed comment survives a push, a refusal and a way back; a sent one clears', async (t) => {
  let full = true;
  const tickets = [whole(row(14))];
  const base = host(tickets);
  const { h, push } = await openTicket(t, { tickets, answers: { ticketComment: (p) => (full ? refuse('team_ticket_comment_limit') : base.ticketComment(p)) } });
  type(h, box(h), 'Keep me');
  box(h).focus();
  Object.assign(tickets[0], { title: 'Renamed meanwhile', rev: 2 });
  push({ kind: 'tickets_changed', project_id: P1, number: 14, rev: 2, change: 'updated' });
  await flush();
  assert.match(q(h, '.tk-title').textContent, /Renamed meanwhile/);
  assert.equal(box(h).value, 'Keep me');
  assert.equal(doc(h).activeElement, box(h));
  act(h, 'comment').click();
  await flush();
  assert.equal(q(h, '[data-tp="note"]').textContent, 'This ticket has 200 comments, the most it can hold.');
  assert.equal(box(h).value, 'Keep me');
  act(h, 'back').click();
  await flush();
  q(h, '[data-tk-act="open"][data-n="14"]').click();
  await flush();
  assert.equal(box(h).value, 'Keep me');
  full = false;
  box(h).dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await flush();
  assert.equal(box(h).value, '');
  assert.match(q(h, '[data-tp="activity"]').textContent, /Keep me/);
});

test('a comment on its way leaves the box at once: Back does not bring it back, and what is typed after it stays', async (t) => {
  const gate = deferred();
  const tickets = [whole(row(14))];
  const base = host(tickets);
  let answer = (p) => gate.promise.then(() => base.ticketComment(p));
  const { h } = await openTicket(t, { tickets, answers: { ticketComment: (p) => answer(p) } });
  const reopen = async () => { q(h, '[data-tk-act="open"][data-n="14"]').click(); await flush(); };
  type(h, box(h), 'Sent once');
  act(h, 'comment').click();
  await flush();
  assert.equal(box(h).value, '');
  act(h, 'back').click();
  gate.resolve();
  await flush();
  await reopen();
  assert.equal(box(h).value, '');
  const second = deferred();
  answer = () => second.promise;
  type(h, box(h), 'Refused');
  act(h, 'comment').click();
  await flush();
  type(h, box(h), 'and more');
  second.resolve(refuse('team_ticket_comment_limit'));
  await flush();
  assert.equal(box(h).value, 'Refused\nand more', 'a refused one comes back above what was typed since');
});

test('comments are drawn as channel messages with hostile markup escaped; own ones can be edited and deleted; changes are one line each', async (t) => {
  const bad = '**bold** <img src=x onerror=alert(1)>';
  const activity = [{ seq: 1, at: AT, by: MAYA, kind: 'created' }, comment(2, MAYA, bad), comment(3, DOT, 'mine'),
    { seq: 4, at: AT, by: MAYA, kind: 'state', from: 'todo', to: 'doing', suggested: false }, { seq: 5, at: AT, by: MAYA, kind: 'assignee', to: DOT },
    { seq: 6, at: AT, by: MAYA, kind: 'something_new' }];
  const tickets = [whole(row(14, { title: '<i>t</i>', text: '<script>x()</script>', activity }))];
  const { h } = await openTicket(t, { tickets });
  assert.equal(qa(h, 'img, script, i').length, 0);
  assert.equal(q(h, '.tk-text').textContent, '<script>x()</script>');
  assert.equal(q(h, '.team-msg__text strong').textContent, 'bold');
  assert.deepEqual(qa(h, '.tk-event').map((el) => el.textContent.split(' · ')[0]), ['Maya made this', 'Maya moved it to Doing', 'Maya gave it to you', 'Maya changed this ticket']);
  assert.deepEqual(qa(h, '[data-tk-act="comment-edit"]').map((el) => el.dataset.seq), ['3'], 'only your own');
  act(h, 'comment-edit').click();
  const editor = q(h, '[data-tk-edit-field]');
  assert.equal(editor.value, 'mine');
  type(h, editor, 'mine, better');
  act(h, 'comment-save').click();
  await flush();
  assert.deepEqual([h.sent('ticketCommentEdit')[0].payload.seq, h.sent('ticketCommentEdit')[0].payload.text], [3, 'mine, better']);
  act(h, 'comment-delete').click();
  act(h, 'comment-confirm').click();
  await flush();
  assert.equal(h.sent('ticketCommentDelete')[0].payload.seq, 3);
  assert.match(q(h, '[data-tk-seq="3"]').textContent, /Comment deleted/);
});

test('a reader may comment and follow but not change; a read-only member may not comment', async (t) => {
  await t.test('project reader', async (inner) => {
    const { h } = await openTicket(inner, { list: listAnswer({ tickets: true, projects: [project(P1, 'jenny-site', 'reader')] }) });
    for (const name of ['state', 'assignee', 'label', 'due']) assert.equal(field(h, name).disabled, true, name);
    assert.equal(q(h, '.tk-facts .tk-why').textContent, 'Only writers can change a ticket. You can comment.');
    assert.equal(act(h, 'work').disabled, true);
    assert.equal(act(h, 'follow').disabled, false);
    assert.equal(box(h).disabled, false);
  });
  await t.test('read-only in the team', async (inner) => {
    const { h } = await openTicket(inner, { team: memberTeam({ role: 'read_only' }), list: listAnswer({ tickets: true, projects: [project(P1, 'jenny-site', 'reader')] }) });
    assert.equal(box(h).disabled, true);
    assert.equal(act(h, 'comment').disabled, true);
    assert.match(q(h, '[data-tp="commentwhy"]').textContent, /Read-only members cannot comment\./);
  });
});

test('opening a ticket with news marks it seen once; an answer for a ticket already left changes nothing', async (t) => {
  const late = deferred();
  const tickets = [whole(row(14, { news: { change: 'commented', by: MAYA } })), whole(row(15, { title: 'The other one' }))];
  const base = host(tickets);
  let slow = true;
  const { h, push } = await openTicket(t, { tickets, number: 15, answers: { ticketGet: (p) => (p.number === 14 && slow ? late.promise : base.ticketGet(p)) } });
  act(h, 'back').click();
  await flush();
  q(h, '[data-tk-act="open"][data-n="14"]').click();
  await flush();
  act(h, 'back').click();
  await flush();
  q(h, '[data-tk-act="open"][data-n="15"]').click();
  await flush();
  slow = false;
  late.resolve(base.ticketGet({ number: 14 }));
  await flush();
  assert.match(q(h, '.tk-title').textContent, /The other one/);
  assert.equal(h.sent('ticketSeen').length, 0);
  act(h, 'back').click();
  await flush();
  q(h, '[data-tk-act="open"][data-n="14"]').click();
  await flush();
  push({ kind: 'tickets_changed', project_id: P1, number: 14, rev: 1, change: 'updated' });
  await flush();
  assert.deepEqual(h.sent('ticketSeen').map((c) => c.payload.number), [14]);
});

test('Work on this opens the chat it made, a refusal says why, and a ticket gone elsewhere says so', async (t) => {
  let ok = false;
  const tickets = [whole(row(14))];
  const base = host(tickets);
  const { h, push } = await openTicket(t, { tickets, answers: { ticketWork: () => (ok ? { ok: true, ticket: structuredClone(tickets[0]), session_id: SESSION, linked: true } : refuse('team_ticket_write_failed')),
    ticketGet: (p) => base.ticketGet(p) } });
  act(h, 'work').click();
  await flush();
  assert.equal(intents.length, 0);
  assert.notEqual(q(h, '[data-tp="note"]').textContent, '');
  ok = true;
  act(h, 'work').click();
  await flush();
  assert.deepEqual(intents, [{ teamId: OTHER, projectId: P1, kind: 'conversation', sessionId: SESSION, fresh: true }]);
  tickets.length = 0;
  push({ kind: 'tickets_changed', project_id: P1, number: 14, rev: 2, change: 'deleted' });
  await flush();
  assert.match(q(h, '[data-tk-gone]').textContent, /This ticket was deleted\./);
  act(h, 'back').click();
  await flush();
  assert.equal(q(h, '[data-tk-act="open"][data-n="14"]'), null);
});

test('a project admin deletes from the page menu and can undo; others find it greyed', async (t) => {
  const tickets = [whole(row(14))];
  const { h } = await openTicket(t, { tickets, projectId: P2, answers: { ticketDelete: { ok: true }, ticketRestore: () => ({ ok: true, ticket: { ...structuredClone(tickets[0]), rev: 3 } }) } });
  act(h, 'menu').click();
  const item = [...doc(h).querySelectorAll('.inv-context-menu-item')].find((el) => /Delete ticket/.test(el.textContent));
  item.click();
  await flush();
  assert.deepEqual(h.sent('ticketDelete')[0].payload, { team_id: OTHER, project_id: P2, number: 14, expected_rev: 1 });
  assert.match(q(h, '[data-tk-status]').textContent, /Deleted #14\./);
  assert.equal(q(h, '[data-tk-act="open"][data-n="14"]'), null);
  act(h, 'undo').click();
  await flush();
  assert.equal(h.sent('ticketRestore')[0].payload.number, 14);
  assert.ok(q(h, '[data-tk-act="open"][data-n="14"]'));
});

test('New ticket keeps the typed words through a refusal, then adds it; Edit sends the revision it was opened over', async (t) => {
  let full = true;
  let conflict = false;
  const tickets = [whole(row(14))];
  const base = host(tickets);
  const { h } = await openTicket(t, { tickets, number: 0, answers: { ticketUpdate: (p) => (conflict ? refuse('team_ticket_conflict') : base.ticketUpdate(p)), ticketCreate: (p) => {
    if (full) return refuse('team_ticket_limit');
    tickets.push(whole(row(15, { title: p.title, assignee: p.assignee || null })));
    return { ok: true, ticket: structuredClone(tickets[1]), source_kept: true };
  } } });
  act(h, 'new').click();
  await flush();
  modal(h, '[data-step-modal-action="save"]').click();
  await flush();
  assert.equal(h.sent('ticketCreate').length, 0, 'no title, nothing sent');
  type(h, modal(h, '#teamTicketTitle'), 'Write the launch note');
  type(h, modal(h, '#teamTicketText'), 'Two paragraphs');
  assert.match(modal(h, '.team-modal-form').textContent, /Goes to jenny-site’s tickets\. Everyone in the project can see it\./);
  modal(h, '[data-step-modal-action="save"]').click();
  await flush();
  assert.match(modal(h, '.team-modal-form').textContent, /This project has 2,000 open tickets, the most it can hold\./);
  assert.equal(modal(h, '#teamTicketTitle').value, 'Write the launch note');
  assert.equal(modal(h, '#teamTicketText').value, 'Two paragraphs');
  full = false;
  modal(h, '[data-step-modal-action="save"]').click();
  await flush();
  assert.equal(doc(h).querySelector('[data-step-modal]'), null);
  assert.deepEqual(h.sent('ticketCreate').at(-1).payload, { team_id: OTHER, project_id: P1, title: 'Write the launch note', text: 'Two paragraphs' });
  assert.ok(q(h, '[data-tk-act="open"][data-n="15"]'));
  q(h, '[data-tk-act="open"][data-n="14"]').click();
  await flush();
  act(h, 'edit').click();
  await flush();
  type(h, modal(h, '#teamTicketTitle'), 'Renamed');
  modal(h, '[data-step-modal-action="save"]').click();
  await flush();
  assert.deepEqual([h.sent('ticketUpdate')[0].payload.title, h.sent('ticketUpdate')[0].payload.expected_rev], ['Renamed', 1]);
  act(h, 'edit').click();
  await flush();
  Object.assign(tickets[0], { text: 'Changed by Maya', rev: 5 });
  conflict = true;
  type(h, modal(h, '#teamTicketTitle'), 'Mine');
  modal(h, '[data-step-modal-action="save"]').click();
  await flush();
  assert.match(modal(h, '.team-modal-form').textContent, /Someone changed this ticket just now\./);
  assert.doesNotMatch(modal(h, '.team-modal-form').textContent, /Here is the latest/, 'the latest is not shown yet');
  const latest = () => modal(h, '[data-tk-latest]');
  assert.equal(latest().textContent, 'Show the latest');
  latest().click();
  await flush();
  assert.match(modal(h, '.team-tk-latest').textContent, /Changed by Maya/);
  assert.equal(modal(h, '#teamTicketTitle').value, 'Mine', 'what was typed stays');
});

test('a ticket_news push raises the sentence, never for the ticket on screen, and its click opens the ticket', async (t) => {
  const { h, push, view } = await openTicket(t, { number: 14 });
  h.window.rendererTeamProjectStore = require('../renderer/team/renderer-team-project-store'); // the app's global, for the project's name
  const sent = [];
  let openHandler = null;
  const notifier = require('../renderer/team/renderer-team-notify').createNotifier({ windowRef: h.window, state: { ui: { activeView: 'team' } }, store: h.store,
    controller: () => ({ notifyTeam: (c) => { sent.push(c); return c; }, setTeamOpenHandler: (fn) => { openHandler = fn; } }) });
  h.cleanups.push(() => notifier.stop());
  const news = (number, change) => push({ kind: 'ticket_news', project_id: P1, number, change, actor_member_id: MAYA });
  news(14, 'commented');
  assert.equal(sent.length, 0, 'the ticket is on screen in a focused window');
  news(15, 'assigned');
  news(15, 'moved');
  news(16, 'commented');
  assert.deepEqual(sent.map((c) => c.title), ['Maya gave you #15', 'Maya moved #15', 'Maya commented on #16']);
  assert.deepEqual([sent[0].category, sent[0].body, sent[0].conversation], ['team', 'jenny-site', 'jenny-site #15']);
  const { normalizeNotificationCandidate } = require('../services/main/desktop-notifier');
  for (const c of sent) {
    const taken = normalizeNotificationCandidate(c);
    assert.deepEqual([taken.title, taken.teamId, taken.channelId, taken.messageId], [c.title, OTHER, c.channelId, c.messageId], 'main keeps the way back');
  }
  assert.equal(new Set(sent.map((c) => c.channelId)).size, sent.length, 'never counted together as "new messages"');
  q(h, '[data-tk-act="back"]').click();
  await flush();
  news(14, 'commented');
  assert.equal(sent.length, 4, 'no longer on screen');
  h.view.q('[data-team-tab-action="project-open"][data-project-id="' + P2 + '"]').click();
  await flush();
  openHandler({ category: 'team', teamId: OTHER, channelId: sent[3].channelId, messageId: sent[3].messageId });
  await flush();
  assert.match(view.q('[data-team-region="project"] .tk-title').textContent, /Ship the footer #14/);
});

const SUG = 'sug_' + 'A'.repeat(26);
const suggested = () => ({ ...whole(row(14, { state: 'doing', suggested: true })), suggestion: { id: SUG, state: 'review', because: 'The <b>fins</b> are bigger.', at: AT } });

test('Jenny’s suggestion is a tray: Move it sends the decision and shows the ticket moved; a refusal reads it again; a reader finds it greyed', async (t) => {
  let answer = refuse('team_ticket_suggestion_closed');
  const { h } = await openTicket(t, { tickets: [suggested()], answers: { ticketSuggestion: () => answer } });
  const tray = () => q(h, '[data-tk-suggest]');
  assert.match(tray().textContent, /Jenny suggests: move this to In review\.The <b>fins<\/b> are bigger\.No thanksMove it/);
  assert.equal(act(h, 'work').classList.contains('btn--primary'), false, 'one primary action at a time');
  const reads = h.sent('ticketGet').length;
  act(h, 'suggest-dismiss').click();
  await flush();
  assert.equal(h.sent('ticketGet').length, reads + 1);
  assert.notEqual(q(h, '[data-tp="note"]').textContent, '');
  answer = { ok: true, ticket: whole(row(14, { state: 'review', rev: 2 })) };
  act(h, 'suggest-accept').click();
  await flush();
  assert.deepEqual(h.sent('ticketSuggestion').map((c) => c.payload), ['dismiss', 'accept'].map((decision) => ({ team_id: OTHER, project_id: P1, id: SUG, decision })));
  assert.equal(tray(), null);
  assert.equal(field(h, 'state').value, 'review');
  const reader = await openTicket(t, { tickets: [suggested()], list: listAnswer({ tickets: true, projects: [project(P1, 'jenny-site', 'reader')] }) });
  assert.equal(act(reader.h, 'suggest-accept').disabled, true);
  assert.notEqual(act(reader.h, 'suggest-accept').title, '');
});

test('Work on this posts the ticket’s link in the new chat, then opens it; a chat that could not be linked is said, not opened', async (t) => {
  let linked = true;
  const session = SESSION;
  const { h } = await openTicket(t, { answers: { ticketWork: () => ({ ok: true, session_id: session, linked }), conversationMessagePost: { ok: true } } });
  act(h, 'work').click();
  await flush();
  assert.deepEqual(h.sent('conversationMessagePost').map((c) => c.payload), [{ team_id: OTHER, project_id: P1, session_id: session, text: 'Working on this. jenny-team:' + OTHER + '/ticket/' + P1 + '/14' }]);
  assert.deepEqual([intents.length, intents[0].kind, intents[0].sessionId, intents[0].fresh], [1, 'conversation', session, true]);
  linked = false;
  intents.length = 0;
  act(h, 'work').click();
  await flush();
  assert.deepEqual(intents, []);
  assert.match(q(h, '[data-tp="note"]').textContent, /could not be linked/);
});

test('Copy link puts the link on the clipboard, the first line opens the message it came from, and a due date in the history stays a date', async (t) => {
  const source = { kind: 'message', channel_id: 'chan_team', message_id: 'msg_' + 'b'.repeat(32) };
  const { h } = await openTicket(t, { tickets: [{ ...whole(row(14)), source, activity: [{ seq: 1, at: AT, by: MAYA, kind: 'created' }, { seq: 2, at: AT, by: MAYA, kind: 'due', to: '2020-01-05' }] }] });
  const copied = [];
  h.window.jennyShell = { ...h.window.jennyShell, clipboard: { writeText: async (text) => { copied.push(text); } } };
  act(h, 'copy').click();
  await flush();
  assert.deepEqual(copied, ['jenny-team:' + OTHER + '/ticket/' + P1 + '/14']);
  assert.equal(q(h, '[data-tp="note"]').textContent, 'Link copied');
  act(h, 'source').click();
  assert.equal(intents[0].kind, 'open');
  assert.deepEqual([intents[0].channelId, intents[0].messageId], [source.channel_id, source.message_id]);
  assert.doesNotMatch(q(h, '[data-tp="activity"]').textContent, /Overdue/);
  assert.match(q(h, '[data-tp="activity"]').textContent, /2020/);
});

test('news read on the project’s page leaves My tickets’ number too', async (t) => {
  const mineRows = { ok: true, partial: false, tickets: [{ ...row(14, { assignee: DOT, news: 'comment' }), project_id: P1 }] };
  const { h } = await openTicket(t, { tickets: [whole(row(14, { assignee: DOT, news: 'comment' }))], answers: { ticketsMine: mineRows }, number: 0 });
  const count = () => h.view.q('[data-team-tab-action="tickets-mine"] .team-count');
  assert.equal(count().textContent, '1');
  q(h, '[data-tk-act="open"][data-n="14"]').click();
  await flush();
  assert.equal(h.sent('ticketSeen').length, 1);
  assert.equal(count(), null);
});

test('the keyboard stays on the control after a change, a follow, a new label and an edit', async (t) => {
  const { h } = await openTicket(t);
  const at = () => doc(h).activeElement;
  field(h, 'state').focus();
  // The app's drop-down focuses the option inside its open list, so the option is the last thing that had the focus.
  field(h, 'state').options[1].dispatchEvent(new h.window.Event('focusin', { bubbles: true }));
  const changed = set(h, 'state', 'doing');
  const greyed = field(h, 'state'); // a browser drops the focus of a greyed-out field; jsdom keeps it and refuses to blur it
  greyed.disabled = false; greyed.blur(); greyed.disabled = true;
  assert.equal(at(), doc(h).body);
  await changed;
  assert.equal(at(), field(h, 'state'));
  act(h, 'follow').focus();
  act(h, 'follow').click();
  await flush();
  assert.equal(at(), act(h, 'follow'));
  field(h, 'label').focus();
  await set(h, 'label', '__new');
  type(h, modal(h, '#teamTicketLabelName'), 'docs');
  modal(h, '[data-step-modal-action="save"]').click();
  await flush();
  assert.equal(at(), field(h, 'label'));
  // Left without a label: the greyed field dropped the focus before the dialog opened, so the modal has none to give back.
  field(h, 'label').blur();
  await set(h, 'label', '__new');
  modal(h, '[data-step-modal-action="cancel"]').click();
  await flush();
  assert.equal(at(), field(h, 'label'));
  act(h, 'edit').focus();
  act(h, 'edit').click();
  await flush();
  type(h, modal(h, '#teamTicketTitle'), 'Another title');
  modal(h, '[data-step-modal-action="save"]').click();
  await flush();
  assert.equal(at(), act(h, 'edit'));
});

// JB-539: the ticket is deleted elsewhere while something of this member's is on its way.
test('a ticket deleted while a comment, a chat, a label, a menu or an edit is on its way says so and throws nothing', async (t) => {
  const gone = async (h, push, tickets) => {
    tickets.length = 0;
    push({ kind: 'tickets_changed', project_id: P1, number: 14, rev: 9, change: 'deleted' });
    await flush();
  };
  const notice = (h) => assert.match(q(h, '[data-tk-gone]').textContent, /This ticket was deleted\./);
  await t.test('comment refused', async (inner) => {
    const gate = deferred();
    const { h, push, tickets } = await openTicket(inner, { answers: { ticketComment: () => gate.promise } });
    type(h, box(h), 'Too late');
    act(h, 'comment').click();
    await flush();
    await gone(h, push, tickets);
    gate.resolve(refuse('team_ticket_not_found'));
    await flush();
    notice(h);
  });
  await t.test('work on this', async (inner) => {
    const gate = deferred();
    const { h, push, tickets } = await openTicket(inner, { answers: { ticketWork: () => gate.promise, conversationMessagePost: { ok: true } } });
    act(h, 'work').click();
    await flush();
    await gone(h, push, tickets);
    gate.resolve({ ok: true, session_id: SESSION, linked: true });
    await flush();
    assert.equal(h.sent('conversationMessagePost').length, 1, 'the chat that was made is still opened');
    assert.equal(intents.at(-1).sessionId, SESSION);
    notice(h);
  });
  await t.test('new label and delete from the menu', async (inner) => {
    const { h, push, tickets } = await openTicket(inner, { projectId: P2 });
    act(h, 'menu').click();
    const item = [...doc(h).querySelectorAll('.inv-context-menu-item')].find((el) => /Delete ticket/.test(el.textContent));
    await set(h, 'label', '__new');
    tickets.length = 0;
    push({ kind: 'tickets_changed', project_id: P2, number: 14, rev: 9, change: 'deleted' });
    await flush();
    type(h, modal(h, '#teamTicketLabelName'), 'docs');
    modal(h, '[data-step-modal-action="save"]').click();
    item.click();
    await flush();
    assert.equal(h.sent('ticketUpdate').length, 0);
    assert.equal(h.sent('ticketDelete').length, 0);
    notice(h);
  });
  await t.test('edit that meets the deletion as a conflict', async (inner) => {
    const tickets = [whole(row(14))];
    const { h } = await openTicket(inner, { tickets, answers: { ticketUpdate: () => { tickets.length = 0; return refuse('team_ticket_conflict'); } } });
    act(h, 'edit').click();
    await flush();
    type(h, modal(h, '#teamTicketTitle'), 'Mine');
    modal(h, '[data-step-modal-action="save"]').click();
    await flush();
    assert.match(modal(h, '.team-modal-form').textContent, /This ticket was deleted\./);
    assert.equal(modal(h, '#teamTicketTitle').value, 'Mine', 'what was typed stays');
    assert.equal(modal(h, '#teamTicketTitle').disabled, false);
    assert.equal(modal(h, '[data-step-modal-action="save"]').disabled, true);
    assert.equal(modal(h, '[data-step-modal-action="cancel"]').disabled, false);
    notice(h);
  });
});
