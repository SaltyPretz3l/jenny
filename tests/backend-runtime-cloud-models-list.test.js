'use strict';

// Composer's model list and the Cloud models switch (plugin platform
// retirement, stage 2): signed-in ChatGPT models sit next to the local ones
// whatever engine runs, and none is listed while ChatGPT models are off.

const test = require('node:test');
const assert = require('node:assert/strict');

const { listModels, listModelsForEngine } = require('../services/backend/backend-runtime');

function service({ engine = 'ollama', enabled = null, signedIn = true, mode = 'disabled' } = {}) {
  const calls = [];
  const lists = {
    ollama: [{ id: 'qwen3:8b', available: true }],
    chatgpt: [{ id: 'gpt-6-astra', available: true }],
  };
  return {
    calls,
    currentEngineType: engine,
    currentModel: '',
    defaultModel: 'qwen3:8b',
    configService: { getState: () => ({ chatgptModelsEnabled: enabled }) },
    chatgptAuthService: { hasCredential: () => signedIn },
    offlineIntelligenceService: { getMode: () => mode },
    async listModelsForEngine(engineType) {
      calls.push(engineType);
      return { object: 'list', engine_type: engineType, available: true, data: lists[engineType] || [] };
    },
  };
}

const ids = (payload) => payload.data.map((entry) => `${entry.engine_type}:${entry.id}`);

test('a signed-in user on a local engine sees ChatGPT models next to the local ones', async () => {
  const svc = service();
  const payload = await listModels(svc);
  assert.deepEqual(svc.calls, ['ollama', 'chatgpt']);
  assert.deepEqual(ids(payload), ['ollama:qwen3:8b', 'chatgpt:gpt-6-astra']);
  // The engine tag is what switches engines when the model is picked.
  assert.equal(svc._modelEngineHints.get('gpt-6-astra'), 'chatgpt');
});

test('signed out, no ChatGPT models are listed or requested', async () => {
  const svc = service({ signedIn: false });
  const payload = await listModels(svc);
  assert.deepEqual(svc.calls, ['ollama']);
  assert.deepEqual(ids(payload), ['ollama:qwen3:8b']);
});

test('with ChatGPT models off none is listed, even from a ChatGPT engine', async () => {
  const local = service({ enabled: false });
  assert.deepEqual(ids(await listModels(local)), ['ollama:qwen3:8b']);
  assert.deepEqual(local.calls, ['ollama']);

  const chatgpt = service({ engine: 'chatgpt', enabled: false });
  assert.deepEqual(ids(await listModels(chatgpt)), ['ollama:qwen3:8b']);
});

test('under Force local ChatGPT is neither read nor listed, whatever engine runs (JB-433)', async () => {
  const local = service({ mode: 'local_only' });
  assert.deepEqual(ids(await listModels(local)), ['ollama:qwen3:8b']);
  assert.deepEqual(local.calls, ['ollama']);

  const chatgpt = service({ engine: 'chatgpt', mode: 'local_only' });
  const payload = await listModels(chatgpt);
  assert.deepEqual(ids(payload), ['ollama:qwen3:8b']);
  assert.equal(payload.available, true);
  assert.deepEqual(chatgpt.calls, ['ollama']);
});

test('a ChatGPT engine with the models on lists them once', async () => {
  const svc = service({ engine: 'chatgpt', enabled: true });
  const payload = await listModels(svc);
  assert.deepEqual(svc.calls, ['chatgpt', 'ollama']);
  assert.deepEqual(ids(payload), ['chatgpt:gpt-6-astra', 'ollama:qwen3:8b']);
});

// JB-536: the endpoint is judged, not only the engine's name.
function endpointService({ mode = 'local_only', apiUrl = 'https://models.example.net/v1', engine = 'openai-compatible' } = {}) {
  const asked = [];
  return {
    asked, currentEngineType: engine, currentModel: '', defaultModel: 'qwen3:8b',
    configService: { getState: () => ({ preferredEngineType: engine, localEngines: { openaiCompatible: { apiUrl } } }) },
    offlineIntelligenceService: { getMode: () => mode },
    sidecarClient: { async modelsList(engineType) { asked.push(engineType); return { available: true, models: [{ id: engineType === 'ollama' ? 'qwen3:8b' : 'served' }] }; } },
    listModelsForEngine(engineType, options) { return listModelsForEngine(this, engineType, options); },
  };
}

test('under Force local a server elsewhere is not asked for its models; one on this PC is (JB-536)', async () => {
  const remote = endpointService();
  const list = await listModels(remote);
  assert.deepEqual([ids(list), list.available, list.primary_available], [['ollama:qwen3:8b'], true, false]);
  assert.deepEqual(remote.asked, ['ollama']);
  const direct = await remote.listModelsForEngine('openai-compatible', { inspectModelId: 'served' });
  assert.deepEqual([direct.available, direct.data], [false, []]);
  assert.match(direct.reason, /^Force local inference is on/);
  await remote.listModelsForEngine('chatgpt');
  assert.deepEqual(remote.asked, ['ollama']);

  const near = endpointService({ apiUrl: 'http://127.0.0.1:8080/v1' });
  assert.deepEqual(ids(await listModels(near)), ['openai-compatible:served', 'ollama:qwen3:8b']);
  const open = endpointService({ mode: 'disabled' });
  assert.deepEqual(ids(await listModels(open)), ['openai-compatible:served', 'ollama:qwen3:8b']);
});

test('a list read before Force local went on is not served after it (JB-536)', async () => {
  let mode = 'disabled';
  const svc = endpointService();
  svc.offlineIntelligenceService = { getMode: () => mode };
  assert.equal((await svc.listModelsForEngine('openai-compatible')).available, true);
  mode = 'local_only';
  assert.equal((await svc.listModelsForEngine('openai-compatible')).available, false);
  mode = 'disabled';
  assert.equal((await svc.listModelsForEngine('openai-compatible')).available, true, 'and the refusal is not kept either');
});
