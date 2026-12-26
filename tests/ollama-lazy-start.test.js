'use strict';
// new-test-file: services/backend/ollama-lazy-start.js is a new surface (D2: Ollama starts on demand); its
// consumers' own test files hold the boot, preflight, list and tag-list cases.

const test = require('node:test');
const assert = require('node:assert/strict');

const lazyStart = require('../services/backend/ollama-lazy-start');
const {
  LIVENESS_TTL_MS,
  clearOllamaLivenessCache,
  ensureOllamaStarted,
  invalidateOllamaLiveness,
  isOllamaLive,
  markOllamaLive,
  ollamaBootDecision,
  ollamaOrigin,
  withOllamaLivenessCache,
} = require('../services/backend/ollama-lazy-start');
const { loadModel, unloadManagedModelForShutdown } = require('../services/backend/backend-runtime');
const { OllamaPullService } = require('../services/ollama-pull-service');

const { deferred } = require('./helpers/deferred');

const tick = () => new Promise((resolve) => setImmediate(resolve));

function fakeManager({ running = false, result = { started: true }, error = null, gate = null, owned = false } = {}) {
  const manager = {
    _host: '127.0.0.1',
    _port: 11434,
    _lifecycleGeneration: 0,
    _process: null,
    _ownedProcess: owned,
    running,
    startCalls: [],
    async _isRunning() { return manager.running; },
    async start(options) {
      manager.startCalls.push(options);
      if (gate) await gate.promise;
      if (error) throw error;
      manager.running = true;
      return result;
    },
  };
  return manager;
}

function fakeService(manager, extra = {}) {
  const logs = [];
  return {
    logs,
    ollamaManager: manager,
    _emitServiceLog: (level, event, details) => logs.push([level, event, details]),
    ...extra,
  };
}

test.beforeEach(() => {
  clearOllamaLivenessCache();
});

// ---- the boot decision ------------------------------------------------------------------------

const bootService = (engine, { startupModelLoad = true, defaultModel = 'qwen3:8b', openaiCompatible } = {}) => ({
  currentEngineType: engine,
  defaultModel,
  ollamaManager: { _host: '127.0.0.1', _port: 11434 },
  configService: {
    getState: () => ({ localEngines: { openaiCompatible: openaiCompatible || { port: 8033, apiUrl: '' } } }),
    getLocalEngines: () => ({ startupModelLoad }),
  },
});

test('boot starts Ollama only when it is the boot load target', () => {
  assert.deepEqual(ollamaBootDecision(bootService('ollama')), { start: true, reason: 'boot_load_target' });
  assert.deepEqual(ollamaBootDecision(bootService('ollama', { startupModelLoad: false })),
    { start: false, reason: 'startup_model_load_off' });
  assert.deepEqual(ollamaBootDecision(bootService('ollama', { defaultModel: '  ' })),
    { start: false, reason: 'no_default_model' });
  for (const engine of ['openai-compatible', 'chatgpt', 'api-provider', 'codex-cli', 'mock']) {
    assert.deepEqual(ollamaBootDecision(bootService(engine)), { start: false, reason: 'engine_not_ollama' }, engine);
  }
});

test('an openai-compatible endpoint that is Ollama\'s own /v1 still needs the daemon at boot', () => {
  const onOllama = bootService('openai-compatible', { openaiCompatible: { port: 8033, apiUrl: 'http://localhost:11434/v1' } });
  assert.deepEqual(ollamaBootDecision(onOllama), { start: true, reason: 'openai_compatible_on_ollama' });
  const off = bootService('openai-compatible', { startupModelLoad: false,
    openaiCompatible: { port: 8033, apiUrl: 'http://localhost:11434/v1' } });
  assert.equal(ollamaBootDecision(off).reason, 'startup_model_load_off');
});

test('the Ollama origin comes from the manager host and port, with the daemon defaults', () => {
  assert.equal(ollamaOrigin({ _host: '::1', _port: 11500 }), 'http://::1:11500');
  assert.equal(ollamaOrigin({}), 'http://127.0.0.1:11434');
  assert.equal(ollamaOrigin(null), 'http://127.0.0.1:11434');
});

// ---- ensureOllamaStarted ----------------------------------------------------------------------

test('concurrent callers share one start', async () => {
  const gate = deferred();
  const manager = fakeManager({ gate });
  const service = fakeService(manager);

  const calls = [
    ensureOllamaStarted(service, { reason: 'model_load' }),
    ensureOllamaStarted(service, { reason: 'pull' }),
    ensureOllamaStarted(service, { reason: 'settings_models', optional: true }),
  ];
  await tick();
  assert.equal(manager.startCalls.length, 1);
  gate.resolve();
  const results = await Promise.all(calls);

  assert.deepEqual(results, [{ started: true }, { started: true }, { started: true }]);
  assert.equal(manager.startCalls.length, 1);
  assert.deepEqual(manager.startCalls[0], { optional: false }, 'the first caller\'s optional flag is used');
  assert.deepEqual(service.logs.filter(([, event]) => event === 'ollama.on_demand_start').map(([, , d]) => d.reason),
    ['model_load']);
});

test('no start when the daemon already answers the port', async () => {
  const manager = fakeManager({ running: true });
  const service = fakeService(manager);

  const result = await ensureOllamaStarted(service, { reason: 'model_load' });

  assert.deepEqual(result, { started: false, external: true, ready: true });
  assert.equal(manager.startCalls.length, 0);
  assert.equal(service.logs.length, 0, 'nothing to log: nothing was started');
});

test('no start while the liveness cache holds a healthy answer', async () => {
  const manager = fakeManager({ running: false, owned: true });
  markOllamaLive(manager);

  const result = await ensureOllamaStarted(fakeService(manager), { reason: 'model_load' });

  assert.equal(result.ready, true);
  assert.equal(manager.startCalls.length, 0);
});

test('a failed start propagates, and the next caller starts again', async () => {
  const manager = fakeManager({ error: new Error('spawn exploded') });
  const service = fakeService(manager);

  await assert.rejects(ensureOllamaStarted(service, { reason: 'model_load' }), /spawn exploded/);
  await assert.rejects(ensureOllamaStarted(service, { reason: 'model_load' }), /spawn exploded/);
  assert.equal(manager.startCalls.length, 2, 'a rejected flight is not remembered');
});

test('a soft caller logs a failed start and carries on', async () => {
  const manager = fakeManager({ error: new Error('spawn exploded') });
  const service = fakeService(manager);

  const result = await ensureOllamaStarted(service, { reason: 'pull', soft: true });

  assert.deepEqual(result, { started: false, external: false, failed: true });
  const warned = service.logs.find(([, event]) => event === 'ollama.on_demand_start_failed');
  assert.equal(warned[0], 'WARN');
  assert.equal(warned[2].reason, 'pull');
});

test('a start result that carries a failure is the caller\'s to read, as at boot', async () => {
  const failure = { reason: 'startup_timeout' };
  const manager = fakeManager({ result: { started: false, external: false, failure } });
  manager.start = async () => ({ started: false, external: false, failure });

  const result = await ensureOllamaStarted(fakeService(manager), { reason: 'model_load' });

  assert.equal(result.failure, failure);
  assert.equal(isOllamaLive(manager), false, 'a failed start is never cached as live');
});

test('a host that does not own the engine lifecycle, or one that is stopping, starts nothing', async () => {
  for (const extra of [
    { hostPorts: { posture: { ownsEngineLifecycle: false } } },
    { _stopping: true },
    { _disposed: true },
  ]) {
    const manager = fakeManager();
    const result = await ensureOllamaStarted(fakeService(manager, extra), { reason: 'model_load' });
    assert.equal(result.skipped, true);
    assert.equal(manager.startCalls.length, 0);
  }
  assert.equal((await ensureOllamaStarted({}, { reason: 'x' })).skipped, true, 'no manager at all');
});

test('an optional caller does not repeat the lookup for an Ollama that is not installed', async () => {
  const manager = fakeManager({ result: { started: false, external: false, failure: { reason: 'not_found' } } });
  manager.start = async (options) => {
    manager.startCalls.push(options);
    return { started: false, external: false, failure: { reason: 'not_found' } };
  };
  const service = fakeService(manager);

  await ensureOllamaStarted(service, { reason: 'settings_models', optional: true });
  await ensureOllamaStarted(service, { reason: 'settings_models', optional: true });
  assert.equal(manager.startCalls.length, 1);

  await ensureOllamaStarted(service, { reason: 'model_load' });
  assert.equal(manager.startCalls.length, 2, 'a load always looks again');
});

// ---- the chat liveness cache -------------------------------------------------------------------

test('a healthy chat preflight is not repeated for 5 seconds, for a daemon Jenny started', async () => {
  const manager = fakeManager({ owned: true });
  const service = fakeService(manager);
  let probes = 0;
  const preflight = async () => { probes += 1; return true; };
  const now = performance.now();

  assert.equal(await withOllamaLivenessCache(service, 'ollama', preflight), true);
  assert.equal(await withOllamaLivenessCache(service, 'ollama', preflight), true);
  assert.equal(probes, 1, 'the second turn does not probe');

  assert.equal(isOllamaLive(manager, now + LIVENESS_TTL_MS + 1), false);
  assert.equal(await withOllamaLivenessCache(service, 'ollama', preflight), true);
  assert.equal(probes, 2, 'a stale entry probes again');
});

test('a transport error, a stop and a daemon exit or restart each drop the cached answer', () => {
  const manager = fakeManager({ owned: true });
  markOllamaLive(manager);
  assert.equal(isOllamaLive(manager), true);

  invalidateOllamaLiveness(manager); // an Ollama transport error on a chat turn
  assert.equal(isOllamaLive(manager), false);

  markOllamaLive(manager);
  manager._lifecycleGeneration += 1; // stop() bumps the generation
  assert.equal(isOllamaLive(manager), false);

  markOllamaLive(manager);
  manager._process = { pid: 4242 }; // a restart: a new child
  assert.equal(isOllamaLive(manager), false);

  markOllamaLive(manager);
  manager._process = null; // the child exited
  assert.equal(isOllamaLive(manager), false);
});

test('a failed preflight is never cached, and another engine bypasses the cache', async () => {
  const manager = fakeManager();
  const service = fakeService(manager);
  let probes = 0;

  await assert.rejects(withOllamaLivenessCache(service, 'ollama', async () => { probes += 1; throw new Error('down'); }));
  assert.equal(await withOllamaLivenessCache(service, 'ollama', async () => { probes += 1; return false; }), false);
  assert.equal(probes, 2);
  assert.equal(isOllamaLive(manager), false);

  assert.equal(await withOllamaLivenessCache(service, 'openai-compatible', async () => 'ran'), 'ran');
  assert.equal(isOllamaLive(manager), false);
});

test('a chat turn that fails sends Ollama liveness back to the probe', async () => {
  const { sendManagedChatTurnRequest } = require('../services/backend/managed-sidecar-chat-request');
  const manager = fakeManager({ owned: true });
  markOllamaLive(manager);
  const sendError = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
  const service = fakeService(manager, { sidecarClient: { chatSend: async () => { throw sendError; } } });
  const runtime = { setAutomaticCompactionContext() {}, getEventBase: () => ({}) };

  await assert.rejects(sendManagedChatTurnRequest(service, {
    controller: { signal: new AbortController().signal }, runtime, runtimeContinuation: null,
    runtimeOperationGateway: null, runtimeBudgetRequired: false, turnEventCollector: null,
    chatSendParams: { messages: [] }, executionAuthority: null, checkpointHistory: true,
    canonicalSessionMessages: [], contextPreferences: {}, sessionSummary: {}, requestId: 'r1',
    requestTraceId: 't1', streamId: 's1', resolvedSessionId: 'sess', engineType: 'ollama',
    streamWatchdog: { pauseForApproval: () => () => {}, getCeilings: () => ({ absoluteTimeoutMs: 1000 }), noteActivity() {} },
    activeTurnLease: { identity: {} }, turnStack: { second: false, view: service, sendFields: {} },
  }), (error) => error === sendError);

  assert.equal(isOllamaLive(manager), false);
});

test('an adopted daemon is probed on every turn: only a daemon Jenny started is trusted for 5 seconds', async () => {
  const manager = fakeManager();
  const service = fakeService(manager);
  let probes = 0;
  const preflight = async () => { probes += 1; return true; };

  await withOllamaLivenessCache(service, 'ollama', preflight);
  await withOllamaLivenessCache(service, 'ollama', preflight);

  assert.equal(probes, 2, 'an external daemon can die between turns without Jenny seeing it exit');
  assert.equal(isOllamaLive(manager), false);
});

// ---- the Settings tag list never waits on a start ---------------------------------------------------

test('the Settings tag list answers at once while a start that never settles is pending', async () => {
  const manager = fakeManager({ gate: deferred() });
  const service = fakeService(manager, { listModelsForEngine: async (engine) => ({ engine, data: [{ id: 'cached:1' }] }) });

  const listed = await Promise.race([
    lazyStart.listOllamaTagsWithoutWaiting(service),
    new Promise((resolve) => setTimeout(() => resolve('blocked'), 200)),
  ]);

  assert.deepEqual(listed, { engine: 'ollama', data: [{ id: 'cached:1' }] });
  assert.equal(manager.startCalls.length, 1, 'the start was still kicked in the background');
  assert.deepEqual(manager.startCalls[0], { optional: true });
});

test('a list read behind a closed library leaves a stopped daemon stopped', async () => {
  const manager = fakeManager();
  const service = fakeService(manager, { listModelsForEngine: async () => ({ data: [{ id: 'cached:1' }] }) });
  assert.deepEqual(await lazyStart.listOllamaTagsWithoutWaiting(service, { start: false }), { data: [{ id: 'cached:1' }] });
  await tick();
  assert.equal(manager.startCalls.length, 0);
});

test('a live daemon is listed without a start, and a failed background start is no rejection', async () => {
  const live = fakeManager({ running: true });
  const liveService = fakeService(live, { listModelsForEngine: async () => ({ data: [] }) });
  assert.deepEqual(await lazyStart.listOllamaTagsWithoutWaiting(liveService), { data: [] });
  assert.equal(live.startCalls.length, 0);

  const down = fakeManager({ error: new Error('spawn exploded') });
  const downService = fakeService(down, { listModelsForEngine: async () => ({ data: [] }) });
  const rejections = [];
  const onRejection = (reason) => rejections.push(reason);
  process.on('unhandledRejection', onRejection);
  try {
    await lazyStart.listOllamaTagsWithoutWaiting(downService);
    await tick();
    await tick();
  } finally {
    process.off('unhandledRejection', onRejection);
  }
  assert.deepEqual(rejections, []);
  assert.ok(downService.logs.some(([, event]) => event === 'ollama.on_demand_start_failed'));
});

// ---- the consumers that start the daemon on demand ----------------------------------------------

test('an Ollama load starts the daemon before its VRAM check reads it', async (t) => {
  const manager = fakeManager();
  const events = [];
  const startOnce = manager.start;
  manager.start = async (options) => { events.push('start'); return startOnce(options); };
  t.mock.method(globalThis, 'fetch', async (url) => {
    events.push(`fetch:${new URL(String(url)).pathname}`);
    return { ok: true, json: async () => ({ models: [] }) };
  });
  const service = {
    ...fakeService(manager),
    activeStreams: new Map(),
    currentEngineType: 'ollama',
    currentModel: '',
    providerIntegrationRegistry: null,
    vramLoadPreflight: { sampleDevice: async () => null, check: async () => ({ ok: true }) },
    configService: { getState: () => ({}), getLocalEngines: () => ({}) },
    async _initializeManagedSidecar() { events.push('initialize'); },
    async refreshStatusSnapshot() {},
  };

  await loadModel(service, { model: 'qwen3:8b', engine_type: 'ollama' });

  assert.equal(events[0], 'start');
  assert.ok(events.includes('fetch:/api/tags'));
  assert.ok(events.indexOf('start') < events.indexOf('fetch:/api/tags'));
  assert.ok(events.indexOf('fetch:/api/tags') < events.indexOf('initialize'));
});

test('a load of a model on another engine leaves a stopped daemon alone', async () => {
  const manager = fakeManager();
  const service = {
    ...fakeService(manager),
    activeStreams: new Map(),
    currentEngineType: 'ollama',
    currentModel: '',
    providerIntegrationRegistry: null,
    configService: { getState: () => ({}), getLocalEngines: () => ({}) },
    async _initializeManagedSidecar() {},
    async refreshStatusSnapshot() {},
  };

  await loadModel(service, { model: 'gpt-x', engine_type: 'chatgpt' }).catch(() => null);

  assert.equal(manager.startCalls.length, 0);
});

test('a pull waits for the daemon its late-bound start brings up, then runs', async () => {
  const gate = deferred();
  const manager = fakeManager({ gate });
  const backend = fakeService(manager);
  const spawned = [];
  const child = { stdout: { on() {} }, stderr: { on() {} }, once() {}, kill() {}, pid: 0 };
  const pulls = new OllamaPullService({
    ensureDaemon: (options) => ensureOllamaStarted(backend, { soft: true, ...options }),
    spawnImpl: (command, args) => { spawned.push(args); return child; },
    fileExists: () => true,
    platform: 'win32',
    env: {},
  });

  const entry = pulls.start({ model: 'qwen3:8b' });
  await tick();
  assert.equal(manager.startCalls.length, 1, 'the pull asked for the daemon');
  assert.deepEqual(spawned, [], 'and has not run `ollama pull` (it would start the tray app) yet');
  assert.equal(entry.status, 'running');

  gate.resolve();
  await tick();
  assert.deepEqual(spawned, [['pull', 'qwen3:8b']]);
});

test('a pull cancelled while the daemon starts never spawns the CLI', async () => {
  const gate = deferred();
  const backend = fakeService(fakeManager({ gate }));
  const spawned = [];
  const pulls = new OllamaPullService({
    ensureDaemon: (options) => ensureOllamaStarted(backend, { soft: true, ...options }),
    spawnImpl: (command, args) => { spawned.push(args); return { stdout: {}, stderr: {}, once() {} }; },
    fileExists: () => true,
    platform: 'win32',
    env: {},
  });

  pulls.start({ model: 'qwen3:8b' });
  const cancelled = await pulls.cancel({ model: 'qwen3:8b' });
  gate.resolve();
  await tick();

  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.termination_confirmed, true);
  assert.deepEqual(spawned, []);
});

test('with no backend reachable a pull runs at once, as before', () => {
  const spawned = [];
  const pulls = new OllamaPullService({
    spawnImpl: (command, args) => { spawned.push(args); return { stdout: { on() {} }, stderr: { on() {} }, once() {} }; },
    fileExists: () => true,
    platform: 'win32',
    env: {},
  });

  pulls.start({ model: 'qwen3:8b' });

  assert.deepEqual(spawned, [['pull', 'qwen3:8b']]);
});

// ---- shutdown -----------------------------------------------------------------------------------

function shutdownService(overrides = {}) {
  const calls = [];
  return {
    calls,
    currentModel: 'qwen3:8b',
    currentEngineType: 'ollama',
    sidecarManager: { mode: 'managed-dev', getStatus: () => ({ phase: 'ready' }) },
    async unloadModel(options) { calls.push(['unloadModel', options]); },
    _emitServiceLog() {},
    ...overrides,
  };
}

test('shutdown unloads a loaded Ollama model', async () => {
  const service = shutdownService();
  assert.equal(await unloadManagedModelForShutdown(service), true);
  assert.deepEqual(service.calls, [['unloadModel', { shutdown: true }]]);
});

test('shutdown sends no unload for no model or for a non-Ollama engine', async () => {
  for (const overrides of [
    { currentModel: '' },
    { currentEngineType: 'openai-compatible' },
    { currentEngineType: 'chatgpt' },
    { currentEngineType: '' },
  ]) {
    const service = shutdownService(overrides);
    assert.equal(await unloadManagedModelForShutdown(service), false, JSON.stringify(overrides));
    assert.deepEqual(service.calls, []);
  }
});
