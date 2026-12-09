'use strict';

// The initialize flight's progress normalisation, watchdog budgets and the
// timeout / cancellation errors it raises (split out of local-engine-status.js).

const { AI_ERROR_CODES, SIDECAR_ERROR_CODES } = require('./error-codes');
const { isModelTransitionActive } = require('./managed-engine-load');

// Inactivity watchdog budget for managed model acquisition. During Ollama's
// "verifying sha256 digest" phase the sidecar emits the status once and then
// goes silent for tens of seconds (no runtime.progress) while a multi-GB model
// is hashed. A 15s budget aborted first-run acquisition mid-verify even after
// the sidecar's own socket timeout was widened. Sized to the runtime's
// model_load_grace_seconds default (300s) so a single silent verify gap cannot
// trip the watchdog; the absolute ceiling below still bounds the whole flight.
// Callers may override via options.inactivityTimeoutMs (see normalizePositiveTimeout).
const DEFAULT_INACTIVITY_TIMEOUT_MS = 300_000;
// Absolute ceiling for the whole acquisition flight. Deliberately 15s ABOVE the
// sidecar's own _PULL_TIMEOUT (600s, sidecar/ai/engines/ollama_shared.py) so the
// sidecar always gives up first and surfaces a clean typed failure; this watchdog
// is the backstop for a sidecar that never answers at all. Keep the two in step --
// if this drops to or below 600s, Electron aborts still-running pulls.
const DEFAULT_ABSOLUTE_TIMEOUT_MS = 615_000;
const MAX_SAFE_BYTES = Number.MAX_SAFE_INTEGER;
const PROGRESS_STAGE = Object.freeze({
  model_acquiring: 1,
  model_loading: 2,
  model_ready: 3,
});

function createManagedInitializeTimeoutError(timeoutMs, kind = 'inactivity') {
  const error = new Error(
    `Managed sidecar initialization ${kind} timed out after ${timeoutMs}ms.`
  );
  error.error_code = SIDECAR_ERROR_CODES.TIMEOUT;
  error.category = 'timeout';
  error.retryable = true;
  return error;
}

function createInitializeBusyError(activeModel, requestedModel) {
  const error = new Error(
    `Model initialization is already in progress for "${activeModel || 'the active runtime'}"; `
    + `retry "${requestedModel}" after it completes.`
  );
  error.error_code = AI_ERROR_CODES.ENGINE_CONNECTION;
  error.category = 'model_busy';
  error.retryable = true;
  return error;
}

function createManagedInitializeCancellationError(reason = 'Managed sidecar initialization cancelled.') {
  const error = reason instanceof Error ? reason : new Error(String(reason || 'Initialization cancelled.'));
  error.error_code = error.error_code || SIDECAR_ERROR_CODES.ABORTED;
  error.category = error.category || 'cancelled';
  error.retryable = false;
  return error;
}

function normalizePositiveTimeout(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.max(Math.trunc(parsed), 1) : fallback;
}

function normalizeProgress(message) {
  if (!message || message.method !== 'runtime.progress') {
    return null;
  }
  const params = message.params;
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    return null;
  }
  const state = String(params.state || '').trim().toLowerCase();
  if (!PROGRESS_STAGE[state]) {
    return null;
  }
  const boundedNumber = (value, maximum) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0
      ? Math.min(parsed, maximum)
      : 0;
  };
  return {
    state,
    engine: String(params.engine || '').trim().toLowerCase().slice(0, 40),
    model: String(params.model || '').trim().slice(0, 240),
    status: String(params.status || '').trim().slice(0, 160),
    percent: boundedNumber(params.percent, 100),
    completed_bytes: Math.trunc(boundedNumber(params.completed_bytes, MAX_SAFE_BYTES)),
    total_bytes: Math.trunc(boundedNumber(params.total_bytes, MAX_SAFE_BYTES)),
  };
}

// What a backend-status push describes, so the renderer can skip work a model
// change does not need (the session list and memories reload on boot and
// reconnect only). `reason` is the initialize flight's options.reason.
const RECONNECT_REASONS = new Set(['restart', 'retry_start']);
function transitionKindForReason(reason) {
  if (reason === 'startup') return 'boot';
  if (reason === 'model_load') return 'model_change';
  return RECONNECT_REASONS.has(reason) ? 'reconnect' : 'config_refresh';
}

// `_transitionKind` stamps the pushes made while a transition runs and its terminal push: the
// first push (or flight end) with none running spends it, so a later push carries no kind.
function spendTransitionKind(service) {
  if (!service._managedInitializeFlight && !isModelTransitionActive(service)) service._transitionKind = null;
}

module.exports = {
  DEFAULT_ABSOLUTE_TIMEOUT_MS,
  DEFAULT_INACTIVITY_TIMEOUT_MS,
  MAX_SAFE_BYTES,
  PROGRESS_STAGE,
  createInitializeBusyError,
  createManagedInitializeCancellationError,
  createManagedInitializeTimeoutError,
  normalizePositiveTimeout,
  normalizeProgress,
  spendTransitionKind,
  transitionKindForReason,
};
