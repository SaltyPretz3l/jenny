'use strict';

// Row 257 checkpoint 1C: a background helper reports its turn's ending to its parent chat through a
// report-back slot in its own session mail; the existing terminal-report code converts, delivers and
// wakes. That slot, or the report it became once the turn ended, is the one durable fact that makes a
// helper detached from its parent's wait.
const { createSessionMailStore } = require('./session-mail-store');
const { derivedUuid } = require('./chat-proposal-session-records');
const { releaseReservation, reserveReportBack } = require('./session-report-records');

// A structural peek at the raw mail (no normalization): true from the reservation on, for good.
function owesHelperReport(sessionStore, sessionId, turnId) {
  const mail = typeof sessionStore?.peekSession === 'function' ? sessionStore.peekSession(sessionId)?.session_mail : null;
  if (!mail || typeof mail !== 'object') return false;
  return (Array.isArray(mail.report_reservations) && mail.report_reservations.some(entry => entry?.turn_id === turnId))
    || (Array.isArray(mail.outbox) && mail.outbox.some(record => record?.envelope?.kind === 'terminal_report'
      && record.envelope.source_turn_id === turnId));
}

// Reserves the helper turn's report to its parent chat. -> { ok: true } (also when already reserved)
// or { ok: false, reason }. Nothing is written when the parent chat is gone or no service can deliver.
function reserveHelperReport(service, { sessionId, turnId, parentSessionId } = {}) {
  if (typeof service?.chatMessages?.convertReport !== 'function') return { ok: false, reason: 'unavailable' };
  const store = createSessionMailStore(service.sessionStore);
  const parent = store.read(parentSessionId);
  if (!parent.ok || parent.frozen) return { ok: false, reason: 'parent_unavailable' };
  const result = store.mutate(sessionId, ({ mail, session }) => {
    const next = reserveReportBack(mail, {
      childSessionId: sessionId, childIncarnation: session.session_incarnation, parentSessionId,
      parentIncarnation: parent.session_incarnation, messageId: derivedUuid('helper_report', sessionId, turnId),
      turnId, now: new Date(),
    });
    const reason = next.skip || next.refused;
    return reason ? { abort: { reason } } : { mail: next.mail };
  });
  if (result.ok) {
    if (!result.noop) service.chatMessages.notify?.(sessionId);
    return { ok: true };
  }
  const reason = String(result.abort?.reason || result.reason || 'unavailable');
  return reason === 'already_reserved' ? { ok: true } : { ok: false, reason };
}

// Undoes a reservation whose helper was never published. Never throws.
function releaseHelperReport(service, { sessionId, turnId } = {}) {
  try {
    createSessionMailStore(service.sessionStore).mutate(sessionId, ({ mail }) => ({ mail: releaseReservation(mail, turnId) }));
  } catch (_error) { /* The slot is inert without a turn; helper retention removes the session. */ }
}

module.exports = { owesHelperReport, releaseHelperReport, reserveHelperReport };
