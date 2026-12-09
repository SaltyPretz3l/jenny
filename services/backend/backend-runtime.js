const {
  inferEngineTypeFromModel,
} = require('./backend-service-utils');
const { stopManagedServerOrAbort } = require('./ninfer-load-path');
const { AI_ERROR_CODES, SIDECAR_ERROR_CODES } = require('./error-codes');
const { getResidentModels } = require('./backend-resident-models');
const { listModels, listModelsForEngine } = require('./backend-model-list');
const { loadModel, autoLoadDefaultModel } = require('./backend-model-load');
const { setModelLifecycle } = require('./local-engine-status');
const { modelLifecycleCoordinatorFor } = require('./model-lifecycle-coordinator');

const MODEL_UNLOAD_SHUTDOWN_TIMEOUT_MS = 2000;


async function refreshStatusSnapshot(service) {
  service.currentStatus = service.currentStatus || service._buildManagedStatusSnapshot();
  service.reasoningEffortSupport = String(service.currentStatus?.reasoning_effort_support || 'unknown');
  return service.currentStatus;
}

// An unload is one coordinated transition: refused under a live response or a GPU lease (unless
// the user confirmed `forceDuringStream`), and it replaces a load that is still in flight. App
// shutdown (`shutdown: true`) runs it directly: the coordinator is already closed by then.
async function unloadModel(service, options = {}) {
  if (options.shutdown === true) return performUnload(service, options);
  return modelLifecycleCoordinatorFor(service).unloadModel(
    { forceDuringStream: options.forceDuringStream === true },
    () => performUnload(service, options)
  );
}

async function performUnload(service, { stopManagedServer = false } = {}) {
    // Jenny's own llama-server holds the model and VRAM; the sidecar unload below
    // only clears Python bookkeeping for it. A reused (external) server is never ours to stop.
    const strataManager = stopManagedServer ? service.options?.getStrataManager?.() : null;
    if (['ready', 'starting'].includes(strataManager?.getStatus?.()?.state) || strataManager?.cleanupUnconfirmed?.()) {
      await stopManagedServerOrAbort(service, strataManager, 'strata', 'unload');
      service._emitServiceLog?.('INFO', 'backend.model_unload_stopped_strata', {});
    }
    const ninferManager = stopManagedServer ? service.options?.getNinferManager?.() : null;
    // A stop whose exit was never confirmed is retried here, so an unload
    // never reports success while ninfer-serve may still hold the GPU.
    if (['ready', 'starting'].includes(ninferManager?.getStatus?.()?.state) || ninferManager?.cleanupUnconfirmed?.()) {
      await stopManagedServerOrAbort(service, ninferManager, 'ninfer', 'unload');
      service._emitServiceLog?.('INFO', 'backend.model_unload_stopped_ninfer', {});
    }
    const manager = stopManagedServer ? service.options?.getLlamaServerManager?.() : null;
    const serverStatus = manager?.getStatus?.() || {};
    // The same rule as the NInfer and Strata branches: a stopping or crashed server, or a stop whose exit
    // was never confirmed, may still hold the model and VRAM.
    const llamaServerMayBeUp = ['ready', 'starting', 'stopping', 'crashed'].includes(serverStatus.state) || manager?.cleanupUnconfirmed?.() === true;
    if (llamaServerMayBeUp && serverStatus.reused !== true) {
      let stopFailure;
      try {
        stopFailure = String((await manager.stop())?.lastError || '');
      } catch (error) {
        stopFailure = String(error?.message || error) || 'stop_failed';
      }
      if (stopFailure) {
        throw Object.assign(
          new Error('The managed llama-server could not be confirmed stopped; the model may still be loaded.'),
          { error_code: AI_ERROR_CODES.ENGINE_CONNECTION, retryable: true }
        );
      }
      service._emitServiceLog?.('INFO', 'backend.model_unload_stopped_llama_server', {});
    }
    const status = service.sidecarManager.getStatus();
    if (service.sidecarClient && status.phase === 'ready') {
      await service.sidecarClient.modelsUnload();
    }
    settleUnloadedState(service);
    return { status: 'ok', model: '' };
}

// The bookkeeping of "no model is loaded now", with its one status push. Shared with a direct
// stop of the managed server the chat runs on (managed-engine-actions.js).
function settleUnloadedState(service) {
    service.currentModel = '';
    service._managedPendingModel = '';
    service._managedEngineLoad = null;
    service._transitionKind = 'unload';
    // Unload frees the model, not the engine: the next turn's lazy load must
    // relaunch the same engine (a managed GGUF goes back to llama-server, not
    // to Ollama as a registry pull of its id; ELC-2).
    service.currentEngineType = String(service.currentEngineType || '').trim()
      || inferEngineTypeFromModel(service.defaultModel || '');
    service.currentStatus = service._buildManagedStatusSnapshot({
      model: '',
      model_loaded: false,
      native_context_length: null,
      configured_context_length: null,
      effective_context_length: null,
      local_runtime: {
        context: {
          native_context_length: null,
          configured_context_length: null,
          effective_context_length: null,
        },
      },
    });
    service.reasoningEffortSupport = String(service.currentStatus?.reasoning_effort_support || 'unknown');
    setModelLifecycle(service, {
      state: 'unloaded',
      requested_model: '',
      engine: service.currentEngineType,
      status: 'No model loaded',
      percent: 0,
      completed_bytes: 0,
      total_bytes: 0,
      error_code: '',
    });
}

async function unloadManagedModelForShutdown(service) {
  const status = service.sidecarManager.getStatus();
  if (status.phase !== 'ready') {
    return false;
  }
  // Nothing to unload without a model, and only an Ollama model outlives the app: the managed servers
  // are stopped by the stage before this one, and the sidecar's own shutdown closes its container.
  if (!service.currentModel || String(service.currentEngineType || '').trim().toLowerCase() !== 'ollama') {
    service._emitServiceLog?.('INFO', 'backend.model_unload_for_shutdown_skipped', {
      reason: service.currentModel ? 'engine_not_ollama' : 'no_model',
    });
    return false;
  }

  let unloadTimeout = null;
  try {
    await Promise.race([
      service.unloadModel({ shutdown: true }),
      new Promise((_, reject) => {
        unloadTimeout = setTimeout(() => reject(new Error(
          `Managed model unload timed out after ${MODEL_UNLOAD_SHUTDOWN_TIMEOUT_MS}ms`
        )), MODEL_UNLOAD_SHUTDOWN_TIMEOUT_MS);
      }),
    ]);
    service._emitServiceLog('INFO', 'backend.model_unloaded_for_shutdown', {
      mode: service.sidecarManager.mode,
    });
    return true;
  } catch (error) {
    service._emitServiceLog('WARN', 'backend.model_unload_on_shutdown_failed', {
      mode: service.sidecarManager.mode,
      message: String(error && error.message || error),
    });
    return false;
  } finally {
    if (unloadTimeout !== null) {
      clearTimeout(unloadTimeout);
    }
  }
}

// Concurrent callers asking for the same profile (the same `modelCatalog`) share one sidecar RPC. The last
// catalog-less success is kept on the service: a caller that passes `maxAgeMs` takes a reading that young
// instead of asking again (the first-load context reuses the boot reading, row 205 D3).
async function getHardwareProfile(service, opts = {}) {
  const catalog = opts && opts.modelCatalog ? opts.modelCatalog : null;
  const last = service._hardwareProfileLast;
  if (!catalog && last && opts?.maxAgeMs > 0 && Date.now() - last.at <= opts.maxAgeMs) {
    return last.profile;
  }
  const status = service.sidecarManager?.getStatus?.();
  if (String(status?.phase || '') !== 'ready') {
    return null;
  }
  if (!service.sidecarClient) {
    return null;
  }
  const flights = service._hardwareProfileFlights || (service._hardwareProfileFlights = new Map());
  if (flights.has(catalog)) {
    return flights.get(catalog);
  }
  const flight = (async () => {
    try {
      const params = {};
      if (catalog) {
        params.model_catalog = catalog;
      }
      const profile = await service.sidecarClient.hardwareProfile(params);
      if (!catalog && profile && typeof profile === 'object') {
        service._hardwareProfileLast = { profile, at: Date.now() };
      }
      return profile;
    } catch (error) {
      service._emitServiceLog?.('WARN', 'backend.hardware_profile_failed', {
        message: String(error?.message || error),
      });
      return null;
    }
  })().finally(() => flights.delete(catalog));
  flights.set(catalog, flight);
  return flight;
}

function normalizeHardwareVramUsagePayload(rawPayload = {}) {
  // JSON-RPC can deliver result: null, which a default parameter does not catch.
  const payload = rawPayload || {};
  const usedMb = Number(payload.used_mb ?? payload.usedMb ?? 0);
  const totalMb = Number(payload.total_mb ?? payload.totalMb ?? 0);
  const utilPercent = Number(payload.util_percent ?? payload.utilPercent ?? Number.NaN);
  const utilAvailable = (
    (payload.util_available ?? payload.utilAvailable) === true
    && Number.isFinite(utilPercent)
    && utilPercent >= 0
    && utilPercent <= 100
  );
  const sampledAt = String(payload.sampled_at ?? payload.sampledAt ?? '').trim();
  return {
    available: payload.available === true && Number.isFinite(totalMb) && totalMb > 0,
    usedMb: Number.isFinite(usedMb) ? Math.max(usedMb, 0) : 0,
    totalMb: Number.isFinite(totalMb) ? Math.max(totalMb, 0) : 0,
    utilAvailable,
    // Zeroed when unavailable so this normalizer agrees with
    // normalizeGpuMemorySample — direct consumers must never see a phantom %.
    utilPercent: utilAvailable ? Math.min(Math.max(utilPercent, 0), 100) : 0,
    gpuType: String(payload.gpu_type ?? payload.gpuType ?? '').trim(),
    source: String(payload.source || '').trim(),
    sampledAt,
  };
}

async function getHardwareVramUsage(service) {
  if (
    service.activeStreams
    && typeof service.activeStreams.size === 'number'
    && service.activeStreams.size > 0
  ) {
    return null;
  }
  const status = service.sidecarManager?.getStatus?.();
  if (String(status?.phase || '') !== 'ready') {
    return null;
  }
  if (!service.sidecarClient) {
    return null;
  }
  try {
    const payload = await service.sidecarClient.hardwareVramUsage();
    // runtime_fallback is the sidecar's internal-exception shape. Returning it
    // would launder the failure into a fresh-looking "GPU unavailable" sample;
    // null instead lets the sample controller fall through to the direct probe.
    if (String(payload?.source || '') === 'runtime_fallback') {
      return null;
    }
    return normalizeHardwareVramUsagePayload(payload);
  } catch (error) {
    const isTimeout = String(error?.error_code || '') === SIDECAR_ERROR_CODES.TIMEOUT;
    service._emitServiceLog?.(isTimeout ? 'DEBUG' : 'WARN', 'backend.hardware_vram_usage_failed', {
      message: String(error?.message || error),
    });
    return null;
  }
}

module.exports = {
  refreshStatusSnapshot,
  listModels,
  listModelsForEngine,
  loadModel,
  autoLoadDefaultModel,
  unloadModel,
  settleUnloadedState,
  unloadManagedModelForShutdown,
  getHardwareProfile,
  getHardwareVramUsage,
  normalizeHardwareVramUsagePayload,
  getResidentModels,
};
