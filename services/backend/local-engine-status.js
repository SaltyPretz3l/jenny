const {
  applyManagedInitializePayload,
  initializeManagedSidecar,
  buildManagedStatusSnapshot,
} = require('./managed-sidecar-lifecycle');
const { AI_ERROR_CODES, SIDECAR_ERROR_CODES } = require('./error-codes');
const { forcedLocalInference } = require('./api-provider-sidecar-config');
const { buildLoadFailure, classifyLoadFailure } = require('./load-failure-classifier');
const { managedServerKindForFailure } = require('./ninfer-load-path');

// Names the managed server (NInfer or llama-server) an openai-compatible
// failure belonged to, once, at the time it happened.
function stampManagedServer(service, failure) {
  if (!failure || failure.managed) return failure;
  const managed = managedServerKindForFailure(service, failure.engine);
  if (!managed) return failure;
  // Row 262 D: a launch the managed llama-server's build could not read keeps its bounded
  // detail (Copy details), only while the manager's error is the one this failure reports.
  const status = managed === 'llama-server' && !failure.detail ? service?.options?.getLlamaServerManager?.()?.getStatus?.() : null;
  const lastError = String(status?.lastError || '');
  return status?.failureDetail && lastError && failure.message.includes(lastError)
    ? buildLoadFailure({ ...failure, managed, detail: status.failureDetail }) || { ...failure, managed }
    : { ...failure, managed };
}
const { resolveManagedConfiguredModel, resolveOpenAICompatibleApiUrl } = require('./managed-sidecar-config');
const { sameLocalOrigin } = require('../local-origin');
const { CLOUD_ENGINE_TYPES } = require('../model-size-class');
const { managedBootTargetMissing, startupIdleLabel } = require('./backend-config');
const { clearManagedInitializeStall, markManagedInitializeStalled } = require('./managed-sidecar-chat-reconnect');
const {
  MANAGED_ENGINE_TYPE,
  claimManagedEngineLoad,
  isModelTransitionActive,
  isPendingManagedLoad,
  managedLoadPatch,
} = require('./managed-engine-load');
const {
  buildObservedBackendStatus,
  isBackendRuntimeReady,
  isModelLoadingOrPending,
  resolveBackendRuntimePhase,
  whenModelSettled,
} = require('./backend-observed-status');
const {
  DEFAULT_ABSOLUTE_TIMEOUT_MS,
  DEFAULT_INACTIVITY_TIMEOUT_MS,
  MAX_SAFE_BYTES,
  PROGRESS_STAGE,
  createInitializeBusyError,
  createManagedInitializeCancellationError,
  createManagedInitializeTimeoutError,
  normalizePositiveTimeout,
  normalizeProgress,
  spendTransitionKind,
  transitionKindForReason,
} = require('./local-engine-status-progress');

function createModelUnavailableError(model, fallback, engineType = '') {
  const reason = String(
    fallback?.reason || 'The requested model could not be loaded.'
  ).trim().slice(0, 240);
  // A no-model init names its engine: `Model "openai-compatible"` read as a model id.
  const subject = model ? `Model "${model}"` : `The ${engineType || 'local'} engine`;
  const error = new Error(`${subject} is unavailable: ${reason}`);
  error.error_code = AI_ERROR_CODES.ENGINE_CONNECTION;
  error.category = 'model_unavailable';
  error.retryable = true;
  return error;
}

// A boot with "Load model at startup" off, or with managed llama-server and no
// boot target (managedBootTargetMissing), starts no local server, so a no-model
// probe of the engine's port failing to connect is expected, not a fault: the
// runtime reads ready with no model. A later no-model init (a settings refresh)
// keeps that idle until something loads; a timeout, a model load or a later init
// after a load is still a failure. Returns the reason, or '' for a failure.
function startupIdleReason(service, { reason, requestedModel, requestedEngineType, error } = {}) {
  if (reason !== 'startup' && service?._startupIdleByChoice !== true) return '';
  if (String(requestedModel || '').trim() || error?.error_code !== AI_ERROR_CODES.ENGINE_CONNECTION) return '';
  const engines = service?.configService?.getLocalEngines?.();
  if (engines?.startupModelLoad === false) return startupIdleLabel(engines);
  return requestedEngineType === 'openai-compatible' && managedBootTargetMissing(engines)
    ? startupIdleLabel(engines) : '';
}

function emitBackendStatus(service) {
  service.emit('backend-status', buildObservedBackendStatus(service));
  spendTransitionKind(service);
}

function setModelLifecycle(service, patch = {}, { emit = true } = {}) {
  const now = new Date().toISOString();
  const previous = service._modelLifecycle && typeof service._modelLifecycle === 'object'
    ? service._modelLifecycle
    : {};
  const state = String(patch.state || previous.state || 'unloaded').trim().toLowerCase();
  // A load measures from when it began, not from the init that preceded it.
  const entersLoad = state === 'loading' && previous.state !== 'loading';
  const next = {
    state,
    requested_model: String(
      patch.requested_model ?? previous.requested_model ?? ''
    ).trim().slice(0, 240),
    engine: String(patch.engine ?? previous.engine ?? '').trim().toLowerCase().slice(0, 40),
    status: String(patch.status ?? previous.status ?? '').trim().slice(0, 160),
    percent: Math.min(Math.max(Number(patch.percent ?? previous.percent ?? 0) || 0, 0), 100),
    completed_bytes: Math.min(Math.max(Math.trunc(Number(
      patch.completed_bytes ?? previous.completed_bytes ?? 0
    ) || 0), 0), MAX_SAFE_BYTES),
    total_bytes: Math.min(Math.max(Math.trunc(Number(
      patch.total_bytes ?? previous.total_bytes ?? 0
    ) || 0), 0), MAX_SAFE_BYTES),
    error_code: String(patch.error_code ?? previous.error_code ?? '').trim() || null,
    // The classified failure belongs to the unavailable state only: a new load
    // or an explicit unload leaves nothing stale behind for the surfaces.
    failure: state === 'unavailable'
      ? buildLoadFailure(Object.prototype.hasOwnProperty.call(patch, 'failure') ? patch.failure : previous.failure)
      : null,
    started_at: patch.started_at ?? (entersLoad ? now : previous.started_at ?? now),
    updated_at: now,
    ready_at: state === 'ready' ? (patch.ready_at ?? previous.ready_at ?? now) : null,
  };
  service._modelLifecycle = next;
  // Any load (or its failure) ends the boot's deliberate no-model idle.
  if (state !== 'unloaded') service._startupIdleByChoice = false;
  recordModelLoadDuration(service, previous, next);
  if (emit && typeof service.emit === 'function') emitBackendStatus(service);
  return next;
}

function applyRuntimeLoadFailure(service, message) {
  if (message?.method !== 'runtime.load_failure') return;
  const failure = stampManagedServer(service, buildLoadFailure(message.params));
  const flight = service._managedInitializeFlight;
  if (flight) {
    // Ollama refuses an oversized model within the init flight, often before
    // the initialize response is processed: keep it for the flight's end.
    if (failure && failure.model === String(service._managedPendingModel || flight.requestedModel || '').trim()) {
      flight.loadFailure = failure;
    }
    return;
  }
  const requestedModel = String(service._modelLifecycle?.requested_model || service.currentModel || '').trim();
  if (!failure || !requestedModel || failure.model !== requestedModel) return;
  // Nothing is loaded now: the next send (or Retry) loads instead of reusing the failed model.
  service.currentModel = '';
  setModelLifecycle(service, {
    state: 'unavailable', requested_model: requestedModel, engine: failure.engine,
    status: 'Model failed to load', error_code: AI_ERROR_CODES.ENGINE_CONNECTION, failure,
  });
  service.currentStatus = buildManagedStatusSnapshot(service, { model: '', model_loaded: false });
}

// The failure a successful initialize still carries: in the payload's runtime
// snapshot, or pushed as a notification while the flight was open.
function initializeLoadFailure(service, payload, requestedModel) {
  const model = String(requestedModel || '').trim();
  if (!model) return null;
  const failure = buildLoadFailure(payload?.local_runtime?.load_failure)
    || buildLoadFailure(service._managedInitializeFlight?.loadFailure);
  return failure && failure.model === model ? stampManagedServer(service, failure) : null;
}

// Remembers how long a pure model load took (loading -> ready in one flight)
// so the next load of the same model can show "Last time: 48 s". A flight
// that downloaded weights first (total_bytes > 0, reset at flight start) is
// not an expectation for the next load and is skipped. The store is injected
// by the backend wiring; a service without one records nothing.
function recordModelLoadDuration(service, previous, next) {
  const store = service.modelLoadDurationStore;
  if (!store || typeof store.record !== 'function') return;
  if (next.state !== 'ready' || previous.state !== 'loading') return;
  if (Number(previous.total_bytes || 0) > 0) return;
  const durationMs = Date.parse(next.ready_at) - Date.parse(next.started_at);
  if (!Number.isFinite(durationMs) || durationMs <= 0) return;
  store.record({ engine: next.engine, modelId: next.requested_model, durationMs });
}

// A managed engine (llama-server, ninfer, strata) state change drives the model lifecycle.
function observeManagedEngineState(service, kind, managerStatus) {
  const patch = managedLoadPatch(service, managerStatus, kind);
  if (!patch) return;
  if (!service._managedInitializeFlight) service._transitionKind = 'model_change'; // a flight stamps its own kind
  setModelLifecycle(service, patch);
}

function abortManagedSidecarInitialization(service, reason) {
  const flight = service._managedInitializeFlight;
  if (!flight || flight.controller.signal.aborted) {
    return false;
  }
  flight.controller.abort(createManagedInitializeCancellationError(reason));
  return true;
}

async function initializeManagedSidecarWithTimeout(service, options = {}) {
  const inactivityTimeoutMs = normalizePositiveTimeout(
    options.inactivityTimeoutMs ?? options.timeoutMs,
    DEFAULT_INACTIVITY_TIMEOUT_MS
  );
  const absoluteTimeoutMs = normalizePositiveTimeout(
    options.absoluteTimeoutMs,
    DEFAULT_ABSOLUTE_TIMEOUT_MS
  );
  const processGeneration = service.sidecarManager.process;
  const deferEngineBind = options.deferEngineBind === true && service.hostMode !== 'server';
  const requestedEngineType = String(
    options.requestedEngineType || service.currentEngineType || ''
  ).trim().toLowerCase();
  const requestedModel = deferEngineBind
    ? ''
    : String(
      options.requestedModel
      || resolveManagedConfiguredModel(service)
      || ''
    ).trim();
  const startupIdleCheckReason = !requestedModel && requestedEngineType === MANAGED_ENGINE_TYPE && service.hostMode !== 'server'
    ? startupIdleReason(service, {
      reason: options.reason,
      requestedModel: '',
      requestedEngineType,
      error: { error_code: AI_ERROR_CODES.ENGINE_CONNECTION },
    })
    : '';
  const unloadedConfigRefresh = !options.requestedModel
    && !options.requestedEngineType
    && service.hostMode !== 'server'
    && transitionKindForReason(options.reason) === 'config_refresh'
    && !String(service.currentModel || '').trim()
    && (service._modelLifecycle?.state === 'unloaded' || service._modelLifecycle?.state === 'unavailable');
  const preserveUnavailable = unloadedConfigRefresh && service._modelLifecycle?.state === 'unavailable';
  const deferEngineProbe = deferEngineBind
    || unloadedConfigRefresh
    || (Boolean(startupIdleCheckReason) && service.featureFlags?.decoupled_startup_load !== false);
  const bootLoadPending = deferEngineBind
    && (isPendingManagedLoad(service, service._modelLifecycle) || service._bootModelLoadPending === true);
  const preserveBootLoad = bootLoadPending
    && (service._modelLifecycle?.state === 'loading' || service._modelLifecycle?.state === 'acquiring');
  const existing = service._managedInitializeFlight;
  if (existing && existing.process === processGeneration) {
    if (
      existing.requestedModel === requestedModel
      && existing.requestedEngineType === requestedEngineType
    ) {
      return existing.promise;
    }
    // A config refresh (no explicit model) yields to an explicit load: wait for
    // it to settle once, then start this flight instead of failing as busy.
    if (existing.configRefresh && options.requestedModel && !options.waitedForConfigRefresh) {
      await existing.promise.catch(() => null);
      return initializeManagedSidecarWithTimeout(service, { ...options, waitedForConfigRefresh: true });
    }
    throw createInitializeBusyError(existing.requestedModel, requestedModel);
  }

  const controller = new AbortController();
  const generation = (Number(service._managedInitializeGeneration) || 0) + 1;
  service._managedInitializeGeneration = generation;
  service.currentEngineType = requestedEngineType;
  if (!preserveBootLoad) service._managedPendingModel = requestedModel;
  service._transitionKind = transitionKindForReason(options.reason);
  // A managed-server load of this model is still this load: keep its clock.
  const managedLoad = deferEngineBind
    ? null
    : claimManagedEngineLoad(service, requestedModel, requestedEngineType);
  const lifecycleModel = managedLoad ? managedLoad.model : requestedModel;
  // Ollama boots unloaded by design; vLLM's no-model fallback is its
  // deliberate hand-off to Ollama (applyManagedInitializePayload).
  const probesEngine = !deferEngineBind
    && !deferEngineProbe
    && (Boolean(requestedModel) || requestedEngineType === MANAGED_ENGINE_TYPE);
  if (!preserveBootLoad && !preserveUnavailable) {
    setModelLifecycle(service, {
      state: managedLoad ? 'loading' : 'unloaded',
      requested_model: lifecycleModel,
      engine: service.currentEngineType,
      status: managedLoad ? 'Loading model' : requestedModel ? 'Preparing model' : 'Preparing runtime',
      percent: 0,
      completed_bytes: 0,
      total_bytes: 0,
      error_code: '',
      started_at: managedLoad ? managedLoad.started_at : new Date().toISOString(),
    }, { emit: false });
  }

  let idleTimer = null;
  let absoluteTimer = null;
  let removeExternalAbort = null;
  let removeRaceAbort = null;
  let timeoutError = null;
  let initializePromise = null;
  let lastStage = 0;
  let lastPercent = 0;
  let lastCompletedBytes = 0;
  let lastStatus = '';
  let emittedTerminalStatus = false;
  const isCurrentProcess = () => (
    service._managedInitializeGeneration === generation
    && service.sidecarManager.process === processGeneration
    && !service._disposed
  );
  const armIdleTimer = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      timeoutError = createManagedInitializeTimeoutError(inactivityTimeoutMs, 'inactivity');
      controller.abort(timeoutError);
    }, inactivityTimeoutMs);
  };
  const handleProgress = (message) => {
    const progress = normalizeProgress(message);
    if (!progress || !isCurrentProcess() || controller.signal.aborted) {
      return;
    }
    const stage = PROGRESS_STAGE[progress.state];
    if (stage < lastStage) {
      return;
    }
    const forward = stage > lastStage
      || progress.percent > lastPercent
      || progress.completed_bytes > lastCompletedBytes
      || (stage === lastStage && Boolean(progress.status) && progress.status !== lastStatus);
    if (!forward) {
      armIdleTimer(); // a repeated stage is the load's heartbeat: alive, nothing new to show
      return;
    }
    lastStage = Math.max(lastStage, stage);
    lastPercent = Math.max(lastPercent, progress.percent);
    lastCompletedBytes = Math.max(lastCompletedBytes, progress.completed_bytes);
    lastStatus = progress.status || lastStatus;
    armIdleTimer();
    if (progress.state === 'model_ready') return; // the terminal write announces ready once
    setModelLifecycle(service, {
      state: progress.state.replace(/^model_/, ''),
      requested_model: progress.model || requestedModel,
      engine: progress.engine || service.currentEngineType,
      status: progress.status,
      percent: lastPercent,
      completed_bytes: lastCompletedBytes,
      total_bytes: Math.max(
        Number(service._modelLifecycle?.total_bytes || 0),
        progress.total_bytes
      ),
      error_code: '',
    });
  };

  if (options.signal && typeof options.signal.addEventListener === 'function') {
    const externalAbort = () => controller.abort(
      createManagedInitializeCancellationError(options.signal.reason)
    );
    if (options.signal.aborted) {
      externalAbort();
    } else {
      options.signal.addEventListener('abort', externalAbort, { once: true });
      removeExternalAbort = () => options.signal.removeEventListener('abort', externalAbort);
    }
  }
  armIdleTimer();
  absoluteTimer = setTimeout(() => {
    timeoutError = createManagedInitializeTimeoutError(absoluteTimeoutMs, 'absolute ceiling');
    controller.abort(timeoutError);
  }, absoluteTimeoutMs);

  const flight = {
    controller,
    generation,
    process: processGeneration,
    requestedModel,
    requestedEngineType,
    configRefresh: !options.requestedModel,
    promise: null,
  };
  flight.promise = Promise.resolve().then(async () => {
    // Constructed BEFORE the auth phase so the watchdogs bound the token
    // refresh too: a stalled getAccessToken used to sit outside every deadline
    // and pin the flight (and its dedupe joiners) forever.
    const abortPromise = new Promise((_, reject) => {
      const rejectWithReason = () => reject(
        controller.signal.reason || createManagedInitializeCancellationError()
      );
      if (controller.signal.aborted) {
        rejectWithReason();
        return;
      }
      controller.signal.addEventListener('abort', rejectWithReason, { once: true });
      removeRaceAbort = () => controller.signal.removeEventListener('abort', rejectWithReason);
    });
    // REQUIRED: the promise is created eagerly and raced twice, so a rejection
    // landing between the races would otherwise be an unhandled rejection.
    abortPromise.catch(() => {});
    try {
      if (
        requestedEngineType === 'chatgpt' && !forcedLocalInference(service)
        && typeof service.chatgptAuthService?.getAccessToken === 'function'
      ) {
        try {
          await Promise.race([
            Promise.resolve(service.chatgptAuthService.getAccessToken()),
            abortPromise,
          ]);
        } catch (error) {
          if (controller.signal.aborted) {
            // The deadline (or an explicit cancel) won the race: fail the
            // flight instead of proceeding with no credential.
            throw error;
          }
          service._emitServiceLog('WARN', 'chatgpt_auth.refresh_at_init_failed', {
            errorName: String(error?.name || 'Error'),
          });
        }
      }
      // Captured BEFORE buildManagedSidecarSecrets runs, so a sign-out landing
      // in this window records an epoch <= the one the token actually came
      // from: the admission gate can only be over-strict, never permissive.
      const authEpochAtSend = Number(service.chatgptAuthService?.getCredentialEpoch?.() ?? 0);
      // initializeManagedSidecar builds its config synchronously on this call,
      // so this is the feature-settings revision the payload carries.
      const featureSettingsRevision = Number(service._featureSettingsRevision) || 0;
      service._deferEngineBindForInit = deferEngineBind;
      service._deferEngineProbeForInit = deferEngineProbe;
      try {
        initializePromise = initializeManagedSidecar(service, {
          signal: controller.signal,
          timeoutMs: null,
          onProgress: handleProgress,
          applyResult: false,
        });
      } finally {
        service._deferEngineBindForInit = false;
        service._deferEngineProbeForInit = false;
      }
      const payload = await Promise.race([initializePromise, abortPromise]);
      if (!isCurrentProcess() || controller.signal.aborted) {
        throw createManagedInitializeCancellationError(controller.signal.reason);
      }
      applyManagedInitializePayload(service, payload);
      // Attached and initialized for this process: buildObservedBackendStatus
      // may now read a spawned, unloaded sidecar as runtime_phase 'ready'.
      service._managedInitializedProcess = processGeneration;
      if (deferEngineBind) service._managedReadyOnce = true;
      clearManagedInitializeStall(service, processGeneration);
      // The running sidecar now holds the credential generation captured above.
      service._chatgptRuntimeCredentialEpoch = authEpochAtSend;
      // A no-model openai-compatible init still probes its endpoint: a
      // fallback there is a dead port, not a ready runtime — unless the boot
      // started no server on purpose (startupIdleReason): the runtime is up
      // with no model, and the first send loads the default.
      const stillBootPending = deferEngineBind
        && (isPendingManagedLoad(service, service._modelLifecycle) || service._bootModelLoadPending === true);
      const keepBootLifecycle = stillBootPending
        && (service._modelLifecycle?.state === 'loading' || service._modelLifecycle?.state === 'acquiring');
      let idleByChoice = false;
      if (!deferEngineBind && probesEngine && service._lastEngineFallback) {
        const unavailable = createModelUnavailableError(requestedModel, service._lastEngineFallback, requestedEngineType);
        const idleReason = startupIdleReason(service, {
          reason: options.reason, requestedModel, requestedEngineType, error: unavailable,
        });
        if (!idleReason) throw unavailable;
        idleByChoice = true;
        service._emitServiceLog('INFO', 'backend.startup_idle_by_choice', {
          engine: requestedEngineType,
          reason: idleReason,
        });
      } else if (!stillBootPending && deferEngineProbe && startupIdleCheckReason) {
        idleByChoice = true;
        service._emitServiceLog('INFO', 'backend.startup_idle_by_choice', {
          engine: requestedEngineType,
          reason: startupIdleCheckReason,
        });
      }
      service._startupIdleByChoice = stillBootPending ? false : idleByChoice;
      if (requestedModel && !String(service.currentModel || '').trim()) {
        throw createModelUnavailableError(requestedModel, {
          reason: 'The sidecar did not confirm an active model.',
        });
      }
      if (!stillBootPending) service._managedPendingModel = '';
      // feature-settings-service drains a save until this reaches its revision.
      service._publishedFeatureSettingsRevision = Math.max(
        Number(service._publishedFeatureSettingsRevision) || 0,
        featureSettingsRevision
      );
      const warmupFailure = initializeLoadFailure(service, payload, requestedModel);
      emittedTerminalStatus = true; // both branches write the terminal lifecycle
      if (warmupFailure) {
        // Warmup failed after the sidecar accepted the model: nothing is loaded.
        service.currentModel = '';
        service.currentStatus = buildManagedStatusSnapshot(service, { model: '', model_loaded: false });
        setModelLifecycle(service, {
          state: 'unavailable', requested_model: lifecycleModel, engine: service.currentEngineType,
          status: 'Model failed to load', error_code: AI_ERROR_CODES.ENGINE_CONNECTION, failure: warmupFailure,
        });
        if (options.reason !== 'model_load') return payload;
        throw Object.assign(createModelUnavailableError(requestedModel, {
          reason: warmupFailure.message || 'The model failed to load.',
        }, service.currentEngineType), { lifecycleSettled: true, failure: warmupFailure });
      }
      if (keepBootLifecycle || preserveUnavailable) {
        if (typeof service.emit === 'function') emitBackendStatus(service);
        return payload;
      }
      setModelLifecycle(service, {
        state: requestedModel ? 'ready' : 'unloaded',
        requested_model: lifecycleModel,
        engine: service.currentEngineType,
        status: requestedModel ? 'Model ready' : 'Runtime ready; no model loaded',
        percent: requestedModel ? 100 : 0,
        error_code: '',
      });
      return payload;
    } catch (error) {
      const finalError = timeoutError || error;
      const mayApplyFailure = (
        service._managedInitializeGeneration === generation
        && service.sidecarManager.process === processGeneration
        && !service._disposed
        && !service._stopping
        && finalError?.error_code !== SIDECAR_ERROR_CODES.ABORTED
      );
      if (mayApplyFailure && probesEngine && finalError?.lifecycleSettled !== true) {
        emittedTerminalStatus = true;
        service.currentModel = '';
        service.currentEngineType = requestedEngineType;
        service._managedPendingModel = '';
        setModelLifecycle(service, {
          state: 'unavailable',
          requested_model: requestedModel,
          engine: requestedEngineType,
          status: 'Model unavailable',
          error_code: finalError?.error_code || AI_ERROR_CODES.ENGINE_CONNECTION,
          failure: stampManagedServer(service, buildLoadFailure({
            cause: classifyLoadFailure(finalError?.message, { timedOut: Boolean(timeoutError) }),
            message: String(finalError?.message || finalError), engine: requestedEngineType, model: requestedModel,
          })),
        });
        service.currentStatus = buildManagedStatusSnapshot(service, {
          model: '',
          model_loaded: false,
        });
      }
      if (timeoutError && initializePromise && mayApplyFailure) {
        markManagedInitializeStalled(service, processGeneration, requestedModel, timeoutError);
      }
      service._emitServiceLog('WARN', 'backend.managed_sidecar_initialize_failed', {
        message: String(finalError?.message || finalError),
        phase: String(service.sidecarManager?.getStatus?.()?.phase || ''),
        requestedModel,
        errorCode: String(finalError?.error_code || ''),
      });
      throw finalError;
    } finally {
      clearTimeout(idleTimer);
      clearTimeout(absoluteTimer);
      removeExternalAbort?.();
      removeRaceAbort?.();
      if (service._managedInitializeFlight?.generation === generation) {
        service._managedInitializeFlight = null;
        // Only an aborted or superseded flight (no terminal write above) pushes a
        // corrective status, so the lifecycle pill settles instead of latching a
        // mid-load phase; presentModelLifecycle heals the state at read time.
        // Suppressed during shutdown so a healed "ready" cannot overwrite stopping.
        // An init with no model wrote 'unloaded' while its own flight still read as starting: say it is ready now.
        if (!service._disposed && !service._stopping && typeof service.emit === 'function') {
          const settled = buildObservedBackendStatus(service);
          if (!emittedTerminalStatus || (settled.phase === 'ready' && settled.model_state === 'unloaded')) service.emit('backend-status', settled);
        }
        spendTransitionKind(service);
        if (service._deferredConfigRefreshWhileLoading) {
          Promise.resolve().then(() => (
            require('./managed-sidecar-lifecycle').flushDeferredConfigRefreshWhileLoading(service)
          )).catch(() => null);
        }
      }
    }
  });
  service._managedInitializeFlight = flight;
  // A switch's first push is model_loading; this one would read 'Preparing model' as sidecar_spawned.
  if (managedLoad || !isModelTransitionActive(service)) emitBackendStatus(service);
  return flight.promise;
}

function buildLocalEngineStatusSnapshot(service, overrides = {}) {
  return buildManagedStatusSnapshot(service, overrides);
}

module.exports = {
  DEFAULT_ABSOLUTE_TIMEOUT_MS,
  DEFAULT_INACTIVITY_TIMEOUT_MS,
  abortManagedSidecarInitialization,
  applyRuntimeLoadFailure,
  buildLocalEngineStatusSnapshot,
  initializeLoadFailure,
  buildObservedBackendStatus,
  createModelUnavailableError,
  initializeManagedSidecarWithTimeout,
  isBackendRuntimeReady,
  isModelLoadingOrPending,
  normalizeProgress,
  observeManagedEngineState,
  resolveBackendRuntimePhase,
  setModelLifecycle,
  whenModelSettled,
};
