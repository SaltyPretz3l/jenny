const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  CONFIG_VERSION,
  ShellConfigService,
  normalizeState,
} = require('../services/shell-config-service');
const { managedModelKey, normalizeEmbeddingSettings } = require('../services/shell-config-engines');
const {
  cleanupTrackedResources,
  trackDirectory,
} = require('./helpers/resource-cleanup');

test.afterEach(async () => {
  await cleanupTrackedResources();
});

test('normalizeState fills default localEngines.vllm on fresh state', () => {
  const normalized = normalizeState({});
  assert.equal(normalized.version, CONFIG_VERSION);
  assert.ok(normalized.localEngines);
  assert.ok(normalized.localEngines.vllm);
  assert.equal(normalized.localEngines.vllm.port, 8000);
  assert.equal(normalized.localEngines.vllm.maxModelLen, 131072);
  assert.equal(normalized.localEngines.vllm.reasoningParser, 'qwen3');
  assert.equal(normalized.localEngines.vllm.toolCallParser, 'qwen3_coder');
  assert.equal(normalized.localEngines.vllm.enableAutoToolChoice, true);
  assert.deepEqual(normalized.localEngines.vllm.extraArgs, []);
  assert.equal(normalized.localEngines.startupModelLoad, true);
});

test('startup model loading defaults on, persists updates, and backfills older state', () => {
  assert.equal(normalizeState({ localEngines: {} }).localEngines.startupModelLoad, true);

  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-startup-model-load-'));
  trackDirectory(userDataPath);
  const service = new ShellConfigService({ userDataPath, env: {} });

  assert.equal(service.getLocalEngines().startupModelLoad, true);
  const updated = service.updateStartupModelLoad(false);
  assert.equal(updated.startupModelLoad, false);
  assert.equal(service.getLocalEngines().startupModelLoad, false);
  const persisted = JSON.parse(fs.readFileSync(service.store.filePath, 'utf8'));
  assert.equal(persisted.localEngines.startupModelLoad, false);
});

test('normalizeState migrates v12 config missing localEngines into defaults', () => {
  const v12 = { version: 12, toolsWorkspaceRoot: 'C:/ws' };
  const normalized = normalizeState(v12);
  assert.equal(normalized.version, CONFIG_VERSION);
  assert.equal(normalized.localEngines.vllm.port, 8000);
  assert.equal(normalized.toolsWorkspaceRoot, 'C:/ws');
});

test('normalizeState is idempotent across two passes on a migrated config', () => {
  const once = normalizeState({ version: 12 });
  const twice = normalizeState(once);
  assert.deepEqual(twice.localEngines, once.localEngines);
  assert.equal(twice.version, CONFIG_VERSION);
});

test('normalizeState rejects invalid vLLM port and falls back to default', () => {
  const normalized = normalizeState({ localEngines: { vllm: { port: -1 } } });
  assert.equal(normalized.localEngines.vllm.port, 8000);
});

test('normalizeState fills default localEngines.openaiCompatible on fresh state', () => {
  const normalized = normalizeState({});
  assert.ok(normalized.localEngines.openaiCompatible);
  assert.equal(normalized.localEngines.openaiCompatible.port, 8033);
  assert.equal(normalized.localEngines.openaiCompatible.apiUrl, '');
  assert.deepEqual(normalized.localEngines.openaiCompatible.managed, {
    enabled: false,
    profileId: '',
    lastUsedTag: '',
    lastPickDir: '',
    libraryRoots: [],
    runtimeRoots: [],
    perModel: {},
  });
});

test('normalizeState backfills managed llama-server settings and stays idempotent', () => {
  const once = normalizeState({
    localEngines: { openaiCompatible: { port: 9000 } },
  });
  const twice = normalizeState(once);

  assert.deepEqual(once.localEngines.openaiCompatible.managed, {
    enabled: false,
    profileId: '',
    lastUsedTag: '',
    lastPickDir: '',
    libraryRoots: [],
    runtimeRoots: [],
    perModel: {},
  });
  assert.deepEqual(twice.localEngines, once.localEngines);
});

test('normalizeState bounds and sanitizes managed llama-server settings', () => {
  const perModel = Object.fromEntries(Array.from({ length: 65 }, (_, index) => [
    `model-${String(64 - index).padStart(2, '0')}`,
    { engine: 'llama-server', modelPath: path.resolve(`model-${index}.gguf`) },
  ]));
  Object.assign(perModel, {
    'Gemma4:12B': {
      engine: 'invalid',
      modelPath: 'foo.txt',
      mtp: { mode: 'invalid', draftNMax: 0 },
      ignored: true,
    },
    'bad-path': { modelPath: 'a\nb.gguf', mtp: { mode: 'mtp', draftNMax: 7 } },
    'bad-draft': { mtp: { mode: 'mtp', draftNMax: 'x' } },
  });

  const managed = normalizeState({
    localEngines: { openaiCompatible: { managed: { perModel, ignored: true } } },
  }).localEngines.openaiCompatible.managed;

  assert.deepEqual(managed.perModel['gemma4-12b'], {
    engine: 'ollama',
    modelPath: '',
    tag: '',
    mtp: { mode: 'off', draftNMax: 4 },
  });
  assert.deepEqual(managed.perModel['bad-path'].mtp, { mode: 'mtp', draftNMax: 4 });
  assert.deepEqual(managed.perModel['bad-draft'].mtp, { mode: 'mtp', draftNMax: 4 });
  assert.equal(managed.perModel['bad-path'].modelPath, '');
  assert.equal(Object.keys(managed.perModel).length, 64);
  assert.equal('model-64' in managed.perModel, false);
  assert.deepEqual(Object.keys(managed), [
    'enabled',
    'profileId',
    'lastUsedTag',
    'lastPickDir',
    'libraryRoots',
    'runtimeRoots',
    'perModel',
  ]);
});

test('managed llama-server directory settings are normalized and persist without changing perModel', () => {
  const validLastPickDir = path.resolve('pick-dir');
  const validLibraryRoots = Array.from(
    { length: 20 },
    (_, index) => path.resolve(`library-${index}`)
  );
  const managed = normalizeState({
    localEngines: { openaiCompatible: { managed: {
      lastPickDir: `  ${validLastPickDir}  `,
      libraryRoots: [
        validLibraryRoots[0],
        validLibraryRoots[0].toUpperCase(),
        'relative-library',
        ...validLibraryRoots.slice(1),
      ],
    } } },
  }).localEngines.openaiCompatible.managed;

  assert.equal(managed.lastPickDir, validLastPickDir);
  assert.deepEqual(managed.libraryRoots, validLibraryRoots.slice(0, 16));
  for (const lastPickDir of ['relative-pick-dir', `${validLastPickDir}\nother`]) {
    const normalized = normalizeState({
      localEngines: { openaiCompatible: { managed: { lastPickDir } } },
    });
    assert.equal(normalized.localEngines.openaiCompatible.managed.lastPickDir, '');
  }
  assert.deepEqual(normalizeState({
    localEngines: { openaiCompatible: { managed: { libraryRoots: 'not-an-array' } } },
  }).localEngines.openaiCompatible.managed.libraryRoots, []);
  // Row 142: runtime folders share the folder rules with a cap of 8.
  const runtimeRoots = normalizeState({
    localEngines: { openaiCompatible: { managed: {
      runtimeRoots: [validLibraryRoots[0], validLibraryRoots[0].toUpperCase(), 'relative-runtimes', '\\\\host\\share',
        ...validLibraryRoots.slice(1)],
    } } },
  }).localEngines.openaiCompatible.managed.runtimeRoots;
  assert.deepEqual(runtimeRoots, validLibraryRoots.slice(0, 8));
  assert.deepEqual(normalizeState({
    localEngines: { openaiCompatible: { managed: { runtimeRoots: 'not-an-array' } } },
  }).localEngines.openaiCompatible.managed.runtimeRoots, []);

  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-managed-directories-'));
  trackDirectory(userDataPath);
  const service = new ShellConfigService({ userDataPath, env: {} });
  service.updateManagedLlamaServer({
    perModel: { 'model-a': { engine: 'ollama' } },
  });
  const perModel = service.getLocalEngines().openaiCompatible.managed.perModel;
  service.updateManagedLlamaServer({ libraryRoots: validLibraryRoots.slice(0, 2) });

  assert.deepEqual(
    service.getLocalEngines().openaiCompatible.managed.libraryRoots,
    validLibraryRoots.slice(0, 2)
  );
  assert.deepEqual(service.getLocalEngines().openaiCompatible.managed.perModel, perModel);
  const persisted = JSON.parse(fs.readFileSync(service.store.filePath, 'utf8'));
  assert.deepEqual(
    persisted.localEngines.openaiCompatible.managed.libraryRoots,
    validLibraryRoots.slice(0, 2)
  );
});

test('managed perModel keys keep the size tag and remember the display tag they came from', () => {
  const managed = normalizeState({
    localEngines: { openaiCompatible: { managed: {
      lastUsedTag: 'Ornith:9B',
      perModel: {
        'ornith:9b': { engine: 'llama-server', tag: 'ornith:9b' },
        'ornith:27b': { engine: 'llama-server', tag: 'ornith:27b' },
        'gemma4:12b': { tag: 'gemma4:27b' },
        'bad-tag': { tag: 'bad\ntag' },
      },
    } } },
  }).localEngines.openaiCompatible.managed;
  assert.equal(managed.lastUsedTag, 'ornith-9b');
  assert.deepEqual(Object.keys(managed.perModel), ['bad-tag', 'gemma4-12b', 'ornith-27b', 'ornith-9b']);
  assert.equal(managed.perModel['ornith-9b'].tag, 'ornith:9b');
  assert.equal(managed.perModel['ornith-27b'].tag, 'ornith:27b');
  assert.equal(managed.perModel['gemma4-12b'].tag, '', 'a tag that does not derive the key is dropped');
  assert.equal(managed.perModel['bad-tag'].tag, '');
  assert.equal(managedModelKey('Ornith:9B'), 'ornith-9b');
});

test('updateManagedLlamaServer merges, deletes, skips identical writes, and reports reason', () => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-managed-llama-'));
  trackDirectory(userDataPath);
  const service = new ShellConfigService({ userDataPath, env: {} });
  const reasons = [];
  service.on('changed', (_snapshot, meta) => reasons.push(meta?.reason));

  service.updateManagedLlamaServer({
    enabled: true,
    lastUsedTag: 'model-a',
    perModel: {
      'model-a': { engine: 'llama-server', modelPath: path.resolve('model-a.gguf') },
      'model-b': { engine: 'ollama' },
    },
  });
  service.updateManagedLlamaServer({
    perModel: { 'model-b': { engine: 'llama-server' } },
  });
  assert.deepEqual(Object.keys(service.getLocalEngines().openaiCompatible.managed.perModel), [
    'model-a',
    'model-b',
  ]);

  service.updateManagedLlamaServer({ perModel: { 'model-a': null } });
  assert.equal(
    'model-a' in service.getLocalEngines().openaiCompatible.managed.perModel,
    false
  );
  const reasonCount = reasons.length;
  service.updateManagedLlamaServer({ enabled: true });
  assert.equal(reasons.length, reasonCount);
  assert.deepEqual(reasons, Array(3).fill('managed_llama_server_updated'));

  const persisted = JSON.parse(fs.readFileSync(service.store.filePath, 'utf8'));
  assert.deepEqual(
    persisted.localEngines.openaiCompatible.managed,
    service.getLocalEngines().openaiCompatible.managed
  );
});

test('normalizeState rejects non-http OpenAI-compatible apiUrl', () => {
  for (const apiUrl of ['javascript:alert(1)', 'file:///C:/models']) {
    const normalized = normalizeState({ localEngines: { openaiCompatible: { apiUrl } } });
    assert.equal(normalized.localEngines.openaiCompatible.apiUrl, '');
  }
});

test('normalizeState rejects credentials in OpenAI-compatible apiUrl', () => {
  const normalized = normalizeState({
    localEngines: {
      openaiCompatible: { apiUrl: 'http://user:secret@127.0.0.1:8033/v1' },
    },
  });
  assert.equal(normalized.localEngines.openaiCompatible.apiUrl, '');
});

test('managed perModel keeps a valid llama-server runtime with its build and drops anything else', () => {
  const runtime = process.platform === 'win32'
    ? 'G:\\llmmodels\\runtimes\\llama-prism-b10683-cuda13.3\\llama-server.exe'
    : '/opt/llama-prism/llama-server';
  const notServer = process.platform === 'win32' ? 'C:\\Windows\\System32\\calc.exe' : '/usr/bin/calc';
  const managed = normalizeState({ localEngines: { openaiCompatible: { managed: { perModel: {
    'bonsai-a': { engine: 'llama-server', runtimePath: runtime, runtimeBuild: 10683 },
    'bonsai-b': { engine: 'llama-server', runtimePath: runtime, runtimeBuild: 0 },
    'bonsai-c': { engine: 'llama-server', runtimePath: notServer, runtimeBuild: 5 },
    'bonsai-d': { engine: 'llama-server', runtimeBuild: 10683 },
    'bonsai-e': { engine: 'llama-server', runtimePath: 'relative/llama-server', runtimeBuild: 1 },
    plain: { engine: 'llama-server' },
  } } } } }).localEngines.openaiCompatible.managed;
  assert.equal(managed.perModel['bonsai-a'].runtimePath, runtime);
  assert.equal(managed.perModel['bonsai-a'].runtimeBuild, 10683);
  assert.equal(managed.perModel['bonsai-b'].runtimePath, runtime);
  assert.equal('runtimeBuild' in managed.perModel['bonsai-b'], false, 'a bogus build is dropped, the path kept');
  for (const key of ['bonsai-c', 'bonsai-d', 'bonsai-e']) {
    assert.equal('runtimePath' in managed.perModel[key], false, key);
    assert.equal('runtimeBuild' in managed.perModel[key], false, key);
  }
  assert.deepEqual(Object.keys(managed.perModel.plain), ['engine', 'modelPath', 'tag', 'mtp'],
    'entries without a runtime keep their existing shape');
});

test('lastUsedTag must name an existing entry so a removed model never stays the autostart target', () => {
  const orphan = normalizeState({ localEngines: { openaiCompatible: { managed: {
    lastUsedTag: 'gone-model', perModel: { 'kept-model': { engine: 'llama-server' } },
  } } } }).localEngines.openaiCompatible.managed;
  assert.equal(orphan.lastUsedTag, '');

  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-managed-last-used-'));
  trackDirectory(userDataPath);
  const service = new ShellConfigService({ userDataPath, env: {} });
  const managed = () => service.getLocalEngines().openaiCompatible.managed;
  service.updateManagedLlamaServer({
    enabled: true,
    lastUsedTag: 'model-a',
    perModel: { 'model-a': { engine: 'llama-server' }, 'model-b': { engine: 'llama-server' } },
  });
  assert.equal(managed().lastUsedTag, 'model-a', 'the combined tag + entry write from a Use survives');
  service.updateManagedLlamaServer({ perModel: { 'model-b': null } });
  assert.equal(managed().lastUsedTag, 'model-a', 'removing another model keeps the target');
  service.updateManagedLlamaServer({ perModel: { 'model-a': null } });
  assert.equal(managed().lastUsedTag, '', 'removing the target clears it');
  const persisted = JSON.parse(fs.readFileSync(service.store.filePath, 'utf8'));
  assert.equal(persisted.localEngines.openaiCompatible.managed.lastUsedTag, '');
});

test('a saved retired plugin_host preferred engine falls back to the default engine', () => {
  const { normalizePreferredEngineType } = require('../services/shell-config-engines');
  assert.equal(normalizePreferredEngineType('plugin_host'), '');
  assert.equal(normalizePreferredEngineType(' PLUGIN_HOST '), '');
  assert.equal(normalizePreferredEngineType('vllm'), 'vllm');
  const state = normalizeState({ preferredEngineType: 'plugin_host' });
  assert.equal(state.preferredEngineType, '');
});

test('localEngines.embedding backfills defaults on older configs without a version bump', () => {
  const fresh = normalizeState({});
  assert.deepEqual(fresh.localEngines.embedding, {
    enabled: true,
    modelPath: '',
    profileId: '',
    device: 'cpu',
    dims: 0,
  });
  const v51 = normalizeState({ version: 51, localEngines: { openaiCompatible: { port: 9000 } } });
  assert.deepEqual(v51.localEngines.embedding, fresh.localEngines.embedding);
  assert.deepEqual(normalizeState(v51).localEngines, v51.localEngines, 'idempotent');
});

test('normalizeEmbeddingSettings keeps valid values and collapses anything else to the default', () => {
  const win = (value) => normalizeEmbeddingSettings(value, { platform: 'win32' });
  assert.deepEqual(win({
    enabled: false,
    modelPath: '  D:\\Models\\embeddinggemma-300m.GGUF  ',
    profileId: 'qwen3-embedding',
    device: 'gpu',
    dims: 256,
  }), {
    enabled: false,
    modelPath: 'D:\\Models\\embeddinggemma-300m.GGUF',
    profileId: 'qwen3-embedding',
    device: 'gpu',
    dims: 256,
  });
  for (const modelPath of [
    '\\\\server\\share\\embed.gguf', '\\\\?\\C:\\embed.gguf', 'embed.gguf', 'C:\\models\\embed.bin',
    '/models/embed.gguf', `C:\\${'x'.repeat(1020)}.gguf`, 42,
  ]) {
    assert.equal(win({ modelPath }).modelPath, '', String(modelPath).slice(0, 40));
  }
  assert.equal(normalizeEmbeddingSettings({ modelPath: '/models/embed.gguf' }, { platform: 'linux' }).modelPath,
    '/models/embed.gguf');
  for (const profileId of ['Nomic', '-bge', 'a'.repeat(33), 'e5 ', 7]) {
    assert.equal(win({ profileId }).profileId, '');
  }
  for (const dims of [-1, 4097, 1.5, '256', null]) {
    assert.equal(win({ dims }).dims, 0);
  }
  assert.equal(win({ dims: 4096 }).dims, 4096);
  assert.equal(win({ device: 'npu' }).device, 'cpu');
  assert.equal(win({ enabled: 'no' }).enabled, true);
  assert.deepEqual(win(null), win({}));
  assert.deepEqual(win([]), win({}));
});

test('NInfer settings backfill, bound the watchdog thresholds, and persist a deep-merged patch (row 54)', () => {
  const fresh = normalizeState({});
  assert.deepEqual(fresh.localEngines.ninfer, {
    lastUsedArtifactId: '', suggestionDismissed: false, contextSize: 153600, mtp: true, vision: true,
    watchdog: { enabled: false, maxWatts: 460, maxTempC: 83 },
  });
  const bounded = normalizeState({ localEngines: { ninfer: {
    lastUsedArtifactId: '../evil', contextSize: 12345, mtp: 'no', suggestionDismissed: 1,
    watchdog: { enabled: 'yes', maxWatts: 5000, maxTempC: 20 },
  } } }).localEngines.ninfer;
  assert.deepEqual(bounded, {
    lastUsedArtifactId: '', suggestionDismissed: false, contextSize: 153600, mtp: true, vision: true,
    watchdog: { enabled: false, maxWatts: 460, maxTempC: 83 },
  });
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-ninfer-settings-'));
  trackDirectory(userDataPath);
  const service = new ShellConfigService({ userDataPath, env: {} });
  assert.deepEqual(service.updateNinferSettings({ watchdog: { enabled: true, maxWatts: 430 } }).watchdog,
    { enabled: true, maxWatts: 430, maxTempC: 83 });
  // A later toggle keeps the user's watt threshold.
  assert.deepEqual(service.updateNinferSettings({ watchdog: { enabled: false } }).watchdog,
    { enabled: false, maxWatts: 430, maxTempC: 83 });
  const updated = service.updateNinferSettings({ lastUsedArtifactId: 'qwen3.8-27b-nvfp4', contextSize: 131072, mtp: false, vision: false });
  assert.equal(updated.lastUsedArtifactId, 'qwen3.8-27b-nvfp4');
  assert.equal(updated.contextSize, 131072);
  assert.equal(updated.mtp, false);
  assert.equal(updated.vision, false);
  // 192k is an offered window (8-bit cache, 2026-10-20), so it survives normalization.
  assert.equal(service.updateNinferSettings({ contextSize: 196608 }).contextSize, 196608);
  service.updateNinferSettings({ contextSize: 131072 });
  const persisted = JSON.parse(fs.readFileSync(service.store.filePath, 'utf8'));
  assert.equal(persisted.localEngines.ninfer.watchdog.maxWatts, 430);
  assert.equal(persisted.localEngines.ninfer.lastUsedArtifactId, 'qwen3.8-27b-nvfp4');
  assert.equal(new ShellConfigService({ userDataPath, env: {} }).getLocalEngines().ninfer.vision, false);
  assert.equal(service.updateNinferSettings({ mtp: false }).vision, false);
  // An unchanged patch writes nothing and returns the current slice.
  assert.deepEqual(service.updateNinferSettings({ mtp: false }), updated);
});

test('Strata settings backfill, bound every field, and deep-merge the watchdog and learned windows (row 200)', () => {
  const fresh = normalizeState({});
  assert.deepEqual(fresh.localEngines.strata, {
    slots: 4, kv: 'k8v8', context: null, vision: true, drafting: 'off', lastUsed: false, learnedFits: {},
    watchdog: { enabled: false, maxWatts: 460, maxTempC: 83 },
  });
  const bounded = normalizeState({ localEngines: { strata: {
    slots: 3, kv: 'fp16', context: 12, vision: 'yes', drafting: 'auto', lastUsed: 1, exe: 'C:\\evil.exe',
    learnedFits: { '4:k8v8': 40960, '8:auto': 9999, '1:auto': 'big', '2:k8v4': 512 },
    watchdog: { enabled: 'yes', maxWatts: 5000, maxTempC: 20 },
  } } }).localEngines.strata;
  assert.deepEqual(bounded, {
    slots: 4, kv: 'k8v8', context: null, vision: true, drafting: 'off', lastUsed: false, learnedFits: { '4:k8v8': 40960 },
    watchdog: { enabled: false, maxWatts: 460, maxTempC: 83 },
  });
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-strata-settings-'));
  trackDirectory(userDataPath);
  const service = new ShellConfigService({ userDataPath, env: {} });
  assert.deepEqual(service.updateStrataSettings({ learnedFits: { '2:k8v4': 65536 } }).learnedFits, { '2:k8v4': 65536 });
  assert.deepEqual(service.updateStrataSettings({ learnedFits: { '1:k8v4': 131072 } }).learnedFits, { '2:k8v4': 65536, '1:k8v4': 131072 });
  service.updateStrataSettings({ watchdog: { enabled: true, maxWatts: 430 } });
  assert.deepEqual(service.updateStrataSettings({ watchdog: { enabled: false } }).watchdog, { enabled: false, maxWatts: 430, maxTempC: 83 });
  const updated = service.updateStrataSettings({ slots: 1, kv: 'auto', context: 200000, drafting: 'dspark', lastUsed: true });
  assert.equal(updated.slots, 1);
  assert.equal(updated.kv, 'auto');
  assert.equal(updated.context, 200000);
  assert.equal(updated.drafting, 'dspark');
  assert.equal(service.updateStrataSettings({ context: null }).context, null, 'back to largest that fits');
  assert.equal(new ShellConfigService({ userDataPath, env: {} }).getLocalEngines().strata.lastUsed, true);
});

// Row 216 phase 2: storage.modelsFolder is written only by main-side tools (the storage move tool).
test('storage.modelsFolder survives load and unrelated writes, drops bad shapes, and no managed patch sets it', () => {
  const modelsFolder = path.join(os.tmpdir(), 'jenny-storage-root-row216');
  assert.deepEqual(normalizeState({}).storage, { modelsFolder: '', modelsDownloadDir: '' });
  assert.equal(normalizeState({ storage: { modelsFolder } }).storage.modelsFolder, modelsFolder);
  for (const bad of ['relative\\models', '\\\\server\\share\\models', 42, null, `${modelsFolder}\nx`]) {
    assert.equal(normalizeState({ storage: { modelsFolder: bad } }).storage.modelsFolder, '', String(bad));
  }

  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-storage-setting-'));
  trackDirectory(userDataPath);
  fs.writeFileSync(path.join(userDataPath, 'shell-config.json'), JSON.stringify({ version: CONFIG_VERSION, storage: { modelsFolder } }));
  const service = new ShellConfigService({ userDataPath, env: {} });
  assert.equal(service.getState().storage.modelsFolder, modelsFolder);
  service.updateStartupModelLoad(false);
  service.updateManagedLlamaServer({ storage: { modelsFolder: 'D:\\elsewhere' }, modelsFolder: 'D:\\elsewhere' });
  assert.equal(service.getState().storage.modelsFolder, modelsFolder);
  const persisted = JSON.parse(fs.readFileSync(service.store.filePath, 'utf8'));
  assert.deepEqual(persisted.storage, { modelsFolder, modelsDownloadDir: '' });
  assert.equal(JSON.stringify(persisted.localEngines).includes('elsewhere'), false);
});
