'use strict';

// 2026-09-22: with llama-server as the engine, sidecar initialize waited
// ~8.8 s on Ollama's GPU discovery it never uses. D2 (owner, final): Ollama is lazy
// at boot unless it is the boot load target, so another engine never starts it.

const test = require('node:test');
const assert = require('node:assert/strict');

const { startBackendService } = require('../services/backend/local-engine-lifecycle');

const { deferred } = require('./helpers/deferred');

function makeService({ engine, openaiCompatible = { port: 8033, apiUrl: '' } }) {
  const calls = [];
  const logs = [];
  const ollamaGate = deferred();
  const sidecarStatus = { phase: 'ready', pid: 41, baseUrl: 'http://127.0.0.1:8765' };
  const service = {
    activeStreams: new Map(),
    calls,
    logs,
    ollamaGate,
    configService: { getState: () => ({ localEngines: { openaiCompatible } }) },
    currentEngineType: engine,
    currentModel: '',
    defaultModel: '',
    ollamaManager: {
      _host: '127.0.0.1',
      _port: 11434,
      async start(options) {
        calls.push('ollama:start');
        this.startOptions = options;
        await ollamaGate.promise;
        calls.push('ollama:settled');
        return { started: true };
      },
    },
    sidecarManager: {
      isStopping: false,
      getStatus: () => sidecarStatus,
      async start() { calls.push('sidecar:start'); return sidecarStatus; },
    },
    emit() {},
    _emitServiceLog(level, event, details) { logs.push([level, event, details]); },
    async _initializeManagedSidecar() { calls.push('sidecar:initialize'); },
    _autoLoadDefaultModel() { calls.push('model:autoLoad'); },
    async refreshStatusSnapshot() {},
    async restoreAuthState() {},
    _schedulePendingSessionMigrations() {},
  };
  return service;
}

for (const [label, engine] of [
  ['a llama-server engine', 'openai-compatible'],
  ['the ChatGPT engine', 'chatgpt'],
  ['an API provider engine', 'api-provider'],
  ['the Codex CLI engine', 'codex-cli'],
]) test(`${label} boots without starting Ollama`, async () => {
  const service = makeService({ engine });
  const progress = [];

  await startBackendService(service, { onProgress: (phase) => progress.push(phase) });

  assert.equal(service.calls.includes('ollama:start'), false, 'no daemon, no conflict scan');
  assert.ok(service.calls.includes('sidecar:initialize'));
  const deferred = service.logs.filter(([, event]) => event === 'ollama.auto_start_deferred');
  assert.deepEqual(deferred.map(([level, , details]) => [level, details.reason]), [['INFO', 'engine_not_ollama']]);
  assert.ok(progress.includes('ollama_ready'), 'the ollama_ready phase still reports, as skipped');
  assert.equal(progress.includes('ollama_start'), false);
});

for (const [label, engine, openaiCompatible, decoupled] of [
  ['the Ollama engine (coupled kill switch)', 'ollama', undefined, false],
  ['an openai-compatible endpoint on Ollama /v1', 'openai-compatible', { port: 8033, apiUrl: 'http://localhost:11434/v1' }, true],
]) {
  test(`${label} still joins the Ollama start before initialize`, async () => {
    const service = makeService({ engine, openaiCompatible });
    service.featureFlags = { decoupled_startup_load: decoupled };
    service.defaultModel = 'qwen3:8b';
    const progress = [];
    const starting = startBackendService(service, { onProgress: (phase) => progress.push(phase) });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(service.calls.includes('sidecar:initialize'), false);

    service.ollamaGate.resolve();
    await starting;
    assert.ok(service.calls.indexOf('ollama:settled') < service.calls.indexOf('sidecar:initialize'));
    assert.deepEqual(service.ollamaManager.startOptions, { optional: false });
    assert.ok(progress.includes('ollama_ready'));
  });
}

test('the Ollama engine with decoupled startup runs sidecar initialize before Ollama finishes starting', async () => {
  const service = makeService({ engine: 'ollama' });
  service.defaultModel = 'qwen3:8b';
  const progress = [];
  const starting = startBackendService(service, { onProgress: (phase) => progress.push(phase) });
  await starting;
  assert.ok(service.calls.includes('sidecar:initialize'), 'sidecar initializes before Ollama settles');
  assert.equal(service.calls.includes('ollama:settled'), false, 'Ollama start still in flight');
  assert.deepEqual(service.ollamaManager.startOptions, { optional: false });
  service.ollamaGate.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(progress.includes('ollama_ready'));
});

// D2 (owner, final): Ollama is fully lazy at boot unless it is the boot load target.
function withLocalEngines(service, localEngines) {
  service.configService = {
    getState: () => ({ localEngines: { openaiCompatible: { port: 8033, apiUrl: '' } } }),
    getLocalEngines: () => localEngines,
  };
  return service;
}

test('startupModelLoad off does not start Ollama and logs why', async () => {
  const service = withLocalEngines(makeService({ engine: 'ollama' }), { startupModelLoad: false });
  service.defaultModel = 'qwen3:8b';
  service.ollamaGate.resolve();
  const progress = [];

  await startBackendService(service, { onProgress: (phase) => progress.push(phase) });

  assert.equal(service.calls.includes('ollama:start'), false, 'no daemon, no conflict scan');
  const deferred = service.logs.filter(([, event]) => event === 'ollama.auto_start_deferred');
  assert.equal(deferred.length, 1);
  assert.equal(deferred[0][0], 'INFO');
  assert.equal(deferred[0][2].reason, 'startup_model_load_off');
  assert.ok(service.calls.includes('sidecar:initialize'), 'the sidecar still initializes');
  assert.ok(progress.includes('ollama_ready'), 'the ollama_ready phase still reports (skipped)');
  assert.equal(progress.includes('ollama_start'), false);
});

test('the Ollama engine with a default model and "Load model at startup" on starts the daemon as before', async () => {
  const service = withLocalEngines(makeService({ engine: 'ollama' }), { startupModelLoad: true });
  service.defaultModel = 'qwen3:8b';
  service.ollamaGate.resolve();

  await startBackendService(service, { onProgress() {} });

  assert.ok(service.calls.includes('ollama:start'));
  assert.deepEqual(service.ollamaManager.startOptions, { optional: false });
  assert.equal(service.logs.some(([, event]) => event === 'ollama.auto_start_deferred'), false);
});

test('the Ollama engine with no default model boots without the daemon', async () => {
  const service = withLocalEngines(makeService({ engine: 'ollama' }), { startupModelLoad: true });
  service.ollamaGate.resolve();

  await startBackendService(service, { onProgress() {} });

  assert.equal(service.calls.includes('ollama:start'), false);
  const deferred = service.logs.find(([, event]) => event === 'ollama.auto_start_deferred');
  assert.equal(deferred[2].reason, 'no_default_model');
});

test('a managed llama-server boot with "Load model at startup" off starts no daemon either', async () => {
  const service = withLocalEngines(makeService({ engine: 'openai-compatible' }), { startupModelLoad: false });
  service.ollamaGate.resolve();

  await startBackendService(service, { onProgress() {} });

  assert.equal(service.calls.includes('ollama:start'), false);
  assert.equal(service.logs.find(([, event]) => event === 'ollama.auto_start_deferred')[2].reason, 'startup_model_load_off');
});

test('a hosted posture that does not own the engine lifecycle logs nothing about Ollama', async () => {
  const service = makeService({ engine: 'ollama' });
  service.hostPorts = { posture: { ownsEngineLifecycle: false } };

  await startBackendService(service, { onProgress() {} });

  assert.equal(service.calls.includes('ollama:start'), false);
  assert.equal(service.logs.some(([, event]) => event === 'ollama.auto_start_deferred'), false);
});

test('skipOllamaAutoStart keeps its own log and defers nothing', async () => {
  const service = makeService({ engine: 'ollama' });
  service.options = { skipOllamaAutoStart: true };

  await startBackendService(service, { onProgress() {} });

  assert.equal(service.calls.includes('ollama:start'), false);
  assert.ok(service.logs.some(([, event]) => event === 'ollama.auto_start_skipped'));
  assert.equal(service.logs.some(([, event]) => event === 'ollama.auto_start_deferred'), false);
});
