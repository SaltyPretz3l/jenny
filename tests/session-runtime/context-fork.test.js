'use strict';
// new-test-file: row 257 Wave 6, a new surface: the copy of a chat a forked helper starts with (what is in it, what
// never is, how large it may be) and the launches that ask for one.

const assert = require('node:assert/strict');
const { after, test } = require('node:test');
const { waitFor } = require('../helpers/session-runtime-chat-adapter-harness');
const { fixture } = require('../helpers/session-runtime-children-fixture');
const { idleChat, inference, launchArgs, launchRunning, reply, startOf } = require('../helpers/subagent-idle-chat');
const { cleanupTrackedResources } = require('../helpers/resource-cleanup');
const { specialistChat, specialistText } = require('../helpers/specialist-chat');
const { applyRuntimeChildSendFields } = require('../../services/session-runtime/child-capabilities');
const { buildContextFork } = require('../../services/session-runtime/context-fork');
const { randomUUID } = require('node:crypto');
const { buildIncludedRow, buildUserEnvelope } = require('../../services/backend/session-message-envelope');
const { describeSource } = require('../../services/session-runtime/helper-continuation');
const { deriveManagedTurnHistory } = require('../../services/backend/managed-sidecar-chat-helpers');
const { firstTaskRow, ownMessages } = require('../../services/backend/helper-session-list');
const { normalizeHelperMeta } = require('../../services/backend/session-type');
const { registerExactSecret, clearExactSecretsForTests } = require('../../services/backend/exact-secret-redaction');

after(async () => { clearExactSecretsForTests(); await cleanupTrackedResources(); });

const user = (id, content, extra = {}) => ({ id, role: 'user', content, turn_id: `turn_${id}`, timestamp: '2026-12-21T10:00:00Z', ...extra });
const assistant = (id, content, extra = {}) => ({ id, role: 'assistant', content, timestamp: '2026-12-21T10:00:01Z', ...extra });
const toolUse = (id, callId, input, extra = {}) => ({ id, role: 'assistant', kind: 'tool_use', content: 'x',
  tool_call: { call_id: callId, tool_name: 'write_file', input_json: JSON.stringify(input), input, status: 'completed', ...extra } });
const toolResult = (id, callId, output, extra = {}) => ({ id, role: 'tool', kind: 'tool_result', content: 'x',
  tool_result: { call_id: callId, tool_name: 'write_file', output_text: output, ...extra } });
const forkOf = (session, featureFlags = {}) => buildContextFork({ featureFlags, sessionStore: { getSession: () => session } }, 'chat');
const textOf = (fork) => fork.messages.map((row) => row.content || row.tool_call?.input_json || row.tool_result?.output_text);
const ENDS = '(The copy of the chat ends here.)';

test('the copy holds what the chat\'s model was sent and nothing else of a row', () => {
  const fork = forkOf({ messages: [
    user('u1', 'Fix the parser', { attachments: [{ id: 'a1', kind: 'image', displayName: 'shot.png', asset_path: 'C:/p/a1.png' }], author: { name: 'Pat' } }),
    assistant('n1', 'Remembered.', { kind: 'memory_note' }),
    assistant('s1', 'Looking.', { reasoning: { source: 'model', entries: [{ id: 'r', text: 'HIDDEN THOUGHT' }] }, stream_error: 'HIDDEN ERROR' }),
    toolUse('t1', 'call_1', { path: 'a.js', content: 'x' }, { approval_id: 'APPROVAL_1', approval_state: 'pending', status: 'pending_approval' }),
    toolResult('t2', 'call_1', 'Wrote a.js', { metadata: { trace_id: 'TRACE', policy_decision: { id: 'POLICY' } },
      generated_artifacts: [{ id: 'ARTIFACT', path: 'C:/x' }] }),
    toolResult('t3', 'call_unknown', 'An answer to no call'),
    { id: 'sys', role: 'system', kind: 'system_notice', content: 'A background job ended' },
    assistant('s2', 'Done.'),
  ] });
  assert.deepEqual(fork.messages.map((row) => [row.role, row.kind || '']), [['user', ''], ['assistant', ''], ['assistant', 'tool_use'],
    ['tool', 'tool_result'], ['assistant', ''], ['assistant', '']]);
  assert.match(fork.messages[0].content, /^Fix the parser/u);
  assert.match(fork.messages[0].content, /shot\.png/u, 'an attachment travels as its name');
  assert.equal(textOf(fork).at(-1), ENDS);
  assert.deepEqual([fork.rows, fork.omitted], [6, 0]);
  const [call, result] = [fork.messages[2].tool_call, fork.messages[3].tool_result];
  assert.equal(call.call_id, result.call_id);
  const all = JSON.stringify(fork);
  for (const never of ['HIDDEN', 'APPROVAL_1', 'pending', 'TRACE', 'POLICY', 'ARTIFACT', 'asset_path', 'Pat', 'Remembered', 'background job',
    'An answer to no call', '"u1"', '"s1"', 'call_1', 'turn_u1']) assert.equal(all.includes(never), false, never);
});

test('no secret is copied, from words, tool inputs or tool results, and tool inputs stay readable JSON', () => {
  const exact = 'zq93-plain-looking-key-value';
  registerExactSecret(exact);
  // Put together here, so no line of this file looks like a key.
  const secrets = [exact, `sk-${'abcdefghijklmnop'}1234`, `sk_live_${'abcdefgh'}12345678`, `ghp_${'abcdefghijklmnop'}1234`,
    `AKIA${'ABCDEFGHIJKL'}MNOP`, ['eyJhbGciOiJIUzI1', 'eyJzdWIiOiIxMjM0', 'SflKxwRJSMeKKF2QT4'].join('.'),
    ['-----BEGIN RSA', 'PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA', 'PRIVATE KEY-----'].join(' ')];
  const text = secrets.join(' then ');
  const fork = forkOf({ messages: [user('u1', text), assistant('s1', text),
    toolUse('t1', 'c1', { path: 'a', content: `password = "hunter2-hunter2" ${text}`, nested: { api_key: 'plainword', list: [text] }, count: 3 }),
    toolResult('t2', 'c1', `Authorization: Bearer abcdefghijklmnop123 ${text}`)] });
  const all = JSON.stringify(fork);
  for (const secret of [...secrets.map((value) => value.split('\n').at(1) || value), 'hunter2', 'plainword', 'abcdefghijklmnop123']) {
    assert.equal(all.includes(secret), false, secret);
  }
  const input = JSON.parse(fork.messages[2].tool_call.input_json);
  assert.deepEqual([input.path, input.count, input.nested.api_key], ['a', 3, '[redacted]']);
  assert.match(input.content, / then /u);
});

test('of a running turn only the owner\'s message is copied', () => {
  const messages = [user('u1', 'First'), assistant('s1', 'One.'), user('u2', 'Second'), assistant('s2', 'HALF AN ANS'),
    toolUse('t1', 'c1', { path: 'a' }), user('steer', 'STEER', { kind: 'steer' })];
  assert.deepEqual(textOf(forkOf({ messages, active_turn: { user_message_id: 'u2', turn_id: 'turn_u2' } })), ['First', 'One.', 'Second', ENDS]);
  // A turn whose message cannot be found leaves none of its rows.
  const tagged = messages.map((row, index) => (index < 2 ? row : { ...row, turn_id: 'turn_live' }));
  assert.deepEqual(textOf(forkOf({ messages: tagged, active_turn: { user_message_id: 'gone', turn_id: 'turn_live' } })), ['First', 'One.', ENDS]);
  assert.equal(forkOf({ messages: [] }), null);
});

test('a copy that is too large loses its oldest turns whole, and says how many messages', () => {
  const big = 'x'.repeat(100 * 1024);
  const messages = Array.from({ length: 6 }, (_, i) => [user(`u${i}`, `Question ${i}`), assistant(`s${i}`, big)]).flat();
  const fork = forkOf({ messages });
  assert.equal(fork.messages[0].content, 'Question 3');
  assert.deepEqual([fork.omitted, fork.rows], [6, 7]);
  assert.match(fork.messages.at(-1).content, /6 earlier messages were left out/u);
  assert.ok(Buffer.byteLength(JSON.stringify(fork.messages)) < 512 * 1024);
  // One turn too large on its own keeps its words and loses its tool steps.
  const steps = Array.from({ length: 5 }, (_, i) => [toolUse(`t${i}`, `c${i}`, { path: 'a' }), toolResult(`r${i}`, `c${i}`, big)]).flat();
  const single = forkOf({ messages: [user('u', 'Do it all'), ...steps, assistant('s', 'All done')] });
  assert.deepEqual(textOf(single).slice(0, 2), ['Do it all', 'All done']);
  assert.equal(single.omitted, 10);
});

test('the summary of an earlier compaction stands in for the messages it covers, redacted', () => {
  const messages = [user('u1', 'OLD WORDS'), assistant('s1', 'OLD ANSWER'), user('u2', 'New'), assistant('s2', 'Fresh.')];
  const snapshot = { version: 2, origin: 'manual', created_at: '2026-12-21T10:00:00Z', strategy: 'full', tokens_before: 10, tokens_after: 5,
    replacement_tokens: 5, boundary_message_id: 's1', boundary_message_count: 2,
    messages: [{ role: 'system', content: `## Compacted Conversation Summary\nThe key was sk-${'abcdefghijklmnop'}1234.` }] };
  const fork = forkOf({ messages, compaction_snapshot: snapshot });
  assert.deepEqual(textOf(fork), ['## Compacted Conversation Summary\nThe key was [redacted].', 'New', 'Fresh.', ENDS]);
  assert.deepEqual(textOf(forkOf({ messages, compaction_snapshot: { ...snapshot, boundary_message_id: 'gone' } })).slice(0, 2), ['OLD WORDS', 'OLD ANSWER']);
});

async function forkedTurn(t, { flag = true } = {}) {
  const h = await fixture(t, { turn: true, before: (host) => { host.service.featureFlags.subagent_context_fork = flag; } });
  h.service.chatMessages = { convertReport: async () => ({ ok: true }), notify() {} };
  inference(h.starts[0], 'parent'); inference(h.starts[0], 'parent', 'settle');
  return h;
}
const spawnParams = (patch = {}) => ({ action: 'spawn', call_id: 'delegate_1', ordinal: 1, count: 1, task: 'Check the tests', fork: true, ...patch });
const sent = (entry) => {
  const params = { execution_context: {} };
  applyRuntimeChildSendFields(params, null, entry.request.runtimeOperationGateway, null, false);
  return params;
};
test('a follow-up may copy the chat a helper started with and its own work on top; without a copy the limit stands', () => {
  const summary = (fork) => ({ id: 'sess_child', helper_meta: { parent_session_id: 'chat', ...(fork ? { fork: { rows: 1, omitted: 0 } } : {}) } });
  const work = { status: 'completed', input: { route: {}, request: {} }, authority: {} };
  const seedFor = (fork) => describeSource({ summary: summary(fork), work,
    sessionStore: { peekSession: () => ({ ...summary(fork), messages: [user('u', 'x'.repeat(600 * 1024))] }) } }).seed;
  assert.equal(seedFor(false).fresh, 'too_large');
  assert.equal(seedFor(true).messages?.length, 1, JSON.stringify(seedFor(true).fresh));
});
const rowsOf = (h, id) => h.service.sessionStore.getSession(id).messages;

test('a message another chat sent travels too, and every row the copy counts is stored', async (t) => {
  const h = await forkedTurn(t);
  const envelope = buildUserEnvelope({ message_id: randomUUID(), source: { session_id: 'sess_other', session_incarnation: 'inc_a' },
    destination: { session_id: h.sessionId, session_incarnation: 'inc_b' }, body: 'The parser moved.' });
  const chat = h.service.sessionStore.getSession(h.sessionId);
  const messages = [{ ...user('u0', 'Earlier'), turn_id: 'turn_0' }, buildIncludedRow(envelope, { turn_id: 'turn_0' }), ...chat.messages];
  h.service.sessionStore.peekSession = ((peek) => (id) => (id === h.sessionId ? { ...chat, messages } : peek(id)))(h.service.sessionStore.peekSession.bind(h.service.sessionStore));
  const { helper_batch: { session_id: id } } = await h.batch(spawnParams());
  await waitFor(() => startOf(h, id), () => JSON.stringify(h.logs));
  const born = h.service.sessionStore.getSession(id);
  assert.ok(born.messages.some((row) => row.content === 'The parser moved.'));
  assert.equal(born.messages[born.helper_meta.fork.rows - 1].content, ENDS);
  assert.equal(firstTaskRow(ownMessages(born))?.content, 'Check the tests');
});

test('a forked helper is born with the copy, and neither side sees what the other does afterwards', async (t) => {
  const h = await forkedTurn(t);
  assert.equal(sent(h.starts[0]).runtime_helpers_fork, true);
  const said = rowsOf(h, h.sessionId).find((row) => row.role === 'user').content;
  const answer = await h.batch(spawnParams());
  assert.equal(answer.status, 'ok', JSON.stringify([answer, h.logs.slice(-3)]));
  const { session_id: id } = answer.helper_batch;
  await waitFor(() => startOf(h, id), () => JSON.stringify(h.logs));
  const { helper_meta: meta } = h.service.sessionStore.getSessionSummary(id);
  const born = rowsOf(h, id);
  assert.deepEqual(meta.fork, { rows: 2, omitted: 0 });
  assert.deepEqual(born.slice(0, 2).map((row) => row.content), [said, ENDS]);
  assert.equal(firstTaskRow(ownMessages(h.service.sessionStore.getSession(id)))?.content, 'Check the tests');
  h.service.sessionStore.appendMessage(h.sessionId, assistant('late', 'A LATER WORD OF THE CHAT'));
  h.service.sessionStore.appendMessage(id, assistant('own', 'A WORD OF THE HELPER'));
  assert.equal(JSON.stringify(rowsOf(h, id)).includes('LATER WORD'), false);
  assert.equal(JSON.stringify(rowsOf(h, h.sessionId)).includes('WORD OF THE HELPER'), false);
  // The helper's request says what its first messages are.
  assert.equal(sent(startOf(h, id)).runtime_helper_fork, true);
  // Its model gets the copy, then its own task: the chat's unanswered message is not taken for an interrupted prompt.
  const own = born.at(-1);
  const { preparedMessages } = deriveManagedTurnHistory(h.service, { sessionId: id, sessionMessages: born, userMessageId: own.id,
    sessionSummary: h.service.sessionStore.getSession(id), prompt: 'Check the tests' });
  assert.deepEqual(preparedMessages.map((row) => row.content), [said, ENDS, 'Check the tests']);
});

test('a copy is refused where it is off, for a follow-up, and with another provider\'s model', async (t) => {
  const off = await forkedTurn(t, { flag: false });
  assert.equal((await off.batch(spawnParams())).error.reason, 'helper_batch_invalid');
  const children = off.starts[0].request.runtimeOperationGateway.children;
  const options = { schema_version: 2, batch: { call_id: 'x', ordinal: 1, count: 1 }, fork: true };
  await assert.rejects(children.spawn({ task: 'Read', options }, 'call_x'), { code: 'runtime_child_option_unavailable' });
  const h = await forkedTurn(t);
  Object.assign(h.service.featureFlags, { subagent_resume: true, subagent_model_resume: true });
  assert.equal((await h.batch(spawnParams({ continue_from: `sess_child_${'a'.repeat(64)}` }))).error.reason, 'helper_batch_invalid');
  const sessions = h.service.sessionStore.getSessionIds().length;
  assert.equal((await h.batch(spawnParams({ call_id: 'other', model: 'another-provider/model' }))).error.reason, 'runtime_child_option_unavailable');
  assert.equal(h.service.sessionStore.getSessionIds().length, sessions, 'nothing is written for a refused copy');
});

test('the owner starts a helper with a copy, and its follow-up keeps knowing where the copy ends', async (t) => {
  const h = await idleChat(t);
  Object.assign(h.service.featureFlags, { subagent_context_fork: false, subagent_resume: true });
  assert.equal((await h.control.launchHelper(launchArgs(h, { fork: true }))).reason, 'fork_unavailable');
  assert.equal((await h.control.launchHelper(launchArgs(h, { fork: 'yes' }))).reason, 'invalid');
  h.service.featureFlags.subagent_context_fork = true;
  const { answer, work, entry } = await launchRunning(h, { fork: true });
  const { fork } = h.service.sessionStore.getSessionSummary(answer.helperSessionId).helper_meta;
  assert.ok(fork.rows >= 2);
  assert.equal((await h.control.launchHelper(launchArgs(h))).reason, 'launch_id_conflict', 'with and without a copy are two launches');
  reply(h, work, 'Three modules.');
  entry.complete();
  await waitFor(() => h.runtime.store.get(work.work_id).status === 'completed');
  const next = await h.control.resumeHelper({ sessionId: h.sessionId, helperSessionId: answer.helperSessionId, resumeId: 'resume_0001',
    text: 'And the tests?', mode: 'auto' });
  assert.equal(next.ok, true, JSON.stringify(next));
  const session = h.service.sessionStore.getSession(next.helperSessionId);
  assert.deepEqual(session.helper_meta.fork, fork);
  assert.equal(firstTaskRow(ownMessages(session)).content, 'Survey the modules');
  await waitFor(() => startOf(h, next.helperSessionId));
  assert.equal(startOf(h, next.helperSessionId).request.runtimeHelperFork, true);
});

test('a specialist that asks for a copy gets one, and is not offered where there is none', async (t) => {
  const h = await specialistChat(t, { recap: specialistText('context: fork') });
  h.service.featureFlags.subagent_context_fork = false;
  assert.equal(h.service.specialists.offered(h.project.id).some((row) => row.name === 'recap'), false);
  assert.equal((await h.control.launchHelper(launchArgs(h, { specialist: 'project.recap' }))).reason, 'specialist_copy');
  h.service.featureFlags.subagent_context_fork = true;
  assert.equal(h.service.specialists.offered(h.project.id).some((row) => row.name === 'recap'), true);
  const { answer } = await launchRunning(h, { specialist: 'project.recap' });
  assert.ok(h.service.sessionStore.getSessionSummary(answer.helperSessionId).helper_meta.fork);
  assert.equal(h.control.listHelpers({ sessionId: h.sessionId }).helpers.find((row) => row.helperSessionId === answer.helperSessionId).copiedChat, true);
});

test('helper meta keeps a valid copy mark and refuses any other', () => {
  const meta = (fork) => normalizeHelperMeta({ schema_version: 1, helper_id: `childwork_${'0'.repeat(64)}`, parent_session_id: 'chat',
    root_run_id: 'run', depth: 1, fork });
  assert.deepEqual(meta({ rows: 3, omitted: 0, extra: 1 }).fork, { rows: 3, omitted: 0 });
  assert.equal(Object.hasOwn(meta(null), 'fork'), false);
  for (const bad of [{ rows: -1, omitted: 0 }, { rows: 5000, omitted: 0 }, { rows: 1 }, { rows: 1, omitted: -1 }, 'x']) assert.equal(meta(bad), null);
});
