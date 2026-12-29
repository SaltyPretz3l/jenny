'use strict';

// Row 186: the asynchronous half of approval requests that wait for the owner ("parked"). The waiter's
// synchronous half is parked-approval-gate.js; the records are services/session-runtime/parked-decisions.js.
//
// Storing a request pauses its turn on the decision checkpoint and leaves the tool row pending. Allow marks
// the record `approved` and resumes the turn; the restored request is then answered by the gate. Deny and
// expiry cancel the paused turn first and record the outcome only once that cancel is confirmed. An allowed
// request whose resumed turn stops because its subject changed is closed as `changed` once that turn has
// ended (D5c: nothing runs). The outcome
// is one resolved event outside the turn's own stream; the stored tool row is left as a stopped paused turn
// leaves it. A changed row or a resolved event inside the stream reads as a started effect
// (runtime-continuation-effects.js, runtime_continuation_effect_already_started): it would make a later
// Resume fail and keep the runtime from ever retiring the turn's checkpoint.
const { PARKED_APPROVAL_ERROR_CODES } = require('./error-codes');
const { PARKED_DECISION_LIMITS, PARKED_STATUSES, ParkedDecisionStore, toParkedView } = require('../session-runtime/parked-decisions');
const { guidedDenyTool, log, parkedApprovalsEnabled, runningWorkForStream, sessionRootPath, visibleInputDigest } = require('./parked-approval-gate');
const { buildExactApprovalPresentation } = require('./chat-stream-exact-approval');
const { rebuildHiddenExactApproval } = require('../tools/sensitive-write-input');
const { applicationTurnEventFields, isUnattendedApplicationTurn } = require('./application-turns');
const { peekToolLookupMessages } = require('./chat-stream-tool-payload-utils');
const { helperCardOwner, helperDenyGuidance } = require('./helper-approval-gate');

const DECISION_CHECKPOINT_KIND = 'before_decision_wait';
const PAUSE_REASON = 'approval_parked';
// Never `user`: a user cancel of paused work raises a live "cancelled" error in the chat.
// `changed` cancels only a turn still paused on the record (row 223 Phase 5: a team host's file check before any resume).
const CANCEL_REASONS = Object.freeze({ denied: 'parked_approval_denied', expired: 'parked_approval_expired',
  changed: 'parked_approval_changed' });
const OUTCOMES = Object.freeze({ denied: 'denied', expired: 'timed_out', changed: 'cancelled' });
// Ride the resolved event's approval_scope so the receipt can say "No answer in 7 days, so nothing ran" or
// "Not run: this changed after it was asked".
const EXPIRED_SCOPE = 'parked';
const CHANGED_SCOPE = 'changed';
// How the sidecar ends a resumed turn whose call no longer matches what was frozen when it was asked
// (sidecar/runtime/decision_restore.py and chat_continuation_batch.py `attention`).
const CHANGED_SINCE_ASKED = /: decision_frozen_input_changed$/u;
const PAUSE_SETTLE_TIMEOUT_MS = 30_000;
const PAUSE_POLL_MS = 50;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const TURN_END_WAIT_MS = 5_000;
// `reason` is the code's own name in lower case: invalid_request, not_found, stale, capacity, unavailable.
const failure = reason => ({ ok: false, code: PARKED_APPROVAL_ERROR_CODES[reason.toUpperCase()], reason });
const defaultWait = ms => new Promise((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.(); });

function notify(service, sessionIds) {
  try { service?.onParkedApprovalsChanged?.([...new Set(sessionIds.filter(Boolean))]); } catch (_error) { /* live notice only */ }
}

function readWork(service, workId) {
  try { return service.sessionRuntime.store.get(workId) || null; } catch (_error) { return null; }
}

// Wait for the scheduler to record how a turn it holds ended or paused. `boundMs: null` waits as long as it takes.
async function turnEndRecorded(service, workId, boundMs = TURN_END_WAIT_MS) {
  let completion = null;
  try { completion = service.sessionRuntime.scheduler?.active?.get?.(workId)?.completion || null; } catch (_error) { /* not held */ }
  if (!completion) return;
  const ended = Promise.resolve(completion).catch(() => null);
  await (boundMs === null ? ended : Promise.race([ended, defaultWait(boundMs)]));
}

// One line of plain text: model-written previews and titles may carry control characters.
function plainLine(value) {
  let out = '';
  for (const char of String(value || '')) {
    const code = char.codePointAt(0);
    out += code < 32 || (code >= 127 && code <= 159) ? ' ' : char;
  }
  return out.replace(/ {2,}/gu, ' ').trim();
}

/** What started the turn, for the inbox line: a scheduled check or a wake, with the check's title. */
function originFor(service, work) {
  const request = work?.input?.request && typeof work.input.request === 'object' ? work.input.request : {};
  let fields = applicationTurnEventFields(request.applicationTurn, request.visiblePrompt);
  if (!fields.applicationTurn || !fields.applicationTurnTitle) {
    try {
      const prompt = (peekToolLookupMessages(service, work.session_id) || [])
        .find(message => message?.role === 'user' && message.turn_id === work.turn_id && message.application_turn);
      if (prompt) fields = { ...applicationTurnEventFields(prompt.application_turn, prompt.content), ...fields };
    } catch (_error) { /* the origin is a label, never authority */ }
  }
  const kind = isUnattendedApplicationTurn(fields.applicationTurn) ? fields.applicationTurn : '';
  return { application_turn: kind, label: kind ? plainLine(fields.applicationTurnTitle) : '' };
}

/** The decision checkpoint a paused turn waits on, read and checked; null for anything else. */
function decisionCheckpoint(service, work) {
  try {
    if (work?.status !== 'paused' || !work.checkpoint_ref) return null;
    const continuation = service.sessionRuntime.checkpointStore.read(work.checkpoint_ref, work);
    if (continuation?.kind !== DECISION_CHECKPOINT_KIND || continuation.decision?.kind !== 'approval'
      || continuation.decision.execution_started !== false) return null;
    return { checkpointId: work.checkpoint_ref.checkpoint_id, decision: continuation.decision,
      pendingCall: continuation.pending_call || {} };
  } catch (_error) {
    return null;
  }
}

const pausedOn = (work, record) => work?.status === 'paused'
  && Boolean(record.checkpoint_id) && work.checkpoint_ref?.checkpoint_id === record.checkpoint_id;

/**
 * Whether a turn is paused on a request that is still stored. It has not ended: an answer carries it on or ends
 * it. False when the store cannot be read: nobody can answer the request then.
 */
function turnAwaitsApproval(service, sessionId, turnId) {
  try {
    const records = service?.parkedDecisions?.list({ session_id: sessionId, statuses: PARKED_STATUSES }) || [];
    return records.some((record) => {
      if (record.turn_id !== turnId) return false;
      const work = readWork(service, record.work_id);
      // No checkpoint id yet: the app stopped between the pause and the record's confirmation; the sweep decides.
      return record.checkpoint_id ? pausedOn(work, record) : work?.status === 'paused';
    });
  } catch (_error) { return false; }
}

function drop(service, record) {
  try { service.parkedDecisions.remove(record.parked_id); } catch (_error) { /* the sweep deletes what is left */ }
}

// A fifth request in one chat expires that chat's oldest first (D2), then is stored.
function beginRecord(service, fields) {
  const store = service.parkedDecisions;
  try {
    return store.begin(fields);
  } catch (error) {
    if (error?.code !== 'capacity' || error.scope !== 'session' || !error.oldest) throw error;
    closeParked(service, error.oldest, 'expired').catch(() => {});
    return store.begin(fields);
  }
}

/**
 * Put a live approval card to wait. Resolves once the request is stored and its turn is paused on the
 * decision checkpoint, or the attempt failed; on failure the live card, if still there, ends as it does today.
 */
async function parkToolApproval(service, approvalId, { trigger } = {}, deps = {}) {
  const { now = Date.now, wait = defaultWait, settleTimeoutMs = PAUSE_SETTLE_TIMEOUT_MS } = deps;
  if (typeof approvalId !== 'string' || !approvalId || (trigger !== 'away' && trigger !== 'timeout')) return failure('invalid_request');
  const entry = service?.pendingToolApprovals?.get(approvalId);
  if (!entry) return failure('not_found');
  if (!entry.park || !parkedApprovalsEnabled(service)) return failure('unavailable');
  const work = runningWorkForStream(service, entry.streamId);
  if (!work || work.session_id !== entry.sessionId) return failure('stale');
  let record;
  try {
    record = beginRecord(service, {
      trigger, session_id: entry.sessionId, project_id: work.project_id || null, work_id: work.work_id,
      turn_id: work.turn_id, call_id: entry.callId, tool_name: entry.toolName,
      policy_decision_id: String(entry.policyDecisionId || ''), decision_id: entry.park.decisionId,
      visible_input_sha256: entry.park.visibleInputSha256, preview: plainLine(entry.park.preview),
      origin: originFor(service, work),
    });
  } catch (error) {
    log(service, 'WARN', 'chat.tool_approval_park_refused', { approvalId, sessionId: entry.sessionId,
      callId: entry.callId, reason: String(error?.code || 'error') });
    return failure(error?.code === 'capacity' ? 'capacity' : 'unavailable');
  }
  // Synchronous from here to the pause: no answer can land between the record and the withdrawal.
  let requested;
  try { requested = service.sessionRuntime.pause(work.work_id, { expectedRevision: work.revision, reason: PAUSE_REASON }); }
  catch (_error) { requested = null; }
  if (!['requested', 'paused'].includes(requested?.status)) {
    drop(service, record);
    return failure('unavailable');
  }
  // While the scheduler still holds the turn it is settling: the record (a deep copy per read) is read again
  // only once the scheduler has let go, and once more at the deadline.
  const held = () => { try { return service.sessionRuntime.scheduler?.active?.has(work.work_id) === true; } catch (_error) { return false; } };
  const deadline = now() + settleTimeoutMs;
  let current = readWork(service, work.work_id);
  while (current?.status === 'running' && now() < deadline) {
    await wait(PAUSE_POLL_MS);
    if (!held() || now() >= deadline) current = readWork(service, work.work_id);
  }
  // The card is already withdrawn and the turn is still on its way to its pause (the sidecar's checkpoint
  // exchange has 30 seconds of its own): the record is kept until the scheduler records how that went.
  if (current?.status === 'running' && service.pendingToolApprovals.get(approvalId) !== entry) {
    await turnEndRecorded(service, work.work_id, null);
    current = readWork(service, work.work_id);
  }
  // The decision names the call asked about. The checkpoint's pending call is the first call of its batch,
  // which need not be that one.
  const proof = decisionCheckpoint(service, current);
  const matches = proof && proof.decision.decision_id === record.decision_id && proof.decision.call_id === record.call_id;
  let confirmed = null;
  try {
    if (matches) {
      // A sweep that looked while the turn was pausing may already have confirmed the record on this checkpoint.
      const swept = service.parkedDecisions.get(record.parked_id);
      confirmed = swept?.status === 'parked' && swept.checkpoint_id === proof.checkpointId ? swept
        : service.parkedDecisions.confirm(record.parked_id, {
          checkpoint_id: proof.checkpointId, effective_args_sha256: proof.pendingCall.effective_args_sha256 });
    }
  } catch (_error) { confirmed = null; }
  if (!confirmed) {
    drop(service, record);
    log(service, 'WARN', 'chat.tool_approval_park_failed', { approvalId, sessionId: entry.sessionId,
      callId: entry.callId, workStatus: String(current?.status || 'missing') });
    return failure('stale');
  }
  log(service, 'INFO', 'chat.tool_approval_parked', { parkedId: confirmed.parked_id, sessionId: confirmed.session_id,
    callId: confirmed.call_id, toolName: confirmed.tool_name, trigger });
  // Row 223 Phase 5: a team host keeps its own metadata of the wait (server/team/team-parked.js).
  try {
    service.teamParking?.onParked?.({ approvalId, streamId: entry.streamId, parked: toParkedView(confirmed), toolInput: entry.toolInput });
  } catch (_error) { /* its sweep fails closed */ }
  notify(service, [confirmed.session_id]);
  return { ok: true, parked: toParkedView(confirmed) };
}

/** Put every live card of a stream that may wait to wait now (the idle guard just flagged the stream). */
function parkWaitingCardsForStream(service, streamId, trigger = 'away') {
  let started = 0;
  for (const waiter of [...(service?.pendingToolApprovals?.values?.() || [])]) {
    if (waiter?.streamId !== streamId || typeof waiter.parkNow !== 'function') continue;
    try { waiter.parkNow(trigger); started += 1; } catch (_error) { /* the card keeps its timeout */ }
  }
  return started;
}

/** The requests that wait for an answer, oldest first. An unavailable feature lists nothing. */
function toolRowFor(service, record, rowsBySession = null) {
  let rows = rowsBySession?.get(record.session_id);
  if (!rows) {
    rows = peekToolLookupMessages(service, record.session_id) || [];
    rowsBySession?.set(record.session_id, rows);
  }
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    if (rows[index]?.kind === 'tool_use' && rows[index].tool_call?.call_id === record.call_id) return rows[index];
  }
  return null;
}

// A command or a file write is answered against its exact text. The waiting card gets that text rebuilt from
// the stored tool row, and only while the row still holds the input the owner was asked about (or, for a
// hidden sensitive write, the stored real-input digest matches); otherwise the view says `exact_approval: null`.
function listedView(service, record, rowsBySession) {
  const view = toParkedView(record);
  if (!buildExactApprovalPresentation(record.tool_name, {})) return view;
  let exact = null;
  try {
    const toolCall = toolRowFor(service, record, rowsBySession)?.tool_call;
    const input = toolCall?.input;
    const options = { rootPath: sessionRootPath(service, record.session_id), inputDigestFn: visibleInputDigest };
    const hidden = rebuildHiddenExactApproval(record.tool_name, toolCall, record.visible_input_sha256, buildExactApprovalPresentation, options);
    if (hidden) exact = hidden;
    else if (input && visibleInputDigest(input) === record.visible_input_sha256) {
      const built = buildExactApprovalPresentation(record.tool_name, input, options);
      exact = built?.sha256 ? built : null;
    }
  } catch (_error) { /* an unreadable row shows no Allow */ }
  return { ...view, exact_approval: exact };
}

/** One request that waits, with the stored call it is about: null once it is answered, or when the call changed since (row 289). */
function parkedRequest(service, parkedId) {
  if (!parkedApprovalsEnabled(service)) return null;
  const record = service.parkedDecisions.get(parkedId);
  if (record?.status !== 'parked') return null;
  const toolCall = toolRowFor(service, record)?.tool_call;
  if (!toolCall?.input) return null;
  // A hidden sensitive write keeps the real input's digest beside its stored row.
  const digest = toolCall.sensitive_write?.input_sha256 || visibleInputDigest(toolCall.input);
  return digest === record.visible_input_sha256 ? { record, toolCall } : null;
}

// Row 257 Wave 4: a helper's own chat is hidden, so its card names the helper, the chat it works for and why it asks.
function withHelper(service, record, view, withReason = false) {
  const helper = helperCardOwner(service, record.session_id);
  if (!helper) return view;
  let reason = '';
  if (withReason) {
    // The stored tool row keeps no reason once its turn is paused; the request's own event does.
    try {
      const events = service.sessionStore.peekSession?.(record.session_id)?.turn_events || [];
      reason = String(events.findLast(event => event.kind === 'tool_use' && event.tool_call_id === record.call_id && event.payload?.reason)?.payload.reason || '');
    } catch (_error) { /* no reason shown */ }
  }
  return { ...view, helper: { ...helper, reason } };
}

// Lists what waits (`parked`) and what the owner has allowed but the turn has not picked up yet (`approved`),
// so an answered card stays an answered card until its turn carries on.
function listParkedApprovals(service, { session_id: sessionId, exact = true } = {}) {
  if (sessionId !== undefined && (typeof sessionId !== 'string' || !sessionId)) return failure('invalid_request');
  if (!parkedApprovalsEnabled(service)) return { ok: true, parked: [] };
  try {
    const rowsBySession = new Map();
    return { ok: true, parked: service.parkedDecisions.list({ statuses: ['parked', 'approved'],
      ...(sessionId === undefined ? {} : { session_id: sessionId }) })
      // `exact: false` is for a count: no stored step is read.
      .map(record => (exact === false ? withHelper(service, record, toParkedView(record))
        : withHelper(service, record, listedView(service, record, rowsBySession), true))) };
  } catch (_error) {
    return failure('unavailable');
  }
}

/** How many requests wait in each chat (the digest count). */
function parkedApprovalCounts(service) {
  const counts = new Map();
  const listed = listParkedApprovals(service, { exact: false });
  for (const view of listed.ok ? listed.parked : []) {
    const waits = view.helper?.parent_session_id || view.session_id;
    if (view.status === 'parked') counts.set(waits, (counts.get(waits) || 0) + 1);
  }
  return counts;
}

// The resolved event the transcript reads the outcome from, written only after the paused turn is confirmed
// cancelled. Its id is the record's own, outside the turn's stream (see the header).
function recordClosedOutcome(service, record, now) {
  const outcome = OUTCOMES[record.closing_as];
  const store = service.sessionStore;
  if (typeof store.getSessionTurnEvents !== 'function' || typeof store.appendTurnEvents !== 'function') return;
  // A call id is unique within its turn only: another turn of the chat may have used the same one.
  const events = (store.getSessionTurnEvents(record.session_id) || [])
    .filter(event => event?.tool_call_id === record.call_id && event.turn_id === record.turn_id);
  if (events.some(event => event.kind === 'approval_resolved')) return;
  const asked = [...events].reverse().find(event => event.kind === 'approval_requested');
  if (!asked) return;
  const at = new Date().toISOString();
  // A request pushed out by a fifth in its chat ends as an ordinary timeout: it did not wait 7 days.
  const scope = record.closing_as === 'changed' ? CHANGED_SCOPE
    : (record.closing_as === 'expired' && now() >= record.expires_at ? EXPIRED_SCOPE : '');
  const written = store.appendTurnEvents(record.session_id, [{
    ...asked,
    event_id: `${record.parked_id}:approval:resolved:${record.call_id}`,
    event_seq: undefined, kind: 'approval_resolved', status: 'completed', started_at: at, completed_at: at,
    payload: {
      approval_id: asked.payload?.approval_id || '', approval_state: outcome, approved: false,
      ...(scope ? { approval_scope: scope } : {}),
      ...(record.policy_decision_id ? { policy_decision_id: record.policy_decision_id } : {}),
      tool_name: record.tool_name,
    },
  }], { durable: true });
  // A deleted chat has nowhere to write it. Any other refusal is tried again by the next sweep.
  if (written?.ok !== true && written?.reason !== 'unknown_session') {
    throw new Error(`outcome_not_written: ${String(written?.reason || 'unknown')}`);
  }
}

// Whether a `closing` record's turn has ended the way the record says: 'ended', 'pending' (not yet; the sweep
// tries again) or 'void' (the turn moved on by another path). Deny and expiry cancel the paused turn here.
async function endTurnFor(service, record) {
  let work = readWork(service, record.work_id);
  if (record.closing_as === 'changed' && !pausedOn(work, record)) {
    // The resumed turn stopped itself: there is nothing to cancel, only its ending to wait for.
    if (work?.status === 'running') {
      await turnEndRecorded(service, record.work_id);
      work = readWork(service, record.work_id);
    }
    if (work?.status === 'pending' || work?.status === 'running' || work?.status === 'needs_attention') return 'pending';
    // The call did not run however the stopped turn ended.
    return work?.status === 'failed' || work?.status === 'cancelled' ? 'ended' : 'void';
  }
  const reason = CANCEL_REASONS[record.closing_as];
  const ours = () => work?.status === 'cancelled' && work.transition?.reason === reason;
  if (work && work.status === 'paused' && (!record.checkpoint_id || pausedOn(work, record))) {
    try {
      const requested = service.sessionRuntime.cancel(work.work_id, { expectedRevision: work.revision, reason });
      const settled = requested?.settlement ? await requested.settlement : requested;
      if (settled?.cleanup_confirmed !== true) return 'pending';
    } catch (_error) {
      return 'pending';
    }
    work = readWork(service, record.work_id);
    return ours() ? 'ended' : 'pending';
  }
  return ours() ? 'ended' : 'void';
}

/**
 * Finish a `closing` record: once its turn has ended, write the outcome and delete the record. Returns
 * 'closed', 'void' or 'pending'.
 */
async function finishClosing(service, record, now = Date.now) {
  const ended = await endTurnFor(service, record);
  if (ended === 'pending') return 'pending';
  if (ended === 'void') {
    drop(service, record);
    return 'void';
  }
  try {
    recordClosedOutcome(service, record, now);
  } catch (error) {
    log(service, 'ERROR', 'chat.parked_approval_settlement_failed', { parkedId: record.parked_id, sessionId: record.session_id,
      callId: record.call_id, message: String(error?.message || error).slice(0, 200) });
    return 'pending';
  }
  drop(service, record);
  log(service, 'INFO', 'chat.parked_approval_closed', { parkedId: record.parked_id, sessionId: record.session_id,
    callId: record.call_id, outcome: record.closing_as });
  return 'closed';
}

/** Deny or expire a stored request, in the order the header explains. */
async function closeParked(service, record, closingAs, now = Date.now) {
  let closing;
  try { closing = service.parkedDecisions.close(record.parked_id, closingAs); } catch (_error) { closing = null; }
  if (!closing) return failure('not_found');
  notify(service, [closing.session_id]);
  const outcome = await finishClosing(service, closing, now);
  notify(service, [closing.session_id]);
  return { ok: true, status: outcome === 'closed' ? OUTCOMES[closingAs] : (outcome === 'void' ? 'void' : 'closing'), work_id: closing.work_id };
}

/**
 * Regenerate or an edit took a waiting turn out of its chat: its request leaves the list with it, and the turn is
 * cancelled once the chat is idle. A team host keeps its own cards (server/team/team-parked.js).
 */
function closeReplacedRequests(service, sessionId) {
  const store = service?.parkedDecisions;
  if (typeof store?.list !== 'function' || service.hostMode === 'server') return;
  const waiting = store.list({ session_id: sessionId, statuses: ['parked'] });
  if (!waiting.length) return;
  const turns = new Set((service.sessionStore.getSessionMessages(sessionId) || []).map(message => message.turn_id));
  for (const record of waiting) {
    if (!turns.has(record.turn_id)) closeParked(service, record, 'changed').catch(() => { /* the sweep tries again */ });
  }
}

// Guidance as the caller labelled it (who wrote it, from where), kept to plain text within the record's bound.
function cleanGuidance(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[^\P{Cc}\n\t]/gu, '').trim();
  return cleaned.length > PARKED_DECISION_LIMITS.guidanceChars ? null : cleaned;
}

/**
 * The owner's answer to a stored request: `approve` resumes the turn at once (D3), `deny` ends it. `deny` with
 * `guidance` (row 229 R5.3) for a tool that takes guidance resumes the turn too, and the restored request is
 * answered as a Deny with that guidance (parked-approval-gate.js takeParkedGrant), as a live card's would be.
 */
async function answerParkedApproval(service, { parked_id: parkedId, decision, guidance: rawGuidance } = {}, deps = {}) {
  const { now = Date.now } = deps;
  let guidance = cleanGuidance(rawGuidance);
  if (typeof parkedId !== 'string' || !parkedId || (decision !== 'approve' && decision !== 'deny')
    || guidance === null || (guidance && decision !== 'deny')) return failure('invalid_request');
  if (!parkedApprovalsEnabled(service)) return failure('unavailable');
  const store = service.parkedDecisions;
  let record;
  try { record = store.get(parkedId); } catch (_error) { return failure('unavailable'); }
  if (!record || record.status !== 'parked') return failure('not_found');
  service.approvalExplainService?.cancelForRequest(parkedId); // row 289: the reply needs the model
  if (now() >= record.expires_at) {
    await closeParked(service, record, 'expired', now);
    return failure('not_found');
  }
  const work = readWork(service, record.work_id);
  if (!pausedOn(work, record)) {
    drop(service, record);
    notify(service, [record.session_id]);
    return failure('stale');
  }
  // Row 257 Wave 4: a Deny of a helper's request refuses that call only; the helper goes on.
  if (decision === 'deny' && !guidance) guidance = helperDenyGuidance(service, record.session_id);
  const guided = decision === 'deny' && guidance !== '' && guidedDenyTool(record.tool_name);
  if (decision === 'deny' && !guided) return closeParked(service, record, 'denied');
  let approved;
  try { approved = store.approve(parkedId, guided ? { guidance } : {}); } catch (_error) { return failure('unavailable'); }
  if (!approved) return failure('not_found');
  let resumed;
  try { resumed = service.runtimeApplicationService.resume({ work_id: work.work_id, expected_revision: work.revision }); }
  catch (_error) { resumed = null; }
  if (resumed?.ok !== true) {
    try { store.revert(parkedId); } catch (_error) { /* the sweep reverts or deletes it */ }
    log(service, 'WARN', 'chat.parked_approval_resume_refused', { parkedId, sessionId: record.session_id,
      reason: String(resumed?.error?.reason || 'error') });
    return { ...failure(resumed?.error?.reason === 'revision_conflict' ? 'stale' : 'unavailable'),
      ...(resumed?.error?.reason ? { detail: String(resumed.error.reason) } : {}) };
  }
  log(service, 'INFO', guided ? 'chat.parked_approval_denied_guided' : 'chat.parked_approval_allowed',
    { parkedId, sessionId: record.session_id, callId: record.call_id });
  notify(service, [record.session_id]);
  return { ok: true, status: guided ? 'denied_guided' : 'approved', work_id: work.work_id };
}

// One record that is neither closing nor past its date, checked against its turn. Returns whether it changed.
function reconcileOpenRecord(service, record, now, result) {
  const store = service.parkedDecisions;
  const work = readWork(service, record.work_id);
  const remove = () => { drop(service, record); result.removed += 1; return true; };
  if (record.status === 'parking') {
    // Still pausing: its own parkToolApproval call settles it.
    if (work?.status === 'running') return false;
    // A run that ended between the record and the pause: keep it only if the turn did pause on this call.
    const proof = decisionCheckpoint(service, work);
    if (!proof || proof.decision.decision_id !== record.decision_id || proof.decision.call_id !== record.call_id
      || !store.confirm(record.parked_id, { checkpoint_id: proof.checkpointId,
        effective_args_sha256: proof.pendingCall.effective_args_sha256 })) return remove();
  } else if (record.status === 'approved') {
    // The resume it was approved for is still queued or running: leave it for the gate.
    if (work && (work.status === 'pending' || work.status === 'running')) return false;
    // The app stopped before the resumed turn asked again: the request waits again, unanswered.
    if (!pausedOn(work, record) || now() >= record.expires_at || !store.revert(record.parked_id)) return remove();
  } else {
    return pausedOn(work, record) ? false : remove();
  }
  result.repaired += 1;
  return true;
}

/**
 * One pass over the records, of one chat or of all (startup, hourly, and when a turn ends in a chat that
 * holds one): expire what is past its date, retry unconfirmed cancels, repair records an interrupted run left
 * behind, and delete records whose turn moved on by another path.
 */
async function sweepParkedApprovals(service, deps = {}) {
  const { now = Date.now, sessionId } = deps;
  const result = { expired: 0, closed: 0, pending: 0, removed: 0, repaired: 0 };
  const store = service?.parkedDecisions;
  if (!store || typeof store.list !== 'function') return result;
  let records;
  // `sessionId` limits the pass to one chat: each record costs a read of its turn's whole work record.
  try { records = store.list({ statuses: PARKED_STATUSES, session_id: sessionId }); } catch (_error) { return result; }
  const touched = [];
  for (const listed of records) {
    try {
      // An earlier record of this pass may have waited on its turn: this one is read again, as it is now.
      const record = store.get(listed.parked_id);
      if (!record) continue;
      let changed;
      if (record.status === 'closing') {
        const outcome = await finishClosing(service, record, now);
        result[outcome === 'pending' ? 'pending' : (outcome === 'closed' ? 'closed' : 'removed')] += 1;
        changed = outcome !== 'pending';
      } else if (now() >= record.expires_at && (record.status === 'parked' || record.status === 'parking')) {
        const closed = await closeParked(service, record, 'expired', now);
        if (closed.ok) result.expired += 1;
        // closeParked has already told the window.
        changed = false;
      } else {
        changed = reconcileOpenRecord(service, record, now, result);
      }
      if (changed) touched.push(record.session_id);
    } catch (error) {
      log(service, 'WARN', 'chat.parked_approval_sweep_failed', { parkedId: listed.parked_id,
        message: String(error?.code || error?.message || error).slice(0, 120) });
    }
  }
  if (touched.length) notify(service, touched);
  return result;
}

// A turn's error event: an allowed request whose resumed turn stopped because its subject changed is closed
// as `changed`. The sweep that follows writes the outcome once the turn has ended.
function noteChangedSinceAsked(service, event, records) {
  const workId = String(event.runtimeAdmission?.work_id || '');
  if (!workId || !CHANGED_SINCE_ASKED.test(String(event.message || ''))) return;
  const record = records.find(item => item.status === 'approved' && item.work_id === workId);
  if (record && service.parkedDecisions.close(record.parked_id, 'changed')) {
    log(service, 'INFO', 'chat.parked_approval_changed', { parkedId: record.parked_id, sessionId: record.session_id,
      callId: record.call_id });
  }
}

/** A turn changed state: a stored request whose turn left its pause by another path is void (Resume, Stop). */
function noteParkedWorkChange(service, work) {
  const store = service?.parkedDecisions;
  if (!store || typeof store.list !== 'function' || !work?.work_id) return 0;
  let removed = 0;
  try {
    for (const record of store.list({ session_id: work.session_id, statuses: ['parked', 'approved', 'closing'] })) {
      if (record.work_id !== work.work_id || pausedOn(work, record)) continue;
      // A Deny or expiry whose cancel landed by another path (a restart's retry): the sweep writes its outcome.
      // An allowed request whose resumed turn was stopped before it asked again: the sweep deletes it.
      if (record.status !== 'parked') { requestParkedSweep(service, work.session_id); continue; }
      drop(service, record);
      removed += 1;
    }
  } catch (_error) { return removed; }
  if (removed) notify(service, [work.session_id]);
  return removed;
}

const newSweepState = () => ({ running: null, all: false, chats: new Set(), stopped: false });

/**
 * Ask for a sweep of one chat's records, or of all of them. One pass runs at a time, and it starts after the
 * caller's own step has finished; a request made meanwhile is folded into the next pass.
 */
function requestParkedSweep(service, sessionId = null) {
  const state = service._parkedSweeps || (service._parkedSweeps = newSweepState());
  if (sessionId) state.chats.add(sessionId);
  else state.all = true;
  if (state.running) return state.running;
  const pass = async () => {
    try {
      await new Promise((resolve) => { setImmediate(resolve); });
      // `stopped`: the backend was disposed, and its stores may no longer answer.
      while (!state.stopped && (state.all || state.chats.size)) {
        // A pass over every chat covers the chats asked for one by one.
        const scopes = state.all ? [undefined] : [...state.chats];
        state.all = false;
        state.chats.clear();
        for (const id of scopes) await sweepParkedApprovals(service, { sessionId: id }).catch(() => null);
      }
    } finally {
      // Cleared in the step the loop ends in: a request made right after starts a pass of its own.
      state.running = null;
    }
  };
  state.running = pass();
  return state.running;
}

/**
 * Give a desktop backend its stored requests: the record file beside the runtime store, a sweep every hour,
 * and a sweep of a chat's records when one of its turns ends (a Deny or expiry decided while the chat was
 * busy can only cancel its paused turn then). A team or hosted server gets none, and neither does a backend
 * with the feature switched off (the command-line host: it has nowhere to answer one). Returns the detach. A team host
 * attaches them itself, with `team: true`, once its parking port is set (row 223 Phase 5, server/team/team-parked.js).
 */
function attachParkedApprovals(service, { directory, setTimer = setInterval, clearTimer = clearInterval, team = false } = {}) {
  if (!service || (service.hostMode === 'server' && team !== true) || service.featureFlags?.deferred_approvals === false) return () => {};
  const store = new ParkedDecisionStore(directory, { logger: { warn: (event, details) => log(service, 'WARN', event, details) } });
  service.parkedDecisions = store;
  const sweeps = (service._parkedSweeps = newSweepState());
  const onStream = (event) => {
    if (event?.type !== 'complete' && event?.type !== 'error') return;
    try {
      const sessionId = String(event.sessionId || '');
      const records = sessionId ? store.list({ session_id: sessionId, statuses: PARKED_STATUSES }) : [];
      if (!records.length) return;
      if (event.type === 'error') noteChangedSinceAsked(service, event, records);
      requestParkedSweep(service, sessionId);
    } catch (_error) { /* the hourly sweep covers it */ }
  };
  service.on?.('chat-stream', onStream);
  const timer = setTimer(() => { requestParkedSweep(service); }, SWEEP_INTERVAL_MS);
  timer?.unref?.();
  return () => {
    sweeps.stopped = true;
    clearTimer(timer);
    service.off?.('chat-stream', onStream);
  };
}

module.exports = {
  answerParkedApproval,
  attachParkedApprovals,
  closeParked,
  closeReplacedRequests,
  requestParkedSweep,
  listParkedApprovals,
  noteParkedWorkChange,
  parkToolApproval,
  parkWaitingCardsForStream,
  parkedApprovalCounts,
  parkedRequest,
  sweepParkedApprovals,
  turnAwaitsApproval,
};
