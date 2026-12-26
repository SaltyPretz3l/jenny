'use strict';

// Row 257 checkpoint 1E: one completion notice per background helper report, kept in memory.
// A notice holds four independent facts: it exists (`available`), the owner was shown it
// (`notified`), the owner closed it (`dismissed`) and the parent's turn read the report
// (`includedInRequestId`). Showing or dismissing never says the parent read anything.
// The feed watches mail writes: a helper's report delivered to its parent starts a notice and the
// parent's turn including that report ends its wait. Titles are untrusted: clipped, text only.

const { describeHolder } = require('./managed-sidecar-model-wait');
const { createSessionMailStore } = require('./session-mail-store');
const { isHelperSession } = require('./session-type');

const MAX_NOTICES = 256;
const MAX_REPORTED = 4096;
const TITLE_MAX_CODE_POINTS = 80;
const OUTCOMES = new Set(['completed', 'failed', 'cancelled', 'awaiting_decision']);
const NONE = Object.freeze({ available: false, notified: false, dismissed: false, includedInRequestId: null });

const idOf = (value) => (typeof value === 'string' && value.length > 0 && value.length <= 256 ? value : '');

function createCompletionNotices({ emit = () => {}, log = () => {}, max = MAX_NOTICES, ownerStopped = () => false } = {}) {
  const notices = new Map(); // attemptId -> { sessionId, notified, dismissed, includedInRequestId }
  const reported = new Set(); // attempts already noticed, kept past their notice: an evicted one is never raised again

  function noteReport({ sessionId, helperSessionId, attemptId, title, outcome } = {}) {
    const parent = idOf(sessionId);
    const helper = idOf(helperSessionId);
    const attempt = idOf(attemptId);
    if (!parent || !helper || !attempt || !OUTCOMES.has(outcome) || reported.has(attempt)) return false;
    let stopped = false;
    try { stopped = ownerStopped(helper) === true; } catch { /* an unreadable stop record is no stop */ }
    if (stopped) return false;
    reported.add(attempt);
    if (reported.size > MAX_REPORTED) reported.delete(reported.values().next().value);
    notices.set(attempt, { sessionId: parent, notified: false, dismissed: false, includedInRequestId: null });
    while (notices.size > max) notices.delete(notices.keys().next().value);
    const text = typeof title === 'string' ? Array.from(title).slice(0, TITLE_MAX_CODE_POINTS).join('') : '';
    try {
      emit({ kind: 'helper_finished', sessionId: parent, helperSessionId: helper, attemptId: attempt, title: text, outcome });
    } catch (error) {
      log('WARN', 'subagent.notice_emit_failed', { code: typeof error?.code === 'string' ? error.code.slice(0, 64) : 'error' });
    }
    return true;
  }

  // `sessionId` is the parent chat the notice belongs to: another chat's notice answers like an unknown one.
  function mark(attemptId, sessionId, field) {
    const notice = notices.get(attemptId);
    if (!notice || notice.sessionId !== sessionId) return false;
    notice[field] = true;
    return true;
  }

  function noteIncluded(attemptId, requestId) {
    const notice = notices.get(attemptId);
    const request = idOf(requestId);
    if (!notice || !request || notice.includedInRequestId) return false;
    notice.includedInRequestId = request;
    return true;
  }

  function get(attemptId) {
    const notice = notices.get(attemptId);
    return notice
      ? { available: true, notified: notice.notified, dismissed: notice.dismissed, includedInRequestId: notice.includedInRequestId }
      : { ...NONE };
  }

  // The notices of one parent chat whose report no turn has read yet.
  function awaitingInclusion(sessionId) {
    const ids = [];
    for (const [attemptId, notice] of notices) if (notice.sessionId === sessionId && !notice.includedInRequestId) ids.push(attemptId);
    return ids;
  }

  // The chat was deleted: its notices go with it.
  function dropSession(sessionId) {
    for (const [attemptId, notice] of notices) if (notice.sessionId === sessionId) notices.delete(attemptId);
  }

  return { noteReport, dropSession, markNotified: (id, sessionId) => mark(id, sessionId, 'notified'), dismiss: (id, sessionId) => mark(id, sessionId, 'dismissed'),
    noteIncluded, get, awaitingInclusion };
}

// Subscribes to mail writes. -> unsubscribe. `sessionId` is the chat whose mail just changed.
function watchReportMail(backendService, notices) {
  const messages = backendService?.chatMessages;
  const off = messages?.onMailChanged?.((sessionId) => {
    try { scan(backendService, notices, sessionId); } catch { /* a notice view never breaks mail */ }
  });
  return typeof off === 'function' ? off : () => {};
}

function readMail(backendService, sessionId) {
  const read = createSessionMailStore(backendService.sessionStore).read(sessionId);
  return read.ok ? read.mail : null;
}

function scan(backendService, notices, sessionId) {
  // A parent's turn read a report: its inbox row is included in that turn.
  const waiting = notices.awaitingInclusion(sessionId);
  if (waiting.length) {
    for (const row of readMail(backendService, sessionId)?.inbox || []) {
      const attemptId = row?.envelope?.message_id;
      if (row?.envelope?.kind === 'terminal_report' && waiting.includes(attemptId) && row.context?.state === 'included') {
        notices.noteIncluded(attemptId, row.context.turn_id);
      }
    }
  }
  // A helper's report reached its parent: the helper's outbox record is delivered. A report the parent's turn
  // already read or dropped is old news (the notices are in memory, so a restart forgets them): no notice.
  const summary = backendService.sessionStore?.peekSessionSummary?.(sessionId);
  const parentId = isHelperSession(summary) ? summary.helper_meta?.parent_session_id : '';
  if (!parentId) return;
  let settledInParent = null;
  const alreadySettled = (messageId) => {
    settledInParent = settledInParent || new Set((readMail(backendService, parentId)?.inbox || [])
      .filter((row) => ['included', 'discarded'].includes(row?.context?.state)).map((row) => row?.envelope?.message_id));
    return settledInParent.has(messageId);
  };
  for (const record of readMail(backendService, sessionId)?.outbox || []) {
    const envelope = record?.envelope;
    if (record?.state !== 'delivered' || envelope?.kind !== 'terminal_report' || envelope.destination_session_id !== parentId
      || notices.get(envelope.message_id).available || alreadySettled(envelope.message_id)) continue;
    notices.noteReport({ sessionId: parentId, helperSessionId: sessionId, attemptId: envelope.message_id,
      title: describeHolder(backendService, sessionId).holderTitle, outcome: envelope.report?.outcome });
  }
}

module.exports = { MAX_NOTICES, createCompletionNotices, watchReportMail };
