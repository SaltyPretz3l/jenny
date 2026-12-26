'use strict';

// NInfer in loadModel/unloadModel (row 54 Step 6): an artifact id loads through
// the NInfer manager (which stops llama-server itself) and records the
// mutually exclusive boot target; a llama-server load stops NInfer first with
// proof; any other engine stops it; Unload stops it.

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadModel, unloadModel } = require('../services/backend/backend-runtime');

// Every initialize carries the load's AbortSignal (a newer request cancels it); the call log keeps the rest.
function withoutSignal({ signal, ...rest }) {
  assert.ok(signal instanceof AbortSignal, 'the initialize call carries the load signal');
  return rest;
}

const ARTIFACT = { id: 'qwen3.8-27b-nvfp4', model_id: 'qwen3.8-27b-nvfp4', display_name: 'Qwen3.8 27B' };

function makeService({
  ninferState = 'stopped', ninferEnsureState = 'ready', ninferStopError = '', llamaState = 'stopped',
  lastUsedTag = '', lastUsedArtifactId = '', ninferAvailable = true, fallbackAfterInit = null,
} = {}) {
  const calls = [];
  const logs = [];
  const entry = { engine: 'llama-server', modelPath: 'G:\\models\\ornith.gguf', tag: '', mtp: null };
  const managed = { enabled: true, profileId: 'balanced', lastUsedTag, perModel: { 'ornith-9b': entry } };
  const ninfer = { lastUsedArtifactId, suggestionDismissed: false, contextSize: 65536, mtp: true, watchdog: { enabled: false, maxWatts: 460, maxTempC: 83 } };
  const llamaManager = {
    getStatus: () => ({ state: llamaState, lastError: '' }),
    async ensureRunning(spec) { calls.push(['llama.ensureRunning', spec]); return { state: 'ready', lastError: '' }; },
    async stop() { calls.push(['llama.stop']); return { state: 'stopped', lastError: '' }; },
  };
  const ninferManager = {
    getStatus: () => ({ state: ninferState, lastError: '' }),
    async ensureRunning(spec) { calls.push(['ninfer.ensureRunning', spec]); return { state: ninferEnsureState, lastError: 'ninfer_runtime_missing' }; },
    async stop() { calls.push(['ninfer.stop']); return { state: 'stopped', lastError: ninferStopError }; },
  };
  const service = {
    calls, logs, currentEngineType: 'openai-compatible', currentModel: '', _lastEngineFallback: null,
    providerIntegrationRegistry: null,
    options: { getLlamaServerManager: () => llamaManager, getNinferManager: () => (ninferAvailable ? ninferManager : null) },
    ninferRuntime: { artifacts: { artifacts: [ARTIFACT] } },
    sidecarClient: { async modelsUnload(model) { calls.push(['modelsUnload', model]); } },
    sidecarManager: { getStatus: () => ({ phase: 'ready' }) },
    configService: {
      getState: () => ({ preferredEngineType: 'openai-compatible' }),
      getLocalEngines: () => ({ openaiCompatible: { managed }, ninfer }),
      updatePreferredEngineType(type) { calls.push(['updatePreferredEngineType', type]); },
      updateManagedLlamaServer(patch) { calls.push(['updateManagedLlamaServer', patch]); },
      updateNinferSettings(patch) { calls.push(['updateNinferSettings', patch]); },
    },
    _buildManagedStatusSnapshot: (overrides = {}) => ({ model: '', model_loaded: false, ...overrides }),
    _emitServiceLog(level, event, details) { logs.push({ level, event, details }); },
    async _initializeManagedSidecar(options) { calls.push(['initialize', withoutSignal(options)]); service._lastEngineFallback = fallbackAfterInit; },
    async refreshStatusSnapshot() { return null; },
  };
  return service;
}

test('a NInfer artifact id loads through the NInfer manager and records the exclusive boot target', async () => {
  const service = makeService({ lastUsedTag: 'ornith-9b' });
  await loadModel(service, { model: 'qwen3.8-27b-nvfp4', engine_type: 'openai-compatible' });
  assert.deepEqual(service.calls, [
    ['ninfer.ensureRunning', { artifactId: 'qwen3.8-27b-nvfp4' }],
    ['initialize', { reason: 'model_load', requestedModel: 'qwen3.8-27b-nvfp4', requestedEngineType: 'openai-compatible' }],
    ['updatePreferredEngineType', 'openai-compatible'],
    ['updateNinferSettings', { lastUsedArtifactId: 'qwen3.8-27b-nvfp4' }],
    ['updateManagedLlamaServer', { lastUsedTag: '' }],
  ]);
});

test('a NInfer artifact overrides the derived Ollama engine before sidecar initialization', async () => {
  const service = makeService();
  service.configService.getState = () => ({ preferredEngineType: 'ollama' });
  await loadModel(service, ARTIFACT.model_id);
  assert.deepEqual(service.calls.slice(0, 2), [
    ['ninfer.ensureRunning', { artifactId: ARTIFACT.id }],
    ['initialize', { reason: 'model_load', requestedModel: ARTIFACT.model_id, requestedEngineType: 'openai-compatible' }],
  ]);
  assert.deepEqual(service.logs.find(({ event }) => event === 'backend.model_load_engine_hint_overridden'), {
    level: 'INFO', event: 'backend.model_load_engine_hint_overridden',
    details: { model: ARTIFACT.model_id, requested_engine: 'ollama', managed_kind: 'ninfer', source: '' },
  });
});

test('a NInfer launch failure surfaces its typed reason and persists nothing', async () => {
  const service = makeService({ ninferEnsureState: 'stopped' });
  await assert.rejects(
    loadModel(service, { model: 'qwen3.8-27b-nvfp4', engine_type: 'openai-compatible' }),
    /Could not start NInfer for "qwen3.8-27b-nvfp4": ninfer_runtime_missing/
  );
  assert.deepEqual(service.calls.map(([name]) => name), ['ninfer.ensureRunning']);
  const fallback = makeService({ fallbackAfterInit: { reason: 'sidecar refused', requested_engine: 'openai-compatible' } });
  await assert.rejects(loadModel(fallback, { model: 'qwen3.8-27b-nvfp4', engine_type: 'openai-compatible' }), /Could not load openai-compatible engine/);
  assert.equal(fallback.calls.some(([name]) => name === 'updateNinferSettings'), false);
});

test('a launch the free-VRAM check refused shows its plain-language message, not the reason code', async () => {
  const service = makeService({ ninferEnsureState: 'stopped' });
  service.options.getNinferManager().ensureRunning = async () => ({ state: 'stopped', lastError: 'vram_in_use' });
  service.vramLoadPreflight = { getLastRefusal: () => ({ reason: 'vram_in_use', message: 'Close llama-server.exe (22.9 GB).' }) };
  await assert.rejects(loadModel(service, { model: 'qwen3.8-27b-nvfp4', engine_type: 'openai-compatible' }), (error) => {
    assert.equal(error.message, 'Close llama-server.exe (22.9 GB).');
    assert.equal(error.code, 'vram_in_use');
    assert.equal(error.ninfer_status.lastError, 'vram_in_use');
    return true;
  });
  assert.equal(service.calls.some(([name]) => name === 'initialize'), false);
});

test('a llama-server load stops a live NInfer with proof first and clears its boot target', async () => {
  const service = makeService({ ninferState: 'ready', lastUsedArtifactId: 'qwen3.8-27b-nvfp4' });
  await loadModel(service, { model: 'ornith:9b', engine_type: 'openai-compatible' });
  assert.deepEqual(service.calls.map(([name]) => name),
    ['ninfer.stop', 'llama.ensureRunning', 'initialize', 'updateNinferSettings', 'updatePreferredEngineType', 'updateManagedLlamaServer']);
  assert.deepEqual(service.calls[3], ['updateNinferSettings', { lastUsedArtifactId: '' }]);
  assert.ok(service.logs.some(({ event }) => event === 'backend.engine_switch_stop_ninfer'));
});

test('an unconfirmed NInfer stop aborts the switch before llama-server launches', async () => {
  const service = makeService({ ninferState: 'ready', ninferStopError: 'stop_unconfirmed' });
  await assert.rejects(
    loadModel(service, { model: 'ornith:9b', engine_type: 'openai-compatible' }),
    /The managed NInfer runtime could not be confirmed stopped; the engine switch was aborted/
  );
  assert.deepEqual(service.calls.map(([name]) => name), ['ninfer.stop']);
  assert.ok(service.logs.some(({ event }) => event === 'backend.engine_switch_stop_ninfer_failed'));
});

test('switching to Ollama stops a crashed NInfer and forgets its boot target', async () => {
  const service = makeService({ ninferState: 'crashed', lastUsedArtifactId: 'qwen3.8-27b-nvfp4' });
  service.currentEngineType = 'openai-compatible';
  await loadModel(service, { model: 'gemma4:12b', engine_type: 'ollama' });
  assert.deepEqual(service.calls.map(([name]) => name), ['ninfer.stop', 'initialize', 'updateNinferSettings', 'updatePreferredEngineType']);
});

test('without the NInfer manager (flag off) an artifact id is an ordinary openai-compatible load', async () => {
  const service = makeService({ ninferAvailable: false });
  await loadModel(service, { model: 'qwen3.8-27b-nvfp4', engine_type: 'openai-compatible' });
  assert.deepEqual(service.calls.map(([name]) => name), ['initialize']);
});

test('Unload stops a live NInfer before the sidecar unload', async () => {
  const service = makeService({ ninferState: 'ready' });
  service.currentModel = 'qwen3.8-27b-nvfp4';
  service.currentStatus = { model: 'qwen3.8-27b-nvfp4', model_loaded: true };
  service._modelLifecycle = { state: 'ready', requested_model: 'qwen3.8-27b-nvfp4' };
  const result = await unloadModel(service, { stopManagedServer: true });
  assert.deepEqual(result, { status: 'ok', model: '' });
  assert.deepEqual(service.calls.map(([name]) => name), ['ninfer.stop', 'modelsUnload']);
  assert.ok(service.logs.some(({ event }) => event === 'backend.model_unload_stopped_ninfer'));
});

// A real switch from a running llama-server to NInfer through the real
// runtime-shutdown controller and both real managers (fake lifecycles): the
// sidecar initializes once, after NInfer is up; neither server re-brokers.
test('a llama-server to NInfer switch runs one sidecar initialize and no key re-broker', async () => {
  const { createRuntimeShutdownController } = require('../services/main/runtime-shutdown');
  const llamaLifecycle = require('../services/llama-server-lifecycle');
  const artifact = { ...ARTIFACT, supports_mtp: true, context_windows: [65536], default_context_window: 65536 };
  const service = makeService();
  const { calls } = service;
  Object.assign(service, {
    refreshes: [], _modelLifecycle: { state: 'unloaded' }, emit() {},
    ninferRuntime: {
      install: { resolveExecutable: () => ({ ok: true, path: 'G:/engines/ninfer-serve.exe', version: '0.9.1' }) },
      artifacts: { artifacts: [artifact], async resolveArtifactPath() { return { ok: true, path: 'G:/engines/models/q.ninfer', artifact }; } },
      eligibility: async () => ({ eligible: true, reason: '', device: { index: 0 }, probed: true }),
    },
    async refreshManagedConfig(reason) { service.refreshes.push(reason); },
  });
  const managed = service.configService.getLocalEngines().openaiCompatible.managed;
  managed.profileId = '';
  const settings = () => ({
    ...service.configService.getLocalEngines(),
    strata: { lastUsed: false, slots: 4, kv: 'k8v8', vision: true, drafting: 'off' },
  });
  const controller = createRuntimeShutdownController({
    app: { getPath: () => 'C:/jenny-user-data' },
    modelFileExists: () => true,
    processRef: { env: {}, resourcesPath: '' },
    rootDir: 'C:/jenny-repo',
    getShellConfigService: () => ({ getLocalEngines: settings, getState: () => ({ featureOverrides: {}, preferredEngineType: 'openai-compatible' }) }),
    getBackendService: () => service,
    llamaServerLifecycleImpl: {
      ...llamaLifecycle,
      sweepStaleApiKeyFiles() {},
      async startLlamaServer(options) {
        calls.push(['llama.launch', options.modelTag]);
        return { pid: 4321, reused: false, apiKey: 'key', baseUrl: `http://127.0.0.1:${options.port}/v1`, async stop() { return { confirmed: true }; }, stopSync() {} };
      },
    },
    ninferLifecycleImpl: {
      DEFAULT_NINFER_PORT: 8034,
      NINFER_PID_FILENAME: 'ninfer-serve.pid',
      async startNinferServer(options) {
        calls.push(['ninfer.launch', options.modelId]);
        return { pid: 777, port: 8034, baseUrl: 'http://127.0.0.1:8034/v1', apiKey: 'nkey', modelId: options.modelId, contextSize: options.contextSize, mtp: options.mtp, hostKvMib: 0, async stop() { return { confirmed: true }; }, stopSync() {} };
      },
    },
    createNinferWatchdogImpl: () => ({ start() {}, stop() {}, tick: async () => ({}), isRunning: () => false, settle: async () => {} }),
    resolveLaunchAccelerationImpl: () => ({ mode: 'off', reason: 'flag_off', extraArgs: [], drafter: '', vramHeadroomMb: 0 }),
  });
  service.options = {
    getLlamaServerManager: () => controller.getLlamaServerManager(),
    getNinferManager: () => controller.getNinferManager(),
  };
  assert.equal((await controller.getLlamaServerManager().ensureRunning({ modelTag: 'ornith:9b', modelPath: 'G:/models/ornith.gguf', profileId: '' })).state, 'ready');
  service.refreshes.length = 0;
  calls.length = 0;
  await loadModel(service, { model: 'qwen3.8-27b-nvfp4', engine_type: 'openai-compatible' });
  assert.deepEqual(calls.filter(([name]) => name.endsWith('.launch')).map(([name, detail]) => `${name} ${detail}`), ['ninfer.launch qwen3.8-27b-nvfp4']);
  assert.equal(calls.filter(([name]) => name === 'initialize').length, 1);
  assert.equal(controller.getLlamaServerManager().getStatus().state, 'stopped');
  assert.equal(controller.getLlamaServerManager().getStatus().stoppedBy, 'engine_switch');
  assert.deepEqual(service.refreshes, []);
  assert.equal(service._modelLifecycle.requested_model, 'qwen3.8-27b-nvfp4');
  assert.equal(service._modelTransitionDepth, 0);
});
