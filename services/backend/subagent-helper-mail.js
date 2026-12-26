'use strict';

/* Row 257 checkpoint 1D: the owner's message to a unified helper. A unified helper runs its own turn in
 * its own session, so the parent's in-process message queue never reaches it. The message goes to the
 * helper session as a person's mail from the parent chat (the chat-messaging own-helper rule), and its
 * receipt follows that mail: queued while it waits, included once the helper's turn read it, and not
 * delivered once that turn is over without it. A link is dropped as soon as its receipt is final. */

const { derivedUuid } = require('./chat-proposal-session-records');
const { createSessionMailStore } = require('./session-mail-store');
const { isHelperSession } = require('./session-type');
const { helpersOf } = require('./helper-session-list');

const CHILD_WORK_ID_RE = /^childwork_[0-9a-f]{64}$/;
const MAX_CALL_SCAN = 32; // a chat's newest helpers looked at for a placeholder id (a call spawns at most 3)
// The delegate task id ends `:task:<ordinal>`.
const taskOrdinal = (childTaskId) => Number(/:task:(\d{1,2})$/.exec(String(childTaskId || ''))?.[1] || 0);

const MAX_LINKS = 256;
const MAX_GUIDANCE = 256;
// A send that may still land (a retried write) reads as unknown, never as refused.
const UNKNOWN_SEND_REASONS = new Set(['persistence_failure', 'unavailable']);
const UNREAD = Object.freeze({ status: 'not_delivered', reason: 'settled_before_inclusion', final: true });

// A UUID gesture id from the attempt and action: a retried action replays its mail, never sends twice.
const gestureIdFor = (attemptId, actionId) => derivedUuid('subagent_message', attemptId, actionId);

function readMail(sessionStore, sessionId) {
  if (!sessionStore || typeof sessionId !== 'string' || !sessionId) return null;
  try {
    const read = createSessionMailStore(sessionStore).read(sessionId);
    return read.ok ? read.mail : null;
  } catch { return null; }
}

const fromParent = (envelope, parentSessionId) => envelope?.kind === 'user_message' && envelope.source_session_id === parentSessionId;

// The owner messages a helper's turn read, for its report: a person's message from the parent that is in
// the helper's transcript (written with the turn's terminal) or included in its inbox. Bounded. With `turnId`, only
// that turn's rows count (a continuation's copied history holds its source's notes, Wave 3).
function guidanceCount(sessionStore, helperSessionId, parentSessionId, turnId = null) {
  const ids = new Set();
  try {
    const record = sessionStore?.peekSession?.(helperSessionId) || null;
    for (const row of Array.isArray(record?.messages) ? record.messages : []) {
      if (row?.role === 'context' && row.kind === 'session_message' && fromParent(row.session_message, parentSessionId)
        && (!turnId || row.turn_id === turnId)) {
        ids.add(row.session_message.message_id);
      }
    }
  } catch { /* the inbox still counts */ }
  for (const row of readMail(sessionStore, helperSessionId)?.inbox || []) {
    if (row?.context?.state === 'included' && fromParent(row.envelope, parentSessionId)) ids.add(row.envelope.message_id);
  }
  return Math.min(ids.size, MAX_GUIDANCE);
}

// `onStatus(link, {status, reason})` applies a receipt change; `log(level, event, details)` is ids-only.
function createHelperMail(backendService, { onStatus = () => {}, log = () => {} } = {}) {
  const links = new Map(); // `${attemptId}:${actionId}` -> { attemptId, actionId, parentSessionId, helperSessionId, operationId }
  let unsubscribe = null;
  let subscribedTo = null;
  const store = () => backendService?.sessionStore;

  // The helper session that work runs in when it is this binding's own helper, verified from the runtime work (the
  // same delegate call, and the same task when `ordinal` is given) and the store (a helper of the binding's chat).
  function provedSession(workId, binding, ordinal = 0) {
    try {
      const work = backendService?.sessionRuntime?.store?.get?.(workId);
      const sessionId = typeof work?.session_id === 'string' ? work.session_id : '';
      const call = work?.input?.request?.runtimeHelper;
      if (!sessionId || call?.tool_call_id !== binding.toolCallId || call?.parent_session_id !== binding.sessionId
        || (ordinal && (call?.ordinal !== ordinal || call?.parent_request_id !== binding.streamId))) return '';
      const summary = store()?.peekSessionSummary?.(sessionId);
      return isHelperSession(summary) && summary.helper_meta?.parent_session_id === binding.sessionId ? sessionId : '';
    } catch { return ''; }
  }

  // This binding's unified helper as { workId, sessionId }, or null. Row 257 1F: until the helper's first progress
  // frame the binding carries the sidecar's placeholder id, so a queued helper is found by its call and task.
  function unifiedHelperFor(binding) {
    const helperId = typeof binding?.helperId === 'string' ? binding.helperId : '';
    if (CHILD_WORK_ID_RE.test(helperId)) {
      const sessionId = provedSession(helperId, binding);
      return sessionId ? { workId: helperId, sessionId } : null;
    }
    const ordinal = taskOrdinal(binding?.childTaskId);
    if (!ordinal || !binding?.toolCallId) return null;
    for (const summary of helpersOf(store(), binding.sessionId).slice(0, MAX_CALL_SCAN)) {
      const workId = summary.helper_meta?.helper_id;
      const sessionId = CHILD_WORK_ID_RE.test(workId || '') ? provedSession(workId, binding, ordinal) : '';
      if (sessionId) return { workId, sessionId };
    }
    return null;
  }

  const running = (sessionId) => {
    try { return backendService?.sessionRuntime?.hasSessionWork?.(sessionId) === true; } catch { return false; }
  };

  // The receipt the link's mail warrants now (`final` drops the link), or null to leave it as it is.
  function statusOf(link, ended) {
    const op = readMail(store(), link.parentSessionId)?.outbox?.find((record) => record.operation_id === link.operationId);
    if (op?.state === 'failed' || op?.state === 'cancelled') return { status: 'not_delivered', reason: 'delivery_failed', final: true };
    if (op?.state !== 'delivered') return ended ? UNREAD : null; // still pending: unknown until it lands or the turn ends
    const messageId = op.envelope?.message_id;
    const state = readMail(store(), link.helperSessionId)?.inbox?.find((row) => row.envelope?.message_id === messageId)?.context?.state;
    if (state === 'included') return { status: 'included', reason: '', final: true };
    if (state === 'excluded_by_user') return { status: 'not_delivered', reason: 'excluded', final: true };
    // Reserved: the turn is reading it, and the turn's settle marks it included or gives it back.
    if (state === 'reserved' || (state === 'queued' && !ended)) return { status: 'queued', reason: '', final: false };
    return UNREAD;
  }

  // `endedSession`: a helper whose runtime work just finished (its work may still read as live for a moment).
  function refresh(matches, endedSession = '') {
    for (const [key, link] of links) {
      if (!matches(link)) continue;
      const next = statusOf(link, link.helperSessionId === endedSession || !running(link.helperSessionId));
      if (!next) continue;
      try { onStatus(link, next); } catch { /* a receipt view must not break mail */ }
      if (next.final) links.delete(key);
    }
  }

  function subscribe() {
    const messages = backendService?.chatMessages;
    if (unsubscribe && subscribedTo === messages) return;
    try { unsubscribe?.(); } catch { /* the old service is gone */ }
    unsubscribe = null;
    const off = messages?.onMailChanged?.((sessionId) => {
      refresh((link) => link.helperSessionId === sessionId || link.parentSessionId === sessionId);
    });
    if (typeof off === 'function') { unsubscribe = off; subscribedTo = messages; }
  }

  function remember(link) {
    const key = `${link.attemptId}:${link.actionId}`;
    links.delete(key);
    links.set(key, link);
    while (links.size > MAX_LINKS) links.delete(links.keys().next().value);
  }

  // -> the sidecar control answer shape: { ok, status: 'queued' | 'unknown' | 'rejected', reason }.
  async function send(binding, helperSessionId, actionId, text) {
    const messages = backendService?.chatMessages;
    if (!messages) return { ok: false, status: 'rejected', reason: 'unavailable' };
    subscribe();
    let prepared;
    try {
      prepared = await messages.prepare({
        schema_version: 1, source_session_id: binding.sessionId, destination_session_id: helperSessionId,
        body: text, gesture_id: gestureIdFor(binding.attemptId, actionId),
      });
    } catch { prepared = null; }
    if (!prepared?.ok) return { ok: false, status: 'rejected', reason: prepared?.reason || 'unavailable' };
    const link = { attemptId: binding.attemptId, actionId, parentSessionId: binding.sessionId, helperSessionId,
      operationId: prepared.operation_id };
    let sent;
    try { sent = await messages.send({ schema_version: 1, operation_id: prepared.operation_id }); } catch { sent = null; }
    if (sent?.ok && sent.operation?.state === 'delivered') {
      remember(link);
      return { ok: true, status: 'queued' };
    }
    if ((sent?.ok && sent.operation?.state === 'pending') || !sent || UNKNOWN_SEND_REASONS.has(sent.reason)) {
      remember(link);
      log('WARN', 'subagent.helper_message_unknown', { attemptId: binding.attemptId });
      return { ok: false, status: 'unknown', reason: 'delivery_unknown' };
    }
    return { ok: false, status: 'rejected', reason: sent.reason || 'unavailable' };
  }

  // Before an attempt settles: bring its receipts up to the helper's mail. -> the action ids that can still
  // land (their helper keeps running, as after a background hand-off), which the settle must leave queued.
  function settle(attemptId) {
    if (!links.size) return new Set();
    refresh((link) => link.attemptId === attemptId);
    return new Set([...links.values()].filter((link) => link.attemptId === attemptId).map((link) => link.actionId));
  }

  // The runtime finished a helper's work: its unread receipts become not delivered.
  function helperEnded(helperSessionId) {
    if (links.size) refresh((link) => link.helperSessionId === helperSessionId, helperSessionId);
  }

  function dispose() {
    try { unsubscribe?.(); } catch { /* nothing to release */ }
    unsubscribe = null;
    subscribedTo = null;
    links.clear();
  }

  return { unifiedHelperFor, send, settle, helperEnded, dispose };
}

module.exports = { createHelperMail, gestureIdFor, guidanceCount };
