'use strict';

const crypto = require('node:crypto');

const { hostFailure } = require('../api-contract');
const { MEMBER_ID_PATTERN } = require('../../services/backend/message-author');
const { LIMITS: FIELD_LIMITS, TEAM_MESSAGE_KIND } = require('../../services/backend/team-message-fields');
const { projectMessage } = require('../session-snapshots');
const { createRateLimiter } = require('./rate-limit');

/**
 * What a team host's teammate messages (conversation-messages.js), side-thread replies (conversation-threads.js) and a
 * promoted channel thread (channel-promote.js) share, written once:
 *
 * - `createWritePipeline`: the order every write passes. A repeat the receipts hold answers first; the admission check
 *   runs; a write that grows the conversation's record waits on disk pressure; the member's own rate limit (30 posts
 *   and 60 other writes a minute) is taken; then the write runs inside its receipt and the conversation's queue, with
 *   the admission checked again there.
 * - `appendTeamMessage`: the stored row of a teammate's message, appended without touching the conversation's preview or
 *   the writer's draft.
 * - `mentionedIn`, `notifyMentioned`: a mention is kept only for a member who may read the conversation, and each one
 *   kept hears it on their own devices, never the author.
 * - `messageChange`: the `session_changed` payload of a changed teammate message, with the one closed row when it is
 *   small enough to send, so a viewer's client can apply the change without reading the conversation again.
 */
const POST_LIMIT = Object.freeze({ limit: 30, windowMs: 60_000, maxKeys: 64 });
const MUTATION_LIMIT = Object.freeze({ limit: 60, windowMs: 60_000, maxKeys: 64 });
// A row larger than this is not sent in the event: the client reads the conversation instead.
const EVENT_ROW_MAX_BYTES = 64 * 1024;

/**
 * receipts, runReceipt, queue, canAdmit: the router's own. admission(command, context): { memberId, ... } or
 * { failure }. writes: operation -> (command, admitted) => answer. post: the operation under the post limit. grows:
 * the operations that add to the conversation's record. Answers write(command, context).
 */
function createWritePipeline({ receipts, runReceipt, queue, canAdmit, admission, writes, post, grows }) {
  const postLimiter = createRateLimiter(POST_LIMIT);
  const mutationLimiter = createRateLimiter(MUTATION_LIMIT);
  return async function write(command, context) {
    const previous = receipts.lookup(command, context.deviceId);
    if (previous.found) return previous.result;
    const early = admission(command, context);
    if (early.failure) return early.failure;
    if (grows.includes(command.operation) && !canAdmit()) {
      return hostFailure('unavailable', 'disk_pressure', command.request_id, true);
    }
    const limiter = command.operation === post ? postLimiter : mutationLimiter;
    if (!limiter.take(early.memberId)) return hostFailure('limit', 'team_rate_limit', command.request_id);
    return runReceipt(command, context, () => queue.run(command.params.session_id, async () => {
      const admitted = admission(command, context);
      return admitted.failure ?? writes[command.operation](command, admitted);
    }));
  };
}

const newMessageId = () => `msg_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

/** Appends a teammate's message by `memberId`; answers the row as written, or null when the store refused it. */
function appendTeamMessage(store, sessionId, { memberId, text, mentions = [], token = null, refs = [] }) {
  const message = { id: newMessageId(), role: 'user', kind: TEAM_MESSAGE_KIND, content: text,
    author: { kind: 'member', member_id: memberId }, timestamp: new Date().toISOString(), mentions,
    ...(token ? { client_message_id: token } : {}), ...(refs.length ? { refs } : {}) };
  // The preview stays: a deleted message's words must not outlive it in the conversation list; the draft is another member's.
  return store.appendMessage(sessionId, message, { updatePreview: false, keepDraft: true }) ? message : null;
}

/** The members of `mentions` (at most 16, each once) that read the conversation (`audience` is a Set of member ids). */
function mentionedIn(audience, mentions) {
  if (!(audience instanceof Set) || !Array.isArray(mentions)) return [];
  return [...new Set(mentions)].filter((id) => MEMBER_ID_PATTERN.test(id) && audience.has(id)).slice(0, FIELD_LIMITS.MENTIONS_MAX);
}

/** Each member of `asked` but the author hears one `teammate_asked` naming `messageId`, on their devices alone. */
function notifyMentioned(publish, { projectId, sessionId, memberId, asked, messageId }) {
  for (const id of asked) {
    if (id === memberId) continue;
    publish('teammate_asked', { session_id: sessionId, project_id: projectId, asker_member_id: memberId,
      asked_member_id: id, message_id: messageId }, { audience: new Set([id]), bucket: `project:${projectId}` });
  }
}

/**
 * The `session_changed` payload of `change` ('post', 'edit', 'delete' or 'react') to the teammate message `messageId`.
 * `row` is the stored row after the change; the event carries it as a snapshot shows it (`message`) while it fits.
 */
function messageChange(sessionId, revision, change, messageId, row) {
  const message = row ? projectMessage(row) : null;
  const fits = message && Buffer.byteLength(JSON.stringify(message), 'utf8') <= EVENT_ROW_MAX_BYTES;
  return { session_id: sessionId, revision, reason: 'message', change, message_id: messageId, ...(fits ? { message } : {}) };
}

module.exports = { appendTeamMessage, createWritePipeline, mentionedIn, messageChange, notifyMentioned };
