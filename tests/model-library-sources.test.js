'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createModelLibrarySource,
  createPullController,
  libraryTagFromPath,
  projectLibraryGgufs,
  decorateLibraryCards,
} = require('../renderer/shell/model-library/model-library-sources');
const { managedModelKey } = require('../renderer/shell/model-library/model-library-merge');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

function sourceHarness(overrides = {}) {
  const calls = [];
  const models = {
    async list() {
      calls.push('models.list');
      return {
        data: [{
          id: 'installed:1b',
          size: 42,
          engine_type: 'ollama',
          parameterSize: '1B',
          quantizationLevel: 'Q4_K_M',
          digest: 'sha256:abc',
        }],
      };
    },
    async listOllamaTags() {
      calls.push('models.listOllamaTags');
      return { data: [{ name: 'tag-only:2b', size: 84 }] };
    },
    ...(overrides.models || {}),
  };
  const offline = {
    async getDiagnostics() {
      calls.push('offline.getDiagnostics');
      return {
        modelRecommendations: [{ pullTag: 'recommended:3b' }],
        modelFitEstimates: [{ modelId: 'installed:1b', vramRequiredMb: 2048 }],
        hardwareProfile: { gpu: { type: 'cuda', vram_mb: 12000 } },
        memory: { totalMb: 32000 },
        catalogMeta: { version: 4 },
      };
    },
    ...(overrides.offline || {}),
  };
  const llamaServer = {
    async listLocalGgufs() {
      calls.push('llamaServer.listLocalGgufs');
      return {
        ok: true,
        entries: [{
          tag: ' Gemma4:12B ',
          source: ' library ',
          dir: ' C:\\models ',
          mainGguf: ' main.gguf ',
          drafterGguf: ' draft.gguf ',
          mmproj: ' vision.gguf ',
          sizeBytes: '2048',
        }, { tag: '  ', sizeBytes: 10 }],
      };
    },
    async getStatus() {
      calls.push('llamaServer.getStatus');
      return {
        ok: true,
        state: ' READY ',
        alias: ' Gemma4:12B ',
        port: '8033',
        accelerationMode: ' MTP ',
        reused: true,
      };
    },
    ...(overrides.llamaServer || {}),
  };
  const shell = { models, offline, llamaServer, ...(overrides.shell || {}) };
  const source = createModelLibrarySource({
    windowRef: { jennyShell: shell },
    appendClientLog: () => {},
  });
  return { source, calls };
}

test('model library source isolates every bridge failure and preserves successful sources', async (t) => {
  const cases = [
    {
      name: 'installed',
      overrides: { models: { async list() { throw new Error('list failed'); } } },
      unavailable: 'installed',
      assertOthers(result) {
        assert.equal(result.ollamaTags.length, 1);
        assert.equal(result.recommendations.length, 1);
      },
    },
    {
      name: 'ollama tags',
      overrides: { models: { async listOllamaTags() { throw new Error('tags failed'); } } },
      unavailable: 'ollamaTags',
      assertOthers(result) {
        assert.equal(result.installed.length, 1);
        assert.equal(result.recommendations.length, 1);
      },
    },
    {
      name: 'diagnostics',
      overrides: { offline: { async getDiagnostics() { throw new Error('diag failed'); } } },
      unavailable: 'diagnostics',
      assertOthers(result) {
        assert.equal(result.installed.length, 1);
        assert.equal(result.ollamaTags.length, 1);
        assert.deepEqual(result.fitEstimates, []);
      },
    },
    {
      name: 'local GGUF files',
      overrides: {
        llamaServer: { async listLocalGgufs() { throw new Error('ggufs failed'); } },
      },
      unavailable: 'localGgufs',
      assertOthers(result) {
        assert.equal(result.installed.length, 1);
        assert.equal(result.llamaServer.state, 'ready');
      },
    },
    {
      name: 'llama-server status',
      overrides: { llamaServer: { getStatus: undefined } },
      unavailable: 'llamaServer',
      assertOthers(result) {
        assert.equal(result.ollamaTags.length, 1);
        assert.equal(result.localGgufs.length, 1);
      },
    },
  ];

  for (const entry of cases) {
    await t.test(entry.name, async () => {
      const { source } = sourceHarness(entry.overrides);
      const result = await source.load({ llamaServer: true });
      assert.equal(typeof result.unavailable[entry.unavailable], 'string');
      assert.ok(result.unavailable[entry.unavailable].length > 0);
      entry.assertOthers(result);
    });
  }
});

test('model library source normalizes installed entries and diagnostics fields', async () => {
  const { source } = sourceHarness();
  const result = await source.load({ llamaServer: true });

  assert.deepEqual(result.installed, [{
    id: 'installed:1b',
    size: 42,
    engine_type: 'ollama',
    available: true,
    reason: '',
    parameterSize: '1B',
    quantizationLevel: 'Q4_K_M',
    digest: 'sha256:abc',
  }]);
  assert.deepEqual(result.fitEstimates, [{ modelId: 'installed:1b', vramRequiredMb: 2048 }]);
  assert.deepEqual(result.hardware, { gpu: { type: 'cuda', vram_mb: 12000 } });
  assert.deepEqual(result.memory, { totalMb: 32000 });
  assert.deepEqual(result.catalogMeta, { version: 4 });
  assert.deepEqual(result.localGgufs, [{
    tag: 'Gemma4:12B',
    source: 'library',
    dir: 'C:\\models',
    mainGguf: 'main.gguf',
    drafterGguf: 'draft.gguf',
    sizeBytes: 2048,
  }]);
  assert.deepEqual(result.llamaServer, {
    state: 'ready',
    alias: 'Gemma4:12B',
    modelPath: '',
    port: 8033,
    accelerationMode: 'mtp',
    reused: true,
    identityRetained: false,
  });
});

test('model library source flags a read taken before the managed sidecar was ready as pending', async () => {
  const notReady = { available: false, reason: 'Managed sidecar is not ready yet.', data: [] };
  const early = sourceHarness({
    models: { async list() { return notReady; }, async listOllamaTags() { return notReady; } },
    offline: { async getDiagnostics() { return { hardwareProfile: null, managedSidecar: { ready: false } }; } },
  });
  const pending = await early.source.load({});
  assert.equal(pending.backendPending, true);
  assert.equal(pending.hardwarePending, true);
  assert.equal(pending.hardware, null);

  // Ready but the probe still came back empty: a real "not detected", no retry.
  const noProfile = sourceHarness({
    offline: { async getDiagnostics() { return { hardwareProfile: null, managedSidecar: { ready: true } }; } },
  });
  const detectedNothing = await noProfile.source.load({});
  assert.equal(detectedNothing.backendPending, false);
  assert.equal(detectedNothing.hardwarePending, false);

  const ready = await sourceHarness().source.load({});
  assert.equal(ready.backendPending, false);
  assert.equal(ready.hardwarePending, false);
});

test('model library source treats a missing llamaServer namespace as normal unavailability', async () => {
  const { source } = sourceHarness({ shell: { llamaServer: undefined } });
  const result = await source.load({ llamaServer: true });

  assert.equal(typeof result.unavailable.localGgufs, 'string');
  assert.equal(typeof result.unavailable.llamaServer, 'string');
  assert.deepEqual(result.localGgufs, []);
  assert.equal(result.llamaServer, null);
  assert.equal(result.installed.length, 1);
  assert.equal(result.ollamaTags.length, 1);
  assert.equal(result.recommendations.length, 1);
});

test('model library source reports fail-soft llama-server payloads as unavailable', async () => {
  const { source } = sourceHarness({
    llamaServer: {
      async listLocalGgufs() { return { ok: false, reason: 'scan unavailable' }; },
      async getStatus() { return { ok: false, reason: 'status unavailable' }; },
    },
  });
  const result = await source.load({ llamaServer: true });

  // Reason codes stay internal; the status line gets the human sentence.
  assert.equal(result.unavailable.localGgufs, 'Local GGUF files unavailable.');
  assert.equal(result.unavailable.llamaServer, 'llama-server status unavailable.');
  assert.deepEqual(result.localGgufs, []);
  assert.equal(result.llamaServer, null);
  assert.equal(result.installed.length, 1);
});

// Same-option concurrent loads coalesce, so exercise stale loads across differing source sets.
test('model library source exposes monotonic generations for caller-side stale-load drops', async () => {
  const first = deferred();
  const second = deferred();
  let calls = 0;
  const { source } = sourceHarness({
    models: {
      list() {
        calls += 1;
        return calls === 1 ? first.promise : second.promise;
      },
    },
  });

  const olderPromise = source.load();
  const newerPromise = source.load({ llamaServer: true });
  assert.equal(source.latestGeneration(), 2);
  second.resolve({ data: ['newer'] });
  const newer = await newerPromise;
  first.resolve({ data: ['older'] });
  const older = await olderPromise;

  assert.equal(older.generation, 1);
  assert.equal(newer.generation, 2);
  assert.equal(source.latestGeneration(), 2);
  assert.equal(older.generation === source.latestGeneration(), false);
  assert.deepEqual(newer.installed, [{
    id: 'newer', size: 0, engine_type: '', available: true, reason: '',
  }]);
  assert.deepEqual(older.installed, [{
    id: 'older', size: 0, engine_type: '', available: true, reason: '',
  }]);
});

test('pull controller filters request ids, reports progress and completion transitions, and never loads a model', async (t) => {
  const callLog = [];
  const changes = [];
  let progressListener;
  const setupService = {
    subscribePullProgress(listener) {
      callLog.push('setup.subscribePullProgress');
      progressListener = listener;
      return () => callLog.push('setup.unsubscribePullProgress');
    },
    async startOllamaPull(payload) {
      callLog.push(['setup.startOllamaPull', payload]);
      return { requestId: payload.requestId, status: 'running' };
    },
  };
  let controller;
  controller = createPullController({
    setupService,
    onChange(key) {
      changes.push({ key, pull: controller.getPulls()[key] });
    },
  });
  t.after(() => controller.dispose());

  await controller.start('Gemma4');
  const key = 'gemma4:latest';
  const requestId = controller.getPulls()[key].requestId;
  const beforeForeign = changes.length;
  progressListener({ requestId: 'foreign', status: 'running', percent: 90 });
  assert.equal(changes.length, beforeForeign);

  progressListener({
    requestId,
    status: 'running',
    percent: 35,
    downloadedBytes: 10 * 1024 * 1024,
    totalBytes: 20 * 1024 * 1024,
  });
  assert.equal(controller.getPulls()[key].percent, 35);
  assert.equal(controller.getPulls()[key].bytesText, '10MB / 20MB');
  progressListener({ requestId, status: 'completed', percent: 100 });

  assert.equal(controller.getPulls()[key], undefined);
  assert.ok(changes.some((entry) => entry.pull && entry.pull.status === 'done'));
  assert.deepEqual(callLog.filter((entry) => Array.isArray(entry)).map((entry) => entry[0]), [
    'setup.startOllamaPull',
  ]);
  assert.ok(!callLog.includes('models.load'));
});

test('pull controller keeps an honest visible state when cancellation is refused', async (t) => {
  let progressListener;
  let changeCount = 0;
  const setupService = {
    subscribePullProgress(listener) {
      progressListener = listener;
      return () => {};
    },
    async startOllamaPull(payload) {
      return { requestId: payload.requestId, status: 'running' };
    },
    async cancelOllamaPull() {
      return { cancelled: false, code: 'termination_failed' };
    },
  };
  const controller = createPullController({
    setupService,
    onChange() { changeCount += 1; },
  });
  t.after(() => controller.dispose());

  await controller.start('qwen:7b');
  const requestId = controller.getPulls()['qwen:7b'].requestId;
  progressListener({ requestId, status: 'running', percent: 12 });
  const beforeCancel = changeCount;
  await controller.cancel('QWEN:7B');

  assert.equal(controller.getPulls()['qwen:7b'].status, 'running');
  assert.equal(controller.getPulls()['qwen:7b'].cancelFailed, true);
  assert.equal(changeCount, beforeCancel + 1);
});

test('model library source skips the advisory llama-server reads unless asked', async () => {
  const { source, calls } = sourceHarness();
  const result = await source.load();

  assert.ok(!calls.some((call) => call.startsWith('llamaServer.')), calls.join(','));
  assert.deepEqual(result.localGgufs, []);
  assert.equal(result.llamaServer, null);
  assert.equal('localGgufs' in result.unavailable, false);
  assert.equal('llamaServer' in result.unavailable, false);
  assert.equal(result.installed.length, 1);
});

test('model library source keeps the team fields of a team model row', async () => {
  const { source } = sourceHarness({ models: { async list() {
    return { data: [{ id: 'team/team_alpha1/qwen3:70b', engine_type: 'openai-compatible', team_id: 'team_alpha1', team_name: 'Alpha crew', context_length: 32768 },
      { id: 'plain:1b', engine_type: 'ollama' }] };
  } } });
  const result = await source.load();
  assert.deepEqual(result.installed.map((row) => [row.id, row.team_id, row.team_name, row.context_length]),
    [['team/team_alpha1/qwen3:70b', 'team_alpha1', 'Alpha crew', 32768], ['plain:1b', undefined, undefined, undefined]]);
});

// Row 205 F9: the part of a split model held in system memory rides from the scan to the library row.
test('a scanned GGUF keeps a positive ramBytes and drops zero, negative and non-number values', async () => {
  const entry = (tag, ramBytes) => ({ tag, dir: 'C:\\models', mainGguf: `${tag}.gguf`, sizeBytes: 100, ramBytes });
  const { source } = sourceHarness({ llamaServer: { async listLocalGgufs() {
    return { ok: true, entries: [entry('kept', 40), entry('zero', 0), entry('negative', -5), entry('text', '40'), entry('nan', Number.NaN), entry('none', undefined)] };
  } } });
  const result = await source.load({ llamaServer: true });

  assert.deepEqual(result.localGgufs.map((row) => [row.tag, row.ramBytes]), [
    ['kept', 40], ['zero', undefined], ['negative', undefined], ['text', undefined], ['nan', undefined], ['none', undefined],
  ]);
  assert.equal(Object.hasOwn(result.localGgufs[1], 'ramBytes'), false);
  assert.equal(result.localGgufs[0].sizeBytes, 100);
});

test('projectLibraryGgufs puts ramBytes on the row of the matching scanned entry only', () => {
  const dir = 'D:\\gguf\\qwen4';
  const modelPath = `${dir}\\Qwen4-Q4_K_M-00001-of-00002.gguf`;
  const tag = libraryTagFromPath(modelPath);
  const managed = { enabled: true, perModel: { [managedModelKey(tag)]: { engine: 'llama-server', tag, modelPath } } };
  const scanned = { tag, dir, mainGguf: 'Qwen4-Q4_K_M-00001-of-00002.gguf', sizeBytes: 900, ramBytes: 300 };
  const project = (localGgufs) => projectLibraryGgufs({ managed, localGgufs, ollamaTags: [], installed: [] });

  assert.deepEqual(project([scanned]), [{
    id: tag, size: 900, engine_type: 'openai-compatible', available: true, libraryGguf: true, ramBytes: 300,
  }]);
  assert.equal(Object.hasOwn(project([{ ...scanned, ramBytes: undefined }])[0], 'ramBytes'), false);
  assert.equal(Object.hasOwn(project([{ ...scanned, dir: 'D:\\other' }])[0], 'ramBytes'), false, 'another path');
});

// Row 205 C7 (D2 A): a file in a models folder with no saved entry gets a row; D3: the row shows the context a new model loads with.
test('a scanned GGUF with no saved entry becomes a found row; helpers, Ollama files, saved files and taken names do not', () => {
  const found = { tag: 'Qwen4-35B-A3B-UD-Q4_K_XL', dir: 'C:\\Users\\o\\AppData\\Roaming\\jenny\\models\\Qwen4-35B-A3B-UD-Q4_K_XL', mainGguf: 'Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf', sizeBytes: 900, ramBytes: 300, source: 'root', firstLoadContext: 131072 };
  const savedPath = 'D:\\gguf\\saved\\saved-model.gguf';
  const managed = { enabled: true, perModel: { 'saved-model': { engine: 'llama-server', tag: 'saved-model', modelPath: savedPath } } };
  const entries = [
    found,
    { tag: 'mmproj-only', dir: 'D:\\gguf\\v', mainGguf: 'mmproj-F16.gguf', sizeBytes: 10, source: 'root' },
    { tag: 'mtp-drafter', dir: 'D:\\gguf\\d', mainGguf: 'mtp-qwen.gguf', sizeBytes: 10, source: 'root' },
    { tag: 'llama3:8b', dir: 'C:\\ollama\\blobs', mainGguf: `sha256-${'a'.repeat(64)}`, sizeBytes: 10, source: 'ollama' },
    { tag: 'gemma3:4b', dir: 'D:\\gguf\\gemma', mainGguf: 'gemma.gguf', sizeBytes: 10, source: 'library' },
    { tag: 'saved-folder', dir: 'D:\\gguf\\saved', mainGguf: 'saved-model.gguf', sizeBytes: 10, source: 'root' },
    { tag: 'mistral', dir: 'D:\\gguf\\mistral', mainGguf: 'mistral.gguf', sizeBytes: 10, source: 'root' },
    { tag: 'empty', dir: 'D:\\gguf\\empty', mainGguf: '', sizeBytes: 0, source: 'root' },
  ];
  const rows = projectLibraryGgufs({ managed, localGgufs: entries, ollamaTags: [{ name: 'mistral:latest' }], installed: [] });
  const foundRows = rows.filter((row) => row.id !== 'saved-model');
  assert.deepEqual(foundRows, [{ id: 'Qwen4-35B-A3B-UD-Q4_K_XL', size: 900, engine_type: 'openai-compatible', available: true, libraryGguf: true, ramBytes: 300 }]);
  assert.ok(rows.some((row) => row.id === 'saved-model'), 'the saved entry keeps its own row');
  assert.deepEqual(projectLibraryGgufs({ managed: null, localGgufs: [found], ollamaTags: [], installed: [] }).map((row) => row.id), [found.tag], 'no saved entries at all');
});

test('decorateLibraryCards flags a found card as a llama-server row and gives llama-server rows the context main reports', () => {
  const dir = 'D:\\gguf\\qwen4';
  const modelPath = `${dir}\\qwen4-q4_k_m.gguf`;
  const savedTag = libraryTagFromPath(modelPath);
  const managed = { enabled: true, perModel: { [managedModelKey(savedTag)]: { engine: 'llama-server', tag: savedTag, modelPath } } };
  const localGgufs = [
    { tag: 'qwen4', dir, mainGguf: 'qwen4-q4_k_m.gguf', sizeBytes: 900, source: 'persisted', firstLoadContext: 65536 },
    { tag: 'Found-Model', dir: 'D:\\gguf\\found', mainGguf: 'Found-Model.gguf', sizeBytes: 500, source: 'root', firstLoadContext: 131072 },
  ];
  const merged = { cards: [
    { key: `${savedTag}:latest`, tag: savedTag, libraryGguf: true, selectedEngine: 'llama-server', contextLength: 0 },
    { key: 'found-model:latest', tag: 'Found-Model', libraryGguf: true, selectedEngine: 'ollama', contextLength: 0 },
    { key: 'llama3:8b', tag: 'llama3:8b', libraryGguf: false, selectedEngine: 'ollama', contextLength: 8192 },
  ] };
  const out = decorateLibraryCards(merged, { managed, localGgufs, ollamaTags: [], installed: [] });
  assert.equal(out, merged, 'decorated in place');
  const [saved, found, ollama] = out.cards;
  assert.equal(saved.contextLength, 65536, 'the scan entry’s context reaches the saved row (main already put a saved context there)');
  assert.equal(saved.foundGguf, undefined);
  assert.equal(found.foundGguf, true);
  assert.equal(found.selectedEngine, 'llama-server');
  assert.equal(found.contextLength, 131072);
  assert.equal(ollama.contextLength, 8192, 'an Ollama row is unchanged');
  assert.equal(ollama.foundGguf, undefined);

  assert.equal(decorateLibraryCards(null, {}), null);
});

test('normalizeLocalGgufs keeps a positive integer firstLoadContext only', async () => {
  const entry = (tag, firstLoadContext) => ({ tag, dir: 'C:\\models', mainGguf: `${tag}.gguf`, sizeBytes: 100, firstLoadContext });
  const { source } = sourceHarness({ llamaServer: { async listLocalGgufs() {
    return { ok: true, entries: [entry('kept', 131072), entry('zero', 0), entry('text', '8192'), entry('float', 1.5)] };
  } } });
  const result = await source.load({ llamaServer: true });
  assert.deepEqual(result.localGgufs.map((row) => [row.tag, row.firstLoadContext]), [['kept', 131072], ['zero', undefined], ['text', undefined], ['float', undefined]]);
});
