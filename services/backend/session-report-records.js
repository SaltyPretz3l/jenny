'use strict';

// Pure terminal-report helpers for linked children and report-back wakes (row 59 checkpoint 5b-1, slice B1).
// No IO, no Electron: ids, the outcome table, the sanitized/clipped report body, and
// the reservation lifecycle over a normalized `session_mail` value. Callers (the
// managed turn seam and the messaging service) own the durable mutation; every
// function here returns a new mail value and never mutates its input.

const { derivedUuid } = require('./chat-proposal-session-records');
const { REPORT_SLOT_BYTES, normalizeReportReservation, outboxCapacity } = require('./session-mail-records');
const { MAX_REPORT_BODY_BYTES, isId, validateEnvelope } = require('./session-message-envelope');

const LIFECYCLE_CANCEL_REASONS = Object.freeze(['app_shutdown', 'dispose', 'service_stop']);
const FAILED_KINDS = Object.freeze(['error', 'timeout', 'denied', 'preempted', 'interrupted']);
// Model-facing report text: English constants built in Electron services, not renderer copy.
const LINES = Object.freeze({
  failed: 'The turn failed before it produced an answer.',
  cancelled: 'The turn was cancelled before it produced an answer.',
  interrupted: 'The turn was interrupted before it could finish.',
  completed: 'The turn finished without a visible answer.',
  decision: 'Waiting for a decision.',
  decisionTitle: 'Waiting for a decision: ',
  // Row 257 1F: a helper that ended on its step budget still counts as completed, with this said first.
  stepLimit: 'Stopped at its step limit; this answer may be incomplete.',
  lengthLimit: 'Stopped at its length limit; this answer may be incomplete.',
});
// C0 controls except TAB/LF and DEL, built from code points so no control character is literal.
const CONTROL_RE = new RegExp(`[${[[0x00, 0x08], [0x0b, 0x1f], [0x7f, 0x7f]]
  .map(([lo, hi]) => `\\u${lo.toString(16).padStart(4, '0')}-\\u${hi.toString(16).padStart(4, '0')}`).join('')}]`, 'g');
const LONE_SURROGATE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

// ---------- ids and outcome ----------

const reportMessageId = (childSessionId, childIncarnation, turnId) => derivedUuid('terminal_report', childSessionId, childIncarnation, turnId);
const reportOperationId = (messageId) => derivedUuid('terminal_report_operation', messageId);

// Only a stop the user (or an unattributed sidecar cancel) caused reads as "cancelled"; a deadline or a
// transport abort is a failure the parent should see as one.
const FAILED_CANCEL_REASONS = Object.freeze(['timeout', 'transport_abort']);

function cancelledOutcome(cancelReason) {
  if (cancelReason === 'session_delete') return null; // the child record is gone: nothing to report
  if (LIFECYCLE_CANCEL_REASONS.includes(cancelReason)) return 'defer';
  return FAILED_CANCEL_REASONS.includes(cancelReason) ? 'failed' : 'cancelled';
}

// 'completed' | 'failed' | 'cancelled' | 'awaiting_decision' | 'defer' (leave the reservation
// for the startup repair) | null (no report) for a coordinator terminal kind.
function reportOutcome(kind, { completionReason, cancelReason } = {}) {
  if (kind === 'complete') return completionReason === 'awaiting_proposal' ? 'awaiting_decision' : 'completed';
  if (kind === 'question_batch') return 'awaiting_decision';
  if (FAILED_KINDS.includes(kind)) return 'failed';
  return kind === 'cancelled' ? cancelledOutcome(cancelReason) : null;
}

// ---------- body ----------

function sanitizeReportText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(LONE_SURROGATE_RE, '�').replace(/\r\n?/g, '\n').replace(CONTROL_RE, ' ').trim();
}

// `text` cut to at most `maxBytes` UTF-8 bytes on a code point boundary: {text, clipped}.
function clipUtf8(text, maxBytes) {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) return { text, clipped: false };
  let end = maxBytes;
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1; // never inside a continuation run
  return { text: buffer.subarray(0, end).toString('utf8').trimEnd(), clipped: true };
}

function fallbackLine(outcome, interrupted) {
  if (outcome === 'completed') return LINES.completed;
  if (outcome === 'cancelled') return LINES.cancelled;
  return interrupted ? LINES.interrupted : LINES.failed;
}

function decisionText(proposalTitle) {
  const title = sanitizeReportText(proposalTitle);
  return title ? `${LINES.decisionTitle}${title}` : LINES.decision;
}

// The assistant rows a turn answered with (tool-call rows left out), in order: what a report or a helper's result
// reads. `limitStopOf` (row 257 1F): the limit the last of them stopped at (the sidecar's `resumable_stop`), or ''.
const isTurnAnswerRow = (row, turnId) => row?.turn_id === turnId && row.role === 'assistant' && !row.tool_call;
function turnAnswerRows(messages, turnId) {
  return (Array.isArray(messages) ? messages : []).filter(row => isTurnAnswerRow(row, turnId));
}
// The turn a transcript ends in, answered or not: what a helper's report is read against when its work record is gone.
const lastTurnId = messages => (Array.isArray(messages) ? messages : [])
  .findLast(row => typeof row?.turn_id === 'string' && row.turn_id)?.turn_id ?? null;
// A helper's report by turn (the last answered turn's when `turnId` is not given), as text.
function lastAnswerText(messages, turnId = null) {
  const rows = Array.isArray(messages) ? messages : [];
  const turn = turnId ?? rows.findLast(row => row?.role === 'assistant' && !row.tool_call && typeof row.content === 'string'
    && row.content.trim())?.turn_id;
  return turn === undefined ? '' : helperReport(rows, turn).text;
}

// A helper's report is what it wrote after its last tool call: the lines before that are working notes, which its
// Transcript shows. A turn that wrote nothing after it reports its last note. A long text followed by a tool call and
// a short sign-off ("Saved.") was the report, so it stays in front of the sign-off; a short PARTIAL line leads it instead.
// `partial`: the helper said itself that it did not finish (PARTIAL_ANSWER_PREFIX in sidecar/ai/routing/delegation_contract.py),
// also inside Markdown emphasis, or its turn ended on its step budget. The text keeps the helper's own words.
const PARTIAL_RE = /^[\s>#*_`]*partial[*_`]*\s*:/iu;
const SIGN_OFF_CHARS = 200;
const REPORT_CHARS = 1000;
const textOf = row => (typeof row?.content === 'string' && row.content.trim() ? row.content : '');
const isToolRow = row => Boolean(row?.tool_call || row?.tool_result);
function helperReport(messages, turnId) {
  const rows = (Array.isArray(messages) ? messages : []).filter(row => row?.turn_id === turnId);
  const lastTool = rows.findLastIndex(isToolRow);
  const written = rows.map((row, index) => ({ index, text: isTurnAnswerRow(row, turnId) ? textOf(row) : '' })).filter(part => part.text);
  const after = written.filter(part => part.index > lastTool).map(part => part.text).join('\n\n');
  const note = written.findLast(part => part.index < lastTool)?.text || '';
  const signOff = after.length < SIGN_OFF_CHARS && note.length > REPORT_CHARS;
  const both = PARTIAL_RE.test(after) ? [after, note] : [note, after];
  const text = !after ? note : signOff ? both.join('\n\n') : after;
  return { text, partial: PARTIAL_RE.test(text) || limitStopOf(rows, turnId) !== '' };
}
function limitStopOf(messages, turnId) {
  const rows = Array.isArray(messages) ? messages : [];
  for (let i = rows.length - 1; i >= 0; i -= 1) if (isTurnAnswerRow(rows[i], turnId)) return String(rows[i].resumable_stop || '');
  return '';
}

// `body` led by the line for the limit it stopped at, still at most 8,192 UTF-8 bytes (applied once, when a report is converted).
function noteLimit(stop, body, clipped) {
  const led = clipUtf8(`${stop === 'output_length' ? LINES.lengthLimit : LINES.stepLimit}\n\n${body}`, MAX_REPORT_BODY_BYTES);
  return { body: led.text, clipped: clipped || led.clipped };
}

// {body, clipped} per outcome: the visible answer (completed), the visible partial answer or a
// synthesized line (failed / cancelled), or the waiting-for-a-decision line. Sanitized, at most
// 8,192 UTF-8 bytes, never empty.
function buildReportBody({ outcome, visibleText, proposalTitle, interrupted = false } = {}) {
  const text = outcome === 'awaiting_decision'
    ? decisionText(proposalTitle)
    : (sanitizeReportText(visibleText) || fallbackLine(outcome, interrupted === true));
  const { text: body, clipped } = clipUtf8(text, MAX_REPORT_BODY_BYTES);
  return { body, clipped };
}

// ---------- reservations ----------

const reservations = (mail) => (Array.isArray(mail?.report_reservations) ? mail.report_reservations : []);
const findReservation = (mail, turnId) => reservations(mail).find((entry) => entry?.turn_id === turnId) || null;

function stampIso(now) {
  const date = now instanceof Date ? now : new Date(now === undefined ? Date.now() : now);
  if (!Number.isFinite(date.getTime())) throw new TypeError('invalid timestamp');
  return date.toISOString();
}

function buildReservation(spawnedFrom, turnId, now) {
  if (!isId(turnId) || !spawnedFrom || spawnedFrom.schema_version !== 1) return null;
  return normalizeReportReservation({
    turn_id: turnId,
    slot_bytes: REPORT_SLOT_BYTES,
    reserved_at: stampIso(now),
    parent_session_id: spawnedFrom.parent_session_id,
    parent_session_incarnation: spawnedFrom.parent_session_incarnation,
    reporting_consent_id: spawnedFrom.reporting_consent_id,
  });
}

// Reserves one outbox slot for the turn's report. Results:
//   {mail}                        reserved, or unchanged (already reserved, or not an eligible turn)
//   {refused:'report_backpressure'} the undelivered outbox cannot take one more record + 8 KiB
//   {disable:true, mail}          the parent is gone: reporting_enabled=false, nothing reserved
function reserveReport(mail, { spawnedFrom, reportingEnabled, parentExists, turnId, now } = {}) {
  const reservation = reportingEnabled === true ? buildReservation(spawnedFrom, turnId, now) : null;
  if (!reservation || findReservation(mail, turnId)) return { mail };
  if (parentExists === false) return { disable: true, mail: { ...structuredClone(mail), reporting_enabled: false } };
  if (outboxCapacity(mail, REPORT_SLOT_BYTES).full) return { refused: 'report_backpressure' };
  return { mail: { ...structuredClone(mail), report_reservations: [...structuredClone(reservations(mail)), reservation] } };
}

// Report-back: a chat woken by another chat's own turn reports that turn's final reply to the sender. No link
// grants this, so the consent id derives from the waking message and the slot needs no spawned_from or
// reporting_enabled. A linked reporter (reporting_enabled) keeps its own reservation and parent untouched.
// Results: {mail} reserved | {skip: reason} nothing written | {refused:'report_backpressure'}.
function reserveReportBack(mail, {
  childSessionId, childIncarnation, parentSessionId, parentIncarnation, messageId, turnId, now,
} = {}) {
  if (![turnId, parentSessionId, parentIncarnation, messageId, childSessionId, childIncarnation].every(isId)) return { skip: 'invalid' };
  if (findReservation(mail, turnId)) return { skip: 'already_reserved' };
  if (mail.reporting_enabled === true) return { skip: 'linked_reporter' };
  const reported = reportMessageId(childSessionId, childIncarnation, turnId);
  if ((mail.outbox || []).some((record) => record.envelope?.message_id === reported)) return { skip: 'already_reported' };
  const reservation = normalizeReportReservation({
    turn_id: turnId,
    slot_bytes: REPORT_SLOT_BYTES,
    reserved_at: stampIso(now),
    parent_session_id: parentSessionId,
    parent_session_incarnation: parentIncarnation,
    reporting_consent_id: derivedUuid('report_back', messageId),
  });
  if (!reservation) return { skip: 'invalid' };
  if (outboxCapacity(mail, REPORT_SLOT_BYTES).full) return { refused: 'report_backpressure' };
  return { mail: { ...structuredClone(mail), report_reservations: [...structuredClone(reservations(mail)), reservation] } };
}

function releaseReservation(mail, turnId) {
  return { ...structuredClone(mail), report_reservations: structuredClone(reservations(mail).filter((entry) => entry?.turn_id !== turnId)) };
}

function pendingReportRecord(envelope, now) {
  const at = stampIso(now);
  return {
    envelope,
    operation_id: reportOperationId(envelope.message_id),
    gesture_id: null,
    tool_call_id: null,
    authorization_id: null,
    state: 'pending',
    prepared_at: at,
    expires_at: null,
    send_requested_at: at,
    delivered_at: null,
    destination_receipt_id: null,
    last_error: null,
    restore_requires_confirmation: false,
  };
}

const matchesReservation = (envelope, reservation, turnId) => envelope.kind === 'terminal_report'
  && envelope.source_turn_id === turnId && envelope.destination_session_id === reservation.parent_session_id
  && envelope.destination_session_incarnation === reservation.parent_session_incarnation;

// Turns the turn's reservation into one pending outbox record for `envelope`. Returns the mail
// unchanged when there is no reservation for the turn, the envelope is not a valid terminal_report
// for that reservation's parent, or an outbox record with the envelope's message id already exists.
function convertReservation(mail, { turnId, envelope, now } = {}) {
  const reservation = findReservation(mail, turnId);
  const valid = reservation ? validateEnvelope(envelope) : null;
  if (!valid || !matchesReservation(valid, reservation, turnId)) return structuredClone(mail);
  if ((mail.outbox || []).some((record) => record.envelope?.message_id === valid.message_id)) return structuredClone(mail);
  const next = releaseReservation(mail, turnId);
  return { ...next, outbox: [...structuredClone(mail.outbox || []), pendingReportRecord(valid, now)] };
}

module.exports = {
  LINES,
  buildReportBody,
  convertReservation,
  limitStopOf,
  findReservation,
  helperReport,
  lastAnswerText,
  lastTurnId,
  noteLimit,
  releaseReservation,
  reportMessageId,
  reportOperationId,
  reportOutcome,
  reserveReport,
  reserveReportBack,
  sanitizeReportText,
  turnAnswerRows,
};
