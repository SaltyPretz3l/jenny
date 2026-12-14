// new-test-file: feature-settings-service.test.js is at its 600-line cap
// The local helper in the feature-settings payload and its non-blocking sync (row 179 P5, C3).

const test = require('node:test');
const assert = require('node:assert/strict');

const { applyFeatureSettingsPatch, buildFeatureStatePayload } = require('../services/feature-settings-service');

const HELPER_PICK = Object.freeze({ engine: 'ninfer', model: 'qwen-27b' });
const tick = () => new Promise((resolve) => setImmediate(resolve));

function createHarness() {
  let state = { tools: {}, webSearch: {}, featureOverrides: {}, subagentRouting: {} };
  return {
    shellConfigService: {
      getState() { return structuredClone(state); },
      getWorkspaceRootStatus() { return { state: 'missing', message: 'Missing.' }; },
      updateFeatureSettings(patch) { state = { ...state, ...patch }; return structuredClone(state); },
      replaceState(next) { state = structuredClone(next); },
    },
  };
}

function helperBackend(harness, sync, extra = {}) {
  return {
    currentEngineType: 'chatgpt',
    featureFlags: { local_subagent_engine: true },
    configService: harness.shellConfigService,
    options: { getNinferManager: () => ({ getStatus: () => ({ state: 'stopped' }) }) },
    ninferRuntime: { artifacts: { artifacts: [{ id: 'a1', model_id: 'qwen-27b', display_name: 'Qwen 27B' }] } },
    syncLocalSubagentEngine: sync,
    setFeatureFlags() {},
    refreshManagedConfig() {},
    ...extra,
  };
}

function save(harness, backendService, sendToWindow = () => {}, patch = { localSubagentEngine: HELPER_PICK }) {
  return applyFeatureSettingsPatch({ patch, shellConfigService: harness.shellConfigService, backendService, sendToWindow, env: {}, platform: 'win32' });
}

test('saving the helper does not wait for its sync: the payload says Starting and a second push follows the sync', async () => {
  const harness = createHarness();
  const pushed = [];
  let finish;
  const backendService = helperBackend(harness, () => new Promise((resolve) => { finish = resolve; }));
  const timer = { id: null };
  const outcome = await Promise.race([
    save(harness, backendService, (_channel, payload) => pushed.push(payload)),
    new Promise((resolve) => { timer.id = setTimeout(() => resolve('timed out'), 300); timer.id.unref?.(); }),
  ]);
  assert.notEqual(outcome, 'timed out', 'the save must resolve while the sync is still running');
  clearTimeout(timer.id);
  assert.deepEqual(outcome.localSubagentEngine, HELPER_PICK);
  assert.deepEqual([outcome.localSubagentEngineStatus.applies, outcome.localSubagentEngineStatus.reason], [true, 'starting']);
  assert.equal(pushed.length, 1);
  backendService.options.getNinferManager = () => ({ getStatus: () => ({ state: 'ready', artifactId: 'a1' }) });
  finish({ synced: true });
  await tick();
  assert.equal(pushed.length, 2, 'a settled sync pushes the state once more');
  assert.equal(pushed[1].localSubagentEngineStatus.reason, '');
  assert.equal(pushed[1].localSubagentEngineStatus.ready, true);
});

test('two quick saves run one sync after the other, and a failing sync never rejects the save', async () => {
  const harness = createHarness();
  const order = [];
  const releases = [];
  const backendService = helperBackend(harness, (reason) => new Promise((resolve, reject) => {
    order.push(`start:${reason}`);
    releases.push(() => { order.push('end'); if (order.length > 3) reject(new Error('load failed')); else resolve({ synced: true }); });
  }), { _emitServiceLog() {} });
  await save(harness, backendService, () => {}, { localSubagentEngine: HELPER_PICK });
  await save(harness, backendService, () => {}, { localSubagentEngine: { engine: '', model: '' } });
  await tick();
  assert.deepEqual(order, ['start:local_subagent_engine_updated'], 'the second sync waits for the first');
  releases[0]();
  await tick();
  assert.deepEqual(order, ['start:local_subagent_engine_updated', 'end', 'start:local_subagent_engine_updated']);
  releases[1]();
  await tick();
  assert.equal(backendService._localSubagentSyncPending, 0, 'a failing sync still settles');
});

test('an unchanged helper pick starts no sync', async () => {
  const harness = createHarness();
  let syncs = 0;
  const backendService = helperBackend(harness, () => { syncs += 1; return Promise.resolve(); });
  await save(harness, backendService, () => {}, { memory: { pauseSaving: true } });
  await tick();
  assert.equal(syncs, 0);
});

test('the payload always carries the three helper keys and no secret, URL, port, pid or path', () => {
  const harness = createHarness();
  const managed = { enabled: true, profileId: '', perModel: { 'ornith-9b': { engine: 'llama-server', modelPath: 'G:\\models\\o.gguf', tag: '', mtp: null } } };
  const backendService = helperBackend(harness, null, {
    configService: { getState: () => ({ localSubagentEngine: HELPER_PICK }), getLocalEngines: () => ({ openaiCompatible: { managed } }) },
    options: {
      getNinferManager: () => ({ getStatus: () => ({ state: 'ready', artifactId: 'a1', pid: 4242 }), getBaseUrl: () => 'http://127.0.0.1:8034/v1', getApiKey: () => 'launch-key-0123' }),
      getLlamaServerManager: () => ({ getStatus: () => ({ state: 'stopped' }) }),
    },
  });
  const build = (service) => buildFeatureStatePayload({ shellConfigService: harness.shellConfigService, backendService: service, env: {}, platform: 'win32' });
  const payload = build(backendService);
  assert.deepEqual(Object.keys(payload.localSubagentEngineStatus).sort(), ['applies', 'engine', 'model', 'provider', 'ready', 'reason']);
  assert.deepEqual([payload.localSubagentEngineStatus.provider, payload.localSubagentEngineStatus.ready], ['ChatGPT', true]);
  assert.deepEqual(payload.localSubagentEngineModels['llama-server'].map((row) => row.model), ['ornith-9b']);
  const text = JSON.stringify(payload);
  for (const secret of ['launch-key', 'http', '127.0.0.1', '8034', '4242', 'G:', '.gguf']) assert.equal(text.includes(secret), false, secret);
  for (const bare of [undefined, {}]) {
    const off = build(bare);
    assert.equal(off.localSubagentEngineStatus.reason, 'flag_off');
    assert.deepEqual(off.localSubagentEngine, { engine: '', model: '' });
    assert.deepEqual(off.localSubagentEngineModels, { ninfer: [], 'llama-server': [] });
  }
  const broken = helperBackend(harness, null);
  Object.defineProperty(broken, 'currentEngineType', { get() { throw new Error('unreadable'); } });
  assert.equal(build(broken).localSubagentEngineStatus.applies, false, 'a throwing status read still gives a payload');
});
