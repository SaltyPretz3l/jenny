'use strict';

// backendService.ninferRuntime (row 54 Step 6): flag-off builds an inert stub
// (no probe, no disk); flag-on bundles installer, downloader and the memoized
// eligibility probe and forwards their change events as one snapshot.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { createNinferRuntime } = require('../services/main/ninfer-runtime-wiring');

class FakeInstall extends EventEmitter {
  constructor(options) { super(); this.options = options; this.started = 0; this.disposed = 0; }
  start() { this.started += 1; }
  getState() { return { status: 'not_installed' }; }
  dispose() { this.disposed += 1; }
}
class FakeArtifacts extends EventEmitter {
  constructor(options) { super(); this.options = options; this.disposed = 0; }
  getState() { return { status: 'idle' }; }
  dispose() { this.disposed += 1; }
}

test('flag off: an inert stub that refuses eligibility without probing', async () => {
  const runtime = createNinferRuntime({ userDataPath: 'C:/u', flags: { ninfer: false }, InstallService: FakeInstall, ArtifactService: FakeArtifacts });
  assert.equal(runtime.enabled, false);
  assert.equal(runtime.install, null);
  assert.equal(runtime.artifacts, null);
  assert.deepEqual(await runtime.eligibility(), { eligible: false, reason: 'ninfer_flag_off', device: null, probed: false });
  assert.deepEqual(runtime.getState(), { enabled: false });
});

test('flag on: services share the userData root, start once, and changes emit one snapshot', () => {
  const runtime = createNinferRuntime({ userDataPath: 'C:/u', flags: { ninfer: true }, platform: 'linux', InstallService: FakeInstall, ArtifactService: FakeArtifacts,
    isLocalOnly: () => true });
  assert.equal(runtime.enabled, true);
  assert.equal(runtime.install.options.isLocalOnly(), true);
  assert.equal(runtime.artifacts.options.isLocalOnly(), true);
  assert.equal(runtime.install.options.userDataPath, 'C:/u');
  assert.equal(runtime.artifacts.options.userDataPath, 'C:/u');
  assert.equal(runtime.install.started, 1);
  const snapshots = [];
  runtime.on('changed', (state) => snapshots.push(state));
  runtime.install.emit('changed');
  runtime.artifacts.emit('changed');
  assert.deepEqual(snapshots, [
    { enabled: true, install: { status: 'not_installed' }, artifacts: { status: 'idle' } },
    { enabled: true, install: { status: 'not_installed' }, artifacts: { status: 'idle' } },
  ]);
  runtime.dispose();
  assert.equal(runtime.install.disposed, 1);
  assert.equal(runtime.artifacts.disposed, 1);
});

test('flag on, off-platform: the eligibility probe refuses without nvidia-smi', async () => {
  const runtime = createNinferRuntime({ userDataPath: 'C:/u', flags: { ninfer: true }, platform: 'linux', InstallService: FakeInstall, ArtifactService: FakeArtifacts });
  assert.deepEqual(await runtime.eligibility(), { eligible: false, reason: 'ninfer_platform_unsupported', device: null, probed: false });
});

// The real runtime-shutdown controller drives a NInfer manager's state changes
// into the backend service: the load lifecycle and the sidecar key re-broker.
function buildNinferWired() {
  const { createRuntimeShutdownController } = require('../services/main/runtime-shutdown');
  const artifact = { id: 'qwen3.8-27b-nvfp4', display_name: 'Qwen3.8 27B', model_id: 'qwen3.8-27b-nvfp4', supports_mtp: true, context_windows: [65536], default_context_window: 65536 };
  const ninferLifecycle = {
    DEFAULT_NINFER_PORT: 8034,
    NINFER_PID_FILENAME: 'ninfer-serve.pid',
    async startNinferServer(options) {
      return { pid: 777, port: 8034, baseUrl: 'http://127.0.0.1:8034/v1', apiKey: 'nkey', modelId: options.modelId, contextSize: options.contextSize, mtp: options.mtp, hostKvMib: 0, async stop() { return { confirmed: true }; }, stopSync() {} };
    },
  };
  const backend = {
    currentEngineType: 'openai-compatible',
    refreshes: [],
    _modelLifecycle: { state: 'unloaded' },
    emit() {},
    async refreshManagedConfig(reason) { backend.refreshes.push(reason); },
    ninferRuntime: {
      install: { resolveExecutable: () => ({ ok: true, path: 'G:/engines/ninfer-serve.exe', version: '0.9.1' }) },
      artifacts: { artifacts: [artifact], async resolveArtifactPath() { return { ok: true, path: 'G:/engines/models/q.ninfer', artifact }; } },
      eligibility: async () => ({ eligible: true, reason: '', device: { index: 0 }, probed: true }),
    },
  };
  const shellConfig = {
    getLocalEngines: () => ({
      startupModelLoad: true,
      openaiCompatible: { port: 8033, apiUrl: '', managed: { enabled: true, profileId: '', lastUsedTag: '', perModel: {} } },
      ninfer: { lastUsedArtifactId: artifact.id, suggestionDismissed: false, contextSize: 65536, mtp: true, watchdog: { enabled: false, maxWatts: 460, maxTempC: 83 } },
      strata: { lastUsed: false, slots: 4, kv: 'k8v8', vision: true, drafting: 'off' },
    }),
    getState: () => ({ featureOverrides: {}, preferredEngineType: 'openai-compatible' }),
  };
  const controller = createRuntimeShutdownController({
    app: { getPath: () => 'C:/jenny-user-data' },
    processRef: { env: {}, resourcesPath: '' },
    rootDir: 'C:/jenny-repo',
    getShellConfigService: () => shellConfig,
    getBackendService: () => backend,
    ninferLifecycleImpl: ninferLifecycle,
    createNinferWatchdogImpl: () => ({ start() {}, stop() {}, tick: async () => ({}), isRunning: () => false, settle: async () => {} }),
    resolveLaunchAccelerationImpl: () => ({ mode: 'off', reason: 'flag_off', extraArgs: [], drafter: '', vramHeadroomMb: 0 }),
  });
  return { backend, ninfer: controller.getNinferManager() };
}

test('a NInfer start reaches the lifecycle as a load of its model, and its stop outside a switch clears it', async () => {
  const { backend, ninfer } = buildNinferWired();
  const states = [];
  backend.emit = () => states.push({ state: backend._modelLifecycle.state, model: backend._modelLifecycle.requested_model });
  await ninfer.ensureRunning({ artifactId: 'qwen3.8-27b-nvfp4' });
  assert.deepEqual(states[0], { state: 'loading', model: 'qwen3.8-27b-nvfp4' });
  assert.equal(backend._modelLifecycle.engine, 'openai-compatible');
  await ninfer.stop();
  assert.equal(backend._modelLifecycle.state, 'unloaded');
});

test('NInfer ready outside a model switch re-brokers the sidecar key; during one the switch initializes itself', async () => {
  const outside = buildNinferWired();
  await outside.ninfer.ensureRunning({ artifactId: 'qwen3.8-27b-nvfp4' });
  assert.deepEqual(outside.backend.refreshes, ['ninfer_ready']);
  const during = buildNinferWired();
  during.backend._modelTransitionDepth = 1;
  assert.equal((await during.ninfer.ensureRunning({ artifactId: 'qwen3.8-27b-nvfp4' })).state, 'ready');
  assert.deepEqual(during.backend.refreshes, []);
  // The brokered flag was still set: a later stop outside the switch releases the key.
  during.backend._modelTransitionDepth = 0;
  await during.ninfer.stop();
  assert.deepEqual(during.backend.refreshes, ['ninfer_stopped']);
});

test('a NInfer stop during a model switch does not re-broker the sidecar', async () => {
  const { backend, ninfer } = buildNinferWired();
  await ninfer.ensureRunning({ artifactId: 'qwen3.8-27b-nvfp4' });
  backend.refreshes.length = 0;
  backend._modelTransitionDepth = 1;
  await ninfer.stop();
  assert.deepEqual(backend.refreshes, []);
});
