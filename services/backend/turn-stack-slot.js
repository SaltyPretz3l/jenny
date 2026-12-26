'use strict';

// Which of the sidecar's two model stacks a turn runs on, and what that turn reads as "the loaded
// model" (row 212).
//
// `primary` is the model the app has loaded (service.currentModel). `second` runs a ChatGPT or API-key
// chat beside it. Everything app-wide keeps reading the service; a turn that sends something
// or labels something reads `turnView`, or a cloud turn would be judged by the local model beside it.

const { API_PROVIDER_ENGINE_TYPE, forcedLocalInference } = require('./api-provider-sidecar-config');
const { inferEngineTypeFromModel } = require('./backend-service-utils');
const { localSubagentEngineApplies } = require('./local-subagent-engine');
const { agreedProtocolClient } = require('../session-runtime/inference-protocol');
const { loadedEngineIsLocal } = require('./session-lockdown-gate');

const PRIMARY_SLOT = 'primary';
const SECOND_SLOT = 'second';
// The Codex CLI runs a process of its own and stays on `primary`.
const SECOND_SLOT_ENGINES = new Set(['chatgpt', API_PROVIDER_ENGINE_TYPE]);
const ENGINES_NOT_ON_THIS_PC = new Set(['', 'mock', 'codex-cli', ...SECOND_SLOT_ENGINES]);

const engineKey = (value) => String(value || '').trim().toLowerCase();

// A local (or team) model is loaded, or the startup load of one is still running.
function primaryHoldsModel(service) {
  if (service._bootModelLoadPending === true) return true;
  return Boolean(String(service.currentModel || '').trim())
    && !ENGINES_NOT_ON_THIS_PC.has(engineKey(service.currentEngineType));
}

/** The slot a turn on `engineType` and `model` takes; `primaryBusy`: a running turn there uses another model. */
function chooseStackSlot(service, { engineType, model, primaryBusy = false }) {
  const engine = engineKey(engineType);
  if (service?.featureFlags?.two_model_streaming !== true || service.hostMode === 'server'
    || !SECOND_SLOT_ENGINES.has(engine) || !String(model || '').trim() || forcedLocalInference(service)
    // Row 179: local helpers under a cloud chat need that cloud model on `primary`.
    || localSubagentEngineApplies(service, engine)) return PRIMARY_SLOT;
  return primaryBusy || primaryHoldsModel(service) ? SECOND_SLOT : PRIMARY_SLOT;
}

/** The engine of a chat's own model: the catalog's, else the one its id names. */
function engineOfModel(service, model) {
  return engineKey(service?._modelEngineHints?.get?.(model)) || engineKey(inferEngineTypeFromModel(model));
}

/**
 * The service as a turn on another model sees it. For reading only: a write stays on the view, and
 * state kept per service (WeakMaps) is not found through it, so never pass it on as the service.
 */
function createTurnView(service, { engineType, model }) {
  const own = {
    currentEngineType: engineKey(engineType), currentModel: String(model || '').trim(), currentStatus: null,
    _teamEngineSelection: null, _managedPendingModel: '', _lastEngineFallback: null, reasoningEffortSupport: '',
    _deferEngineBindForInit: false, _deferEngineProbeForInit: false,
  };
  return Object.assign(Object.create(service), own);
}

function streamOf(service, streamId) {
  const streams = service?.activeStreams;
  return typeof streams?.get === 'function' ? streams.get(streamId) : null;
}

/** What the turn behind `streamId` reads the loaded model from: its view on `second`, else the service. */
function turnView(service, streamId) {
  return streamOf(service, streamId)?.turnView || service;
}

/** The client a turn's protocol checks read; `turnService` is its view (or the service itself). */
function turnProtocolClient(service, turnService) {
  return turnService === service ? service?.sidecarClient : agreedProtocolClient(service.sidecarClient);
}

/** Running turns that use the engine on this PC: all but `second`'s, and but `excludedStreamId`. */
function countPrimaryStreams(activeStreams, excludedStreamId = '') {
  if (!activeStreams || typeof activeStreams.size !== 'number') return 0;
  if (typeof activeStreams.keys !== 'function') return activeStreams.size;
  const excluded = String(excludedStreamId || '');
  let count = 0;
  for (const streamId of activeStreams.keys()) {
    if (excluded && String(streamId) === excluded) continue;
    if (streamOf({ activeStreams }, streamId)?.stackSlot !== SECOND_SLOT) count += 1;
  }
  return count;
}

/** Stops every running reply (or only `onlyStreamId`) whose own model does not run on this PC; answers how many. */
function cancelCloudReplies(service, onlyStreamId = '') {
  let cancelled = 0;
  for (const streamId of onlyStreamId ? [onlyStreamId] : [...(service?.activeStreams?.keys?.() || [])]) {
    const view = turnView(service, streamId);
    if (!engineKey(view.currentEngineType) || loadedEngineIsLocal(view)) continue;
    if (service.cancelChatStream?.(streamId) === true) cancelled += 1;
  }
  return cancelled;
}

module.exports = {
  SECOND_SLOT, cancelCloudReplies, chooseStackSlot, countPrimaryStreams, createTurnView, engineOfModel, turnProtocolClient, turnView,
};
