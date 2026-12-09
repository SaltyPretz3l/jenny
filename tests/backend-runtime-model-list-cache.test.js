const test = require('node:test');
const assert = require('node:assert/strict');

// Split from backend-runtime.test.js (600-line test ceiling): the
// listModels in-flight/TTL cache contract.
const { listModels, listModelsForEngine } = require('../services/backend/backend-runtime');

test('listModels coalesces concurrent calls and refreshes after the successful-result TTL', async (t) => {
  let now = 1000;
  let requestCount = 0;
  let resolveRequest;
  t.mock.method(Date, 'now', () => now);
  const service = {
    currentEngineType: 'ollama',
    currentModel: 'llama3.2:latest',
    defaultModel: 'llama3.2:latest',
    listModelsForEngine() {
      requestCount += 1;
      if (requestCount === 1) {
        return new Promise((resolve) => { resolveRequest = resolve; });
      }
      return Promise.resolve({
        object: 'list',
        engine_type: 'ollama',
        available: true,
        data: [{ id: 'qwen3:latest' }],
      });
    },
    providerIntegrationRegistry: null,
  };

  const first = listModels(service);
  const second = listModels(service);
  const third = listModels(service);
  assert.equal(requestCount, 1);

  resolveRequest({
    object: 'list',
    engine_type: 'ollama',
    available: true,
    data: [{ id: 'llama3.2:latest' }],
  });
  const [firstResult, secondResult, thirdResult] = await Promise.all([first, second, third]);
  assert.strictEqual(secondResult, firstResult);
  assert.strictEqual(thirdResult, firstResult);

  now += 2500;
  const refreshedResult = await listModels(service);
  assert.equal(requestCount, 2);
  assert.notStrictEqual(refreshedResult, firstResult);
  assert.deepEqual(refreshedResult.data, [{ id: 'qwen3:latest', engine_type: 'ollama' }]);
});

test('listModels does not reuse a cached list after the engine type changes', async (t) => {
  let now = 1000;
  const seenEngines = [];
  t.mock.method(Date, 'now', () => now);
  const service = {
    currentEngineType: 'ollama',
    currentModel: 'llama3.2:latest',
    defaultModel: 'llama3.2:latest',
    async listModelsForEngine(engineType) {
      seenEngines.push(engineType);
      return { object: 'list', engine_type: engineType, available: true, data: [{ id: `${engineType}-model` }] };
    },
    providerIntegrationRegistry: null,
  };

  const first = await listModels(service);
  assert.equal(first.data[0].id, 'ollama-model');
  service.currentEngineType = 'mock';
  now += 100;
  const second = await listModels(service);
  assert.notStrictEqual(second, first);
  // A non-ollama engine also fetches the ollama fallback list, so only assert
  // that the switch produced a fresh fetch for the new engine.
  assert.deepEqual(seenEngines.slice(0, 2), ['ollama', 'mock']);
});

test('listModels retries after a rejected request', async () => {
  let requestCount = 0;
  const expectedResult = {
    object: 'list',
    engine_type: 'ollama',
    available: true,
    data: [{ id: 'llama3.2:latest' }],
  };
  const service = {
    currentEngineType: 'ollama',
    currentModel: 'llama3.2:latest',
    defaultModel: 'llama3.2:latest',
    async listModelsForEngine() {
      requestCount += 1;
      if (requestCount === 1) {
        throw new Error('catalog unavailable');
      }
      return expectedResult;
    },
    providerIntegrationRegistry: null,
  };

  await assert.rejects(listModels(service), /catalog unavailable/);
  const result = await listModels(service);

  assert.equal(requestCount, 2);
  assert.deepEqual(result.data, [{ id: 'llama3.2:latest', engine_type: 'ollama' }]);
});


test('ChatGPT discovery metadata reaches the real model-list transport options', async () => {
  const { listModelsForEngine } = require('../services/backend/backend-runtime');
  const rows = [{ id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol', context_length: 272000,
    reasoning_efforts: ['low', 'medium'], default_reasoning_effort: 'medium', vision: true }];
  let transmitted;
  const service = {
    currentEngineType: 'chatgpt', currentModel: 'gpt-5.6-sol',
    chatgptModelCatalogService: { snapshot: () => ({ models: rows }),
      refresh: async () => ({ models: rows, stale: false, source: 'chatgpt_authenticated_catalog' }) },
    sidecarClient: { modelsList: async (engine, options) => {
      transmitted = { engine, options };
      return { models: [{ id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol', capabilities: {
        reasoning_efforts: ['low', 'medium'] } }], available: true };
    } },
  };
  const result = await listModelsForEngine(service, 'chatgpt');
  assert.deepEqual(transmitted.options.chatgptModelCatalog, rows);
  assert.equal(result.source, 'chatgpt_authenticated_catalog');
  assert.equal(result.stale, false);
  assert.equal(result.data[0].engine_type, 'chatgpt');
  assert.equal(result.data[0].label, 'GPT-6.1 Sol');
  assert.equal(result.active_model, 'gpt-5.6-sol');
});

test('revoked model-list requests cannot repopulate the result cache', async () => {
  const { listModelsForEngine } = require('../services/backend/backend-runtime');
  let release;
  const service = { currentEngineType: 'chatgpt',
    sidecarClient: { modelsList: () => new Promise((resolve) => { release = resolve; }) } };
  const pending = listModelsForEngine(service, 'chatgpt');
  await new Promise((resolve) => setImmediate(resolve));
  service._modelCatalogEpoch = 1;
  release({ models: [{ id: 'gpt-6.1-sol' }], available: true });
  await assert.rejects(pending, /authority changed/);
  assert.equal(service._modelEngineHints, undefined);
  assert.equal(service._modelListForEngineLastResults.size, 0);
});


test('revocation during discovery prevents publication to the sidecar', async () => {
  const { listModelsForEngine } = require('../services/backend/backend-runtime');
  let requests = 0;
  const service = { currentEngineType: 'chatgpt',
    chatgptModelCatalogService: { snapshot() {}, refresh: async () => {
      service._modelCatalogEpoch = 1;
      return { models: [{ id: 'old-account-model' }] };
    } }, sidecarClient: { modelsList: async () => { requests += 1; return {}; } } };
  await assert.rejects(listModelsForEngine(service, 'chatgpt'), /authority changed/);
  assert.equal(requests, 0);
});

test('generic picker reads reject revoked catalogs while merging local models', async () => {
  let release;
  const service = { currentEngineType: 'chatgpt', currentModel: 'gpt-6.1-sol',
    listModelsForEngine: (engine) => engine === 'chatgpt'
      ? Promise.resolve({ data: [{ id: 'old-account-model' }], available: true })
      : new Promise((resolve) => { release = resolve; }) };
  const pending = listModels(service);
  await new Promise((resolve) => setImmediate(resolve));
  service._modelCatalogEpoch = 1;
  release({ data: [], available: false });
  await assert.rejects(pending, /authority changed/);
  assert.equal(service._modelEngineHints, undefined);
  assert.equal(service._modelListLastResult, undefined);
});

test('4b member wiring: team rows join the cache key and survive the normaliser; force local lists none', async (t) => {
  const now = 1000;
  t.mock.method(Date, 'now', () => now);
  let teams = [];
  let reads = 0;
  const service = {
    currentEngineType: 'ollama', currentModel: 'alpha', defaultModel: 'alpha', providerIntegrationRegistry: null,
    options: { getTeamEngine: () => ({ listTeams: () => teams }) },
    listModelsForEngine() { reads += 1; return Promise.resolve({ object: 'list', available: true, data: [{ id: 'alpha' }] }); },
  };
  assert.deepEqual((await listModels(service)).data.map((row) => row.id), ['alpha']);
  teams = [{ teamId: 'team_alpha1', name: 'Alpha crew', models: ['alpha'] }];
  const withTeam = await listModels(service);
  assert.equal(reads, 2, 'a team that came online inside the TTL is not served the cached list');
  assert.deepEqual(withTeam.data.at(-1), { id: 'team/team_alpha1/alpha', engine_type: 'openai-compatible', available: true,
    team_id: 'team_alpha1', team_name: 'Alpha crew' });
  assert.equal(service._modelEngineHints.get('team/team_alpha1/alpha'), 'openai-compatible');
  service.offlineIntelligenceService = { getMode: () => 'local_only' };
  assert.deepEqual((await listModels(service)).data.map((row) => row.id), ['alpha']);
});

// Wave 3: the per-engine catalog reads run together, and a boot picker needs no daemon.
function deferredRead() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

test('listModels reads the engine catalogs together and keeps the merged order', async () => {
  const reads = { 'openai-compatible': deferredRead(), ollama: deferredRead(), chatgpt: deferredRead() };
  const started = [];
  const service = {
    currentEngineType: 'openai-compatible', currentModel: 'gguf-a', defaultModel: 'gguf-a',
    providerIntegrationRegistry: null,
    chatgptAuthService: { hasCredential: () => true },
    listModelsForEngine(engine) { started.push(engine); return reads[engine].promise; },
  };

  const listing = listModels(service);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([...started].sort(), ['chatgpt', 'ollama', 'openai-compatible'],
    'every catalog read is in flight before any resolves');

  // Settle in the reverse of the merge order.
  reads.chatgpt.resolve({ available: true, data: [{ id: 'gpt-x' }] });
  reads.ollama.resolve({ available: true, data: [{ id: 'qwen3:8b' }, { id: 'shared' }] });
  reads['openai-compatible'].resolve({ available: true, data: [{ id: 'gguf-a' }, { id: 'shared' }] });
  const result = await listing;

  assert.deepEqual(result.data.map((row) => [row.id, row.engine_type]), [
    ['gguf-a', 'openai-compatible'], ['shared', 'openai-compatible'], ['qwen3:8b', 'ollama'], ['gpt-x', 'chatgpt'],
  ]);
});

test('a failed primary read fails the list; a failed Ollama or ChatGPT read is only left out', async () => {
  const service = (failing) => ({
    currentEngineType: 'openai-compatible', currentModel: 'gguf-a', defaultModel: 'gguf-a',
    providerIntegrationRegistry: null,
    chatgptAuthService: { hasCredential: () => true },
    async listModelsForEngine(engine) {
      if (failing.includes(engine)) throw new Error(`${engine} catalog down`);
      return { available: true, data: [{ id: `${engine}-model` }] };
    },
  });

  const partial = await listModels(service(['ollama', 'chatgpt']));
  assert.deepEqual(partial.data.map((row) => row.id), ['openai-compatible-model']);

  await assert.rejects(listModels(service(['openai-compatible', 'ollama'])), /openai-compatible catalog down/);
});

test('the picker lists the cached Ollama tags with no daemon, and never starts one', async () => {
  const starts = [];
  const cachedTags = { models: [
    { id: 'qwen3:8b', size: 5_000_000_000, parameter_size: '8B', quantization_level: 'Q4_K_M', digest: 'abc',
      capabilities: { thinking: true }, template_family: 'qwen' },
    { id: 'llama3.2:latest' },
  ], available: true, source: 'cache', stale: true, cached_at: '2026-12-06T10:00:00Z' };
  const service = {
    currentEngineType: 'openai-compatible', currentModel: '', defaultModel: 'qwen3:8b',
    providerIntegrationRegistry: null,
    ollamaManager: { start() { starts.push('start'); }, ensureRunning() { starts.push('ensureRunning'); } },
    sidecarClient: { async modelsList(engine) {
      return engine === 'ollama' ? cachedTags : { models: [], available: false, reason: 'not running' };
    } },
    listModelsForEngine(engine, options) { return listModelsForEngine(this, engine, options); },
  };

  const result = await listModels(service);

  assert.deepEqual(starts, [], 'listing is read-only: it never starts the daemon');
  assert.deepEqual(result.data.map((row) => row.id), ['qwen3:8b', 'llama3.2:latest']);
  assert.deepEqual(result.data[0], {
    id: 'qwen3:8b', engine_type: 'ollama', size: 5_000_000_000, parameterSize: '8B',
    quantizationLevel: 'Q4_K_M', digest: 'abc', capabilities: { thinking: true }, template_family: 'qwen',
  }, 'a cached row carries the fields a live row does');
  assert.equal(result.stale, true);
});

test('a corrupt Ollama cache yields no Ollama entries and no throw', async () => {
  const service = {
    currentEngineType: 'openai-compatible', currentModel: '', defaultModel: '', providerIntegrationRegistry: null,
    ollamaManager: { start() { throw new Error('must not start'); } },
    sidecarClient: { async modelsList(engine) {
      return engine === 'ollama'
        ? { models: [], available: false, reason: 'Could not query Ollama at http://127.0.0.1:11434: connection_error' }
        : { models: [{ id: 'gguf-a' }], available: true };
    } },
    listModelsForEngine(engine, options) { return listModelsForEngine(this, engine, options); },
  };

  const result = await listModels(service);

  assert.deepEqual(result.data.map((row) => row.id), ['gguf-a']);
});
