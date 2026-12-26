'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const {
  attemptAutoReconnect,
  retryStartBackendService,
  startBackendService,
  stopBackendService,
} = require('../services/backend/local-engine-lifecycle');
const {
  buildObservedBackendStatus,
  initializeManagedSidecarWithTimeout,
  isBackendRuntimeReady,
  isModelLoadingOrPending,
  observeManagedEngineState,
  resolveBackendRuntimePhase,
  setModelLifecycle,
  whenModelSettled,
} = require('../services/backend/local-engine-status');
const {
  canonicalModelTransitionKey,
  resolveBootPlannedTarget,
} = require('../services/backend/boot-model-loader');
const { buildManagedSidecarConfig } = require('../services/backend/managed-sidecar-config');
const { resolveModel } = require('../services/backend/backend-chat-model-resolution');
const { isMainModelBusy } = require('../services/semantic-catalog-service');
const { createCheckModelGate } = require('../services/primary-check-model');
const { dispatchAutomationTask } = require('../services/scheduler-automation-runtime');
const { isModelTransitionActive } = require('../services/backend/managed-engine-load');
const { createRuntimeShutdownController } = require('../services/main/runtime-shutdown');
const { modelLifecycleCoordinatorFor } = require('../services/backend/model-lifecycle-coordinator');

const { deferred } = require('./helpers/deferred');

function tick() {
  return new Promise((resolve) => setImmediate(resolve));
}

function createFakeManagedServer({ state = 'stopped', alias = 'Qwen4-35B-A3B', lastError = '' } = {}) {
  let status = { state, alias, lastError, changedAt: Date.now() };
  const stopCalls = [];
  return {
    stopCalls,
    getStatus: () => ({ ...status }),
    setStatus(patch) { status = { ...status, ...patch }; },
    async stop(options = {}) {
      stopCalls.push(options);
      status = { ...status, state: 'stopped', stoppedBy: options.stoppedBy || '' };
      return { confirmed: true };
    },
  };
}

function createBootTestService({
  engine = 'openai-compatible',
  defaultModel = 'Qwen4-35B-A3B',
  llamaServer = null,
  startupModelLoad = true,
  hostMode = 'desktop',
} = {}) {
  const emitter = new EventEmitter();
  const initCalls = [];
  const logs = [];
  const auditMarks = [];
  const progress = [];
  const sidecarProc = { pid: 101 };
  const sidecarStatus = { phase: 'ready', pid: 101, baseUrl: 'http://127.0.0.1:8765' };
  const service = Object.assign(emitter, {
    hostMode,
    userDataPath: 'D:/scratch',
    featureFlags: { decoupled_startup_load: true },
    activeStreams: new Map(),
    currentEngineType: engine,
    currentModel: '',
    currentStatus: null,
    defaultModel,
    configService: {
      getState: () => ({ preferredEngineType: engine }),
      getLocalEngines: () => ({
        startupModelLoad,
        openaiCompatible: {
          managed: {
            enabled: true,
            lastUsedTag: 'qwen4-35b-a3b',
            perModel: { 'qwen4-35b-a3b': { engine: 'llama-server', tag: defaultModel, modelPath: 'G:/m.gguf' } },
          },
        },
      }),
    },
    options: {
      userDataPath: 'D:/scratch',
      getLlamaServerManager: () => llamaServer,
      getNinferManager: () => null,
      getStrataManager: () => null,
      abortBootManagedServer: async () => {
        if (llamaServer && llamaServer.getStatus().state === 'starting') {
          await llamaServer.stop({ stoppedBy: 'engine_switch' });
        }
      },
      emitStartupAuditMark: (mark, details) => auditMarks.push({ mark, details }),
    },
    ollamaManager: {
      start: async () => ({ started: true }),
      stop: async () => {},
    },
    vllmManager: {
      configure: () => {},
      start: async () => {},
      stop: async () => {},
    },
    sidecarClient: {
      connected: true,
      process: sidecarProc,
      attachProcess() {},
      shutdown: async () => {},
      endInput: () => {},
    },
    sidecarManager: {
      isStopping: false,
      process: sidecarProc,
      getStatus: () => ({ ...sidecarStatus }),
      start: async () => ({ ...sidecarStatus }),
      retryStart: async () => ({ ...sidecarStatus }),
      stop: async () => ({ exitConfirmed: true, forced: false }),
    },
    getBackendStatus() {
      return buildObservedBackendStatus(this);
    },
    _emitServiceLog(level, event, details) {
      logs.push({ level, event, details });
    },
    _abortActiveStreams() {},
    _clearPendingToolApprovals() {},
    _disposeSidecarClient() { this.sidecarClient = null; },
    async _unloadManagedModelForShutdown() {},
    _autoLoadDefaultModel() {
      logs.push({ level: 'INFO', event: 'test.auto_load_called', details: {} });
    },
    async _initializeManagedSidecar(opts = {}) {
      initCalls.push(opts);
      this._managedInitializedProcess = this.sidecarManager.process;
      if (opts.deferEngineBind) {
        this._managedReadyOnce = true;
        this.currentModel = '';
        this.currentStatus = { engine: this.currentEngineType, model: '', model_loaded: false };
        return { active_engine: this.currentEngineType, active_model: '' };
      }
      const model = opts.requestedModel || this.defaultModel;
      this.currentModel = model;
      this.currentEngineType = opts.requestedEngineType || this.currentEngineType;
      this.currentStatus = { engine: this.currentEngineType, model, model_loaded: Boolean(model) };
      setModelLifecycle(this, {
        state: model ? 'ready' : 'unloaded',
        requested_model: model,
        engine: this.currentEngineType,
        status: model ? 'Model ready' : 'Runtime ready; no model loaded',
        percent: model ? 100 : 0,
      });
      return { active_engine: this.currentEngineType, active_model: model };
    },
    async refreshStatusSnapshot() { return this.currentStatus; },
    async restoreAuthState() {},
    initCalls,
    logs,
    auditMarks,
    progress,
  });
  return service;
}

test('F1: fast-ready managed server binds directly in 1 initialize without deferEngineBind', async () => {
  const llama = createFakeManagedServer({ state: 'ready', alias: 'Qwen4-35B-A3B' });
  const service = createBootTestService({ llamaServer: llama });

  const status = await startBackendService(service, {
    localServerReadyPromise: Promise.resolve(),
    onProgress: (phase) => service.progress.push(phase),
  });
  await modelLifecycleCoordinatorFor(service).settled();

  assert.equal(status.runtime_phase, 'ready');
  assert.equal(status.phase, 'ready');
  assert.equal(status.model_state, 'ready');
  assert.equal(service.initCalls.length, 1);
  assert.equal(service.initCalls[0].deferEngineBind, undefined);
  assert.equal(service.auditMarks.filter((m) => m.mark === 'model-ready').length, 1);
});

test('F2: decoupled boot reaches runtime_phase ready before llama-server finishes, then binds once via boot_model_bind', async () => {
  const llama = createFakeManagedServer({ state: 'starting', alias: 'Qwen4-35B-A3B' });
  const service = createBootTestService({ llamaServer: llama });
  const serverGate = deferred();
  observeManagedEngineState(service, 'llama-server', llama.getStatus());

  const status = await startBackendService(service, {
    localServerReadyPromise: serverGate.promise,
    onProgress: (phase) => service.progress.push(phase),
  });

  // Runtime is already ready while model is still loading!
  assert.equal(status.runtime_phase, 'ready');
  assert.equal(isBackendRuntimeReady(status), true);
  assert.equal(status.phase, 'model_loading');
  assert.equal(status.model_state, 'loading');
  assert.equal(isModelTransitionActive(service), true, 'transition guard suppresses rebroker mid-boot');
  assert.equal(service.initCalls.length, 1);
  assert.equal(service.initCalls[0].deferEngineBind, true);

  // Managed server now finishes loading weights.
  llama.setStatus({ state: 'ready', alias: 'Qwen4-35B-A3B' });
  observeManagedEngineState(service, 'llama-server', llama.getStatus());
  serverGate.resolve();
  await modelLifecycleCoordinatorFor(service).settled();
  await tick();

  assert.equal(service.initCalls.length, 2);
  assert.equal(service.initCalls[1].reason, 'boot_model_bind');
  assert.equal(service.initCalls[1].requestedModel, 'Qwen4-35B-A3B');
  assert.equal(service.getBackendStatus().phase, 'ready');
  assert.equal(service.getBackendStatus().model_state, 'ready');
  assert.equal(isModelTransitionActive(service), false);
  assert.equal(service.auditMarks.filter((m) => m.mark === 'model-ready').length, 1);
});

test('F3 & F8: preemption during boot aborts starting primary server cleanly, but never stops a Row 179 helper', async () => {
  const llama = createFakeManagedServer({ state: 'starting', alias: 'Qwen4-35B-A3B' });
  const service = createBootTestService({ llamaServer: llama });
  const serverGate = deferred();
  observeManagedEngineState(service, 'llama-server', llama.getStatus());

  await startBackendService(service, { localServerReadyPromise: serverGate.promise });
  assert.equal(isModelLoadingOrPending(service), true);

  // Preempt via coordinator unload (F8) / switch (F3).
  await modelLifecycleCoordinatorFor(service).unloadModel({}, async () => ({ status: 'unloaded' }));

  assert.equal(llama.stopCalls.length, 1);
  assert.equal(llama.stopCalls[0].stoppedBy, 'engine_switch');
  assert.equal(service._bootModelLoadPending, false);
  serverGate.resolve();
  await modelLifecycleCoordinatorFor(service).settled();
  assert.equal(service.initCalls.length, 1, 'boot_model_bind must not run after preemption');

  // Helper exception: abortBootManagedServer in runtime-shutdown never stops a Row 179 helper.
  let helperStopCalls = 0;
  const fakeManager = {
    getStatus: () => ({ state: 'starting', alias: 'qwen-helper' }),
    async stop() { helperStopCalls += 1; },
    async startFromSettings() { return { autostarted: false }; },
    stopSync() {},
  };
  const controller = createRuntimeShutdownController({
    app: { getPath: () => 'D:/scratch' },
    llamaServerManager: fakeManager,
    getBackendService: () => ({
      currentEngineType: 'chatgpt',
      featureFlags: { local_subagent_engine: true },
      configService: {
        getState: () => ({ localSubagentEngine: { engine: 'llama-server', model: 'qwen-helper' } }),
      },
    }),
  });
  await controller.abortBootManagedServer();
  assert.equal(helperStopCalls, 0, 'Row 179 local subagent helper must not be stopped by boot abort');
});

test('F4: abortBootManagedServer during image-engine reconcile prevents late managed-server spawn', async () => {
  const reconcileGate = deferred();
  let startFromSettingsCalls = 0;
  const fakeManager = {
    getStatus: () => ({ state: 'stopped' }),
    async startFromSettings() { startFromSettingsCalls += 1; },
    async stop() {},
    stopSync() {},
  };
  const controller = createRuntimeShutdownController({
    app: { getPath: () => 'D:/scratch' },
    llamaServerManager: fakeManager,
    reconcileImageEngine: () => reconcileGate.promise,
  });

  let bootDone = false;
  const bootPromise = controller.startLlamaServerBeforeBackend().then(() => { bootDone = true; });
  await tick();
  assert.equal(bootDone, false, 'boot must wait for image-engine reconciliation');
  await controller.abortBootManagedServer();
  reconcileGate.resolve({ confirmed: true });
  await bootPromise;

  assert.equal(startFromSettingsCalls, 0, 'no managed server may spawn after bootLaunchAborted latched');
});

test('F5, F6 & F16: resolveModel joins in-flight boot load for same or empty model, and turn abort does not kill shared boot', async () => {
  const llama = createFakeManagedServer({ state: 'starting', alias: 'Qwen4-35B-A3B' });
  const service = createBootTestService({ llamaServer: llama });
  const serverGate = deferred();
  observeManagedEngineState(service, 'llama-server', llama.getStatus());
  let listModelsCalls = 0;
  let loadModelCalls = 0;
  service.listModels = async () => { listModelsCalls += 1; return { data: [] }; };
  service.loadModel = async () => { loadModelCalls += 1; };

  await startBackendService(service, { localServerReadyPromise: serverGate.promise });

  // F6: a waiting turn cancelled via AbortController cancels immediately without aborting boot load.
  const turnAbort = new AbortController();
  const cancelledTurn = resolveModel(service, '', '', 'stream-1', { signal: turnAbort.signal });
  turnAbort.abort();
  await assert.rejects(cancelledTurn, (err) => err?.name === 'AbortError' || err?.cancelled === true);
  assert.equal(service._bootModelLoadPending, true, 'shared boot load survives single-turn cancel');

  // F5 (same model with different casing/:latest) + F16 (empty preferredModel) both join boot!
  const sameModelTurn = resolveModel(service, 'qwen4-35b-a3b:latest', 'openai-compatible', 'stream-2');
  const defaultTurn = resolveModel(service, '', '', 'stream-3');

  llama.setStatus({ state: 'ready', alias: 'Qwen4-35B-A3B' });
  observeManagedEngineState(service, 'llama-server', llama.getStatus());
  serverGate.resolve();

  const [m1, m2] = await Promise.all([sameModelTurn, defaultTurn]);
  assert.equal(m1, 'Qwen4-35B-A3B');
  assert.equal(m2, 'Qwen4-35B-A3B');
  assert.equal(listModelsCalls, 0, 'F16 must not list models against unloaded engine while boot runs');
  assert.equal(loadModelCalls, 0, 'F5/F16 must join boot load rather than calling loadModel');
});

test('F7: managed server boot failure leaves runtime_phase ready and phase model_unavailable', async () => {
  const llama = createFakeManagedServer({ state: 'starting', alias: 'Qwen4-35B-A3B' });
  const service = createBootTestService({ llamaServer: llama });
  const serverGate = deferred();
  observeManagedEngineState(service, 'llama-server', llama.getStatus());

  const initial = await startBackendService(service, { localServerReadyPromise: serverGate.promise });
  assert.equal(initial.runtime_phase, 'ready');

  llama.setStatus({ state: 'crashed', lastError: 'readiness_timeout' });
  serverGate.resolve();
  await modelLifecycleCoordinatorFor(service).settled();
  await tick();

  const finalStatus = service.getBackendStatus();
  assert.equal(finalStatus.runtime_phase, 'ready');
  assert.equal(finalStatus.phase, 'model_unavailable');
  assert.equal(finalStatus.model_state, 'unavailable');
  assert.ok(finalStatus.model_lifecycle?.failure);
});

test('F9: exclusive GPU lease prevents boot task from binding while lease is held', async () => {
  const llama = createFakeManagedServer({ state: 'starting', alias: 'Qwen4-35B-A3B' });
  const service = createBootTestService({ llamaServer: llama });
  service.exclusiveGpuCoordinator = { getState: () => ({ state: 'plugin_active' }) };
  const serverGate = deferred();
  observeManagedEngineState(service, 'llama-server', llama.getStatus());

  await startBackendService(service, { localServerReadyPromise: serverGate.promise });
  llama.setStatus({ state: 'ready', alias: 'Qwen4-35B-A3B' });
  serverGate.resolve();
  await modelLifecycleCoordinatorFor(service).settled();
  await tick();

  assert.equal(service.initCalls.length, 1, 'boot_model_bind must not run while exclusive GPU lease is held');
  assert.ok(service.logs.some((e) => e.event === 'backend.default_model_startup_skipped' && e.details?.reason === 'gpu_leased'));
});

test('F10: stopBackendService aborts boot task and stops starting managed server', async () => {
  const llama = createFakeManagedServer({ state: 'starting', alias: 'Qwen4-35B-A3B' });
  const service = createBootTestService({ llamaServer: llama });
  const serverGate = deferred();
  observeManagedEngineState(service, 'llama-server', llama.getStatus());

  await startBackendService(service, { localServerReadyPromise: serverGate.promise });
  await stopBackendService(service, {});
  serverGate.resolve();
  await tick();

  assert.equal(llama.stopCalls.length, 1);
  assert.equal(service.initCalls.length, 1, 'no late boot_model_bind after stop');
});

test('F11 & F20: sidecar crash + auto-reconnect while boot server is starting runs deferEngineBind and binds once', async () => {
  const llama = createFakeManagedServer({ state: 'starting', alias: 'Qwen4-35B-A3B' });
  const service = createBootTestService({ llamaServer: llama });
  const serverGate = deferred();
  observeManagedEngineState(service, 'llama-server', llama.getStatus());

  await startBackendService(service, { localServerReadyPromise: serverGate.promise });
  assert.equal(service.initCalls.length, 1);

  // Sidecar crashes and auto-reconnects while llama-server is still starting!
  service.sidecarManager.process = { pid: 202 };
  const emitted = [];
  service.on('backend-status', (s) => emitted.push(s));
  await attemptAutoReconnect(service, { phase: 'failed', detail: 'crashed' });

  assert.equal(emitted[0].runtime_phase, 'retrying');
  assert.equal(service.initCalls.length, 2);
  assert.equal(service.initCalls[1].reason, 'retry_start');
  assert.equal(service.initCalls[1].deferEngineBind, true);
  assert.equal(service.getBackendStatus().runtime_phase, 'ready');
  assert.equal(service.getBackendStatus().model_state, 'loading');

  // Now llama-server finishes -> existing boot task binds ONCE!
  llama.setStatus({ state: 'ready', alias: 'Qwen4-35B-A3B' });
  observeManagedEngineState(service, 'llama-server', llama.getStatus());
  serverGate.resolve();
  await modelLifecycleCoordinatorFor(service).settled();
  await tick();

  assert.equal(service.initCalls.length, 3);
  assert.equal(service.initCalls[2].reason, 'boot_model_bind');
  assert.equal(service.getBackendStatus().phase, 'ready');
});

test('F12 & F13: startupModelLoad=false sets defer_engine_probe on desktop, forced false on hosted server', () => {
  const desktopService = createBootTestService({ startupModelLoad: false, hostMode: 'desktop' });
  desktopService._deferEngineProbeForInit = true;
  desktopService._deferEngineBindForInit = true;
  const desktopCfg = buildManagedSidecarConfig(desktopService, { telemetrySettings: {} });
  assert.equal(desktopCfg.defer_engine_probe, true);
  assert.equal(desktopCfg.model, '');

  const hostedService = createBootTestService({ startupModelLoad: false, hostMode: 'server' });
  hostedService._deferEngineProbeForInit = true;
  hostedService._deferEngineBindForInit = true;
  hostedService.options.modelEndpoint = { engine: 'openai-compatible', model: 'm1', apiUrl: 'http://127.0.0.1:8033' };
  const hostedCfg = buildManagedSidecarConfig(hostedService, { telemetrySettings: {} });
  assert.equal(hostedCfg.defer_engine_probe, false, 'hosted server must always fail closed');
});

test('F17: Ollama decoupled boot runs directly inside boot task without self-supersession', async () => {
  const service = createBootTestService({ engine: 'ollama', defaultModel: 'qwen3:8b', llamaServer: null });
  service.configService.getLocalEngines = () => ({ startupModelLoad: true });
  service._modelEngineHints = new Map([['qwen3:8b', 'ollama']]);
  service.listModels = async () => ({ data: [{ id: 'qwen3:8b', engine_type: 'ollama' }] });
  service.ollamaManager.start = async () => ({ started: true });

  await startBackendService(service, { onProgress: (p) => service.progress.push(p) });
  await modelLifecycleCoordinatorFor(service).settled();
  await tick();

  assert.equal(
    service.logs.some((e) => e.event === 'backend.default_model_startup_load_superseded'),
    false,
    'Ollama boot must not self-supersede'
  );
  assert.ok(service.logs.some((e) => e.event === 'backend.default_model_startup_load' && e.details?.model === 'qwen3:8b'));
  assert.equal(service.currentModel, 'qwen3:8b');
});

test('F18: runtime-only initialize preserves loading lifecycle, started_at, pending model, and keeps idleByChoice false', async () => {
  const llama = createFakeManagedServer({ state: 'starting', alias: 'Qwen4-35B-A3B' });
  const service = createBootTestService({ llamaServer: llama });
  const startedAt = '2026-12-10T10:00:00.000Z';
  service._bootModelLoadPending = true;
  service._managedPendingModel = 'Qwen4-35B-A3B';
  service._managedEngineLoad = { model: 'Qwen4-35B-A3B', started_at: startedAt, serverReady: false, kind: 'llama-server' };
  setModelLifecycle(service, {
    state: 'loading',
    requested_model: 'Qwen4-35B-A3B',
    engine: 'openai-compatible',
    status: 'Loading model',
    started_at: startedAt,
  }, { emit: false });
  service.sidecarClient.initialize = async (req) => {
    assert.equal(req.config.model, '');
    assert.equal(req.config.defer_engine_probe, true);
    return { active_engine: 'openai-compatible', active_model: '', fallback: null };
  };

  await initializeManagedSidecarWithTimeout(service, { reason: 'startup', deferEngineBind: true });

  assert.equal(service._modelLifecycle.state, 'loading');
  assert.equal(service._modelLifecycle.started_at, startedAt);
  assert.equal(service._managedPendingModel, 'Qwen4-35B-A3B');
  assert.equal(service._startupIdleByChoice, false);
  assert.equal(service._lastEngineFallback, null);
  assert.equal(service.getBackendStatus().runtime_phase, 'ready');
  assert.equal(service.getBackendStatus().phase, 'model_loading');
});

test('F19: background consumers wait for whenModelSettled during boot load (reflection/index, scheduler, primary checks including Cloud)', async () => {
  const llama = createFakeManagedServer({ state: 'starting', alias: 'Qwen4-35B-A3B' });
  const service = createBootTestService({ llamaServer: llama });
  const serverGate = deferred();
  observeManagedEngineState(service, 'llama-server', llama.getStatus());

  await startBackendService(service, { localServerReadyPromise: serverGate.promise });

  // Reflection / Conversation index / Semantic catalog gate:
  assert.equal(isMainModelBusy(service), true);

  // Primary scheduled check (Q6: even Cloud check returns pending while boot model is loading!):
  const checkModel = createCheckModelGate(service);
  const cloudCheck = await checkModel({ preferred_model: 'gpt-5.4' });
  assert.equal(cloudCheck.status, 'pending');

  // Scheduler automation task defers & wakes on whenModelSettled:
  const reticks = [];
  const fakeScheduler = {
    started: true,
    _initialized: true,
    backendService: service,
    runTick: async (reason) => reticks.push(reason),
  };
  const dispatched = await dispatchAutomationTask(fakeScheduler, 'D:/scratch/tasks.json', { id: 't1', task: 'automation_run' });
  assert.equal(dispatched.status, 'deferred');
  assert.equal(dispatched.reason, 'model_loading');

  let settledNotified = 0;
  whenModelSettled(service, () => { settledNotified += 1; });
  assert.equal(settledNotified, 0);

  // Finish boot load -> consumers unblock and wake up!
  llama.setStatus({ state: 'ready', alias: 'Qwen4-35B-A3B' });
  observeManagedEngineState(service, 'llama-server', llama.getStatus());
  serverGate.resolve();
  await modelLifecycleCoordinatorFor(service).settled();
  await tick();

  assert.equal(isMainModelBusy(service), false);
  assert.equal(settledNotified, 1);
  assert.deepEqual(reticks, ['model_settled']);
  const cloudCheckAfter = await checkModel({ preferred_model: 'gpt-5.4' });
  assert.equal(cloudCheckAfter.status, 'fit');
});

test('canonicalModelTransitionKey & resolveBackendRuntimePhase backward compatibility', () => {
  assert.equal(canonicalModelTransitionKey('openai-compatible', 'Qwen4-35B-A3B:latest'), 'openai-compatible|qwen4-35b-a3b');
  assert.equal(canonicalModelTransitionKey('openai-compatible', 'qwen4-35b-a3b'), 'openai-compatible|qwen4-35b-a3b');
  assert.equal(resolveBackendRuntimePhase({ phase: 'ready' }), 'ready');
  assert.equal(resolveBackendRuntimePhase({ phase: 'model_unavailable' }), 'ready');
  assert.equal(resolveBackendRuntimePhase({ phase: 'model_loading' }), 'starting');
  assert.equal(resolveBackendRuntimePhase({ phase: 'model_loading', runtime_phase: 'ready' }), 'ready');
  assert.equal(resolveBootPlannedTarget(createBootTestService({ engine: 'chatgpt' })).enroll, false);
});

test('Wave 2 IPC: tools.list and sessions backend.retryStart unlock on runtime_phase ready during model_loading', async () => {
  const { registerToolIpcHandlers } = require('../services/main/ipc-registration/tools-ipc');
  const { registerSessionIpcHandlers } = require('../services/main/ipc-registration/sessions-ipc');

  const handlers = new Map();
  const fakeIpc = { handle: (channel, fn) => handlers.set(channel, fn) };
  const loadingStatus = { phase: 'model_loading', runtime_phase: 'ready', model_state: 'loading' };
  let deferredStarted = 0;
  const fakeBackend = {
    getBackendStatus: () => loadingStatus,
    retryStart: async () => loadingStatus,
    currentStatus: {
      tools_status: { read_file: { name: 'read_file', available: true } },
    },
  };

  registerToolIpcHandlers(fakeIpc, {
    backendService: fakeBackend,
    toolExecutor: { registry: { getAllTools: () => [{ name: 'read_file', description: 'Read file', readOnly: true }] } },
    toolPermissionStore: { getAllPolicies: () => ({}), listStoredDecisions: () => [], consumeBlanketRuleRetiredNotice: () => false },
    ipcAuthorization: { authorize: () => true },
  });
  registerSessionIpcHandlers(fakeIpc, {
    backendService: fakeBackend,
    shellConfigService: { getState: () => ({}) },
    startDeferredServices: () => { deferredStarted += 1; },
    workspaceAuthorization: { authorize: () => true },
  });

  const toolsHandler = [...handlers.entries()].find(([k]) => /tools\.list|tools:list/i.test(k))?.[1];
  assert.ok(toolsHandler, 'tools.list handler registered');
  const tools = await toolsHandler({});
  assert.equal(Array.isArray(tools), true);
  assert.equal(tools[0].available, true, 'tools stay available while local model loads');

  const retryHandler = [...handlers.entries()].find(([k]) => /backend\.retryStart|backend:retry-start/i.test(k))?.[1];
  assert.ok(retryHandler, 'backend.retryStart handler registered');
  await retryHandler({});
  assert.equal(deferredStarted, 1, 'retryStart unlocks deferred services when runtime_phase is ready');

  const { getJennyStatus } = require('../services/backend/jenny-status-composer');
  const composed = await getJennyStatus({
    getBackendStatus: () => loadingStatus,
    currentStatus: { engine: 'openai-compatible', model: '', model_loaded: false },
    _managedReadyOnce: true,
  });
  assert.equal(composed.runtime.lifecycle.runtime_phase, 'ready');
  assert.equal(composed.runtime.lifecycle.phase, 'model_loading');
});
