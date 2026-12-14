const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  cleanupTrackedResources,
  trackDirectory,
} = require('../helpers/resource-cleanup');
const { createManagedService } = require('../helpers/managed-sidecar-runtime-helpers');
const { refreshManagedConfig } = require('../../services/backend/managed-sidecar-lifecycle');

test.afterEach(async () => {
  await cleanupTrackedResources();
});

test('managed sidecar re-initialization does not accumulate process listeners across model loads', async () => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-managed-listeners-'));
  trackDirectory(userDataPath);

  const service = createManagedService(userDataPath);
  try {
    await service.start();

    const sidecarProcess = service.sidecarManager.process;
    assert.ok(sidecarProcess);
    assert.ok(sidecarProcess.stdout);
    const baselineStdoutListeners = sidecarProcess.stdout.listenerCount('data');
    const baselineExitListeners = sidecarProcess.listenerCount('exit');
    assert.equal(baselineStdoutListeners, 1);
    // Intentional lower bound: the runtime may attach a variable number of exit
    // listeners; the meaningful invariant (it stays constant across loadModel)
    // is asserted below against this captured baseline.
    assert.ok(baselineExitListeners >= 1, 'expected at least one baseline exit listener');

    await service.loadModel('mock-v2');
    assert.equal(sidecarProcess.stdout.listenerCount('data'), baselineStdoutListeners);
    assert.equal(sidecarProcess.listenerCount('exit'), baselineExitListeners);

    await service.loadModel('mock-v1');
    assert.equal(sidecarProcess.stdout.listenerCount('data'), baselineStdoutListeners);
    assert.equal(sidecarProcess.listenerCount('exit'), baselineExitListeners);
  } finally {
    await service.stop();
  }
});

test('refreshManagedConfig forwards the sign-out reconfiguration bounds into the initialize flight', async () => {
  // The managed initialize path passes timeoutMs:null to sidecarClient.initialize,
  // so the per-method RPC timeout does not apply: without these bounds the
  // awaited sign-out reconfiguration would inherit the 300s/615s flight
  // defaults and hang the Settings button.
  const observed = [];
  const service = {
    sidecarClient: {},
    sidecarManager: { process: {} },
    currentModel: '',
    currentEngineType: 'chatgpt',
    reasoningEffortSupport: '',
    currentStatus: null,
    _lastEngineFallback: null,
    _managedPendingModel: '',
    _modelLifecycle: { state: 'unloaded' },
    _emitServiceLog() {},
    async _initializeManagedSidecar(options) {
      observed.push(options);
      return {};
    },
    async refreshStatusSnapshot() { return null; },
  };

  await refreshManagedConfig(service, 'chatgpt_signed_out', {
    requestedEngineType: 'chatgpt',
    inactivityTimeoutMs: 8000,
    absoluteTimeoutMs: 8000,
  });
  await refreshManagedConfig(service, 'config_updated');

  assert.deepEqual(observed, [
    {
      reason: 'chatgpt_signed_out',
      requestedEngineType: 'chatgpt',
      inactivityTimeoutMs: 8000,
      absoluteTimeoutMs: 8000,
    },
    // Unset bounds are never forwarded, so ordinary refreshes keep the defaults.
    { reason: 'config_updated' },
  ]);
});

function readyServiceWhoseRefreshFails(overrides = {}) {
  const pushes = [];
  const service = {
    sidecarClient: {},
    sidecarManager: { process: {}, getStatus: () => ({ phase: 'ready', detail: '' }) },
    currentModel: 'ornith-1.5-9b-q6_k',
    currentEngineType: 'openai-compatible',
    reasoningEffortSupport: '',
    currentStatus: { model: 'ornith-1.5-9b-q6_k', model_loaded: true },
    _lastEngineFallback: null,
    _managedPendingModel: '',
    _modelLifecycle: { state: 'ready', requested_model: 'ornith-1.5-9b-q6_k', engine: 'openai-compatible' },
    _emitServiceLog() {},
    emit(event, status) { if (event === 'backend-status') pushes.push(status.phase); },
    // What a timed-out initialize flight leaves behind before it rejects.
    async _initializeManagedSidecar() {
      service.currentModel = '';
      service._modelLifecycle = { state: 'unavailable', requested_model: 'ornith-1.5-9b-q6_k', engine: 'openai-compatible' };
      service.emit('backend-status', { phase: 'model_unavailable' });
      throw new Error('Managed sidecar initialization inactivity timed out after 8000ms.');
    },
    async refreshStatusSnapshot() { return null; },
    ...overrides,
  };
  return { service, pushes };
}

test('a failed background refresh re-publishes the restored ready status', async () => {
  const { service, pushes } = readyServiceWhoseRefreshFails();

  await assert.rejects(refreshManagedConfig(service, 'plugin_provider_changed'), /timed out/);

  assert.equal(service.currentModel, 'ornith-1.5-9b-q6_k');
  assert.equal(service._modelLifecycle.state, 'ready');
  assert.deepEqual(pushes, ['model_unavailable', 'ready']);
});

test('a refresh that fails during shutdown pushes no corrective status', async () => {
  const { service, pushes } = readyServiceWhoseRefreshFails({ _stopping: true });

  await assert.rejects(refreshManagedConfig(service, 'plugin_provider_changed'), /timed out/);

  assert.deepEqual(pushes, ['model_unavailable']);
});

test('a refresh that fails after the process was replaced neither restores nor publishes its snapshot', async () => {
  const { service, pushes } = readyServiceWhoseRefreshFails();
  // A restart swaps the process while the refresh RPC is still pending.
  service._initializeManagedSidecar = async () => {
    service.sidecarManager.process = {};
    service.currentModel = '';
    service._modelLifecycle = { state: 'loading', requested_model: 'new-model', engine: 'openai-compatible' };
    throw new Error('Sidecar client disposed.');
  };

  await assert.rejects(refreshManagedConfig(service, 'plugin_provider_changed'), /disposed/);

  assert.equal(service.currentModel, '');
  assert.equal(service._modelLifecycle.requested_model, 'new-model');
  assert.deepEqual(pushes, []);
});

test('workspace root refresh is deferred while captured request streams are active', async () => {
  const observed = [];
  const service = {
    sidecarClient: {},
    sidecarManager: { process: {} },
    activeStreams: new Map([['stream-1', {}]]),
    _emitServiceLog(level, event, details) { observed.push({ level, event, details }); },
    async _initializeManagedSidecar() {
      throw new Error('active request must not be reconfigured');
    },
  };

  const result = await refreshManagedConfig(service, 'workspace_root_commit');

  assert.equal(result, null);
  assert.deepEqual(observed, [{
    level: 'INFO',
    event: 'sidecar.config_refresh_deferred',
    details: {
      reason: 'workspace_root_commit',
      activeStreams: 1,
      scope: 'request_execution_context',
    },
  }]);
});

test('a lazy managed boot (no startup model) pushes a final ready backend-status', async () => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-managed-lazy-ready-'));
  trackDirectory(userDataPath);

  // preferredEngineType chatgpt resolves an empty startup model (lazy boot):
  // no model lifecycle transition ever follows the init flight, so the settled
  // 'ready' phase must come from the explicit post-start push — without it the
  // renderer's last observed phase stays 'sidecar_spawned' and the composer
  // deadlocks (can't send without a model, can't pick one while "starting").
  const configService = { getState: () => ({ preferredEngineType: 'chatgpt' }) };
  const service = createManagedService(userDataPath, { configService });
  const phases = [];
  service.on('backend-status', (status) => phases.push(String(status?.phase || '')));
  try {
    await service.start();
    assert.ok(phases.length > 0, 'expected backend-status pushes during start');
    assert.equal(phases[phases.length - 1], 'ready');
  } finally {
    await service.stop();
  }
});

test('F14 & F23: refreshManagedConfig during model load resolves immediately and applies once on settle (ready, failed, preempted)', async () => {
  const { EventEmitter } = require('node:events');
  const { beginModelTransition } = require('../../services/backend/managed-engine-load');
  const { startBackendService } = require('../../services/backend/local-engine-lifecycle');
  const { observeManagedEngineState } = require('../../services/backend/local-engine-status');
  const { modelLifecycleCoordinatorFor } = require('../../services/backend/model-lifecycle-coordinator');

  const tick = () => new Promise((resolve) => setImmediate(resolve));
  const deferred = () => {
    let resolve;
    const promise = new Promise((res) => { resolve = res; });
    return { promise, resolve };
  };
  const makeStub = (llama = null) => {
    const initCalls = [];
    const proc = { pid: 901 };
    const status = { phase: 'ready', pid: 901, baseUrl: 'http://127.0.0.1:8765' };
    const svc = Object.assign(new EventEmitter(), {
      userDataPath: 'D:/scratch/test-profile',
      featureFlags: { decoupled_startup_load: true },
      currentEngineType: 'openai-compatible',
      defaultModel: 'Qwen4-35B-A3B',
      currentModel: '',
      currentStatus: null,
      activeStreams: new Map(),
      configService: { getState: () => ({ preferredEngineType: 'openai-compatible' }), getLocalEngines: () => ({ startupModelLoad: true }) },
      options: {
        getLlamaServerManager: () => llama,
        abortBootManagedServer: async () => { if (llama && llama.getStatus().state === 'starting') await llama.stop({ stoppedBy: 'engine_switch' }); },
      },
      ollamaManager: { start: async () => ({ started: true }), stop: async () => {} },
      vllmManager: { configure: () => {}, start: async () => {}, stop: async () => {} },
      sidecarClient: { connected: true, process: proc, shutdown: async () => {}, endInput: () => {} },
      sidecarManager: { isStopping: false, process: proc, getStatus: () => ({ ...status }), start: async () => ({ ...status }), retryStart: async () => ({ ...status }), stop: async () => ({ exitConfirmed: true }) },
      _emitServiceLog() {},
      _clearPendingToolApprovals() {},
      _disposeSidecarClient() {},
      async _unloadManagedModelForShutdown() {},
      async refreshStatusSnapshot() { return this.currentStatus; },
      async restoreAuthState() {},
      refreshManagedConfig(reason, opts) { return refreshManagedConfig(this, reason, opts); },
      async _initializeManagedSidecar(opts = {}) {
        initCalls.push(opts);
        this._managedInitializedProcess = proc;
        this._managedReadyOnce = true;
        return { active_engine: 'openai-compatible', active_model: opts.requestedModel || '' };
      },
      initCalls,
    });
    return svc;
  };
  const makeLlama = () => {
    let st = { state: 'starting', alias: 'Qwen4-35B-A3B', lastError: '', changedAt: Date.now() };
    return {
      getStatus: () => ({ ...st }),
      setStatus(p) { st = { ...st, ...p }; },
      async stop(o = {}) { st = { ...st, state: 'stopped', stoppedBy: o.stoppedBy || '' }; return { confirmed: true }; },
    };
  };

  // 1. Settle-ready NOT yet covering revision -> runs 1 coalesced refresh.
  const s1 = makeStub();
  s1._featureSettingsRevision = 2;
  s1._publishedFeatureSettingsRevision = 1;
  s1._managedInitializeFlight = { configRefresh: false, promise: Promise.resolve() };
  assert.equal(await refreshManagedConfig(s1, 'feature_settings_updated'), null);
  assert.equal(await refreshManagedConfig(s1, 'feature_settings_updated'), null);
  assert.equal(s1.initCalls.length, 0);
  s1._managedInitializeFlight = null;
  beginModelTransition(s1)();
  await tick();
  await tick();
  assert.equal(s1.initCalls.length, 1);
  assert.equal(s1.initCalls[0].reason, 'feature_settings_updated');

  // 2. Settle-ready ALREADY covering revision -> skips redundant refresh.
  const s2 = makeStub();
  s2._featureSettingsRevision = 3;
  s2._publishedFeatureSettingsRevision = 2;
  const endT2 = beginModelTransition(s2);
  assert.equal(await refreshManagedConfig(s2, 'feature_settings_updated'), null);
  s2._publishedFeatureSettingsRevision = 3;
  endT2();
  await tick();
  await tick();
  assert.equal(s2.initCalls.length, 0);

  // 3. Settle-failed during boot -> trailing refresh still runs.
  const l3 = makeLlama();
  const s3 = makeStub(l3);
  const g3 = deferred();
  observeManagedEngineState(s3, 'llama-server', l3.getStatus());
  await startBackendService(s3, { localServerReadyPromise: g3.promise });
  s3._featureSettingsRevision = 5;
  s3._publishedFeatureSettingsRevision = 0;
  assert.equal(await refreshManagedConfig(s3, 'feature_settings_updated'), null);
  l3.setStatus({ state: 'crashed', lastError: 'readiness_timeout' });
  g3.resolve();
  await modelLifecycleCoordinatorFor(s3).settled();
  await tick();
  await tick();
  assert.ok(s3.initCalls.some((c) => c.reason === 'feature_settings_updated'));

  // 4. Preempted by unload during boot -> trailing refresh still runs.
  const l4 = makeLlama();
  const s4 = makeStub(l4);
  const g4 = deferred();
  observeManagedEngineState(s4, 'llama-server', l4.getStatus());
  await startBackendService(s4, { localServerReadyPromise: g4.promise });
  s4._featureSettingsRevision = 7;
  s4._publishedFeatureSettingsRevision = 0;
  assert.equal(await refreshManagedConfig(s4, 'feature_settings_updated'), null);
  await modelLifecycleCoordinatorFor(s4).unloadModel({}, async () => ({ status: 'unloaded' }));
  g4.resolve();
  await modelLifecycleCoordinatorFor(s4).settled();
  await tick();
  await tick();
  assert.ok(s4.initCalls.some((c) => c.reason === 'feature_settings_updated'));

  // 5. Coalescing preserves requestedEngineType & non-feature reasons even if a feature save arrives after.
  const s5 = makeStub();
  s5._featureSettingsRevision = 9;
  s5._publishedFeatureSettingsRevision = 9;
  const endT5 = beginModelTransition(s5);
  assert.equal(await refreshManagedConfig(s5, 'chatgpt_sign_in', { requestedEngineType: 'chatgpt' }), null);
  assert.equal(await refreshManagedConfig(s5, 'feature_settings_updated'), null);
  endT5();
  await tick();
  await tick();
  assert.equal(s5.initCalls.length, 1);
  assert.equal(s5.initCalls[0].reason, 'chatgpt_sign_in');
  assert.equal(s5.initCalls[0].requestedEngineType, 'chatgpt');

  // 6. Real initializeManagedSidecarWithTimeout applies config refresh when settled as unavailable/unloaded
  //    without probing a dead openai-compatible port or erasing the failure card.
  const { initializeManagedSidecarWithTimeout } = require('../../services/backend/local-engine-status');
  for (const settledState of ['unavailable', 'unloaded']) {
    const sentConfigs = [];
    const proc = { pid: 955 };
    const svc = Object.assign(new EventEmitter(), {
      userDataPath: 'D:/scratch/test-profile',
      featureFlags: { decoupled_startup_load: true },
      currentEngineType: 'openai-compatible',
      defaultModel: 'Qwen4-35B-A3B',
      currentModel: '',
      currentStatus: null,
      activeStreams: new Map(),
      _featureSettingsRevision: 11,
      _publishedFeatureSettingsRevision: 0,
      _modelLifecycle: settledState === 'unavailable'
        ? { state: 'unavailable', requested_model: 'Qwen4-35B-A3B', engine: 'openai-compatible', status: 'Model unavailable', error_code: 'CMP-AI-0001', failure: { cause: 'oom', message: 'Out of VRAM' } }
        : { state: 'unloaded', requested_model: '', engine: 'openai-compatible', status: 'Model unloaded', error_code: '' },
      configService: { getState: () => ({ preferredEngineType: 'openai-compatible' }), getLocalEngines: () => ({ startupModelLoad: true }) },
      options: { userDataPath: 'D:/scratch/test-profile' },
      sidecarManager: { isStopping: false, process: proc, getStatus: () => ({ phase: 'ready', pid: 955 }) },
      sidecarClient: {
        connected: true,
        process: proc,
        async initialize(params) {
          sentConfigs.push(params.config);
          return { active_engine: 'openai-compatible', active_model: '', model_loaded: false, engine_fallback: null };
        },
      },
      _emitServiceLog() {},
      async refreshStatusSnapshot() { return null; },
      _initializeManagedSidecar(opts) { return initializeManagedSidecarWithTimeout(this, opts); },
    });
    await refreshManagedConfig(svc, 'feature_settings_updated');
    assert.equal(sentConfigs.length, 1, `config refresh must reach sidecar when ${settledState}`);
    assert.equal(sentConfigs[0].defer_engine_probe, true, `must defer engine probe when ${settledState}`);
    assert.equal(svc._publishedFeatureSettingsRevision, 11);
    assert.equal(svc._modelLifecycle.state, settledState, `must preserve ${settledState} lifecycle state`);
    if (settledState === 'unavailable') {
      assert.equal(svc._modelLifecycle.failure?.cause, 'oom');
    }
  }
});

test('a deferred Settings refresh that fails on settle logs a failure tied to the deferred save', async () => {
  const { flushDeferredConfigRefreshWhileLoading } = require('../../services/backend/managed-sidecar-lifecycle');
  const logs = [];
  const proc = { pid: 977 };
  const svc = {
    sidecarClient: { process: proc },
    sidecarManager: { process: proc },
    _deferredConfigRefreshWhileLoading: {
      reason: 'chatgpt_sign_in',
      requestedEngineType: 'chatgpt',
      featureSettingsOnly: false,
      featureSettingsRevision: 0,
    },
    _emitServiceLog(level, event, data) { logs.push({ level, event, data }); },
    async refreshManagedConfig() { throw new Error('initialize timed out'); },
  };
  flushDeferredConfigRefreshWhileLoading(svc);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(svc._deferredConfigRefreshWhileLoading, null);
  const failure = logs.find((entry) => entry.event === 'sidecar.deferred_config_refresh_failed');
  assert.ok(failure, 'the failed deferred apply must be logged');
  assert.equal(failure.level, 'WARN');
  assert.deepEqual(failure.data, {
    reason: 'chatgpt_sign_in',
    requestedEngineType: 'chatgpt',
    message: 'initialize timed out',
  });
});

test('a deferred Settings refresh that fails because the sidecar was replaced is not reported as a failed save', async () => {
  const { flushDeferredConfigRefreshWhileLoading } = require('../../services/backend/managed-sidecar-lifecycle');
  const logs = [];
  const svc = {
    sidecarClient: { process: { pid: 978 } },
    sidecarManager: { process: { pid: 978 } },
    _deferredConfigRefreshWhileLoading: {
      reason: 'feature_settings_updated',
      requestedEngineType: '',
      featureSettingsOnly: false,
      featureSettingsRevision: 0,
    },
    _emitServiceLog(level, event, data) { logs.push({ level, event, data }); },
    async refreshManagedConfig() {
      this.sidecarManager.process = { pid: 979 };
      throw new Error('sidecar exited');
    },
  };
  flushDeferredConfigRefreshWhileLoading(svc);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(logs.some((entry) => entry.event === 'sidecar.deferred_config_refresh_failed'), false);
  assert.deepEqual(
    logs.find((entry) => entry.event === 'sidecar.deferred_config_refresh_superseded'),
    { level: 'INFO', event: 'sidecar.deferred_config_refresh_superseded', data: { reason: 'feature_settings_updated' } },
  );
});
