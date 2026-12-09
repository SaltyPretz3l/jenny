'use strict';
// new-test-file: models.load / models.unload had no handler-level test; the domain pin file only lists their channels.

const test = require('node:test');
const assert = require('node:assert/strict');

const { getBridgeChannel } = require('../services/ipc-contract');
const { registerModelIpcHandlers } = require('../services/main/ipc-registration/engines-ipc');
const { clearOllamaLivenessCache } = require('../services/backend/ollama-lazy-start');

function register(backendService) {
  const handlers = new Map();
  registerModelIpcHandlers({ handle: (channel, handler) => handlers.set(channel, handler) }, {
    backendService,
    setupService: null,
    workspaceAuthorization: { authorize: () => true, unauthorizedResult: () => ({ ok: false }) },
  });
  return (method, ...args) => handlers.get(getBridgeChannel(method, 'invoke'))({ sender: { id: 1 } }, ...args);
}

test('models.load answers what the backend answered', async () => {
  const loads = [];
  const invoke = register({ loadModel: async (model) => { loads.push(model); return { status: 'ok', model: 'ornith:9b' }; } });
  assert.deepEqual(await invoke('models.load', 'ornith:9b'), { status: 'ok', model: 'ornith:9b' });
  assert.deepEqual(loads, ['ornith:9b']);
});

test('a load a newer request replaced resolves a superseded status that names the model now loaded', async () => {
  const replaced = Object.assign(new Error('Loading "a" was replaced by a newer request.'), {
    superseded: true, category: 'cancelled', error_code: 'CMP-SIDECAR-0002',
  });
  const invoke = register({ currentModel: 'b:latest', loadModel: async () => { throw replaced; } });
  assert.deepEqual(await invoke('models.load', 'a'), { status: 'superseded', superseded: true, model: 'b:latest' });
  assert.deepEqual(await register({ loadModel: async () => { throw replaced; } })('models.load', 'a'),
    { status: 'superseded', superseded: true, model: '' });
});

test('every other load failure still rejects', async () => {
  for (const error of [
    Object.assign(new Error('Stop the active response before changing the loaded model.'), { category: 'model_busy', code: 'stream_active' }),
    new Error('engine exploded'),
    Object.assign(new Error('looks cancelled, is not superseded'), { category: 'cancelled' }),
  ]) {
    const invoke = register({ loadModel: async () => { throw error; } });
    await assert.rejects(invoke('models.load', 'a'), (thrown) => thrown === error);
  }
});

test('models.unload stops the managed server and passes the stream confirmation as a strict boolean', async () => {
  const unloads = [];
  const invoke = register({ unloadModel: async (options) => { unloads.push(options); return { status: 'ok', model: '' }; } });
  await invoke('models.unload');
  await invoke('models.unload', { forceDuringStream: true });
  await invoke('models.unload', { forceDuringStream: 'true' });
  await invoke('models.unload', null);
  assert.deepEqual(unloads, [
    { stopManagedServer: true, forceDuringStream: false },
    { stopManagedServer: true, forceDuringStream: true },
    { stopManagedServer: true, forceDuringStream: false },
    { stopManagedServer: true, forceDuringStream: false },
  ]);
});

// D2: Ollama is lazy at boot, so asking for the raw installed tags (Settings > Models) kicks the daemon,
// and the list answers from the sidecar's fallback without waiting on that start.
test('models.listOllamaTags kicks a stopped Ollama and lists without waiting for the start', async () => {
  clearOllamaLivenessCache();
  const events = [];
  const manager = {
    _host: '127.0.0.1', _port: 11434, _lifecycleGeneration: 0, _process: null,
    async _isRunning() { return false; },
    start(options) { events.push(['start', options]); return new Promise(() => {}); },
  };
  const invoke = register({
    ollamaManager: manager,
    _emitServiceLog() {},
    listModelsForEngine: async (engine) => { events.push(['list', engine]); return { data: [{ id: 'qwen3:8b' }] }; },
  });

  assert.deepEqual(await invoke('models.listOllamaTags'), { data: [{ id: 'qwen3:8b' }] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, [['list', 'ollama'], ['start', { optional: true }]]);
});

test('models.listOllamaTags still answers when the daemon cannot be started', async () => {
  clearOllamaLivenessCache();
  const invoke = register({
    ollamaManager: { _host: '127.0.0.1', _port: 11434, async _isRunning() { return false; }, async start() { throw new Error('no ollama'); } },
    _emitServiceLog() {},
    listModelsForEngine: async () => ({ data: [], available: false }),
  });

  assert.deepEqual(await invoke('models.listOllamaTags'), { data: [], available: false });
});
