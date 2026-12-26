'use strict';

// Managed llama-server engine switching in loadModel: unload Ollama first,
// launch through the manager, persist the selection only after the sidecar
// accepted the engine, stop the server when another engine takes over.
const test = require('node:test');
const assert = require('node:assert/strict');

const { loadModel } = require('../services/backend/backend-runtime');
const { isModelTransitionActive, managedLoadPatch } = require('../services/backend/managed-engine-load');
const { modelLifecycleCoordinatorFor } = require('../services/backend/model-lifecycle-coordinator');
const { vramRefusalError } = require('../services/backend/vram-load-preflight');
const { managedModelKey } = require('../services/shell-config-engines');

test('managed load failures carry their cause while a reused server remains unloaded', () => {
  for (const [state, lastError, expectedCause] of [
    ['stopped', 'llama_server_exited:1', 'other'],
    ['crashed', 'llama_server_readiness_timeout', 'timeout'],
    ['failed', 'failed to allocate memory', 'out_of_memory'],
    ['ready', '', null],
  ]) {
    const service = {};
    service._modelLifecycle = managedLoadPatch(service, { state: 'starting', alias: 'qwen3:8b' });
    const patch = managedLoadPatch(service, { state, lastError, reused: state === 'ready' });
    assert.equal(patch.state, expectedCause ? 'unavailable' : 'unloaded');
    assert.equal(patch.failure?.cause ?? null, expectedCause);
    if (expectedCause) assert.equal(patch.failure.model, 'qwen3:8b');
  }
});

// Every initialize carries the load's AbortSignal (a newer request cancels it); the call log keeps the rest.
function withoutSignal({ signal, ...rest }) {
  assert.ok(signal instanceof AbortSignal, 'the initialize call carries the load signal');
  return rest;
}

const GAME_REFUSAL = {
  reason: 'vram_in_use',
  message: 'qwen3:8b needs about 20.0 GB of GPU memory, but only 2.0 GB is free. Using it now: game.exe (14.0 GB). Close them, then load the model again.',
  holders: [{ pid: 7100, name: 'game.exe', mb: 14336, liveRun: true, liveRunPid: 7100 }],
};
const gameService = (refusal = GAME_REFUSAL) => ({
  vramLoadPreflight: { getLastRefusal: () => refusal },
  runView: { projectForPid: (pid) => (pid === 7100 ? 'proj-1' : '') },
});

test('row 197 R3b: a managed launch the free-memory check refused carries its own words and the live run', () => {
  const service = gameService();
  service._modelLifecycle = managedLoadPatch(service, { state: 'starting', alias: 'qwen3:8b' });
  const patch = managedLoadPatch(service, { state: 'failed', lastError: 'vram_in_use' });
  assert.equal(patch.state, 'unavailable');
  assert.equal(patch.failure.cause, 'out_of_memory');
  assert.equal(patch.failure.message, GAME_REFUSAL.message.slice(0, 240));
  assert.deepEqual(patch.failure.live_run, { project_id: 'proj-1', program: 'game.exe' });
  // No refusal on record: the code stays the message and there is no live run.
  const bare = { vramLoadPreflight: { getLastRefusal: () => null } };
  bare._modelLifecycle = managedLoadPatch(bare, { state: 'starting', alias: 'qwen3:8b' });
  const quiet = managedLoadPatch(bare, { state: 'failed', lastError: 'vram_in_use' });
  assert.equal(quiet.failure.message, 'vram_in_use');
  assert.equal(Object.hasOwn(quiet.failure, 'live_run'), false);
  // Any other error is untouched even when a refusal is on record.
  const other = gameService();
  other._modelLifecycle = managedLoadPatch(other, { state: 'starting', alias: 'qwen3:8b' });
  const exited = managedLoadPatch(other, { state: 'failed', lastError: 'llama_server_exited:1' });
  assert.equal(exited.failure.message, 'llama_server_exited:1');
  assert.equal(Object.hasOwn(exited.failure, 'live_run'), false);
});

function makeManagedLlamaLoadService({ managerState = 'ready', managerError = '', ensureState = 'ready',
  enabled = true, perModelEngine = 'llama-server', unloadError = null, fallbackAfterInit = null,
  lastUsedTag = 'ornith-9b', stopError = '', ollamaManager } = {}) {
  const calls = [], logs = [];
  const entry = { engine: perModelEngine, modelPath: 'G:\\models\\ornith.gguf', tag: '', mtp: { mode: 'mtp' } };
  const managed = { enabled, profileId: 'balanced', lastUsedTag, perModel: { 'ornith-9b': entry } };
  const manager = {
    getStatus: () => ({ state: managerState, lastError: managerError }),
    async ensureRunning(spec) { calls.push(['ensureRunning', spec]); return { state: ensureState, lastError: 'launch failed' }; },
    async stop() { calls.push(['stop']); return { state: 'stopped', lastError: stopError }; },
  };
  const service = {
    calls, logs, ollamaManager, currentEngineType: 'ollama', currentModel: 'old:latest', _lastEngineFallback: null,
    providerIntegrationRegistry: null,
    options: { getLlamaServerManager: () => manager },
    sidecarClient: { async modelsUnload(model) { calls.push(['modelsUnload', model]); if (unloadError) throw unloadError; } },
    configService: { getState: () => ({ preferredEngineType: 'openai-compatible' }), getLocalEngines: () => ({ openaiCompatible: { managed } }), updatePreferredEngineType(type) { calls.push(['updatePreferredEngineType', type]); }, updateManagedLlamaServer(patch) { calls.push(['updateManagedLlamaServer', patch]); } },
    _emitServiceLog(level, event, details) { logs.push({ level, event, details }); },
    async _initializeManagedSidecar(options) { calls.push(['initialize', withoutSignal(options)]); service._lastEngineFallback = fallbackAfterInit; },
    async refreshStatusSnapshot() { return null; },
  };
  return service;
}

test('a managed GGUF overrides the derived Ollama engine before sidecar initialization', async () => {
  const service = makeManagedLlamaLoadService();
  const model = 'qwen3.8-27b-ud-q6_k';
  const managed = service.configService.getLocalEngines().openaiCompatible.managed;
  managed.perModel[managedModelKey(model)] = { ...managed.perModel['ornith-9b'] };
  service.configService.getState = () => ({ preferredEngineType: 'ollama' });
  service._modelEngineHints = new Map();
  await loadModel(service, model);
  assert.deepEqual(service.calls.find(([name]) => name === 'initialize'), [
    'initialize', { reason: 'model_load', requestedModel: model, requestedEngineType: 'openai-compatible' },
  ]);
  assert.equal(service.calls.some(([name]) => name === 'ensureRunning'), true);
  assert.equal(service.calls.some(([name]) => name === 'stop'), false);
  assert.deepEqual(service.logs.find(({ event }) => event === 'backend.model_load_engine_hint_overridden'), {
    level: 'INFO', event: 'backend.model_load_engine_hint_overridden',
    details: { model, requested_engine: 'ollama', managed_kind: 'llama-server', source: '' },
  });
});

test('an explicit or catalog-hinted Ollama engine for a tag that is also managed keeps Ollama', async () => {
  for (const [request, hints] of [
    [{ model: 'ornith:9b', engine_type: 'ollama' }, new Map()],
    ['ornith:9b', new Map([['ornith:9b', 'ollama']])],
  ]) {
    const service = makeManagedLlamaLoadService();
    service._modelEngineHints = hints;
    await loadModel(service, request);
    assert.deepEqual(service.calls.find(([name]) => name === 'initialize'), [
      'initialize', { reason: 'model_load', requestedModel: 'ornith:9b', requestedEngineType: 'ollama' },
    ]);
    assert.equal(service.logs.some(({ event }) => event === 'backend.model_load_engine_hint_overridden'), false);
  }
});
test('managed llama-server load unloads Ollama, starts the server, and persists the selection after initialization', async () => {
  const service = makeManagedLlamaLoadService();
  await loadModel(service, { model: 'ornith:9b', engine_type: 'openai-compatible' });
  assert.deepEqual(service.calls, [
    ['modelsUnload', 'old:latest'],
    ['ensureRunning', { modelTag: 'ornith:9b', modelPath: 'G:\\models\\ornith.gguf', profileId: 'balanced', mtp: { mode: 'mtp' } }],
    ['initialize', { reason: 'model_load', requestedModel: 'ornith:9b', requestedEngineType: 'openai-compatible' }],
    ['updatePreferredEngineType', 'openai-compatible'],
    ['updateManagedLlamaServer', {
      lastUsedTag: 'ornith-9b',
      perModel: { 'ornith-9b': { engine: 'llama-server', modelPath: 'G:\\models\\ornith.gguf', tag: 'ornith:9b', mtp: { mode: 'mtp' } } },
    }],
  ]);
});
test('managed llama-server load persists nothing when the sidecar falls back after the server came up', async () => {
  const service = makeManagedLlamaLoadService({ fallbackAfterInit: { reason: 'sidecar refused', requested_engine: 'openai-compatible' } });
  await assert.rejects(loadModel(service, { model: 'ornith:9b', engine_type: 'openai-compatible' }), /Could not load openai-compatible engine/);
  assert.deepEqual(service.calls.map(([name]) => name), ['modelsUnload', 'ensureRunning', 'initialize']);
});
test('managed llama-server load continues after an unload failure only when the Ollama daemon is confirmed down, then stops on launch failure', async () => {
  const service = makeManagedLlamaLoadService({
    ensureState: 'crashed',
    unloadError: new Error('unload failed'),
    ollamaManager: { isConfirmedDown: async () => true },
  });
  await assert.rejects(
    loadModel(service, { model: 'ornith:9b', engine_type: 'openai-compatible' }),
    /Could not start llama-server for "ornith:9b": launch failed/
  );
  assert.deepEqual(service.calls.map(([name]) => name), ['modelsUnload', 'ensureRunning']);
  assert.equal(service.logs.some(({ event }) => event === 'backend.engine_switch_unload_failed'), true);
});

// Any unload failure leaves GPU residency unknown unless the daemon is positively down.
test('managed llama-server load stops after a generic unload failure when the daemon is not known to be down', async () => {
  const service = makeManagedLlamaLoadService({ unloadError: new Error('unload failed') });
  await assert.rejects(
    loadModel(service, { model: 'ornith:9b', engine_type: 'openai-compatible' }),
    /could not be confirmed evicted.*aborted so the GPU is not double-loaded/i
  );
  assert.deepEqual(service.calls.map(([name]) => name), ['modelsUnload']);
});

test('managed llama-server load stops after a timed-out unload', async () => {
  const unloadError = Object.assign(new Error('unload timed out'), { category: 'timeout' });
  const service = makeManagedLlamaLoadService({ unloadError });
  await assert.rejects(
    loadModel(service, { model: 'ornith:9b', engine_type: 'openai-compatible' }),
    /could not be confirmed evicted.*aborted so the GPU is not double-loaded/i
  );
  assert.deepEqual(service.calls.map(([name]) => name), ['modelsUnload']);
  assert.equal(service.logs.some(({ event }) => event === 'backend.engine_switch_unload_failed'), true);
});

test('non-managed openai-compatible loads never launch the managed server and stop a live one', async () => {
  for (const options of [{ perModelEngine: 'ollama' }, { enabled: false }]) {
    const idle = makeManagedLlamaLoadService({ ...options, managerState: 'stopped', lastUsedTag: '' });
    await loadModel(idle, { model: 'ornith:9b', engine_type: 'openai-compatible' });
    assert.deepEqual(idle.calls.map(([name]) => name), ['initialize']);
    // A user-run endpoint takes the GPU over from a running managed server.
    const live = makeManagedLlamaLoadService(options);
    await loadModel(live, { model: 'ornith:9b', engine_type: 'openai-compatible' });
    assert.deepEqual(live.calls, [['stop'], ['initialize', { reason: 'model_load', requestedModel: 'ornith:9b', requestedEngineType: 'openai-compatible' }], ['updateManagedLlamaServer', { lastUsedTag: '' }]]);
  }
});

test('switching to Ollama stops an active llama-server first, then forgets the autostart target and pins ollama', async () => {
  const active = makeManagedLlamaLoadService();
  await loadModel(active, { model: 'ornith:9b', engine_type: 'ollama' });
  assert.deepEqual(active.calls.map(([name]) => name), ['stop', 'initialize', 'updateManagedLlamaServer', 'updatePreferredEngineType']);
  assert.deepEqual(active.calls[2], ['updateManagedLlamaServer', { lastUsedTag: '' }]);
  assert.deepEqual(active.calls[3], ['updatePreferredEngineType', 'ollama']);
  assert.equal(active.logs.some(({ event }) => event === 'backend.engine_switch_stop_llama_server'), true);
  // A server that is already down still gets the pin moved off openai-compatible;
  // with no autostart target persisted there is nothing to forget.
  const stopped = makeManagedLlamaLoadService({ managerState: 'stopped', lastUsedTag: '' });
  await loadModel(stopped, { model: 'ornith:9b', engine_type: 'ollama' });
  assert.deepEqual(stopped.calls.map(([name]) => name), ['initialize', 'updatePreferredEngineType']);
  // A parked launch failure is cleared by a stop even though the state is 'stopped'.
  const failed = makeManagedLlamaLoadService({ managerState: 'stopped', managerError: 'llama_server_binary_not_found' });
  await loadModel(failed, { model: 'ornith:9b', engine_type: 'ollama' });
  assert.deepEqual(failed.calls.map(([name]) => name), ['stop', 'initialize', 'updateManagedLlamaServer', 'updatePreferredEngineType']);
  // A stop that could not be confirmed is a WARN, not a success line, and aborts the switch.
  const unconfirmed = makeManagedLlamaLoadService({ stopError: 'stop_unconfirmed' });
  await assert.rejects(
    loadModel(unconfirmed, { model: 'ornith:9b', engine_type: 'ollama' }),
    /managed llama-server could not be confirmed stopped/
  );
  assert.deepEqual(unconfirmed.calls.map(([name]) => name), ['stop']);
  const stopLogs = unconfirmed.logs.filter(({ event }) => event.startsWith('backend.engine_switch_stop_llama_server'));
  assert.deepEqual(stopLogs.map(({ level, event }) => [level, event]), [['WARN', 'backend.engine_switch_stop_llama_server_failed']]);
  assert.equal(stopLogs[0].details.message, 'stop_unconfirmed');
  // A failed Ollama load persists nothing.
  const fell = makeManagedLlamaLoadService({ fallbackAfterInit: { reason: 'ollama down', requested_engine: 'ollama' } });
  await assert.rejects(loadModel(fell, { model: 'ornith:9b', engine_type: 'ollama' }), /Could not load ollama engine/);
  assert.deepEqual(fell.calls.map(([name]) => name), ['stop', 'initialize']);
});

test('a cloud load stops a live llama-server but keeps its boot target and the engine pin', async () => {
  // A cloud model never starts at boot: forgetting the local target left the next
  // launch pinned to openai-compatible with nothing to start ("Model failed to load").
  for (const engine of ['chatgpt', 'codex-cli']) {
    const service = makeManagedLlamaLoadService();
    await loadModel(service, { model: engine === 'chatgpt' ? 'gpt-6-astra' : 'codex-cli/gpt-6-astra', engine_type: engine });
    assert.deepEqual(service.calls.map(([name]) => name), ['stop', 'initialize'], engine);
  }
});

test('row 197 R3b: an Ollama refusal is thrown before anything starts and leaves the model lifecycle untouched', async () => {
  const service = makeManagedLlamaLoadService();
  Object.assign(service, gameService(), { _modelLifecycle: { state: 'ready', failure: null } });
  service.vramLoadPreflight.check = async () => ({ ok: false, ...GAME_REFUSAL });
  await assert.rejects(loadModel(service, { model: 'ornith:9b', engine_type: 'ollama' }), (error) => {
    assert.equal(error.code, 'vram_in_use');
    assert.equal(error.vramRefusal.holders[0].liveRunPid, 7100);
    return true;
  });
  // Nothing was stopped or initialized, and no lifecycle failure was recorded: the thrown error is the only carrier.
  assert.deepEqual(service.calls, []);
  assert.deepEqual(service._modelLifecycle, { state: 'ready', failure: null });
});

test('C8: a managed load the pre-stop check refuses stops neither the running server nor Ollama', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const fetched = [];
  globalThis.fetch = async (url) => { fetched.push(String(url)); return { ok: true, json: async () => ({ models: [] }) }; };
  // Server A runs for the chat; Jenny's own Ollama daemon is up too.
  const service = makeManagedLlamaLoadService({ ollamaManager: { _ownedProcess: { pid: 9 }, _port: 11500 } });
  service.currentEngineType = 'openai-compatible';
  service.options.getLlamaServerManager().getStatus = () => ({ state: 'ready', lastError: '', pid: 4321 });
  const requests = [];
  Object.assign(service, gameService());
  service.vramLoadPreflight.check = async (request) => { requests.push(request); return { ok: false, ...GAME_REFUSAL }; };

  await assert.rejects(loadModel(service, { model: 'ornith:9b', engine_type: 'openai-compatible' }), (error) => {
    assert.equal(error.code, 'vram_in_use');
    assert.equal(error.category, 'model_busy');
    return true;
  });

  assert.deepEqual(service.calls, [], 'no stop, no Ollama unload, no launch, no initialize');
  assert.deepEqual(fetched, [], 'no stray Ollama eviction either');
  assert.equal(requests.length, 1);
  assert.deepEqual([requests[0].engine, requests[0].model], ['llama-server', 'ornith:9b']);
  assert.ok(requests[0].reclaimPids.includes(4321), 'the server this load replaces counts as free');
  assert.equal(isModelTransitionActive(service), false);
});

test('a model that cannot start is refused before the running one is stopped', async () => {
  const service = makeManagedLlamaLoadService();
  service.options.getLlamaServerManager().launchBlocker = async (target) => {
    assert.deepEqual(target, { modelTag: 'ornith:9b', modelPath: 'G:\\models\\ornith.gguf' });
    return 'llama_server_binary_not_found';
  };
  await assert.rejects(loadModel(service, { model: 'ornith:9b', engine_type: 'openai-compatible' }), /llama_server_binary_not_found/);
  assert.deepEqual(service.calls, [], 'nothing was unloaded, stopped or started');
  assert.equal(service.currentModel, 'old:latest');
});

test('a model that cannot start leaves the load in flight running', async () => {
  const service = makeManagedLlamaLoadService({ managerState: 'stopped', lastUsedTag: '' });
  const manager = service.options.getLlamaServerManager();
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  manager.launchBlocker = async ({ modelTag }) => (modelTag === 'ornith:9b' ? '' : 'llama_server_binary_not_found');
  manager.ensureRunning = async () => { entered.resolve(); await finish.promise; return { state: 'ready', lastError: '' }; };
  manager.stop = async () => { service.calls.push(['stop']); return { state: 'stopped', lastError: '' }; };
  const managed = service.configService.getLocalEngines().openaiCompatible.managed;
  managed.perModel['gone-1b'] = { ...managed.perModel['ornith-9b'] };
  const load = loadModel(service, { model: 'ornith:9b', engine_type: 'openai-compatible' });
  await entered.promise;
  await assert.rejects(loadModel(service, { model: 'gone:1b', engine_type: 'openai-compatible' }), /llama_server_binary_not_found/);
  assert.equal(service.calls.some(([name]) => name === 'stop'), false);
  finish.resolve();
  await load;
});

test('a load replaced while its server starts stops that server and ends superseded', async () => {
  const service = makeManagedLlamaLoadService({ managerState: 'stopped', lastUsedTag: '' });
  const manager = service.options.getLlamaServerManager();
  const startEntered = Promise.withResolvers();
  const finishStart = Promise.withResolvers();
  manager.ensureRunning = async (spec) => {
    service.calls.push(['ensureRunning', spec.modelTag]);
    startEntered.resolve();
    await finishStart.promise;
    return { state: 'ready', lastError: '' };
  };
  manager.stop = async (options) => { service.calls.push(['stop', options]); return { state: 'stopped', lastError: '' }; };

  const load = loadModel(service, { model: 'ornith:9b', engine_type: 'openai-compatible' });
  const settled = assert.rejects(load, (error) => error.superseded === true && error.category === 'cancelled');
  await startEntered.promise;
  assert.equal(isModelTransitionActive(service), true, 'servers stopped mid-switch must not re-broker');
  modelLifecycleCoordinatorFor(service).close('test');
  finishStart.resolve();
  await settled;

  assert.deepEqual(service.calls, [
    ['modelsUnload', 'old:latest'], ['ensureRunning', 'ornith:9b'], ['stop', { stoppedBy: 'engine_switch' }],
  ]);
  assert.equal(isModelTransitionActive(service), false);
  assert.equal(service.calls.some(([name]) => name === 'initialize' || name === 'updateManagedLlamaServer'), false);
});

// A real model switch through the real runtime-shutdown controller and the real
// llama-server manager (fake lifecycle): the sidecar initializes once, after the
// new server is up; the server's own ready and stop never re-broker mid-switch.
function makeSwitchingService() {
  const { createRuntimeShutdownController } = require('../services/main/runtime-shutdown');
  const llamaLifecycle = require('../services/llama-server-lifecycle');
  const calls = [];
  const refreshes = [];
  const managed = {
    enabled: true, profileId: '', lastUsedTag: 'ornith-9b',
    perModel: {
      'ornith-9b': { engine: 'llama-server', modelPath: 'G:/models/ornith.gguf', tag: '', mtp: null },
      'gemma4-12b': { engine: 'llama-server', modelPath: 'G:/models/gemma.gguf', tag: '', mtp: null },
    },
  };
  const service = {
    calls, refreshes, currentEngineType: 'openai-compatible', currentModel: '', _lastEngineFallback: null,
    providerIntegrationRegistry: null,
    options: {},
    sidecarClient: { async modelsUnload() {} },
    sidecarManager: { getStatus: () => ({ phase: 'ready' }) },
    configService: {
      getState: () => ({ preferredEngineType: 'openai-compatible', featureOverrides: {} }),
      getLocalEngines: () => ({ openaiCompatible: { managed } }),
      updatePreferredEngineType() {}, updateManagedLlamaServer() {},
    },
    _modelLifecycle: { state: 'unloaded' },
    emit() {},
    _emitServiceLog() {},
    async _initializeManagedSidecar(options) { calls.push(['initialize', withoutSignal(options)]); },
    async refreshManagedConfig(reason) { refreshes.push(reason); },
    async refreshStatusSnapshot() { return null; },
  };
  const controller = createRuntimeShutdownController({
    app: { getPath: () => 'C:/jenny-user-data' },
    modelFileExists: () => true,
    processRef: { env: {}, resourcesPath: '' },
    rootDir: 'C:/jenny-repo',
    getShellConfigService: () => ({ getLocalEngines: () => service.configService.getLocalEngines(), getState: () => service.configService.getState() }),
    getBackendService: () => service,
    llamaServerLifecycleImpl: {
      ...llamaLifecycle,
      sweepStaleApiKeyFiles() {},
      resolveBinaryPath: () => 'C:/llama/llama-server.exe',
      async startLlamaServer(options) {
        calls.push(['launch', options.modelTag]);
        return { pid: 4321, reused: false, apiKey: 'key', baseUrl: `http://127.0.0.1:${options.port}/v1`, async stop() { return { confirmed: true }; }, stopSync() {} };
      },
    },
    resolveLaunchAccelerationImpl: () => ({ mode: 'off', reason: 'flag_off', extraArgs: [], drafter: '', vramHeadroomMb: 0 }),
  });
  service.options.getLlamaServerManager = () => controller.getLlamaServerManager();
  return service;
}

test('a llama-server model switch runs one sidecar initialize and no key re-broker, and the clock covers the new load', async () => {
  const service = makeSwitchingService();
  const manager = service.options.getLlamaServerManager();
  assert.equal((await manager.ensureRunning({ modelTag: 'ornith:9b', modelPath: 'G:/models/ornith.gguf', profileId: '' })).state, 'ready');
  // Outside a switch the server's ready still brokers its key.
  assert.deepEqual(service.refreshes, ['llama_server_ready']);
  service.refreshes.length = 0;
  service.calls.length = 0;
  await loadModel(service, { model: 'gemma4:12b', engine_type: 'openai-compatible' });
  assert.deepEqual(service.calls.map(([name, detail]) => (name === 'launch' ? `launch ${detail}` : name)), ['launch gemma4:12b', 'initialize']);
  assert.deepEqual(service.refreshes, []);
  assert.equal(service._modelLifecycle.requested_model, 'gemma4:12b');
  assert.equal(service._modelTransitionDepth, 0);
});

test('the transition marker is released when the switch fails', async () => {
  const service = makeSwitchingService();
  service._initializeManagedSidecar = async () => { throw new Error('sidecar refused'); };
  await assert.rejects(loadModel(service, { model: 'ornith:9b', engine_type: 'openai-compatible' }), /sidecar refused/);
  assert.equal(service._modelTransitionDepth, 0);
});
