'use strict';

// Observed backend status assembly, runtime_phase vs model_state separation,
// and lifecycle reconciliation (row 233).

const { isPendingManagedLoad } = require('./managed-engine-load');

function resolveBackendRuntimePhase(status) {
  const explicit = String(status?.runtime_phase || '').trim().toLowerCase();
  if (explicit) return explicit;
  const legacy = String(status?.phase || '').trim().toLowerCase();
  if (legacy === 'ready' || legacy === 'model_unavailable') return 'ready';
  if (legacy === 'sidecar_spawned' || legacy === 'model_loading' || legacy === 'model_acquiring') {
    return 'starting';
  }
  return legacy || 'stopped';
}

function isBackendRuntimeReady(status) {
  return resolveBackendRuntimePhase(status) === 'ready';
}

function isModelLoadingOrPending(service) {
  if (!service) return false;
  if (service._bootModelLoadPending === true) return true;
  const state = String(service._modelLifecycle?.state || '').trim().toLowerCase();
  return state === 'loading' || state === 'acquiring';
}

// Invokes `fn` once the backend's model lifecycle leaves loading/acquiring
// (and any registered startup boot load finishes). Returns an unsubscribe hook.
function whenModelSettled(backendService, fn) {
  if (typeof fn !== 'function') return () => {};
  if (!backendService || typeof backendService.on !== 'function' || !isModelLoadingOrPending(backendService)) {
    const handle = setImmediate(fn);
    return () => clearImmediate(handle);
  }
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    backendService.off?.('backend-status', onStatus);
    fn();
  };
  const onStatus = (next) => {
    const ms = String(next?.model_state || backendService._modelLifecycle?.state || '').trim().toLowerCase();
    if (backendService._bootModelLoadPending === true) return;
    if (ms === 'loading' || ms === 'acquiring') return;
    finish();
  };
  backendService.on('backend-status', onStatus);
  if (backendService._bootModelLoadPromise && typeof backendService._bootModelLoadPromise.finally === 'function') {
    backendService._bootModelLoadPromise.finally(() => {
      if (!done && !isModelLoadingOrPending(backendService)) finish();
    });
  }
  return () => {
    done = true;
    backendService.off?.('backend-status', onStatus);
  };
}

// Read only while a model loads: the popover shows the figure at no other
// stage, and a status is built on every download tick.
function readLastLoadMs(service, lifecycle) {
  const store = service.modelLoadDurationStore;
  if (lifecycle.state !== 'loading') return null;
  if (!store || typeof store.get !== 'function' || !lifecycle.requested_model) return null;
  const entry = store.get({ engine: lifecycle.engine, modelId: lifecycle.requested_model });
  return entry && Number(entry.lastMs) > 0 ? Number(entry.lastMs) : null;
}

// When no initialize flight is live, reconcile unloaded/acquiring/loading state
// against runtime truth so an abandoned flight cannot leave a persistent
// mid-load status. A managed-server load or boot bind still in flight is live, not stale.
function presentModelLifecycle(service, storedLifecycle, runtimeStatus) {
  if (
    service._managedInitializeFlight
    || isPendingManagedLoad(service, storedLifecycle)
    || (service._bootModelLoadPending === true
      && (storedLifecycle.state === 'loading' || storedLifecycle.state === 'acquiring'))
  ) {
    return storedLifecycle;
  }
  const state = String(storedLifecycle.state || '').trim().toLowerCase();
  const modelLoaded = runtimeStatus.model_loaded === true;
  const staleMidLoad = state === 'acquiring' || state === 'loading';
  if ((state === 'unloaded' || staleMidLoad) && modelLoaded) {
    // For a stale mid-load latch the runtime is the authority: an aborted
    // A->B switch leaves B in the stored request fields while A is what is
    // actually loaded. The unloaded->ready promotion keeps its stored-first
    // precedence unchanged.
    return {
      ...storedLifecycle,
      state: 'ready',
      requested_model: staleMidLoad
        ? (String(runtimeStatus.model || '') || storedLifecycle.requested_model)
        : (storedLifecycle.requested_model || String(runtimeStatus.model || '')),
      engine: staleMidLoad
        ? (String(runtimeStatus.engine || '') || storedLifecycle.engine)
        : (storedLifecycle.engine || String(runtimeStatus.engine || '')),
      status: staleMidLoad ? 'Model ready' : (storedLifecycle.status || 'Model ready'),
      percent: 100,
    };
  }
  if (staleMidLoad) {
    return { ...storedLifecycle, state: 'unloaded', status: '', percent: 0 };
  }
  return storedLifecycle;
}

// _managedReadyOnce is sticky ("initialized at least once since start()") for
// crash detection, auto-reconnect and plugin startup waits. Reading 'ready' on
// a spawned-but-unloaded sidecar additionally needs THIS process initialized:
// a respawn (retryStart, restartManagedSidecar) otherwise published 'ready' at
// spawn time, before the client was re-attached, and the renderer's one-shot
// catalog read got "Managed sidecar is not ready yet." (split view gate §D).
function managedInitializedForCurrentProcess(service) {
  return (service._managedInitializedProcess ?? null)
    === (service.sidecarManager?.process ?? null);
}

function buildObservedBackendStatus(service, rawStatus = null) {
  const resolvedStatus = rawStatus ?? service.sidecarManager?.getStatus?.() ?? {};
  const status = resolvedStatus && typeof resolvedStatus === 'object' ? resolvedStatus : {};
  const storedLifecycle = service._modelLifecycle || { state: 'unloaded' };
  const runtimeStatus = service.currentStatus && typeof service.currentStatus === 'object'
    ? service.currentStatus
    : {};
  const lifecycle = presentModelLifecycle(service, storedLifecycle, runtimeStatus);
  const sidecarSpawned = status.phase === 'ready';
  const sidecarInitialized = sidecarSpawned
    && service._managedReadyOnce === true
    && managedInitializedForCurrentProcess(service);
  const runtimePhase = sidecarInitialized
    ? 'ready'
    : sidecarSpawned
      ? 'starting'
      : String(status.phase || 'stopped').trim().toLowerCase() || 'stopped';
  const initializedWithoutModel = sidecarInitialized
    && lifecycle.state === 'unloaded'
    && !service._managedInitializeFlight;
  let phase = status.phase;
  if (sidecarSpawned) {
    phase = lifecycle.state === 'ready'
      ? 'ready'
      : lifecycle.state === 'unavailable'
        ? 'model_unavailable'
        : lifecycle.state === 'acquiring'
          ? 'model_acquiring'
          : lifecycle.state === 'loading'
            ? 'model_loading'
            : initializedWithoutModel
              ? 'ready'
              : 'sidecar_spawned';
  }
  // Lifecycle-driven phases must not leak the sidecar's spawn detail
  // ("Managed sidecar process is ready.") into the renderer banner: loading
  // phases surface the model lifecycle status (real progress), and
  // model_unavailable blanks the detail so the renderer's phase copy wins.
  const detail = sidecarSpawned && phase !== 'ready'
    ? (phase === 'model_unavailable' ? '' : String(lifecycle.status || '').trim())
    : status.detail;
  return {
    ...status,
    phase,
    runtime_phase: runtimePhase,
    detail,
    sidecar_state: sidecarSpawned ? 'sidecar_spawned' : String(status.phase || 'stopped'),
    model_state: lifecycle.state || 'unloaded',
    ...(service?.options?.chromiumSandbox ? { chromium_sandbox: { ...service.options.chromiumSandbox } } : {}),
    ...(service._transitionKind ? { transition_kind: service._transitionKind } : {}),
    model_lifecycle: { ...lifecycle },
    model_acquisition: {
      requested_model: lifecycle.requested_model || '',
      engine: String(service.currentEngineType || ''),
      stage: lifecycle.state || 'unloaded',
      status: lifecycle.status || '',
      percent: Number(lifecycle.percent || 0),
      completed_bytes: Number(lifecycle.completed_bytes || 0),
      total_bytes: Number(lifecycle.total_bytes || 0),
      started_at: lifecycle.started_at || null,
      updated_at: lifecycle.updated_at || null,
      last_load_ms: readLastLoadMs(service, lifecycle),
    },
  };
}

module.exports = {
  buildObservedBackendStatus,
  isBackendRuntimeReady,
  isModelLoadingOrPending,
  managedInitializedForCurrentProcess,
  presentModelLifecycle,
  readLastLoadMs,
  resolveBackendRuntimePhase,
  whenModelSettled,
};
