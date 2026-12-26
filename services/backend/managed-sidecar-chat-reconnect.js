const {
  AI_ERROR_CODES,
  SIDECAR_ERROR_CODES,
  SIDECAR_TERMINAL_SUBCODES,
} = require('./error-codes');
const { refusalMessageForStatus } = require('./vram-load-preflight');
const { managedModelKey } = require('../shell-config-engines');
const { createCancellationError } = require('./chat-stream-terminal-utils');
const { isStrataModel } = require('./strata-load-path');
const { isModelTransitionActive } = require('./managed-engine-load');
const { modelLifecycleCoordinatorFor } = require('./model-lifecycle-coordinator');

async function waitForManagedInitialization(service, signal) {
  while (service._managedInitializeFlight) {
    if (signal?.aborted) throw createCancellationError(signal.reason);
    const flight = service._managedInitializeFlight;
    let onAbort;
    const cancelled = new Promise((_, reject) => {
      onAbort = () => reject(createCancellationError(signal.reason));
      signal?.addEventListener?.('abort', onAbort, { once: true });
    });
    try {
      // Join the existing bounded flight; cancellation belongs to this send
      // and must not abort initialization shared by other conversations.
      await Promise.race([flight.promise, cancelled]);
    } finally {
      signal?.removeEventListener?.('abort', onAbort);
    }
    if (service._disposed || service._stopping
      || flight.process !== service.sidecarManager?.process) {
      throw createReconnectError('Managed sidecar changed while preparing chat.');
    }
    if (service._managedInitializeFlight === flight) break;
  }
  if (signal?.aborted) throw createCancellationError(signal.reason);
}

const PREFLIGHT_RECONNECT_TERMINAL_SUBCODES = new Set([
  SIDECAR_TERMINAL_SUBCODES.RECONNECT_FAILED,
  SIDECAR_TERMINAL_SUBCODES.RECONNECT_IN_PROGRESS,
]);

function createReconnectError(message, terminalSubcode = SIDECAR_TERMINAL_SUBCODES.RECONNECT_FAILED) {
  const error = new Error(String(message || '').trim() || 'Managed sidecar reconnect failed.');
  error.error_code = SIDECAR_ERROR_CODES.PROCESS_EXIT;
  error.category = 'process_exit';
  error.retryable = true;
  error.terminal_subcode = terminalSubcode;
  return error;
}

function createOllamaPreflightError(message) {
  const normalizedMessage = String(message || '').trim()
    || 'Ollama is unavailable before chat.';
  const error = new Error(normalizedMessage);
  error.error_code = AI_ERROR_CODES.ENGINE_CONNECTION;
  error.category = 'provider';
  error.retryable = true;
  error.error_type = 'EngineConnectionError';
  error.error_message = normalizedMessage;
  return error;
}

// Compose a specific, user-facing reason from the manager's failure detail so
// the chat error names *why* Ollama is down (port conflict, GPU, crash, etc.)
// instead of the generic "unavailable" line. Falls back to the generic text
// when no structured detail is available.
function describeOllamaFailure(failure) {
  const generic = 'Ollama is unavailable after the preflight start attempt.';
  if (!failure || typeof failure !== 'object') {
    return generic;
  }
  const parts = [];
  if (failure.reason === 'crash' && (failure.code != null || failure.signal)) {
    const detail = failure.signal
      ? `signal ${failure.signal}`
      : `exit code ${failure.code}`;
    parts.push(`Ollama exited unexpectedly (${detail}).`);
  } else if (failure.reason === 'not_found') {
    parts.push('Ollama could not be started.');
  } else if (failure.reason === 'spawn_error') {
    parts.push('Ollama could not be launched.');
  } else if (failure.reason === 'startup_timeout') {
    parts.push('Ollama did not become ready in time.');
  } else {
    parts.push(generic);
  }
  const remediation = String(failure.remediation || '').trim();
  if (remediation) {
    parts.push(remediation);
  }
  return parts.join(' ');
}

function createEngineFallbackError(requestedEngine, reason) {
  const error = new Error(
    `The ${requestedEngine} engine is not active (chat would run against the mock fallback): ${reason}`
  );
  error.error_code = AI_ERROR_CODES.ENGINE_CONNECTION;
  error.category = 'provider';
  error.retryable = true;
  error.error_type = 'EngineFallbackActiveError';
  error.error_message = error.message;
  return error;
}

async function ensureManagedEngineNotFallbackForChat(
  service,
  { sessionId, streamId, traceId } = {}
) {
  if (!service?._lastEngineFallback) {
    return false;
  }
  // One recovery attempt per send: the requested engine may have come back
  // since the boot-time fallback (e.g. Ollama started after launch) — mirror
  // loadModel's re-initialize-then-check instead of failing on stale state.
  if (typeof service._initializeManagedSidecar === 'function') {
    try {
      await service._initializeManagedSidecar();
      if (typeof service.refreshStatusSnapshot === 'function') {
        await service.refreshStatusSnapshot().catch(() => null);
      }
    } catch (error) {
      service._emitServiceLog('WARN', 'chat.engine_fallback_reinitialize_failed', {
        sessionId,
        streamId,
        traceId,
        message: String(error?.message || error || ''),
      });
    }
  }
  const fallback = service._lastEngineFallback;
  if (!fallback) {
    service._emitServiceLog('INFO', 'chat.engine_fallback_recovered', {
      sessionId,
      streamId,
      traceId,
    });
    return true;
  }
  const requested = String(fallback.requested_engine || '').trim() || 'requested';
  const reason = String(fallback.reason || 'Engine initialization failed').trim();
  service._emitServiceLog('WARN', 'chat.engine_fallback_preflight_blocked', {
    sessionId,
    streamId,
    traceId,
    requestedEngine: requested,
    reason,
  });
  throw createEngineFallbackError(requested, reason);
}

// An initialization deadline ended Electron's wait, not the sidecar's
// initialize: that process may still be blocked in its inline handler and read
// no further requests. Marked here so the next chat preflight replaces it
// (needsManagedSidecarChatReconnect); cleared once that process initializes.
function markManagedInitializeStalled(service, stalledProcess, requestedModel, timeoutError) {
  service._managedInitializeStalledProcess = stalledProcess;
  service._emitServiceLog('WARN', 'backend.managed_sidecar_initialize_stalled', {
    requestedModel,
    message: String(timeoutError?.message || timeoutError),
  });
}

function clearManagedInitializeStall(service, initializedProcess) {
  if (service._managedInitializeStalledProcess === initializedProcess) {
    service._managedInitializeStalledProcess = null;
  }
}

function hasOtherActiveStream(service, ownStreamId) {
  const streams = service.activeStreams;
  if (!streams || typeof streams.keys !== 'function') {
    return false;
  }
  const own = String(ownStreamId || '');
  for (const streamId of streams.keys()) {
    if (String(streamId) !== own) return true;
  }
  return false;
}

// Why the sidecar is restarted as this turn ends, '' for no restart. A timed-out turn has its process replaced, but
// not under another chat's reply: the last reply to end does it then. Any other reason means the process is gone.
function restartReasonAtTurnEnd(service, reason, streamId) {
  const process = service.sidecarManager?.process || null;
  if (reason && reason !== 'chat.timeout') return reason;
  if (!reason && !(process && service._restartWhenIdleProcess === process)) return '';
  if (!hasOtherActiveStream(service, streamId)) {
    service._restartWhenIdleProcess = null;
    return 'chat.timeout';
  }
  if (reason) {
    service._restartWhenIdleProcess = process;
    service._emitServiceLog('INFO', 'chat.sidecar_restart_postponed', { streamId, reason });
  }
  return '';
}

function needsManagedSidecarChatReconnect(service, ownStreamId) {
  if (!service?.sidecarManager) {
    return false;
  }
  const status = typeof service.sidecarManager.getStatus === 'function'
    ? service.sidecarManager.getStatus()
    : {};
  if (String(status?.phase || '').trim() !== 'ready') {
    return true;
  }
  if (!service.sidecarManager.process) {
    return true;
  }
  // Replacing the process ends every response on it, so a stalled initialize
  // is acted on only when no other conversation is still streaming from it.
  // So is one a timed-out reply left behind, when no reply ended to restart it (restartReasonAtTurnEnd).
  if ([service._managedInitializeStalledProcess, service._restartWhenIdleProcess].includes(service.sidecarManager.process)
    && !hasOtherActiveStream(service, ownStreamId)) {
    return true;
  }
  if (service.hostMode === 'server' && service._hostedPolicyProcess !== service.sidecarManager.process) {
    return true;
  }
  return !service.sidecarClient || service.sidecarClient.connected === false;
}

async function ensureManagedSidecarReadyForChat(service, { sessionId, streamId, traceId }) {
  if (!needsManagedSidecarChatReconnect(service, streamId)) {
    return false;
  }
  if (service._autoReconnectPending) {
    service._emitServiceLog('WARN', 'chat.sidecar_preflight_reconnect_pending', {
      sessionId,
      streamId,
      traceId,
    });
    throw createReconnectError(
      'Managed sidecar reconnect is already in progress.',
      SIDECAR_TERMINAL_SUBCODES.RECONNECT_IN_PROGRESS
    );
  }
  if (typeof service._restartManagedSidecar !== 'function') {
    throw createReconnectError('Managed sidecar reconnect is unavailable.');
  }
  service._emitServiceLog('WARN', 'chat.sidecar_preflight_reconnect', {
    sessionId,
    streamId,
    traceId,
  });
  const reconnected = await service._restartManagedSidecar('chat.preflight_reconnect');
  if (!reconnected || needsManagedSidecarChatReconnect(service, streamId)) {
    throw createReconnectError('Managed sidecar is unavailable after reconnect.');
  }
  service._emitServiceLog('INFO', 'chat.sidecar_preflight_reconnected', {
    sessionId,
    streamId,
    traceId,
  });
  return true;
}

async function ensureManagedOllamaReadyForChat(
  service,
  { engineType, sessionId, streamId, traceId } = {}
) {
  if (service?.hostPorts?.posture?.ownsEngineLifecycle === false) {
    return false;
  }
  if (String(engineType || '').trim().toLowerCase() !== 'ollama') {
    return false;
  }
  const manager = service.ollamaManager;
  const ensureRunning = typeof manager?.ensureRunning === 'function'
    ? manager.ensureRunning
    : (typeof manager?.start === 'function' ? manager.start : null);
  if (!ensureRunning) {
    return false;
  }
  let result;
  try {
    result = await ensureRunning.call(manager);
  } catch (error) {
    const message = String(error?.message || error || 'Ollama start failed.');
    service._emitServiceLog('WARN', 'chat.ollama_preflight_failed', {
      sessionId,
      streamId,
      traceId,
      message,
    });
    throw createOllamaPreflightError(`Could not start Ollama before chat: ${message}`);
  }
  const ready = result?.ready === true
    || (result?.ready == null && (result?.started === true || result?.external === true));
  if (!ready) {
    const failure = result?.failure || null;
    service._emitServiceLog('WARN', 'chat.ollama_preflight_unavailable', {
      sessionId,
      streamId,
      traceId,
      started: Boolean(result?.started),
      external: Boolean(result?.external),
      reason: failure?.reason || null,
      likelyCause: failure?.likelyCause || null,
    });
    throw createOllamaPreflightError(describeOllamaFailure(failure));
  }
  service._emitServiceLog('INFO', 'chat.ollama_preflight_ready', {
    sessionId,
    streamId,
    traceId,
    started: Boolean(result?.started),
    external: Boolean(result?.external),
  });
  return true;
}

// A coordinated load, unload or engine action owns the GPU servers until it settles: a turn that
// arrives meanwhile waits for it, so its relaunch cannot bring the old model back beside the new one.
async function modelTransitionSettled(service) {
  if (!isModelTransitionActive(service)) return;
  await Promise.resolve(modelLifecycleCoordinatorFor(service).settled()).catch(() => null);
}

async function ensureManagedLlamaServerReadyForChat(
  service,
  { engineType, sessionId, streamId, traceId } = {}
) {
  if (service?.hostPorts?.posture?.ownsEngineLifecycle === false) {
    return false;
  }
  if (String(engineType || '').trim().toLowerCase() !== 'openai-compatible') {
    return false;
  }
  await modelTransitionSettled(service);
  const manager = service.options?.getLlamaServerManager?.() || null;
  const managed = service.configService?.getLocalEngines?.()?.openaiCompatible?.managed || null;
  const key = String(managed?.lastUsedTag || '').trim();
  const entry = key ? managed?.perModel?.[key] || null : null;
  if (!manager || managed?.enabled !== true || !entry || entry.engine !== 'llama-server') {
    return false;
  }
  // Only the managed model's own chats relaunch the server; a user's other
  // openai-compatible endpoint is left alone.
  const currentModel = String(service.currentModel || '').trim();
  if (currentModel && managedModelKey(currentModel) !== key) {
    return false;
  }
  let status = manager.getStatus?.() || {};
  if (status.state === 'ready' && typeof manager.settled === 'function') {
    // A launch that just reached ready may still be re-brokering its key to
    // the sidecar; the manager's chain settles only after that.
    status = (await manager.settled()) || status;
  }
  if (status.state === 'ready') {
    return true;
  }
  if (!['crashed', 'stopped', 'stopping', 'starting'].includes(status.state)) {
    return false;
  }
  if (status.state !== 'starting') {
    service._emitServiceLog('WARN', 'chat.llama_server_preflight_restart', {
      sessionId, streamId, traceId, state: status.state,
    });
  }
  let readyStatus;
  try {
    readyStatus = await manager.ensureRunning({
      modelTag: entry.tag || key,
      modelPath: entry.modelPath,
      profileId: managed.profileId,
      mtp: entry.mtp,
    });
  } catch (error) {
    readyStatus = { state: status.state, lastError: String(error?.message || error) };
  }
  if (readyStatus?.state !== 'ready') {
    const detail = refusalMessageForStatus(service, readyStatus) || readyStatus?.lastError || readyStatus?.state;
    service._emitServiceLog('WARN', 'chat.llama_server_preflight_unavailable', {
      sessionId, streamId, traceId, state: readyStatus?.state, message: detail,
    });
    throw createOllamaPreflightError(`llama-server is unavailable: ${detail}`);
  }
  service._emitServiceLog('INFO', 'chat.llama_server_preflight_ready', {
    sessionId, streamId, traceId,
  });
  return true;
}

// The NInfer sibling of the llama-server preflight (row 54): only the
// last-used NInfer artifact's own chats relaunch it, and only while no other
// model is current. Its lastUsedArtifactId and llama-server's lastUsedTag are
// mutually exclusive, so at most one of the two preflights launches.
async function ensureManagedNinferReadyForChat(
  service,
  { engineType, sessionId, streamId, traceId } = {}
) {
  if (service?.hostPorts?.posture?.ownsEngineLifecycle === false) {
    return false;
  }
  if (String(engineType || '').trim().toLowerCase() !== 'openai-compatible') {
    return false;
  }
  await modelTransitionSettled(service);
  const manager = service.options?.getNinferManager?.() || null;
  const artifactId = String(service.configService?.getLocalEngines?.()?.ninfer?.lastUsedArtifactId || '').trim();
  if (!manager || !artifactId) {
    return false;
  }
  const artifact = (service.ninferRuntime?.artifacts?.artifacts || []).find((pin) => pin.id === artifactId) || null;
  const currentModel = String(service.currentModel || '').trim();
  if (!artifact || (currentModel && currentModel !== artifact.model_id && currentModel !== artifact.id)) {
    return false;
  }
  let status = manager.getStatus?.() || {};
  if (status.state === 'ready' && typeof manager.settled === 'function') {
    status = (await manager.settled()) || status;
  }
  if (status.state === 'ready') {
    return true;
  }
  if (!['crashed', 'stopped', 'stopping', 'starting'].includes(status.state)) {
    return false;
  }
  if (status.state !== 'starting') {
    service._emitServiceLog('WARN', 'chat.ninfer_preflight_restart', {
      sessionId, streamId, traceId, state: status.state, stoppedBy: status.stoppedBy || '',
    });
  }
  let readyStatus;
  try {
    readyStatus = await manager.ensureRunning({ artifactId });
  } catch (error) {
    readyStatus = { state: status.state, lastError: String(error?.message || error) };
  }
  if (readyStatus?.state !== 'ready') {
    const detail = refusalMessageForStatus(service, readyStatus) || readyStatus?.lastError || readyStatus?.state;
    service._emitServiceLog('WARN', 'chat.ninfer_preflight_unavailable', {
      sessionId, streamId, traceId, state: readyStatus?.state, message: detail,
    });
    throw createOllamaPreflightError(`NInfer is unavailable: ${detail}`);
  }
  service._emitServiceLog('INFO', 'chat.ninfer_preflight_ready', { sessionId, streamId, traceId });
  return true;
}

// The Strata sibling (row 200 S2 step 6): only while Strata is the last-used
// managed server (the three boot targets are mutually exclusive) and its model,
// or no model, is current. A crashed or stopped server relaunches with the saved
// settings; a server still starting is awaited.
async function ensureManagedStrataReadyForChat(
  service,
  { engineType, sessionId, streamId, traceId } = {}
) {
  if (service?.hostPorts?.posture?.ownsEngineLifecycle === false) return false;
  if (String(engineType || '').trim().toLowerCase() !== 'openai-compatible') return false;
  await modelTransitionSettled(service);
  if (service.configService?.getLocalEngines?.()?.strata?.lastUsed !== true) return false;
  const manager = service.options?.getStrataManager?.() || null;
  if (!manager) return false;
  const currentModel = String(service.currentModel || '').trim();
  if (currentModel && !isStrataModel(service, currentModel)) return false;
  let status = manager.getStatus?.() || {};
  if (status.state === 'ready' && typeof manager.settled === 'function') status = (await manager.settled()) || status;
  if (status.state === 'ready') return true;
  if (!['crashed', 'stopped', 'stopping', 'starting'].includes(status.state)) return false;
  if (status.state !== 'starting') {
    service._emitServiceLog('WARN', 'chat.strata_preflight_restart', {
      sessionId, streamId, traceId, state: status.state, stoppedBy: status.stoppedBy || '',
    });
  }
  let readyStatus;
  try {
    readyStatus = await manager.ensureRunning(null);
  } catch (error) {
    readyStatus = { state: status.state, lastError: String(error?.message || error) };
  }
  if (readyStatus?.state !== 'ready') {
    const detail = refusalMessageForStatus(service, readyStatus) || readyStatus?.lastError || readyStatus?.state;
    service._emitServiceLog('WARN', 'chat.strata_preflight_unavailable', {
      sessionId, streamId, traceId, state: readyStatus?.state, message: detail,
    });
    throw createOllamaPreflightError(`Strata is unavailable: ${detail}`);
  }
  service._emitServiceLog('INFO', 'chat.strata_preflight_ready', { sessionId, streamId, traceId });
  return true;
}

function resolveReconnectReason(errorPayload) {
  const payload = errorPayload && typeof errorPayload === 'object' && !Array.isArray(errorPayload)
    ? errorPayload
    : {};
  const category = String(payload.category || '').trim().toLowerCase();
  const code = String(payload.error_code || payload.code || '').trim();
  const terminalSubcode = String(payload.terminal_subcode || '').trim().toLowerCase();
  if (PREFLIGHT_RECONNECT_TERMINAL_SUBCODES.has(terminalSubcode)) {
    return '';
  }
  if (
    category === 'process_exit'
    || terminalSubcode === SIDECAR_TERMINAL_SUBCODES.CRASH
    || code === SIDECAR_ERROR_CODES.PROCESS_EXIT
  ) {
    return 'chat.process_exit';
  }
  if (category === 'transport' || code === SIDECAR_ERROR_CODES.TRANSPORT) {
    return 'chat.transport_failure';
  }
  return '';
}

function scheduleManagedSidecarReconnectAfterFailure(
  service,
  errorPayload,
  { streamTimeout = false, visibleCompletionEmitted = false, sessionId, streamId, traceId } = {}
) {
  if (streamTimeout || visibleCompletionEmitted) {
    return '';
  }
  const reason = resolveReconnectReason(errorPayload);
  if (!reason) {
    return '';
  }
  service._emitServiceLog('WARN', 'chat.sidecar_failure_reconnect_scheduled', {
    sessionId,
    streamId,
    traceId,
    reason,
    errorCode: String(errorPayload?.error_code || ''),
    category: String(errorPayload?.category || ''),
  });
  return reason;
}

module.exports = {
  restartReasonAtTurnEnd,
  waitForManagedInitialization,
  clearManagedInitializeStall,
  markManagedInitializeStalled,
  describeOllamaFailure,
  ensureManagedEngineNotFallbackForChat,
  ensureManagedLlamaServerReadyForChat,
  ensureManagedNinferReadyForChat,
  ensureManagedStrataReadyForChat,
  ensureManagedOllamaReadyForChat,
  ensureManagedSidecarReadyForChat,
  scheduleManagedSidecarReconnectAfterFailure,
};
