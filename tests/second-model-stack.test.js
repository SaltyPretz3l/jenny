'use strict';
// new-test-file: the second model stack (row 212) is a new owner: slot choice, the turn view, load and release.

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  chooseStackSlot, countPrimaryStreams, createTurnView, turnProtocolClient, turnView,
  cancelCloudReplies,
} = require('../services/backend/turn-stack-slot');
const {
  createTurnStack, ensureSecondStack, releaseSecondStack, secondStackHolds,
} = require('../services/backend/second-model-stack');
const { ensureManagedSidecarReadyForChat, restartReasonAtTurnEnd } = require('../services/backend/managed-sidecar-chat-reconnect');
const { restartSidecarAtTurnEnd } = require('../services/backend/managed-sidecar-terminal-cleanup');
const { startManagedSidecarChatStream } = require('../services/backend/managed-sidecar-chat');
const { sendManagedChatWithAuthRetry } = require('../services/backend/chatgpt-auth-turn-retry');
const { resolveSessionLockdownRequest } = require('../services/backend/session-lockdown-gate');
const { withPictureEngineGate } = require('../services/backend/chat-picture-tool-gate');
const { withComputerEngineGate } = require('../services/backend/computer-use-tool-gate');
const { withRunViewEngineGate } = require('../services/backend/run-view-tool-gate');
const { assertApiProviderAdmissible, buildApiProviderModelEntries } = require('../services/backend/api-provider-runtime');
const {
  assertRuntimeContinuationProtocol, beginRuntimeInferenceInitialization, completeRuntimeInferenceInitialization,
} = require('../services/session-runtime/inference-protocol');
const { buildManagedChatRequest, createManagedChatServiceStub } = require('./helpers/managed-sidecar-chat-lifecycle-helpers');

const LOCAL = 'qwen-local';
const CLOUD = 'gpt-cloud';
const PROVIDER_MODEL = 'api:openrouter/vendor/model-x';

// A service with a local model loaded and a signed-in ChatGPT account; `sent` records every slot request.
function localService(overrides = {}) {
  const service = createManagedChatServiceStub();
  const process = { pid: 4242 };
  const sent = [];
  let epoch = 3;
  let token = 'token-a';
  Object.assign(service, {
    currentEngineType: 'ollama', currentModel: LOCAL, appVersion: '0.0.0-test',
    currentStatus: { engine: 'ollama', model: LOCAL, effective_context_length: 4096, tools_status: {}, tools_available: ['read_file'] },
    featureFlags: { ...service.featureFlags, two_model_streaming: true },
    sidecarManager: { process, getStatus: () => ({ phase: 'ready' }) },
    options: { ...service.options, userDataPath: require('node:os').tmpdir() },
    chatgptAuthService: {
      hasCredential: () => token !== '', getCredentialEpoch: () => epoch,
      getAccessToken: async () => token, getCachedAccessToken: () => token,
    },
    sidecarClient: {
      process, connected: true,
      attachProcess(next) { this.process = next; },
      async initializeSecondStack(payload) {
        sent.push({ kind: 'load', payload });
        return { active_engine: payload.config.engine_type, active_model: payload.config.model, effective_context_length: 200000 };
      },
      async modelsUnload(options) { sent.push({ kind: 'unload', options }); return { status: 'ok' }; },
      async chatSend(params, options) {
        sent.push({ kind: 'send', params });
        options.onNotification({ method: 'chat.token', params: { delta: 'Hello from the cloud.' } });
        options.onNotification({ method: 'chat.done', params: {} });
        return { status: 'completed' };
      },
    },
    ...overrides,
  });
  return {
    service, sent, kinds: () => sent.map((entry) => entry.kind),
    signOut() { token = ''; epoch += 1; }, signIn(next) { token = next; epoch += 1; }, refresh(next) { token = next; },
  };
}

const chatgpt = { engineType: 'chatgpt', model: CLOUD };
const settle = () => new Promise((resolve) => { setImmediate(resolve); }); // a release's unload is queued

test('slot: a cloud chat goes beside a loaded local model; every excluded case keeps the loaded slot', () => {
  const { service } = localService();
  const slot = (patch = {}, target = {}) => chooseStackSlot(Object.assign(Object.create(service), patch), { ...chatgpt, ...target });
  assert.equal(slot(), 'second');
  assert.equal(slot({}, { engineType: 'api-provider', model: PROVIDER_MODEL }), 'second');
  assert.equal(slot({ currentModel: '', _bootModelLoadPending: true }), 'second', 'the startup load is still running');
  for (const [name, patch, target] of [
    ['flag off', { featureFlags: {} }],
    ['hosted', { hostMode: 'server' }],
    ['Force local', { offlineIntelligenceService: { getMode: () => 'local_only' } }],
    ['an unreadable Force local', { offlineIntelligenceService: { getMode: () => { throw new Error('x'); } } }],
    ['nothing loaded', { currentModel: '' }],
    ['a cloud model loaded', { currentEngineType: 'chatgpt', currentModel: 'gpt-other' }],
    ['the Codex CLI', {}, { engineType: 'codex-cli' }],
    ['a local chat', {}, { engineType: 'ollama', model: 'other-local' }],
    ['no model of its own', {}, { model: '' }],
  ]) assert.equal(slot(patch, target), 'primary', name);
  assert.equal(slot({ currentEngineType: 'chatgpt', currentModel: 'gpt-other' }, { primaryBusy: true }), 'second', 'two cloud chats');
});

test('the view is the turn\'s own model for reading; the service and other turns keep the loaded one', () => {
  const { service } = localService();
  const view = createTurnView(service, chatgpt);
  service.activeStreams.set('cloud', { stackSlot: 'second', turnView: view });
  service.activeStreams.set('local', {});
  assert.deepEqual([turnView(service, 'cloud').currentModel, turnView(service, 'local').currentModel, turnView(service, 'gone').currentModel],
    [CLOUD, LOCAL, LOCAL]);
  assert.equal(turnView(service, 'cloud').sessionStore, service.sessionStore);
  view.currentModel = 'changed';
  assert.equal(service.currentModel, LOCAL);
  assert.deepEqual([countPrimaryStreams(service.activeStreams), countPrimaryStreams(service.activeStreams, 'local')], [1, 0]);
});

test('privacy: a cloud turn beside a local model gets no picture tool; a local turn beside a cloud one keeps them', () => {
  const { service } = localService();
  Object.assign(service.featureFlags, { tools_computer_use_enabled: true, tools_run_view_enabled: true, live_run_view: true });
  const gate = (target) => withPictureEngineGate(target, withComputerEngineGate(target, withRunViewEngineGate(target, null)))?.disabled_tools || [];
  assert.deepEqual(gate(createTurnView(service, chatgpt)), ['computer', 'run_view_look', 'view_picture']);
  assert.deepEqual(gate(service), []);
});

test('privacy: a locked chat is refused on a cloud view and allowed on the loaded local model', () => {
  const { service } = localService();
  service.featureFlags.session_offline_lockdown = true;
  const session = { id: 's', lockdown: true, offline_lockdown: true, session_offline_lockdown: true };
  const check = (target, requestedEngine) => resolveSessionLockdownRequest(target, session, { requestedEngine, requestedModel: '' }, null);
  if (!check(service, 'ollama').active) assert.fail('the fixture does not lock the session');
  assert.throws(() => check(createTurnView(service, chatgpt), ''));
  assert.throws(() => check(createTurnView(service, chatgpt), 'ollama').assertResolvedEngine());
});

test('privacy: the first-send notice is checked for the turn\'s own provider while a local model is loaded', () => {
  const instance = (noticeAcknowledgedAt) => ({ apiProviders: { schemaVersion: 1, instances: [{
    id: 'openrouter', presetId: 'openrouter', label: 'OpenRouter', noticeAcknowledgedAt,
    models: [{ id: 'vendor/model-x', enabled: true }],
  }] } });
  const check = (acknowledged) => {
    const { service } = localService({ configService: { getState: () => instance(acknowledged) }, secureStore: { getModelProviderApiKey: () => 'k', hasModelProviderApiKey: () => true } });
    service.featureFlags.api_providers = true;
    const listed = buildApiProviderModelEntries(service).map((entry) => entry.id);
    assert.equal(listed.length, 1);
    return () => assertApiProviderAdmissible(service, { engine_type: 'api-provider' }, listed[0]);
  };
  assert.throws(check(null), { code: 'api_provider_notice_required' });
  assert.doesNotThrow(check('2026-12-01T00:00:00.000Z'));
});

test('load: the credential and model go to the second slot once; the loaded model is untouched', async () => {
  const { service, sent, kinds, refresh } = localService();
  const before = { model: service.currentModel, engine: service.currentEngineType, status: service.currentStatus, epoch: service._chatgptRuntimeCredentialEpoch };
  const view = await ensureSecondStack(service, chatgpt);
  assert.deepEqual([view.currentModel, view.currentEngineType, view.currentStatus.effective_context_length], [CLOUD, 'chatgpt', 200000]);
  assert.deepEqual([sent[0].payload.config.engine_type, sent[0].payload.config.model, sent[0].payload.secrets.chatgpt_access_token], ['chatgpt', CLOUD, 'token-a']);
  assert.deepEqual({ model: service.currentModel, engine: service.currentEngineType, status: service.currentStatus, epoch: service._chatgptRuntimeCredentialEpoch }, before);
  assert.equal(await ensureSecondStack(service, chatgpt), view, 'nothing changed, nothing is loaded');
  assert.deepEqual(kinds(), ['load']);
  refresh('token-b');
  await ensureSecondStack(service, chatgpt);
  service.sidecarManager.process = { pid: 4243 };
  assert.equal(secondStackHolds(service, chatgpt), false, 'a new process holds nothing');
  await ensureSecondStack(service, chatgpt);
  assert.deepEqual(kinds(), ['load', 'load', 'load'], 'a new token and a new process each load it again');
});

test('load: a fallback engine or a failed load fails the turn that asked and leaves nothing claimed', async () => {
  const { service } = localService();
  service.sidecarClient.initializeSecondStack = async () => ({ active_engine: 'mock', active_model: 'mock-v1', engine_fallback: { requested_engine: 'chatgpt', reason: 'no route' } });
  await assert.rejects(ensureSecondStack(service, chatgpt), { category: 'model_unavailable' });
  service.sidecarClient.initializeSecondStack = async () => { throw new Error('stack_slot_policy_mismatch'); };
  await assert.rejects(ensureSecondStack(service, chatgpt), /policy_mismatch/);
  service.sidecarClient.initializeSecondStack = (_payload, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  const alive = setInterval(() => {}, 50); // the load's own deadline does not keep a process running
  await assert.rejects(ensureSecondStack(service, { ...chatgpt, timeoutMs: 20 }), { retryable: true });
  clearInterval(alive);
  assert.equal(secondStackHolds(service, chatgpt), false);
  assert.equal(service.currentModel, LOCAL);
});

test('release: sign-out empties the slot, also after a failed load; another provider\'s change does not', async () => {
  const { service, kinds, sent, signOut } = localService();
  await ensureSecondStack(service, chatgpt);
  assert.equal(releaseSecondStack(service, { reason: 'x', engineType: 'api-provider' }), false);
  signOut();
  assert.equal(releaseSecondStack(service, { reason: 'chatgpt_auth_changed', engineType: 'chatgpt' }), true);
  await settle();
  assert.deepEqual(kinds(), ['load', 'unload']);
  assert.deepEqual(sent[1].options, { stackSlot: 'second' });
  await assert.rejects(ensureSecondStack(service, chatgpt), { code: 'chatgpt_signed_out' });
  assert.equal(releaseSecondStack(localService().service, { reason: 'never loaded' }), false);

  const failed = localService();
  await ensureSecondStack(failed.service, chatgpt);
  failed.refresh('token-b');
  failed.service.sidecarClient.initializeSecondStack = async () => { throw new Error('boom'); };
  await assert.rejects(ensureSecondStack(failed.service, chatgpt), /boom/);
  assert.equal(releaseSecondStack(failed.service, { reason: 'chatgpt_auth_changed', engineType: 'chatgpt' }), true, 'the sidecar may still hold the old token');
});

test('release: after a replacement that failed or was cancelled, either model\'s credential change empties the slot', async () => {
  const provider = { engineType: 'chatgpt', model: 'gpt-replacement' };
  const instance = { engineType: 'api-provider', instanceId: 'openrouter' };
  const failLoads = (service, error) => { service.sidecarClient.initializeSecondStack = async () => { throw error; }; };
  const apiService = () => {
    const made = localService({
      configService: { getState: () => ({ apiProviders: { schemaVersion: 1, instances: [{ id: 'openrouter', presetId: 'openrouter',
        label: 'OpenRouter', noticeAcknowledgedAt: '2026-12-01T00:00:00.000Z', models: [{ id: 'vendor/model-x', enabled: true }] }] } }) },
      secureStore: { getModelProviderApiKey: () => 'k', hasModelProviderApiKey: () => true },
    });
    made.service.featureFlags.api_providers = true;
    return made;
  };
  const api = { engineType: 'api-provider', model: buildApiProviderModelEntries(apiService().service)[0].id };
  for (const error of [new Error('boom'), Object.assign(new Error('cancelled'), { name: 'AbortError' })]) {
    for (const [first, second] of [[chatgpt, api], [api, chatgpt]]) {
      for (const released of [{ engineType: 'chatgpt' }, instance]) {
        const { service, kinds } = apiService();
        await ensureSecondStack(service, first);
        failLoads(service, error);
        await assert.rejects(ensureSecondStack(service, second), (thrown) => (thrown === error ? true : assert.fail(thrown)));
        assert.equal(releaseSecondStack(service, { reason: 'x', ...released }), true, `${first.engineType}, then ${second.engineType}`);
        await settle();
        assert.deepEqual(kinds(), ['load', 'unload']);
        assert.equal(releaseSecondStack(service, { reason: 'x' }), false, 'once');
      }
    }
  }
  const { service } = apiService();
  await ensureSecondStack(service, api);
  await ensureSecondStack(service, provider);
  assert.equal(releaseSecondStack(service, { reason: 'x', ...instance }), false, 'a confirmed replacement leaves nothing of the first');
});

test('release while it loads: the finished load is let go and the turn fails', async () => {
  const { service, kinds, signIn } = localService();
  const load = service.sidecarClient.initializeSecondStack;
  service.sidecarClient.initializeSecondStack = async (payload) => {
    signIn('another-account');
    releaseSecondStack(service, { reason: 'chatgpt_auth_changed', engineType: 'chatgpt' });
    return load(payload);
  };
  await assert.rejects(ensureSecondStack(service, chatgpt), { retryable: true });
  await settle();
  assert.deepEqual(kinds(), ['load', 'unload', 'unload'], 'by the load, then by the release that waited for it');
  assert.equal(secondStackHolds(service, chatgpt), false);
});

// Replaces the client's unload with one the test answers.
function heldUnload(service, sent) {
  const answers = [];
  service.sidecarClient.modelsUnload = (options) => {
    sent.push({ kind: 'unload', options });
    return new Promise((resolve, reject) => { answers.push({ resolve, reject }); });
  };
  return answers;
}

test('release: the next load waits for the sidecar to answer the unload, also when it fails (JB-446)', async () => {
  for (const outcome of ['resolve', 'reject']) {
    const { service, sent, kinds, signIn } = localService();
    await ensureSecondStack(service, chatgpt);
    const answers = heldUnload(service, sent);
    signIn('token-b');
    assert.equal(releaseSecondStack(service, { reason: 'x', engineType: 'chatgpt' }), true);
    assert.equal(secondStackHolds(service, chatgpt), false, 'at once');
    const next = ensureSecondStack(service, chatgpt);
    await settle();
    assert.deepEqual(kinds(), ['load', 'unload'], outcome);
    answers[0][outcome](new Error('models.unload timed out'));
    await next;
    assert.deepEqual(kinds(), ['load', 'unload', 'load'], outcome);
    assert.equal(secondStackHolds(service, chatgpt), true);
  }
});

test('release: its unload does not take a stack that a load already waiting put there (JB-446)', async () => {
  const { service, kinds, signIn } = localService();
  const load = service.sidecarClient.initializeSecondStack;
  let finishFirst;
  service.sidecarClient.initializeSecondStack = async (payload) => {
    service.sidecarClient.initializeSecondStack = load;
    await new Promise((resolve) => { finishFirst = resolve; });
    return load(payload);
  };
  const first = assert.rejects(ensureSecondStack(service, chatgpt), { retryable: true });
  const waiting = ensureSecondStack(service, chatgpt);
  await settle();
  signIn('token-b');
  releaseSecondStack(service, { reason: 'chatgpt_auth_changed', engineType: 'chatgpt' });
  finishFirst();
  await first;
  await waiting;
  await settle();
  assert.deepEqual(kinds(), ['load', 'unload', 'load']);
  assert.equal(secondStackHolds(service, chatgpt), true);
});

test('load: it keeps the loaded model\'s workspace and waits its own time, not the client\'s ten seconds', async () => {
  const { service, sent } = localService();
  const load = service.sidecarClient.initializeSecondStack;
  let limits;
  service.sidecarClient.initializeSecondStack = (payload, options) => { limits = options; return load(payload); };
  service._managedWorkspaceRoot = null; // the root the loaded model has; the settings may name another by now
  service.configService = { getState: () => ({}), getToolsWorkspaceRoot: () => require('node:os').tmpdir() };
  await ensureSecondStack(service, chatgpt);
  assert.equal(sent[0].payload.config.tools_workspace_root, null);
  assert.ok(limits.timeoutMs > 60_000);
});

test('a timed-out reply restarts the sidecar only when no other reply runs on it; the last one does it', () => {
  const process = {};
  const service = { activeStreams: new Map([['slow', {}], ['healthy', {}]]), sidecarManager: { process }, _emitServiceLog() {} };
  assert.equal(restartReasonAtTurnEnd(service, 'chat.timeout', 'slow'), '');
  service.activeStreams.delete('slow');
  assert.equal(restartReasonAtTurnEnd(service, '', 'healthy'), 'chat.timeout');
  assert.equal(restartReasonAtTurnEnd(service, '', 'healthy'), '', 'once');
  service.activeStreams.set('other', {});
  assert.equal(restartReasonAtTurnEnd(service, 'chat.process_exit', 'healthy'), 'chat.process_exit', 'a dead process waits for nobody');
  restartReasonAtTurnEnd(service, 'chat.timeout', 'healthy');
  service.sidecarManager.process = {};
  assert.equal(restartReasonAtTurnEnd(service, '', 'other'), '', 'already replaced');
});

test('a restart owed to a timed-out reply is made once: when the last reply pauses, or before the next turn', async () => {
  const setup = () => {
    const restarts = [];
    const service = { activeStreams: new Map([['paused', {}]]), sidecarClient: { connected: true }, _emitServiceLog() {},
      sidecarManager: { process: {}, getStatus: () => ({ phase: 'ready' }) },
      async _restartManagedSidecar(reason) { restarts.push(reason); this.sidecarManager.process = {}; return true; } };
    service._restartWhenIdleProcess = service.sidecarManager.process;
    return { service, restarts };
  };
  const pause = setup();
  await restartSidecarAtTurnEnd(pause.service, { streamId: 'paused' });
  pause.service.activeStreams.clear();
  await ensureManagedSidecarReadyForChat(pause.service, { streamId: 'next' });
  assert.deepEqual(pause.restarts, ['chat.timeout']);

  const early = setup(); // the surviving turn went without ending as a reply
  await assert.doesNotReject(ensureManagedSidecarReadyForChat(early.service, { streamId: 'next' }), 'another reply still runs: not under it');
  assert.deepEqual(early.restarts, []);
  early.service.activeStreams.clear();
  await ensureManagedSidecarReadyForChat(early.service, { streamId: 'next' });
  await ensureManagedSidecarReadyForChat(early.service, { streamId: 'next' });
  assert.deepEqual(early.restarts, ['chat.preflight_reconnect']);
});

test('Force local switched on after the slot was chosen refuses the load', async () => {
  const { service, kinds } = localService({ offlineIntelligenceService: { getMode: () => 'local_only' } });
  await assert.rejects(ensureSecondStack(service, chatgpt), { code: 'force_local_inference' });
  assert.deepEqual(kinds(), []);
});

test('Force local stops the replies that run on a cloud model, on either stack, and no other (JB-385)', () => {
  const stopped = [];
  const service = {
    currentEngineType: 'ollama', cancelChatStream: (id) => { stopped.push(id); return true; },
    activeStreams: new Map([['local', {}], ['cloud', { stackSlot: 'second', turnView: { currentEngineType: 'chatgpt' } }]]),
  };
  assert.equal(cancelCloudReplies(service), 1);
  assert.deepEqual(stopped, ['cloud']);
  service.currentEngineType = 'api-provider';
  assert.equal(cancelCloudReplies(service), 2);
  assert.equal(cancelCloudReplies(null), 0);
});

test('a turn on the second stack sends its slot, stamps its own model and leaves the loaded one', async () => {
  const { service, sent, kinds } = localService();
  let resolved = 0;
  service._resolveModel = async () => { resolved += 1; return LOCAL; };
  const started = await startManagedSidecarChatStream(service, buildManagedChatRequest({
    runtimePreferredModel: CLOUD, runtimePreferredEngineType: 'chatgpt', runtimeStackSlot: 'second',
  }));
  await service.activeStreams.get(started.streamId)._pendingPromise;
  assert.deepEqual(kinds(), ['load', 'send'], JSON.stringify(service.serviceLogs.slice(-3)));
  assert.equal(sent[1].params.stack_slot, 'second');
  assert.equal(resolved, 0, 'the loaded model is not switched');
  assert.deepEqual([service.currentModel, service.currentEngineType], [LOCAL, 'ollama']);
  const complete = service.emittedEvents.find((entry) => entry.payload?.type === 'complete');
  assert.equal(complete?.payload.model, CLOUD);
});

test('a turn on the loaded stack sends no slot and resolves as before', async () => {
  const { service, sent, kinds } = localService();
  service._resolveModel = async (model) => model;
  const started = await startManagedSidecarChatStream(service, buildManagedChatRequest({
    runtimePreferredModel: LOCAL, runtimePreferredEngineType: 'ollama', runtimeStackSlot: 'primary',
  }));
  await service.activeStreams.get(started.streamId)._pendingPromise;
  assert.deepEqual(kinds(), ['send']);
  assert.equal('stack_slot' in sent[0].params, false);
});

function sendOnSecond(service, chatSend) {
  service.sidecarClient.chatSend = chatSend;
  const turnStack = createTurnStack(service, new AbortController(), { stackSlot: 'second', ...chatgpt, ids: {} });
  return { turnStack, send: () => sendManagedChatWithAuthRetry({ service, engineType: 'chatgpt', params: {}, options: {}, turnStack }) };
}
const refused = (data) => Object.assign(new Error('refused'), { rpc: { data } });

test('an emptied slot is loaded again and the send repeated once; a second refusal is the error', async () => {
  const { service, kinds } = localService();
  let sends = 0;
  const once = sendOnSecond(service, async () => { sends += 1; if (sends === 1) throw refused({ reason: 'stack_slot_not_ready' }); return 'ok'; });
  assert.equal(await once.send(), 'ok');
  assert.deepEqual([sends, kinds()], [2, ['load', 'load']], 'unchanged settings do not hide that the sidecar emptied it');
  sends = 0;
  const twice = sendOnSecond(service, async () => { sends += 1; throw refused({ reason: 'stack_slot_not_ready' }); });
  await assert.rejects(twice.send(), /refused/);
  assert.equal(sends, 2);
});

test('an expired ChatGPT token is replaced on the second stack, never by reloading the local model', async () => {
  const { service, sent, refresh } = localService();
  service.refreshManagedConfig = async () => assert.fail('the loaded model was reloaded');
  service.chatgptAuthService.getAccessToken = async (options) => { if (options?.force) refresh('token-new'); return service.chatgptAuthService.getCachedAccessToken(); };
  const { CLOUD_ERROR_CODES, PROVIDER_CLASSIFICATIONS } = require('../services/backend/error-codes');
  let sends = 0;
  const { send } = sendOnSecond(service, async () => {
    sends += 1;
    if (sends === 1) throw refused({ classification: PROVIDER_CLASSIFICATIONS.INVALID_API_KEY, provider_code: CLOUD_ERROR_CODES.HTTP_ERROR });
    return 'ok';
  });
  assert.equal(await send(), 'ok');
  assert.deepEqual(sent.filter((entry) => entry.kind === 'load').map((entry) => entry.payload.secrets.chatgpt_access_token), ['token-a', 'token-new']);
});

test('while the loaded model reloads, only a turn on the second stack keeps what the process agreed to', () => {
  const { service } = localService();
  const client = service.sidecarClient;
  const view = createTurnView(service, chatgpt);
  const agreed = { runtime_inference_admission_version: 1, runtime_tool_resource_admission_version: 1, runtime_continuation_version: 1 };
  completeRuntimeInferenceInitialization(client, beginRuntimeInferenceInitialization(client), agreed);
  beginRuntimeInferenceInitialization(client);
  beginRuntimeInferenceInitialization(client); // a failed load, then another
  assert.throws(() => assertRuntimeContinuationProtocol(turnProtocolClient(service, service)));
  assert.equal(assertRuntimeContinuationProtocol(turnProtocolClient(service, view)), true);
  client.process = { pid: 9 };
  assert.throws(() => assertRuntimeContinuationProtocol(turnProtocolClient(service, view)), undefined, 'a new process agreed to nothing');
});

test('an explanation of a waiting request goes to the chat\'s own model on the second slot, live or stored, never to the loaded one', async () => {
  const { ApprovalExplainService } = require('../services/approval-explain-service');
  const { service, sent } = localService();
  const view = await ensureSecondStack(service, chatgpt);
  const asked = [];
  const explain = new ApprovalExplainService({ backendService: service, requestInference: async (_service, _method, _params, options) => {
    asked.push(options.stack);
    return { status: 'ok', explanation: { does: 'a', affects: 'b', if_allowed: 'c' } };
  } });
  service.sessionStore.peekSessionSummary = id => ({ id, preferred_model: CLOUD });
  service._modelEngineHints = new Map([[CLOUD, 'chatgpt']]); // as the model list leaves it
  service.activeStreams.set('stream_x', { stackSlot: 'second', turnView: view });
  service.pendingToolApprovals = new Map([['approval_x', { approvalId: 'approval_x', streamId: 'stream_x', sessionId: 'chat_x', callId: 'call_x', toolName: 'run_command', toolInput: { command: 'dir' } }]]);
  const live = await explain.explain('approval_x');
  assert.deepEqual([live.ok, live.model, live.provider, live.local], [true, CLOUD, 'ChatGPT', false]);
  service.activeStreams.delete('stream_x'); // no running turn: the chat's own pick decides
  assert.equal((await explain.explain('approval_x')).ok, true);
  assert.deepEqual(asked, [chatgpt, chatgpt]);
  const loads = sent.filter(entry => entry.kind === 'load').length;
  releaseSecondStack(service, { reason: 'test' });
  await settle();
  assert.deepEqual(await explain.explain('approval_x'), { ok: false, reason: 'model_not_loaded' });
  assert.equal(sent.filter(entry => entry.kind === 'load').length, loads, 'an explanation loads nothing');
});
