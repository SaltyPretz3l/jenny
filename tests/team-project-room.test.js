'use strict';

// new-test-file: row 223 Phase 1, the room half of the shared-project client's unit lane (split from
// tests/team-project-conversations.test.js at its line cap): project-conversations.js against a fake manager with no
// host — the ask with its board and staged attachment ids and a queued answer, cancel, the teammate message, typing and
// Next up queue calls, their forwarded events, and the staged attachment upload with its in-flight limit.

const assert = require('node:assert/strict');
const test = require('node:test');

const projectConversations = require('../services/team/project-conversations');
const { fakeTimers } = require('./helpers/team-project-client-host');

const { ROOM_METHODS, createProjectConversations } = projectConversations;
const SESSION = 'sess_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const PROJECT = 'project_aaaaaaaaaaaa';
const MEMBER = 'member_aaaaaaaaaaaaaaaaaaaaaa';
const QUEUE_ID = 'q_0123456789ABCDEFGHJKMNPQRS';
const REPLY_ID = 'thr_0123456789ABCDEFGHJKMNPQRS';
const turn = () => new Promise((resolve) => setImmediate(resolve));
const hostFailure = (reason, code = 'CMP-HOST-0003') => ({ ok: false, error: { code, reason } });
const snapshot = (sessionId = SESSION, revision = 'boot:1') => ({ ok: true, snapshot: { cursor: 1,
  session: { session_id: sessionId, title: 'T', revision, plan_mode: false }, messages: [], message_count: 0,
  has_more: false, active_turn: null, pending_approvals: [], pending_questions: [] } });
const operations = (manager, from = 0) => manager.sent.slice(from).map((one) => one.operation);

// A fake manager: `answers[operation]` (a value or a function of params and envelope) answers each command.
function fakeManager(answers = {}) {
  const sent = [];
  const defaults = { 'sessions.snapshot': () => snapshot(), 'session.view': { ok: true, viewing: true, viewers: [] } };
  return {
    sent,
    count: (operation) => sent.filter((one) => one.operation === operation).length,
    command: async (operation, params, { envelope = {} } = {}) => {
      sent.push({ operation, params, envelope });
      const answer = Object.hasOwn(answers, operation) ? answers[operation] : defaults[operation];
      return typeof answer === 'function' ? answer(params, envelope) : answer ?? { ok: true };
    },
  };
}

function conversations(manager, options = {}) {
  const timers = fakeTimers();
  const pushes = [];
  const conv = createProjectConversations({ manager, teamId: 'team_a', online: () => true, timers,
    push: (payload) => pushes.push(payload), ...options });
  return { conv, timers, pushes, last: (kind) => [...pushes].reverse().find((p) => p.kind === kind) };
}

// Row 223 Phase 1: the conversation's own commands carry the session in the envelope and nothing else.
test('row 223: conversationSend sends the prompt, board and attachment ids with only the session id in the envelope', async () => {
  const manager = fakeManager({ 'chat.send': (params) => (params.attachment_ids
    ? { ok: true, revision: 'boot:3', queued: true, queue_id: QUEUE_ID, position: 2, internal: 'x' } : { ok: true, revision: 'boot:2', turn_id: 'turn_1' }) });
  const { conv } = conversations(manager);
  await conv.call('conversationOpen', { session_id: SESSION });
  const board = `board_${'a'.repeat(36)}`;
  assert.deepEqual(await conv.call('conversationSend', { team_id: 'team_a', session_id: SESSION, prompt: 'hi' }),
    { ok: true, revision: 'boot:2', turn_id: 'turn_1' });
  const queued = await conv.call('conversationSend', { team_id: 'team_a', session_id: SESSION, prompt: 'next', board_id: board,
    attachment_ids: ['att_1', 'att_2'] });
  assert.deepEqual(queued, { ok: true, revision: 'boot:3', queued: true, queue_id: QUEUE_ID, position: 2 }, 'queued passes through; the extra is dropped');
  const sends = manager.sent.filter((one) => one.operation === 'chat.send');
  assert.deepEqual(sends.map((one) => one.params), [{ prompt: 'hi' }, { prompt: 'next', board_id: board, attachment_ids: ['att_1', 'att_2'] }]);
  assert.deepEqual(sends.map((one) => one.envelope), [{ session_id: SESSION }, { session_id: SESSION }]);
  // A queued answer with a malformed id or place is refused whole.
  for (const bad of [{ queue_id: 'q_bad' }, { position: 0 }, { queued: 'yes' }]) {
    const { conv: other } = conversations(fakeManager({ 'chat.send': { ok: true, revision: 'boot:2', queued: true, queue_id: QUEUE_ID, position: 1, ...bad } }));
    await other.call('conversationOpen', { session_id: SESSION });
    assert.equal((await other.call('conversationSend', { session_id: SESSION, prompt: 'x' })).error.reason, 'team_answer_invalid', JSON.stringify(bad));
    other.stop();
  }
  conv.stop();
});

test('row 223: cancel goes as the stream id alone; a send, cancel or preferences change on a conversation not open sends nothing', async () => {
  const manager = fakeManager();
  const { conv } = conversations(manager);
  const idle = { team_id: 'team_a', session_id: SESSION };
  for (const [method, extra] of [['conversationSend', { prompt: 'hi' }], ['conversationCancel', { stream_id: 'stream_1' }],
    ['conversationPreferences', { plan_mode: true }]]) {
    const refused = await conv.call(method, { ...idle, ...extra });
    assert.deepEqual([refused.ok, refused.error.reason], [false, 'team_conversation_not_open'], method);
  }
  assert.equal(manager.sent.length, 0, 'no request for a conversation that is not open');
  await conv.call('conversationOpen', { session_id: SESSION });
  assert.equal((await conv.call('conversationCancel', { ...idle, stream_id: 'stream_1' })).ok, true);
  const cancel = manager.sent.find((one) => one.operation === 'chat.cancel');
  assert.deepEqual([cancel.params, cancel.envelope], [{ stream_id: 'stream_1' }, { session_id: SESSION }]);
  conv.stop();
});

// operation -> [method, payload, a host answer, the checked answer, a key of the answer to break].
const ROOM_CASES = [
  ['conversationMessagePost', 'team.project.message.post', { text: 'hello', mentions: [MEMBER], client_message_id: 'client_msg_0001' },
    { message_id: 'msg_1', revision: 'boot:2' }, 'message_id'],
  ['conversationMessageEdit', 'team.project.message.edit', { message_id: 'msg_1', text: 'edited' }, { message_id: 'msg_1', revision: 'boot:3' }, 'revision'],
  ['conversationMessageDelete', 'team.project.message.delete', { message_id: 'msg_1' }, { message_id: 'msg_1', revision: 'boot:4' }, 'message_id'],
  ['conversationMessageReact', 'team.project.message.react', { message_id: 'msg_1', key: 'thumbs_up', on: true }, { message_id: 'msg_1', revision: 'boot:5' }, 'revision'],
  ['conversationMessageAskJenny', 'team.project.message.ask_jenny', { message_id: 'msg_1' }, { revision: 'boot:5', turn_id: 'turn_1', queued: false, removed: true }, 'revision'],
  ['conversationTyping', 'team.project.typing', {}, {}, null],
  ['conversationQueueEdit', 'team.project.queue.edit', { queue_id: QUEUE_ID, prompt: 'later' }, { queue_id: QUEUE_ID, size: 2, revision: 'boot:6' }, 'size'],
  ['conversationQueueRemove', 'team.project.queue.remove', { queue_id: QUEUE_ID }, { queue_id: QUEUE_ID, size: 1, revision: 'boot:7' }, 'queue_id'],
  ['conversationQueueReorder', 'team.project.queue.reorder', { queue_id: QUEUE_ID, position: 1 }, { queue_id: QUEUE_ID, size: 2, revision: 'boot:8' }, 'queue_id'],
  // Row 223 Phase 2: the side-thread calls.
  ['conversationThreadRead', 'team.project.thread.read', {}, { rev: 3, threads: [{ root_id: 'msg_1', root_kind: 'message', reply_count: 1, last_reply_at: null }] }, 'threads'],
  ['conversationThreadPost', 'team.project.thread.post', { root_id: 'msg_1', root_kind: 'message', text: 'on this' }, { root_id: 'msg_1', reply_id: REPLY_ID, reply_count: 1, rev: 4 }, 'root_id'],
  ['conversationThreadEdit', 'team.project.thread.edit', { root_id: 'msg_1', reply_id: REPLY_ID, text: 'on that' }, { root_id: 'msg_1', reply_id: REPLY_ID, reply_count: 1, rev: 5 }, 'reply_id'],
  ['conversationThreadDelete', 'team.project.thread.delete', { root_id: 'turn:t1', reply_id: REPLY_ID }, { root_id: 'turn:t1', reply_id: REPLY_ID, reply_count: 0, rev: 6 }, 'reply_id'],
  ['conversationThreadReact', 'team.project.thread.react', { root_id: 'msg_1', reply_id: REPLY_ID, key: 'thumbs_up', on: false }, { root_id: 'msg_1', reply_id: REPLY_ID, reply_count: 1, rev: 7 }, 'root_id'],
  // Row 223 Phase 7: the conversation's status and pin; the answer names the conversation.
  ['conversationStatus', 'team.project.conversation.status', { status: 'resolved', pinned: true }, { session_id: SESSION, team_status: 'resolved', team_pinned: true, revision: 'boot:9' }, 'revision'],
];

test('row 223: each message, typing, queue and thread call sends its host operation with the payload less the team id and the session in the envelope', async () => {
  assert.deepEqual(ROOM_CASES.map(([method]) => method), ROOM_METHODS, 'every room method has a case');
  for (const [method, operation, fields, answer, broken] of ROOM_CASES) {
    const manager = fakeManager({ [operation]: { ok: true, ...answer, device_id: 'device_x' } });
    const { conv } = conversations(manager);
    const payload = { team_id: 'team_a', project_id: PROJECT, session_id: SESSION, ...fields };
    // No conversation is open: these calls need none.
    assert.deepEqual(await conv.call(method, payload), { ok: true, ...answer }, method);
    assert.deepEqual(manager.sent, [{ operation, params: { project_id: PROJECT, session_id: SESSION, ...fields }, envelope: { session_id: SESSION } }], method);
    assert.deepEqual(conv.resources(), { conversations: 0, timers: 0 }, `${method} opens nothing`);
    if (broken) {
      const wrong = fakeManager({ [operation]: { ok: true, ...answer, [broken]: broken === 'size' ? -1 : 7 } });
      const refused = await conversations(wrong).conv.call(method, payload);
      assert.deepEqual([refused.ok, refused.error.reason], [false, 'team_answer_invalid'], `${method} ${broken}`);
    }
    const hostRefused = await conversations(fakeManager({ [operation]: hostFailure('role_forbidden') })).conv.call(method, payload);
    assert.equal(hostRefused.error.reason, 'role_forbidden', method);
  }
});

test('row 223: typing, queue and GPU wait events are forwarded; a queue change reads the snapshot once; control_changed is gone', async () => {
  const manager = fakeManager();
  const { conv, pushes } = conversations(manager);
  await conv.call('conversationOpen', { session_id: SESSION });
  await turn();
  const forwarded = () => pushes.filter((p) => p.kind === 'conversation_event').map((p) => [p.event_type, p.event]);
  const typing = { event_type: 'team_conv_typing', session_id: SESSION, member_id: MEMBER, at: '2026-12-07T10:00:00.000Z' };
  const gpu = { event_type: 'team_conv_gpu_wait', session_id: SESSION, position: 2, member_id: MEMBER };
  const before = manager.sent.length;
  conv.onEvent({ ...typing, client_id: 'client_x' });
  conv.onEvent(gpu);
  conv.onEvent({ ...gpu, position: null, member_id: null });
  await turn();
  assert.deepEqual(forwarded(), [['team_conv_typing', { session_id: SESSION, member_id: MEMBER, at: typing.at }],
    ['team_conv_gpu_wait', { session_id: SESSION, position: 2, member_id: MEMBER }],
    ['team_conv_gpu_wait', { session_id: SESSION, position: null, member_id: null }]], 'rebuilt, no client id');
  assert.deepEqual(operations(manager, before), [], 'typing and the GPU wait read nothing');
  conv.onEvent({ event_type: 'team_conv_queue_changed', session_id: SESSION, size: 1, dropped: [QUEUE_ID], device_id: 'device_x' });
  await turn();
  await turn();
  assert.deepEqual(forwarded().at(-1), ['team_conv_queue_changed', { session_id: SESSION, size: 1, dropped: [QUEUE_ID] }]);
  assert.deepEqual(operations(manager, before), ['sessions.snapshot'], 'one snapshot re-read');
  assert.equal(pushes.filter((p) => p.kind === 'snapshot').length, 1);
  // Not forwarded: the seat event of the retired lease, a malformed one of each new type, an event for a conversation not open.
  const [count, reads] = [pushes.length, manager.sent.length];
  for (const refused of [{ event_type: 'control_changed', session_id: SESSION, member_id: MEMBER, expires_at: 3 },
    { ...typing, member_id: 'Alice' }, { ...typing, at: undefined }, { ...gpu, position: 0 }, { ...gpu, member_id: 'x' },
    { event_type: 'team_conv_queue_changed', session_id: SESSION, size: -1 },
    { event_type: 'team_conv_queue_changed', session_id: SESSION, size: 1, dropped: Array(9).fill(QUEUE_ID) },
    { ...typing, session_id: 'sess_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' }]) conv.onEvent(refused);
  await turn();
  assert.deepEqual([pushes.length, manager.sent.length], [count, reads], 'nothing pushed, nothing read');
  conv.stop();
});

test('row 223 Phase 2: a thread read with a root answers the one thread, a deleted reply included; a malformed answer is refused', async () => {
  const reply = { id: REPLY_ID, author: { kind: 'member', member_id: MEMBER }, text: 'hi', created_at: '2026-12-07T10:00:00.000Z', edited_at: null,
    edits: [], reactions: {}, deleted: null };
  const gone = { ...reply, id: 'thr_0123456789ABCDEFGHJKMNPQRT', text: '', deleted: { by: MEMBER, at: '2026-12-07T10:05:00.000Z' } };
  const thread = { root_id: 'msg_1', root_kind: 'message', created_at: reply.created_at, reply_count: 1, last_reply_at: gone.deleted.at, replies: [reply, gone] };
  const payload = { team_id: 'team_a', project_id: PROJECT, session_id: SESSION, root_id: 'msg_1' };
  const read = (answer) => conversations(fakeManager({ 'team.project.thread.read': { ok: true, rev: 2, ...answer } })).conv.call('conversationThreadRead', payload);
  assert.deepEqual(await read({ thread, device_id: 'device_x' }), { ok: true, rev: 2, thread });
  assert.deepEqual(await read({ thread: null }), { ok: true, rev: 2, thread: null });
  for (const bad of [{ ...thread, replies: [{ ...reply, device_id: 'device_x' }] }, { ...thread, replies: Array(201).fill(reply) }, { ...thread, replies: [{ ...gone, text: 'x' }] }]) {
    assert.equal((await read({ thread: bad })).error.reason, 'team_answer_invalid');
  }
});

test('row 223 Phase 2: a thread change is forwarded as it is and does not read the snapshot; a malformed one is not forwarded', async () => {
  const manager = fakeManager();
  const { conv, pushes } = conversations(manager);
  await conv.call('conversationOpen', { session_id: SESSION });
  await turn();
  const before = [manager.sent.length, pushes.length];
  const changed = { session_id: SESSION, root_id: 'msg_1', root_kind: 'message', reply_count: 2, last_reply_at: '2026-12-07T10:00:00.000Z', rev: 5 };
  conv.onEvent({ event_type: 'team_conv_thread_changed', ...changed, device_id: 'device_x' });
  await turn();
  await turn();
  assert.deepEqual(pushes.slice(before[1]).map((p) => [p.kind, p.event_type, p.event]), [['conversation_event', 'team_conv_thread_changed', changed]]);
  assert.equal(manager.sent.length, before[0], 'no snapshot re-read: the renderer updates its counts from the event');
  conv.onEvent({ event_type: 'team_conv_thread_changed', ...changed, text: 'leak' });
  conv.onEvent({ event_type: 'team_conv_thread_changed', ...changed, root_kind: 'row' });
  await turn();
  assert.deepEqual([pushes.length, manager.sent.length], [before[1] + 1, before[0]], 'nothing more pushed or read');
  conv.stop();
});

// Row 223: a staged file. A fake team link whose host upload `upload(client, { name, type, bytes, signal })` answers.
function uploadManager(upload) {
  const link = { client: { id: 'client_me' }, session: { sessionUpload: upload } };
  return Object.assign(fakeManager(), { borrow: () => ({ online: true, link, ensureClient: async () => null }) });
}
const hangs = (_client, { signal }) => new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(new Error('aborted'))); });

test('row 223: conversationAttach answers the host\'s attachment, checked, and refuses a bad size, answer or an offline team', async () => {
  const hosted = { id: 'att_01', kind: 'image', display_name: 'a.png', mime_type: 'image/png', size_bytes: 3 };
  const seen = [];
  let answer = { ok: true, attachment: { ...hosted, storage_path: '/host/secret' } };
  const { conv } = conversations(uploadManager(async (client, args) => { seen.push(args); return answer; }));
  const attach = (over = {}) => conv.call('conversationAttach', { team_id: 'team_a', session_id: SESSION, upload_id: 'u1', name: 'a.png',
    type: 'image/png', bytes: new Uint8Array([1, 2, 3]), ...over });
  assert.deepEqual(await attach(), { ok: true, attachment: hosted }, 'exactly the five fields');
  assert.deepEqual([seen[0].name, seen[0].type, [...seen[0].bytes], seen[0].signal instanceof AbortSignal], ['a.png', 'image/png', [1, 2, 3], true]);
  // Over its size limit before any upload: 1,000,000 bytes of text, 4 MiB of a picture.
  const big = [await attach({ type: 'text/plain', name: 'a.txt', bytes: Buffer.alloc(1_000_001) }), await attach({ bytes: Buffer.alloc(4 * 1024 * 1024 + 1) })];
  assert.deepEqual(big.map((one) => one.error.reason), ['attachment_size_limit', 'attachment_size_limit']);
  assert.equal(seen.length, 1, 'nothing uploaded');
  assert.equal((await attach({ type: 'text/plain', name: 'a.txt', bytes: Buffer.alloc(1_000_000) })).ok, true, 'exactly 1,000,000 bytes of text passes');
  for (const bad of [{ ...hosted, mime_type: 'application/pdf' }, { ...hosted, id: 'a b' }, { ...hosted, size_bytes: 0 }, { ...hosted, kind: 'video' }, null]) {
    answer = { ok: true, attachment: bad };
    assert.equal((await attach()).error.reason, 'team_answer_invalid', JSON.stringify(bad));
  }
  answer = hostFailure('image_signature_invalid');
  assert.deepEqual((await attach()).error, { code: 'CMP-HOST-0003', reason: 'image_signature_invalid' }, 'a host refusal passes as it is');
  conv.stop();
  const offline = conversations(uploadManager(async () => answer), { online: () => false });
  assert.equal((await offline.conv.call('conversationAttach', { team_id: 'team_a', session_id: SESSION, upload_id: 'u1', name: 'a.png',
    type: 'image/png', bytes: new Uint8Array([1]) })).error.reason, 'team_not_connected');
});

test('row 223: a fifth upload in flight is refused; conversationAttachCancel ends one by its id; stopping ends the rest', async () => {
  const { conv } = conversations(uploadManager(hangs));
  const start = (id) => conv.call('conversationAttach', { team_id: 'team_a', session_id: SESSION, upload_id: id, name: 'a.txt',
    type: 'text/plain', bytes: Buffer.from('x') });
  const flights = [];
  for (const id of ['u1', 'u2', 'u3', 'u4']) flights.push(start(id)); // the same tick: each counts before its link
  assert.equal((await start('u5')).error.reason, 'team_upload_limit');
  await turn();
  assert.equal((await start('u2')).error.reason, 'team_request_invalid', 'an id already in flight');
  assert.deepEqual(await conv.call('conversationAttachCancel', { team_id: 'team_a', upload_id: 'u1' }), { ok: true });
  assert.equal((await flights[0]).error.reason, 'team_request_aborted');
  assert.deepEqual(await conv.call('conversationAttachCancel', { team_id: 'team_a', upload_id: 'u_none' }), { ok: true }, 'an unknown id is not an error');
  flights.push(start('u5'));
  await turn();
  conv.stop();
  const ended = await Promise.all(flights.slice(1));
  assert.deepEqual(ended.map((one) => one.error.reason), Array(4).fill('team_request_aborted'));
});
