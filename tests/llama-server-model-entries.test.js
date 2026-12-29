'use strict';

// Offline catalog rows for managed llama-server GGUFs (saved perModel entries
// and scanned model roots) plus observed /props capability persistence so the
// composer lists Qwen4 (and other GGUFs) and exposes effort controls before load.

const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  llamaServerModelEntries,
  offlineLocalThinkingCapabilities,
  readObservedCapabilities,
  rememberObservedCapabilities,
  resolveScannedLlamaServerModel,
} = require('../services/backend/llama-server-model-entries');
const { listModels } = require('../services/backend/backend-model-list');
const { managedServerKindForModel } = require('../services/backend/ninfer-load-path');
const { cleanupTrackedResources, trackDirectory } = require('./helpers/resource-cleanup');

test.afterEach(async () => {
  await cleanupTrackedResources();
});

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  trackDirectory(dir);
  return dir;
}

function makeFakeGguf(filePath, size = 64) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.alloc(size));
}

function makeService({ userDataPath, storageRoot, managed, manager = true } = {}) {
  return {
    options: {
      userDataPath: userDataPath || '',
      storageRoot: storageRoot || userDataPath || '',
      repoRoot: '',
      getLlamaServerManager: () => (manager ? { getStatus: () => ({ state: 'stopped', alias: '' }) } : null),
    },
    configService: {
      getLocalEngines: () => ({ openaiCompatible: { managed: managed || { enabled: false, perModel: {}, libraryRoots: [] } } }),
      getState: () => ({}),
    },
  };
}

test('offlineLocalThinkingCapabilities recognizes Qwen4, Qwen3.8, Bonsai 2, Inkling 2 Mini and Ornith 1.5', () => {
  assert.deepEqual(offlineLocalThinkingCapabilities('Qwen4-35B-A3B-UD-Q4_K_XL'), {
    thinking: true,
    reasoning_effort: true,
    reasoning_efforts: ['none', 'low', 'high', 'xhigh'],
    default_reasoning_effort: 'default',
  });
  assert.deepEqual(offlineLocalThinkingCapabilities('qwen3.8-27b-nvfp4').reasoning_efforts, [
    'none', 'low', 'medium', 'xhigh',
  ]);
  assert.deepEqual(offlineLocalThinkingCapabilities('Ternary-Bonsai-2-27B-PQ2_0').reasoning_efforts, [
    'none', 'medium', 'xhigh',
  ]);
  assert.deepEqual(offlineLocalThinkingCapabilities('inkling-2-mini-sq-20').reasoning_efforts, [
    'none', 'low', 'medium', 'high', 'xhigh',
  ]);
  assert.deepEqual(offlineLocalThinkingCapabilities('ornith-1.5-9b').reasoning_efforts, [
    'none', 'low', 'medium', 'high',
  ]);
  assert.equal(offlineLocalThinkingCapabilities('gemma3:4b'), null);
});

test('llamaServerModelEntries discovers scanned Qwen4 GGUF folders with effort ladder while server is stopped', () => {
  const storageRoot = makeTempDir('jenny-ls-scan-');
  const qwenDir = path.join(storageRoot, 'models', 'Qwen4-35B-A3B-UD-Q4_K_XL');
  makeFakeGguf(path.join(qwenDir, 'Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf'), 100);
  makeFakeGguf(path.join(qwenDir, 'Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf'), 200);
  makeFakeGguf(path.join(qwenDir, 'mmproj-BF16.gguf'), 50);

  const service = makeService({ storageRoot });
  const rows = llamaServerModelEntries(service);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'Qwen4-35B-A3B-UD-Q4_K_XL');
  assert.equal(rows[0].engine_type, 'openai-compatible');
  assert.equal(rows[0].managed, 'llama-server');
  assert.equal(rows[0].size, 300);
  assert.deepEqual(rows[0].capabilities, {
    vision: true,
    thinking: true,
    reasoning_effort: true,
    reasoning_efforts: ['none', 'low', 'high', 'xhigh'],
    default_reasoning_effort: 'default',
  });

  const resolved = resolveScannedLlamaServerModel(service, 'Qwen4-35B-A3B-UD-Q4_K_XL');
  assert.ok(resolved);
  assert.equal(path.basename(resolved.modelPath), 'Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf');
});

test('a scanned GGUF set to llama-server is still served by it while the managed server is off; one set to Ollama is not', () => {
  const storageRoot = makeTempDir('jenny-ls-off-');
  const modelPath = path.join(storageRoot, 'models', 'solo-9b', 'solo-9b.gguf');
  makeFakeGguf(modelPath);
  const kind = (engine) => managedServerKindForModel(makeService({ storageRoot,
    managed: { enabled: false, libraryRoots: [], perModel: engine ? { 'solo-9b': { engine, tag: 'solo-9b', modelPath } } : {} } }), 'solo-9b');
  assert.deepEqual([kind(''), kind('llama-server'), kind('ollama')], ['llama-server', 'llama-server', '']);
});

test('llamaServerModelEntries lists saved perModel llama-server models and skips missing files or Ollama-pinned models', () => {
  const storageRoot = makeTempDir('jenny-ls-permodel-');
  const existingPath = path.join(storageRoot, 'custom', 'qwen4-custom.gguf');
  makeFakeGguf(existingPath, 512);
  const missingPath = path.join(storageRoot, 'custom', 'deleted.gguf');

  const service = makeService({
    storageRoot,
    managed: {
      enabled: true,
      libraryRoots: [],
      perModel: {
        'qwen4-custom': { engine: 'llama-server', tag: 'qwen4-custom', modelPath: existingPath },
        'deleted-model': { engine: 'llama-server', tag: 'deleted-model', modelPath: missingPath },
        'ollama-pinned': { engine: 'ollama', tag: 'ollama-pinned', modelPath: existingPath },
      },
    },
  });

  const rows = llamaServerModelEntries(service);
  assert.deepEqual(rows.map((r) => r.id), ['qwen4-custom']);
  assert.equal(rows[0].size, 512);
  assert.deepEqual(rows[0].capabilities.reasoning_efforts, ['none', 'low', 'high', 'xhigh']);
});

test('rememberObservedCapabilities persists live /props effort ladders across restarts', () => {
  const userDataPath = makeTempDir('jenny-ls-capcache-');
  const storageRoot = makeTempDir('jenny-ls-capmodels-');
  const modelFile = path.join(storageRoot, 'models', 'future-reasoner', 'future-reasoner.gguf');
  makeFakeGguf(modelFile, 128);

  const firstSession = makeService({ userDataPath, storageRoot });
  rememberObservedCapabilities(firstSession, [{
    id: 'future-reasoner',
    capabilities: {
      vision: false,
      thinking: true,
      reasoning_effort: true,
      reasoning_efforts: ['low', 'high', 'max'],
      default_reasoning_effort: 'high',
    },
  }]);

  // Simulate a fresh process reading from disk before loading any model.
  const secondSession = makeService({ userDataPath, storageRoot });
  const cached = readObservedCapabilities(secondSession, 'future-reasoner');
  assert.deepEqual(cached.reasoning_efforts, ['low', 'high', 'max']);

  const rows = llamaServerModelEntries(secondSession);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].capabilities, {
    vision: false,
    thinking: true,
    reasoning_effort: true,
    reasoning_efforts: ['low', 'high', 'max'],
    default_reasoning_effort: 'high',
  });
});

test('listModels surfaces stopped Qwen4 beside Ollama and lets a live server row win the merge', async () => {
  const userDataPath = makeTempDir('jenny-ls-list-userdata-');
  const storageRoot = makeTempDir('jenny-ls-list-models-');
  makeFakeGguf(path.join(storageRoot, 'models', 'Qwen4-35B-A3B-UD-Q4_K_XL', 'Qwen4-35B-A3B-UD-Q4_K_XL.gguf'), 256);

  const service = {
    ...makeService({ userDataPath, storageRoot }),
    currentEngineType: 'ollama',
    currentModel: 'llama3:8b',
    sidecarClient: {},
    providerIntegrationRegistry: null,
    async listModelsForEngine(engineType) {
      return engineType === 'ollama'
        ? { available: true, data: [{ id: 'llama3:8b', engine_type: 'ollama' }] }
        : { available: false, data: [] };
    },
  };

  const list = await listModels(service);
  const qwenRow = list.data.find((entry) => entry.id === 'Qwen4-35B-A3B-UD-Q4_K_XL');
  assert.ok(qwenRow, 'Qwen4 appears in composer model list while llama-server is stopped');
  assert.equal(qwenRow.engine_type, 'openai-compatible');
  assert.equal(qwenRow.managed, 'llama-server');
  assert.deepEqual(qwenRow.capabilities.reasoning_efforts, ['none', 'low', 'high', 'xhigh']);
});

test('no offline llama-server rows are emitted when no manager is wired', () => {
  const storageRoot = makeTempDir('jenny-ls-nomanager-');
  makeFakeGguf(path.join(storageRoot, 'models', 'Qwen4-35B-A3B-UD-Q4_K_XL', 'Qwen4-35B-A3B-UD-Q4_K_XL.gguf'), 128);
  assert.deepEqual(llamaServerModelEntries(makeService({ storageRoot, manager: false })), []);
});

// Row 262 E: a server loaded text only for one load says "no vision" for a model that has it.
test('listModels does not remember capabilities while the managed llama-server runs text only', async () => {
  const userDataPath = makeTempDir('jenny-ls-textonly-');
  const llama = { state: 'ready', alias: 'glimmer-vision', textOnly: true };
  const service = {
    ...makeService({ userDataPath }),
    currentEngineType: 'openai-compatible',
    currentModel: 'glimmer-vision',
    sidecarClient: {},
    providerIntegrationRegistry: null,
    async listModelsForEngine(engineType) {
      return engineType === 'openai-compatible'
        ? { available: true, data: [{ id: 'glimmer-vision', capabilities: { vision: false } }] }
        : { available: false, data: [] };
    },
  };
  service.options.getLlamaServerManager = () => ({ getStatus: () => llama });
  await listModels(service);
  assert.equal(readObservedCapabilities(service, 'glimmer-vision'), null, 'the text-only answer is not kept');
  llama.textOnly = false;
  service._modelListLastResult = null; // past the list's short cache
  await listModels(service);
  assert.deepEqual(readObservedCapabilities(service, 'glimmer-vision'), { vision: false }, 'a normal load is remembered');
});
