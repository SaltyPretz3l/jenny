'use strict';

/* services/chat-messaging-agent.js - the agent-authored half of addressed session messaging (row 59
 * checkpoint 5b-2): what the `session_message` model tool calls.
 *   listAgentTargets  destinations covered by a live directional grant, the immediate parent a linked chat
 *                     reports to (reporting-only unless a grant also covers it), and the Jenny chat;
 *   agentPrepare      an immutable `prepared` agent_message operation, idempotent by (incarnation, turn,
 *                     tool call), at most 8 new sends per source turn, 16 KiB body;
 *   agentSend         ONE mutation that re-reads the source and the authorization, spends a grant or
 *                     records a one-off approval (or a Jenny-chat allow rule, row 87), moves the operation
 *                     to `pending` with a coordination receipt, then delivers through the existing delivery
 *                     transaction;
 *   agentCancel       cancels a still-prepared operation (the deny / timeout path);
 *   agentRead         an included inbox message of this chat (never queued, excluded or reserved mail);
 *   agentListInbox    this chat's own inbox, newest first, with 280-character previews (row 69); it never
 *                     marks anything read.
 * Every state change is one synchronous mail mutation with no await inside. Diagnostics carry ids and
 * reason tokens only, never message bodies, titles or purposes.
 */

const E = require('./backend/session-message-envelope');
const {
  MAIL_LIMITS, authorizationBlocked, computeCounts, countAgentSendsForTurn, findAgentOperation, isLiveGrant, outboxCapacity,
  pruneMail,
} = require('./backend/session-mail-records');
const { appendReceipt, buildReceipt } = require('./backend/coordination-receipts');
const contract = require('./chat-messaging-contract');
const { agentOnceAuthorization, bestLiveGrant, modelGrant } = require('./chat-messaging-grants');
const { projectSessionRef } = require('./chat-messaging-recipients');
const { PRIMARY_CHAT_LIMITS, isRuleId } = require('./shell-config-primary-chat');
const { sortedInbox } = require('./chat-messaging-projection');
const { MAX_PEER_MESSAGE_BYTES } = require('./session-runtime/helper-peers');

const { fail, succeed } = contract;
const SEND_METHOD = 'session_message.send';
const PREVIEW_CHARS = 280;
const DAY_MS = 24 * 60 * 60 * 1000;
const INBOX_STATES = Object.freeze({ queued: 'queued', reserved: 'queued', included: 'included',
  excluded_by_user: 'discarded', discarded: 'discarded' });
const hasKeys = (value, keys) => contract.isPlainObject(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

// A one-off consent never uses the rule namespace, so only a rule send can spend (or count toward) a rule.
function validAuthorization(value) {
  // Row 257 1D: a turn's own live helper needs no card; acceptSend re-checks that it still is one.
  // Row 257 Wave 6: so does a helper's message to another of its run.
  if (hasKeys(value, ['kind'])) return ['own_helper', 'helper_peer'].includes(value.kind);
  if (hasKeys(value, ['kind', 'grant_id'])) return value.kind === 'grant' && contract.validUuid(value.grant_id);
  if (hasKeys(value, ['kind', 'rule_id'])) return value.kind === 'rule' && isRuleId(value.rule_id);
  return hasKeys(value, ['kind', 'consent_event_id']) && value.kind === 'once' && E.isId(value.consent_event_id)
    && contract.ruleIdFromConsent(value.consent_event_id) === null;
}

function createAgentOps({
  mail, getSessionSummary = () => null, getProjectName = () => null, isContinuable = () => true, now = () => new Date(),
  createId, notify = () => {}, storeFailure, runDelivery, projectOperation, projectInboxPage = () => [], track = () => {},
  isRuleLive = () => false, // row 87: the Jenny chat's allow rule is still live (fail closed)
  getPrimarySessionId = () => null,
  // Row 257 1D: (summary, sourceSessionId) -> true for a live helper of that chat; (sourceSessionId) -> its helpers.
  ownHelper = () => false, listOwnHelpers = () => [],
  // Row 257 Wave 6: (fromSessionId, toSessionId) -> true for two working helpers of one run; (sessionId) -> the others.
  helperPeer = () => false, listHelperPeers = () => [],
}) {
  const continuable = (sessionId) => {
    const summary = getSessionSummary(sessionId);
    try { return Boolean(summary) && isContinuable(summary) !== false; } catch { return false; }
  };
  const isOwnHelper = (sessionId, sourceSessionId) => {
    try { return ownHelper(getSessionSummary(sessionId), sourceSessionId) === true; } catch { return false; }
  };
  const isPeer = (sourceSessionId, sessionId) => {
    try { return helperPeer(sourceSessionId, sessionId) === true; } catch { return false; }
  };
  const destinationView = (sessionId) => {
    const ref = projectSessionRef(sessionId, getSessionSummary(sessionId), getProjectName);
    return { session_id: sessionId, title: ref.title ?? '', project_label: ref.project_name };
  };
  const endpoint = (read, sessionId) => ({ id: sessionId, incarnation: read.session_incarnation, project_id: read.project_id });

  // The bound source: a readable, unfrozen chat whose incarnation is the one the tool call carries.
  function readSource(sourceSessionId, sourceIncarnation) {
    if (!contract.validSessionId(sourceSessionId) || !E.isId(sourceIncarnation)) return fail('invalid_request');
    const read = mail.read(sourceSessionId);
    if (!read.ok) return fail(read.reason === 'not_found' ? 'not_found' : 'unavailable');
    if (read.frozen) return fail('unavailable', { currentRevision: read.coordination_revision });
    if (read.session_incarnation !== sourceIncarnation) return fail('stale_operation', { currentRevision: read.coordination_revision });
    return { ok: true, read };
  }

  // The recipient must exist, be unarchived, continuable and addressable, or be a live helper of the
  // sending chat (row 257 1D), or another helper of the sending helper's run (`peer`, Wave 6).
  // -> {ok:true, read} | failure envelope.
  function readDestination(destinationSessionId, sourceSessionId, peer = false) {
    const read = mail.read(destinationSessionId);
    if (!read.ok) return fail(read.reason === 'not_found' ? 'recipient_deleted' : 'unavailable');
    if (read.frozen || !read.session_incarnation) return fail('unavailable');
    if (read.archived) return fail('recipient_archived');
    const open = peer ? isPeer(sourceSessionId, destinationSessionId)
      : continuable(destinationSessionId) || isOwnHelper(destinationSessionId, sourceSessionId);
    if (!open) return fail('recipient_ineligible');
    return { ok: true, read };
  }

  // ---- list_targets -----------------------------------------------------------------

  // A grant still names the destination chat as it is now (same incarnation and project).
  function grantTarget(auth, sessionId) {
    const summary = getSessionSummary(sessionId);
    if (!summary || summary.archived_at || !continuable(sessionId)) return null;
    const matches = summary.session_incarnation === auth.destination_session_incarnation
      && (summary.project_id || null) === auth.destination_project_id;
    return matches ? auth : null;
  }

  async function listAgentTargets({ sourceSessionId, sourceIncarnation } = {}) {
    const bound = readSource(sourceSessionId, sourceIncarnation);
    if (!bound.ok) return bound;
    const { read } = bound;
    const at = now();
    const entries = new Map(); // destination id -> grant | null
    const live = read.mail.authorizations.filter((auth) => isLiveGrant(auth, at) && auth.source_session_id === sourceSessionId
      && auth.source_session_incarnation === read.session_incarnation && auth.source_project_id === read.project_id);
    for (const auth of live) {
      const id = auth.destination_session_id;
      const best = bestLiveGrant(read.mail, {
        source: endpoint(read, sourceSessionId),
        destination: { id, incarnation: auth.destination_session_incarnation, project_id: auth.destination_project_id },
        now: at,
      });
      if (grantTarget(best, id)) entries.set(id, best);
    }
    const addIfOpen = (id) => {
      const summary = getSessionSummary(id);
      if (!entries.has(id) && summary && !summary.archived_at && continuable(id)) entries.set(id, null);
    };
    const parentId = getSessionSummary(sourceSessionId)?.spawned_from?.parent_session_id;
    if (parentId && read.mail.reporting_enabled === true) addIfOpen(parentId);
    // Owner decision 2026-11-08: any chat can write to the Jenny chat. Without a grant each send still takes the card.
    let primaryId = null;
    try { primaryId = getPrimarySessionId() || null; } catch { primaryId = null; }
    if (primaryId && primaryId !== sourceSessionId) addIfOpen(primaryId);
    // Row 257 1D: this chat's live helpers, verified from the store and the runtime, never from model text.
    const helpers = new Set();
    const own = (() => { try { return listOwnHelpers(sourceSessionId) || []; } catch { return []; } })();
    for (const summary of own) {
      const id = summary?.id;
      if (typeof id === 'string' && !entries.has(id) && isOwnHelper(id, sourceSessionId)) { entries.set(id, null); helpers.add(id); }
    }
    const targets = [...entries].map(([id, grant]) => ({
      ...destinationView(id), free_form_allowed: grant !== null || id === primaryId || helpers.has(id), grant: modelGrant(grant),
      ...(helpers.has(id) ? { own_helper: true } : {}),
    })).sort((a, b) => (a.title === b.title ? (a.session_id < b.session_id ? -1 : 1) : (a.title < b.title ? -1 : 1)));
    return succeed({ targets });
  }

  // Row 257 Wave 6: the other helpers of a helper's run that still work, by title. Only their names and ids.
  async function listPeerTargets({ sourceSessionId, sourceIncarnation } = {}) {
    const bound = readSource(sourceSessionId, sourceIncarnation);
    if (!bound.ok) return bound;
    try { return succeed({ targets: listHelperPeers(sourceSessionId).map((summary) => destinationView(summary.id)) }); } catch { return fail('unavailable'); }
  }

  // ---- prepare ----------------------------------------------------------------------

  function prepareResult(record, read, created, at) {
    const { envelope } = record;
    const grant = bestLiveGrant(read.mail, {
      source: endpoint(read, envelope.source_session_id),
      destination: { id: envelope.destination_session_id, incarnation: envelope.destination_session_incarnation, project_id: envelope.destination_project_id },
      now: at,
    });
    return succeed({
      operation_id: record.operation_id,
      envelope_sha256: E.envelopeSha256(envelope),
      created,
      state: record.state,
      grant: modelGrant(grant),
      destination: destinationView(envelope.destination_session_id),
      own_helper: !continuable(envelope.destination_session_id) && isOwnHelper(envelope.destination_session_id, envelope.source_session_id),
    });
  }

  function validPrepare(args) {
    return contract.validSessionId(args.destinationSessionId) && E.isId(args.turnId) && E.isId(args.toolCallId)
      && E.validateBody(args.body).ok;
  }

  async function agentPrepare(args = {}) {
    if (!validPrepare(args)) return fail('invalid_request');
    const { sourceSessionId, sourceIncarnation, turnId, toolCallId, destinationSessionId, body } = args;
    const bound = readSource(sourceSessionId, sourceIncarnation);
    if (!bound.ok) return bound;
    const { read } = bound;
    const identity = { incarnation: sourceIncarnation, turnId, toolCallId };
    const at = now();
    const existing = findAgentOperation(read.mail, identity);
    if (existing) {
      const same = existing.envelope.destination_session_id === destinationSessionId && existing.envelope.body === body;
      return same ? prepareResult(existing, read, false, at) : fail('idempotency_conflict', { currentRevision: read.coordination_revision });
    }
    if (sourceSessionId === destinationSessionId) return fail('self_send');
    // `peer` (Wave 6) is set by the helpers' own tool; a helper reaches nothing but its run, by any tool.
    const peer = args.peer === true;
    if (peer && Buffer.byteLength(body, 'utf8') > MAX_PEER_MESSAGE_BYTES) return fail('body_too_long');
    if (read.archived || (!peer && !continuable(sourceSessionId))) return fail('source_ineligible', { currentRevision: read.coordination_revision });
    const destination = readDestination(destinationSessionId, sourceSessionId, peer);
    if (!destination.ok) return destination;
    const envelope = E.buildAgentEnvelope({
      message_id: createId(),
      source: { session_id: sourceSessionId, session_incarnation: read.session_incarnation, project_id: read.project_id },
      destination: { session_id: destinationSessionId, session_incarnation: destination.read.session_incarnation, project_id: destination.read.project_id },
      turnId,
      body,
      created_at: at,
    });
    if (!envelope) return fail('unavailable');
    const record = {
      envelope,
      operation_id: createId(),
      gesture_id: null,
      tool_call_id: toolCallId,
      authorization_id: null,
      state: 'prepared',
      prepared_at: at.toISOString(),
      expires_at: new Date(at.getTime() + MAIL_LIMITS.prepared_expiry_ms).toISOString(),
      send_requested_at: null,
      delivered_at: null,
      destination_receipt_id: null,
      last_error: null,
      restore_requires_confirmation: false,
    };
    const result = mail.mutate(sourceSessionId, ({ mail: current, session }) => {
      if (findAgentOperation(current, identity)) return { abort: { reason: 'exists' } };
      if (session.archived || session.session_incarnation !== sourceIncarnation || session.project_id !== read.project_id) {
        return { abort: { reason: 'stale_operation' } };
      }
      const next = pruneMail(current, { now: at });
      if (countAgentSendsForTurn(next, identity) >= MAIL_LIMITS.agent_sends_per_turn) return { abort: { reason: 'turn_send_limit' } };
      if (outboxCapacity(next, envelope).full) return { abort: { reason: 'sender_backpressure' } };
      next.outbox.push(record);
      return { mail: next };
    });
    if (!result.ok) {
      if (result.aborted && result.reason === 'exists') return agentPrepare(args);
      return storeFailure(result);
    }
    track(record.operation_id, sourceSessionId);
    notify(sourceSessionId);
    return prepareResult(record, { ...read, mail: result.mail }, true, at);
  }

  // ---- send -------------------------------------------------------------------------

  // Spends the named grant: -> {authorizations, authorizationId} | {reason}.
  function spendGrant(current, grantId, envelope, session, at) {
    const index = current.authorizations.findIndex((auth) => auth.authorization_id === grantId && auth.kind === 'agent_directional');
    if (index < 0) return { reason: 'authorization_required' };
    const auth = current.authorizations[index];
    const ends = {
      source: { session_incarnation: session.session_incarnation, project_id: session.project_id },
      destination: { session_incarnation: envelope.destination_session_incarnation, project_id: envelope.destination_project_id },
    };
    if (authorizationBlocked(auth, envelope, ends, at)) {
      const ended = auth.revoked_at !== null || Date.parse(auth.expires_at) <= at.getTime();
      return { reason: ended ? 'authorization_revoked' : 'authorization_required' };
    }
    if (auth.remaining_sends < 1) return { reason: 'authorization_required' };
    const authorizations = current.authorizations.slice();
    authorizations[index] = { ...auth, remaining_sends: auth.remaining_sends - 1 };
    return { authorizations, authorizationId: grantId };
  }

  // The state a send may start from: a prepared operation, or one that failed `authorization_revoked`
  // (a fresh approval re-pends the SAME operation and body, never a replacement message).
  function sendableState(op, at) {
    if (op.state === 'prepared') return op.expires_at !== null && Date.parse(op.expires_at) <= at.getTime() ? 'expired' : null;
    return op.state === 'failed' && op.last_error?.reason === 'authorization_revoked' ? null : 'stale_operation';
  }

  // Row 87 D5: the rule-authorized sends of this source in the rolling day, counted inside the accept mutation.
  function ruleSendsToday(current, consentEventId, sourceSessionId, at) {
    const since = at.getTime() - DAY_MS;
    return current.authorizations.filter((auth) => auth.kind === 'agent_once' && auth.consent_event_id === consentEventId
      && auth.source_session_id === sourceSessionId && Date.parse(auth.created_at) > since).length;
  }

  // A rule send: the rule is live and under its daily cap -> {authorizations} | {reason}.
  function spendRule(current, op, ruleId, authorizationId, at) {
    let live;
    try { live = isRuleLive(ruleId) === true; } catch { live = false; }
    if (!live) return { reason: 'rule_not_live' };
    const consentEventId = contract.RULE_CONSENT_PREFIX + ruleId;
    if (ruleSendsToday(current, consentEventId, op.envelope.source_session_id, at) >= PRIMARY_CHAT_LIMITS.rule_message_sends_per_day) {
      return { reason: 'rule_cap_reached' };
    }
    return { authorizations: [...current.authorizations, agentOnceAuthorization(op, authorizationId, consentEventId, at)] };
  }

  function acceptSend({ mail: current, session, coordination_revision: revision, coordination_receipts: receipts },
    { operationId, authorization, at }) {
    const index = current.outbox.findIndex((record) => record.operation_id === operationId);
    const op = index < 0 ? null : current.outbox[index];
    if (!op || op.envelope.kind !== 'agent_message') return { abort: { reason: 'stale_operation' } };
    if (['pending', 'delivered'].includes(op.state)) return { abort: { reason: 'replay' } };
    const unsendable = sendableState(op, at);
    if (unsendable) return { abort: { reason: unsendable } };
    const { envelope } = op;
    if (session.session_incarnation !== envelope.source_session_incarnation || session.project_id !== envelope.source_project_id) {
      return { abort: { reason: 'stale_operation' } };
    }
    if (session.archived) return { abort: { reason: 'source_ineligible' } };
    let { authorizations } = current;
    let authorizationId = createId();
    if (authorization.kind === 'own_helper') {
      if (!isOwnHelper(envelope.destination_session_id, envelope.source_session_id)) return { abort: { reason: 'authorization_required' } };
      authorizations = [...authorizations, agentOnceAuthorization(op, authorizationId, `own_helper:${envelope.destination_session_id}`, at)];
    } else if (authorization.kind === 'helper_peer') {
      if (!isPeer(envelope.source_session_id, envelope.destination_session_id)) return { abort: { reason: 'recipient_ineligible' } };
      authorizations = [...authorizations, agentOnceAuthorization(op, authorizationId, `helper_peer:${envelope.destination_session_id}`, at)];
    } else if (authorization.kind === 'grant') {
      const spent = spendGrant(current, authorization.grant_id, envelope, session, at);
      if (spent.reason) return { abort: { reason: spent.reason } };
      ({ authorizations, authorizationId } = spent);
    } else if (authorization.kind === 'rule') {
      const spent = spendRule(current, op, authorization.rule_id, authorizationId, at);
      if (spent.reason) return { abort: { reason: spent.reason } };
      ({ authorizations } = spent);
    } else {
      authorizations = [...authorizations, agentOnceAuthorization(op, authorizationId, authorization.consent_event_id, at)];
    }
    const outbox = current.outbox.slice();
    outbox[index] = { ...op, state: 'pending', authorization_id: authorizationId, send_requested_at: at.toISOString(), last_error: null };
    const receipt = buildReceipt({
      mutationId: createId(),
      method: SEND_METHOD,
      args: { operation_id: operationId, authorization_kind: authorization.kind, authorization_id: authorizationId },
      resourceKind: 'outbox_operation',
      resourceId: operationId,
      acceptedRevision: revision + 1,
      now: at,
    });
    return { mail: { ...current, outbox, authorizations }, coordination_receipts: appendReceipt(receipts, receipt, { now: at }) };
  }

  async function agentSend({ sourceSessionId, operationId, authorization } = {}) {
    if (!contract.validSessionId(sourceSessionId) || !contract.validUuid(operationId) || !validAuthorization(authorization)) {
      return fail('invalid_request');
    }
    const at = now();
    const result = mail.mutate(sourceSessionId, (context) => acceptSend(context, { operationId, authorization, at }));
    if (!result.ok && !(result.aborted && result.reason === 'replay')) return storeFailure(result);
    if (result.ok) notify(sourceSessionId);
    track(operationId, sourceSessionId);
    return runDelivery(sourceSessionId, operationId, result.ok);
  }

  // ---- cancel -----------------------------------------------------------------------

  // Only a still-prepared operation cancels here (deny / timeout): once approved it follows the delivery rules.
  async function agentCancel({ sourceSessionId, operationId } = {}) {
    if (!contract.validSessionId(sourceSessionId) || !contract.validUuid(operationId)) return fail('invalid_request');
    const result = mail.mutate(sourceSessionId, ({ mail: current }) => {
      const index = current.outbox.findIndex((record) => record.operation_id === operationId);
      const op = index < 0 ? null : current.outbox[index];
      if (!op || op.envelope.kind !== 'agent_message' || !['prepared', 'cancelled'].includes(op.state)) return { abort: { reason: 'stale_operation' } };
      if (op.state === 'cancelled') return { mail: current };
      const outbox = current.outbox.slice();
      outbox[index] = { ...op, state: 'cancelled', last_error: null };
      return { mail: { ...current, outbox } };
    });
    if (!result.ok) return storeFailure(result);
    if (!result.noop) notify(sourceSessionId);
    const operation = result.mail.outbox.find((record) => record.operation_id === operationId);
    return succeed({ created: !result.noop, operation: projectOperation(operation) });
  }

  // ---- read -------------------------------------------------------------------------

  // An inbox message already included in an admitted turn of this chat. Queued, excluded and reserved
  // mail, another chat's inbox and unknown ids all read as not_found.
  async function agentRead({ sourceSessionId, sourceIncarnation, messageId } = {}) {
    if (!contract.validUuid(messageId)) return fail('invalid_request');
    const bound = readSource(sourceSessionId, sourceIncarnation);
    if (!bound.ok) return bound;
    const record = bound.read.mail.inbox.find((entry) => entry.envelope.message_id === messageId);
    return record && record.context.state === 'included' ? succeed({ envelope: record.envelope }) : fail('not_found');
  }

  // ---- list_inbox -------------------------------------------------------------------

  // This chat's own mail only: queued (and reserved) mail reads as queued, included as included, and a
  // discard receipt or a user exclusion as discarded. A discarded message counts as seen. Only included
  // mail carries a preview: queued text waits for its admitted turn and excluded text stays unread
  // (the same line agentRead draws).
  function inboxView(item) {
    const envelope = item.envelope || null;
    const state = INBOX_STATES[item.context?.state] || 'queued';
    return {
      message_id: item.message_id,
      kind: envelope?.kind ?? null,
      from: { session_id: item.source?.session_id ?? envelope?.source_session_id ?? null, title: item.source?.title ?? null },
      created_at: envelope?.created_at ?? null,
      state,
      read: state === 'discarded' || item.read_at !== null,
      preview: state === 'included' && typeof envelope?.body === 'string' ? envelope.body.slice(0, PREVIEW_CHARS) : '',
    };
  }

  async function agentListInbox({ sourceSessionId, sourceIncarnation, limit = 20 } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) return fail('invalid_request');
    const bound = readSource(sourceSessionId, sourceIncarnation);
    if (!bound.ok) return bound;
    const { mail: current } = bound.read;
    const newest = sortedInbox(current).reverse();
    const messages = projectInboxPage(sourceSessionId, newest.slice(0, limit).map((entry) => entry.record)).map(inboxView);
    return succeed({ messages, counts: { ...computeCounts(current), discarded: current.discarded.length },
      truncated: newest.length > limit });
  }

  return { agentCancel, agentListInbox, agentPrepare, agentRead, agentSend, listAgentTargets, listPeerTargets };
}

module.exports = { createAgentOps };
