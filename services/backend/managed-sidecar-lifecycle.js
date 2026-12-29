const { HOST_ERROR_CODES, TOOL_ERROR_CODES } = require('./error-codes');
const { SidecarClient } = require('./sidecar-client');
const { REQUESTED_CHAT_WORKSPACE_CAPABILITIES } = require('./chat-workspace-capabilities');
const { buildRequestedSubagentControlCapabilities } = require('./subagent-control-capabilities');
const { liveTeamSelection } = require('./team-engine-models');
const { isModelTransitionActive } = require('./managed-engine-load');
const {
  handleMonitorNotification,
} = require('./monitor-event-service');
const {
  inferEngineTypeFromModel,
  normalizeModelCapabilities,
  getManagedReasoningEffortSupport,
} = require('./backend-service-utils');
const {
  buildManagedSidecarConfig,
  buildManagedSidecarSecrets,
  getConfiguredToolsWorkspaceRoot,
} = require('./managed-sidecar-config');
const {
  buildManagedStatusSnapshot,
  normalizeToolsStatus,
  toolsAvailableFromStatus,
  normalizeLocalRuntime,
  deriveActiveModelCapabilitiesFromLocalRuntime,
} = require('./managed-sidecar-status');

function detachSidecarClientErrorListener(service, client = service.sidecarClient) {
  if (!client) {
    service._sidecarClientErrorListener = null;
    service._sidecarClientLateNotificationListener = null;
    service._sidecarClientMonitorNotificationListener = null;
    return;
  }
  if (service._sidecarClientErrorListener) {
    if (typeof client.off === 'function') {
      client.off('error', service._sidecarClientErrorListener);
    } else if (typeof client.removeListener === 'function') {
      client.removeListener('error', service._sidecarClientErrorListener);
    }
  }
  if (service._sidecarClientLateNotificationListener) {
    if (typeof client.off === 'function') {
      client.off('late-notification', service._sidecarClientLateNotificationListener);
    } else if (typeof client.removeListener === 'function') {
      client.removeListener('late-notification', service._sidecarClientLateNotificationListener);
    }
  }
  if (service._sidecarClientMonitorNotificationListener) {
    if (typeof client.off === 'function') {
      client.off('notification', service._sidecarClientMonitorNotificationListener);
    } else if (typeof client.removeListener === 'function') {
      client.removeListener('notification', service._sidecarClientMonitorNotificationListener);
    }
  }
}

function disposeSidecarClient(service) {
  if (!service.sidecarClient) {
    service._sidecarClientErrorListener = null;
    service._sidecarClientLateNotificationListener = null;
    service._sidecarClientMonitorNotificationListener = null;
    return;
  }
  const client = service.sidecarClient;
  detachSidecarClientErrorListener(service, client);
  service.sidecarClient = null;
  service._managedInitializedProcess = null;
  service._sidecarClientErrorListener = null;
  service._sidecarClientLateNotificationListener = null;
  service._sidecarClientMonitorNotificationListener = null;
  try { service.subagentControl?.invalidateAll?.('sidecar_disposed'); } catch (_) { /* best effort */ }
  client.dispose();
}

function createSidecarClient(service) {
  const client = new SidecarClient();
  const errorListener = (error) => {
    service._emitServiceLog('ERROR', 'sidecar.client_error', {
      message: String(error && error.message || error),
    });
    try { service.subagentControl?.markAllUncertain?.('sidecar_error'); } catch (_) { /* best effort */ }
  };
  const lateNotificationListener = (message) => {
    if (typeof service._recordLateSidecarEvent === 'function') {
      service._recordLateSidecarEvent(message);
    }
  };
  const monitorNotificationListener = (message) => {
    if (message && message.method === 'monitor.event') {
      handleMonitorNotification(service, message);
    }
    if (message && message.method === 'runtime.load_failure') {
      require('./local-engine-status').applyRuntimeLoadFailure(service, message);
    }
  };
  service._sidecarClientErrorListener = errorListener;
  service._sidecarClientLateNotificationListener = lateNotificationListener;
  service._sidecarClientMonitorNotificationListener = monitorNotificationListener;
  client.on('error', errorListener);
  client.on('late-notification', lateNotificationListener);
  client.on('notification', monitorNotificationListener);
  return client;
}

function ensureSidecarClientAttached(service) {
  if (!service.sidecarClient) {
    service.sidecarClient = createSidecarClient(service);
  }
  if (!service.sidecarManager.process) {
    throw new Error('Managed sidecar process is unavailable.');
  }
  const needsAttach =
    service.sidecarClient.process !== service.sidecarManager.process
    || service.sidecarClient.connected !== true;
  if (needsAttach) {
    service.sidecarClient.attachProcess(service.sidecarManager.process);
    try { service.subagentControl?.handleProcessChanged?.(service.sidecarManager.process); } catch (_) { /* best effort */ }
  }
}

async function initializeManagedSidecar(
  service,
  { signal = null, timeoutMs = null, onProgress = null, applyResult = true } = {}
) {
  ensureSidecarClientAttached(service);
  const initializingProcess = service.sidecarManager.process;
  if (service.hostMode === 'server') service._hostedPolicyProcess = null;
  const desktopSandboxEnabled = service.configService?.getState?.()?.commandSandbox?.enabled === true;
  service._desktopPolicyProcess = null;
  const config = buildManagedSidecarConfig(service);
  // The endpoint the sidecar holds, for assertForceLocalServes; unknown while a change of it is unanswered.
  if (service._managedApiUrl !== config.api_url) service._managedApiUrl = '';
  const payload = await service.sidecarClient.initialize({
    config,
    secrets: buildManagedSidecarSecrets(service),
    clientVersion: service.appVersion,
    chatWorkspaceCapabilities: REQUESTED_CHAT_WORKSPACE_CAPABILITIES,
    ...(service.hostMode === 'server'
      ? {}
      : { subagentControlCapabilities: buildRequestedSubagentControlCapabilities(service.featureFlags) }),
  }, {
    signal,
    timeoutMs,
    onProgress,
  });
  service._managedApiUrl = config.api_url || '';
  service._managedWorkspaceRoot = config.tools_workspace_root; // a root changed during a reply reaches it later
  if (service.hostMode === 'server') {
    const expectedVersion = Number(
      service.options?.hostExecutionPolicyVersion ?? service.hostExecutionPolicyVersion ?? 1
    );
    const worker = service.hostExecutionBroker || service.options?.hostExecutionBroker || null;
    const workerAvailable = worker?.status?.().available === true;
    if (signal?.aborted || !initializingProcess || service.sidecarManager.process !== initializingProcess
      || payload?.host_execution_policy_version !== expectedVersion
      || (expectedVersion === 2
        && (!workerAvailable || payload?.host_execution_worker_enabled !== true))) {
      service._emitServiceLog('ERROR', 'backend.host_execution_policy_missing', { expectedVersion });
      const error = new Error('Hosted sidecar execution policy is unavailable.');
      Object.assign(error, { error_code: HOST_ERROR_CODES.INVALID, category: 'policy', retryable: false });
      throw error;
    }
    if (payload.active_engine !== service.options?.modelEndpoint?.engine) {
      service._emitServiceLog('ERROR', 'backend.host_engine_mismatch', {});
      const error = new Error('Configured hosted model endpoint is unavailable.');
      Object.assign(error, { error_code: HOST_ERROR_CODES.UNAVAILABLE, category: 'engine', retryable: true });
      throw error;
    }
    service._hostedPolicyProcess = initializingProcess;
  }
  if (desktopSandboxEnabled) {
    if (signal?.aborted || !initializingProcess || service.sidecarManager.process !== initializingProcess
      || payload?.desktop_execution_policy_version !== 1) {
      throw Object.assign(new Error('Desktop sandbox policy acknowledgement missing.'), {
        error_code: TOOL_ERROR_CODES.POLICY_DENIED, reason: 'sandbox_policy_unacknowledged', retryable: false,
      });
    }
    service._desktopPolicyProcess = initializingProcess;
  }
  if (!signal?.aborted && service.sidecarManager.process === initializingProcess) {
    const recovered = await service.sessionRuntime?.reconcileMutationPreparations?.();
    if (recovered?.interrupted || recovered?.confirmed || recovered?.blocked) {
      service._emitServiceLog('INFO', 'session_runtime.mutation_preparation_recovery', recovered);
    }
    void service.sessionRuntime?.recoverPausedCancellations?.().then(result => {
      if (result.requested) service._emitServiceLog('INFO', 'session_runtime.paused_cancellation_recovery', result);
    }).catch(() => service._emitServiceLog('ERROR', 'session_runtime.paused_cancellation_recovery_failed', {}));
    // Row 186: stored approval requests are swept once a sidecar can prove a paused turn's cleanup.
    if (service.parkedDecisions) void require('./parked-approval-service').requestParkedSweep(service);
    // A project delete whose memory archive was never answered is finished now
    // that a sidecar can answer (project-delete-operation.js).
    void Promise.resolve(service.projectApplicationService?.reconcilePendingProjectDeletes?.()).then(result => {
      if (result?.settled || result?.discarded || result?.pending) {
        service._emitServiceLog('INFO', 'projects.delete_memory_archive_recovery', result);
      }
    }).catch(() => service._emitServiceLog('ERROR', 'projects.delete_memory_archive_recovery_failed', {}));
  }
  return applyResult ? applyManagedInitializePayload(service, payload) : payload;
}

function applyManagedInitializePayload(service, payload = {}) {
  const requestedEngineType = String(
    service.currentEngineType
    || inferEngineTypeFromModel(service.currentModel || service.defaultModel)
    || 'mock'
  );
  const requestedModel = String(service._managedPendingModel || service.currentModel || '').trim();
  const defaultModel = String(service.defaultModel || '').trim();
  const payloadEngine = String(payload.active_engine || '').trim() || requestedEngineType || 'mock';
  // A team model runs as the team's own id: the backend keeps the listed `team/...` id, so the next turn does not reload.
  const teamSelection = liveTeamSelection(service);
  const asListed = (model) => (teamSelection && model === teamSelection.modelId ? teamSelection.id : model);
  const payloadModel = String(payload.active_model || '').trim();
  const listedModel = asListed(payloadModel);
  const startupVllmFallbackToOllama =
    (!requestedModel || requestedModel === defaultModel)
    && payloadEngine === 'mock'
    && requestedEngineType === 'vllm';
  const ignoreStartupMockFallback =
    !requestedModel
    && payloadEngine === 'mock'
    && requestedEngineType !== 'mock'
    && !startupVllmFallbackToOllama;
  const effectiveEngine = String(
    startupVllmFallbackToOllama
      ? 'ollama'
      : ignoreStartupMockFallback
        ? requestedEngineType
        : payloadEngine || requestedEngineType || 'mock'
  ).trim().toLowerCase() || 'mock';
  const providerCapabilities =
    payload.provider_capabilities && typeof payload.provider_capabilities === 'object'
      ? payload.provider_capabilities
      : {};
  const providerCapabilityProfiles = Array.isArray(payload.provider_capability_profiles)
    ? payload.provider_capability_profiles
    : [];
  const activeModelCapabilities = normalizeModelCapabilities(
    payload.active_model_capabilities
    || deriveActiveModelCapabilitiesFromLocalRuntime(payload.local_runtime)
  );
  const activeModelReasoningSupport = String(
    payload.active_model_reasoning_support
    || getManagedReasoningEffortSupport(effectiveEngine, providerCapabilities, {
      activeModelCapabilities,
      modelId: (ignoreStartupMockFallback || startupVllmFallbackToOllama) ? '' : payloadModel,
      localRuntime: payload.local_runtime,
    })
  ).trim().toLowerCase() || 'unsupported';
  const toolsStatus = normalizeToolsStatus(payload.tools_status, payload.tools_available || []);
  const toolsAvailable = toolsAvailableFromStatus(toolsStatus, payload.tools_available || []);
  const clearedContext = {
    native_context_length: null,
    configured_context_length: null,
    effective_context_length: null,
  };
  const contextMetadata =
    (ignoreStartupMockFallback || startupVllmFallbackToOllama)
      ? clearedContext
      : {
        native_context_length: payload.native_context_length,
        configured_context_length: payload.configured_context_length,
        effective_context_length: payload.effective_context_length,
      };
  const localRuntime = normalizeLocalRuntime(payload.local_runtime, {
    engine: effectiveEngine,
    model: (ignoreStartupMockFallback || startupVllmFallbackToOllama) ? '' : listedModel,
    modelLoaded: (ignoreStartupMockFallback || startupVllmFallbackToOllama) ? false : Boolean(payloadModel),
    activeModelCapabilities,
    activeModelReasoningSupport,
    engineFallback: payload.engine_fallback || null,
    context: contextMetadata,
    templateDiagnostics: payload.template_diagnostics || null,
  });

  service._lastEngineFallback = localRuntime.fallback.active === true
    ? {
      requested_engine: localRuntime.fallback.requested_engine,
      reason: localRuntime.fallback.reason,
    }
    : null;
  service.reasoningEffortSupport = localRuntime.reasoning.support || activeModelReasoningSupport;
  service.currentEngineType = String(localRuntime.engine?.type || effectiveEngine).trim().toLowerCase() || effectiveEngine;
  service.currentModel = (ignoreStartupMockFallback || startupVllmFallbackToOllama)
    ? ''
    : asListed(String(localRuntime.model?.id || listedModel || '').trim());

  service.currentStatus = buildManagedStatusSnapshot(service, {
    engine: effectiveEngine,
    model: (ignoreStartupMockFallback || startupVllmFallbackToOllama) ? '' : listedModel,
    model_loaded: (ignoreStartupMockFallback || startupVllmFallbackToOllama) ? false : Boolean(payloadModel),
    provider_capabilities: providerCapabilities,
    provider_capability_profiles: providerCapabilityProfiles,
    local_runtime: localRuntime,
    active_model_capabilities: activeModelCapabilities,
    tools_status: toolsStatus,
    tools_available: toolsAvailable,
    memory: payload.memory || {},
    mcp_servers_connected: payload.mcp_servers_connected,
    mcp_servers_failed: payload.mcp_servers_failed,
    mcp_servers: payload.mcp_servers,
    mcp_server_cooldowns: payload.mcp_server_cooldowns,
    schema_versions: payload.schema_versions,
    hosted_files: payload.hosted_files, // team host file tools (row 123): absent on every other host
  });
  return payload;
}

async function restartManagedSidecar(service, reason) {
  service._emitServiceLog('INFO', 'sidecar.restart_requested', { reason });
  try {
    service.currentStatus = null;
    // The respawned process reads 'ready' only once it is initialized.
    service._managedInitializedProcess = null;
    service._modelLifecycle = {
      ...(service._modelLifecycle || {}),
      state: 'unloaded',
      status: 'Sidecar restarting',
      percent: 0,
      completed_bytes: 0,
      total_bytes: 0,
      error_code: '',
      ready_at: null,
    };
    const status = await service.sidecarManager.retryStart();
    if (String(status?.phase || '').trim() !== 'ready') {
      throw new Error(`Managed sidecar restart did not reach ready phase: ${String(status?.phase || 'unknown')}`);
    }
    await service._initializeManagedSidecar({ reason: 'restart' });
    await service.refreshStatusSnapshot().catch(() => null);
    return true;
  } catch (error) {
    service._emitServiceLog('ERROR', 'sidecar.restart_failed', {
      reason,
      message: String(error && error.message || error),
    });
    return false;
  }
}

async function refreshManagedConfig(service, reason = 'config_updated', {
  requestedEngineType = '',
  // Callers that block a user gesture on the refresh (sign-out reconfiguration)
  // need a tighter bound than the flight defaults (300s / 615s).
  // normalizePositiveTimeout in local-engine-status.js validates them; null
  // means "keep the default", so they are only forwarded when set.
  inactivityTimeoutMs = null,
  absoluteTimeoutMs = null,
} = {}) {
  if (!service.sidecarClient || !service.sidecarManager.process) {
    return null;
  }
  // A refresh already running may have read its config before the mode changed, and an equal one only joins it.
  if (reason === 'force_local_changed' && service._managedInitializeFlight?.configRefresh === true) {
    await service._managedInitializeFlight.promise.catch(() => null);
  }
  if (String(reason).startsWith('workspace_root_') && service.activeStreams?.size > 0) {
    service._emitServiceLog('INFO', 'sidecar.config_refresh_deferred', {
      reason,
      activeStreams: service.activeStreams.size,
      scope: 'request_execution_context',
    });
    return null;
  }
  // While a privileged workload holds the GPU lease the chat engine is parked
  // (chat-gpu-handoff.js): a stack rebuild now would bind a key-less or dead
  // endpoint under the turn that is waiting to resume on the parked one.
  const admission = service.exclusiveGpuCoordinator?.getState?.();
  if (admission && admission.state !== 'chat_resident') {
    // Remembered, not dropped: the handoff replays one refresh after release.
    service.deferredConfigRefreshReason = String(reason);
    service._emitServiceLog('INFO', 'sidecar.config_refresh_deferred', {
      reason,
      activeStreams: service.activeStreams?.size || 0,
      scope: 'gpu_lease_held',
    });
    return null;
  }
  // Row 233 Wave 3B: coalesce settings refreshes arriving during a model load
  // or boot transition so Saves resolve at once and apply once on settle.
  const activeLoadFlight = service._managedInitializeFlight
    && service._managedInitializeFlight.configRefresh !== true;
  if (activeLoadFlight || isModelTransitionActive(service) || service._bootModelLoadPending === true) {
    const prev = service._deferredConfigRefreshWhileLoading;
    const normalizedReason = String(reason || 'config_updated');
    const featureSettingsOnly = (prev ? prev.featureSettingsOnly === true : true)
      && normalizedReason === 'feature_settings_updated';
    service._deferredConfigRefreshWhileLoading = {
      reason: featureSettingsOnly
        ? normalizedReason
        : (normalizedReason === 'feature_settings_updated' && prev?.reason ? prev.reason : normalizedReason),
      requestedEngineType: String(requestedEngineType || prev?.requestedEngineType || ''),
      inactivityTimeoutMs: inactivityTimeoutMs ?? prev?.inactivityTimeoutMs,
      absoluteTimeoutMs: absoluteTimeoutMs ?? prev?.absoluteTimeoutMs,
      featureSettingsRevision: Math.max(
        Number(service._featureSettingsRevision) || 0,
        Number(prev?.featureSettingsRevision) || 0
      ),
      featureSettingsOnly,
    };
    service._emitServiceLog('INFO', 'sidecar.config_refresh_deferred', {
      reason,
      activeStreams: service.activeStreams?.size || 0,
      scope: 'model_loading',
    });
    return null;
  }
  service._emitServiceLog('INFO', 'sidecar.config_refresh_requested', { reason });
  // Snapshot state before the RPC so we can roll back on failure.
  const prevModel = service.currentModel;
  const prevEngineType = service.currentEngineType;
  const prevReasoningSupport = service.reasoningEffortSupport;
  const prevStatus = service.currentStatus;
  const prevEngineFallback = service._lastEngineFallback;
  const prevPendingModel = service._managedPendingModel;
  const prevModelLifecycle = service._modelLifecycle;
  const prevStartupIdleByChoice = service._startupIdleByChoice;
  const refreshProcess = service.sidecarManager?.process || null;
  try {
    const payload = await service._initializeManagedSidecar({
      reason,
      // Re-target the refresh (e.g. recovering from a mock fallback once
      // chatgpt credentials arrive) instead of re-initializing the fallback.
      ...(requestedEngineType ? { requestedEngineType } : {}),
      ...(inactivityTimeoutMs != null ? { inactivityTimeoutMs } : {}),
      ...(absoluteTimeoutMs != null ? { absoluteTimeoutMs } : {}),
    });
    await service.refreshStatusSnapshot().catch(() => null);
    service._emitServiceLog('INFO', 'sidecar.config_refresh_completed', {
      reason,
      toolsWorkspaceRoot: getConfiguredToolsWorkspaceRoot(service) || '',
    });
    return payload;
  } catch (error) {
    // A restart (or exit) replaced the process while this refresh was pending:
    // the snapshot describes a process that is gone, so neither restore nor
    // publish it. Whoever replaced the process owns the state now.
    if (refreshProcess && service.sidecarManager?.process !== refreshProcess) {
      service._emitServiceLog('WARN', 'sidecar.config_refresh_failed', {
        reason,
        message: String(error && error.message || error),
        superseded: true,
      });
      throw error;
    }
    // Restore previous state so a failed refresh does not leave the
    // service in a half-applied configuration.
    service.currentModel = prevModel;
    service.currentEngineType = prevEngineType;
    service.reasoningEffortSupport = prevReasoningSupport;
    service.currentStatus = prevStatus;
    service._lastEngineFallback = prevEngineFallback;
    service._managedPendingModel = prevPendingModel;
    service._modelLifecycle = prevModelLifecycle;
    service._startupIdleByChoice = prevStartupIdleByChoice;
    service._emitServiceLog('ERROR', 'sidecar.config_refresh_failed', {
      reason,
      message: String(error && error.message || error),
    });
    // The failed initialize already pushed its own status (model_unavailable).
    // Push the restored one, or the renderer keeps showing the failure while
    // turns run on the model that never went away (dogfood HB-033). Lazy
    // require: local-engine-status.js requires this module.
    if (!service._disposed && !service._stopping && typeof service.emit === 'function') {
      service.emit('backend-status', require('./local-engine-status').buildObservedBackendStatus(service));
    }
    throw error;
  }
}

function flushDeferredConfigRefreshWhileLoading(service) {
  const pending = service?._deferredConfigRefreshWhileLoading;
  if (!pending || service._disposed || service._stopping) return;
  const activeLoadFlight = service._managedInitializeFlight
    && service._managedInitializeFlight.configRefresh !== true;
  if (activeLoadFlight || isModelTransitionActive(service) || service._bootModelLoadPending === true) {
    return;
  }
  service._deferredConfigRefreshWhileLoading = null;
  if (!service.sidecarClient || !service.sidecarManager?.process) return;
  if (
    pending.featureSettingsOnly === true
    && pending.featureSettingsRevision > 0
    && Number(service._publishedFeatureSettingsRevision) >= pending.featureSettingsRevision
  ) {
    service._emitServiceLog?.('INFO', 'sidecar.config_refresh_coalesced_already_published', {
      reason: pending.reason,
      revision: pending.featureSettingsRevision,
    });
    return;
  }
  const run = typeof service.refreshManagedConfig === 'function'
    ? () => service.refreshManagedConfig(pending.reason, {
      ...(pending.requestedEngineType ? { requestedEngineType: pending.requestedEngineType } : {}),
      ...(pending.inactivityTimeoutMs != null ? { inactivityTimeoutMs: pending.inactivityTimeoutMs } : {}),
      ...(pending.absoluteTimeoutMs != null ? { absoluteTimeoutMs: pending.absoluteTimeoutMs } : {}),
    })
    : () => refreshManagedConfig(service, pending.reason, {
      requestedEngineType: pending.requestedEngineType,
      inactivityTimeoutMs: pending.inactivityTimeoutMs,
      absoluteTimeoutMs: pending.absoluteTimeoutMs,
    });
  // The Save that queued this already resolved as a deferred success, so this
  // WARN is what ties a failed apply back to it; the renderer shows it as a
  // toast. refreshManagedConfig has already logged the failure and restored the
  // status. A sidecar that was replaced meanwhile starts from the saved config,
  // so that case is not a failure of the save.
  const flushProcess = service.sidecarManager.process;
  Promise.resolve().then(run).catch((error) => {
    if (service._disposed || service._stopping) return;
    if (service.sidecarManager?.process !== flushProcess) {
      service._emitServiceLog?.('INFO', 'sidecar.deferred_config_refresh_superseded', {
        reason: pending.reason,
      });
      return;
    }
    service._emitServiceLog?.('WARN', 'sidecar.deferred_config_refresh_failed', {
      reason: pending.reason,
      requestedEngineType: pending.requestedEngineType || '',
      message: String(error?.message || error),
    });
  });
}

module.exports = {
  createSidecarClient,
  disposeSidecarClient,
  ensureSidecarClientAttached,
  flushDeferredConfigRefreshWhileLoading,
  getConfiguredToolsWorkspaceRoot,
  buildManagedSidecarConfig,
  buildManagedSidecarSecrets,
  initializeManagedSidecar,
  applyManagedInitializePayload,
  buildManagedStatusSnapshot,
  restartManagedSidecar,
  refreshManagedConfig,
};
