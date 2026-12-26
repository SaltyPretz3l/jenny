'use strict';

// new-test-file: row 272 team tickets on the member client: seventeen IPC methods with their payload and answer
// checks, the two ticket events and the `tickets` flag of projects.list. A new surface; team-ipc-contract and
// team-project-ipc are at the line cap.
//
// Payloads run through the real validator; answers through project-answers.js; events, the flag and the sent host
// params through the real team projects client over a fake manager.

const assert = require('node:assert/strict');
const test = require('node:test');

const TEAM_DESCRIPTORS = require('../services/ipc-contract/descriptors-team');
const { PROJECT_OPERATIONS, validatePayload } = require('../services/team/ipc-methods');
const { checkedRuleEvent, projectAnswer } = require('../services/team/project-answers');
const { PROJECT_REASONS } = require('../services/team/project-reasons');
const { createTeamProjects } = require('../services/team/team-projects');

const TEAM = 'team_fakeTeam000000000';
const PROJECT = 'project_alpha';
const OTHER_PROJECT = 'project_beta';
const MEMBER = 'member_AAAAAAAAAAAAAAAA';
const MATE = 'member_BBBBBBBBBBBBBBBB';
const SESSION = 'sess_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const MESSAGE = 'msg_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const CHANNEL = `chan_${PROJECT}`;
const SUG = 'sug_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const AT = '2026-12-23T10:00:00.000Z';
const SMILE = '\u{1F600}';

const BASE = { team_id: TEAM, project_id: PROJECT };
const ONE = { ...BASE, number: 14 };

const OPERATIONS = Object.freeze({
  ticketsList: 'team.project.tickets.list',
  ticketGet: 'team.project.tickets.get',
  ticketActivity: 'team.project.tickets.activity',
  ticketSeen: 'team.project.tickets.seen',
  ticketFollow: 'team.project.tickets.follow',
  ticketComment: 'team.project.tickets.comment',
  ticketCommentEdit: 'team.project.tickets.comment_edit',
  ticketCommentDelete: 'team.project.tickets.comment_delete',
  ticketCreate: 'team.project.tickets.create',
  ticketUpdate: 'team.project.tickets.update',
  ticketDelete: 'team.project.tickets.delete',
  ticketRestore: 'team.project.tickets.restore',
  ticketsTrash: 'team.project.tickets.trash',
  ticketsMine: 'team.tickets.mine',
  ticketWork: 'team.project.tickets.work',
  ticketSources: 'team.tickets.sources',
  ticketSuggestion: 'team.project.tickets.suggestion',
});

const kebab = (name) => name.replace(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`);
const turn = () => new Promise((resolve) => { setImmediate(resolve); });
const invalid = (answer) => answer.ok === false && answer.error.reason === 'team_answer_invalid';
const without = (object, key) => { const { [key]: _gone, ...rest } = object; return rest; };
const passes = (method, payload) => assert.deepEqual(validatePayload(method, payload), { ok: true, value: payload }, `${method} ${JSON.stringify(payload).slice(0, 120)}`);
const fails = (method, payload) => assert.equal(validatePayload(method, payload).ok, false, `${method} ${JSON.stringify(payload)?.slice(0, 160)}`);

// ----------------------------------------------------------------------------- the tables

test('the seventeen ticket methods each have a descriptor and one host operation', () => {
  assert.equal(Object.keys(OPERATIONS).length, 17);
  for (const [method, operation] of Object.entries(OPERATIONS)) {
    assert.equal(PROJECT_OPERATIONS[method], operation, method);
    assert.deepEqual({ ...TEAM_DESCRIPTORS[`team.${method}`] }, { kind: 'invoke', channel: `team:${kebab(method)}` }, method);
  }
});

// ----------------------------------------------------------------------------- payloads

test('the methods on one ticket take a team, a project and a number from 1 to 999999, and nothing else', () => {
  for (const method of ['ticketGet', 'ticketSeen', 'ticketRestore', 'ticketWork']) {
    passes(method, ONE);
    passes(method, { ...ONE, number: 999_999 });
    for (const bad of [BASE, without(ONE, 'team_id'), without(ONE, 'project_id'), { ...ONE, number: 0 }, { ...ONE, number: 1_000_000 },
      { ...ONE, number: 1.5 }, { ...ONE, number: '14' }, { ...ONE, extra: 1 }, { ...ONE, project_id: 'project_general' }, { ...ONE, team_id: 'nope' }, null, []]) {
      fails(method, bad);
    }
  }
  passes('ticketsTrash', BASE);
  fails('ticketsTrash', ONE);
  passes('ticketsMine', { team_id: TEAM });
  for (const bad of [BASE, {}, null, { team_id: 'nope' }]) fails('ticketsMine', bad);
});

test('ticketsList: a group, and an optional person, label, search and cursor inside their bounds', () => {
  for (const group of ['open', 'done', 'wont']) passes('ticketsList', { ...BASE, group });
  const full = { ...BASE, group: 'open', who: MEMBER, label: 'bug', find: '14', cursor: 'abc_DEF-123' };
  passes('ticketsList', full);
  passes('ticketsList', { ...full, who: 'none', label: SMILE.repeat(24), find: SMILE.repeat(120), cursor: 'a'.repeat(200) });
  for (const bad of [BASE, { ...full, group: 'todo' }, { ...full, who: 'all' }, { ...full, who: null }, { ...full, label: '' }, { ...full, label: null },
    { ...full, label: 'x'.repeat(25) }, { ...full, label: 'a\nb' }, { ...full, find: '' }, { ...full, find: 'x'.repeat(121) }, { ...full, find: 'a\u0007' },
    { ...full, cursor: '' }, { ...full, cursor: 'a'.repeat(201) }, { ...full, cursor: 'a b' }, { ...full, limit: 5 }]) fails('ticketsList', bad);
});

test('ticketActivity, ticketFollow and ticketDelete each take their one more field', () => {
  passes('ticketActivity', { ...ONE, before: 51 });
  for (const bad of [ONE, { ...ONE, before: 0 }, { ...ONE, before: '5' }, { ...ONE, before: 2.5 }]) fails('ticketActivity', bad);
  passes('ticketFollow', { ...ONE, on: false });
  for (const bad of [ONE, { ...ONE, on: 1 }]) fails('ticketFollow', bad);
  passes('ticketDelete', { ...ONE, expected_rev: 0 });
  for (const bad of [ONE, { ...ONE, expected_rev: -1 }, { ...ONE, expected_rev: '1' }]) fails('ticketDelete', bad);
});

test('the comment methods: 1 to 4,000 code points that keep line breaks, and a sequence number', () => {
  const comment = { ...ONE, text: 'Done.\r\n\tSee the file.' };
  passes('ticketComment', comment);
  passes('ticketComment', { ...ONE, text: SMILE.repeat(4000) });
  for (const bad of [ONE, { ...ONE, text: '' }, { ...ONE, text: ' \n ' }, { ...ONE, text: 'x'.repeat(4001) }, { ...ONE, text: SMILE.repeat(4001) }, { ...ONE, text: 'a\u0007' },
    { ...ONE, text: 'a\ud800' }, { ...ONE, text: 5 }, { ...comment, seq: 1 }]) fails('ticketComment', bad);
  passes('ticketCommentEdit', { ...comment, seq: 3 });
  for (const bad of [comment, { ...comment, seq: 0 }, { ...ONE, seq: 3 }, { ...comment, seq: 3, text: '' }]) fails('ticketCommentEdit', bad);
  passes('ticketCommentDelete', { ...ONE, seq: 3 });
  for (const bad of [ONE, { ...ONE, seq: 0 }, { ...ONE, seq: 3, text: 'x' }]) fails('ticketCommentDelete', bad);
});

test('ticketCreate: a one-line title, a text, and optional assignee, label, due date and source', () => {
  const good = { ...BASE, title: 'Fix the build', text: '' };
  passes('ticketCreate', good);
  passes('ticketCreate', { ...good, assignee: null, label: null, due: null });
  passes('ticketCreate', { ...good, title: SMILE.repeat(120), text: SMILE.repeat(8000), assignee: MEMBER, label: 'bug', due: '2028-02-29' });
  passes('ticketCreate', { ...good, source: { kind: 'message', channel_id: CHANNEL, message_id: MESSAGE } });
  passes('ticketCreate', { ...good, source: { kind: 'turn', session_id: SESSION, message_id: 'msg_1' } });
  for (const bad of [without(good, 'title'), without(good, 'text'), { ...good, title: '' }, { ...good, title: '   ' }, { ...good, title: 'x'.repeat(121) },
    { ...good, title: 'two\nlines' }, { ...good, title: 'a\u2028b' }, { ...good, title: 'a\ud800' }, { ...good, text: 'x'.repeat(8001) },
    { ...good, text: 'a\u0000' }, { ...good, assignee: 'someone' }, { ...good, label: '' }, { ...good, label: '  ' }, { ...good, label: 'x'.repeat(25) }, { ...good, label: 'a\tb' },
    { ...good, due: '2027-02-29' }, { ...good, due: '2026-13-01' }, { ...good, due: '2026-04-31' }, { ...good, due: '2026-4-1' }, { ...good, due: AT },
    { ...good, source: null }, { ...good, source: { kind: 'file' } }, { ...good, source: { kind: 'turn', session_id: SESSION, message_id: 'msg_1', extra: 1 } },
    { ...good, state: 'todo' }, { ...good, number: 1 }]) fails('ticketCreate', bad);
});

test('ticketUpdate needs an expected revision and at least one changed field', () => {
  const rev = { ...ONE, expected_rev: 2 };
  for (const change of [{ title: 'T' }, { text: '' }, { state: 'wont' }, { assignee: null }, { assignee: MATE }, { label: null }, { due: '2026-12-31' }]) {
    passes('ticketUpdate', { ...rev, ...change });
  }
  passes('ticketUpdate', { ...rev, title: 'T', text: 'b', state: 'doing', assignee: MEMBER, label: 'x', due: null });
  for (const bad of [rev, ONE, { ...ONE, title: 'T' }, { ...rev, state: 'closed' }, { ...rev, state: null }, { ...rev, title: null }, { ...rev, text: null },
    { ...rev, due: '2026-02-30' }, { ...rev, title: 'T', source: null }]) fails('ticketUpdate', bad);
});

test('ticketSources takes exactly one of a channel and a conversation', () => {
  passes('ticketSources', { team_id: TEAM, channel_id: CHANNEL });
  passes('ticketSources', { team_id: TEAM, session_id: SESSION });
  for (const bad of [{ team_id: TEAM }, { team_id: TEAM, channel_id: CHANNEL, session_id: SESSION }, { team_id: TEAM, channel_id: '../x' },
    { team_id: TEAM, session_id: 'chan_team' }, { ...BASE, session_id: SESSION }, { channel_id: CHANNEL }]) fails('ticketSources', bad);
});

test('ticketSuggestion changes a draft only when it is accepted', () => {
  const accept = { ...BASE, id: SUG, decision: 'accept' };
  passes('ticketSuggestion', accept);
  passes('ticketSuggestion', { ...accept, title: 'T', text: '', assignee: null });
  passes('ticketSuggestion', { ...accept, decision: 'dismiss' });
  for (const bad of [{ ...accept, decision: 'maybe' }, { ...accept, id: 'sug_x' }, { ...accept, id: MESSAGE }, without(accept, 'id'), without(accept, 'decision'),
    { ...accept, decision: 'dismiss', title: 'T' }, { ...accept, decision: 'dismiss', text: '' }, { ...accept, decision: 'dismiss', assignee: null },
    { ...accept, title: '' }, { ...accept, assignee: 'x' }, { ...accept, number: 1 }]) fails('ticketSuggestion', bad);
});

// ----------------------------------------------------------------------------- answers

const ROW = (extra = {}) => ({ number: 14, rev: 3, title: 'Fix the build', state: 'doing', assignee: MEMBER, holder_left: false, label: 'bug',
  due: '2026-12-31', created_by: MATE, created_at: AT, updated_at: AT, closed_at: null, comments: 2, suggested: false, following: true,
  news: { change: 'moved', by: MATE }, ...extra });
const ENTRIES = () => [
  { seq: 1, at: AT, by: MATE, kind: 'created' },
  { seq: 2, at: AT, by: MEMBER, kind: 'comment', text: 'line\nline', edited_at: null, gone: false },
  { seq: 3, at: AT, by: MEMBER, kind: 'comment', text: '', edited_at: AT, gone: true },
  { seq: 4, at: AT, by: MEMBER, kind: 'state', from: 'todo', to: 'doing', suggested: true },
  { seq: 5, at: AT, by: MATE, kind: 'assignee', to: null },
  { seq: 6, at: AT, by: MATE, kind: 'label', to: 'bug' },
  { seq: 7, at: AT, by: MATE, kind: 'due', to: '2026-12-31' },
  { seq: 8, at: AT, by: null, kind: 'title' },
  { seq: 9, at: AT, by: MATE, kind: 'text' },
  { seq: 10, at: AT, by: MATE, kind: 'chat', session_id: SESSION },
  { seq: 11, at: AT, by: MATE, kind: 'deleted' },
  { seq: 12, at: AT, by: MATE, kind: 'restored' },
];
const CHAT = (extra = {}) => ({ session_id: SESSION, title: '#14 Fix the build', gone: false, by: MEMBER, at: AT, ...extra });
const WORK = (extra = {}) => ({ path: 'src/app.js', session_id: SESSION, prompter_member_id: MEMBER, approver_member_id: null, rule: true,
  reverted: false, at: AT, ...extra });
const SUGGESTION = (extra = {}) => ({ id: SUG, state: 'review', because: 'The tests pass.', at: AT, ...extra });
const TICKET = (extra = {}) => ({ ...ROW(), text: 'Make it green.\n', source: { kind: 'message', channel_id: CHANNEL, message_id: MESSAGE },
  chats: [CHAT()], work: [WORK()], suggestion: SUGGESTION(), activity: ENTRIES(), more: false, ...extra });
const DRAFT = (extra = {}) => ({ id: SUG, project_id: PROJECT, message_id: MESSAGE, title: 'Add a test', text: '', looks_like: null, at: AT, ...extra });
const FOUND = (extra = {}) => ({ project_id: PROJECT, number: 14, title: 'Fix the build', state: 'doing', message_id: MESSAGE, ...extra });
const OF_CHAT = (extra = {}) => without(FOUND(extra), 'message_id');
const COUNTS = { todo: 1, doing: 2, review: 0, done: 5, wont: 1 };

const ASKED = { project_id: PROJECT, number: 14 };
const get = (ticket, asked = ASKED) => projectAnswer('team.project.tickets.get', { ok: true, ticket }, asked);
const rows = (tickets) => projectAnswer('team.project.tickets.list', { ok: true, tickets, next: null, counts: COUNTS, labels: ['bug'] }, { project_id: PROJECT, group: 'open' });
const TICKET_OPERATIONS = ['get', 'comment', 'comment_edit', 'comment_delete', 'update', 'restore'].map((name) => `team.project.tickets.${name}`);

test('a ticket answer is rebuilt from its checked fields, for every operation that answers one', () => {
  for (const operation of TICKET_OPERATIONS) {
    const answer = { ok: true, ticket: TICKET() };
    const got = projectAnswer(operation, answer, ASKED);
    assert.deepEqual(got, answer, operation);
    assert.notEqual(got.ticket, answer.ticket, 'a fresh object');
    assert.notEqual(got.ticket.source, answer.ticket.source);
  }
  for (const source of [null, { kind: 'turn', session_id: SESSION, message_id: 'msg_1' }]) assert.deepEqual(get(TICKET({ source })).ticket.source, source);
  const empty = TICKET({ assignee: null, label: null, due: null, news: null, suggestion: null, chats: [CHAT({ title: null, gone: true })], work: [], activity: [] });
  assert.deepEqual(get(empty).ticket, empty);
  assert.deepEqual(projectAnswer('team.project.tickets.create', { ok: true, ticket: TICKET(), source_kept: false }, { project_id: PROJECT }),
    { ok: true, ticket: TICKET(), source_kept: false });
  assert.deepEqual(projectAnswer('team.project.tickets.work', { ok: true, ticket: TICKET(), session_id: SESSION, linked: true }, ASKED),
    { ok: true, ticket: TICKET(), session_id: SESSION, linked: true });
  const suggestion = { project_id: PROJECT, id: SUG, decision: 'accept' };
  assert.deepEqual(projectAnswer('team.project.tickets.suggestion', { ok: true, ticket: null }, suggestion), { ok: true, ticket: null });
  assert.deepEqual(projectAnswer('team.project.tickets.suggestion', { ok: true, ticket: TICKET({ number: 99 }) }, suggestion).ticket.number, 99);
});

test('a key a newer host adds is dropped at every depth, never refused', () => {
  const noisy = (value) => {
    if (Array.isArray(value)) return value.map(noisy);
    if (!value || typeof value !== 'object') return value;
    return { ...Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, noisy(inner)])), later: 'x' };
  };
  const cases = [
    ['team.project.tickets.get', { ticket: TICKET() }],
    ['team.project.tickets.list', { tickets: [ROW()], next: 'c_1', counts: COUNTS, labels: ['bug'] }],
    ['team.project.tickets.activity', { activity: ENTRIES(), more: true }],
    ['team.project.tickets.follow', { following: true }],
    ['team.project.tickets.trash', { tickets: [ROW({ deleted_at: AT })] }],
    ['team.tickets.mine', { tickets: [ROW({ project_id: PROJECT })], partial: true }],
    ['team.tickets.sources', { tickets: [FOUND()], ticket: OF_CHAT(), drafts: [DRAFT({ looks_like: 11 })] }],
    ['team.project.tickets.seen', {}],
    ['team.project.tickets.delete', {}],
  ];
  for (const [operation, body] of cases) {
    const got = projectAnswer(operation, noisy({ ok: true, ...body }), {});
    assert.deepEqual(got, { ok: true, ...body }, operation);
  }
});

test('an entry of a kind this client does not know keeps its sequence, time, member and kind only', () => {
  const later = { seq: 1, at: AT, by: null, kind: 'pinned', to: 'x', text: 'y' };
  assert.deepEqual(get(TICKET({ activity: [later] })).ticket.activity, [{ seq: 1, at: AT, by: null, kind: 'pinned' }]);
  for (const kind of ['Pinned', 'two words', '', 'x'.repeat(33), 7, null, ['comment']]) {
    assert.ok(invalid(get(TICKET({ activity: [{ ...later, kind }] }))), String(kind));
  }
});

test('a row or a ticket with a missing or bad value refuses the whole answer', () => {
  const rowBad = [{ number: 0 }, { number: 1_000_000 }, { number: '14' }, { number: undefined }, { rev: -1 }, { rev: undefined }, { title: '' },
    { title: 'x'.repeat(121) }, { title: 'two\nlines' }, { title: 'a\ud800' }, { state: 'closed' }, { assignee: 'x' }, { assignee: undefined },
    { holder_left: 'no' }, { label: '' }, { label: 'x'.repeat(25) }, { label: 'a\u0007' }, { due: '2026-02-30' }, { due: AT }, { due: undefined },
    { created_by: null }, { created_at: 'today' }, { created_at: '2026-12-23T10:00:00Z' }, { updated_at: null }, { closed_at: 5 }, { comments: -1 },
    { suggested: undefined }, { following: 1 }, { news: {} }, { news: { change: 'deleted', by: MATE } }, { news: { change: 'moved', by: 'x' } },
    { news: undefined }, { project_id: 'nope' }, { deleted_at: 'x' }];
  for (const change of rowBad) {
    assert.ok(invalid(rows([ROW(change)])), `list ${JSON.stringify(change)}`);
    assert.ok(invalid(get(TICKET(change))), `get ${JSON.stringify(change)}`);
  }
  const entry = (at, change) => ENTRIES().map((one, index) => (index === at ? { ...one, ...change } : one));
  const ticketBad = [{ text: 'x'.repeat(8001) }, { text: 'a\u0007' }, { text: undefined }, { source: undefined }, { source: { kind: 'file' } },
    { source: { kind: 'message', channel_id: '../x', message_id: MESSAGE } }, { source: { kind: 'turn', session_id: SESSION, message_id: 'a b' } },
    { chats: Array.from({ length: 21 }, () => CHAT()) }, { chats: [CHAT({ session_id: 'x' })] }, { chats: [CHAT({ title: 'a\nb' })] },
    { chats: [CHAT({ by: undefined })] }, { chats: undefined }, { work: Array.from({ length: 101 }, () => WORK()) }, { work: [WORK({ path: '' })] },
    { work: [WORK({ path: 'a\nb' })] }, { work: [WORK({ path: 'x'.repeat(1025) })] }, { work: [WORK({ approver_member_id: undefined })] },
    { work: [WORK({ rule: 'yes' })] }, { suggestion: undefined }, { suggestion: SUGGESTION({ id: 'sug_x' }) }, { suggestion: SUGGESTION({ state: 'closed' }) },
    { suggestion: SUGGESTION({ because: 'x'.repeat(401) }) }, { suggestion: SUGGESTION({ because: undefined }) }, { activity: undefined }, { more: undefined },
    { activity: entry(0, { seq: 0 }) }, { activity: entry(0, { at: 'x' }) }, { activity: entry(0, { by: 'x' }) }, { activity: entry(1, { seq: 1 }) },
    { activity: entry(2, { seq: 1 }) }, { activity: entry(1, { text: 'x'.repeat(4001) }) }, { activity: entry(1, { text: 'a\u0007' }) },
    { activity: entry(1, { edited_at: undefined }) }, { activity: entry(1, { gone: undefined }) }, { activity: entry(2, { text: 'still here' }) },
    { activity: entry(3, { from: 'x' }) }, { activity: entry(3, { suggested: undefined }) }, { activity: entry(4, { to: 'x' }) },
    { activity: entry(5, { to: 'x'.repeat(25) }) }, { activity: entry(6, { to: '2026-02-30' }) }, { activity: entry(9, { session_id: undefined }) }];
  for (const change of ticketBad) assert.ok(invalid(get(TICKET(change))), JSON.stringify(change).slice(0, 160));
  assert.ok(invalid(get(undefined)));
  assert.ok(invalid(get(null)), 'only a suggestion may answer no ticket');
});

test('the lists, counts, labels and cursor are bounded, and `mine` and `trash` rows name what they must', () => {
  const list = (change) => projectAnswer('team.project.tickets.list', { ok: true, tickets: [ROW()], next: null, counts: COUNTS, labels: [], ...change }, BASE);
  assert.equal(list({ tickets: Array.from({ length: 500 }, () => ROW()) }).ok, true);
  for (const change of [{ tickets: Array.from({ length: 501 }, () => ROW()) }, { tickets: undefined }, { next: '' }, { next: 'a b' }, { next: 'a'.repeat(201) },
    { next: undefined }, { counts: without(COUNTS, 'wont') }, { counts: { ...COUNTS, done: -1 } }, { labels: Array.from({ length: 41 }, (_, n) => `l${n}`) },
    { labels: [''] }, { labels: ['a\nb'] }, { labels: undefined }]) assert.ok(invalid(list(change)), JSON.stringify(change).slice(0, 120));
  const mine = (tickets, partial = false) => projectAnswer('team.tickets.mine', { ok: true, tickets, partial }, {});
  assert.ok(invalid(mine([ROW()])), 'mine names the project');
  assert.ok(invalid(mine([ROW({ project_id: PROJECT })], 'no')));
  const trash = (tickets) => projectAnswer('team.project.tickets.trash', { ok: true, tickets }, BASE);
  assert.ok(invalid(trash([ROW()])), 'trash says when it was deleted');
  const sources = (change) => projectAnswer('team.tickets.sources', { ok: true, tickets: [], ticket: null, drafts: [], ...change }, { channel_id: CHANNEL });
  assert.equal(sources({}).ok, true);
  for (const change of [{ tickets: Array.from({ length: 201 }, () => FOUND()) }, { tickets: [FOUND({ message_id: undefined })] },
    { tickets: [FOUND({ state: 'x' })] }, { ticket: {} }, { ticket: undefined }, { drafts: Array.from({ length: 51 }, () => DRAFT()) },
    { drafts: [DRAFT({ id: 'x' })] }, { drafts: [DRAFT({ looks_like: 0 })] }, { drafts: [DRAFT({ looks_like: undefined })] },
    { drafts: [DRAFT({ title: '' })] }, { drafts: [DRAFT({ text: 'x'.repeat(8001) })] }]) assert.ok(invalid(sources(change)), JSON.stringify(change).slice(0, 120));
});

test('an answer about another ticket or another project than the one asked for is refused', () => {
  for (const operation of [...TICKET_OPERATIONS, 'team.project.tickets.work']) {
    const body = { ok: true, session_id: SESSION, linked: true };
    assert.ok(invalid(projectAnswer(operation, { ...body, ticket: TICKET({ number: 15 }) }, ASKED)), `${operation} number`);
    assert.ok(invalid(projectAnswer(operation, { ...body, ticket: TICKET({ project_id: OTHER_PROJECT }) }, ASKED)), `${operation} project`);
  }
  assert.ok(invalid(rows([ROW({ project_id: OTHER_PROJECT })])));
  assert.equal(rows([ROW({ project_id: PROJECT })]).ok, true);
  assert.ok(invalid(projectAnswer('team.project.tickets.trash', { ok: true, tickets: [ROW({ deleted_at: AT, project_id: OTHER_PROJECT })] }, BASE)));
});

test('a host refusal keeps only its code and reason, and every ticket reason is listed', () => {
  const answer = projectAnswer('team.project.tickets.update', { ok: false, error: { code: 'CMP-HOST-0003', reason: 'team_ticket_conflict', secret: 'x' } }, ASKED);
  assert.deepEqual(answer, { ok: false, error: { code: 'CMP-HOST-0003', reason: 'team_ticket_conflict' } });
  for (const reason of ['team_tickets_off', 'team_tickets_unavailable', 'team_ticket_not_found', 'team_ticket_conflict', 'team_ticket_limit',
    'team_ticket_comment_limit', 'team_ticket_not_author', 'team_ticket_assignee_invalid', 'team_ticket_source_invalid', 'team_ticket_write_failed',
    'team_ticket_suggestion_closed']) assert.ok(PROJECT_REASONS.includes(reason), reason);
});

// ----------------------------------------------------------------------------- the project client

function fakeProjects(answer) {
  let handler = () => {};
  const sent = [];
  const manager = { snapshot: () => ({ state: 'online', member_state: 'active', role: 'member' }),
    onEvent: (fn) => { handler = fn; return () => {}; },
    command: async (operation, params, options) => { sent.push({ operation, params, options }); return answer(operation, params); } };
  const pushes = [];
  const logs = [];
  const timers = { setTimeout: () => ({ unref() {} }), clearTimeout() {} };
  const projects = createTeamProjects({ push: (p) => pushes.push(p), log: (level, event, fields) => logs.push({ level, event, fields }), timers });
  projects.connectionChanged(TEAM, manager);
  return { projects, pushes, logs, sent, fire: (event) => handler(event) };
}

test('each ticket method sends its one host operation with the payload less the team, and keeps nothing', async () => {
  const answers = {
    list: { tickets: [ROW()], next: null, counts: COUNTS, labels: [] }, get: { ticket: TICKET() }, activity: { activity: [], more: false }, seen: {},
    follow: { following: true }, create: { ticket: TICKET(), source_kept: true }, delete: {}, trash: { tickets: [ROW({ deleted_at: AT })] },
    mine: { tickets: [ROW({ project_id: PROJECT })], partial: false }, work: { ticket: TICKET(), session_id: SESSION, linked: true },
    sources: { tickets: [], ticket: null, drafts: [] }, suggestion: { ticket: null },
  };
  const f = fakeProjects((operation) => ({ ok: true, ...(answers[operation.split('.').pop()] ?? { ticket: TICKET() }) }));
  const payloads = {
    ticketsList: { ...BASE, group: 'open' }, ticketGet: ONE, ticketActivity: { ...ONE, before: 2 }, ticketSeen: ONE, ticketFollow: { ...ONE, on: true },
    ticketComment: { ...ONE, text: 'c' }, ticketCommentEdit: { ...ONE, seq: 2, text: 'c' }, ticketCommentDelete: { ...ONE, seq: 2 },
    ticketCreate: { ...BASE, title: 'T', text: '' }, ticketUpdate: { ...ONE, expected_rev: 1, state: 'done' }, ticketDelete: { ...ONE, expected_rev: 1 },
    ticketRestore: ONE, ticketsTrash: BASE, ticketsMine: { team_id: TEAM }, ticketWork: ONE, ticketSources: { team_id: TEAM, session_id: SESSION },
    ticketSuggestion: { ...BASE, id: SUG, decision: 'dismiss' },
  };
  for (const [method, operation] of Object.entries(OPERATIONS)) {
    for (let call = 0; call < 2; call += 1) {
      const before = f.sent.length;
      const answer = await f.projects.call(method, payloads[method]);
      assert.equal(answer.ok, true, `${method} ${JSON.stringify(answer)}`);
      assert.deepEqual(f.sent.slice(before).filter((one) => one.operation === operation).map((one) => [one.params, one.options]),
        [[without(payloads[method], 'team_id'), undefined]], `${method} call ${call + 1}`);
    }
  }
  await f.projects.stopAll();
});

test('the two ticket events are pushed with their ids and one word; a bad one is dropped and logged', async () => {
  const f = fakeProjects(() => ({ ok: true }));
  const changed = { project_id: PROJECT, number: 0, rev: 0, change: 'suggested' };
  const news = { project_id: PROJECT, number: 14, change: 'assigned', actor_member_id: MATE };
  f.fire({ event_type: 'team_project_tickets_changed', ...changed, title: 'leak' });
  f.fire({ event_type: 'team_ticket_news', ...news, text: 'leak' });
  const bad = [['team_project_tickets_changed', { ...changed, number: -1 }], ['team_project_tickets_changed', { ...changed, change: 'renamed' }],
    ['team_project_tickets_changed', without(changed, 'rev')], ['team_project_tickets_changed', { ...changed, project_id: 'x' }],
    ['team_ticket_news', { ...news, number: 0 }], ['team_ticket_news', { ...news, change: 'deleted' }], ['team_ticket_news', without(news, 'actor_member_id')]];
  for (const [type, payload] of bad) f.fire({ event_type: type, ...payload });
  await turn();
  assert.deepEqual(f.pushes.filter((push) => push.kind !== 'projects'), [{ team_id: TEAM, kind: 'tickets_changed', ...changed }, { team_id: TEAM, kind: 'ticket_news', ...news }]);
  const refused = f.logs.filter((line) => line.event === 'team.projects.event_refused');
  assert.deepEqual(refused.map((line) => line.fields), bad.map(([type]) => ({ type })));
  for (const change of ['created', 'updated', 'moved', 'assigned', 'commented', 'linked', 'deleted', 'restored', 'suggested']) {
    assert.ok(checkedRuleEvent('team_project_tickets_changed', { ...changed, number: 3, rev: 2, change }), change);
  }
  await f.projects.stopAll();
});

test('projects.list passes the tickets flag to the renderer and keeps absent and false apart', async () => {
  for (const flag of [undefined, false, true]) {
    const listed = { ok: true, projects: [{ id: PROJECT, name: 'Alpha', root_revision: 1, role: 'writer' }], files_supported: false,
      ...(flag === undefined ? {} : { tickets: flag }) };
    const f = fakeProjects((operation) => (operation === 'projects.list' ? listed : { ok: true, sessions: [] }));
    const view = await f.projects.call('projectList', { team_id: TEAM });
    const push = f.pushes.filter((one) => one.kind === 'projects').at(-1);
    for (const seen of [view, push]) {
      assert.equal(Object.hasOwn(seen, 'tickets'), flag !== undefined, String(flag));
      assert.equal(seen.tickets, flag, String(flag));
    }
    await f.projects.stopAll();
  }
  assert.ok(invalid(projectAnswer('projects.list', { ok: true, projects: [], files_supported: false, tickets: 'yes' })));
});
