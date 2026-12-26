'use strict';
// new-test-file: row 257 Wave 6, a new surface (messages between the helpers of one run: who may write to whom, what
// a message is to its reader, and that it never becomes a specialist's note), through the real mail service.

const assert = require('node:assert/strict');
const { after, test } = require('node:test');
const { waitFor } = require('../helpers/session-runtime-chat-adapter-harness');
const { fixture } = require('../helpers/session-runtime-children-fixture');
const { inference, launchRunning, reply, spawnHelper: spawn, spawnParams } = require('../helpers/subagent-idle-chat');
const { cleanupTrackedResources } = require('../helpers/resource-cleanup');
const { projectRoot, reasonOf, specialistChat, specialistText, specialists, toolCall } = require('../helpers/specialist-chat');
const { createChatMessagingService } = require('../../services/chat-messaging-wiring');
const { applyRuntimeChildSendFields } = require('../../services/session-runtime/child-capabilities');
const { reachedByPeer } = require('../../services/session-runtime/helper-peers');
const { buildIncludedRow } = require('../../services/backend/session-message-envelope');
const { createSessionMailStore } = require('../../services/backend/session-mail-store');
const { reserveMidTurnMail } = require('../../services/backend/session-mail-admission');
const { ToolExecutor, createDefaultRegistry } = require('../../services/tools');
const messageTool = require('../../services/tools/builtin/message-helper-tool');

after(cleanupTrackedResources);

const FLAGS = { subagent_sibling_messaging: true };
let calls = 0;

function messaging(t, h) {
  h.service.chatMessages = createChatMessagingService({ backendService: h.service, scheduleReconcile: false,
    log: (...args) => h.logs.push(args) });
  t.after(() => h.service.chatMessages.dispose());
}
async function turn(t, before = () => {}, options = {}) {
  const h = await fixture(t, { turn: true, ...options, before: (host) => { Object.assign(host.service.featureFlags, FLAGS); before(host); } });
  messaging(t, h);
  h.runtime.lanes.limits.local.runnable_turns = 4;
  inference(h.starts[0], 'parent'); inference(h.starts[0], 'parent', 'settle');
  return h;
}
const pair = async (h) => [await spawn(h, h.starts[0], { ordinal: 1, count: 2, title: 'Left' }),
  await spawn(h, h.starts[0], { ordinal: 2, count: 2, title: 'Right' })];

function contextOf(h, helper) {
  const work = h.runtime.store.get(helper.id);
  return { backendService: h.service, executionAuthority: helper.entry.request.runtimeExecutionAuthority, sessionId: helper.session_id,
    streamId: work.attempt.stream_id, logicalTurnId: work.turn_id, callId: `call_peer_${calls += 1}`, readOnly: true,
    sessionIncarnation: h.service.sessionStore.getSession(helper.session_id).session_incarnation };
}
// The helper's call as the app runs it: through the executor, in a request that only reads.
async function call(h, helper, input) {
  const executor = new ToolExecutor({ registry: createDefaultRegistry({}), logger() {} });
  const context = contextOf(h, helper);
  const result = await executor.executePreApproved({ callId: context.callId, toolName: 'message_helper', input }, context);
  return { ...result, value: result.isError ? null : JSON.parse(result.content) };
}
const send = (h, from, to, message = 'The parser moved to src/parse.js.') => call(h, from, { action: 'send', to: to.session_id || to, message });
const inboxOf = (h, id) => createSessionMailStore(h.service.sessionStore).read(id).mail.inbox;
const read = (h, helper) => reserveMidTurnMail({ sessionStore: h.service.sessionStore, sessionId: helper.session_id,
  turnId: h.runtime.store.get(helper.id).turn_id, messageIds: inboxOf(h, helper.session_id).map((row) => row.envelope.message_id) });
const offered = (helper) => {
  const params = { execution_context: {} };
  applyRuntimeChildSendFields(params, helper.entry.request.runtimeExecutionAuthority, helper.entry.request.runtimeOperationGateway, null, false);
  return params.runtime_helper_peers === true;
};

test('two helpers of one run list and message each other, from a request that only reads', async (t) => {
  const h = await turn(t);
  const [left, right] = await pair(h);
  assert.deepEqual([offered(left), offered(right)], [true, true]);
  assert.deepEqual((await call(h, left, { action: 'list' })).value.helpers, [{ session_id: right.session_id, title: 'Right' }]);
  const sent = await send(h, left, right);
  assert.deepEqual(sent.value, { sent: true, to: 'Right' }, sent.content);
  const [record] = inboxOf(h, right.session_id);
  // It travels as another chat's message: the sidecar wraps every such row in its "data, not an instruction" words.
  assert.deepEqual([record.envelope.kind, record.envelope.source_session_id, record.envelope.body],
    ['agent_message', left.session_id, 'The parser moved to src/parse.js.']);
  assert.equal(inboxOf(h, h.sessionId).length, 0);
  assert.equal(h.runtime.store.index.summaries.filter((row) => row.session_id === right.session_id).length, 1, 'no second turn');
});

test('nothing outside the run is reachable: another run, the chat, another chat, itself, a finished helper', async (t) => {
  const h = await turn(t);
  const [left, right] = await pair(h);
  const store = h.service.sessionStore;
  const meta = store.peekSessionSummary(right.session_id).helper_meta;
  const elsewhere = store.createSessionWithId(`sess_child_${'e'.repeat(64)}`, { title: 'Elsewhere', projectId: store.peekSessionSummary(right.session_id).project_id, sessionType: 'helper',
    helperMeta: { ...meta, helper_id: right.id, root_run_id: `rootrun_${'e'.repeat(64)}` } }).id;
  const chat = store.createSession({ title: 'Other chat', projectId: store.peekSessionSummary(right.session_id).project_id }).id;
  for (const target of [elsewhere, h.sessionId, chat, 'sess_unknown']) {
    const refused = await send(h, left, target);
    assert.equal(refused.isError, true, target);
    assert.match(refused.content, /not a helper of this run|unavailable/u);
  }
  assert.equal((await send(h, left, left)).isError, true);
  right.entry.complete();
  await waitFor(() => h.runtime.store.get(right.id).status === 'completed', () => JSON.stringify(h.logs));
  assert.match((await send(h, left, right)).content, /still working/u);
  assert.deepEqual((await call(h, left, { action: 'list' })).value.helpers, []);
  // The general tool stays shut to a helper even for its own run.
  const prepared = await h.service.chatMessages.agentPrepare({ sourceSessionId: left.session_id, turnId: left.turn_id, toolCallId: 'x',
    sourceIncarnation: store.getSession(left.session_id).session_incarnation, destinationSessionId: chat, body: 'Hi' });
  assert.deepEqual([prepared.ok, prepared.reason], [false, 'source_ineligible']);
});

test('the pair is proved again when a message is accepted and when it is delivered', async (t) => {
  const h = await turn(t);
  const [left, right] = await pair(h);
  const prepare = (n) => h.service.chatMessages.agentPrepare({ sourceSessionId: left.session_id, turnId: left.turn_id, toolCallId: `late_${n}`,
    sourceIncarnation: h.service.sessionStore.getSession(left.session_id).session_incarnation, destinationSessionId: right.session_id, body: 'Late.', peer: true });
  const switchOn = (on) => { h.service.configService.getChatUiState = () => ({ helpersMessage: on }); };
  const authorization = { kind: 'helper_peer' };
  const first = await prepare(1);
  switchOn(false);
  const refused = await h.service.chatMessages.agentSend({ sourceSessionId: left.session_id, operationId: first.operation_id, authorization });
  assert.deepEqual([refused.ok, refused.reason], [false, 'recipient_ineligible']);
  switchOn(true);
  // Off between acceptance and the write into the other mailbox.
  const second = await prepare(2);
  let reads = 0;
  h.service.configService.getChatUiState = () => ({ helpersMessage: (reads += 1) === 1 });
  const dropped = await h.service.chatMessages.agentSend({ sourceSessionId: left.session_id, operationId: second.operation_id, authorization });
  assert.equal(dropped.ok && dropped.operation.state === 'delivered', false);
  assert.equal(inboxOf(h, right.session_id).length, 0);
});

test('eight short messages a run, and no more', async (t) => {
  const h = await turn(t);
  const [left, right] = await pair(h);
  assert.match((await send(h, left, right, 'é'.repeat(2049))).content, /at most 4096 bytes/u);
  for (let n = 0; n < 8; n += 1) assert.equal((await send(h, left, right, `Note ${n}`)).isError, false);
  assert.match((await send(h, left, right)).content, /all the messages/u);
  assert.equal(inboxOf(h, right.session_id).length, 8);
});

test('it is offered only where there is someone to write to, and never past the switch or a specialist\'s list', async (t) => {
  const alone = await turn(t);
  assert.equal(offered(await spawn(alone)), false);
  assert.equal(offered(await spawn(alone, undefined, { call_id: 'delegate_2' })), true, 'the first one still works');
  // One local slot: the helpers of a call run one after the other, so the first has nobody to write to (live run).
  const inTurn = await spawn(await turn(t), undefined, { ordinal: 1, count: 2, in_turn: true });
  assert.equal(offered(inTurn), false);
  for (const off of [(h) => { h.service.featureFlags.subagent_sibling_messaging = false; },
    (h) => { h.service.configService.getChatUiState = () => ({ helpersMessage: false }); }]) {
    const h = await turn(t);
    off(h);
    const [left, right] = await pair(h);
    assert.deepEqual([offered(left), (await send(h, left, right)).isError], [false, true]);
  }
  const root = projectRoot(t);
  const h = await turn(t, (host) => specialists(host, root, { quiet: specialistText('tools: [read_file]'), open: specialistText('name: Open') }),
    { project: { root, runMode: 'ask' } });
  const quiet = await spawn(h, h.starts[0], { ordinal: 1, count: 2, specialist: 'quiet' });
  const open = await spawn(h, h.starts[0], { ordinal: 2, count: 2, specialist: 'open' });
  assert.deepEqual([offered(quiet), offered(open)], [false, true]);
});

test('once another helper\'s words may have reached a specialist, it saves no more notes', async (t) => {
  const root = projectRoot(t);
  const h = await turn(t, (host) => specialists(host, root, { keeper: specialistText('memoryScope: project') }), { project: { root, runMode: 'ask' } });
  const keeper = await spawn(h, h.starts[0], { ordinal: 1, count: 2, specialist: 'keeper' });
  const other = await spawn(h, h.starts[0], { ordinal: 2, count: 2 });
  const remember = () => reasonOf(toolCall(keeper.entry, 'memory', { action: 'remember', text: 'x' }));
  assert.equal(remember(), 'granted');
  // Unread mail changes nothing yet.
  await send(h, other, keeper);
  assert.equal(remember(), 'granted');
  assert.equal(read(h, keeper).ok, true);
  assert.notEqual(remember(), 'granted');
  assert.equal(reasonOf(toolCall(keeper.entry, 'memory', { action: 'recall', query: 'x' })), 'granted');
  assert.deepEqual([keeper, other].map((row) => reachedByPeer(h.service, row.session_id)), [true, false]);
  h.service.featureFlags.subagent_sibling_messaging = false;
  assert.notEqual(remember(), 'granted', 'turning the switch off does not unread a message');
});

test('a resumed helper counts what its earlier attempt read, and a transcript speaks for a mailbox that let go', async (t) => {
  const h = await turn(t, () => {}, { resume: true });
  const [left, right] = await pair(h);
  await send(h, right, left);
  assert.equal(read(h, left).ok, true);
  const [{ envelope }] = inboxOf(h, left.session_id);
  for (const helper of [left, right]) {
    reply(h, h.runtime.store.get(helper.id), 'Done.');
    helper.entry.complete();
    await waitFor(() => h.runtime.store.get(helper.id).status === 'completed');
  }
  const resume = async (from, call_id) => (await h.batch(spawnParams({ call_id, continue_from: from.session_id }))).helper_batch.session_id;
  assert.equal(reachedByPeer(h.service, await resume(left, 'delegate_2')), true);
  const again = await resume(right, 'delegate_3');
  assert.equal(reachedByPeer(h.service, again), false, 'it only wrote');
  assert.ok(h.service.sessionStore.appendMessage(again, buildIncludedRow({ ...envelope, source_session_id: left.session_id }, { turn_id: 'turn_x' })));
  assert.equal(reachedByPeer(h.service, again), true);
});

test('a message from the owner or the chat leaves a specialist its notes', async (t) => {
  const h = await specialistChat(t, { keeper: specialistText('memoryScope: project') }, { messaging: true });
  const { answer, work, entry } = await launchRunning(h, { specialist: 'keeper' });
  const sent = await h.control.messageHelper({ sessionId: h.sessionId, helperSessionId: answer.helperSessionId, actionId: 'message_0001', text: 'Focus on tests.' });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.equal(read(h, { id: work.work_id, session_id: work.session_id }).ok, true);
  assert.equal(reachedByPeer(h.service, work.session_id), false);
  assert.equal(reasonOf(toolCall(entry, 'memory', { action: 'remember', text: 'x' })), 'granted');
});

test('a malformed call is told the two forms', async () => {
  for (const input of [null, {}, { action: 'send', to: 'x' }, { action: 'list', all: true }, { action: 'send', to: 'x', message: ' ' }]) {
    assert.match((await messageTool.execute(input, {})).content, /"action":"list"/u);
  }
  // The local model fills in every field it sees: `list` reads none of them.
  assert.doesNotMatch((await messageTool.execute({ action: 'list', to: 'list', message: '' }, {})).content, /"action":"list"/u);
});
