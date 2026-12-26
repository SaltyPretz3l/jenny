'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const { JSDOM } = require('jsdom');

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test('Data settings skips getOverview on normal Chat boot, still discovers fresh restore, and loads overview on demand', async (t) => {
  const calls = [];
  const candidate = {
    archivePath: 'D:\\Archives\\jenny-1',
    fingerprint: 'fp-boot-1',
    createdAt: '2026-12-17',
    encrypted: false,
    counts: { entries: 2, bytes: 2048 },
  };
  const dom = new JSDOM(
    '<!doctype html><html data-active-view="chat"><body><section id="settingsView" hidden>'
    + '<section data-settings-section="account"><div id="dataLifecycleSettingsMount"></div></section>'
    + '</section></body></html>',
    { runScripts: 'outside-only', url: 'http://localhost/' },
  );
  t.after(() => dom.window.close());
  Object.assign(dom.window, {
    inventoryActionButton: require('../renderer/inventory/action-button'),
    inventoryTextField: require('../renderer/inventory/text-field'),
    inventoryToggleSwitch: require('../renderer/inventory/toggle-switch'),
    inventoryProgressBar: require('../renderer/inventory/progress-bar'),
    dataLifecycleUtils: require('../renderer/features/renderer-data-lifecycle-utils'),
    rendererAsyncFence: require('../renderer/shared/async-fence'),
    stringUtils: require('../shared/string-utils'),
    jennyShell: {
      dataLifecycle: {
        getOverview: async () => {
          calls.push('getOverview');
          return { ok: true, counts: { chats: 42, attachments: 7, memory: 1, workspace: 3 }, workspace: { available: true, name: 'Repo' } };
        },
        findRestoreCandidates: async () => {
          calls.push('findRestoreCandidates');
          return { ok: true, freshProfile: true, candidates: [candidate] };
        },
        onProgress: () => () => {},
        syncPortablePreferences: async () => {},
      },
    },
  });
  dom.window.eval(fs.readFileSync(path.join(__dirname, '..', 'renderer/features/renderer-data-lifecycle.js'), 'utf8'));
  await settle();
  await settle();

  assert.deepEqual(calls, ['findRestoreCandidates'], 'normal Chat boot skips getOverview while keeping fresh-profile restore discovery');
  assert.ok(dom.window.document.querySelector('.data-lifecycle-modal'), 'fresh-profile restore modal still opens');

  // Opening Data & privacy triggers refreshOverview and coalesces concurrent calls.
  await Promise.all([
    dom.window.rendererDataLifecycle.refreshOverview(),
    dom.window.rendererDataLifecycle.refreshOverview(),
  ]);
  assert.deepEqual(calls, ['findRestoreCandidates', 'getOverview']);
  assert.match(dom.window.document.getElementById('dataLifecycleSettingsMount').textContent, /42 chats/);
});

test('health pill serves normal startup lifecycle without getJennyStatus, fetches on failure and popover open', async (t) => {
  const dom = new JSDOM('<!doctype html><body><div id="workbenchHealthPillSlot"></div></body>', { url: 'http://localhost/' });
  t.after(() => dom.window.close());
  const originalDoc = globalThis.document;
  const originalWin = globalThis.window;
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;
  t.after(() => {
    globalThis.document = originalDoc;
    globalThis.window = originalWin;
  });

  let statusCalls = 0;
  dom.window.jennyShell = {
    diagnostics: {
      getJennyStatus: async () => {
        statusCalls += 1;
        return {
          runtime: {
            lifecycle: { state: 'error', phase: 'failed', detail: 'sidecar exited' },
            engine: 'llama-server',
          },
          logs: { available: true, recent_issues: [] },
          slow_operations: { available: true, items: [] },
        };
      },
    },
  };

  const { createHealthPillController } = require('../renderer/shell/renderer-health-pill-utils');
  const controller = createHealthPillController({
    window: dom.window,
    document: dom.window.document,
    slot: dom.window.document.getElementById('workbenchHealthPillSlot'),
  });
  t.after(() => controller.dispose());

  controller.syncFromBackendStatus({ phase: 'starting', detail: 'Booting' });
  controller.syncFromBackendStatus({ phase: 'ready', engine: 'llama-server', model: 'qwen4' });
  await settle();
  assert.equal(statusCalls, 0, 'healthy startup transitions do not invoke getJennyStatus');
  assert.equal(controller.getState().tone, 'success');

  controller.syncFromBackendStatus({ phase: 'failed', detail: 'sidecar exited' });
  await settle();
  assert.equal(statusCalls, 1, 'real failure fetches detailed diagnostics');
});

test('the title bar names a model that a turn, a wake or a helper loaded', () => {
  const { mergeBackendStatusSnapshot } = require('../renderer/shell/renderer-health-pill-gpu');
  const unloaded = { runtime: { engine: 'llama-server', model: '', model_loaded: false, lifecycle: { state: 'ready', model_state: 'unloaded' } } };
  const push = (snapshot, stage) => mergeBackendStatusSnapshot(snapshot, {
    phase: stage === 'ready' ? 'ready' : 'model_loading', model_state: stage, model_acquisition: { stage, requested_model: 'glimmer' },
  }).snapshot;
  const loading = push(unloaded, 'loading');
  assert.equal(loading.runtime.model_loaded, false, 'not loaded while it loads');
  const loaded = push(loading, 'ready');
  assert.equal(loaded.runtime.model, 'glimmer');
  assert.equal(loaded.runtime.model_loaded, true);
  // A later push for the same load keeps the name a status read gave it.
  const read = { runtime: { ...loaded.runtime, model: 'glimmer-canonical' } };
  assert.equal(push(read, 'ready').runtime.model, 'glimmer-canonical');
});

test('the title bar moves to the engine a chat loaded: a local model is not shown as the cloud one before it', () => {
  const { mergeBackendStatusSnapshot } = require('../renderer/shell/renderer-health-pill-gpu');
  const { readModelResidency } = require('../renderer/shell/renderer-health-pill-markup-utils');
  const cloud = { runtime: { engine: 'api-provider', model: 'api-provider/a/haiku', model_loaded: true,
    local_runtime: { model: { residency: 'remote', configured: true } }, lifecycle: { state: 'ready', model_state: 'ready' } } };
  const push = (snapshot, stage) => mergeBackendStatusSnapshot(snapshot, {
    phase: stage === 'ready' ? 'ready' : 'model_loading', model_state: stage,
    model_acquisition: { stage, requested_model: 'glimmer', engine: 'openai-compatible' },
  }).snapshot;
  const { runtime } = push(push(cloud, 'loading'), 'ready');
  assert.deepEqual([runtime.engine, runtime.model, runtime.model_loaded], ['openai-compatible', 'glimmer', true]);
  assert.equal(readModelResidency(runtime).isProvider, false);
  // Two cloud chats in a row: the second model settles with no loading push between.
  const cloudPush = (snapshot, model) => mergeBackendStatusSnapshot(snapshot, { phase: 'ready', model_state: 'ready',
    model_acquisition: { stage: 'ready', requested_model: model, engine: 'api-provider' } }).snapshot;
  assert.equal(cloudPush(cloudPush(cloud, 'api-provider/a/haiku'), 'api-provider/b/other').runtime.model, 'api-provider/b/other');
});

test('getJennyStatus coalesces equivalent concurrent reads and stays fresh on sequential calls', async () => {
  const { getJennyStatus } = require('../services/backend/jenny-status-composer');
  let residentReads = 0;
  let release;
  const service = {
    getBackendStatus: () => ({ phase: 'ready', engine: 'ollama', model: 'm1' }),
    getResidentModels: () => {
      residentReads += 1;
      if (residentReads === 1) {
        return new Promise((resolve) => { release = () => resolve([{ name: 'm1', sizeBytes: 1000, vramBytes: 1000 }]); });
      }
      return Promise.resolve([{ name: 'm2', sizeBytes: 2000, vramBytes: 2000 }]);
    },
    currentStatus: { engine: 'ollama' },
  };
  const p1 = getJennyStatus(service, { includeHarness: false, recentLogLimit: 10 });
  const p2 = getJennyStatus(service, { includeHarness: false, recentLogLimit: 10 });
  await settle();
  release();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1, r2, 'concurrent equivalent calls share one promise');
  assert.equal(residentReads, 1);

  const r3 = await getJennyStatus(service, { includeHarness: false, recentLogLimit: 10 });
  assert.notEqual(r3, r1, 'sequential refresh computes a fresh snapshot');
});

test('team:host-status answers absent host without loading services/team/host/host-controller.js', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-team-absent-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { registerTeam } = require('../services/main/team-registration');
  let hostLoaded = false;
  const backend = new EventEmitter();
  backend.featureFlags = { team: true };
  backend.getBackendStatus = () => ({ phase: 'ready' });
  const handlers = new Map();
  const reg = registerTeam(
    { handle: (channel, fn) => handlers.set(channel, fn) },
    {
      authorization: { authorize: () => true },
      featureFlags: { team: true },
      backendService: backend,
      userDataPath: dir,
      readOfflineMode: () => 'disabled',
      hostOptions: { platform: 'win32', now: () => 0 },
      loadHost: () => {
        hostLoaded = true;
        throw new Error('host-controller must not load when no host exists');
      },
    },
  );
  t.after(() => reg.dispose());

  const result = await handlers.get('team:host-status')({ sender: {} }, undefined);
  assert.equal(hostLoaded, false);
  assert.equal(result.ok, true);
  assert.deepEqual(result.host, require('../renderer/team/renderer-team-store').EMPTY_HOST);
});

test('listLocalGgufs coalesces overlapping scans into one filesystem pass', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-gguf-coalesce-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'models', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'models', 'demo', 'demo.gguf'), Buffer.alloc(64));

  const { registerLlamaServerIpcHandlers } = require('../services/main/llama-server-ipc-handlers');
  let prepareCalls = 0;
  let releasePrepare;
  const handlers = new Map();
  registerLlamaServerIpcHandlers(
    { handle: (ch, fn) => handlers.set(ch, fn) },
    {
      authorization: { authorize: () => true },
      getManager: () => ({
        firstLoad: {
          prepare: () => {
            prepareCalls += 1;
            return new Promise((resolve) => { releasePrepare = resolve; });
          },
        },
      }),
      userDataPath: dir,
      repoRoot: dir,
    },
  );
  const invoke = handlers.get('llama-server:list-local-ggufs');
  const p1 = invoke({});
  const p2 = invoke({});
  await settle();
  assert.equal(prepareCalls, 1, 'overlapping listLocalGgufs calls share one scan');
  releasePrepare();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r1.entries.length, 1);
  assert.equal(r2.entries.length, 1);
});

test('a ready push drops the failure of a server that no longer matters; a load still failed keeps it', () => {
  const { mergeBackendStatusSnapshot: merge } = require('../renderer/shell/renderer-health-pill-gpu');
  const { deriveRuntimeHealthState } = require('../renderer/shell/renderer-runtime-health-utils');
  const failed = { runtime: { lifecycle: { state: 'model_unavailable' }, managed_server: { kind: 'ninfer', state: 'stopped', last_error: 'vram_in_use' }, llama_server: { state: 'ready' } } };
  const tone = (push) => deriveRuntimeHealthState(merge(failed, push).snapshot).tone;
  assert.equal(tone({ phase: 'model_unavailable', model_state: 'unavailable' }), 'danger');
  assert.equal(tone({ phase: 'model_loading', model_state: 'loading' }), 'danger');
  assert.notEqual(tone({ phase: 'ready', model_state: 'ready' }), 'danger');
  assert.deepEqual(merge(failed, { phase: 'ready', model_state: 'ready' }).snapshot.runtime.llama_server, { state: 'ready' });
});
