'use strict';

// new-test-file: row 223 Phase 7 (C7) on the member client, a new surface. Three host operations (conversation status
// and pin, the unified search, Pin to board), refs schema 2, the status words on listed conversations and snapshots, a
// decision's `source_gone`, a channel reply's `scope_note.board` and a board proposal that comes from a channel reply.
// Payloads run through the real validator; sends go through the real projects client and board client over fake
// managers; answers run through the closed answer tables. Nothing touches a host or the network.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');

const TEAM_DESCRIPTORS = require('../services/ipc-contract/descriptors-team');
const { BOARD_OPERATIONS } = require('../services/team/board-ipc');
const { checkedMessage } = require('../services/team/chat-cache');
const { isOutboxEntry } = require('../services/team/chat-shapes');
const { PROJECT_OPERATIONS, validatePayload } = require('../services/team/ipc-methods');
const { projectAnswer } = require('../services/team/project-answers');
const { createTeamBoardClients } = require('../services/team/team-board-clients');
const { createTeamProjects } = require('../services/team/team-projects');

const TEAM = 'team_fakeTeam000000000';
const PROJECT = 'project_alpha';
const SESSION = 'sess_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const MEMBER = 'member_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const MSG = 'msg_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const DEC = 'dec_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const AT = '2026-12-08T10:00:00.000Z';
const BOARD = `board_${crypto.randomUUID()}`;
const CARD = crypto.randomUUID();
const CHANNEL = 'chan_team';

const turn = () => new Promise((resolve) => { setImmediate(resolve); });
const ok = (method, payload) => validatePayload(method, payload);
const reasonOf = (answer) => answer?.error?.reason;
const invalid = (answer) => answer.ok === false && reasonOf(answer) === 'team_answer_invalid';

// ----------------------------------------------------------------------------- fakes

// The real projects client over a manager that records every command and answers by operation.
function fakeProjects(answers = {}) {
  let handler = () => {};
  const sent = [];
  const manager = { snapshot: () => ({ state: 'online', member_state: 'active', role: 'member' }),
    onEvent: (fn) => { handler = fn; return () => {}; },
    command: async (operation, params, options) => {
      sent.push({ operation, params, options });
      const answer = answers[operation];
      return typeof answer === 'function' ? answer(params) : answer ?? { ok: true };
    } };
  const pushes = [];
  const timers = { setInterval: () => ({ unref() {} }), clearInterval() {}, setTimeout: () => ({ unref() {} }), clearTimeout() {} };
  const projects = createTeamProjects({ push: (payload) => pushes.push(payload), timers });
  projects.connectionChanged(TEAM, manager);
  return { projects, sent, pushes, fire: (event) => handler(event),
    count: (operation) => sent.filter((one) => one.operation === operation).length };
}

// The real board client over a manager that records every command.
function fakeBoards() {
  const manager = { calls: [], answers: {},
    snapshot: () => ({ state: 'online', member_state: 'active', member_id: MEMBER }),
    onEvent: () => () => {},
    async command(operation, params) { manager.calls.push({ operation, params }); return manager.answers[operation]; } };
  const boards = createTeamBoardClients({ managerOf: () => manager });
  return { manager, boards };
}

// ----------------------------------------------------------------------------- the tables

test('the three methods each have a descriptor, one host operation and a table row', () => {
  assert.equal(PROJECT_OPERATIONS.conversationStatus, 'team.project.conversation.status');
  assert.equal(PROJECT_OPERATIONS.search, 'team.search');
  assert.equal(BOARD_OPERATIONS.boardCardAdd, 'team.board.card_add');
  const channels = { conversationStatus: 'team:conversation-status', search: 'team:search', boardCardAdd: 'team:board-card-add' };
  for (const [method, channel] of Object.entries(channels)) {
    assert.deepEqual({ ...TEAM_DESCRIPTORS[`team.${method}`] }, { kind: 'invoke', channel }, method);
  }
});

// ----------------------------------------------------------------------------- payloads

test('conversationStatus: a project, a conversation and a status, a pin or both', () => {
  const base = { team_id: TEAM, project_id: PROJECT, session_id: SESSION };
  for (const extra of [{ status: 'resolved' }, { status: 'needs_review' }, { status: 'active' }, { pinned: true }, { pinned: false },
    { status: 'resolved', pinned: true }]) {
    assert.deepEqual(ok('conversationStatus', { ...base, ...extra }), { ok: true, value: { ...base, ...extra } }, JSON.stringify(extra));
  }
  for (const bad of [{}, { status: 'done' }, { status: null }, { pinned: 'yes' }, { pinned: 1 }, { status: 'resolved', extra: 1 },
    { status: 'resolved', session_id: 'nope' }, { status: 'resolved', project_id: 'nope' }, { status: 'resolved', team_id: 'x' }]) {
    assert.equal(ok('conversationStatus', { ...base, ...bad }).ok, false, JSON.stringify(bad));
  }
  const { session_id: _session, ...noSession } = { ...base, status: 'resolved' };
  assert.equal(ok('conversationStatus', noSession).ok, false);
});

test('search: a query of 1 to 200 units, a limit of 1 to 50, optional kinds, project and cursor', () => {
  const base = { team_id: TEAM, query: 'plan', limit: 20 };
  for (const extra of [{}, { limit: 1 }, { limit: 50 }, { query: 'x'.repeat(200) }, { kinds: ['messages', 'chats', 'decisions', 'files'] },
    { kinds: ['files'] }, { project_id: PROJECT }, { before: 'abc_-XYZ09' }, { before: 'a'.repeat(512) },
    { kinds: ['chats'], project_id: PROJECT, before: 'cursor1' }]) {
    assert.deepEqual(ok('search', { ...base, ...extra }), { ok: true, value: { ...base, ...extra } }, JSON.stringify(extra).slice(0, 60));
  }
  const { limit: _limit, ...noLimit } = base;
  const { query: _query, ...noQuery } = base;
  assert.equal(ok('search', noLimit).ok, false, 'limit is required');
  assert.equal(ok('search', noQuery).ok, false, 'query is required');
  for (const bad of [{ limit: 0 }, { limit: 51 }, { limit: 1.5 }, { limit: '5' }, { query: '' }, { query: 'x'.repeat(201) }, { query: 7 },
    { query: 'a\ud800' }, { kinds: [] }, { kinds: ['messages', 'messages'] }, { kinds: ['people'] }, { kinds: 'files' },
    { kinds: ['messages', 'chats', 'decisions', 'files', 'files'] }, { project_id: 'nope' }, { before: '' }, { before: 'a b' },
    { before: 'a'.repeat(513) }, { before: 7 }, { extra: 1 }, { cursor: 'x' }]) {
    assert.equal(ok('search', { ...base, ...bad }).ok, false, JSON.stringify(bad).slice(0, 60));
  }
});

test('boardCardAdd: a board and a source, a channel message or a conversation message, nothing more', () => {
  const base = { team_id: TEAM, project_id: PROJECT, board_id: BOARD };
  const message = { kind: 'message', channel_id: 'chan_project_alpha', message_id: MSG };
  const conversation = { kind: 'conversation', session_id: SESSION, message_id: 'msg_1700000000000-abc' };
  for (const source of [message, conversation]) assert.deepEqual(ok('boardCardAdd', { ...base, source }), { ok: true, value: { ...base, source } });
  for (const source of [{ ...message, extra: 1 }, { ...conversation, extra: 1 }, { kind: 'file', path: 'a' }, { kind: 'message', channel_id: 'nope', message_id: MSG },
    { kind: 'message', channel_id: CHANNEL, message_id: 'bad id' }, { kind: 'message', channel_id: CHANNEL, session_id: SESSION },
    { kind: 'conversation', session_id: 'nope', message_id: 'm1' }, { kind: 'conversation', session_id: SESSION }, { kind: 'conversation', session_id: SESSION, message_id: 'a b' },
    { kind: 'conversation', session_id: SESSION, message_id: '' }, 'text', null, [], {}]) {
    assert.equal(ok('boardCardAdd', { ...base, source }).ok, false, JSON.stringify(source));
  }
  assert.equal(ok('boardCardAdd', base).ok, false, 'a source is required');
  for (const bad of [{ board_id: 'board_x' }, { project_id: 'project_general' }, { extra: 1 }]) {
    assert.equal(ok('boardCardAdd', { ...base, source: message, ...bad }).ok, false, JSON.stringify(bad));
  }
});

// ----------------------------------------------------------------------------- conversationStatus on the wire

test('conversationStatus sends team.project.conversation.status with the conversation on the envelope and answers closed', async () => {
  const answer = { ok: true, session_id: SESSION, team_status: 'resolved', team_pinned: true, revision: 'boot:7' };
  const f = fakeProjects({ 'team.project.conversation.status': { ...answer, leak: 1 } });
  const params = { project_id: PROJECT, session_id: SESSION, status: 'resolved', pinned: true };
  assert.deepEqual(await f.projects.call('conversationStatus', { team_id: TEAM, ...params }), answer);
  const sent = f.sent.filter((one) => one.operation === 'team.project.conversation.status');
  assert.deepEqual(sent.map((one) => [one.params, one.options]), [[params, { envelope: { session_id: SESSION } }]]);
  // An answer that names another conversation is not trusted.
  const other = fakeProjects({ 'team.project.conversation.status': { ...answer, session_id: 'sess_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' } });
  assert.ok(invalid(await other.projects.call('conversationStatus', { team_id: TEAM, ...params })));
  await other.projects.stopAll();
  await f.projects.stopAll();
});

test('a conversation status answer with a wrong type, a missing key or an unknown word is refused; a refusal keeps its reason', () => {
  const good = { ok: true, session_id: SESSION, team_status: 'needs_review', team_pinned: false, revision: 'boot:7' };
  const ask = (answer) => projectAnswer('team.project.conversation.status', answer, { project_id: PROJECT });
  assert.deepEqual(ask(good), good);
  for (const status of ['active', 'resolved']) assert.equal(ask({ ...good, team_status: status }).ok, true, status);
  const { revision: _revision, ...noRevision } = good;
  for (const bad of [{ ...good, team_status: 'done' }, { ...good, team_status: null }, { ...good, team_pinned: 'no' }, { ...good, session_id: 'nope' },
    { ...good, revision: 7 }, noRevision, { ok: true }]) assert.ok(invalid(ask(bad)), JSON.stringify(bad));
  for (const reason of ['role_forbidden', 'team_project_read_only', 'team_audit_unavailable', 'unsupported_operation']) {
    assert.equal(reasonOf(ask({ ok: false, error: { code: 'CMP-HOST-0003', reason, secret: 'x' } })), reason);
  }
});

// ----------------------------------------------------------------------------- the search

const MESSAGE_HIT = (extra = {}) => ({ kind: 'message', at: AT, channel_id: CHANNEL, message_id: MSG, seq: 3, root_id: null,
  author: { kind: 'member', member_id: MEMBER }, excerpt: 'we agreed on the plan', ...extra });
const CHAT_HIT = (extra = {}) => ({ kind: 'chat', at: AT, project_id: PROJECT, session_id: SESSION, message_id: 'msg_1700000000000-abc',
  author: { kind: 'jenny' }, title: 'Fix the build', excerpt: 'the plan is', ...extra });
const DECISION_HIT = (extra = {}) => ({ kind: 'decision', at: AT, project_id: PROJECT, decision_id: DEC, author_member_id: MEMBER,
  title: 'Use the plan', excerpt: 'because of the plan', ...extra });
const BRIEF_HIT = (extra = {}) => ({ kind: 'brief', at: AT, project_id: PROJECT, excerpt: 'the plan, in short', ...extra });
const FILE_HIT = (extra = {}) => ({ kind: 'file', project_id: PROJECT, path: 'docs/plan.md', ...extra });
const PAGE = (results, extra = {}) => ({ ok: true, results, more: false, partial: false, next_before: null, ...extra });
const found = (answer) => projectAnswer('team.search', answer, { query: 'plan', limit: 20 });

test('search sends team.search with the validated params and no conversation on the envelope', async () => {
  const hits = [MESSAGE_HIT(), FILE_HIT()];
  const f = fakeProjects({ 'team.search': PAGE(hits) });
  const params = { query: 'plan', limit: 20, kinds: ['messages', 'files'], project_id: PROJECT, before: 'abc_-9' };
  assert.deepEqual(await f.projects.call('search', { team_id: TEAM, ...params }), PAGE(hits));
  const sent = f.sent.filter((one) => one.operation === 'team.search');
  assert.deepEqual(sent.map((one) => [one.params, one.options]), [[params, undefined]]);
  await f.projects.stopAll();
});

test('each of the five result kinds round-trips, with next_before null and with a cursor', () => {
  const all = [MESSAGE_HIT({ root_id: MSG }), CHAT_HIT({ author: { kind: 'member', member_id: MEMBER } }), CHAT_HIT({ author: { kind: 'member', member_id: null } }),
    DECISION_HIT({ author_member_id: null }), BRIEF_HIT(), FILE_HIT(), MESSAGE_HIT(), CHAT_HIT(), DECISION_HIT()];
  for (const hit of all) assert.deepEqual(found(PAGE([hit])), PAGE([hit]), hit.kind);
  assert.deepEqual(found(PAGE(all, { more: true, partial: true, next_before: 'abc_-9' })), PAGE(all, { more: true, partial: true, next_before: 'abc_-9' }));
  assert.deepEqual(found(PAGE([])), PAGE([]));
});

test('a search answer is rebuilt: unknown top-level keys dropped, every unknown row key or kind refuses the whole answer', () => {
  assert.deepEqual(found({ ...PAGE([FILE_HIT()]), leak: 1 }), PAGE([FILE_HIT()]));
  const refused = [
    PAGE([MESSAGE_HIT({ extra: 1 })]), PAGE([{ ...FILE_HIT(), excerpt: 'x' }]), PAGE([{ kind: 'person', name: 'x' }]), PAGE([{ ...BRIEF_HIT(), kind: 'note' }]),
    PAGE([{ at: AT, excerpt: 'x' }]), PAGE(['text']), PAGE([null]), PAGE({ 0: FILE_HIT() }),
    PAGE([MESSAGE_HIT({ at: 'yesterday' })]), PAGE([MESSAGE_HIT({ channel_id: 'nope' })]), PAGE([MESSAGE_HIT({ message_id: 'm' })]),
    PAGE([MESSAGE_HIT({ seq: 0 })]), PAGE([MESSAGE_HIT({ root_id: 'x' })]), PAGE([MESSAGE_HIT({ author: { kind: 'robot', member_id: MEMBER } })]),
    PAGE([MESSAGE_HIT({ author: { kind: 'member' } })]), PAGE([MESSAGE_HIT({ author: { kind: 'member', member_id: MEMBER, extra: 1 } })]),
    PAGE([CHAT_HIT({ author: { kind: 'jenny', member_id: MEMBER } })]), PAGE([CHAT_HIT({ author: { kind: 'member', member_id: 'someone' } })]),
    PAGE([CHAT_HIT({ session_id: 'nope' })]), PAGE([CHAT_HIT({ project_id: 'nope' })]), PAGE([CHAT_HIT({ title: 'a\nb' })]),
    PAGE([DECISION_HIT({ decision_id: 'dec_x' })]), PAGE([DECISION_HIT({ author_member_id: 'someone' })]), PAGE([DECISION_HIT({ title: 'a b' })]),
    PAGE([BRIEF_HIT({ excerpt: '' })]), PAGE([FILE_HIT({ path: '' })]), PAGE([FILE_HIT({ path: 'a\u0007b' })]),
    PAGE([MESSAGE_HIT({ excerpt: 'a'.repeat(201) })]), PAGE([CHAT_HIT({ excerpt: 'a'.repeat(201) })]), PAGE([DECISION_HIT({ excerpt: 'a'.repeat(201) })]),
    PAGE([BRIEF_HIT({ excerpt: 'a'.repeat(201) })]), PAGE([CHAT_HIT({ title: 'a'.repeat(241) })]), PAGE([DECISION_HIT({ title: 'a'.repeat(241) })]),
    PAGE([FILE_HIT({ path: 'a'.repeat(1025) })]), PAGE([MESSAGE_HIT({ excerpt: 'bad\u0007' })]), PAGE([MESSAGE_HIT({ excerpt: 'a\ud800' })]),
    PAGE(Array.from({ length: 51 }, () => MESSAGE_HIT())), PAGE(Array.from({ length: 51 }, () => FILE_HIT())),
    PAGE([...Array.from({ length: 50 }, () => FILE_HIT()), ...Array.from({ length: 51 }, () => BRIEF_HIT())]),
    PAGE([FILE_HIT()], { more: 'yes' }), PAGE([FILE_HIT()], { partial: 1 }), PAGE([FILE_HIT()], { next_before: 'a b' }),
    PAGE([FILE_HIT()], { next_before: '' }), PAGE([FILE_HIT()], { next_before: 'a'.repeat(513) }), PAGE([FILE_HIT()], { next_before: undefined }),
    { ok: true, results: [], more: false, partial: false }, { ok: true, more: false, partial: false, next_before: null }, { ok: true },
  ];
  refused.forEach((answer, index) => assert.ok(invalid(found(answer)), `refused #${index} ${JSON.stringify(answer).slice(0, 80)}`));
});

test('a search answer at every bound is kept: 50 dated rows and 50 file rows, 200-unit excerpts, 240-unit titles, 1,024-unit paths', () => {
  const dated = Array.from({ length: 50 }, (_, index) => [MESSAGE_HIT, CHAT_HIT, DECISION_HIT, BRIEF_HIT][index % 4]({ excerpt: 'a'.repeat(200) }));
  const files = Array.from({ length: 50 }, () => FILE_HIT({ path: 'a'.repeat(1024) }));
  assert.equal(found(PAGE([...dated, ...files])).ok, true);
  assert.equal(found(PAGE([CHAT_HIT({ title: 'a'.repeat(240) }), DECISION_HIT({ title: 'a'.repeat(240) })])).ok, true);
  assert.equal(found(PAGE([MESSAGE_HIT({ excerpt: 'line one\n\tline two' })])).ok, true, 'a message may span lines');
});

// ----------------------------------------------------------------------------- Pin to board

test('boardCardAdd sends team.board.card_add with the source and no envelope and answers { rev, card_id }', async () => {
  const f = fakeBoards();
  const source = { kind: 'conversation', session_id: SESSION, message_id: 'msg_1700000000000-abc' };
  f.manager.answers['team.board.card_add'] = { ok: true, rev: 5, card_id: CARD, secret: 'x' };
  assert.deepEqual(await f.boards.call('boardCardAdd', { team_id: TEAM, project_id: PROJECT, board_id: BOARD, source }), { ok: true, rev: 5, card_id: CARD });
  assert.deepEqual(f.manager.calls, [{ operation: 'team.board.card_add', params: { project_id: PROJECT, board_id: BOARD, source } }]);
  for (const broken of [{ ok: true, rev: 5 }, { ok: true, card_id: CARD }, { ok: true, rev: 0, card_id: CARD }, { ok: true, rev: '5', card_id: CARD },
    { ok: true, rev: 5, card_id: 'card' }, { ok: true, rev: 5, card_id: CARD.toUpperCase() }]) {
    f.manager.answers['team.board.card_add'] = broken;
    assert.equal(reasonOf(await f.boards.call('boardCardAdd', { team_id: TEAM, project_id: PROJECT, board_id: BOARD, source })), 'team_response_invalid', JSON.stringify(broken));
  }
  f.manager.answers['team.board.card_add'] = { ok: false, error: { code: 'CMP-HOST-0003', reason: 'team_message_not_found' } };
  assert.equal(reasonOf(await f.boards.call('boardCardAdd', { team_id: TEAM, project_id: PROJECT, board_id: BOARD, source })), 'team_message_not_found');
});

// ----------------------------------------------------------------------------- refs schema 2

const REFS = [{ kind: 'conversation', session_id: SESSION }, { kind: 'conversation', session_id: SESSION, message_id: 'msg_1700000000000-abc' },
  { kind: 'board', project_id: PROJECT, board_id: BOARD }, { kind: 'board', project_id: PROJECT, board_id: BOARD, card_id: CARD },
  { kind: 'decision', project_id: PROJECT, decision_id: DEC }, { kind: 'file', project_id: PROJECT, path: 'docs/a.md', line: null },
  { kind: 'message', channel_id: CHANNEL, message_id: MSG }];
const BAD_REFS = [{ kind: 'board', project_id: PROJECT, board_id: 'board_x' }, { kind: 'board', project_id: PROJECT, board_id: BOARD, card_id: 'card' },
  { kind: 'board', project_id: PROJECT, board_id: BOARD, extra: 1 }, { kind: 'board', board_id: BOARD }, { kind: 'board', project_id: 'nope', board_id: BOARD },
  { kind: 'decision', project_id: PROJECT, decision_id: 'dec_x' }, { kind: 'decision', project_id: PROJECT, decision_id: DEC, extra: 1 },
  { kind: 'decision', decision_id: DEC }, { kind: 'conversation', session_id: SESSION, message_id: 'a b' }, { kind: 'conversation', session_id: SESSION, extra: 1 },
  { kind: 'conversation', message_id: 'm1' }, { kind: 'thing' }, 'board', null];

test('refs on a channel post and on a Project Chat teammate message: the seven shapes pass, a bad one or a ninth is refused before anything is sent', () => {
  const channel = { team_id: TEAM, channel_id: CHANNEL, text: 'look' };
  const room = { team_id: TEAM, project_id: PROJECT, session_id: SESSION, text: 'look' };
  for (const [method, base] of [['chatPost', channel], ['conversationMessagePost', room]]) {
    for (const ref of REFS) assert.deepEqual(ok(method, { ...base, refs: [ref] }), { ok: true, value: { ...base, refs: [ref] } }, `${method} ${ref.kind}`);
    assert.equal(ok(method, { ...base, refs: REFS.slice(0, 7) }).ok, true);
    assert.equal(ok(method, { ...base, refs: [] }).ok, true);
    assert.equal(ok(method, { ...base, refs: Array.from({ length: 8 }, () => REFS[2]) }).ok, true, 'eight');
    assert.equal(ok(method, { ...base, refs: Array.from({ length: 9 }, () => REFS[2]) }).ok, false, 'a ninth');
    assert.equal(ok(method, base).ok, true, 'refs stay optional');
    for (const bad of BAD_REFS) assert.equal(ok(method, { ...base, refs: [bad] }).ok, false, `${method} ${JSON.stringify(bad)}`);
    assert.equal(ok(method, { ...base, refs: REFS[2] }).ok, false, 'a list, not one ref');
  }
});

test('a teammate message post carries its refs to the host as they are, on the conversation envelope', async () => {
  const f = fakeProjects({ 'team.project.message.post': { ok: true, message_id: 'msg_1', revision: 'boot:2' } });
  const params = { project_id: PROJECT, session_id: SESSION, text: 'see the card', refs: [REFS[3], REFS[4], REFS[1]] };
  assert.equal((await f.projects.call('conversationMessagePost', { team_id: TEAM, ...params })).ok, true);
  const sent = f.sent.filter((one) => one.operation === 'team.project.message.post');
  assert.deepEqual(sent.map((one) => [one.params, one.options]), [[params, { envelope: { session_id: SESSION } }]]);
  await f.projects.stopAll();
});

test('an unsent chat post may hold the new refs in the outbox; a received channel message keeps them, a bad one or a ninth refuses it', () => {
  const entry = (refs) => ({ entry_id: 'out_aaaaaaaaaaaaaaaaaaaa', request_id: 'req_aaaaaaaaaaaaaaaa', operation: 'team.chat.post',
    params: { channel_id: CHANNEL, text: 'look', refs }, created_at: AT, attempted: false, failed: null });
  assert.equal(isOutboxEntry(entry(REFS.slice(0, 7))), true);
  assert.equal(isOutboxEntry(entry([BAD_REFS[0]])), false);
  const message = (extra = {}) => ({ id: MSG, channel_id: CHANNEL, seq: 4, rev: 1, author: { kind: 'member', member_id: MEMBER }, created_at: AT,
    edited_at: null, text: 'look', thread_root_id: null, reply_count: 0, last_reply_at: null, mentions: [], refs: [], attachments: [], edits: [],
    reactions: {}, pinned: null, deleted: null, served_by: null, ...extra });
  const kept = checkedMessage(message({ refs: REFS.slice(0, 7) }), CHANNEL);
  assert.deepEqual(kept.refs, REFS.slice(0, 7));
  for (const bad of BAD_REFS) assert.equal(checkedMessage(message({ refs: [bad] }), CHANNEL), null, JSON.stringify(bad));
  assert.equal(checkedMessage(message({ refs: Array.from({ length: 9 }, () => REFS[2]) }), CHANNEL), null);
});

test('a Project Chat teammate message row in a snapshot keeps its refs', () => {
  const snapshot = { ok: true, snapshot: { cursor: 1, session: { session_id: SESSION, title: 'T', revision: 'boot:1', plan_mode: false },
    messages: [{ id: 'msg_1', kind: 'team_message', role: 'user', content: 'see these', refs: REFS.slice(0, 5) }], message_count: 1, has_more: false,
    active_turn: null, pending_approvals: [], pending_questions: [] } };
  const answer = projectAnswer('sessions.snapshot', snapshot);
  assert.equal(answer.ok, true);
  assert.deepEqual(answer.snapshot.messages[0].refs, REFS.slice(0, 5));
});

// ----------------------------------------------------------------------------- status words on rows and the snapshot

test('a listed conversation keeps team_status (needs_review or resolved) and team_pinned (true); anything else is dropped, the row stays', () => {
  const row = (extra) => ({ session_id: SESSION, title: 'T', project_id: PROJECT, ...extra });
  const rows = [row({ team_status: 'needs_review', team_pinned: true }), row({ team_status: 'resolved' }), row({ team_pinned: true }),
    row({ team_status: 'active', team_pinned: false }), row({ team_status: 7, team_pinned: 'yes' }), row({ team_status: null, team_pinned: null }),
    row({ team_status: 'done' }), row()];
  const answer = projectAnswer('sessions.list', { ok: true, sessions: rows });
  assert.equal(answer.truncated, false);
  assert.deepEqual(answer.sessions, [row({ team_status: 'needs_review', team_pinned: true }), row({ team_status: 'resolved' }), row({ team_pinned: true }),
    row(), row(), row(), row(), row()]);
});

test('the snapshot session keeps team_status and team_pinned the same way', () => {
  const snapshot = (extra) => ({ ok: true, snapshot: { cursor: 1, session: { session_id: SESSION, title: 'T', revision: 'boot:1', plan_mode: false, ...extra },
    messages: [], message_count: 0, has_more: false, active_turn: null, pending_approvals: [], pending_questions: [] } });
  const sessionOf = (extra) => projectAnswer('sessions.snapshot', snapshot(extra)).snapshot.session;
  const plain = { session_id: SESSION, title: 'T', revision: 'boot:1', plan_mode: false };
  assert.deepEqual(sessionOf({ team_status: 'resolved', team_pinned: true }), { ...plain, team_status: 'resolved', team_pinned: true });
  assert.deepEqual(sessionOf({ team_status: 'needs_review' }), { ...plain, team_status: 'needs_review' });
  for (const extra of [{ team_status: 'active', team_pinned: false }, { team_status: 'done', team_pinned: 'x' }, { team_status: null }, { team_pinned: 1 }]) {
    assert.deepEqual(sessionOf(extra), plain, JSON.stringify(extra));
  }
});

// ----------------------------------------------------------------------------- the list follows a status change

test('a session_changed with reason status reads the conversation list again, as renamed does; chat_saved does not', async () => {
  const sessions = { ok: true, sessions: [{ session_id: SESSION, title: 'T', project_id: PROJECT }] };
  const projects = { ok: true, projects: [{ id: PROJECT, name: 'Alpha', root_revision: 1, role: 'admin' }], files_supported: false };
  const f = fakeProjects({ 'projects.list': projects, 'sessions.list': sessions });
  await turn();
  await turn();
  const reads = () => f.count('sessions.list');
  const start = reads();
  assert.ok(start >= 1);
  for (const reason of ['status', 'renamed']) {
    const before = reads();
    f.fire({ event_type: 'session_changed', session_id: SESSION, revision: 'boot:9', reason });
    await turn();
    await turn();
    assert.equal(reads(), before + 1, reason);
  }
  const before = reads();
  f.fire({ event_type: 'session_changed', session_id: SESSION, revision: 'boot:10', reason: 'message' });
  await turn();
  await turn();
  assert.equal(reads(), before, 'an unrelated reason reads nothing');
  await f.projects.stopAll();
});

// ----------------------------------------------------------------------------- decisions, channel replies, the audit

test('a decision row keeps source_gone when true; false or any other value refuses the answer', () => {
  const decision = (extra = {}) => ({ id: DEC, title: 'Use the plan', body: 'because', created_by: MEMBER, created_at: AT, updated_at: AT,
    source_ref: { kind: 'message', channel_id: CHANNEL, message_id: MSG }, archived: false, ...extra });
  const list = (decisions) => projectAnswer('team.project.decisions.list', { ok: true, rev: 3, decisions }, { project_id: PROJECT });
  assert.deepEqual(list([decision({ source_gone: true })]).decisions, [decision({ source_gone: true })]);
  assert.deepEqual(list([decision()]).decisions, [decision()]);
  for (const bad of [false, 'true', 1, null]) assert.ok(invalid(list([decision({ source_gone: bad })])), String(bad));
});

test('a channel reply keeps scope_note.board when true; a false board or another key refuses the message', () => {
  const note = (extra = {}) => ({ source: 'thread', messages: 4, project_files: true, ...extra });
  const reply = (scope) => ({ id: MSG, channel_id: 'chan_project_alpha', seq: 4, rev: 1, author: { kind: 'jenny', member_id: MEMBER }, created_at: AT,
    edited_at: null, text: 'done', thread_root_id: null, reply_count: 0, last_reply_at: null, mentions: [], refs: [], attachments: [], edits: [],
    reactions: {}, pinned: null, deleted: null, served_by: MEMBER, scope_note: scope });
  assert.deepEqual(checkedMessage(reply(note({ board: true })), 'chan_project_alpha').scope_note, note({ board: true }));
  assert.deepEqual(checkedMessage(reply(note()), 'chan_project_alpha').scope_note, note());
  for (const bad of [{ board: false }, { board: 'yes' }, { boards: true }]) assert.equal(checkedMessage(reply(note(bad)), 'chan_project_alpha'), null, JSON.stringify(bad));
});

test('the project audit passes conversation_resolved and conversation_reopened with the conversation and the actor', () => {
  const entry = (kind, seq) => ({ seq, at: 1_765_000_000_000 + seq, kind, project_id: PROJECT, session_id: SESSION, actor_member_id: MEMBER,
    prompter_member_id: null, tool_name: null, decision: null, detail: null });
  const answer = projectAnswer('team.project.audit.read', { ok: true, entries: [entry('conversation_resolved', 1), entry('conversation_reopened', 2)],
    floor_seq: null, next_cursor: null });
  assert.equal(answer.ok, true);
  assert.deepEqual(answer.entries.map((one) => [one.kind, one.session_id, one.actor_member_id, one.detail]),
    [['conversation_resolved', SESSION, MEMBER, null], ['conversation_reopened', SESSION, MEMBER, null]]);
});

// ----------------------------------------------------------------------------- a proposal from a channel reply

test('a board proposal from a channel reply has no conversation: sessionId may be null, every other check stays', async () => {
  const f = fakeBoards();
  const change = { n: 1, line: 'note "Ship it"', type: 'note', class: 'addition', state: 'pending', reason: '', summary: { text: 'Ship it', group: '' } };
  const proposal = (extra = {}) => ({ id: `chan_project_alpha:${MSG}:1`, sessionId: null, messageId: MSG, state: 'pending', open: true, createdAt: AT,
    madeAgainstRev: 4, overflow: 0, counts: { pending: 1, applied: 0 }, auto: null, changes: [change], preview: null, prompterMemberId: MEMBER, ...extra });
  const ask = async (proposals) => {
    f.manager.answers['team.board.proposal.list'] = { ok: true, proposals };
    return f.boards.call('boardProposals', { team_id: TEAM, project_id: PROJECT, board_id: BOARD });
  };
  assert.deepEqual(await ask([{ ...proposal(), channel_id: 'chan_project_alpha' }]), { ok: true, proposals: [proposal()] });
  assert.deepEqual(await ask([proposal({ sessionId: SESSION, id: 'p-1' })]), { ok: true, proposals: [proposal({ sessionId: SESSION, id: 'p-1' })] });
  for (const bad of [{ sessionId: '../x' }, { sessionId: 7 }, { sessionId: '' }, { sessionId: undefined }, { prompterMemberId: 'someone' }, { open: 'yes' }, { messageId: 7 }]) {
    assert.equal(reasonOf(await ask([proposal(bad)])), 'team_response_invalid', JSON.stringify(bad));
  }
});
