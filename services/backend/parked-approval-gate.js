'use strict';

// Row 186: an approval card nobody answered may wait for up to 7 days instead of timing out ("parked").
// This file is the synchronous half the approval waiter calls: which cards may wait, when one is put to
// wait at once, and whether a restored request is answered by the owner's stored Allow.
//
// The grant is the stored record in status `approved` (services/session-runtime/parked-decisions.js). It is
// read once per request, before any refusal, and deleted in the same step whatever happens next: a stored
// Allow is single use. It answers only the exact call the owner saw: the same paused turn, call id, tool
// and input, in a chat that may still run tools, before it expires. Anything else shows the card live.
const { createHash } = require('node:crypto');
const { stableJson } = require('../session-runtime/contracts');
const { MID_TOOL_CONSENT_TOOLS } = require('../tools/mid-tool-consent');
const { hideSensitiveWriteInput } = require('../tools/sensitive-write-input');
const { isUnattendedApplicationTurn } = require('./application-turns');

// The stored Allow is recorded as the person's ordinary "Allow once".
const PARKED_GRANT_SCOPE = 'once';
// Cards that carry the app's own reading of the call, an exact message, a live page or a plan are answered
// only while they are on screen: the stored tool row cannot rebuild what they showed.
const OWN_CARD_TOOLS = new Set(['exit_plan_mode', 'session_stop', 'settings_change', 'schedule_change', 'project_create']);
const READ_ONLY_RUN_MODES = new Set(['plan', 'propose']);
// Whether a Deny may carry guidance for this tool. A tool whose answer is its own consent (a message, a plan, a
// mid-tool consent) takes a plain Deny. Kept here so the parked answer path can use it without a require cycle.
const guidedDenyTool = (toolName) => toolName !== 'session_message' && toolName !== 'exit_plan_mode' && !MID_TOOL_CONSENT_TOOLS.has(toolName);

function visibleInputDigest(input) {
  return createHash('sha256').update(stableJson(input && typeof input === 'object' ? input : {})).digest('hex');
}

function parkedStore(service) {
  const store = service?.parkedDecisions;
  return store && typeof store.findForCall === 'function' ? store : null;
}

// Row 223 Phase 5: a team host's parking port (server/team/team-parked.js), or null. A single-owner hosted server has none.
const teamParking = (service) => (service?.hostMode === 'server' && typeof service.teamParking?.mayPark === 'function'
  ? service.teamParking : null);

/**
 * The feature is on: default on, JENNY_ENABLE_DEFERRED_APPROVALS=0 off, never on a hosted server; on a team host only
 * once its parking port is set (row 223 Phase 5).
 */
function parkedApprovalsEnabled(service) {
  if (!service || (service.hostMode === 'server' && !teamParking(service)) || service.featureFlags?.deferred_approvals === false) return false;
  const store = parkedStore(service);
  try { return Boolean(store) && store.available() === true; } catch (_error) { return false; }
}

function log(service, level, event, details) {
  try { service?._emitServiceLog?.(level, event, details); } catch (_error) { /* diagnostics only */ }
}

/** The scheduler's `[workId, entry]` for a stream, or null. */
function activeEntryForStream(service, streamId) {
  const id = String(streamId || '').trim();
  const active = service?.sessionRuntime?.scheduler?.active;
  if (!id || !active) return null;
  try {
    for (const pair of active.entries()) if (pair[1]?.attempt?.stream_id === id) return pair;
  } catch (_error) { /* an unreadable runtime answers nothing */ }
  return null;
}

/** The running work a stream belongs to, read fresh from the runtime store, or null. */
function runningWorkForStream(service, streamId) {
  const found = activeEntryForStream(service, streamId);
  if (!found || typeof service.sessionRuntime.store?.get !== 'function') return null;
  try {
    const work = service.sessionRuntime.store.get(found[0]);
    return work?.status === 'running' && work.attempt?.stream_id === found[1].attempt.stream_id ? work : null;
  } catch (_error) { return null; }
}

function chatMayRunTools(service, sessionId) {
  try {
    const store = service.sessionStore;
    const record = store?.getSessionSummary?.(sessionId) || store?.peekSessionSummary?.(sessionId) || store?.getSession?.(sessionId);
    if (!record) return false;
    return record.plan_mode !== true && !READ_ONLY_RUN_MODES.has(String(record.run_mode || '').trim().toLowerCase());
  } catch (_error) {
    return false;
  }
}

const ALLOW_ANSWER = Object.freeze({ approved: true });

/**
 * The owner's stored answer for this request, if it answers it: `{ approved: true }` (Allow once) or
 * `{ approved: false, guidance }` (Deny with guidance, row 229 R5.3), else null. Reads the record for this turn
 * and call once and deletes it: used, mismatched or stale, it never answers a second request.
 */
function takeParkedGrant(service, { streamId, sessionId, callId, toolName, input } = {}, { now = Date.now } = {}) {
  const store = parkedStore(service);
  if (!store) return null;
  let record = null;
  try {
    // Nothing kept for this chat (every request of a chat that never waited): no read of the running work,
    // which the runtime store hands out as a deep copy of the whole record.
    if (!(store.counts(sessionId).session > 0)) return null;
    const work = runningWorkForStream(service, streamId);
    if (!work) return null;
    record = store.findForCall({ work_id: work.work_id, call_id: callId });
    if (!record) return null;
    // Deny or expiry is already decided for a `closing` record; its owner (the sweep) finishes it.
    if (record.status === 'closing') return null;
    // Spent before it is judged: a record that cannot be deleted is not used.
    if (store.remove(record.parked_id) !== true) return null;
    const guided = typeof record.guidance === 'string' && record.guidance !== '';
    const reason = record.status !== 'approved' ? 'not_answered'
      : !parkedApprovalsEnabled(service) ? 'unavailable'
        : record.session_id !== sessionId ? 'session'
          : record.tool_name !== toolName ? 'tool'
            : record.visible_input_sha256 !== visibleInputDigest(input) ? 'input'
              : !(now() < record.expires_at) ? 'expired'
                // A Deny runs nothing, so a chat that may not run tools still takes it.
                : !guided && !chatMayRunTools(service, sessionId) ? 'read_only' : '';
    log(service, reason ? 'WARN' : 'INFO', reason ? 'chat.parked_grant_unused' : 'chat.parked_grant_used', {
      parkedId: record.parked_id, sessionId, callId, toolName, ...(reason ? { reason } : { answer: guided ? 'deny_guided' : 'allow' }) });
    try { service.onParkedApprovalsChanged?.([record.session_id]); } catch (_error) { /* live notice only */ }
    if (reason) return null;
    return guided ? Object.freeze({ approved: false, guidance: record.guidance }) : ALLOW_ANSWER;
  } catch (error) {
    log(service, 'WARN', 'chat.parked_grant_unused', { parkedId: record?.parked_id || '', sessionId, callId, toolName,
      reason: 'store_error', message: String(error?.code || error?.message || error).slice(0, 120) });
    return null;
  }
}

/**
 * Whether this card may wait. `storedInput` is what the tool row keeps (clipped and redacted): the waiting
 * card is rebuilt from that row, so a request waits only when the row shows the whole input.
 */
function cardMayPark(service, { sessionId, toolName, input, storedInput, requireExactRef, ownCard = false, sensitiveWrite = false } = {}) {
  if (requireExactRef !== true || ownCard === true || !toolName) return false;
  if (OWN_CARD_TOOLS.has(toolName) || MID_TOOL_CONSENT_TOOLS.has(toolName)) return false;
  if (!parkedApprovalsEnabled(service)) return false;
  // A team host parks only a card of a team project conversation whose target it can check later.
  const team = teamParking(service);
  try { if (team && team.mayPark({ sessionId, toolName, input }) !== true) return false; } catch (_error) { return false; }
  const expectedStored = sensitiveWrite ? hideSensitiveWriteInput(input) : input;
  try { return stableJson(storedInput && typeof storedInput === 'object' ? storedInput : {}) === stableJson(expectedStored); } catch (_error) { return false; }
}

/** The app-started kind of the turn a stream runs (`scheduled_check`, `wake`, `digest`), or ''. */
function applicationTurnForStream(service, streamId) {
  // The scheduler's own entry holds the work as admitted; its request never changes while it runs, so the
  // store (a deep copy per read) is asked only when the entry does not carry it.
  const work = activeEntryForStream(service, streamId)?.[1]?.work || runningWorkForStream(service, streamId);
  return String(work?.input?.request?.applicationTurn || '');
}

function ownerAway(service) {
  try { return service?.ownerPresence?.isAway?.() === true; } catch (_error) { return false; }
}

/** Row 223 Phase 5: how long a team host lets a card that may wait stay live before it is parked (0: no grace timer). */
function parkGraceMs(service) {
  const ms = teamParking(service)?.graceMs;
  return Number.isSafeInteger(ms) && ms > 0 ? ms : 0;
}

/** `away` when a card that may wait is put to wait at once (D1), else ''. */
function immediateParkTrigger(service, controller, applicationTurn) {
  if (controller?.unattendedPauseRequested === true) return 'away';
  return isUnattendedApplicationTurn(applicationTurn) && ownerAway(service) ? 'away' : '';
}

function sessionRootPath(service, sessionId) {
  try {
    const captured = service?.projectAuthority?.captureSession?.(sessionId)?.root_path;
    if (typeof captured === 'string' && captured) return captured;
    const summary = service?.sessionStore?.getSessionSummary?.(sessionId) || service?.sessionStore?.peekSessionSummary?.(sessionId);
    const projectId = summary?.project_id;
    const got = projectId ? service?.projectApplicationService?.getProject?.(projectId) : null;
    const root = got?.project?.root_path || got?.data?.root_path || got?.root_path;
    return typeof root === 'string' && root ? root : null;
  } catch (_error) { return null; }
}

module.exports = {
  PARKED_GRANT_SCOPE,
  log,
  applicationTurnForStream,
  cardMayPark,
  chatMayRunTools,
  guidedDenyTool,
  immediateParkTrigger,
  parkGraceMs,
  parkedApprovalsEnabled,
  runningWorkForStream,
  sessionRootPath,
  takeParkedGrant,
  visibleInputDigest,
};
