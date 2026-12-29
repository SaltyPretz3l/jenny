'use strict';
// new-test-file: "Explain this" on a waiting permission request is a new surface (row 289)
const test = require('node:test');
const assert = require('node:assert/strict');

const { ApprovalExplainService } = require('../services/approval-explain-service');
const { captureRuntimeRoute, RuntimeLaneAdmission } = require('../services/session-runtime/lanes');
const { beginRuntimeInferenceInitialization, completeRuntimeInferenceInitialization } = require('../services/session-runtime/inference-protocol');
const { preemptAuxiliaryInference } = require('../services/backend/auxiliary-preemption');
const { answerParkedApproval, parkToolApproval } = require('../services/backend/parked-approval-service');
const {
  SESSION, STREAM, TURN, INPUT, settle, createService, storeRecord, ask, offerPause, seedAskedRow, resolvedEvent,
} = require('./helpers/parked-approval-fixture');

const MODEL = 'muse-glimmer-1.5';
const ANSWER = { status: 'ok', explanation: { does: 'Writes a note.', affects: 'One file.', if_allowed: 'The file is replaced.' }, request_truncated: false };
const route = captureRuntimeRoute({ engine_type: 'ollama', provider_id: 'ollama', configuration_revision: 'r1', requires_gpu: true, resource_class: 'local' });

// The approval fixture's service, with the real lanes, the real side-request path and a sidecar that answers on demand.
function setup(t, { answer = ANSWER, hold = false, ...overrides } = {}) {
  const service = createService(t);
  const calls = [];
  const cancels = [];
  const releases = [];
  const client = {
    process: {}, runtimeOperationHandlers: new Map(),
    _sendBestEffortChatCancel(value) { cancels.push(value); },
    async request(method, params, options) {
      calls.push({ method, params, options });
      const context = params.inference_context;
      const handler = client.runtimeOperationHandlers.get(context.request_id);
      const base = { api_version: '2026-10-15', schema_version: 1, kind: 'inference', request_id: context.request_id,
        session_id: context.session_id, authority_revision: context.authority_revision, operation_id: 'inference_1' };
      assert.equal(handler({ ...base, phase: 'admit', engine_type: context.engine_type }).status, 'granted');
      if (hold) await new Promise(resolve => releases.push(resolve));
      const cancelled = cancels.some(entry => entry.requestId === context.request_id);
      handler({ ...base, phase: 'settle', status: cancelled ? 'cancelled' : 'succeeded', cleanup: 'confirmed', consumption: 'unknown', charge_consumption: true });
      if (cancelled) throw Object.assign(new Error('cancelled'), { rpc: { data: { reason: 'auxiliary_cancelled' } } });
      return answer;
    },
  };
  completeRuntimeInferenceInitialization(client, beginRuntimeInferenceInitialization(client), { runtime_inference_admission_version: 1 });
  service.sessionRuntime.lanes = new RuntimeLaneAdmission();
  service.sessionRuntime.scheduler.closing = false;
  service.chats = { [SESSION]: { id: SESSION, preferred_model: MODEL } };
  service.sessionStore.peekSessionSummary = id => service.chats[id] || null;
  Object.assign(service, { currentEngineType: 'ollama', currentModel: MODEL, sidecarClient: client, activeStreams: new Map([[STREAM, {}]]),
    configService: { getState: () => ({}) }, sidecarManager: { getStatus: () => ({ phase: 'ready' }) },
    offlineIntelligenceService: { getMode: () => 'standard' } }, overrides);
  service.messages.push({ id: 'u0', role: 'user', content: 'An older ask', turn_id: 'turn_0' },
    { id: 'u1', role: 'user', content: 'Tidy my notes', turn_id: TURN });
  const logs = [];
  service.approvalExplainService = new ApprovalExplainService({ backendService: service, logger: (...entry) => logs.push(entry) });
  return { service, explain: service.approvalExplainService, calls, cancels, releases, logs, lanes: service.sessionRuntime.lanes };
}

async function waitingCard(service, options) {
  const card = ask(service, options);
  await settle();
  const [ref] = [...service.pendingToolApprovals.keys()].slice(-1);
  return { ...card, ref };
}
const finishAll = async (releases) => { for (let i = 0; i < 5; i += 1) { releases.splice(0).forEach(release => release()); await settle(); } };

test('a waiting request is explained while its reply is still active, and nothing is written to the chat', async (t) => {
  const { service, explain, calls, logs, lanes } = setup(t);
  const card = await waitingCard(service);
  const before = structuredClone({ messages: service.messages, events: service.events, emitted: service.emitted, turn: card.turnEvents });
  assert.deepEqual(await explain.explain(card.ref), { ok: true, explanation: ANSWER.explanation, model: MODEL, provider: '', local: true, request_truncated: false });
  assert.deepEqual({ messages: service.messages, events: service.events, emitted: service.emitted, turn: card.turnEvents }, before);
  assert.equal(calls[0].method, 'approval.explain');
  assert.equal(calls[0].params.inference_context.session_id, null, 'the wire names no chat');
  assert.equal(card.settled(), undefined, 'the request still waits');
  assert.equal(lanes.snapshot().active_leases, 0);
  assert.doesNotMatch(JSON.stringify([logs, service.logs]), /Three lines|Writes a note|Tidy my notes/);
  card.controller.abort();
  await card.promise;
});

test('it answers busy while another model call runs, and names a helper as one', async (t) => {
  const { service, explain, calls, lanes } = setup(t);
  const card = await waitingCard(service);
  service.chats.other = { id: 'other' };
  service.chats.helper = { id: 'helper', session_type: 'helper', helper_meta: { parent_session_id: 'other' } };
  // The waiting chat's own request is a helper inside its turn.
  for (const [sessionId, holder] of [['other', 'chat'], ['helper', 'helper'], [SESSION, 'helper']]) {
    const { lease } = lanes.tryAcquireInference({ ownerId: `turn_${sessionId}`, route, sessionId });
    const busy = { ok: false, reason: 'model_busy', holder };
    assert.deepEqual(await explain.explain(card.ref), busy);
    assert.deepEqual(explain.status(card.ref), busy);
    lanes.release(lease, { producerSettled: true });
    assert.deepEqual(explain.status(card.ref), { ok: true });
  }
  assert.equal(calls.length, 0);
  card.controller.abort();
  await card.promise;
});

test('every way a request can end cancels its explanation, changes nothing about the answer and frees the model', async (t) => {
  const ways = {
    allow: [service => [...service.pendingToolApprovals.values()][0].resolve(true, 'approved', '', null, 'once'), true],
    deny: [service => [...service.pendingToolApprovals.values()][0].resolve(false, 'denied'), false],
    timeout: [service => [...service.pendingToolApprovals.values()][0].resolve(false, 'timeout'), false],
    stop: [(_service, card) => card.controller.abort(), false],
  };
  for (const [name, [end, outcome]] of Object.entries(ways)) {
    const plain = createService(t);
    const reference = await waitingCard(plain);
    end(plain, reference);
    await reference.promise;

    const { service, explain, cancels, releases, lanes } = setup(t, { hold: true });
    const card = await waitingCard(service);
    const explaining = explain.explain(card.ref);
    await settle();
    assert.equal(lanes.tryAcquireInference({ ownerId: 'reply', route, sessionId: SESSION }).status, 'waiting');
    end(service, card);
    assert.equal(await card.promise, outcome, `${name}: answered before the explanation has stopped`);
    assert.deepEqual(resolvedEvent(card.turnEvents).payload, resolvedEvent(reference.turnEvents).payload, name);
    assert.deepEqual(await explaining, { ok: false, reason: 'cancelled' }, name);
    assert.equal(cancels.length, 1, name);
    await finishAll(releases);
    assert.equal(lanes.tryAcquireInference({ ownerId: 'reply', route, sessionId: SESSION }).status, 'granted', name);
  }
});

test('moving to the long wait cancels it, and answering the stored request cancels a new one', async (t) => {
  const { service, explain, cancels, releases } = setup(t, { hold: true });
  service.runtime.run();
  const controller = offerPause(service);
  const card = await waitingCard(service, { controller, decision: true });
  const live = explain.explain(card.ref);
  await settle();
  const stored = await parkToolApproval(service, card.ref, { trigger: 'timeout' });
  assert.equal(stored.ok, true, JSON.stringify(stored));
  assert.deepEqual(await live, { ok: false, reason: 'cancelled' });
  await finishAll(releases);
  service.activeStreams.clear();
  const again = explain.explain(stored.parked.parked_id);
  await settle();
  assert.equal(cancels.length, 1);
  assert.equal((await answerParkedApproval(service, { parked_id: stored.parked.parked_id, decision: 'approve' })).ok, true);
  assert.deepEqual(await again, { ok: false, reason: 'cancelled' });
  assert.equal(cancels.length, 2);
  await finishAll(releases);
});

test('a press right after Stop waits for the first to let go instead of answering busy', async (t) => {
  const { service, explain, calls, releases } = setup(t, { hold: true });
  const card = await waitingCard(service);
  const first = explain.explain(card.ref);
  await settle();
  explain.cancel(card.ref);
  const second = explain.explain(card.ref);
  await settle();
  assert.equal(calls.length, 1);
  await finishAll(releases);
  assert.equal((await first).reason, 'cancelled');
  assert.equal((await second).ok, true);
  assert.equal(calls.length, 2);
  card.controller.abort();
  await card.promise;
});

test('an explanation still queued when a reply takes the model back does not start', async (t) => {
  for (const giveWay of ['answer', 'message']) {
    const { service, explain, calls, releases } = setup(t, { hold: true });
    const first = await waitingCard(service);
    const second = await waitingCard(service, { callId: 'call_2' });
    const writing = explain.explain(first.ref);
    const queued = explain.explain(second.ref);
    await settle();
    if (giveWay === 'answer') service.pendingToolApprovals.get(first.ref).resolve(true, 'approved', '', null, 'once');
    else void preemptAuxiliaryInference(service);
    await finishAll(releases);
    assert.deepEqual([(await writing).reason, (await queued).reason], [giveWay === 'answer' ? 'cancelled' : 'preempted', 'preempted']);
    assert.equal(calls.length, 1, giveWay);
    const retry = explain.explain(second.ref);
    await finishAll(releases);
    assert.equal((await retry).ok, true, 'a new press works');
    first.controller.abort();
    second.controller.abort();
  }
});

test('while another chat goes first, the link stays greyed between its requests', async (t) => {
  const { service, explain, lanes } = setup(t);
  const card = await waitingCard(service);
  service.chats.other = { id: 'other' };
  lanes.tryAcquireTurn({ sessionId: 'other', route });
  lanes.setFirstSession('other');
  const busy = { ok: false, reason: 'model_busy', holder: 'chat' };
  assert.deepEqual([await explain.explain(card.ref), explain.status(card.ref)], [busy, busy]);
  lanes.clearFirstSession('other');
  assert.deepEqual(explain.status(card.ref), { ok: true });
  card.controller.abort();
  await card.promise;
});

test('it reads the request, the last message and the last steps of the same turn, and nothing else', async (t) => {
  const { service, explain, calls } = setup(t);
  const step = (id, turn, result) => service.messages.push(
    { id: `use-${id}`, role: 'assistant', kind: 'tool_use', turn_id: turn, tool_call: { call_id: id, tool_name: 'read_file', status: 'completed', input: { path: `${id}.md` } } },
    { id: `res-${id}`, role: 'tool', kind: 'tool_result', turn_id: turn, content: result, tool_result: { call_id: id, tool_name: 'read_file', summary: result } });
  service.messages.push({ id: 'a0', role: 'assistant', content: 'EARLIER REPLY', turn_id: 'turn_0' });
  step('old', 'turn_0', 'OLD RESULT');
  for (let i = 1; i <= 8; i += 1) step(`s${i}`, TURN, `result ${i}`);
  const card = await waitingCard(service, { input: { ...INPUT, purpose: 'Save the summary' } });
  assert.equal((await explain.explain(card.ref)).ok, true);
  const { packet } = calls[0].params;
  assert.deepEqual(Object.keys(packet).sort(), ['arguments', 'consequence', 'last_message', 'purpose', 'scope', 'steps', 'tool']);
  assert.equal(packet.tool, 'write_file');
  assert.equal(packet.purpose, 'Save the summary');
  assert.match(packet.arguments, /Three lines\./);
  assert.equal(packet.last_message, 'Tidy my notes');
  assert.deepEqual(packet.steps.map(entry => JSON.parse(entry.arguments).path), ['s3.md', 's4.md', 's5.md', 's6.md', 's7.md', 's8.md']);
  assert.match(packet.steps[5].result, /result 8/);
  assert.doesNotMatch(JSON.stringify(packet), /OLD RESULT|EARLIER REPLY|An older ask/);
  // Only what the person typed: not a prompt the app wrote, nor the brief a helper was given.
  service.messages.push({ id: 'u2', role: 'user', content: 'APP PROMPT', turn_id: TURN, application_turn: 'wake' });
  await explain.explain(card.ref);
  assert.equal(calls[1].params.packet.last_message, 'Tidy my notes');
  service.chats[SESSION].session_type = 'helper';
  await explain.explain(card.ref);
  assert.equal(calls[2].params.packet.last_message, '');
  card.controller.abort();
  await card.promise;
});

test('both facts on the card are sent, so a delete that can be restored is not called permanent', async (t) => {
  const { service, explain, calls } = setup(t);
  const card = await waitingCard(service);
  Object.assign(service.pendingToolApprovals.get(card.ref), { policyConsequence: 'Deletes dist', reason: 'Moves dist into the trash; move_file can restore it.' });
  await explain.explain(card.ref);
  assert.equal(calls[0].params.packet.consequence, 'Deletes dist Moves dist into the trash; move_file can restore it.');
  card.controller.abort();
  await card.promise;
});

test('the contents of a sensitive file are never sent', async (t) => {
  const { service, explain, calls } = setup(t);
  const card = await waitingCard(service, { input: { path: '.env', content: 'TOKEN=hunter2' } });
  assert.equal((await explain.explain(card.ref)).ok, true);
  assert.doesNotMatch(JSON.stringify(calls), /hunter2/);
  assert.match(calls[0].params.packet.arguments, /contents hidden/);
  card.controller.abort();
  await card.promise;
});

test('a stored request is explained by its own loaded model only, and only while its call is unchanged', async (t) => {
  const { service, explain, calls } = setup(t);
  service.activeStreams.clear();
  seedAskedRow(service);
  const { parked_id: ref } = storeRecord(service);
  assert.equal((await explain.explain(ref)).ok, true);
  service.chats[SESSION].preferred_model = 'another-model';
  assert.deepEqual(await explain.explain(ref), { ok: false, reason: 'model_not_loaded' });
  // Force local changes nothing about whose model it is.
  service.offlineIntelligenceService = { getMode: () => 'local_only' };
  assert.deepEqual(await explain.explain(ref), { ok: false, reason: 'model_not_loaded' });
  service.chats[SESSION].preferred_model = 'gpt-luna';
  service._modelEngineHints = new Map([['gpt-luna', 'chatgpt']]);
  assert.deepEqual(await explain.explain(ref), { ok: false, reason: 'force_local_blocked' });
  service.chats[SESSION].preferred_model = MODEL;
  service.messages.find(message => message.id === 'tool-use-call_1').tool_call.input = { ...INPUT, content: 'Changed.' };
  assert.deepEqual(await explain.explain(ref), { ok: false, reason: 'request_gone' });
  assert.equal(calls.length, 1);
});

test('a chat on the second model is explained by that model, or not at all once it holds another', async (t) => {
  const { service, explain } = setup(t);
  const sent = [];
  explain._requestInference = async (_service, _method, _params, options) => { sent.push(options); return ANSWER; };
  service.activeStreams.set(STREAM, { stackSlot: 'second', turnView: Object.assign(Object.create(service), { currentEngineType: 'chatgpt', currentModel: 'gpt-luna' }) });
  const card = await waitingCard(service);
  assert.deepEqual(await explain.explain(card.ref), { ok: false, reason: 'model_not_loaded' });
  assert.equal(sent.length, 0, 'never the loaded local model instead');
  card.controller.abort();
  await card.promise;
});

test('locked chats, Force local and team models refuse before anything is sent', async (t) => {
  const cloud = { currentEngineType: 'chatgpt', currentModel: 'gpt-luna' };
  const cases = [
    ['chat_locked', { ...cloud, featureFlags: { session_offline_lockdown: true } }, (service) => { service.chats[SESSION].lockdown = true; }],
    ['chat_locked', { ...cloud, featureFlags: { session_offline_lockdown: true } }, (service) => {
      service.chats.parent = { id: 'parent', lockdown: true };
      service.chats[SESSION].helper_meta = { parent_session_id: 'parent' };
    }],
    ['force_local_blocked', { ...cloud, offlineIntelligenceService: { getMode: () => 'local_only' } }],
    ['team_model_active', { currentEngineType: 'openai-compatible', _teamEngineSelection: { teamId: 'x' } }],
    ['model_not_loaded', { currentModel: '' }],
    ['model_not_loaded', { sidecarManager: { getStatus: () => ({ phase: 'starting' }) } }],
    ['feature_disabled', { featureFlags: { approval_explain: false } }],
    ['feature_disabled', { hostMode: 'server' }],
  ];
  for (const [reason, overrides, arrange] of cases) {
    const { service, explain, calls } = setup(t, overrides);
    arrange?.(service);
    const card = await waitingCard(service);
    assert.deepEqual(await explain.explain(card.ref), { ok: false, reason });
    assert.deepEqual(explain.status(card.ref), { ok: false, reason });
    assert.equal(calls.length, 0);
    card.controller.abort();
    await card.promise;
  }
});

test('a lost request, a bad reply and a preempted one each say so; a disposed service starts nothing', async (t) => {
  const { service, explain } = setup(t, { answer: { status: 'error', reason: 'explanation_invalid' } });
  const card = await waitingCard(service);
  assert.deepEqual(await explain.explain('no-such-request'), { ok: false, reason: 'request_gone' });
  assert.deepEqual(await explain.explain(undefined), { ok: false, reason: 'request_gone' });
  assert.deepEqual(await explain.explain(card.ref), { ok: false, reason: 'generation_failed' });
  explain._requestInference = async () => { throw Object.assign(new Error('x'), { reason: 'auxiliary_preempted' }); };
  assert.deepEqual(await explain.explain(card.ref), { ok: false, reason: 'preempted' });
  explain.dispose();
  assert.deepEqual(await explain.explain(card.ref), { ok: false, reason: 'feature_disabled' });
  card.controller.abort();
  await card.promise;
});
