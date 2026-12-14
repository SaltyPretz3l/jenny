'use strict';

// Electron-owned "last authoritative context usage" seed.
//
// The composer context ring reads from an in-memory renderer store that is
// written only when a turn reaches its terminal `chat.done`. On a cold reopen
// that store is empty, so a long conversation falls back to the client-side
// chars/4 estimate measured against the FULL context window — visibly too low
// on both the numerator and the denominator until the next turn completes.
//
// Electron therefore persists a bounded projection of the last authoritative
// reading on the session record as `context_usage`:
//
//   {
//     version: 1,
//     used_tokens: authoritative context occupancy at the end of the turn,
//     context_window: the engine's effective window for that turn,
//     compact_threshold_tokens: the auto-compact denominator (0 when unknown),
//     model: the model that produced the reading,
//     usage_source: 'provider' | 'estimate',
//     updated_at: ISO timestamp,
//     calibration?: {   // optional; only a full-prompt engine's reading
//       provider_tokens, estimate_tokens: positive integers (the provider's
//         whole-prompt count and the sidecar's unscaled estimate of the SAME
//         request),
//       engine, model, estimator: the labels the sidecar compares before
//         trusting the ratio,
//     },
//   }
//
// `tool_trim_mark` (row 230, optional) is the cold-chat trim mark: the sidecar stubs every
// tool result up to and including the one with this call id, and moves the mark forward
// when a chat comes back after its provider cache has gone cold. It rides back on the next
// chat.send with `idle_seconds` (now minus `updated_at`, the last turn's end), and alone on
// context.preview. Like calibration it is dropped with the record when history is rewritten.
//
// `calibration` is the other field Electron sends BACK: the next chat.send and
// context.preview carry it as `context_calibration` so the sidecar can count in
// the provider's units (row 66). It is optional and the record stays version 1,
// so every stored seed keeps loading; an invalid one is dropped on its own and
// never takes the meter seed with it.
//
// Consumption contract (renderer/shell/renderer-shell-context-ring.js
// `getContextMeterOptions`): the record seeds ONLY the two continuity inputs
// of the fallback estimate — the numerator floor and the auto-compact
// denominator, the latter only while the record's model still matches the
// active one. It is never promoted to an authoritative stored record, so it
// cannot suppress the fallback estimate or outlive the first real reading of
// the reopened session.
//
// A TERMINAL reading is the authoritative one. A mid-turn `context.usage` snapshot is stored only
// as the fallback for a turn that ended with no chat.done usage (live-context-usage.js), marked
// `reading_source: 'mid_turn'`; renderer estimates are not authoritative at all.
//
// The record describes a history that no longer exists once that history is
// rewritten, so the store drops it on truncate / edit-and-resend and on a full
// message replacement (electron-session-store.js). A branched session is built
// from an explicit field allowlist, so it never inherits one.

const SESSION_CONTEXT_USAGE_VERSION = 1;
const CONTEXT_USAGE_SOURCES = new Set(['provider', 'estimate']);
// The one accepted `reading_source`: a record written from the latest mid-turn reading (F5).
const MID_TURN_READING_SOURCE = 'mid_turn';
const CONTEXT_USAGE_MODEL_MAX_CHARS = 200;
const CONTEXT_USAGE_UPDATED_AT_MAX_CHARS = 64;
const CALIBRATION_LABEL_MAX_CHARS = 200;
const TOOL_TRIM_MARK_MAX_CHARS = 128;
const MAX_IDLE_SECONDS = 30 * 24 * 60 * 60;

function positiveInteger(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return Math.floor(numeric);
}

function strictPositiveInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function calibrationLabel(value) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  return text.length > 0 && text.length <= CALIBRATION_LABEL_MAX_CHARS ? text : '';
}

// Built key-by-key; null for anything that is not a complete, valid reading.
function normalizeContextCalibration(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const providerTokens = strictPositiveInteger(input.provider_tokens);
  const estimateTokens = strictPositiveInteger(input.estimate_tokens);
  const engine = calibrationLabel(input.engine);
  const model = calibrationLabel(input.model);
  const estimator = calibrationLabel(input.estimator);
  if (!providerTokens || !estimateTokens || !engine || !model || !estimator) return null;
  return {
    provider_tokens: providerTokens,
    estimate_tokens: estimateTokens,
    engine,
    model,
    estimator,
  };
}

// A tool call id: 1-128 characters with no whitespace or control characters, else ''.
function normalizeToolTrimMark(value) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (!text || text.length > TOOL_TRIM_MARK_MAX_CHARS) return '';
  // eslint-disable-next-line no-control-regex -- refusing control characters is the point.
  return /^[^\s\u0000-\u001f\u007f]+$/u.test(text) ? text : '';
}

// Fails closed to null: an omitted, malformed, negative, fractional, or
// wrong-version record is simply "no seed", never a startup crash and never a
// half-populated row on disk.
function normalizeSessionContextUsage(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  if (Number(input.version) !== SESSION_CONTEXT_USAGE_VERSION) return null;
  const usedTokens = positiveInteger(input.used_tokens);
  if (usedTokens <= 0) return null;
  const contextWindow = positiveInteger(input.context_window);
  // A compaction point past the window is a unit slip (gate 2026-12-12: 33,848 and 35,187 stored
  // against 32,768): keep the ring's line on the window, never beyond it.
  const compactThresholdTokens = contextWindow > 0
    ? Math.min(positiveInteger(input.compact_threshold_tokens), contextWindow)
    : positiveInteger(input.compact_threshold_tokens);
  // A reading with no denominator at all cannot seed a ring.
  if (contextWindow <= 0 && compactThresholdTokens <= 0) return null;
  const usageSource = String(input.usage_source || '').trim();
  if (!CONTEXT_USAGE_SOURCES.has(usageSource)) return null;
  const calibration = normalizeContextCalibration(input.calibration);
  const toolTrimMark = normalizeToolTrimMark(input.tool_trim_mark);
  const midTurn = input.reading_source === MID_TURN_READING_SOURCE;
  return {
    version: SESSION_CONTEXT_USAGE_VERSION,
    used_tokens: usedTokens,
    context_window: contextWindow,
    compact_threshold_tokens: compactThresholdTokens,
    model: String(input.model || '').trim().slice(0, CONTEXT_USAGE_MODEL_MAX_CHARS),
    usage_source: usageSource,
    updated_at: String(input.updated_at || '').trim().slice(0, CONTEXT_USAGE_UPDATED_AT_MAX_CHARS),
    ...(calibration ? { calibration } : {}),
    ...(toolTrimMark ? { tool_trim_mark: toolTrimMark } : {}),
    ...(midTurn ? { reading_source: MID_TURN_READING_SOURCE } : {}),
  };
}

// Terminal `chat.done` usage (already through rebuildChatDoneUsage) -> record.
// Built key-by-key; the usage object is never spread into the persisted row.
// Returns null for any usage block that is not authoritative enough to seed a
// ring, so the caller has one truthiness check rather than a policy of its own.
function buildSessionContextUsageRecord(usage, { updatedAt = null } = {}) {
  const source = usage && typeof usage === 'object' && !Array.isArray(usage) ? usage : null;
  if (!source) return null;
  const providerTokens = positiveInteger(source.last_request_input_tokens);
  const estimateTokens = positiveInteger(source.context_tokens_estimate);
  // Commit 1 made the sidecar the single source of truth for this number
  // (max of provider truth and the sidecar estimate). Older payloads that
  // predate `context_used_tokens` reconstruct the same max locally.
  const usedTokens = positiveInteger(source.context_used_tokens)
    || Math.max(providerTokens, estimateTokens);
  if (usedTokens <= 0) return null;
  const declaredSource = String(source.context_used_source || '').trim();
  const usageSource = CONTEXT_USAGE_SOURCES.has(declaredSource)
    ? declaredSource
    : (usedTokens === providerTokens ? 'provider' : 'estimate');
  return normalizeSessionContextUsage({
    version: SESSION_CONTEXT_USAGE_VERSION,
    used_tokens: usedTokens,
    context_window: source.context_window,
    compact_threshold_tokens: source.compact_threshold_tokens,
    model: source.model,
    usage_source: usageSource,
    updated_at: String(updatedAt || new Date().toISOString()),
    calibration: source.context_calibration,
    tool_trim_mark: source.tool_trim_mark,
  });
}

// The `context_calibration` request param for chat.send / context.preview: the
// session record's stored calibration, or nothing. The sidecar re-validates it and
// only trusts it for the engine and model that produced it.
function contextCalibrationSendField(session) {
  const calibration = normalizeContextCalibration(session?.context_usage?.calibration);
  return calibration ? { context_calibration: calibration } : {};
}

// The cold-trim request params (row 230). chat.send gets the stored mark and the seconds
// since the last turn ended; context.preview (`withIdle: false`) gets the mark alone, so
// it counts the request a warm send would make and never moves the mark.
function toolTrimSendFields(session, { now = Date.now(), withIdle = true } = {}) {
  const record = session?.context_usage;
  const fields = {};
  const mark = normalizeToolTrimMark(record?.tool_trim_mark);
  if (mark) fields.tool_trim_mark = mark;
  const endedAt = Date.parse(String(record?.updated_at || ''));
  if (withIdle && Number.isFinite(endedAt) && now >= endedAt) {
    fields.idle_seconds = Math.min(Math.floor((now - endedAt) / 1000), MAX_IDLE_SECONDS);
  }
  return fields;
}

// chat.done seam (chat-stream-managed-runtime-notifications.js). Fail-soft in
// every direction: a non-authoritative reading, a missing session id, an older
// store without the setter, or a store write that throws all degrade to "no
// seed persisted" — the ring keeps working from live state either way.
// A turn whose last request could not calibrate (an image, a fallback reply)
// keeps the session's previous calibration rather than dropping it; the sidecar
// still checks its engine/model/estimator labels before trusting it.
function persistTerminalContextUsage(ctx, usage) {
  return writeContextUsageRecord(ctx, buildSessionContextUsageRecord(usage), usage?.tool_trim_mark !== '');
}

// The shared store write behind the chat.done seam and the mid-turn fallback (live-context-usage.js).
// `keepToolTrimMark` is false only for a chat.done reading that explicitly cleared the mark.
function writeContextUsageRecord(ctx, record, keepToolTrimMark = true) {
  if (!record) return false;
  const sessionId = String(ctx?.resolvedSessionId || '').trim();
  if (!sessionId) return false;
  try {
    const store = ctx?.service?.sessionStore;
    const previousRecord = (!record.calibration || !record.tool_trim_mark)
      ? store?.getSessionSummary?.(sessionId)?.context_usage : null;
    if (!record.calibration) {
      const previous = normalizeContextCalibration(previousRecord?.calibration);
      if (previous) record.calibration = previous;
    }
    if (!record.tool_trim_mark && keepToolTrimMark) {
      // A turn that reported no mark (the trim switched off) keeps the last one; an explicit ''
      // means the stored mark names no row any more (a compaction replaced them), so it goes.
      const previousMark = normalizeToolTrimMark(previousRecord?.tool_trim_mark);
      if (previousMark) record.tool_trim_mark = previousMark;
    }
    return Boolean(store?.setSessionContextUsage?.(sessionId, record));
  } catch (_error) {
    try {
      ctx?.service?._emitServiceLog?.('WARN', 'chat.context_usage_not_persisted', {
        sessionId,
        streamId: String(ctx?.streamId || ''),
        reason: 'persistence_exception',
      });
    } catch (_logError) {
      // Seed persistence stays best-effort even when diagnostics are down.
    }
    return false;
  }
}

// A saved compaction replaces the rows a cold-trim mark named, so the mark goes with them (row 230
// audit H1): kept, it could match a later turn's reused call id. Null when there is no mark.
function clearedToolTrimMark(usage) {
  return usage?.tool_trim_mark ? normalizeSessionContextUsage({ ...usage, tool_trim_mark: '' }) : null;
}

module.exports = {
  SESSION_CONTEXT_USAGE_VERSION,
  buildSessionContextUsageRecord,
  clearedToolTrimMark,
  contextCalibrationSendField,
  normalizeContextCalibration,
  normalizeSessionContextUsage,
  normalizeToolTrimMark,
  persistTerminalContextUsage,
  toolTrimSendFields,
  writeContextUsageRecord,
};
