'use strict';

// Local engine boot kickoff and decoupled background startup model loading (row 233).

const { inferEngineTypeFromModel } = require('./backend-service-utils');
const { pickInstalledDefaultModel } = require('./backend-chat-model-resolution');
const { modelLifecycleCoordinatorFor, throwIfAborted } = require('./model-lifecycle-coordinator');
const { ollamaBootDecision } = require('./ollama-lazy-start');
const { startupIdleLabel, startupIdleReason } = require('./backend-config');
const { MANAGED_ENGINE_TYPE, beginModelTransition } = require('./managed-engine-load');
const { buildObservedBackendStatus } = require('./backend-observed-status');
const { AI_ERROR_CODES } = require('./error-codes');
const {
  canonicalModelTransitionKey,
  findFailedManagedServer,
  findManagedServerByState,
  hasReadyManagedServer,
  hasStartingManagedServer,
  isGpuLeased,
  raceWithAbort,
  recordManagedServerBootFailure,
  resolveBootPlannedTarget,
  sameModelTag,
} = require('./boot-model-plan');

function refreshSetupReadinessAfterModelLoad(service) {
  if (service.setupService && typeof service.setupService.refreshReadiness === 'function') {
    Promise.resolve().then(() => service.setupService.refreshReadiness()).catch((error) => {
      service._emitServiceLog?.('WARN', 'setup.readiness_refresh_after_model_load_failed', {
        message: String(error?.message || error),
      });
    });
  }
}

function startLocalEngineBoot(service, options, { managesLocalEngine, onProgress }) {
  let localEngineReadyPromise = null;
  let localServerReadyPromise = managesLocalEngine ? (options || {}).localServerReadyPromise || null : null;
  if (localServerReadyPromise) {
    localServerReadyPromise = Promise.resolve(localServerReadyPromise).catch((error) => {
      service._emitServiceLog('ERROR', 'llama.server.auto_start_failed', {
        message: String(error.message || error),
      });
      return null;
    });
  }
  const engineUsesOllamaDaemon = managesLocalEngine
    && service.options?.skipOllamaAutoStart !== true
    && service.currentEngineType !== 'vllm'
    && service.currentEngineType !== 'replay';
  if (service.options?.skipOllamaAutoStart === true) {
    service._emitServiceLog('INFO', 'ollama.auto_start_skipped', { reason: 'existing_server_setup' });
  }
  const ollamaBoot = engineUsesOllamaDaemon ? ollamaBootDecision(service) : { start: false };
  let cachedLocalEngines;
  if (engineUsesOllamaDaemon && !ollamaBoot.start) {
    service._emitServiceLog('INFO', 'ollama.auto_start_deferred', { reason: ollamaBoot.reason });
    localEngineReadyPromise = Promise.resolve({ started: false, external: false, skipped: true });
  } else if (engineUsesOllamaDaemon) {
    onProgress('ollama_start');
    localEngineReadyPromise = service.ollamaManager.start({ optional: false }).catch((error) => {
      service._emitServiceLog('WARN', 'ollama.auto_start_failed', {
        message: String(error.message || error),
      });
      return { started: false, external: false, failed: true };
    });
  } else if (managesLocalEngine && service.currentEngineType === 'vllm') {
    cachedLocalEngines = service.configService?.getLocalEngines?.() || null;
    const vllm = cachedLocalEngines?.vllm || null;
    service.vllmManager.configure?.({
      model: service.currentModel || service.defaultModel,
      port: vllm?.port,
      launchArgs: vllm,
    });
    localEngineReadyPromise = service.vllmManager.start().catch((error) => {
      service._emitServiceLog('WARN', 'vllm.auto_start_failed', {
        message: String(error.message || error),
      });
    });
  }

  let ollamaReadyReported = false;
  const joinOllamaReady = async () => {
    const ollamaReadyPromise = localEngineReadyPromise;
    const reportOllamaReady = engineUsesOllamaDaemon && Boolean(ollamaReadyPromise) && !ollamaReadyReported;
    if (reportOllamaReady) ollamaReadyReported = true;
    const result = await ollamaReadyPromise;
    if (reportOllamaReady) {
      const ready = result?.failed !== true
        && (result?.started === true || result?.external === true
          || result?.ready === true || result?.skipped === true);
      onProgress('ollama_ready', { available: ready });
    }
    return result;
  };

  const joinLocalEngineReady = async () => {
    const serverPromise = localServerReadyPromise;
    localServerReadyPromise = null;
    await serverPromise;
    await joinOllamaReady();
    localEngineReadyPromise = null;
  };

  return {
    engineUsesOllamaDaemon,
    getLocalEnginesSnapshot: () => cachedLocalEngines,
    getLocalServerReadyPromise: () => localServerReadyPromise,
    getLocalEngineReadyPromise: () => localEngineReadyPromise,
    joinOllamaReady,
    joinLocalEngineReady,
  };
}

function bootSkipError(category, message) {
  return Object.assign(new Error(message), { category, bootSkipped: true });
}

function isSidecarAliveForBootBind(service) {
  const manager = service.sidecarManager;
  if (!manager) return true;
  if (!manager.process) return false;
  if (typeof manager.getStatus === 'function') {
    return String(manager.getStatus()?.phase || '').trim().toLowerCase() === 'ready';
  }
  return true;
}

async function runManagedServerBootBind(service, { plan, bootHandle, bootState, isStillBootRun, onProgress, waitForSidecarReady, setModelLifecycle, signal }) {
  await raceWithAbort(bootHandle.getLocalServerReadyPromise?.() || Promise.resolve(), signal);
  const sidecarResult = await raceWithAbort(waitForSidecarReady(), signal);
  if (service._sidecarRespawnPromise) await raceWithAbort(service._sidecarRespawnPromise, signal);
  throwIfAborted(signal);
  if (bootState.fastPathBound) {
    if (bootState.fastPathInitPromise) await raceWithAbort(bootState.fastPathInitPromise, signal);
    return service.currentModel ? { status: 'ok', model: service.currentModel } : null;
  }
  if (!sidecarResult?.ok || !isStillBootRun() || !isSidecarAliveForBootBind(service)) {
    throw bootSkipError('sidecar_not_ready', 'Sidecar is not ready for startup model bind.');
  }
  if (isGpuLeased(service)) {
    service._emitServiceLog?.('INFO', 'backend.default_model_startup_skipped', {
      model: plan.model, engine: MANAGED_ENGINE_TYPE, reason: 'gpu_leased',
    });
    throw bootSkipError('gpu_leased', 'GPU is busy with another task.');
  }
  const ready = findManagedServerByState(service, 'ready');
  if (ready) {
    const alias = String(ready.status.alias || plan.model || '').trim();
    if (sameModelTag(service.currentModel, alias) && service.currentStatus?.model_loaded === true) {
      onProgress('model_ready');
      service.options?.emitStartupAuditMark?.('model-ready', { source: 'main' });
      return { status: 'ok', model: service.currentModel };
    }
    await service._initializeManagedSidecar({
      reason: 'boot_model_bind',
      requestedModel: alias,
      requestedEngineType: MANAGED_ENGINE_TYPE,
      signal,
    });
    throwIfAborted(signal);
    if (!isStillBootRun()) throw bootSkipError('stale_boot', 'Startup model bind superseded by newer boot.');
    service._emitServiceLog?.('INFO', 'backend.default_model_loaded', {
      model: String(service.currentModel || alias),
      engine: String(service.currentEngineType || MANAGED_ENGINE_TYPE),
    });
    onProgress('model_ready');
    service.options?.emitStartupAuditMark?.('model-ready', { source: 'main' });
    await service.refreshStatusSnapshot().catch(() => null);
    refreshSetupReadinessAfterModelLoad(service);
    if (isStillBootRun()) service.emit?.('backend-status', buildObservedBackendStatus(service));
    return { status: 'ok', model: service.currentModel };
  }
  const failed = findFailedManagedServer(service);
  if (failed) {
    recordManagedServerBootFailure(service, failed, { onProgress, setModelLifecycle });
    throw bootSkipError('model_unavailable', String(failed.status?.lastError || 'Model server failed to start.'));
  }
  if (service._modelLifecycle?.state === 'unavailable') {
    onProgress('model_unavailable');
    throw bootSkipError('model_unavailable', 'Startup model is unavailable.');
  }
  const idleReason = startupIdleReason(service, {
    reason: 'startup',
    requestedModel: '',
    requestedEngineType: MANAGED_ENGINE_TYPE,
    error: { error_code: AI_ERROR_CODES.ENGINE_CONNECTION },
  });
  if (idleReason) {
    service._startupIdleByChoice = true;
    service._emitServiceLog?.('INFO', 'backend.startup_idle_by_choice', { engine: MANAGED_ENGINE_TYPE, reason: idleReason });
    service._emitServiceLog?.('INFO', 'backend.default_model_deferred', {
      model: String(service.defaultModel || ''),
      engine: MANAGED_ENGINE_TYPE,
      reason: startupIdleLabel(service.configService?.getLocalEngines?.()),
    });
  }
  if (service._modelLifecycle?.state === 'loading' && !service._managedInitializeFlight) {
    setModelLifecycle(service, { state: 'unloaded', status: 'Runtime ready; no model loaded', percent: 0, error_code: '' });
  }
  return null;
}

async function runOllamaOrVllmBootBind(service, { plan, bootHandle, bootState, isStillBootRun, onProgress, waitForSidecarReady, signal }) {
  const sidecarResult = await raceWithAbort(waitForSidecarReady(), signal);
  if (service._sidecarRespawnPromise) await raceWithAbort(service._sidecarRespawnPromise, signal);
  const readyWait = plan.mode === 'ollama'
    ? bootHandle.joinOllamaReady()
    : (bootHandle.getLocalEngineReadyPromise?.() || Promise.resolve());
  await raceWithAbort(readyWait, signal);
  throwIfAborted(signal);
  if (bootState.fastPathBound) {
    if (bootState.fastPathInitPromise) await raceWithAbort(bootState.fastPathInitPromise, signal);
    return service.currentModel ? { status: 'ok', model: service.currentModel } : null;
  }
  if (!sidecarResult?.ok || !isStillBootRun() || !isSidecarAliveForBootBind(service)) {
    throw bootSkipError('sidecar_not_ready', 'Sidecar is not ready for startup model bind.');
  }
  if (isGpuLeased(service)) {
    service._emitServiceLog?.('INFO', 'backend.default_model_startup_skipped', {
      model: plan.model, engine: plan.engineType, reason: 'gpu_leased',
    });
    throw bootSkipError('gpu_leased', 'GPU is busy with another task.');
  }
  if (plan.mode === 'ollama') {
    const { model, missing, unconfirmed } = await raceWithAbort(pickInstalledDefaultModel(service), signal);
    throwIfAborted(signal);
    if (!isStillBootRun()) throw bootSkipError('stale_boot', 'Startup model bind superseded by newer boot.');
    if (!model) {
      service._emitServiceLog?.('INFO', 'backend.default_model_startup_skipped', {
        model: missing || plan.model, engine: 'ollama', reason: unconfirmed ? 'unconfirmed' : 'not_installed',
      });
      throw bootSkipError(unconfirmed ? 'unconfirmed' : 'not_installed', 'Default Ollama model is not installed.');
    }
    service._emitServiceLog?.('INFO', 'backend.default_model_startup_load', { model, engine: 'ollama' });
    const { switchModel } = require('./backend-model-load');
    const result = await switchModel(service, model, { signal, auto: true });
    throwIfAborted(signal);
    if (!isStillBootRun()) return null;
    onProgress('model_ready');
    service.options?.emitStartupAuditMark?.('model-ready', { source: 'main' });
    return result;
  }
  if (!plan.model) return null;
  await service._initializeManagedSidecar({
    reason: 'boot_model_bind', requestedModel: plan.model, requestedEngineType: 'vllm', signal,
  });
  throwIfAborted(signal);
  if (!isStillBootRun()) return null;
  onProgress('model_ready');
  service.options?.emitStartupAuditMark?.('model-ready', { source: 'main' });
  await service.refreshStatusSnapshot().catch(() => null);
  refreshSetupReadinessAfterModelLoad(service);
  return { status: 'ok', model: service.currentModel };
}

function enrollDecoupledBootModelLoad(service, {
  plan, bootHandle, bootRunGeneration, onProgress, waitForSidecarReady, setModelLifecycle,
}) {
  const bootState = { aborted: false, fastPathBound: false, settled: false };
  if (!plan?.enroll) return { bootState, clearBootPending: () => {}, promise: null };

  let abortStopPromise = null;
  const triggerAbortStop = () => {
    if (bootState.aborted) return abortStopPromise;
    bootState.aborted = true;
    if (plan.mode === 'managed_server' && typeof service.options?.abortBootManagedServer === 'function') {
      abortStopPromise = Promise.resolve(service.options.abortBootManagedServer()).catch(() => null);
    }
    return abortStopPromise;
  };

  const endTransition = plan.mode === 'managed_server' ? beginModelTransition(service) : () => {};
  const isStillBootRun = () => (
    service._bootRunGeneration === bootRunGeneration && !service._disposed && !service._stopping
  );
  const bootToken = Symbol('boot_model_load');
  const clearBootPending = () => {
    if (service._bootModelLoadActiveToken !== bootToken) return;
    service._bootModelLoadActiveToken = null;
    service._bootModelLoadPending = false;
    service._bootModelLoadTargetKey = '';
    service._bootModelLoadTargetModel = '';
    service._bootModelLoadTargetEngine = '';
    service._bootModelLoadPromise = null;
  };
  service._bootModelLoadActiveToken = bootToken;
  service._bootModelLoadPending = true;
  service._bootModelLoadTargetKey = plan.key || '';
  service._bootModelLoadTargetModel = plan.model || '';
  service._bootModelLoadTargetEngine = plan.engineType || '';

  const rawPromise = modelLifecycleCoordinatorFor(service).loadModel({
    key: plan.key,
    label: plan.model ? `Loading "${plan.model}"` : 'Loading startup model',
    auto: true,
  }, async (signal) => {
    const onAbort = () => { triggerAbortStop(); };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    try {
      throwIfAborted(signal);
      const args = { plan, bootHandle, bootState, isStillBootRun, onProgress, waitForSidecarReady, setModelLifecycle, signal };
      if (plan.mode === 'managed_server') return await runManagedServerBootBind(service, args);
      if (plan.mode === 'ollama' || plan.mode === 'vllm') return await runOllamaOrVllmBootBind(service, args);
      return null;
    } catch (error) {
      if (signal.aborted || error?.superseded === true) await (triggerAbortStop() || Promise.resolve());
      throw error;
    } finally {
      if (bootState.fastPathInitPromise) await bootState.fastPathInitPromise.catch(() => null);
      signal.removeEventListener('abort', onAbort);
      clearBootPending();
      endTransition();
    }
  });

  const bootPromise = rawPromise.catch((error) => {
    if (error?.superseded === true) {
      if (!bootState.aborted) void (triggerAbortStop() || Promise.resolve());
      if (!service._disposed && !service._stopping) {
        service._emitServiceLog?.('INFO', 'backend.default_model_startup_load_superseded', {
          model: plan.model, engine: plan.engineType,
        });
      }
      return null;
    }
    if (error?.bootSkipped === true) {
      if (service._modelLifecycle?.state === 'unavailable') onProgress('model_unavailable');
      return null;
    }
    service._emitServiceLog?.('WARN', 'backend.default_model_startup_load_failed', {
      model: plan.model, engine: plan.engineType, message: String(error?.message || error),
    });
    if (service._modelLifecycle?.state === 'unavailable') onProgress('model_unavailable');
    return null;
  }).finally(() => {
    bootState.settled = true;
    clearBootPending();
    endTransition();
    if (!service._disposed && !service._stopping && !service._managedInitializeFlight) {
      service.emit?.('backend-status', buildObservedBackendStatus(service));
    }
    if (service._deferredConfigRefreshWhileLoading) {
      Promise.resolve().then(() => (
        require('./managed-sidecar-lifecycle').flushDeferredConfigRefreshWhileLoading(service)
      )).catch(() => null);
    }
  });

  service._bootModelLoadPromise = bootPromise;
  return { bootState, clearBootPending, promise: bootPromise };
}

function createDecoupledBootController(service, { decoupled, bootHandle, bootRunGeneration, onProgress, setModelLifecycle }) {
  let settled = false;
  let resolveSidecar = () => {};
  const sidecarPromise = new Promise((resolve) => { resolveSidecar = resolve; });
  const settleSidecarBoot = (result) => {
    if (settled) return;
    settled = true;
    resolveSidecar(result);
  };
  const plan = decoupled
    ? resolveBootPlannedTarget(service, {
      hasLocalServerPromise: Boolean(bootHandle.getLocalServerReadyPromise?.()),
      hasLocalEnginePromise: Boolean(bootHandle.getLocalEngineReadyPromise?.()),
      localEngines: bootHandle.getLocalEnginesSnapshot?.(),
    })
    : { enroll: false, mode: 'none' };
  const enrollment = plan.enroll
    ? enrollDecoupledBootModelLoad(service, {
      plan, bootHandle, bootRunGeneration, onProgress, waitForSidecarReady: () => sidecarPromise, setModelLifecycle,
    })
    : null;
  const resolveInitMode = () => {
    const bootAborted = enrollment?.bootState?.aborted === true;
    const fastPathReady = Boolean(decoupled && plan.mode === 'managed_server' && !bootAborted && hasReadyManagedServer(service));
    const deferEngineBind = Boolean(decoupled && plan.enroll && !fastPathReady);
    if (fastPathReady && enrollment) {
      enrollment.bootState.fastPathBound = true;
    }
    return { deferEngineBind, fastPathReady, enrolled: Boolean(plan.enroll) };
  };
  const trackFastPathInit = (promise) => {
    if (enrollment?.bootState?.fastPathBound) {
      enrollment.bootState.fastPathInitPromise = promise;
    }
    return promise;
  };
  const awaitFastPath = async () => {
    if (enrollment?.bootState?.fastPathBound && enrollment.promise) {
      await enrollment.promise.catch(() => null);
    }
  };
  return { plan, enrollment, resolveInitMode, trackFastPathInit, awaitFastPath, settleSidecarBoot };
}

function autoLoadDefaultModel(service) {
  if (service._startupIdleByChoice === true) {
    service._emitServiceLog('INFO', 'backend.default_model_deferred', {
      model: String(service.defaultModel || ''),
      engine: String(service.currentEngineType || ''),
      reason: startupIdleLabel(service.configService?.getLocalEngines?.()),
    });
    return;
  }
  const fallback = service._lastEngineFallback;
  if (fallback) {
    service._emitServiceLog('WARN', 'backend.default_model_load_failed', {
      model: service.defaultModel,
      message: String(fallback.reason || 'Engine initialization failed'),
    });
    return;
  }
  const activeModel = String(service.currentStatus?.model || '').trim();
  const activeEngine = String(service.currentStatus?.engine || '').trim();
  if (activeModel && activeEngine && activeEngine !== 'mock') {
    service.currentModel = activeModel;
    service.currentEngineType = activeEngine;
    service._emitServiceLog('INFO', 'backend.default_model_loaded', { model: activeModel, engine: activeEngine });
    refreshSetupReadinessAfterModelLoad(service);
    return;
  }
  const configuredDefaultModel = String(service.defaultModel || '').trim();
  if (!configuredDefaultModel) return;
  const requestedEngine = String(
    service.currentEngineType || inferEngineTypeFromModel(service.currentModel || configuredDefaultModel) || 'mock'
  ).trim().toLowerCase() || 'mock';
  const startupModelLoad = service.configService?.getLocalEngines?.()?.startupModelLoad !== false;
  if (startupModelLoad && requestedEngine === 'ollama') {
    let startedModel = configuredDefaultModel;
    const intentToken = modelLifecycleCoordinatorFor(service).currentIntent();
    pickInstalledDefaultModel(service).then(({ model, missing, unconfirmed }) => {
      if (!model) {
        service._emitServiceLog('INFO', 'backend.default_model_startup_skipped', {
          model: missing || configuredDefaultModel, engine: requestedEngine, reason: unconfirmed ? 'unconfirmed' : 'not_installed',
        });
        return null;
      }
      startedModel = model;
      service._emitServiceLog('INFO', 'backend.default_model_startup_load', { model, engine: requestedEngine });
      return service.loadModel(model, { auto: true, intentToken });
    }).catch((error) => {
      if (error?.superseded === true) {
        service._emitServiceLog('INFO', 'backend.default_model_startup_load_superseded', { model: startedModel });
        return;
      }
      service._emitServiceLog('WARN', 'backend.default_model_startup_load_failed', {
        model: startedModel, engine: requestedEngine, message: String(error?.message || error),
      });
    });
    return;
  }
  service._emitServiceLog('INFO', 'backend.default_model_deferred', {
    model: configuredDefaultModel, engine: requestedEngine, reason: 'startup_lazy_load',
  });
}

module.exports = {
  autoLoadDefaultModel,
  canonicalModelTransitionKey,
  createDecoupledBootController,
  enrollDecoupledBootModelLoad,
  hasReadyManagedServer,
  hasStartingManagedServer,
  refreshSetupReadinessAfterModelLoad,
  resolveBootPlannedTarget,
  startLocalEngineBoot,
};
