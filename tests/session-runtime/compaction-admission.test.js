'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { compactContextNow } = require('../../services/backend/backend-chat-stream');
const { requestRuntimeInference } = require('../../services/backend/backend-runtime-inference');
const { SessionExecutionAuthority } = require('../../services/backend/session-execution-authority');
const { RuntimeLaneAdmission } = require('../../services/session-runtime/lanes');
const { beginRuntimeInferenceInitialization, completeRuntimeInferenceInitialization } = require('../../services/session-runtime/inference-protocol');

function fixture() {
  let rootRevision = 0;
  const messages = [{ id: 'user_1', role: 'user', content: 'A long original request.' },
    { id: 'assistant_1', role: 'assistant', content: 'A detailed original answer.' }];
  const session = { id: 'session_1', session_incarnation: 'incarnation_1',
    created_at: '2026-09-09T00:00:00Z', messages };
  const calls = [];
  const writes = [];
  const lanes = new RuntimeLaneAdmission();
  const client = { process: {}, runtimeOperationHandlers: new Map(), async request(method, params, options) {
    calls.push({ method, params, options });
    const context = params.inference_context;
    const handler = client.runtimeOperationHandlers.get(context.request_id);
    const base = { api_version: '2026-10-15', schema_version: 1, kind: 'inference',
      request_id: context.request_id, session_id: context.session_id,
      authority_revision: context.authority_revision, operation_id: 'compact_inference_1' };
    assert.equal(handler({ ...base, phase: 'admit', engine_type: context.engine_type }).status, 'granted');
    const settle = () => handler({ ...base, phase: 'settle', status: 'succeeded',
      cleanup: 'confirmed', consumption: 'unknown', charge_consumption: true });
    if (client.run) await client.run({ handler, base, settle });
    else settle();
    return { status: 'ok', compacted: true, strategy: 'full', tokens_before: 1000,
      tokens_after: 100, messages: [{ role: 'system', content: 'Summary of the original request and answer.' }] };
  } };
  completeRuntimeInferenceInitialization(client, beginRuntimeInferenceInitialization(client), {
    runtime_inference_admission_version: 1,
  });
  const service = { currentEngineType: 'mock', featureFlags: { session_runtime: false },
    configService: { getState: () => ({}) }, sidecarClient: client, activeStreams: new Map(),
    sidecarManager: { getStatus: () => ({ phase: 'ready' }) }, _emitServiceLog() {},
    sessionRuntime: { lanes }, sessionStore: {
      getSession: () => session, getSessionMessages: () => messages, getActiveTurn: () => null,
      setCompactionSnapshot(id, snapshot) {
        assert.equal(id, session.id);
        assert.equal(lanes.snapshot().lanes[0].turns, 1);
        writes.push(snapshot);
        return true;
      },
    } };
  service.sessionExecutionAuthority = new SessionExecutionAuthority({
    projectAuthority: {
      captureSession: () => ({ project_id: 'general', root_path: null, root_id: null,
        root_revision: rootRevision, device_id: null, inode: null }),
      requireCurrent: authority => {
        assert.equal(authority.root_revision, rootRevision);
        return authority;
      },
    },
    permissionStore: { getSnapshot: () => ({ version: 3, legacy_policies: {}, rules: [] }) },
    knowledgeService: { getSidecarConfig: () => ({}) }, resolveProjectWorkspaceServices: () => ({}),
  });
  return { service, session, client, lanes, calls, writes,
    changeRoot: () => { rootRevision += 1; }, compact: () => compactContextNow(service, session.id) };
}

test('manual compaction uses fresh captured inference authority and persists while the session lane is held', async () => {
  const setup = fixture();
  const result = await setup.compact();
  assert.equal(result.snapshot_persisted, true);
  assert.equal(setup.writes.length, 1);
  const { params, options } = setup.calls[0];
  assert.equal(params.inference_context.session_id, setup.session.id);
  assert.equal(params.inference_context.request_id, params.request_id);
  assert.equal(options.requestKey, params.request_id);
  assert.notEqual(params.request_id, setup.session.id);
  assert.equal(params.execution_context, undefined);
  assert.equal(setup.lanes.snapshot().active_leases, 0);
});

test('background work that holds the only lane gives way to a compaction', async () => {
  const setup = fixture();
  const { service, client } = setup;
  let release;
  client.run = () => new Promise((_resolve, reject) => { release = reject; });
  client._sendBestEffortChatCancel = ({ requestId }) => {
    const { handler, base, settle } = client.held;
    assert.equal(base.request_id, requestId);
    client.run = null;
    settle(handler, base);
    release(Object.assign(new Error('cancelled'), { rpc: { data: { reason: 'auxiliary_cancelled' } } }));
  };
  const hold = client.run;
  client.run = held => { client.held = held; return hold(); };
  const background = requestRuntimeInference(service, 'suggestions.generate', { context: 'x' }, { preemptible: true })
    .catch(error => error);
  await new Promise(setImmediate);
  assert.equal((await setup.compact()).snapshot_persisted, true);
  assert.equal((await background).reason, 'auxiliary_preempted');
});

test('row 212: a cloud chat is compacted by its own model, beside the loaded local one', async () => {
  const setup = fixture();
  const { service, session, client } = setup;
  Object.assign(service, { currentEngineType: 'ollama', currentModel: 'local-a', featureFlags: { two_model_streaming: true },
    options: { userDataPath: require('node:os').tmpdir() },
    _resolveModel: async () => assert.fail('the loaded model was switched'),
    chatgptAuthService: { hasCredential: () => true, getCredentialEpoch: () => 1, getAccessToken: async () => 't', getCachedAccessToken: () => 't' } });
  Object.assign(session, { preferred_model: 'gpt-5.6' });
  service.sidecarManager.process = client.process;
  let loads = 0;
  Object.assign(client, { connected: true, modelsUnload: async () => ({}),
    initializeSecondStack: async ({ config }) => { loads += 1; return { active_engine: config.engine_type, active_model: config.model }; } });
  assert.equal((await setup.compact()).snapshot_persisted, true);
  const { params } = setup.calls[0];
  assert.deepEqual([loads, params.stack_slot, params.inference_context.engine_type], [1, 'second', 'chatgpt']);
  assert.equal(service.currentModel, 'local-a');
  const token = beginRuntimeInferenceInitialization(client); // the local model reloads: this request is not on it
  assert.equal((await setup.compact()).snapshot_persisted, true);
  completeRuntimeInferenceInitialization(client, token, { runtime_inference_admission_version: 1 });
  const request = client.request;
  client.request = async () => { throw Object.assign(new Error('empty'), { rpc: { data: { reason: 'stack_slot_not_ready' } } }); };
  assert.notEqual((await setup.compact()).snapshot_persisted, true);
  client.request = request;
  assert.equal((await setup.compact()).snapshot_persisted, true, 'the emptied stack is loaded again on the next try');
  assert.deepEqual([loads, setup.calls.length], [2, 3]);
  service.activeStreams.set('other', { stackSlot: 'second', turnView: { currentModel: 'gpt-other' } });
  assert.equal((await setup.compact()).reason, 'session_busy', 'another cloud model is answering there');
  assert.equal(setup.calls.length, 3);
});

test('root changes and recreated sessions refuse the returned compaction snapshot', async () => {
  for (const change of ['root', 'session']) {
    const setup = fixture();
    setup.client.run = async ({ settle }) => {
      settle();
      if (change === 'root') setup.changeRoot();
      else setup.session.session_incarnation = 'replacement';
    };
    assert.equal((await setup.compact()).status, 'error');
    assert.equal(setup.writes.length, 0);
    assert.equal(setup.lanes.snapshot().active_leases, 0);
  }
});

test('a second compaction cannot bypass per-session turn exclusion', async () => {
  const setup = fixture();
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  setup.client.run = async ({ settle }) => { await wait; settle(); };
  const first = setup.compact();
  assert.equal((await setup.compact()).status, 'error');
  assert.equal(setup.calls.length, 1);
  release();
  assert.equal((await first).snapshot_persisted, true);
  assert.equal(setup.lanes.snapshot().active_leases, 0);
});

test('unknown compaction completion quarantines both capacities until exact late cleanup', async () => {
  const setup = fixture();
  let finish;
  setup.client.run = async ({ settle }) => { finish = settle; };
  assert.equal((await setup.compact()).status, 'error');
  assert.equal(setup.writes.length, 0);
  assert.equal(setup.lanes.snapshot().quarantined, 2);
  assert.equal(finish().status, 'settled');
  assert.equal(setup.lanes.snapshot().active_leases, 0);
  assert.equal(setup.client.runtimeOperationHandlers.size, 0);
  assert.equal(finish().status, 'settled');
});

test('reentrant cleanup cannot release the session while another provider operation remains active', async () => {
  const setup = fixture();
  setup.lanes.setLimits({ local: { inference_requests: 2 } });
  let finishSecond;
  let observed = false;
  let duringClose;
  setup.client.run = async ({ handler, base, settle }) => {
    const second = { ...base, operation_id: 'compact_inference_2' };
    assert.equal(handler({ ...second, phase: 'admit', engine_type: 'mock' }).status, 'granted');
    finishSecond = () => handler({ ...second, phase: 'settle', status: 'succeeded',
      cleanup: 'confirmed', consumption: 'unknown', charge_consumption: true });
    setup.lanes.onChange = () => {
      if (observed || setup.lanes.snapshot().quarantined !== 1) return;
      observed = true;
      const settlement = settle();
      duringClose = { status: settlement.status, leases: setup.lanes.snapshot().active_leases,
        turns: setup.lanes.snapshot().lanes[0].turns };
    };
  };
  assert.equal((await setup.compact()).status, 'error');
  assert.equal(observed, true);
  assert.deepEqual(duringClose, { status: 'settled', leases: 2, turns: 1 });
  assert.equal(setup.lanes.snapshot().quarantined, 2);
  assert.equal(finishSecond().status, 'settled');
  assert.equal(setup.lanes.snapshot().active_leases, 0);
});

test('lockdown that goes on while a route or model is made ready keeps the chat here (JB-682)', async () => {
  // While the second model loads.
  const second = fixture();
  Object.assign(second.service, { currentEngineType: 'ollama', currentModel: 'local-a',
    featureFlags: { two_model_streaming: true, session_offline_lockdown: true }, options: { userDataPath: require('node:os').tmpdir() },
    chatgptAuthService: { hasCredential: () => true, getCredentialEpoch: () => 1, getAccessToken: async () => 't', getCachedAccessToken: () => 't' } });
  Object.assign(second.session, { preferred_model: 'gpt-5.6' });
  second.service.sidecarManager.process = second.client.process;
  Object.assign(second.client, { connected: true, modelsUnload: async () => ({}), initializeSecondStack: async ({ config }) => {
    second.session.lockdown = true;
    return { active_engine: config.engine_type, active_model: config.model };
  } });
  assert.deepEqual(await second.compact(), { status: 'error', reason: 'session_offline_lockdown' });
  assert.equal(second.calls.length, 0);

  // While the chat's own model loads in place of the local one.
  const loaded = fixture();
  Object.assign(loaded.service, { currentEngineType: 'ollama', currentModel: 'local-a', featureFlags: { session_offline_lockdown: true },
    _resolveModel: async () => {
      loaded.session.lockdown = true;
      Object.assign(loaded.service, { currentEngineType: 'chatgpt', currentModel: 'gpt-5.6' });
    } });
  Object.assign(loaded.session, { preferred_model: 'gpt-5.6' });
  assert.deepEqual(await loaded.compact(), { status: 'error', reason: 'session_offline_lockdown' });
  assert.equal(loaded.calls.length, 0);
});

test('an admitted compaction on a cloud model stops at its next model pass once the chat is locked (JB-682)', async () => {
  const setup = fixture();
  Object.assign(setup.service, { currentEngineType: 'chatgpt', currentModel: 'gpt-5.6', featureFlags: { session_offline_lockdown: true },
    _chatgptRuntimeCredentialEpoch: 1, chatgptAuthService: { hasCredential: () => true, getCredentialEpoch: () => 1, getAccessToken: async () => 't', getCachedAccessToken: () => 't' } });
  setup.client.run = async ({ settle }) => { settle(); setup.session.lockdown = true; };
  assert.deepEqual(await setup.compact(), { status: 'error', reason: 'session_offline_lockdown' });
  assert.equal(setup.writes.length, 0);
});
