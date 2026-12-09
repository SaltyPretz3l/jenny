'use strict';

// The direct start / stop / restart of a managed GPU server (the llamaServer.*,
// ninfer.* and strata.* IPCs: Tune drawer, health popover, Settings > Models)
// as a coordinated transition instead of a bare manager call.
//
// A start or restart is a full engine switch: nothing else may hold the GPU, so
// the Ollama model the primary held is evicted and a higher-ranked managed
// server is stopped first; once the server is ready the sidecar is bound to it
// with one initialize. A stop of the server the chat runs on is an unload, with
// one status push. A start or restart that ends with the server not ready while
// the chat ran on it settles the same unload, so the sidecar is not left bound
// to a dead endpoint. A server that is only the cloud primary's local subagent
// engine keeps its own, narrower path (its ready and stop re-broker themselves).

const { evictPreviousOllamaModel } = require('./backend-model-load');
const { settleUnloadedState } = require('./backend-runtime');
const { MANAGED_ENGINE_TYPE, beginModelTransition } = require('./managed-engine-load');
const { modelLifecycleCoordinatorFor } = require('./model-lifecycle-coordinator');
const { ninferServerStops, stopManagedServerOrAbort } = require('./ninfer-load-path');
const { ownsHelper } = require('./local-subagent-engine');

const KINDS = Object.freeze(['llama-server', 'ninfer', 'strata']);
const LIVE_STATES = Object.freeze(['ready', 'starting']);

function managerFor(service, kind) {
  const options = service?.options || {};
  if (kind === 'llama-server') return options.getLlamaServerManager?.() || null;
  if (kind === 'ninfer') return options.getNinferManager?.() || null;
  if (kind === 'strata') return options.getStrataManager?.() || null;
  return null;
}

// The managed servers that must be gone before `kind` launches and that its own
// manager does not stop itself: llama-server's launch gate refuses while NInfer
// or Strata is up, NInfer's while Strata is (NInfer stops llama-server, and
// Strata stops both, from inside their managers).
function higherRankedManagers(service, kind) {
  if (kind === 'llama-server') return [['strata', managerFor(service, 'strata')], ['ninfer', managerFor(service, 'ninfer')]];
  if (kind === 'ninfer') return [['strata', managerFor(service, 'strata')]];
  return [];
}

// The chat's server is gone when none of the managed servers is up (a refused start leaves the
// one the chat runs on untouched).
function noManagedServerLive(service) {
  return KINDS.every((kind) => !LIVE_STATES.includes(String(managerFor(service, kind)?.getStatus?.()?.state || '')));
}

async function switchToManagedServer(service, kind, manager, call, signal) {
  const previousEngineType = String(service.currentEngineType || '');
  const chatOnManagedServer = previousEngineType === MANAGED_ENGINE_TYPE && Boolean(String(service.currentModel || '').trim())
    && manager.getStatus?.()?.reused !== true;
  const endTransition = beginModelTransition(service);
  let result;
  let leftChatUnbound = false;
  try {
    for (const [otherKind, other] of higherRankedManagers(service, kind)) {
      if (other && ninferServerStops(other)) {
        await stopManagedServerOrAbort(service, other, otherKind, MANAGED_ENGINE_TYPE);
      }
    }
    await evictPreviousOllamaModel(service);
    result = await call(manager);
    const status = manager.getStatus?.() || {};
    // A reused (external) server and an identity restore carry no new key.
    if (status.state === 'ready' && status.identityReused !== true) {
      service._teamEngineSelection = null;
      await service._initializeManagedSidecar({
        reason: 'model_load',
        requestedModel: String(status.alias || '').trim(),
        requestedEngineType: MANAGED_ENGINE_TYPE,
      });
      if (previousEngineType !== MANAGED_ENGINE_TYPE) {
        service.configService?.updatePreferredEngineType?.(MANAGED_ENGINE_TYPE);
      }
    } else {
      // A newer request (or the backend closing) owns the state after an abort.
      leftChatUnbound = chatOnManagedServer && signal?.aborted !== true && !service._stopping && !service._disposed
        && noManagedServerLive(service);
    }
  } finally {
    endTransition();
  }
  if (leftChatUnbound) settleUnloadedState(service);
  await service.refreshStatusSnapshot?.().catch(() => null);
  return result;
}

async function stopPrimaryManagedServer(service, manager, call) {
  const endTransition = beginModelTransition(service);
  let result;
  try {
    result = await call(manager);
  } finally {
    endTransition();
  }
  const status = manager.getStatus?.() || {};
  // An unconfirmed stop may still hold the model: nothing is reported unloaded.
  if (status.state === 'stopped' && !status.lastError && status.identityRetained !== true) {
    try {
      if (service.sidecarClient && service.sidecarManager?.getStatus?.().phase === 'ready') {
        await service.sidecarClient.modelsUnload();
      }
    } catch (error) {
      service._emitServiceLog?.('WARN', 'backend.engine_stop_sidecar_unload_failed', {
        message: String(error?.message || error).slice(0, 200),
      });
    }
    settleUnloadedState(service);
  }
  return result;
}

/**
 * Runs one direct engine action under the lifecycle coordinator.
 * `call(manager)` performs the manager call and returns what the IPC answers.
 */
function runManagedEngineAction(service, {
  kind, action, call, forceDuringStream = false,
} = {}) {
  if (!KINDS.includes(kind) || !['start', 'stop', 'restart'].includes(action) || typeof call !== 'function') {
    return Promise.reject(new Error('managed_engine_action_invalid'));
  }
  const manager = managerFor(service, kind);
  if (!manager) return Promise.reject(new Error('manager_unavailable'));
  // Stopping a server that is not running (a parked failure, a crash) frees
  // nothing and disturbs nobody: it is not refused under a live response.
  const stateNow = String(manager.getStatus?.()?.state || '');
  const guarded = action !== 'stop' || [...LIVE_STATES, 'stopping'].includes(stateNow);
  return modelLifecycleCoordinatorFor(service).engineAction({ kind, action, forceDuringStream, guarded }, async (signal) => {
    // Read when the action's turn comes: a transition queued ahead may have changed all of it.
    const helper = ownsHelper(service, kind);
    const status = manager.getStatus?.() || {};
    const primary = !helper && service.currentEngineType === MANAGED_ENGINE_TYPE
      && LIVE_STATES.includes(status.state) && status.reused !== true;
    if (action === 'stop') {
      return primary ? stopPrimaryManagedServer(service, manager, call) : call(manager);
    }
    return helper ? call(manager) : switchToManagedServer(service, kind, manager, call, signal);
  });
}

module.exports = {
  runManagedEngineAction,
};
