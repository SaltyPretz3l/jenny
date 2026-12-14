'use strict';

// Strata in the model list, loadModel and unloadModel (row 200 S2 step 6): the
// model is listed only when a launch could start, with its parameter count; its
// id (or alias) loads through the Strata manager, which stops the lower managers
// itself, and records Strata as the one boot target; every other load stops a
// live Strata first, with proof, and forgets it; Unload stops it; an Ollama
// load counts Strata's server as memory it frees.

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadModel, unloadModel } = require('../services/backend/backend-runtime');
const { isStrataModel, strataModelEntries } = require('../services/backend/strata-load-path');
const { managedServerKindForModel } = require('../services/backend/ninfer-load-path');

// Every initialize carries the load's AbortSignal (a newer request cancels it); the call log keeps the rest.
function withoutSignal({ signal, ...rest }) {
  assert.ok(signal instanceof AbortSignal, 'the initialize call carries the load signal');
  return rest;
}

const MODEL = { id: 'inkling-2-mini-sq-20', displayName: 'Inkling 2 Mini', aliases: ['inkling-2-mini'], paramsB: 26.4 };

function runtimeState(overrides = {}) {
  return {
    enabled: true,
    install: { found: true, reason: '', version: '0.1.67', warnings: [] },
    setup: { found: true, reason: '' },
    packs: { native: 'verified', vision: 'verified' },
    model: MODEL,
    ...overrides,
  };
}

function makeService({
  strataState = 'stopped', strataEnsureState = 'ready', strataStopError = '', strataPid = 4242,
  lastUsed = false, lastUsedTag = '', lastUsedArtifactId = '', state = runtimeState(), strataAvailable = true,
} = {}) {
  const calls = [];
  const logs = [];
  const managed = { enabled: true, profileId: 'balanced', lastUsedTag, perModel: { 'ornith-9b': { engine: 'llama-server', modelPath: 'G:\\m.gguf', tag: '', mtp: null } } };
  const strataSettings = { lastUsed, vision: true };
  const strataManager = {
    getStatus: () => ({ state: strataState, lastError: '', pid: strataState === 'stopped' ? 0 : strataPid }),
    async ensureRunning(spec) { calls.push(['strata.ensureRunning', spec]); return { state: strataEnsureState, lastError: strataEnsureState === 'ready' ? '' : 'strata_pack:sha256_mismatch' }; },
    async stop(options) { calls.push(['strata.stop', options]); return { state: 'stopped', lastError: strataStopError }; },
    cleanupUnconfirmed: () => false,
  };
  const service = {
    calls, logs, currentEngineType: 'openai-compatible', currentModel: '', _lastEngineFallback: null,
    providerIntegrationRegistry: null,
    options: {
      getLlamaServerManager: () => ({
        getStatus: () => ({ state: 'stopped', lastError: '' }),
        async ensureRunning(spec) { calls.push(['llama.ensureRunning', spec]); return { state: 'ready', lastError: '' }; },
        async stop() { calls.push(['llama.stop']); return { state: 'stopped', lastError: '' }; },
      }),
      getNinferManager: () => null,
      getStrataManager: () => (strataAvailable ? strataManager : null),
    },
    strataRuntime: { enabled: true, getState: () => state },
    sidecarClient: { async modelsUnload(model) { calls.push(['modelsUnload', model]); } },
    sidecarManager: { getStatus: () => ({ phase: 'ready' }) },
    configService: {
      getState: () => ({ preferredEngineType: 'openai-compatible' }),
      getLocalEngines: () => ({ openaiCompatible: { managed }, strata: strataSettings }),
      updatePreferredEngineType(type) { calls.push(['updatePreferredEngineType', type]); },
      updateManagedLlamaServer(patch) { calls.push(['updateManagedLlamaServer', patch]); },
      updateStrataSettings(patch) { calls.push(['updateStrataSettings', patch]); },
    },
    _buildManagedStatusSnapshot: (extra = {}) => ({ model: '', model_loaded: false, ...extra }),
    _emitServiceLog(level, event, details) { logs.push({ level, event, details }); },
    async _initializeManagedSidecar(options) { calls.push(['initialize', withoutSignal(options)]); },
    async refreshStatusSnapshot() { return null; },
  };
  return service;
}

test('the Strata row is listed only when a launch could start, with its parameter count and vision', () => {
  assert.deepEqual(strataModelEntries(makeService()), [{
    id: 'inkling-2-mini-sq-20', engine_type: 'openai-compatible', available: true, managed: 'strata',
    parameter_size: '26.4B',
    capabilities: {
      vision: true,
      thinking: true,
      reasoning_effort: true,
      reasoning_efforts: ['none', 'low', 'medium', 'high', 'xhigh'],
      default_reasoning_effort: 'medium',
    },
  }]);
  assert.equal(strataModelEntries(makeService({ state: runtimeState({ packs: { native: 'verified', vision: 'failed' } }) }))[0].capabilities.vision, false);
  for (const state of [
    runtimeState({ install: { found: false, reason: 'not_installed', version: '', warnings: [] } }),
    runtimeState({ setup: { found: false, reason: 'no_setup_config' } }),
    runtimeState({ packs: { native: 'failed', vision: 'verified' } }),
    runtimeState({ packs: { native: 'missing', vision: 'unknown' } }),
    runtimeState({ model: null }),
  ]) assert.deepEqual(strataModelEntries(makeService({ state })), []);
  assert.deepEqual(strataModelEntries(makeService({ strataAvailable: false })), [], 'no manager, no row');
});

test('the Strata id and its alias route to the Strata manager; nothing else does', () => {
  const service = makeService();
  assert.equal(isStrataModel(service, 'inkling-2-mini-sq-20'), true);
  assert.equal(isStrataModel(service, 'inkling-2-mini'), true);
  assert.equal(isStrataModel(service, 'ornith:9b'), false);
  assert.equal(managedServerKindForModel(service, 'inkling-2-mini', { routing: true }), 'strata');
  assert.equal(managedServerKindForModel(makeService({ strataAvailable: false }), 'inkling-2-mini', { routing: true }), '');
});

test('a Strata load goes through its manager and becomes the only boot target', async () => {
  const service = makeService({ lastUsedTag: 'ornith-9b' });
  service.configService.getState = () => ({ preferredEngineType: 'ollama' });
  await loadModel(service, 'inkling-2-mini-sq-20');
  assert.deepEqual(service.calls, [
    ['strata.ensureRunning', null],
    ['initialize', { reason: 'model_load', requestedModel: 'inkling-2-mini-sq-20', requestedEngineType: 'openai-compatible' }],
    ['updatePreferredEngineType', 'openai-compatible'],
    ['updateStrataSettings', { lastUsed: true }],
    ['updateManagedLlamaServer', { lastUsedTag: '' }],
  ]);
});

test('a Strata launch failure surfaces its typed reason and persists nothing', async () => {
  const service = makeService({ strataEnsureState: 'stopped' });
  await assert.rejects(loadModel(service, { model: 'inkling-2-mini-sq-20', engine_type: 'openai-compatible' }), (error) => {
    assert.match(error.message, /Could not start Strata for "inkling-2-mini-sq-20": strata_pack:sha256_mismatch/);
    assert.equal(error.strata_status.state, 'stopped');
    return true;
  });
  assert.deepEqual(service.calls.map(([name]) => name), ['strata.ensureRunning']);
});

test('a llama-server load stops a live Strata with proof first and forgets its boot target', async () => {
  const service = makeService({ strataState: 'ready', lastUsed: true });
  await loadModel(service, { model: 'ornith:9b', engine_type: 'openai-compatible' });
  assert.deepEqual(service.calls.map(([name]) => name),
    ['strata.stop', 'llama.ensureRunning', 'initialize', 'updateStrataSettings', 'updatePreferredEngineType', 'updateManagedLlamaServer']);
  assert.deepEqual(service.calls[0], ['strata.stop', { stoppedBy: 'engine_switch' }]);
  assert.deepEqual(service.calls[3], ['updateStrataSettings', { lastUsed: false }]);
});

test('an unconfirmed Strata stop aborts the switch before anything else launches', async () => {
  const service = makeService({ strataState: 'ready', strataStopError: 'strata_stop_unconfirmed' });
  await assert.rejects(loadModel(service, { model: 'ornith:9b', engine_type: 'openai-compatible' }),
    /The managed Strata server could not be confirmed stopped; the engine switch was aborted/);
  assert.deepEqual(service.calls.map(([name]) => name), ['strata.stop']);
});

test('an Ollama load counts the Strata server as memory it frees, then stops it', async () => {
  const service = makeService({ strataState: 'ready' });
  const seen = [];
  service.vramLoadPreflight = { check: async (request) => { seen.push(request.reclaimPids); return { ok: true }; } };
  await loadModel(service, { model: 'qwen3:8b', engine_type: 'ollama' });
  assert.equal(seen.length, 1);
  assert.ok(seen[0].includes(4242), JSON.stringify(seen));
  assert.deepEqual(service.calls.slice(0, 2).map(([name]) => name), ['strata.stop', 'initialize']);
});

test('Unload stops a live Strata before the sidecar unload', async () => {
  const service = makeService({ strataState: 'ready' });
  await unloadModel(service, { stopManagedServer: true });
  assert.deepEqual(service.calls.slice(0, 2), [['strata.stop', {}], ['modelsUnload', undefined]]);
  assert.ok(service.logs.some(({ event }) => event === 'backend.model_unload_stopped_strata'));
});

// A real switch from a running NInfer to Strata through the real
// runtime-shutdown controller and the three real managers (fake lifecycles):
// the sidecar initializes once, after Strata is up; no server re-brokers, and
// the lower servers stopping leaves Strata's load clock alone.
test('a NInfer to Strata switch runs one sidecar initialize and no key re-broker', async () => {
  const { createRuntimeShutdownController } = require('../services/main/runtime-shutdown');
  const llamaLifecycle = require('../services/llama-server-lifecycle');
  const artifact = { id: 'qwen3.8-27b-nvfp4', model_id: 'qwen3.8-27b-nvfp4', display_name: 'Qwen3.8 27B', supports_mtp: true, context_windows: [65536], default_context_window: 65536 };
  const service = makeService();
  const { calls } = service;
  const states = [];
  Object.assign(service, {
    refreshes: [], _modelLifecycle: { state: 'unloaded' },
    emit() { states.push(`${service._modelLifecycle.state} ${service._modelLifecycle.requested_model}`); },
    ninferRuntime: {
      install: { resolveExecutable: () => ({ ok: true, path: 'G:/engines/ninfer-serve.exe', version: '0.9.1' }) },
      artifacts: { artifacts: [artifact], async resolveArtifactPath() { return { ok: true, path: 'G:/engines/models/q.ninfer', artifact }; } },
      eligibility: async () => ({ eligible: true, reason: '', device: { index: 0 }, probed: true }),
    },
    async refreshManagedConfig(reason) { service.refreshes.push(reason); },
  });
  service.strataRuntime = {
    enabled: true,
    getState: () => runtimeState(),
    async plan({ settings }) {
      return { install: { root: 'C:/S' }, config: { exe: 'C:/S/e.exe', log: 'C:/u/l.log' }, slots: settings.slots, kv: settings.kv, vision: true, drafting: 'off', maxContext: 114432, fit: 114432, fitSource: 'measured', modelId: MODEL.id, displayName: 'Inkling 2 Mini', version: '0.1.67' };
    },
  };
  const settings = () => ({
    ...service.configService.getLocalEngines(),
    ninfer: { lastUsedArtifactId: '', suggestionDismissed: false, contextSize: 65536, mtp: true, watchdog: { enabled: false, maxWatts: 460, maxTempC: 83 } },
    strata: { lastUsed: false, slots: 4, kv: 'k8v8', vision: true, drafting: 'off' },
  });
  const quietWatchdog = () => ({ start() {}, stop() {}, tick: async () => ({}), isRunning: () => false, settle: async () => {} });
  const controller = createRuntimeShutdownController({
    app: { getPath: () => 'C:/jenny-user-data' },
    processRef: { env: {}, resourcesPath: '', platform: 'win32' },
    rootDir: 'C:/jenny-repo',
    getShellConfigService: () => ({ getLocalEngines: settings, getState: () => ({ featureOverrides: {}, preferredEngineType: 'openai-compatible' }) }),
    getBackendService: () => service,
    llamaServerLifecycleImpl: { ...llamaLifecycle, sweepStaleApiKeyFiles() {} },
    ninferLifecycleImpl: {
      DEFAULT_NINFER_PORT: 8034,
      NINFER_PID_FILENAME: 'ninfer-serve.pid',
      async startNinferServer(options) {
        return { pid: 777, port: 8034, baseUrl: 'http://127.0.0.1:8034/v1', apiKey: 'nkey', modelId: options.modelId, contextSize: options.contextSize, mtp: options.mtp, hostKvMib: 0, async stop() { return { confirmed: true }; }, stopSync() {} };
      },
    },
    createNinferWatchdogImpl: quietWatchdog,
    strataLifecycleImpl: {
      DEFAULT_STRATA_PORT: 8035,
      STRATA_PID_FILENAME: 'strata-serve.pid',
      reapRecordedStrataServer() { return { reaped: false }; },
      async startStrataServer() {
        calls.push(['strata.launch']);
        return { pid: 888, port: 8035, baseUrl: 'http://127.0.0.1:8035/v1', apiKey: 'f'.repeat(32), modelId: MODEL.id, contextSize: 114432, vision: true, async stop() { return { confirmed: true }; }, stopSync() {} };
      },
    },
    createStrataWatchdogImpl: quietWatchdog,
    resolveLaunchAccelerationImpl: () => ({ mode: 'off', reason: 'flag_off', extraArgs: [], drafter: '', vramHeadroomMb: 0 }),
  });
  service.options = {
    getLlamaServerManager: () => controller.getLlamaServerManager(),
    getNinferManager: () => controller.getNinferManager(),
    getStrataManager: () => controller.getStrataManager(),
  };
  assert.equal((await controller.getNinferManager().ensureRunning({ artifactId: artifact.id })).state, 'ready');
  // NInfer's own load was confirmed by the init that followed it.
  service._managedEngineLoad = null;
  service._modelLifecycle = { state: 'ready', requested_model: artifact.id, engine: 'openai-compatible' };
  service.refreshes.length = 0;
  calls.length = 0;
  states.length = 0;
  await loadModel(service, { model: MODEL.id, engine_type: 'openai-compatible' });
  assert.equal(calls.filter(([name]) => name === 'initialize').length, 1);
  assert.equal(calls.filter(([name]) => name === 'strata.launch').length, 1);
  assert.equal(controller.getNinferManager().getStatus().state, 'stopped');
  assert.equal(controller.getNinferManager().getStatus().stoppedBy, 'engine_switch');
  assert.deepEqual(service.refreshes, []);
  // NInfer stopping under Strata's live load neither unloads the lifecycle nor retargets it.
  assert.ok(states.every((entry) => entry === `loading ${MODEL.id}`), JSON.stringify(states));
  assert.equal(service._modelTransitionDepth, 0);
});
