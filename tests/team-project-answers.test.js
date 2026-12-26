'use strict';

// new-test-file: services/team/project-answers.js on its own (row 123 slice 3-9 fix 22), no host: for each project
// operation and each conversation event kind, a host answer with an extra field (dropped), a wrong type, a missing
// key and an oversized list (`team_answer_invalid` / null), through `projectAnswer` and `checkedEvent`; and the
// shared rule module admin-answers.js now uses.

const assert = require('node:assert/strict');
const test = require('node:test');

const { checkedEvent, checkedProjectChange, countedEvent, projectAnswer } = require('../services/team/project-answers');
const rules = require('../services/team/answer-rules');

const P = 'project_aaaaaaaaaaaa';
const S = 'sess_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const M = 'member_aaaaaaaaaaaaaaaaaaaaaa';
const SNAPSHOT = { cursor: 1, session: { session_id: S, title: 'T', revision: 'boot:1', plan_mode: false }, messages: [],
  message_count: 0, has_more: false, active_turn: null, pending_approvals: [], pending_questions: [] };
const Q = 'q_0123456789ABCDEFGHJKMNPQRS';
const R = 'thr_0123456789ABCDEFGHJKMNPQRS';
const AT = '2026-12-07T10:00:00.000Z';
const SUMMARY = { root_id: 'msg_1', root_kind: 'message', reply_count: 2, last_reply_at: AT };
const REPLY = { id: R, author: { kind: 'member', member_id: M }, text: 'on this', created_at: AT, edited_at: null, edits: [], reactions: {}, deleted: null };
const DELETED = { ...REPLY, id: 'thr_0123456789ABCDEFGHJKMNPQRT', text: '', deleted: { by: M, at: AT } };
const THREAD = { root_id: 'msg_1', root_kind: 'message', created_at: AT, reply_count: 1, last_reply_at: AT, replies: [REPLY, DELETED] };

// operation -> [a valid answer body, a key to remove, a wrong-typed value for it, a list key and its row, its cap].
// The shown lists (projects, unjoined, conversations) are tested apart: they drop a bad row instead (gate fault F1).
const CASES = {
  'projects.list': [{ projects: [{ id: P, name: 'A', root_revision: 1, role: 'writer' }], files_supported: true },
    'files_supported', 'yes'],
  'team.project.create': [{ project_id: P, name: 'A', channel: true }, 'project_id', 42],
  'team.project.rename': [{ project_id: P, name: 'A' }, 'name', ''],
  'team.project.members.list': [{ members: [{ member_id: M, role: 'writer' }] }, 'members', {},
    ['members', { member_id: M, role: 'reader' }, 64]],
  'team.project.unjoined': [{ projects: [{ project_id: P, name: null }] }, 'projects', 'x'],
  'team.project.audit.read': [{ entries: [], floor_seq: null, next_cursor: null }, 'next_cursor', 'x',
    ['entries', { seq: 1, at: 1, kind: 'project_created', project_id: P, session_id: null, actor_member_id: null,
      prompter_member_id: null, tool_name: null, decision: null, detail: null }, 100]],
  'sessions.create': [{ session: { session_id: S, title: 'T', project_id: P }, revision: 'boot:1' }, 'revision', 3],
  'sessions.snapshot': [{ snapshot: SNAPSHOT }, 'snapshot', [], null],
  'session.view': [{ viewing: true, viewers: [M] }, 'viewing', 'yes', ['viewers', M, 32]],
  'sessions.rename': [{ revision: 'boot:2' }, 'revision', null],
  'sessions.preferences': [{ revision: 'boot:2', session: { session_id: S, title: 'T' } }, 'revision', 7],
  'chat.send': [{ revision: 'boot:2', turn_id: 'turn_1' }, 'revision', 1],
  'approval.resolve': [{ revision: 'boot:2' }, 'revision', {}],
  'questions.answer': [{ revision: 'boot:2' }, 'revision', []],
  'questions.decline': [{ revision: 'boot:2' }, 'revision', false],
  // Row 175 item 6, F18: the redo, branch and hand answers (ids only).
  'team.project.regenerate': [{ session_id: S, stream_id: 'stream_1', revision: 'boot:2' }, 'session_id', 'sess bad'],
  'team.project.edit_resend': [{ session_id: S, revision: 'boot:2' }, 'revision', 2],
  'team.project.branch': [{ session_id: S, revision: 'boot:1' }, 'session_id', null],
  // Row 223 Phase 1: a teammate's message and the shared Next up queue (ids and counts only).
  'team.project.message.post': [{ message_id: 'msg_1', revision: 'boot:2' }, 'message_id', 5],
  'team.project.message.edit': [{ message_id: 'msg_1', revision: 'boot:2' }, 'revision', 7],
  'team.project.message.delete': [{ message_id: 'msg_1', revision: 'boot:2' }, 'message_id', null],
  'team.project.message.react': [{ message_id: 'msg_1', revision: 'boot:2' }, 'revision', {}],
  'team.project.queue.edit': [{ queue_id: Q, size: 2, revision: 'boot:2' }, 'queue_id', 'q_bad'],
  'team.project.queue.remove': [{ queue_id: Q, size: 1, revision: 'boot:2' }, 'size', -1],
  'team.project.queue.reorder': [{ queue_id: Q, size: 2, revision: 'boot:2' }, 'revision', 7],
  // Row 223 Phase 2: side-threads (ids and counts; a read carries the thread).
  'team.project.thread.read': [{ rev: 3, threads: [SUMMARY] }, 'rev', 'x', ['threads', SUMMARY, 500]],
  'team.project.thread.post': [{ root_id: 'msg_1', reply_id: R, reply_count: 1, rev: 4 }, 'reply_count', -1],
  'team.project.thread.edit': [{ root_id: 'msg_1', reply_id: R, reply_count: 1, rev: 5 }, 'reply_id', 'thr_bad'],
  'team.project.thread.delete': [{ root_id: 'msg_1', reply_id: R, reply_count: 0, rev: 6 }, 'root_id', 'has space'],
  'team.project.thread.react': [{ root_id: 'msg_1', reply_id: R, reply_count: 1, rev: 7 }, 'rev', 1.5],
};
const invalid = (answer) => answer.ok === false && answer.error.reason === 'team_answer_invalid';

test('every project answer: an extra field is dropped; a wrong type, a missing key, an oversized list refuse it', () => {
  for (const [operation, [body, key, wrong, listed]] of Object.entries(CASES)) {
    const kept = projectAnswer(operation, { ok: true, ...body, extra_secret: 'root_path', device_id: 'device_x' });
    assert.equal(kept.ok, true, operation);
    assert.equal(JSON.stringify(kept).includes('extra_secret'), false, `${operation} drops the extra field`);
    assert.equal(JSON.stringify(kept).includes('device_x'), false, operation);
    const missing = { ok: true, ...body };
    delete missing[key];
    assert.ok(invalid(projectAnswer(operation, missing)), `${operation} without ${key}`);
    assert.ok(invalid(projectAnswer(operation, { ok: true, ...body, [key]: wrong })), `${operation} ${key} wrong type`);
    if (listed) {
      const [listKey, item, cap] = listed;
      assert.ok(invalid(projectAnswer(operation, { ok: true, ...body, [listKey]: Array(cap + 1).fill(item) })),
        `${operation} ${listKey} over ${cap}`);
    }
  }
});

// The host's own row shapes: `projects.list` on a team host (services/host/project-commands.js with the team extras:
// exactly id, name, root_revision, role; the owner's General row reads `owner`) and `sessions.list`
// (server/command-router.js safeSession, where a General conversation may carry `project_id: 'project_general'`).
const GENERAL = { id: 'project_general', name: 'General', root_revision: 0, role: 'owner' };
const projectRow = (id, role = 'admin') => ({ id, name: `Name ${id.slice(-4)}`, root_revision: 2, role });
const P2 = 'project_bbbbbbbbbbbb';

test('F1: General is dropped silently from the projects list; a bad row is dropped and marks it truncated', () => {
  const owner = projectAnswer('projects.list', { ok: true, projects: [GENERAL, projectRow(P), projectRow(P2, 'owner')],
    files_supported: true });
  assert.deepEqual(owner, { ok: true, projects: [projectRow(P), projectRow(P2, 'owner')], truncated: false,
    files_supported: true }, 'the owner\'s real shape: two rows, not truncated');
  assert.deepEqual(projectAnswer('projects.list', { ok: true, projects: [GENERAL], files_supported: false }),
    { ok: true, projects: [], truncated: false, files_supported: false }, 'General only');
  const mixed = projectAnswer('projects.list', { ok: true, projects: [projectRow(P), { id: 'project_bad id', name: 'X',
    root_revision: 1, role: 'admin' }, projectRow(P2)], files_supported: true });
  assert.deepEqual([mixed.projects.map((r) => r.id), mixed.truncated], [[P, P2], true], 'one malformed row among three');
  const bad = projectAnswer('projects.list', { ok: true, projects: [{ id: 5 }, null, 'x'], files_supported: true });
  assert.deepEqual([bad.ok, bad.projects, bad.truncated], [true, [], true], 'only malformed rows');
  const many = projectAnswer('projects.list', { ok: true, projects: Array(129).fill(projectRow(P)), files_supported: true });
  assert.deepEqual([many.projects.length, many.truncated], [128, true], 'past the cap');
  assert.ok(invalid(projectAnswer('projects.list', { ok: true, projects: 'x', files_supported: true })), 'not a list');
  const unjoined = projectAnswer('team.project.unjoined', { ok: true, projects: [{ project_id: 'project_general', name: 'General' },
    { project_id: P, name: null }, { project_id: 'bad', name: 'x' }] });
  assert.deepEqual(unjoined, { ok: true, projects: [{ project_id: P, name: null }], truncated: true });
  // A General conversation is not a bad row: dropped without marking the list truncated.
  const sessions = projectAnswer('sessions.list', { ok: true, sessions: [{ session_id: S, title: 'G', project_id: 'project_general' },
    { session_id: S, title: 'A', project_id: P }], total: 2 });
  assert.deepEqual(sessions, { ok: true, sessions: [{ session_id: S, title: 'A', project_id: P }], truncated: false });
});

test('the empty answers and a refusal: closed, rebuilt, the reason checked', () => {
  for (const operation of ['team.project.delete', 'team.project.members.add', 'team.project.leave', 'sessions.delete',
    'chat.cancel', 'team.project.ask', 'team.project.typing']) {
    assert.deepEqual(projectAnswer(operation, { ok: true, anything: 1 }), { ok: true }, operation);
  }
  assert.ok(invalid(projectAnswer('team.nothing', { ok: true })), 'an operation with no row');
  for (const gone of ['team.project.hand_driver', 'control.acquire', 'control.heartbeat', 'control.release']) {
    assert.ok(invalid(projectAnswer(gone, { ok: true, member_id: M })), `the driver seat is gone: no ${gone} row`);
  }
  const refused = projectAnswer('chat.send', { ok: false, error: { code: 'CMP-HOST-0003', reason: 'bad reason <marker> x', extra: 1 } });
  assert.deepEqual(refused, { ok: false, error: { code: 'CMP-HOST-0003', reason: 'team_unavailable' } });
});

test('a snapshot rebuilds its parts: an unknown author is dropped, the lease loses its client', () => {
  const answer = projectAnswer('sessions.snapshot', { ok: true, snapshot: { ...SNAPSHOT,
    messages: [{ id: 'm1', role: 'user', content: 'x', author: { kind: 'device', device_id: 'device_x' } }],
    control: { member_id: M, expires_at: 9, client_id: 'client_x' } } });
  assert.equal(answer.ok, true);
  assert.equal(Object.hasOwn(answer.snapshot.messages[0], 'author'), false);
  assert.deepEqual(answer.snapshot.control, { member_id: M, expires_at: 9 });
  assert.ok(invalid(projectAnswer('sessions.snapshot', { ok: true, snapshot: { ...SNAPSHOT, messages: Array(101).fill({ id: 'm' }) } })));
});

const EVENTS = {
  chat_stream: [{ session_id: S, stream_id: 'stream_1', event: { type: 'started' } }, 'stream_id', 5],
  session_changed: [{ session_id: S, revision: 'boot:2', reason: 'renamed' }, 'session_id', 'sess bad'],
  decision_changed: [{ session_id: S, stream_id: 'stream_1', approval_id: 'approval_1', approved: true }, 'stream_id', {}],
  approval_unattended: [{ session_id: S, stream_id: 'stream_1', approval_id: 'approval_1', prompter_member_id: null },
    'approval_id', 7],
  // Row 175 F13 (D8).
  teammate_asked: [{ session_id: S, project_id: P, asker_member_id: M, asked_member_id: M, approval_id: 'approval_1' },
    'asker_member_id', 'Alice'],
  // Row 223 Phase 1: who is typing, the queue changed, the GPU wait moved.
  team_conv_typing: [{ session_id: S, member_id: M, at: '2026-12-07T10:00:00.000Z' }, 'member_id', 'Alice'],
  team_conv_queue_changed: [{ session_id: S, size: 1 }, 'size', -1],
  team_conv_gpu_wait: [{ session_id: S, position: 2, member_id: M }, 'position', 0],
  // Row 223 Phase 2: a side-thread changed (ids and counts).
  team_conv_thread_changed: [{ session_id: S, root_id: 'turn:t1', root_kind: 'turn', reply_count: 2, last_reply_at: AT, rev: 5 }, 'reply_count', -1],
};

test('every conversation event: an extra field is dropped; a wrong type or a missing key refuses it', () => {
  for (const [type, [body, key, wrong]] of Object.entries(EVENTS)) {
    const kept = checkedEvent(type, { ...body, client_id: 'client_x', device_id: 'device_x' });
    assert.ok(kept, type);
    assert.equal(JSON.stringify(kept).includes('client_x') || JSON.stringify(kept).includes('device_x'), false, type);
    const missing = { ...body };
    delete missing[key];
    assert.equal(checkedEvent(type, missing), null, `${type} without ${key}`);
    assert.equal(checkedEvent(type, { ...body, [key]: wrong }), null, `${type} ${key} wrong type`);
  }
  assert.equal(checkedEvent('chat_stream', { ...EVENTS.chat_stream[0], event: { type: 'started', big: 'x'.repeat(600 * 1024) } }),
    null, 'a stream event over its byte bound');
  assert.equal(checkedEvent('team_secret', { session_id: S }), null, 'a type with no row');
  assert.deepEqual(checkedProjectChange({ project_id: P, reason: 'members', extra: 1 }), { project_id: P, reason: 'members' });
  assert.equal(checkedProjectChange({ project_id: P, reason: 'stolen' }), null);
});

test('row 223 Phase 2: the thread change event is ids and counts: a null last reply passes, any text key or a bad kind refuses it', () => {
  const changed = { session_id: S, root_id: 'msg_1', root_kind: 'message', reply_count: 0, last_reply_at: null, rev: 9 };
  assert.deepEqual(checkedEvent('team_conv_thread_changed', changed), changed);
  for (const bad of [{ text: 'leak' }, { replies: [] }, { root_kind: 'row' }, { root_id: 'has space' }, { root_id: 'x'.repeat(513) }, { rev: -1 }, { last_reply_at: 5 }]) {
    assert.equal(checkedEvent('team_conv_thread_changed', { ...changed, ...bad }), null, JSON.stringify(bad));
  }
});

test('row 223 Phase 2: a thread read answers a list or one thread (a deleted reply kept as a stamp); a malformed answer is refused', () => {
  const read = (body) => projectAnswer('team.project.thread.read', { ok: true, rev: 4, ...body });
  assert.deepEqual(read({ threads: [{ ...SUMMARY, text: 'x' }] }), { ok: true, rev: 4, threads: [SUMMARY] });
  assert.deepEqual(read({ thread: THREAD }), { ok: true, rev: 4, thread: THREAD });
  assert.deepEqual(read({ thread: null }), { ok: true, rev: 4, thread: null });
  const { reply_count: _count, ...noCount } = SUMMARY;
  const reacted = { ...REPLY, reactions: { '\u{1F44D}': [M] }, edited_at: AT, edits: [{ text: 'old', edited_at: AT }] };
  assert.deepEqual(read({ thread: { ...THREAD, replies: [reacted] } }).thread.replies, [reacted]);
  const bad = [{ threads: [noCount] }, { threads: Array(501).fill(SUMMARY) }, { threads: [{ ...SUMMARY, root_kind: 'row' }] },
    { thread: { ...THREAD, replies: [{ ...REPLY, device_id: 'device_x' }] } }, { thread: { ...THREAD, replies: [{ ...REPLY, author: { kind: 'member', member_id: M, x: 1 } }] } },
    { thread: { ...THREAD, replies: Array(201).fill(REPLY) } }, { thread: { ...THREAD, replies: [{ ...REPLY, text: 'x'.repeat(32_001) }] } },
    { thread: { ...THREAD, replies: [{ ...REPLY, text: '' }] } }, { thread: { ...THREAD, replies: [{ ...DELETED, text: 'still here' }] } },
    { thread: { ...THREAD, replies: [{ ...DELETED, edits: [{ text: 'old', edited_at: AT }] }] } },
    { thread: { ...THREAD, replies: [{ ...REPLY, edits: Array(11).fill({ text: 'old', edited_at: AT }) }] } },
    { thread: { ...THREAD, replies: [{ ...REPLY, edits: [{ text: 'old', edited_at: AT, x: 1 }] }] } },
    { thread: { ...THREAD, replies: [{ ...REPLY, reactions: { ['k'.repeat(33)]: [M] } }] } }, { thread: { ...THREAD, replies: [{ ...REPLY, reactions: { up: ['device_x'] } }] } },
    { thread: { ...THREAD, replies: [{ ...REPLY, reactions: { up: [M, M] } }] } }, { thread: { ...THREAD, replies: [{ ...REPLY, id: 'thr_bad' }] } },
    { thread: { ...THREAD, replies: [{ ...REPLY, author: { kind: 'jenny', member_id: M } }] } }, { thread: 'x' }];
  for (const one of bad) assert.ok(invalid(read(one)), JSON.stringify(one).slice(0, 90));
});

test('countedEvent reads only a count\'s fields and answers null for any other kind', () => {
  assert.deepEqual(countedEvent('chat_stream', { session_id: S, event: { type: 'complete' } }), { session_id: S, kind: 'complete' });
  assert.equal(countedEvent('chat_stream', { session_id: S, event: { type: 'token' } }), null);
  assert.equal(countedEvent('chat_stream', { session_id: S, event: { type: 'tool_approval_needed' } }), null, 'no approval id');
  assert.equal(countedEvent('decision_changed', { session_id: S, question_ref: 'q' }), null, 'a question is not counted');
  assert.equal(countedEvent('approval_unattended', { session_id: 'bad', approval_id: 'a' }), null);
});

test('the shared rules: fields keeps exactly the spec, optional keys may be absent', () => {
  const spec = { a: rules.count, b: rules.optional(rules.flag) };
  assert.deepEqual(rules.fields({ a: 1, z: 2 }, spec), { a: 1 });
  assert.equal(rules.fields({ a: 1, b: 'no' }, spec), rules.BAD);
  assert.equal(rules.fields({ b: true }, spec), rules.BAD);
  assert.equal(rules.list(rules.count, 2)([1, 2, 3]), rules.BAD);
  assert.equal(rules.jsonCopy(4)({ x: 'long' }), rules.BAD);
});

// Row 172: a team host's conversation settings in the snapshot; every field optional, each bounded.
test('row 172: the snapshot keeps the conversation\'s model, effort, switches, log and file tools; a bad one refuses it', () => {
  const state = { model: null, effort: 'default', read: true, write: true };
  const entry = { at: '2026-11-16T10:00:00.000Z', by: M, from: state, to: { ...state, model: 'gemma4-12b', write: false } };
  const team = { preferred_model: 'gemma4-12b', reasoning_effort: 'high', team_tools: { read: true, write: false },
    preference_log: [entry], file_tools: 'unavailable' };
  const read = (session) => projectAnswer('sessions.snapshot', { ok: true, snapshot: { ...SNAPSHOT, session: { ...SNAPSHOT.session, ...session } } });
  const kept = read({ ...team, preference_log: [{ ...entry, note: 'x' }], team_tools: { ...team.team_tools, run: true } });
  assert.equal(kept.ok, true);
  assert.deepEqual(kept.snapshot.session, { ...SNAPSHOT.session, ...team }, 'exactly the documented fields');
  assert.equal(read({}).ok, true, 'an older host sends none of them');
  assert.equal(read({ preferred_model: null }).snapshot.session.preferred_model, null, 'null is the team default');
  for (const bad of [{ preferred_model: 'x'.repeat(257) }, { preferred_model: 'two\nlines' }, { reasoning_effort: 'xhigh' },
    { team_tools: { read: true } }, { team_tools: { read: 'yes', write: true } }, { file_tools: 'maybe' },
    { preference_log: Array(51).fill(entry) }, { preference_log: [{ ...entry, by: 'device_x' }] },
    { preference_log: [{ ...entry, to: { ...state, effort: 'max' } }] }, { preference_log: [{ ...entry, at: 'x'.repeat(41) }] }]) {
    assert.ok(invalid(read(bad)), JSON.stringify(bad).slice(0, 80));
  }
});

// Team host file tools (row 123): why a host with the setting on offers none, one word from a closed list.
test('the snapshot keeps a file tools reason from the closed list and refuses any other word', () => {
  const read = (session) => projectAnswer('sessions.snapshot', { ok: true, snapshot: { ...SNAPSHOT, session: { ...SNAPSHOT.session, ...session } } });
  for (const reason of ['file_access_switch_off', 'file_access_elevated', 'file_access_unavailable']) {
    const kept = read({ file_tools: 'unavailable', file_tools_reason: reason });
    assert.equal(kept.ok, true, reason);
    assert.equal(kept.snapshot.session.file_tools_reason, reason);
  }
  for (const bad of ['file_access_made_up', 'C:/Users/owner/projects', '', 7, null]) {
    assert.ok(invalid(read({ file_tools: 'unavailable', file_tools_reason: bad })), String(bad));
  }
});

// Row 175 F5: a pending write_file / edit_file approval's exact presentation survives only when it validates.
test('a pending approval keeps a valid exact presentation and drops a malformed one', () => {
  const approval = { approval_id: 'approval_1', decision_revision: 'dec_abc', stream_id: 'stream_1', tool_name: 'write_file',
    call_id: 'call_1', summary: 'Write a.md' };
  const exact = { schema_version: 1, fields: [{ name: 'file_path', text: 'a.md' }, { name: 'content', text: '<b>hi</b>' }],
    bytes: 30, sha256: 'a'.repeat(64) };
  const read = (extra) => projectAnswer('sessions.snapshot', { ok: true, snapshot: { ...SNAPSHOT,
    pending_approvals: [{ ...approval, ...extra }] } });
  const kept = read({ exact_approval: { ...exact, extra_key: 'dropped' } });
  assert.equal(kept.ok, true);
  assert.deepEqual(kept.snapshot.pending_approvals[0].exact_approval, exact, 'rebuilt field by field; the text is data, unchanged');
  const large = { schema_version: 1, too_large: true, bytes: 40_000, limit_bytes: 32_768 };
  assert.deepEqual(read({ exact_approval: { ...large, junk: 1 } }).snapshot.pending_approvals[0].exact_approval, large);
  const many = Array.from({ length: 17 }, (_, index) => ({ name: `f${index}`, text: 'x' }));
  for (const bad of [{ ...exact, sha256: 'A'.repeat(64) }, { ...exact, sha256: 'a'.repeat(63) }, { ...exact, fields: many },
    { ...exact, fields: [{ name: 'content', text: 'x'.repeat(32 * 1024 + 1) }] }, { ...exact, schema_version: 2 },
    { ...exact, fields: [{ name: 'bad name', text: 'x' }] }, { ...exact, fields: [{ name: 'content', text: 5 }] },
    { ...exact, fields: 'x' }, { schema_version: 1, too_large: true, bytes: 'many', limit_bytes: 1 }, 'text', null, [], 7]) {
    const result = read({ exact_approval: bad });
    assert.equal(result.ok, true, 'the approval itself stays');
    const entry = result.snapshot.pending_approvals[0];
    assert.equal(entry.summary, 'Write a.md');
    assert.equal(entry.exact_approval, null, 'kept as null, so the card fails closed: ' + JSON.stringify(bad).slice(0, 60));
  }
  assert.equal(Object.hasOwn(read({}).snapshot.pending_approvals[0], 'exact_approval'), false, 'an older host sends none');
  // Row 214 Q7: a hidden change keeps its mark and counts, so a member's card says "contents hidden".
  const hidden = { ...exact, fields: [{ name: 'file_path', text: '.env' }], sensitive: true, hidden: { kind: 'write', lines: 4 } };
  assert.deepEqual(read({ exact_approval: { ...hidden, hidden: { ...hidden.hidden, text: 'KEY=1' } } })
    .snapshot.pending_approvals[0].exact_approval, hidden);
  assert.deepEqual(read({ exact_approval: { ...hidden, hidden: 'KEY=1' } }).snapshot.pending_approvals[0].exact_approval,
    { ...hidden, hidden: null });
  assert.equal(Object.hasOwn(read({ exact_approval: { ...exact, sensitive: 'yes', hidden: { kind: 'write' } } })
    .snapshot.pending_approvals[0].exact_approval, 'sensitive'), false);
});

test('row 175 wave 5: the reader view answers keep their fields within bounds; anything else refuses them', () => {
  const file = { path: 'docs/a.md', size: 3, kind: 'file' };
  const dir = { path: 'docs', size: 0, kind: 'dir' };
  const page = { entries: [dir, file], next_cursor: null, total: 2, capped: false };
  assert.deepEqual(projectAnswer('team.project.files.list', { ok: true, ...page, request_id: 'r', extra: 1,
    entries: [dir, { ...file, sha256: 'x' }] }), { ok: true, ...page });
  const read = { path: 'docs/a.md', size: 3, text: 'abc', truncated: false, binary: false };
  assert.deepEqual(projectAnswer('team.project.files.read', { ok: true, ...read, extra: 'x' }), { ok: true, ...read });
  // At the bounds: 500 rows, a 1,024-character path, 256 KiB of text.
  const long = 'a'.repeat(1024);
  assert.equal(projectAnswer('team.project.files.list', { ok: true, ...page,
    entries: Array.from({ length: 500 }, () => ({ ...file, path: long })) }).entries.length, 500);
  assert.equal(projectAnswer('team.project.files.read', { ok: true, ...read, path: long, text: 'x'.repeat(256 * 1024) }).ok, true);
  const refused = (operation, body) => assert.equal(projectAnswer(operation, { ok: true, ...body }).error.reason,
    'team_answer_invalid', `${operation} ${JSON.stringify(body).slice(0, 80)}`);
  for (const entries of [Array.from({ length: 501 }, () => file), [{ ...file, kind: 'link' }], [{ ...file, path: '' }],
    [{ ...file, path: `${long}a` }], [{ ...file, path: 'a\nb' }], [{ ...file, size: -1 }], [{ path: 'a', kind: 'file' }]]) {
    refused('team.project.files.list', { ...page, entries });
  }
  refused('team.project.files.list', { ...page, next_cursor: 'x' });
  refused('team.project.files.list', { entries: [], next_cursor: null, capped: false });
  for (const change of [{ text: 'x'.repeat(256 * 1024 + 1) }, { path: `${long}a` }, { path: '' }, { binary: 'yes' },
    { size: 1.5 }, { text: 7 }]) refused('team.project.files.read', { ...read, ...change });
  const { truncated: _truncated, ...missing } = read;
  refused('team.project.files.read', missing);
  // A refusal passes as the host's checked failure.
  assert.equal(projectAnswer('team.project.files.read', { ok: false, error: { code: 'CMP-HOST-0003', reason: 'team_not_found' } })
    .error.reason, 'team_not_found');
});

// Row 175 wave 2 (F4, F14): the stream events the renderer reads a failure's reason and a compaction from reach it whole
// inside their byte bound, so the reason's whitelist is the renderer's; nothing outside the event body is added.
test('a stream end keeps the host\'s own failure fields and a compaction event passes, both inside the event bound', () => {
  const end = { type: 'error', message: 'It failed', error_code: 'CMP-AI-0002', category: 'model_unavailable', status: 'failed', terminal_subcode: 'node_lost',
    cancel_reason: 'service_stop', retryable: true };
  const kept = checkedEvent('chat_stream', { session_id: S, stream_id: 'stream_1', event: end, client_id: 'client_x' });
  assert.deepEqual(kept, { session_id: S, stream_id: 'stream_1', event: end });
  const compacted = checkedEvent('chat_stream', { session_id: S, stream_id: 'stream_1', event: { type: 'context_compacted', strategy: 'micro', tokensBefore: 9, tokensAfter: 3 } });
  assert.equal(compacted.event.type, 'context_compacted');
  assert.equal(checkedEvent('chat_stream', { session_id: S, stream_id: 'stream_1', event: { ...end, message: 'x'.repeat(600 * 1024) } }), null);
});

// Row 175 round 2 (D13): the read's picture answer and its too-large answer, each alone; the bytes are checked here.
test('team.project.files.read: a picture passes whole when its bytes match, past the pixel bounds it is too large', () => {
  const u32be = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  const png = (w, h) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), u32be(13), Buffer.from('IHDR'), u32be(w), u32be(h),
    Buffer.from([8, 6, 0, 0, 0, 0, 0, 0, 0])]);
  const gif = (w, h) => { const b = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(8)]); b.writeUInt16LE(w, 6); b.writeUInt16LE(h, 8); return b; };
  const answer = (bytes, mime, extra = {}) => projectAnswer('team.project.files.read', { ok: true, path: 'pics/a.png', size: bytes.length,
    image: { mime, data_base64: bytes.toString('base64') }, ...extra });
  const small = png(2, 3);
  assert.deepEqual(answer(small, 'image/png'), { ok: true, path: 'pics/a.png', size: small.length, image: { mime: 'image/png', data_base64: small.toString('base64') } });
  assert.equal(answer(gif(2, 2), 'image/gif').image.mime, 'image/gif');
  // Past 8192 px a side, 40 megapixels, or 4 megapixels for a GIF: too large to show, no bytes passed on.
  for (const [bytes, mime] of [[png(8193, 1), 'image/png'], [png(7000, 7000), 'image/png'], [gif(2001, 2000), 'image/gif']]) {
    assert.deepEqual(answer(bytes, mime), { ok: true, path: 'pics/a.png', size: bytes.length, too_large: true });
  }
  const tooLarge = { ok: true, path: 'big.png', size: 9 * 1024 * 1024, too_large: true };
  assert.deepEqual(projectAnswer('team.project.files.read', { ...tooLarge, extra: 1 }), tooLarge);
  const refused = (body) => assert.equal(projectAnswer('team.project.files.read', body).error.reason, 'team_answer_invalid', JSON.stringify(body).slice(0, 120));
  // A signature that does not match the type, a length that is not the size, bad base64, an unknown type, mixed shapes.
  refused({ ok: true, path: 'a.png', size: small.length, image: { mime: 'image/jpeg', data_base64: small.toString('base64') } });
  refused({ ok: true, path: 'a.png', size: small.length + 1, image: { mime: 'image/png', data_base64: small.toString('base64') } });
  refused({ ok: true, path: 'a.png', size: 3, image: { mime: 'image/png', data_base64: 'ab$=' } });
  refused({ ok: true, path: 'a.svg', size: 3, image: { mime: 'image/svg+xml', data_base64: 'YWJj' } });
  refused({ ok: true, path: 'a.png', size: small.length, image: { mime: 'image/png', data_base64: small.toString('base64') }, text: '', truncated: false, binary: false });
  refused({ ...tooLarge, text: 'x' });
  refused({ ...tooLarge, too_large: false });
  refused({ ok: true, path: 'a.png', size: 1, text: 'x' });
  refused({ ok: true, path: 'a.png', size: 1, image: { mime: 'image/png', data_base64: 'A'.repeat(Math.ceil(4 * 1024 * 1024 / 3) * 4 + 4) } });
});

test('row 271: a raw read passes only when its bytes match the size and the hash said', () => {
  const bytes = Buffer.from([0x67, 0x6c, 0x54, 0x46, 0, 255]);
  const raw = { sha256: require('node:crypto').createHash('sha256').update(bytes).digest('hex'), data_base64: bytes.toString('base64') };
  const read = (over) => projectAnswer('team.project.files.read', { ok: true, path: 'm.glb', size: bytes.length, raw, ...over });
  assert.deepEqual(read(), { ok: true, path: 'm.glb', size: bytes.length, raw });
  const none = { sha256: require('node:crypto').createHash('sha256').update('').digest('hex'), data_base64: '' };
  assert.deepEqual(read({ size: 0, raw: none }).raw, none, 'an empty file is a whole file');
  for (const over of [{ size: 7 }, { raw: { ...raw, sha256: 'a'.repeat(64) } }, { raw: { ...raw, sha256: 'x' } }, { raw: { ...raw, data_base64: '$$$$' } },
    { too_large: true }, { text: '', truncated: false, binary: false }]) {
    assert.equal(read(over).error?.reason, 'team_answer_invalid', JSON.stringify(over));
  }
});

test('row 175 item 11: snapshot receipts keep ids and host time, drop a malformed one alone, and keep the newest 50', () => {
  const receipt = (seq, extra = {}) => ({ seq, session_id: S, outcome: 'allowed', tool_name: 'write_file', approver_member_id: M,
    prompter_member_id: M, decided_at: '2026-11-17T10:00:00.000Z', ...extra });
  const kept = projectAnswer('sessions.snapshot', { ok: true, snapshot: { ...SNAPSHOT, receipts: [
    receipt(1, { prompt: 'secret prompt' }), receipt(2, { outcome: 'maybe' }), receipt(3, { decided_at: 'yesterday' }),
    receipt(4, { approver_member_id: 'Alice' }), receipt(5, { outcome: 'expired', approver_member_id: null }), receipt(6, { outcome: 'changed' }), 'junk'] } });
  assert.equal(kept.ok, true);
  assert.deepEqual(kept.snapshot.receipts, [receipt(1), receipt(5, { outcome: 'expired', approver_member_id: null }), receipt(6, { outcome: 'changed' })]);
  const many = projectAnswer('sessions.snapshot', { ok: true, snapshot: { ...SNAPSHOT,
    receipts: Array.from({ length: 60 }, (_v, i) => receipt(i + 1)) } });
  assert.deepEqual([many.snapshot.receipts.length, many.snapshot.receipts[0].seq], [50, 11]);
  assert.deepEqual(projectAnswer('sessions.snapshot', { ok: true, snapshot: { ...SNAPSHOT, receipts: 'x' } }).snapshot.receipts, []);
  assert.equal(Object.hasOwn(projectAnswer('sessions.snapshot', { ok: true, snapshot: SNAPSHOT }).snapshot, 'receipts'), false,
    'an older host sends none and none is made up');
});

test('row 175 F9: a listed conversation keeps its waiting counts; a malformed one is dropped and the row stays', () => {
  const row = (waiting) => ({ session_id: S, title: 'T', project_id: P, ...(waiting === undefined ? {} : { waiting }) });
  const answer = projectAnswer('sessions.list', { ok: true, sessions: [row({ approvals: 2, questions: 1, extra: 'x' }),
    row({ approvals: 65, questions: 0 }), row({ approvals: -1, questions: 0 }), row('2'), row({ approvals: 1 }), row()] });
  assert.equal(answer.ok, true);
  assert.equal(answer.truncated, false);
  assert.deepEqual(answer.sessions.map((r) => r.waiting), [{ approvals: 2, questions: 1 }, undefined, undefined, undefined,
    undefined, undefined]);
  assert.equal(answer.sessions.slice(1).every((r) => !Object.hasOwn(r, 'waiting')), true);
});

test('row 175 F18: a snapshot keeps who views it as member ids; a bad list refuses it; an older host sends none', () => {
  const answer = projectAnswer('sessions.snapshot', { ok: true, snapshot: { ...SNAPSHOT, viewers: [M] } });
  assert.deepEqual(answer.snapshot.viewers, [M]);
  assert.equal(Object.hasOwn(projectAnswer('sessions.snapshot', { ok: true, snapshot: SNAPSHOT }).snapshot, 'viewers'), false);
  for (const viewers of [['Alice'], Array(33).fill(M), 'x']) {
    assert.ok(invalid(projectAnswer('sessions.snapshot', { ok: true, snapshot: { ...SNAPSHOT, viewers } })), JSON.stringify(viewers).slice(0, 20));
  }
});

test('audit schema 4: a receipt keeps its approval and call ids and an answered outcome; a bad id drops that receipt', () => {
  const receipt = (seq, extra = {}) => ({ seq, session_id: S, outcome: 'allowed', tool_name: 'write_file', approver_member_id: M,
    prompter_member_id: M, decided_at: '2026-11-17T10:00:00.000Z', ...extra });
  const ids = { approval_id: `approval_${S}_stream_1_functions.write_file:0`, call_id: 'functions.write_file:0' };
  const answered = receipt(2, { outcome: 'answered', tool_name: null, call_id: 'call_q' });
  const kept = projectAnswer('sessions.snapshot', { ok: true, snapshot: { ...SNAPSHOT, receipts: [receipt(1, ids), answered,
    receipt(3, { approval_id: 'C:/secret/a b' }), receipt(4, { call_id: 'x'.repeat(129) }), receipt(5, { approval_id: '' })] } });
  assert.deepEqual(kept.snapshot.receipts, [receipt(1, ids), answered], 'an older host\'s receipt (no ids) still passes');
});

test('a review-policy line keeps the two numbers its sentence reads', () => {
  const entry = { seq: 1, at: 1, kind: 'review_policy_changed', project_id: P, session_id: null, actor_member_id: M, prompter_member_id: null,
    tool_name: null, decision: null, detail: { rev: 2, second_eyes: 1, protected_paths: 3 } };
  const read = projectAnswer('team.project.audit.read', { ok: true, entries: [entry], floor_seq: null, next_cursor: null });
  assert.deepEqual(read.entries?.[0]?.detail, entry.detail);
});

test('row 175 item 7: a preference log state keeps an optional plan flag; an older host\'s entry has none; a bad one refuses', () => {
  const state = { model: null, effort: 'default', read: true, write: true };
  const read = (log) => projectAnswer('sessions.snapshot', { ok: true, snapshot: { ...SNAPSHOT,
    session: { ...SNAPSHOT.session, preference_log: log } } });
  const planned = { at: '2026-11-17T10:00:00.000Z', by: M, from: { ...state, plan: false }, to: { ...state, plan: true } };
  const older = { at: '2026-11-16T10:00:00.000Z', by: M, from: state, to: { ...state, write: false } };
  assert.deepEqual(read([older, planned]).snapshot.session.preference_log, [older, planned]);
  assert.ok(invalid(read([{ ...planned, to: { ...state, plan: 'on' } }])));
});

// Row 201 (slice I): the host's redo answer carries the lease generation; the client drops it (its `take` after the redo
// re-acquires the same seat), so a lease generation never reaches the renderer.
test('a regenerate or edit and resend answer drops the lease generation the host sends', () => {
  for (const operation of ['team.project.regenerate', 'team.project.edit_resend']) {
    const body = { session_id: S, stream_id: 'stream_1', revision: 'boot:2' };
    assert.deepEqual(projectAnswer(operation, { ok: true, ...body, control_generation: 7 }), { ok: true, ...body }, operation);
  }
});

test('row 223: a send answer may say it queued, with its queue id and place; each is checked and none is required', () => {
  const sent = { ok: true, revision: 'boot:2', turn_id: 'turn_1' };
  const queued = { ok: true, revision: 'boot:2', queued: true, queue_id: Q, position: 2 };
  assert.deepEqual(projectAnswer('chat.send', { ...queued, extra: 1 }), queued);
  assert.deepEqual(projectAnswer('chat.send', sent), sent, 'an older host sends none of them');
  for (const bad of [{ queued: 'yes' }, { queue_id: 'q_bad' }, { queue_id: 7 }, { position: 0 }, { position: 1.5 }]) {
    assert.ok(invalid(projectAnswer('chat.send', { ...queued, ...bad })), JSON.stringify(bad));
  }
});

test('row 223: the queue and GPU wait events keep their fields; a queue event lists at most eight dropped ids', () => {
  const changed = { session_id: S, size: 3, dropped: [Q] };
  assert.deepEqual(checkedEvent('team_conv_queue_changed', { ...changed, device_id: 'device_x' }), changed);
  assert.deepEqual(checkedEvent('team_conv_queue_changed', { session_id: S, size: 0 }), { session_id: S, size: 0 });
  for (const dropped of [Array(9).fill(Q), ['q_bad'], 'x']) assert.equal(checkedEvent('team_conv_queue_changed', { ...changed, dropped }), null);
  assert.deepEqual(checkedEvent('team_conv_gpu_wait', { session_id: S, position: null, member_id: null }),
    { session_id: S, position: null, member_id: null }, 'the wait ended');
  assert.equal(checkedEvent('team_conv_gpu_wait', { session_id: S, position: 1, member_id: 'device_x' }), null);
  assert.equal(checkedEvent('team_conv_typing', { session_id: S, member_id: M, at: 'x'.repeat(41) }), null);
  const asked = { session_id: S, project_id: P, asker_member_id: M, asked_member_id: M };
  assert.deepEqual(checkedEvent('teammate_asked', { ...asked, message_id: 'msg_1' }), { ...asked, message_id: 'msg_1' }, 'a mention names its message');
  assert.equal(checkedEvent('teammate_asked', { ...asked, message_id: 7 }), null);
});

test('row 223 Phase 2: the snapshot keeps the thread summaries (500 at most) and defaults them to none', () => {
  const read = (extra) => projectAnswer('sessions.snapshot', { ok: true, snapshot: { ...SNAPSHOT, ...extra } });
  assert.deepEqual(read({}).snapshot.threads, [], 'an older host sends none');
  assert.deepEqual(read({ threads: [{ ...SUMMARY, text: 'x' }] }).snapshot.threads, [SUMMARY]);
  assert.equal(read({ threads: Array(500).fill(SUMMARY) }).snapshot.threads.length, 500);
  for (const bad of [{ threads: Array(501).fill(SUMMARY) }, { threads: [{ ...SUMMARY, reply_count: undefined }] }, { threads: [{ ...SUMMARY, root_kind: 'row' }] }, { threads: 'x' }]) {
    assert.ok(invalid(read(bad)), JSON.stringify(bad).slice(0, 80));
  }
});

test('row 223: the snapshot keeps the Next up queue (eight at most) and the GPU wait, and defaults them when absent', () => {
  const entry = (i = 1, over = {}) => ({ queue_id: Q, member_id: M, prompt: 'then this', board_id: null, attachment_ids: ['att_1'],
    created_at: '2026-12-07T10:00:00.000Z', position: i, ...over });
  const read = (extra) => projectAnswer('sessions.snapshot', { ok: true, snapshot: { ...SNAPSHOT, ...extra } });
  const older = read({});
  assert.deepEqual([older.snapshot.queue, older.snapshot.gpu_wait], [[], null], 'an older host sends neither');
  const kept = read({ queue: [{ ...entry(1), secret: 'x' }, entry(2, { board_id: 'board_1' })], gpu_wait: { position: 2, member_id: M, extra: 1 } });
  assert.deepEqual(kept.snapshot.queue, [entry(1), entry(2, { board_id: 'board_1' })]);
  assert.deepEqual(kept.snapshot.gpu_wait, { position: 2, member_id: M });
  assert.deepEqual(read({ gpu_wait: null }).snapshot.gpu_wait, null);
  assert.deepEqual(read({ gpu_wait: { position: 1, member_id: null } }).snapshot.gpu_wait, { position: 1, member_id: null });
  assert.equal(read({ queue: Array.from({ length: 8 }, (_v, i) => entry(i + 1)) }).snapshot.queue.length, 8);
  for (const bad of [{ queue: Array.from({ length: 9 }, (_v, i) => entry(i + 1)) }, { queue: [entry(1, { queue_id: 'q_bad' })] },
    { queue: [entry(1, { position: 0 })] }, { queue: [entry(1, { member_id: 'device_x' })] }, { queue: [entry(1, { prompt: 'x'.repeat(32_001) })] },
    { queue: [entry(1, { attachment_ids: Array(9).fill('att_1') })] }, { queue: [{ ...entry(1), prompt: undefined }] }, { queue: 'x' },
    { gpu_wait: { position: 0, member_id: null } }, { gpu_wait: { position: 1 } }, { gpu_wait: { position: 1, member_id: 'x' } }, { gpu_wait: 3 }]) {
    assert.ok(invalid(read(bad)), JSON.stringify(bad).slice(0, 80));
  }
});

test('row 223 L73: a reply carries at most four checked files; an unknown key or a bad field refuses the read; a stub carries none', () => {
  const read = (body) => projectAnswer('team.project.thread.read', { ok: true, rev: 4, ...body });
  const FILE = { id: `tfile_${'a'.repeat(32)}`, kind: 'text', display_name: 'notes.txt', mime_type: 'text/plain', size_bytes: 12 };
  const PIC = { ...FILE, id: `tfile_${'b'.repeat(32)}`, kind: 'image', display_name: 'shot.png', mime_type: 'image/png' };
  const carrying = (attachments, reply = REPLY) => ({ thread: { ...THREAD, replies: [{ ...reply, attachments }] } });
  assert.deepEqual(read(carrying([FILE, PIC])).thread.replies[0].attachments, [FILE, PIC]);
  const bad = [[{ ...FILE, path: 'C:/x' }], [{ ...FILE, id: 'attachment_1' }], [{ ...FILE, mime_type: 'application/pdf' }], [{ ...FILE, kind: 'image' }],
    [{ ...FILE, display_name: 'a\u2028b' }], [{ ...FILE, display_name: 'a\u0085b' }], [{ ...FILE, display_name: '' }], [{ ...FILE, size_bytes: 0 }],
    [{ ...FILE, size_bytes: 4 * 1024 * 1024 + 1 }], [{ ...FILE, size_bytes: undefined }], Array(5).fill(FILE), 'x'];
  for (const one of bad) assert.ok(invalid(read(carrying(one))), JSON.stringify(one).slice(0, 90));
  assert.ok(invalid(read(carrying([FILE], DELETED))), 'a deleted reply keeps no files');
});

test('row 223 L73: conversationThreadPost takes the staged ids conversationSend takes, and nothing else', () => {
  const { validatePayload } = require('../services/team/ipc-methods');
  const base = { team_id: 'team_aaaaaaaaaaaaaaaaaaaaaa', project_id: P, session_id: S, root_id: 'msg_1', root_kind: 'message', text: 'hi' };
  assert.equal(validatePayload('conversationThreadPost', base).ok, true);
  assert.deepEqual(validatePayload('conversationThreadPost', { ...base, attachment_ids: ['attachment_1', 'image_2'] }).value.attachment_ids,
    ['attachment_1', 'image_2']);
  for (const ids of [[], ['a', 'a'], ['has space'], Array.from({ length: 9 }, (_, index) => `a${index}`), 'a1']) {
    assert.equal(validatePayload('conversationThreadPost', { ...base, attachment_ids: ids }).ok, false, JSON.stringify(ids));
  }
});

test('a snapshot keeps who served a reply and when a question was edited, each only where it belongs', () => {
  const messages = [
    { id: 'm1', role: 'assistant', content: 'a', served_by: M, prompt_edited_at: AT },
    { id: 'm2', role: 'assistant', content: 'b', served_by: 'device_x' },
    { id: 'm3', role: 'user', content: 'c', served_by: M, prompt_edited_at: AT },
    { id: 'm4', role: 'user', content: 'd', prompt_edited_at: 7 },
    { id: 'm5', role: 'assistant', content: 'an older host names neither' },
  ];
  const answer = projectAnswer('sessions.snapshot', { ok: true, snapshot: { ...SNAPSHOT, messages, message_count: 5 } });
  assert.equal(answer.ok, true);
  assert.deepEqual(answer.snapshot.messages.map((m) => [m.served_by, m.prompt_edited_at]),
    [[M, undefined], [undefined, undefined], [undefined, AT], [undefined, undefined], [undefined, undefined]]);
});
