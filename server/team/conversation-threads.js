'use strict';

const crypto = require('node:crypto');

const { hostFailure } = require('../api-contract');
const { TEAM_MESSAGE_KIND } = require('../../services/backend/team-message-fields');
const { LIMITS } = require('./collab-contract');
const { newCollabId, validateThreadsDoc } = require('./collab-schemas');
const { REASONS: MESSAGE_REASONS, cleanText, isReactionKey, reacted } = require('./conversation-messages');
const { createWritePipeline, mentionedIn, notifyMentioned } = require('./conversation-shared');

/**
 * Row 223 Phase 2: side-threads on the rows of a team host's project conversation, built beside the message
 * operations (conversation-messages.js) on a team host only and stored apart from the conversation
 * (conversation-threads-store.js), so a thread is human talk that never reaches Jenny's prompt (C6): the only way in
 * is a member bringing an excerpt into the main composer.
 *
 * A thread hangs from one main-timeline row, named by `root_id` and `root_kind`:
 *   message   a teammate's message or a prompt (a user row of the conversation, by its id)
 *   turn      a Jenny turn (a row carrying that `turn_id`)
 *   plan      a plan (a `plan_document` row, by its id)
 *   approval  an approval card (waiting in this conversation, or one of its saved receipts)
 * The root must exist when the thread's first reply is posted; a thread then outlives its root (a regenerated turn,
 * a deleted message) until the conversation goes. At the cap of 500 threads, threads whose root is gone are dropped
 * before a new one is refused (`team_thread_limit`); 200 replies is a thread's cap, deleted ones counted.
 *
 * Registry rows decide who may act (`conversation.thread.read`: any reader of the project, team read-only members
 * too; `conversation.thread`: a writer), through the one conversation gate (conversation-gate.js); the handler adds
 * only what the registry cannot: the project match, the root, the author-only rule (C7: readers never write).
 *
 * - `team.project.thread.read` { [root_id] }: without a root, `threads` (each `{ root_id, root_kind, reply_count,
 *   last_reply_at, rev }`, threads with replies only; `rev` is the document's, so a client can tell which of two
 *   readings is newer); with one, `thread` (the stored thread, or null).
 * - `.post` { root_id, root_kind, text[, mentions][, attachment_ids] }: appends a reply by the caller, opening the thread
 *   when it is the first. Text as a message's (trimmed, 1 to 16000 code points). A mention is kept as a message's is
 *   (members who read the conversation, each once) and each one kept hears it as `teammate_asked` on their devices
 *   alone, never the author. Row 223 L73: up to four files this device staged, resolved by the ask's own resolver and
 *   rule (`resolveAttachments`); any refusal refuses the post with the resolver's word and keeps nothing. Their bytes are
 *   copied beside the thread (conversation-thread-files.js) before the reply is written, and removed if it is not; the
 *   reply holds their public records as `attachments`. Answers { root_id, reply_id, reply_count, rev }.
 * - `.edit` { root_id, reply_id, text }: the author only; the earlier text joins `edits` (the ten latest); the
 *   mentions stay and nobody is told again.
 * - `.delete` { root_id, reply_id }: the author only; the reply keeps its place and stamp, and nothing else (its files'
 *   bytes are removed once the stub is written).
 * - `.react` { root_id, reply_id, key, on }: any writer adds or removes their own mark (the message rule).
 *
 * Each change publishes `team_conv_thread_changed` { session_id, root_id, root_kind, reply_count, last_reply_at, rev }
 * to the conversation's audience: ids and counts, never text. Words the message operations answer are reused for the
 * same refusals; a reply that is not there reads `team_message_not_found`.
 */
const OPERATIONS = Object.freeze(['team.project.thread.read', 'team.project.thread.post', 'team.project.thread.edit',
  'team.project.thread.delete', 'team.project.thread.react']);
const EVENT = 'team_conv_thread_changed';
const REASONS = Object.freeze({
  ...MESSAGE_REASONS,
  limit: 'team_thread_limit', rootNotFound: 'team_thread_root_not_found', unavailable: 'team_thread_unavailable',
  writeFailed: 'team_thread_write_failed',
});
const summaryOf = (thread) => ({ root_id: thread.root_id, root_kind: thread.root_kind, reply_count: thread.reply_count,
  last_reply_at: thread.last_reply_at });

/**
 * audienceOf(sessionId): the members who may read the conversation (a Set), to keep a mention only for one of them;
 * without it no mention is kept.
 */
function createConversationThreads({
  backend, conversationGate, receipts, runReceipt, queue, trustedAuthor, publish, canAdmit, threads, approvalKnown,
  audienceOf = () => null, resolveAttachments = null,
}) {
  const failure = (kind, reason, command, retryable = false) => hostFailure(kind, reason, command.request_id, retryable);

  // The conversation's rows, or null when they cannot be read (then no root is known and no thread is dropped).
  function rowsOf(sessionId) {
    try {
      const rows = backend.sessionStore?.peekSessionMessages?.(sessionId);
      return Array.isArray(rows) ? rows : null;
    } catch { return null; }
  }

  // Whether a main-timeline row of this kind and id is in the conversation now.
  function rootKnown(sessionId, rootId, kind, rows = rowsOf(sessionId)) {
    if (kind === 'approval') return approvalKnown(sessionId, rootId) === true;
    if (!rows) return false;
    if (kind === 'turn') return rows.some((row) => row?.turn_id === rootId);
    if (kind === 'plan') return rows.some((row) => row?.id === rootId && row.kind === 'plan_document');
    return rows.some((row) => row?.id === rootId && row.role === 'user' && (!row.kind || row.kind === 'message' || row.kind === TEAM_MESSAGE_KIND));
  }

  // ---- the document ----

  // The changed thread and the document holding it, checked by the frozen validator before anything is written.
  function save(command, doc, thread, index) {
    const sessionId = command.params.session_id;
    const next = { ...doc, rev: doc.rev + 1, threads: doc.threads.map((entry, at) => (at === index ? thread : entry)) };
    if (index === doc.threads.length) next.threads.push(thread);
    if (validateThreadsDoc({ ...next, threads: [thread] }, sessionId).ok !== true) {
      return failure('invalid', REASONS.textInvalid, command);
    }
    const written = threads.write(sessionId, next);
    if (written === 'too_large') return failure('limit', REASONS.limit, command);
    if (written !== 'ok') return failure('persistence', REASONS.writeFailed, command, true);
    // A conversation deleted while this reply was written takes its threads with it now (the delete runs outside
    // this queue); a start's prune catches anything left.
    if (!backend.sessionStore?.peekSessionSummary?.(sessionId)) {
      threads.remove(sessionId);
      return failure('forbidden', 'team_not_found', command);
    }
    publish(EVENT, { session_id: sessionId, ...summaryOf(thread), rev: next.rev });
    return { next, thread };
  }

  // { doc, index, thread } for the named thread, or { failure }.
  function located(command) {
    const loaded = threads.read(command.params.session_id);
    if (!loaded.ok) return { failure: failure('unavailable', REASONS.unavailable, command, true) };
    const index = loaded.doc.threads.findIndex((thread) => thread.root_id === command.params.root_id);
    return { doc: loaded.doc, index, thread: index < 0 ? null : loaded.doc.threads[index] };
  }

  // A reply the caller may change: { doc, index, thread, at, reply } or { failure }.
  function ownReply(command, memberId, { author = true, standing = true } = {}) {
    const found = located(command);
    if (found.failure) return found;
    const at = found.thread ? found.thread.replies.findIndex((reply) => reply.id === command.params.reply_id) : -1;
    if (at < 0) return { failure: failure('conflict', REASONS.notFound, command) };
    const reply = found.thread.replies[at];
    if (author && reply.author.member_id !== memberId) return { failure: failure('forbidden', REASONS.notAuthor, command) };
    if (standing && reply.deleted) return { failure: failure('conflict', REASONS.deleted, command) };
    return { ...found, at, reply };
  }

  const withReply = (thread, at, reply) => {
    const replies = thread.replies.map((entry, index) => (index === at ? reply : entry));
    return { ...thread, replies, reply_count: replies.filter((entry) => entry.deleted === null).length };
  };
  const answer = (saved, replyId) => (saved.next ? { ok: true, root_id: saved.thread.root_id, reply_id: replyId,
    reply_count: saved.thread.reply_count, rev: saved.next.rev } : saved);
  // A change that changes nothing answers as the stored thread stands.
  const unchanged = (own) => ({ ok: true, root_id: own.thread.root_id, reply_id: own.reply.id, reply_count: own.thread.reply_count,
    rev: own.doc.rev });

  // ---- writes ----

  // Threads past the cap whose root is gone, dropped to make room: the document without them, or null.
  function withoutOrphans(sessionId, doc) {
    const rows = rowsOf(sessionId);
    if (!rows) return null;
    const kept = doc.threads.filter((thread) => rootKnown(sessionId, thread.root_id, thread.root_kind, rows));
    return kept.length < LIMITS.THREADS_PER_CONVERSATION_MAX ? { ...doc, threads: kept } : null;
  }

  // Row 223 L73: the post's staged files resolved as an ask's are (this device's, not expired), re-admitted after the
  // wait, within the conversation's byte bound, then copied: { attachments, undo } or { failure }; nothing kept on a failure.
  async function keepFiles(command, admitted, doc) {
    const { session_id: sessionId, attachment_ids: ids } = command.params;
    if (!threads.files) return { failure: failure('unavailable', REASONS.unavailable, command, true) };
    if (ids.length > LIMITS.THREAD_REPLY_ATTACHMENTS_MAX) return { failure: failure('limit', 'attachment_selection_limit', command) };
    if (typeof resolveAttachments !== 'function') return { failure: failure('invalid', 'attachment_resolver_required', command) };
    let resolved;
    try { resolved = await resolveAttachments(ids, { sessionId, deviceId: admitted.context.deviceId }); } catch { resolved = null; }
    if (resolved?.ok === false) {
      return { failure: failure(resolved.error?.kind ?? 'invalid', resolved.error?.reason ?? 'attachment_resolution_failed', command,
        resolved.error?.retryable === true) };
    }
    const list = resolved?.ok === true ? resolved.attachments : resolved;
    if (!Array.isArray(list) || list.length !== ids.length) return { failure: failure('invalid', 'attachment_resolution_failed', command) };
    const again = admission(command, admitted.context);
    if (again.failure) return { failure: again.failure };
    const adding = list.reduce((sum, item) => sum + (Number.isSafeInteger(item?.sizeBytes) ? item.sizeBytes : Infinity), 0);
    if (threads.files.liveFileBytes(doc) + adding > threads.files.bytesMax) return { failure: failure('limit', REASONS.limit, command) };
    threads.files.sweep(sessionId, doc); // leftovers of a crash or a failed removal go before new bytes come
    const kept = threads.files.keep(sessionId, list);
    return kept.ok ? kept : { failure: failure(kept.kind, kept.reason, command, kept.kind === 'persistence') };
  }

  async function post(command, admitted) {
    const { memberId, text, mentions } = admitted;
    const { session_id: sessionId, root_id: rootId, root_kind: rootKind } = command.params;
    const found = located(command);
    if (found.failure) return found.failure;
    let { doc, index, thread } = found;
    if (!thread) {
      if (!rootKnown(sessionId, rootId, rootKind)) return failure('conflict', REASONS.rootNotFound, command);
      if (doc.threads.length >= LIMITS.THREADS_PER_CONVERSATION_MAX) {
        doc = withoutOrphans(sessionId, doc);
        if (!doc) return failure('limit', REASONS.limit, command);
      }
      index = doc.threads.length;
      thread = { root_id: rootId, root_kind: rootKind, created_at: new Date().toISOString(), reply_count: 0,
        last_reply_at: null, replies: [] };
    } else if (thread.root_kind !== rootKind) {
      return failure('conflict', REASONS.rootNotFound, command);
    }
    if (thread.replies.length >= LIMITS.REPLIES_PER_THREAD_MAX) return failure('limit', REASONS.limit, command);
    const files = command.params.attachment_ids?.length ? await keepFiles(command, admitted, doc) : null;
    if (files?.failure) return files.failure;
    const at = new Date();
    const reply = { id: newCollabId('thr_', at.getTime(), crypto.randomBytes), author: { kind: 'member', member_id: memberId },
      text, created_at: at.toISOString(), edited_at: null, edits: [], reactions: {}, deleted: null,
      ...(mentions.length ? { mentions } : {}), ...(files ? { attachments: files.attachments } : {}) };
    const grown = { ...thread, replies: [...thread.replies, reply], reply_count: thread.reply_count + 1,
      last_reply_at: reply.created_at };
    const saved = save(command, doc, grown, index);
    if (!saved.next) files?.undo();
    if (saved.next) notifyMentioned(publish, { projectId: command.params.project_id, sessionId, memberId, asked: mentions, messageId: reply.id });
    return answer(saved, reply.id);
  }

  function edit(command, memberId, text) {
    const own = ownReply(command, memberId);
    if (own.failure) return own.failure;
    const { reply } = own;
    if (reply.text === text) return unchanged(own);
    const now = new Date().toISOString();
    const edits = [...reply.edits, { text: reply.text, edited_at: reply.edited_at ?? reply.created_at }].slice(-LIMITS.MESSAGE_EDITS_MAX);
    return answer(save(command, own.doc, withReply(own.thread, own.at, { ...reply, text, edited_at: now, edits }), own.index), reply.id);
  }

  function remove(command, memberId) {
    const own = ownReply(command, memberId, { standing: false });
    if (own.failure) return own.failure;
    const { reply } = own;
    if (reply.deleted) return unchanged(own);
    const { mentions: _mentions, attachments = [], ...kept } = reply;
    const gone = { ...kept, text: '', edits: [], reactions: {}, deleted: { by: memberId, at: new Date().toISOString() } };
    const saved = save(command, own.doc, withReply(own.thread, own.at, gone), own.index);
    // The bytes go once the stub is written; a file left by a failed removal is never served (no live reply names it).
    if (saved.next && attachments.length) threads.files?.drop(command.params.session_id, attachments.map((file) => file.id));
    return answer(saved, reply.id);
  }

  function mark(command, memberId) {
    const own = ownReply(command, memberId, { author: false });
    if (own.failure) return own.failure;
    const next = reacted(own.reply.reactions, command.params.key, memberId, command.params.on);
    if (!next) return unchanged(own);
    if (next.full) return failure('limit', REASONS.reactionsFull, command);
    return answer(save(command, own.doc, withReply(own.thread, own.at, { ...own.reply, reactions: next.reactions }), own.index),
      own.reply.id);
  }

  // What a write checks before it queues, and again inside: { memberId, context, text?, mentions? } or { failure }.
  function admission(command, context) {
    const refused = conversationGate.gate(command, context);
    if (refused) return { failure: refused };
    const memberId = trustedAuthor(context)?.member_id;
    if (!memberId) return { failure: failure('forbidden', 'member_author_required', command) };
    const { operation, params } = command;
    if (operation === 'team.project.thread.react' && !isReactionKey(params.key)) {
      return { failure: failure('invalid', REASONS.reactionInvalid, command) };
    }
    if (params.text === undefined) return { memberId, context };
    const text = cleanText(params.text, LIMITS.REPLY_MAX_CHARS);
    if (!text) return { failure: failure('invalid', REASONS.textInvalid, command) };
    return { memberId, context, text, mentions: mentionedIn(audienceOf(params.session_id), params.mentions) };
  }

  const WRITES = Object.freeze({
    'team.project.thread.post': (command, admitted) => post(command, admitted),
    'team.project.thread.edit': (command, admitted) => edit(command, admitted.memberId, admitted.text),
    'team.project.thread.delete': (command, admitted) => remove(command, admitted.memberId),
    'team.project.thread.react': (command, admitted) => mark(command, admitted.memberId),
  });

  // A post and an edit grow the thread file.
  const write = createWritePipeline({ receipts, runReceipt, queue, canAdmit, admission, writes: WRITES,
    post: 'team.project.thread.post', grows: ['team.project.thread.post', 'team.project.thread.edit'] });

  function read(command, context) {
    const refused = conversationGate.gate(command, context);
    if (refused) return refused;
    const loaded = threads.read(command.params.session_id);
    if (!loaded.ok) return failure('unavailable', REASONS.unavailable, command, true);
    const rootId = command.params.root_id;
    if (rootId === undefined) return { ok: true, rev: loaded.doc.rev, threads: threads.summaries(command.params.session_id) };
    return { ok: true, rev: loaded.doc.rev, thread: loaded.doc.threads.find((thread) => thread.root_id === rootId) ?? null };
  }

  function dispatch(command, context) {
    return command.operation === 'team.project.thread.read' ? read(command, context) : write(command, context);
  }

  return Object.freeze({ handles: (operation) => OPERATIONS.includes(operation), dispatch,
    // The conversation's thread summaries for its snapshot ([] while the store cannot be read), kept per document.
    summaries: (sessionId) => threads.summaries(sessionId), remove: (sessionId) => threads.remove(sessionId) });
}

module.exports = { createConversationThreads };
