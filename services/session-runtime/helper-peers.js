'use strict';

// Row 257 Wave 6: messages between the helpers of one run. Which helpers may write to each other is read from the
// store and the runtime at every step (list, prepare, accept, delivery), never from model text: two helpers of one
// root run, for the same chat and project, both still working, while the owner has it switched on. A message is
// another model's words, so a specialist that one of them may have reached keeps no notes for the rest of its run.

const { isHelperSession } = require('../backend/session-type');
const { helpersOf, ownMessages } = require('../backend/helper-session-list');
const { INCLUDED_ROW_KIND } = require('../backend/session-message-envelope');
const { createSessionMailStore } = require('../backend/session-mail-store');
const { turnRootsEnabled } = require('./helper-root');
const { TERMINAL } = require('./terminal-retention-contract');

const PEER_MESSAGE_TOOL = 'message_helper';
const MAX_PEER_MESSAGE_BYTES = 4096;
// An unread message is not in a helper's context yet; these are, or are about to be.
const SEEN = new Set(['reserved', 'included']);

/** The flag and the owner's Settings switch (unreadable reads as off). */
function peerMessagesEnabled(service) {
  if (!turnRootsEnabled(service) || service.featureFlags.subagent_sibling_messaging !== true || !service.chatMessages) return false;
  try { return service.configService?.getChatUiState?.()?.helpersMessage !== false; } catch (_error) { return false; }
}

const metaOf = (summary) => (isHelperSession(summary) && !summary.archived_at ? summary.helper_meta : null);
const summaryOf = (service, sessionId) => service.sessionStore?.peekSessionSummary?.(sessionId) || null;
// The helper's own work, not `hasSessionWork`: that also counts a finished helper its root run still refers to.
function working(service, meta) {
  const work = service.sessionRuntime?.store?.get(meta.helper_id);
  return Boolean(work) && !TERMINAL.has(work.status) && work.control_request?.kind !== 'cancel';
}
const sameRun = (a, b) => Boolean(a.root_run_id) && a.root_run_id === b.root_run_id && a.parent_session_id === b.parent_session_id;

/** Whether one helper may write to another now. Never throws. */
function arePeers(service, fromId, toId) {
  try {
    if (fromId === toId || !peerMessagesEnabled(service)) return false;
    const [from, to] = [summaryOf(service, fromId), summaryOf(service, toId)];
    const [a, b] = [metaOf(from), metaOf(to)];
    return Boolean(a && b) && sameRun(a, b) && (from.project_id || null) === (to.project_id || null)
      && working(service, a) && working(service, b);
  } catch (_error) { return false; }
}

/** The helpers this one may write to now, oldest first. */
function peersOf(service, sessionId) {
  const meta = metaOf(summaryOf(service, sessionId));
  return meta ? helpersOf(service.sessionStore, meta.parent_session_id).filter((row) => arePeers(service, sessionId, row.id)).reverse() : [];
}

/**
 * Whether a helper that starts now is offered the tool: it was started beside others, or another of its run still works.
 * Started before others that wait for it to end (one local slot), it has nobody to write to.
 */
function offersPeerMessages(service, sessionId, request) {
  if (!peerMessagesEnabled(service)) return false;
  try { return (request?.runtimeHelper?.count > 1 && request.runtimeHelperInTurn !== true) || peersOf(service, sessionId).length > 0; } catch (_error) { return false; }
}

// Whether this helper itself was sent another helper's words: in its mailbox, or in its own transcript once the mailbox
// let the record go. What cannot be read any more counts.
function wasSent(service, mail, row) {
  const chatId = row.helper_meta.parent_session_id;
  const read = mail.read(row.id);
  if (!read.ok || row.helper_pruned_at) return true;
  if (read.mail.inbox.some((record) => SEEN.has(record.context.state) && record.envelope.source_session_id !== chatId)) return true;
  const session = service.sessionStore.peekSession?.(row.id) || service.sessionStore.getSession(row.id);
  return !session || ownMessages(session).some((message) => message.kind === INCLUDED_ROW_KIND && message.session_message?.source_session_id !== chatId);
}

/**
 * Whether another helper's message may have reached this helper: it, or the attempt it continues, was sent one. Not
 * gated on the switch: words already read stay read.
 */
function reachedByPeer(service, sessionId) {
  const own = summaryOf(service, sessionId);
  if (!isHelperSession(own) || !own.helper_meta) return false;
  const chatId = own.helper_meta.parent_session_id;
  const mail = createSessionMailStore(service.sessionStore);
  const attempts = new Set();
  for (let id = sessionId; id && !attempts.has(id);) {
    attempts.add(id);
    const row = summaryOf(service, id);
    if (!isHelperSession(row) || row.helper_meta?.parent_session_id !== chatId || wasSent(service, mail, row)) return true;
    const { attempt } = row.helper_meta;
    id = attempt && attempt.mode !== 'fresh' ? attempt.source_session_id : '';
  }
  return false;
}

module.exports = { MAX_PEER_MESSAGE_BYTES, PEER_MESSAGE_TOOL, arePeers, offersPeerMessages, peerMessagesEnabled, peersOf, reachedByPeer };
