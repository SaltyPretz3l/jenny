const {
  CANCEL_REASON_SERVICE_STOP,
} = require('./chat-stream-terminal-utils');
const {
  reconcileManagedSidecarActiveTurns,
} = require('./managed-sidecar-reconciliation');
const { flushSessionStoresAsync } = require('./session-store-drain');
const {
  abortManagedSidecarInitialization,
  buildObservedBackendStatus,
  setModelLifecycle,
} = require('./local-engine-status');
const { ollamaBootDecision } = require('./ollama-lazy-start');
const { AI_ERROR_CODES, SIDECAR_ERROR_CODES, RUNTIME_ERROR_CODES } = require('./error-codes');
const { t } = require('../i18n-main');
const { SHUTDOWN_TIMEOUT_MS } = require('./sidecar-request-timeouts');
const { abortAndDrainActiveStreams } = require('./active-stream-shutdown-drain');
const {
  awaitBackendRuntimeShutdown,
  beginBackendRuntimeShutdown,
  reopenBackendRuntimeAfterStart,
} = require('./backend-runtime-lifecycle');
const pendingBackendStops = new WeakMap();

function assertNoBackendStop(service) {
  if (!pendingBackendStops.has(service)) return;
  throw Object.assign(new Error(t('healthPill.stopping', 'Stopping')), {
    code: RUNTIME_ERROR_CODES.UNAVAILABLE, reason: 'backend_stop_in_progress', retryable: true,
  });
}

function handleSidecarStatus(service, status) {
  const currentStatus = status && typeof status === 'object' && !Array.isArray(status)
    ? status
    : {};
  if (currentStatus.phase === 'ready') {
    service._emitServiceLog('INFO', 'backend.managed_sidecar_spawn_ready', {
      baseUrl: String(currentStatus.baseUrl || ''),
      pid: Number(currentStatus.pid || 0) || null,
      startupStage: String(currentStatus.startupStage || ''),
    });
  }
  if (
    currentStatus.phase === 'failed'
    && !service._managedReadyOnce
  ) {
    service._emitServiceLog('WARN', 'backend.managed_sidecar_failed_before_initialize', {
      detail: String(currentStatus.detail || ''),
    });
  }
  if (
    currentStatus.phase === 'failed'
    && service._managedReadyOnce
    && !service._disposed
    && !service.sidecarManager.isStopping
  ) {
    service.emit('sidecar-crash', {
      detail: String(currentStatus.detail || ''),
      status: { ...currentStatus },
    });
  }
  service.emit(
    'backend-status',
    buildObservedBackendStatus(service, currentStatus)
  );
  if (
    currentStatus.phase === 'failed'
    && !service._disposed
    && !service._stopping
    && !service.sidecarManager.isStopping
    && service._managedReadyOnce
    && !service._autoReconnectPending
    && !service._autoReconnectAttempted
  ) {
    if (typeof service._attemptAutoReconnect === 'function') {
      service._attemptAutoReconnect(currentStatus);
    } else {
      attemptAutoReconnect(service, currentStatus);
    }
  }
}

async function attemptAutoReconnect(service, failedStatus) {
  service._autoReconnectPending = true;
  service._autoReconnectAttempted = true;
  setModelLifecycle(service, {
    state: 'unloaded',
    status: 'Sidecar reconnecting',
    percent: 0,
    completed_bytes: 0,
    total_bytes: 0,
    error_code: '',
    ready_at: null,
  }, { emit: false });
  service._emitServiceLog('INFO', 'backend.auto_reconnect_start', {
    detail: String(failedStatus?.detail || ''),
  });
  service.emit('backend-status', buildObservedBackendStatus(service, {
    ...failedStatus,
    phase: 'retrying',
    detail: 'Sidecar exited unexpectedly. Reconnecting...',
  }));
  try {
    const status = await retryStartBackendService(service);
    if (status.phase === 'ready') {
      service._autoReconnectAttempted = false;
      service._emitServiceLog('INFO', 'backend.auto_reconnect_success', {});
    }
  } catch (error) {
    service._emitServiceLog('WARN', 'backend.auto_reconnect_failed', {
      message: String(error?.message || error),
    });
  } finally {
    service._autoReconnectPending = false;
  }
}

function markManagedSidecarInitialized(service) {
  service._managedReadyOnce = true;
  service._managedInitializedProcess = service.sidecarManager.process ?? null;
  const status = service.sidecarManager.getStatus();
  service._emitServiceLog('INFO', 'backend.managed_sidecar_initialized', {
    baseUrl: String(status?.baseUrl || ''),
    pid: Number(status?.pid || 0) || null,
    phase: String(status?.phase || ''),
  });
}

function handleSidecarLog(service, text) {
  const line = String(text || '').trim();
  if (!line) {
    return;
  }
  let entry;
  try {
    entry = JSON.parse(line);
  } catch (_error) {
    service.emit('diagnostic-drop', {
      source: 'sidecar',
      count: 1,
      reason: 'malformed_record',
    });
    const now = Date.now();
    if (now - Number(service._sidecarDiagnosticParseWarnedAt || 0) >= 60_000) {
      service._sidecarDiagnosticParseWarnedAt = now;
      service.emit('diagnostic-entry', {
        layer: 'sidecar',
        component: 'sidecar.transport',
        level: 'WARN',
        event: 'sidecar.diagnostics.malformed_record',
        message: 'A malformed sidecar diagnostic record was discarded.',
        status: 'degraded',
        data: { remediation: 'Inspect sidecar.log for the local file sink status.' },
        redaction_mode: 'redacted',
      });
    }
    return;
  }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return;
  service.emit('diagnostic-entry', {
    ...entry,
    layer: 'sidecar',
    source: 'sidecar',
    redaction_mode: 'redacted',
  });
}

function ownsLocalEngineLifecycle(service) {
  return service?.hostPorts?.posture?.ownsEngineLifecycle !== false;
}

function beginLifecycleGeneration(service) {
  const current = Number.isSafeInteger(service._backendLifecycleGeneration)
    ? service._backendLifecycleGeneration : 0;
  const generation = current === Number.MAX_SAFE_INTEGER ? 1 : current + 1;
  service._backendLifecycleGeneration = generation;
  return generation;
}

function isCurrentStart(service, generation) {
  return service._backendLifecycleGeneration === generation
    && !service._disposed && !service._stopping;
}

// Null when the runtime reopened synchronously; a promise when reclaimed work
// is recovered first (backend-runtime-lifecycle.js). It rejects as a refused
// reopen throws.
function reopenRuntimeAfterStart(service, generation) {
  if (!isCurrentStart(service, generation)) return null;
  return reopenBackendRuntimeAfterStart(service,
    { stillCurrent: () => isCurrentStart(service, generation) });
}

async function startBackendService(service, options) {
  assertNoBackendStop(service);
  const lifecycleGeneration = beginLifecycleGeneration(service);
  service._autoReconnectAttempted = false;
  service._autoReconnectPending = false;
  service._managedReadyOnce = false;
  service._managedInitializedProcess = null;
  service._stopping = false;
  service._modelLifecycleCoordinator?.reopen();
  service.currentStatus = null;
  setModelLifecycle(service, {
    state: 'unloaded',
    requested_model: service.defaultModel || service.currentModel || '',
    engine: service.currentEngineType,
    status: 'Sidecar starting',
    percent: 0,
    completed_bytes: 0,
    total_bytes: 0,
    error_code: '',
    started_at: null,
    ready_at: null,
  }, { emit: false });
  const reportProgress = typeof (options || {}).onProgress === 'function' ? options.onProgress : () => {};
  const startedAt = Date.now();
  // Phase keys and facts only: the renderer owns every word the user reads.
  const onProgress = (phase, facts = {}) => reportProgress(phase, {
    modelId: String(service.currentModel || service.defaultModel || ''), elapsedMs: Math.max(Date.now() - startedAt, 0), ...facts,
  });
  service._emitServiceLog('INFO', 'backend.start_requested', {
    mode: service.hostMode === 'server' ? 'server' : 'managed-dev',
    defaultModelConfigured: Boolean(service.defaultModel),
  });
  // Kick off the selected local engine while the sidecar process spawns. The
  // initialization coordinator joins it before acquiring/loading the model.
  // vLLM and replay do not use the Ollama daemon.
  const managesLocalEngine = ownsLocalEngineLifecycle(service);
  let localEngineReadyPromise = null;
  let localServerReadyPromise = managesLocalEngine
    ? (options || {}).localServerReadyPromise || null
    : null;
  if (localServerReadyPromise) {
    // Fail-soft is deliberate: a launch-plan failure here (autostart
    // settings, feature flags, acceleration/GGUF/VRAM resolution) must not
    // fail app startup. It leaves a dead openai-compatible engine that only
    // surfaces at first chat, so this is logged at ERROR (not WARN) to stay
    // visible. Nothing reads the resolved value below (see joinLocalEngineReady).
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
    service._emitServiceLog('INFO', 'ollama.auto_start_skipped', {
      reason: 'existing_server_setup',
    });
  }
  // D2: `ollama serve` starts at boot only when Ollama is the boot load target. Everything else that
  // needs it starts it on demand (ollama-lazy-start.js).
  const ollamaBoot = engineUsesOllamaDaemon ? ollamaBootDecision(service) : { start: false };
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
    // Read live vLLM configuration because manager construction precedes
    // these settings.
    const vllm = service.configService?.getLocalEngines?.()?.vllm || null;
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

  // Join the overlapped local-server starts just before the sidecar handshake
  // needs it. ollama_ready is emitted here, after sidecar_spawned.
  const joinLocalEngineReady = async () => {
    const ollamaReadyPromise = localEngineReadyPromise;
    const reportOllamaReady = engineUsesOllamaDaemon && Boolean(ollamaReadyPromise);
    localEngineReadyPromise = null;
    await localServerReadyPromise;
    localServerReadyPromise = null;
    const result = await ollamaReadyPromise;
    if (reportOllamaReady) {
      // Report Ollama ready only after a successful, already-running, or
      // intentionally skipped (deferred) result.
      const ready = result?.failed !== true
        && (result?.started === true || result?.external === true
          || result?.ready === true || result?.skipped === true);
      onProgress('ollama_ready', { available: ready });
    }
  };

  // Share post-spawn finalization across initial and retry attempts.
  const finalizeStart = async (status, { retried = false } = {}) => {
    let modelUnavailable = false;
    if (status.phase === 'ready') {
      await joinLocalEngineReady();
      // The join is bounded by max(ollama, llama-server) readiness (up to
      // DEFAULT_READINESS_TIMEOUT_MS for llama-server). A stop() landing in
      // that window must not resume into _initializeManagedSidecar against a
      // torn-down client, nor let a late-resolving join fire a sidecar
      // respawn after shutdown.
      if (!isCurrentStart(service, lifecycleGeneration)) {
        return buildObservedBackendStatus(service, status);
      }
      onProgress('sidecar_spawned');
      try {
        await service._awaitChatgptStartupCatalog?.(); // bounded B13 catalog prime
        await service._initializeManagedSidecar({ reason: 'startup' });
        markManagedSidecarInitialized(service);
        onProgress('model_ready');
        service._autoLoadDefaultModel();
      } catch (error) {
        const modelInitializationFailed = (
          service._modelLifecycle?.state === 'unavailable'
          && (
            error?.error_code === AI_ERROR_CODES.ENGINE_CONNECTION
            || error?.error_code === SIDECAR_ERROR_CODES.TIMEOUT
          )
        );
        if (!modelInitializationFailed) {
          throw error;
        }
        modelUnavailable = true;
        markManagedSidecarInitialized(service);
        onProgress('model_unavailable');
        service._emitServiceLog('WARN', 'backend.start_model_unavailable', {
          model: String(service._modelLifecycle?.requested_model || service.defaultModel || ''),
          engine: String(service._modelLifecycle?.engine || ''),
          message: String(error?.message || error),
          errorCode: String(error?.error_code || ''),
        });
      }
    }
    if (status.phase === 'ready') {
      // Auth restoration and status refresh are independent, concurrent, and fail-soft.
      await Promise.all([
        service.restoreAuthState().catch(() => null),
        service.refreshStatusSnapshot().catch(() => null),
      ]);
      await reconcileManagedSidecarActiveTurns(service);
      if (!isCurrentStart(service, lifecycleGeneration)) {
        return buildObservedBackendStatus(service, status);
      }
      const reopening = reopenRuntimeAfterStart(service, lifecycleGeneration);
      if (reopening) {
        await reopening;
        if (!isCurrentStart(service, lifecycleGeneration)) {
          return buildObservedBackendStatus(service, status);
        }
      }
    }
    if (!modelUnavailable) {
      onProgress('ready');
    }
    const observedStatus = buildObservedBackendStatus(service, status);
    // Push the settled observed status: during the init flight every emission
    // reads 'sidecar_spawned', and a lazy boot (no startup model — chatgpt,
    // lazy ollama) has no later lifecycle transition to correct it, leaving
    // the renderer's composer locked on a backend that is actually ready.
    service.emit('backend-status', observedStatus);
    service._emitServiceLog('INFO', 'backend.start_completed', {
      phase: observedStatus.phase,
      elapsedMs: Math.max(Date.now() - startedAt, 0),
      startupStage: status.startupStage || '',
      startupMs: Number(status.startupMs || 0),
      ...(retried ? { retried: true } : {}),
    });
    if (service.setupService && typeof service.setupService.refreshReadiness === 'function') {
      Promise.resolve(service.setupService.refreshReadiness()).catch((error) => {
        service._emitServiceLog('WARN', 'setup.readiness_refresh_after_start_failed', {
          message: String(error?.message || error),
        });
      });
    }
    service._schedulePendingSessionMigrations?.();
    return observedStatus;
  };

  try {
    onProgress('sidecar_spawn');
    const status = await service.sidecarManager.start();
    onProgress('sidecar_spawned');
    return await finalizeStart(status);
  } catch (error) {
    if (!isCurrentStart(service, lifecycleGeneration) || service.sidecarManager.isStopping) {
      throw error;
    }
    service._emitServiceLog('WARN', 'backend.start_retrying', {
      message: String(error.message || error),
      detail: String(error.rpc?.data?.detail || ''),
      errorCode: String(error.rpc?.data?.code || error.errorCode || ''),
      elapsedMs: Math.max(Date.now() - startedAt, 0),
    });
    service.emit('backend-status', {
      ...service.sidecarManager.getStatus(),
      phase: 'retrying',
      detail: 'Backend failed to start, retrying once.',
    });
    onProgress('sidecar_spawn', { retrying: true });
    const status = await service.sidecarManager.retryStart();
    return await finalizeStart(status, { retried: true });
  }
}

function stopBackendService(service, options) {
  if (pendingBackendStops.has(service)) return pendingBackendStops.get(service);
  let resolve;
  let reject;
  const completion = new Promise((done, fail) => { resolve = done; reject = fail; });
  pendingBackendStops.set(service, completion);
  void stopBackendServiceOnce(service, options).then(result => {
    pendingBackendStops.delete(service);
    resolve(result);
  }, error => {
    pendingBackendStops.delete(service);
    reject(error);
  });
  return completion;
}

async function stopBackendServiceOnce(service, options) {
  beginLifecycleGeneration(service);
  const runtimeShutdown = beginBackendRuntimeShutdown(service);
  service._stopping = true;
  // Aborts a load in flight (and the startup default load) and refuses what is queued.
  service._modelLifecycleCoordinator?.close('backend_stopping');
  const initializationWasActive = abortManagedSidecarInitialization(
    service,
    'Backend service stopping.'
  );
  const onProgress = typeof (options || {}).onProgress === 'function'
    ? options.onProgress : () => {};
  const ollamaShutdownScope =
    options && options.ollamaShutdownScope === 'any_local'
      ? 'any_local'
      : 'app_owned';
  onProgress('streams_abort', 'Cancelling active streams...');
  await awaitBackendRuntimeShutdown(service, runtimeShutdown);
  await abortAndDrainActiveStreams(service, {
    reason: CANCEL_REASON_SERVICE_STOP,
    timeoutMs: Math.min(1500, Math.max(SHUTDOWN_TIMEOUT_MS - 500, 1)),
  });
  service._clearPendingToolApprovals();
  try {
    if (!initializationWasActive && ownsLocalEngineLifecycle(service)) {
      onProgress('model_unload', 'Unloading model from Ollama...');
      try {
        await service._unloadManagedModelForShutdown();
      } catch (error) {
        service._emitServiceLog('WARN', 'backend.model_unload_failed', {
          message: String(error && error.message || error).slice(0, 240),
        });
      }
    }
    onProgress('sidecar_shutdown', 'Shutting down sidecar...');
    const gracefulDeadlineAt = Date.now() + SHUTDOWN_TIMEOUT_MS;
    const emitShutdownStage = (stage, status, startedAt, details = {}) => {
      service._emitServiceLog(status === 'ok' ? 'INFO' : 'WARN', 'backend.sidecar_shutdown_stage', {
        stage,
        status,
        durationMs: Math.max(Date.now() - startedAt, 0),
        remainingBudgetMs: Math.max(gracefulDeadlineAt - Date.now(), 0),
        forced: details.forced === true,
        confirmed: details.confirmed === true,
        activeStreamCount: Math.min(Math.max(Number(details.activeStreamCount) || 0, 0), 1000),
      });
    };

    if (service.sidecarClient && !initializationWasActive) {
      const requestStartedAt = Date.now();
      try {
        await service.sidecarClient.shutdown({
          timeoutMs: Math.max(gracefulDeadlineAt - Date.now(), 1),
        });
        emitShutdownStage('request_acknowledgement', 'ok', requestStartedAt, {
          confirmed: true,
        });
      } catch (error) {
        emitShutdownStage(
          'request_acknowledgement',
          error?.category === 'timeout' ? 'timeout' : 'failed',
          requestStartedAt
        );
      } finally {
        service._disposeSidecarClient();
      }
    } else {
      try {
        service.sidecarClient?.endInput?.();
      } catch (error) {
        service._emitServiceLog('WARN', 'backend.sidecar_input_close_failed', {
          message: String(error && error.message || error).slice(0, 240),
        });
      }
      service._disposeSidecarClient();
    }

    const stopStartedAt = Date.now();
    const stopResult = await service.sidecarManager.stop({ gracefulDeadlineAt }) || {
      exitConfirmed: true,
      forced: false,
    };
    emitShutdownStage('process_exit', stopResult.exitConfirmed ? 'ok' : 'unconfirmed', stopStartedAt, {
      forced: stopResult.forced,
      confirmed: stopResult.exitConfirmed,
      activeStreamCount: service.activeStreams?.size,
    });
    onProgress('sidecar_stopped', 'Sidecar process stopped');
    if (service.hostMode === 'server') {
      if (stopResult.exitConfirmed !== true) throw new Error('Hosted sidecar exit is unconfirmed.');
      return stopResult;
    }
  } catch (error) {
    service._emitServiceLog('WARN', 'backend.sidecar_shutdown_stage', {
      stage: 'process_exit',
      status: 'failed',
      durationMs: 0,
      remainingBudgetMs: 0,
      forced: false,
      confirmed: false,
      activeStreamCount: Math.min(Math.max(Number(service.activeStreams?.size) || 0, 0), 1000),
    });
    service._emitServiceLog('WARN', 'backend.sidecar_stop_failed', {
      message: String(error && error.message || error).slice(0, 240),
    });
    service._disposeSidecarClient();
    if (service.hostMode === 'server') throw error;
  } finally {
    if (ownsLocalEngineLifecycle(service)) {
      onProgress('ollama_stop', 'Stopping Ollama...');
      // quietSkip: the emergency sweep that follows logs the one "any_local sweep skipped" line.
      await service.ollamaManager.stop({ scope: ollamaShutdownScope, quietSkip: true }).catch(() => null);
      await service.vllmManager.stop().catch(() => null);
      onProgress('ollama_stopped', 'Ollama stopped');
    }
    // Drain any debounced writes from the chat-stream stores so a subsequent
    // process (a restart in the same userDataPath, or a different reader of
    // the file) sees the freshest state. The stores opt into trailing-edge
    // write coalescing in services/backend/file-json-store.js to keep the
    // streaming hot path off the disk.
    await flushSessionStoresAsync(service);
    service._stopping = false;
    service._modelLifecycleCoordinator?.reopen();
  }
}

async function retryStartBackendService(service) {
  assertNoBackendStop(service);
  const lifecycleGeneration = beginLifecycleGeneration(service);
  service._autoReconnectAttempted = false;
  service._stopping = false;
  service._modelLifecycleCoordinator?.reopen();
  service.currentStatus = null;
  service._managedInitializedProcess = null; // sticky _managedReadyOnce kept
  setModelLifecycle(service, {
    state: 'unloaded',
    requested_model: service.defaultModel || service.currentModel || '',
    status: 'Sidecar restarting',
    percent: 0,
    completed_bytes: 0,
    total_bytes: 0,
    error_code: '',
    ready_at: null,
  }, { emit: false });
  const status = await service.sidecarManager.retryStart();
  if (status.phase === 'ready') {
    try {
      await service._initializeManagedSidecar({ reason: 'retry_start' });
      markManagedSidecarInitialized(service);
    } catch (error) {
      if (error?.error_code !== AI_ERROR_CODES.ENGINE_CONNECTION) {
        throw error;
      }
      markManagedSidecarInitialized(service);
    }
  }
  if (status.phase === 'ready') {
    await service.restoreAuthState();
    await service.refreshStatusSnapshot().catch(() => null);
    await reconcileManagedSidecarActiveTurns(service, { emitChatStream: true });
    if (!isCurrentStart(service, lifecycleGeneration)) {
      return buildObservedBackendStatus(service, status);
    }
    const reopening = reopenRuntimeAfterStart(service, lifecycleGeneration);
    if (reopening) {
      await reopening;
      if (!isCurrentStart(service, lifecycleGeneration)) {
        return buildObservedBackendStatus(service, status);
      }
    }
    // Settled push after init, like finalizeStart (a retry after a failed
    // start has no later lifecycle transition to leave 'sidecar_spawned').
    const observedStatus = buildObservedBackendStatus(service, status);
    service.emit('backend-status', observedStatus);
    return observedStatus;
  }
  return status;
}

module.exports = {
  attemptAutoReconnect,
  handleSidecarLog,
  handleSidecarStatus,
  markManagedSidecarInitialized,
  retryStartBackendService,
  startBackendService,
  stopBackendService,
};
