'use strict';

// D7: changing the context length (-c) of the model the managed llama-server runs right now is
// one coordinated restart, not an update + refresh (a full sidecar initialize against the OLD
// server) + a second restart from the renderer. The service persists the value, then this runs
// ONE managed engine action (one stop/start, one sidecar initialize once the server is ready)
// and puts the previous value back, with the previous launch restored, when the server does not
// come up. The manager relaunches its last model with the SAVED settings (refreshedLastSpec), so
// the value written to config before the action is what the launch reads.

const { coordinatorReason } = require('./main/managed-engine-ipc');

const KIND = 'llama-server';

function readStatus(manager) {
  try { return manager?.getStatus?.() || null; } catch (_error) { return null; }
}

/**
 * Whether this update is the restart case, and how it runs: null for every other update (the
 * service's usual refresh path). `input`: { modelId, hasContextLength, contextLength,
 * source, otherRefresh, matches } where `otherRefresh` is true when a co-edited
 * field also needs the sidecar refresh and `matches(a, b)` compares model ids.
 *   restart  - run the restart after the values are persisted (the refresh is skipped)
 *   refresh  - a co-edited field still needs the usual refresh (it cannot run under a stream)
 *   refuse   - the busy reason that refuses the whole update, or ''
 *   previousContext - the saved value to put back on a rollback
 */
function planContextRestart(service, input) {
  const { modelId, hasContextLength, contextLength, source, otherRefresh, matches } = input;
  if (!hasContextLength) return null;
  let previousContext;
  try { previousContext = service.shellConfigService?.getCompactionTuning?.()?.contextLengthByModel?.[modelId] ?? null; } catch (_error) { return null; }
  previousContext ??= null;
  if ((contextLength ?? null) === previousContext) return null;
  const backend = service.backendService;
  if (typeof backend?.runManagedEngineAction !== 'function') return null;
  const manager = backend.options?.getLlamaServerManager?.() || null;
  const status = readStatus(manager);
  if (status?.state !== 'ready' || String(backend.currentEngineType || '').trim().toLowerCase() !== 'openai-compatible'
    || !matches(status.alias, modelId)) return null;
  const busy = service._runtimeBusyReason();
  if (busy === 'gpu_lease_held') return null; // parked for an image render: nothing to restart; the usual refusal
  const force = source.forceDuringStream === true;
  const restart = source.restart === true && (!busy || force);
  const refresh = !restart && otherRefresh === true;
  return { manager, restart, refresh, force, previousContext, otherRefresh: otherRefresh === true, refuse: refresh ? busy : '' };
}

async function runRestart(service, manager, force) {
  const result = await service.backendService.runManagedEngineAction({
    kind: KIND, action: 'restart', forceDuringStream: force, call: (target) => target.restart(),
  });
  return result?.state ?? readStatus(manager)?.state;
}

/**
 * Runs the restart for a plan with `restart` set; the new context is already saved. Never throws.
 * Returns the fields the update answers with: { restart: 'done' | 'pending' [, restartReason] },
 * or { status: 'rolled_back', reason, restored } when the server did not come up.
 */
async function runContextRestart(service, plan, { modelId, contextLength }) {
  const { manager, force, previousContext } = plan;
  try {
    if ((await runRestart(service, manager, force)) === 'ready') return { restart: readStatus(manager)?.reused === true ? 'pending' : 'done' };
  } catch (error) {
    const reason = coordinatorReason(error);
    // Refused before anything was touched, or replaced by the user's newer request: the value stays saved.
    if (reason) return { restart: 'pending', ...(reason === 'superseded' ? {} : { restartReason: reason }) };
  }
  // The server did not come up (or the action threw after the stop): put the old value and launch back.
  let valueRestored = false;
  try {
    service.shellConfigService.setCompactionTuning({ modelId, contextLength: previousContext ?? null });
    valueRestored = true;
  } catch (_error) { /* reported below: the value could not be written back */ }
  let restored = false;
  if (valueRestored) {
    try { restored = (await runRestart(service, manager, force)) === 'ready'; } catch (_error) { /* restored stays false */ }
  }
  service._emit('ERROR', 'model_tuning.context_restart_rolled_back', {
    modelId,
    status: restored ? 'rolled_back' : 'degraded',
    reason: valueRestored ? 'llama_server_restart_failed' : 'rollback_persistence_failed',
    requestedContextLength: contextLength,
  });
  return { status: 'rolled_back', reason: 'llama_server_restart_failed', restored };
}

// The restart's initialize carries co-edited fields to the sidecar. When the restart did not run
// (refused, replaced, a reused server), the usual refresh does; busy means the next load carries them.
async function refreshAfterPendingRestart(service, plan, restarted) {
  if (restarted?.restart !== 'pending' || plan?.otherRefresh !== true || service.disposed) return;
  try { await service._refreshOrThrow('model_tuning_transaction'); } catch (_error) { /* busy */ }
}

module.exports = { planContextRestart, refreshAfterPendingRestart, runContextRestart };
