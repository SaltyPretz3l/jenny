'use strict';

/* Row 206 C26 (D16 A): a change to one model's auto-compact ratio alone, from the Chat page's Context
 * section or from Settings. The value is saved, then set in the running sidecar's one live ratio map
 * with `context.set_auto_compact_ratio`: no re-initialize, no model reload, so it is accepted while a
 * turn runs. With no sidecar to tell, the saved value reaches it at its next initialize. A sidecar
 * that refuses the method (an older one, or a hosted one, which is not offered it) gets the saved
 * value by today's path: a re-initialize when nothing runs, otherwise at the next one. Other tuning
 * fields keep the transaction in model-tuning-service.js. */

const { API_VERSION } = require('./backend/sidecar-client');

const LIVE_RATIO_METHOD = 'context.set_auto_compact_ratio';
const LIVE_RATIO_TIMEOUT_MS = 5000;

function savedForNextRuntime(service) {
  return { status: 'applied', reason: 'saved_for_next_runtime', runtimeAcknowledged: false, state: service.getState() };
}

// -> the sidecar's answer, or null when there is no running sidecar or it refused.
async function setLive(backendService, modelId, ratio) {
  const client = backendService?.sidecarClient;
  if (!client?.process || typeof client.request !== 'function') return null;
  try {
    const result = await client.request(LIVE_RATIO_METHOD, { accept_version: API_VERSION, model: modelId, ratio }, { timeoutMs: LIVE_RATIO_TIMEOUT_MS });
    return result && result.model === modelId ? result : null;
  } catch (_error) {
    return null;
  }
}

/* `ratio` is a normalized ratio, or null to clear the model's own value. The caller has validated
 * both and holds no transaction. */
async function applyRatioLive(service, modelId, ratio) {
  const read = service._readState();
  if (!read.ok) return { status: 'rejected', reason: 'config_read_failed', state: read.state };
  service.pending = true;
  try {
    try {
      service.shellConfigService.setCompactionTuning({ modelId, ratio });
    } catch (_error) {
      service._emit('ERROR', 'model_tuning.apply_failed', { modelId, status: 'rejected', reason: 'config_write_failed' });
      return { status: 'rejected', reason: 'config_write_failed', state: service.getState() };
    }
    const hasSidecar = Boolean(service.backendService?.sidecarClient?.process);
    const live = await setLive(service.backendService, modelId, ratio);
    if (live) {
      service._emit('INFO', 'model_tuning.ratio_applied_live', { modelId, status: 'applied' });
      const effectiveRatio = Number.isFinite(live.effective_ratio) ? live.effective_ratio : null;
      return { status: 'applied', reason: 'applied_live', runtimeAcknowledged: true, effectiveRatio, state: service.getState() };
    }
    if (!hasSidecar || service.disposed || service._runtimeBusyReason()) return savedForNextRuntime(service);
    try {
      await service._refreshOrThrow('model_tuning_ratio');
      return { status: 'applied', reason: 'applied_by_refresh', runtimeAcknowledged: true, state: service.getState() };
    } catch (_error) {
      service._emit('WARN', 'model_tuning.ratio_refresh_failed', { modelId, status: 'saved', reason: 'runtime_refresh_failed' });
      return savedForNextRuntime(service);
    }
  } finally {
    service.pending = false;
  }
}

module.exports = { LIVE_RATIO_METHOD, applyRatioLive };
