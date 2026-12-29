'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { RuntimeLaneAdmission, captureRuntimeRoute } = require('../../services/session-runtime/lanes');
const { requestRuntimeInference } = require('../../services/backend/backend-runtime-inference');
const { beginRuntimeInferenceInitialization, completeRuntimeInferenceInitialization } = require('../../services/session-runtime/inference-protocol');

function fixture() {
  const calls = [];
  const client = { process: {}, runtimeOperationHandlers: new Map(), async request(method, params, options) {
    calls.push({ method, params, options });
    const context = params.inference_context;
    const handler = client.runtimeOperationHandlers.get(context.request_id);
    const base = { api_version: '2026-10-15', schema_version: 1, kind: 'inference',
      request_id: context.request_id, session_id: context.session_id,
      authority_revision: context.authority_revision, operation_id: 'inference_1' };
    assert.equal(handler({ ...base, phase: 'admit', engine_type: context.engine_type }).status, 'granted');
    if (client.run) await client.run({ handler, base });
    else handler({ ...base, phase: 'settle', status: 'succeeded', cleanup: 'confirmed',
      consumption: 'unknown', charge_consumption: true });
    return { message: 'done' };
  } };
  const token = beginRuntimeInferenceInitialization(client);
  completeRuntimeInferenceInitialization(client, token, { runtime_inference_admission_version: 1 });
  const scheduler = { closing: false, beginClosing() { this.closing = true; } };
  const service = { currentEngineType: 'mock', configService: { getState: () => ({}) },
    sidecarClient: client, featureFlags: { session_runtime: false },
    sessionRuntime: { lanes: new RuntimeLaneAdmission(), scheduler }, _emitServiceLog() {} };
  const request = method => requestRuntimeInference(service, method || 'commit.generate_message', { diff: 'user diff' });
  return { service, client, calls, request };
}

test('auxiliary requests reserve capacity before dispatch and carry no project authority', async () => {
  const setup = fixture();
  assert.deepEqual(await setup.request(), { message: 'done' });
  const context = setup.calls[0].params.inference_context;
  assert.deepEqual(Object.keys(context).sort(), ['authority_revision', 'engine_type', 'request_id', 'schema_version', 'session_id']);
  assert.equal(context.session_id, null);
  assert.equal(context.engine_type, 'mock');
  assert.equal(setup.calls[0].options.requestKey, context.request_id);
  assert.equal(setup.service.sessionRuntime.lanes.snapshot().active_leases, 0);
  assert.equal(setup.client.runtimeOperationHandlers.size, 0);
  // The removed inline-completion method is not an auxiliary method any more.
  await assert.rejects(setup.request('inline.complete'), /runtime_auxiliary_method_invalid/);
});

test('busy auxiliary inference allocates no second sidecar request', async () => {
  const setup = fixture();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  setup.client.run = async ({ handler, base }) => {
    await gate;
    handler({ ...base, phase: 'settle', status: 'succeeded', cleanup: 'confirmed',
      consumption: 'unknown', charge_consumption: true });
  };
  const first = setup.request();
  await assert.rejects(setup.request(), error => error.code === 'CMP-RUNTIME-0001' && error.reason === 'lane_capacity');
  assert.equal(setup.calls.length, 1);
  release();
  await first;
});

test('refuses admission once the runtime is closing', async () => {
  const setup = fixture();
  setup.service.sessionRuntime.scheduler.beginClosing();
  await assert.rejects(setup.request(), error => error.code === 'CMP-RUNTIME-0001'
    && error.reason === 'runtime_closing');
  assert.equal(setup.service.sessionRuntime.lanes.snapshot().active_leases, 0);
  assert.equal(setup.calls.length, 0);
});

test('uncertain auxiliary producer remains charged after RPC return until exact late cleanup', async () => {
  const setup = fixture();
  let retained;
  setup.client.run = async value => { retained = value; };
  await setup.request();
  assert.equal(setup.service.sessionRuntime.lanes.snapshot().quarantined, 1);
  await assert.rejects(setup.request(), error => error.reason === 'lane_capacity');
  const { handler, base } = retained;
  assert.equal(handler({ ...base, phase: 'settle', status: 'cancelled', cleanup: 'confirmed',
    consumption: 'unknown', charge_consumption: true }).status, 'settled');
  assert.equal(setup.service.sessionRuntime.lanes.snapshot().quarantined, 0);
  setup.client.run = null;
  await setup.request();
});

test('missing negotiated protocol fails before allocating a worker or lease', async () => {
  const setup = fixture();
  beginRuntimeInferenceInitialization(setup.client);
  await assert.rejects(setup.request(), error => error.reason === 'runtime_inference_protocol_required');
  assert.equal(setup.calls.length, 0);
  assert.equal(setup.service.sessionRuntime.lanes.snapshot().active_leases, 0);
});

test('same-process initialization invalidates admission between auxiliary attempts', async () => {
  const setup = fixture();
  setup.client.run = async ({ handler, base }) => {
    handler({ ...base, phase: 'settle', status: 'failed', cleanup: 'confirmed',
      consumption: 'unknown', charge_consumption: true });
    const token = beginRuntimeInferenceInitialization(setup.client);
    for (const acknowledge of [false, true]) {
      if (acknowledge) completeRuntimeInferenceInitialization(setup.client, token, {});
      const result = handler({ ...base, operation_id: `retry_${acknowledge}`,
        phase: 'admit', engine_type: 'mock' });
      assert.equal(result.status, 'rejected');
      assert.equal(result.reason, 'inference_authority_stale');
      assert.equal(setup.service.sessionRuntime.lanes.snapshot().active_leases, 0);
    }
  };
  await assert.rejects(setup.request(), error => error.reason === 'runtime_inference_protocol_required');
  assert.equal(setup.client.runtimeOperationHandlers.size, 0);
});

// Row 289: an explanation reads one chat's text while that chat's own turn holds its lease.
function explainFixture(chat, parent = {}) {
  const setup = fixture();
  Object.assign(setup.service, { featureFlags: { session_offline_lockdown: true }, sessionStore: { peekSessionSummary: id => [chat, parent].find(entry => entry.id === id) || null } });
  setup.explain = options => requestRuntimeInference(setup.service, 'approval.explain', { packet: {} }, { usageSessionId: chat.id, ...options });
  return setup;
}

test('an explanation must name its chat, and a chat that is gone sends nothing', async () => {
  const setup = explainFixture({ id: 'chat_1' });
  assert.deepEqual(await setup.explain(), { message: 'done' });
  assert.equal(setup.calls[0].params.inference_context.session_id, null);
  await assert.rejects(setup.explain({ usageSessionId: '' }), /runtime_auxiliary_scope_invalid/);
  await assert.rejects(setup.explain({ usageSessionId: 'gone' }), error => error.reason === 'runtime_session_unavailable');
  assert.equal(setup.calls.length, 1);
});

test('a locked chat is explained by a model on this PC only, also when the lock goes on after the request was sent', async () => {
  const chat = { id: 'chat_1', lockdown: true };
  const setup = explainFixture(chat);
  const engine = (type, url, { service } = setup) => Object.assign(service, { currentEngineType: type, currentModel: 'some-model',
    configService: { getState: () => ({ openAiCompatibleApiUrl: url, localEngines: { openaiCompatible: { apiUrl: url } } }) } });
  engine('ollama', '');
  assert.deepEqual(await setup.explain(), { message: 'done' });
  engine('openai-compatible', 'https://models.example.com/v1');
  await assert.rejects(setup.explain(), error => error.reason === 'lockdown_remote_engine');
  assert.equal(setup.calls.length, 1, 'nothing left this PC');
  // A helper's chat follows the chat it works for.
  const parent = { id: 'parent', lockdown: true };
  const helper = explainFixture({ id: 'chat_1', helper_meta: { parent_session_id: 'parent' } }, parent);
  engine('openai-compatible', 'https://models.example.com/v1', helper);
  await assert.rejects(helper.explain(), error => error.reason === 'lockdown_remote_engine');
  assert.equal(helper.calls.length, 0);
  chat.lockdown = false;
  setup.client.run = async ({ handler, base }) => {
    chat.lockdown = true;
    handler({ ...base, phase: 'settle', status: 'succeeded', cleanup: 'confirmed', consumption: 'unknown', charge_consumption: true });
    assert.equal(handler({ ...base, operation_id: 'inference_2', phase: 'admit', engine_type: 'openai-compatible' }).status, 'rejected');
  };
  await assert.rejects(setup.explain(), error => error.reason === 'lockdown_remote_engine');
});

test('a chat that goes first can explain its own request; a side request that names no chat still waits', async () => {
  const setup = explainFixture({ id: 'chat_1' });
  const { lanes } = setup.service.sessionRuntime;
  const route = captureRuntimeRoute({ engine_type: 'ollama', provider_id: 'ollama', configuration_revision: 'r1', requires_gpu: true, resource_class: 'local' });
  Object.assign(setup.service, { currentEngineType: 'ollama', currentModel: 'some-model' });
  lanes.tryAcquireTurn({ sessionId: 'chat_1', route });
  lanes.setFirstSession('chat_1');
  lanes.release(lanes.tryAcquireInference({ ownerId: 'turn', route, sessionId: 'chat_1' }).lease, { producerSettled: true });
  await assert.rejects(setup.request(), error => error.reason === 'lane_capacity');
  assert.deepEqual(await setup.explain(), { message: 'done' });
});
