'use strict';

// Pure startup model target resolution, canonical transition keys, and managed
// server state helpers for decoupled startup model loading (row 233).

const { inferEngineTypeFromModel } = require('./backend-service-utils');
const { managedModelKey } = require('../shell-config-engines');
const { ownsHelper } = require('./local-subagent-engine');
const { MANAGED_ENGINE_TYPE } = require('./managed-engine-load');
const { AI_ERROR_CODES } = require('./error-codes');
const { buildLoadFailure, classifyLoadFailure } = require('./load-failure-classifier');
const { liveRunOf, refusalMessageForStatus } = require('./vram-load-preflight');
const { CLOUD_ENGINE_TYPES } = require('../model-size-class');
const { throwIfAborted } = require('./model-lifecycle-coordinator');

const NON_BOOT_LOAD_ENGINES = new Set([...CLOUD_ENGINE_TYPES, 'replay', 'mock']);

function canonicalModelTransitionKey(engineType, modelName) {
  const engine = String(engineType || '').trim().toLowerCase();
  const raw = String(modelName || '').trim().replace(/:latest$/i, '');
  const model = managedModelKey(raw) || raw.toLowerCase();
  if (!model) return '';
  return `${engine}|${model}`;
}

function sameModelTag(left, right) {
  const norm = (value) => String(value || '').trim().replace(/:latest$/i, '').toLowerCase();
  return Boolean(norm(left)) && norm(left) === norm(right);
}

function primaryManagedServers(service) {
  return [
    ['strata', service?.options?.getStrataManager?.() || null],
    ['ninfer', service?.options?.getNinferManager?.() || null],
    ['llama-server', service?.options?.getLlamaServerManager?.() || null],
  ].filter(([kind, manager]) => (
    Boolean(manager) && typeof manager.getStatus === 'function' && !ownsHelper(service, kind)
  ));
}

function findManagedServerByState(service, states) {
  const allowed = new Set(Array.isArray(states) ? states : [states]);
  for (const [kind, manager] of primaryManagedServers(service)) {
    const status = manager.getStatus?.() || null;
    if (status && allowed.has(String(status.state || ''))) {
      return { kind, manager, status };
    }
  }
  return null;
}

function findFailedManagedServer(service) {
  for (const [kind, manager] of primaryManagedServers(service)) {
    const status = manager.getStatus?.() || null;
    if (
      status
      && ['stopped', 'crashed', 'failed'].includes(String(status.state || ''))
      && String(status.lastError || '').trim()
    ) {
      return { kind, manager, status };
    }
  }
  return null;
}

function hasStartingManagedServer(service) {
  return Boolean(findManagedServerByState(service, 'starting'));
}

function hasReadyManagedServer(service) {
  return Boolean(findManagedServerByState(service, 'ready'));
}

function resolvePlannedManagedModel(service, localEngines) {
  if (localEngines?.strata?.lastUsed === true && service.options?.getStrataManager?.()) {
    return String(service.strataRuntime?.getState?.()?.model?.id || 'inkling-2-mini').trim();
  }
  if (localEngines?.ninfer?.lastUsedArtifactId && service.options?.getNinferManager?.()) {
    return String(localEngines.ninfer.lastUsedArtifactId).trim();
  }
  const managed = localEngines?.openaiCompatible?.managed || null;
  const lastUsedTag = String(managed?.lastUsedTag || '').trim();
  const entryTag = lastUsedTag
    ? String(managed?.perModel?.[lastUsedTag]?.tag || lastUsedTag).trim()
    : '';
  return entryTag || String(process.env.JENNY_LLAMA_SERVER_MODEL || service.defaultModel || '').trim();
}

function resolveBootPlannedTarget(service, {
  hasLocalServerPromise = false,
  hasLocalEnginePromise = false,
  localEngines: cachedLocalEngines = undefined,
} = {}) {
  const engineType = String(
    service.currentEngineType
    || inferEngineTypeFromModel(service.currentModel || service.defaultModel)
    || 'mock'
  ).trim().toLowerCase() || 'mock';
  if (NON_BOOT_LOAD_ENGINES.has(engineType)) {
    return { enroll: false, mode: 'none', engineType, model: '', key: '' };
  }
  const active = findManagedServerByState(service, 'starting') || findManagedServerByState(service, 'ready');
  if (active) {
    const model = String(active.status.alias || service.defaultModel || '').trim();
    return {
      enroll: true,
      mode: 'managed_server',
      engineType: MANAGED_ENGINE_TYPE,
      model,
      key: canonicalModelTransitionKey(MANAGED_ENGINE_TYPE, model),
      kind: active.kind,
    };
  }
  const localEngines = cachedLocalEngines !== undefined
    ? cachedLocalEngines
    : (service.configService?.getLocalEngines?.() || null);
  const startupModelLoad = localEngines?.startupModelLoad !== false;
  if (engineType === MANAGED_ENGINE_TYPE) {
    const envAutostart = String(process.env.JENNY_LLAMA_SERVER_AUTOSTART || '').trim().toLowerCase();
    const envForcedOn = /^(1|true|yes|on)$/.test(envAutostart);
    const envForcedOff = /^(0|false|no|off)$/.test(envAutostart);
    if ((!startupModelLoad && !envForcedOn) || envForcedOff || !hasLocalServerPromise) {
      return { enroll: false, mode: 'none', engineType, model: '', key: '' };
    }
    const model = resolvePlannedManagedModel(service, localEngines);
    return {
      enroll: true,
      mode: 'managed_server',
      engineType: MANAGED_ENGINE_TYPE,
      model,
      key: canonicalModelTransitionKey(MANAGED_ENGINE_TYPE, model),
    };
  }
  if (engineType === 'ollama') {
    const preferredLocal = String(service.offlineIntelligenceService?.getPreferredLocalModel?.() || '').trim();
    const model = preferredLocal || String(service.defaultModel || '').trim();
    if (!startupModelLoad || !model) {
      return { enroll: false, mode: 'none', engineType, model: '', key: '' };
    }
    return {
      enroll: true,
      mode: 'ollama',
      engineType: 'ollama',
      model,
      key: canonicalModelTransitionKey('ollama', model),
    };
  }
  if (engineType === 'vllm') {
    const model = String(service.currentModel || service.defaultModel || '').trim();
    if (!startupModelLoad || (!model && !hasLocalEnginePromise)) {
      return { enroll: false, mode: 'none', engineType, model: '', key: '' };
    }
    return {
      enroll: true,
      mode: 'vllm',
      engineType: 'vllm',
      model,
      key: canonicalModelTransitionKey('vllm', model),
    };
  }
  return { enroll: false, mode: 'none', engineType, model: '', key: '' };
}

function raceWithAbort(promise, signal) {
  if (!promise || typeof promise.then !== 'function') {
    throwIfAborted(signal);
    return Promise.resolve(promise);
  }
  if (!signal) return promise;
  if (signal.aborted) {
    Promise.resolve(promise).catch(() => {});
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error); }
    );
  });
}

function isGpuLeased(service) {
  const admission = service.exclusiveGpuCoordinator?.getState?.();
  return Boolean(admission && admission.state && admission.state !== 'chat_resident');
}

function recordManagedServerBootFailure(service, failed, { onProgress, setModelLifecycle }) {
  const lastError = String(failed.status?.lastError || '').trim();
  const model = String(failed.status?.alias || service._modelLifecycle?.requested_model || service.defaultModel || '').trim();
  if (service._modelLifecycle?.state !== 'unavailable') {
    const refused = refusalMessageForStatus(service, failed.status);
    const live = refused ? liveRunOf(service, service.vramLoadPreflight?.getLastRefusal?.()) : null;
    setModelLifecycle(service, {
      state: 'unavailable',
      requested_model: model,
      engine: MANAGED_ENGINE_TYPE,
      status: 'Model failed to load',
      error_code: AI_ERROR_CODES.ENGINE_CONNECTION,
      failure: buildLoadFailure({
        cause: classifyLoadFailure(lastError, { timedOut: /readiness_timeout/.test(lastError) }),
        message: refused || lastError,
        engine: MANAGED_ENGINE_TYPE,
        model,
        ...(live ? { live_run: live } : {}),
      }),
    });
  }
  onProgress('model_unavailable');
  service._emitServiceLog?.('WARN', 'backend.start_model_unavailable', {
    model,
    engine: MANAGED_ENGINE_TYPE,
    message: lastError,
    errorCode: AI_ERROR_CODES.ENGINE_CONNECTION,
  });
}

module.exports = {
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
};
