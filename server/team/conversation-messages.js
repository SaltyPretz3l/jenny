'use strict';

const { hostFailure } = require('../api-contract');
const { LIMITS: FIELD_LIMITS, TEAM_MESSAGE_KIND } = require('../../services/backend/team-message-fields');
const { submissionKey } = require('../../services/host/runtime-commands');
const { LIMITS } = require('./collab-contract');
const { appendTeamMessage, createWritePipeline, mentionedIn, messageChange, notifyMentioned } = require('./conversation-shared');
const { SESSION_BUCKET } = require('./event-scope');
const { createRateLimiter } = require('./rate-limit');
const { refRefusal } = require('./ref-access');

/**
 * Row 223 Phase 1 (H1): five team host operations on a project conversation, built beside the redo handlers
 * (command-router-redo.js) for a team host only. A human message is a stored row of kind `team_message`
 * (services/backend/team-message-fields.js): it never starts a turn, holds no lease and never moves the
 * conversation's revision, so a teammate's message cannot fail another member's pending Jenny prompt.
 *
 * Every operation names its project (`project_id`) and its conversation twice (`session_id`, which the registry
 * authorizes through the command envelope, and the same id in the params). The conversation must be in the project
 * and the two ids must agree, else it reads as not existing (`team_not_found`). Registry rows decide who may act
 * (`conversation.message`, `conversation.typing`: a writer of the project); the handler adds only what the registry
 * cannot: the project match, the author-only rule and the message kind. Each check runs again inside the
 * conversation's queue.
 *
 * - `team.project.message.post` { text[, mentions, client_message_id] }: appends the row, authored by the caller.
 *   The text is trimmed (1 to 16000 code points); a mention of a member who cannot read the conversation is dropped.
 *   `refs` (eight at most, refs schema 2) are kept on the row; one the poster cannot read refuses the post.
 *   A repeated `client_message_id` by the same member answers the first post and writes nothing. Each member it
 *   mentions (C12) gets one `teammate_asked` { session_id, project_id, asker_member_id, asked_member_id, message_id }
 *   on their devices alone, the notice row 175's ask already raises. Answers { message_id, revision }.
 * - `.edit` { message_id, text }: the author only; the earlier text joins `edits` (the ten latest). Answers
 *   { message_id, revision }.
 * - `.delete` { message_id }: the author only; the row keeps its place, author and stamp (the stored rule strips the
 *   text). A repeat answers ok and changes nothing.
 * - `.react` { message_id, key, on }: any writer adds or removes their own mark; an emptied key goes; a new key past
 *   twenty is `team_reactions_full`. Not on a deleted message.
 * - `team.project.typing`: one ephemeral `team_conv_typing` { session_id, member_id, at } to the conversation's
 *   audience, one per device and conversation in three seconds (an early repeat answers ok and publishes nothing).
 *
 * A change publishes `session_changed` { session_id, revision, reason: 'message', change, message_id[, message] } to the
 * conversation's audience: `change` is post, edit, delete or react, and `message` is the row as a snapshot shows it
 * (left out when it is too big for an event, then a viewer reads the conversation). Answers and events carry no
 * words beyond that row, and no log line carries any.
 */
const TYPING_LIMIT = Object.freeze({ limit: 1, windowMs: LIMITS.TYPING_INTERVAL_MS, maxKeys: 256 });
const TYPING_EVENT = 'team_conv_typing';
const OPERATIONS = Object.freeze(['team.project.message.post', 'team.project.message.edit', 'team.project.message.delete',
  'team.project.message.react', 'team.project.message.ask_jenny', 'team.project.typing']);
const REASONS = Object.freeze({
  notFound: 'team_message_not_found', deleted: 'team_message_deleted', notAuthor: 'team_message_not_author',
  textInvalid: 'team_message_text_invalid', reactionInvalid: 'team_reaction_invalid', reactionsFull: 'team_reactions_full',
  rateLimit: 'team_rate_limit', writeFailed: 'team_message_write_failed',
});
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

// A message text as the stored rule admits it: well formed, trimmed, 1 to `max` code points (16000 for a message and a
// thread reply). Null when it is not.
function cleanText(value, max = LIMITS.MESSAGE_MAX_CHARS) {
  if (typeof value !== 'string' || (typeof value.isWellFormed === 'function' && !value.isWellFormed())) return null;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= max * 2 && [...trimmed].length <= max ? trimmed : null;
}

// The stored rule's reaction key: a non-ASCII character, no space or control character, 32 units at most.
function isReactionKey(key) {
  return typeof key === 'string' && key.length >= 1 && key.length <= FIELD_LIMITS.REACTION_KEY_MAX
    && !/^\p{ASCII}*$/u.test(key) && !/[\p{Cc}\p{Z}]/u.test(key);
}

// The reactions after `memberId` turns `key` on or off: { reactions }, null when nothing changes, or { full }.
function reacted(current, key, memberId, on) {
  const reactions = current && typeof current === 'object' ? current : {};
  const ids = Array.isArray(reactions[key]) ? reactions[key] : null;
  if (on) {
    if (ids?.includes(memberId)) return null;
    if (!ids && Object.keys(reactions).length >= FIELD_LIMITS.REACTIONS_MAX) return { full: true };
    if ((ids?.length ?? 0) >= FIELD_LIMITS.REACTORS_MAX) return { full: true };
    return { reactions: { ...reactions, [key]: [...(ids ?? []), memberId] } };
  }
  if (!ids?.includes(memberId)) return null;
  const { [key]: _removed, ...rest } = reactions;
  const left = ids.filter((id) => id !== memberId);
  return { reactions: left.length ? { ...rest, [key]: left } : rest };
}

function createConversationMessages({
  backend, conversationGate, receipts, runReceipt, queue, trustedAuthor, publish, currentRevision, bumpRevision, audienceOf, canAdmit,
  allows = () => false, turnQueue = () => null, submitTurn = null, hasThreadReplies = () => false,
}) {
  const typingLimiter = createRateLimiter(TYPING_LIMIT);
  const store = () => backend.sessionStore;

  // The router's check again, plus the conversation's project and its envelope id (conversation-gate.js).
  const gate = (command, context) => conversationGate.gate(command, context);

  const failure = (kind, reason, command, retryable = false) => hostFailure(kind, reason, command.request_id, retryable);

  function rowOf(sessionId, messageId) {
    let rows;
    try { rows = store()?.peekSessionMessages?.(sessionId); } catch { rows = null; }
    return Array.isArray(rows) ? rows.find((row) => row?.id === messageId && row.kind === TEAM_MESSAGE_KIND) ?? null : null;
  }

  const answer = (sessionId, messageId) => ({ ok: true, message_id: messageId, revision: currentRevision(sessionId) });
  // The viewers hear what changed, with the row it left (read back, so it is the stored one).
  const changed = (sessionId, change, messageId) => publish('session_changed',
    messageChange(sessionId, currentRevision(sessionId), change, messageId, rowOf(sessionId, messageId)));

  // A row of the caller's own, still standing: { row } or { failure }.
  function ownRow(command, memberId, { standing = true } = {}) {
    const row = rowOf(command.params.session_id, command.params.message_id);
    if (!row) return { failure: failure('conflict', REASONS.notFound, command) };
    if (row.author?.member_id !== memberId) return { failure: failure('forbidden', REASONS.notAuthor, command) };
    if (standing && row.deleted) return { failure: failure('conflict', REASONS.deleted, command) };
    return { row };
  }

  function append(command, memberId, text) {
    const { session_id: sessionId, mentions, client_message_id: token } = command.params;
    const first = token ? store().peekSessionMessages(sessionId).find((row) => row?.kind === TEAM_MESSAGE_KIND
      && row.client_message_id === token && row.author?.member_id === memberId) : null;
    if (first) return answer(sessionId, first.id);
    const message = appendTeamMessage(store(), sessionId, { memberId, text, token, refs: command.params.refs ?? [],
      mentions: mentionedIn(audienceOf(sessionId), mentions) });
    if (!message) return failure('persistence', REASONS.writeFailed, command, true);
    changed(sessionId, 'post', message.id);
    // C12: each mentioned member, never the author, hears it on their devices alone (row 175's ask notice).
    notifyMentioned(publish, { projectId: command.params.project_id, sessionId, memberId, asked: message.mentions, messageId: message.id });
    return answer(sessionId, message.id);
  }

  function edit(command, memberId, text) {
    const { session_id: sessionId, message_id: messageId } = command.params;
    const own = ownRow(command, memberId);
    if (own.failure) return own.failure;
    // The same words again change nothing: no version joins `edits` and no viewer re-reads.
    if (own.row.content === text) return answer(sessionId, messageId);
    const now = new Date().toISOString();
    // The earlier text, stamped with when it was written (the row's last edit, else the row's own time).
    const wrote = own.row.edited_at ?? own.row.timestamp;
    const earlier = { text: own.row.content, edited_at: ISO.test(wrote) ? wrote : now };
    const edits = [...(Array.isArray(own.row.edits) ? own.row.edits : []), earlier].slice(-LIMITS.MESSAGE_EDITS_MAX);
    if (!store().updateMessage(sessionId, messageId, { content: text, edited_at: now, edits })) {
      return failure('persistence', REASONS.writeFailed, command, true);
    }
    changed(sessionId, 'edit', messageId);
    return answer(sessionId, messageId);
  }

  function remove(command, memberId) {
    const { session_id: sessionId, message_id: messageId } = command.params;
    const own = ownRow(command, memberId, { standing: false });
    if (own.failure) return own.failure;
    if (own.row.deleted) return answer(sessionId, messageId);
    if (!store().updateMessage(sessionId, messageId, { deleted: { by: memberId, at: new Date().toISOString() } })) {
      return failure('persistence', REASONS.writeFailed, command, true);
    }
    changed(sessionId, 'delete', messageId);
    return answer(sessionId, messageId);
  }

  function mark(command, memberId) {
    const { session_id: sessionId, message_id: messageId, key, on } = command.params;
    const row = rowOf(sessionId, messageId);
    if (!row) return failure('conflict', REASONS.notFound, command);
    if (row.deleted) return failure('conflict', REASONS.deleted, command);
    const next = reacted(row.reactions, key, memberId, on);
    if (!next) return answer(sessionId, messageId);
    if (next.full) return failure('limit', REASONS.reactionsFull, command);
    if (!store().updateMessage(sessionId, messageId, { reactions: next.reactions })) {
      return failure('persistence', REASONS.writeFailed, command, true);
    }
    changed(sessionId, 'react', messageId);
    return answer(sessionId, messageId);
  }

  // Row 259 F13: send an existing teammate message to Jenny without creating a duplicate.
  async function askJenny(command, admitted) {
    const { session_id: sessionId, message_id: messageId } = command.params;
    const { memberId, context } = admitted;
    const row = rowOf(sessionId, messageId);
    if (!row) return failure('conflict', REASONS.notFound, command);
    if (row.deleted) return failure('conflict', REASONS.deleted, command);
    const prompt = cleanText(row.content);
    if (!prompt) return failure('invalid', REASONS.textInvalid, command);
    if (typeof submitTurn !== 'function' || !backend.runtimeApplicationService?.submit) {
      return failure('unavailable', 'runtime_unavailable', command);
    }
    // Fail-closed removal check (row 259 RC-02): remove only when author matches AND the host positively confirms zero thread replies.
    const safeToRemove = () => {
      if (row.author?.member_id !== memberId) return false;
      try { return hasThreadReplies(sessionId, messageId) === false; } catch { return false; }
    };
    const tq = typeof turnQueue === 'function' ? turnQueue() : null;
    if (tq?.wants(sessionId)) {
      const queued = tq.enqueue({ ...command, params: { prompt } }, context, { memberId, boardId: null });
      if (!queued?.ok) return queued;
      const removed = safeToRemove() && Boolean(store().removeMessage(sessionId, messageId));
      if (removed) {
        const revision = bumpRevision(sessionId);
        publish('session_changed', { session_id: sessionId, revision, reason: 'chat_saved' });
        return { ...queued, revision, removed: true };
      }
      return { ...queued, removed: false };
    }
    const saved = await submitTurn({
      sessionId, prompt, attachments: [], boardId: undefined, author: trustedAuthor(context),
      idempotencyKey: submissionKey(context.deviceId, command.request_id),
      beforeCommit: () => {
        const again = gate(command, context);
        if (again) { const error = new Error(again.error.reason); error.routerFailure = again; throw error; }
      },
    });
    if (gate(command, context)) {
      bumpRevision(sessionId);
      return failure('conflict', 'operation_indeterminate', command, true);
    }
    if (!saved?.ok) {
      return failure(saved?.error?.reason === 'idempotency_conflict' ? 'conflict' : 'unavailable',
        saved?.error?.reason || 'runtime_submission_refused', command);
    }
    const removed = safeToRemove() && Boolean(store().removeMessage(sessionId, messageId));
    const revision = bumpRevision(sessionId);
    publish('session_changed', { session_id: sessionId, revision, reason: 'chat_saved' });
    return {
      ok: true, accepted: true, durable: true, session_id: saved.session_id,
      work_id: saved.work_id, turn_id: saved.turn_id, work_revision: saved.revision,
      status: saved.status, revision, removed,
    };
  }

  // What a write checks before it queues: { memberId, context, text? } or { failure }.
  function admission(command, context) {
    const refused = gate(command, context);
    if (refused) return { failure: refused };
    const memberId = trustedAuthor(context)?.member_id;
    if (!memberId) return { failure: failure('forbidden', 'member_author_required', command) };
    const { operation, params } = command;
    // Phase 7: a post may link chats, files, messages, boards and decisions the poster can read now (ref-access.js).
    const unreadable = refRefusal(params.refs, (action, resource) => allows(command, context, action, resource), command.request_id);
    if (unreadable) return { failure: unreadable };
    if (operation === 'team.project.message.react' && !isReactionKey(params.key)) {
      return { failure: failure('invalid', REASONS.reactionInvalid, command) };
    }
    if (params.text === undefined) return { memberId, context };
    const text = cleanText(params.text);
    return text ? { memberId, context, text } : { failure: failure('invalid', REASONS.textInvalid, command) };
  }

  const WRITES = Object.freeze({
    'team.project.message.post': (command, admitted) => append(command, admitted.memberId, admitted.text),
    'team.project.message.edit': (command, admitted) => edit(command, admitted.memberId, admitted.text),
    'team.project.message.delete': (command, admitted) => remove(command, admitted.memberId),
    'team.project.message.react': (command, admitted) => mark(command, admitted.memberId),
    'team.project.message.ask_jenny': (command, admitted) => askJenny(command, admitted),
  });

  // A post, an edit and asking Jenny grow the conversation's record.
  const write = createWritePipeline({ receipts, runReceipt, queue, canAdmit, admission, writes: WRITES,
    post: 'team.project.message.post', grows: ['team.project.message.post', 'team.project.message.edit', 'team.project.message.ask_jenny'] });

  function typing(command, context) {
    const refused = gate(command, context);
    if (refused) return refused;
    const memberId = trustedAuthor(context)?.member_id;
    if (!memberId) return failure('forbidden', 'member_author_required', command);
    const sessionId = command.params.session_id;
    if (typingLimiter.take(`${context.deviceId}:${sessionId}`) !== true) return { ok: true };
    const audience = audienceOf(sessionId);
    if (audience instanceof Set && audience.size) {
      publish(TYPING_EVENT, { session_id: sessionId, member_id: memberId, at: new Date().toISOString() },
        { audience, bucket: `${SESSION_BUCKET}${sessionId}`, ephemeral: true });
    }
    return { ok: true };
  }

  function dispatch(command, context) {
    return command.operation === 'team.project.typing' ? typing(command, context) : write(command, context);
  }

  return Object.freeze({ handles: (operation) => OPERATIONS.includes(operation), dispatch });
}

module.exports = { OPERATIONS, REASONS, cleanText, createConversationMessages, isReactionKey, reacted };
