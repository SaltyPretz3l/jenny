'use strict';

// "Continue in Project Chat →" (row 223 Phase 3, plan section 3.2 "One-click escalation"):
// `team.chat.promote_to_conversation` { channel_id, root_id, project_id, title, note } turns a channel thread into a
// new Project Chat of that channel's project. Team host only; built by the router beside the conversation handlers.
//
// - Who: the router has already run the one authorization function on row `session.create` for `project_id` (a writer
//   of that active team project). This handler adds what the row cannot: the caller still reads the channel
//   (`chat.read`, asked as of now), and the channel is that project's own channel or one of its sub-channels.
// - What: the root must be a live thread root of that channel (`team_promote_root_invalid` otherwise). The new
//   conversation is made through the router's own create (its session cap and one-at-a-time rule), then seeded with
//   one teammate message (`kind: 'team_message'`, Phase 1) by the caller: a quoted, speaker-named excerpt of the thread,
//   its root and its latest replies within LIMITS.PROMOTE_EXCERPT_MAX_CHARS. No model turn runs: the caller asks Jenny
//   when they are ready. Last, the caller's `note` (their own words, sent by the client in their language) is posted as
//   a reply in the thread with a conversation ref to the new Project Chat.
// - Idempotent: the router's receipt holds the whole answer, so an exact retry answers the same conversation.
//
// Answers { ok, session_id, message_id, reply_id }. A reply that could not be posted still answers the conversation,
// with `reply_id: null`. Logs carry ids and reasons only: never a thread's words, a title or a note.

const { hostFailure } = require('../api-contract');
const { LIMITS } = require('./collab-contract');
const { walkThread } = require('./channel-thread-read');
const { appendTeamMessage, messageChange } = require('./conversation-shared');
const { plainLabel } = require('../../services/backend/profile-overview-block');
const { channelProject } = require('../../services/host/team-chat-schema');

const OPERATION = 'team.chat.promote_to_conversation';
const MENTION = /<@(member_[A-Za-z0-9_-]{1,64}|jenny|channel)>/gu;

const invalidRoot = (command) => hostFailure('invalid', 'team_promote_root_invalid', command.request_id);

/**
 * chat(): the team chat store. hostPost(input): the chat commands' host post. speakers(channelId): memberId ->
 * { name }. newSession(command, context, { title, projectId }): the router's create, inside the caller's receipt.
 * authorize, runReceipt, backend, publish, currentRevision: the router's own.
 */
function createChannelPromote({ chat, hostPost, speakers, newSession, authorize, runReceipt, backend, publish, currentRevision }) {
  // The thread's root and replies, oldest first; null when the root is not a live thread root.
  function threadOf(store, channelId, rootId) {
    const thread = walkThread(store, channelId, rootId);
    const root = thread?.root;
    return root && root.id === rootId && root.thread_root_id === null && root.deleted === null ? thread : null;
  }

  // A quoted block per message: `> **Name:** words`, every line quoted, mentions read as names.
  function excerpt(channelId, { root, replies }) {
    const nameOf = speakers(channelId);
    const label = (message) => (message.author.kind === 'jenny' ? 'Jenny'
      : plainLabel(nameOf(message.author.member_id)?.name, 'a teammate'));
    const words = (text) => String(text).replace(MENTION, (_token, id) => (id === 'jenny' ? '@Jenny' : id === 'channel'
      ? '@channel' : `@${plainLabel(nameOf(id)?.name, 'a teammate')}`));
    const block = (message) => `> **${label(message)}:** ${words(message.text).split('\n').join('\n> ')}`;
    const live = (message) => message.deleted === null && (message.author.kind === 'member' || message.author.kind === 'jenny');
    const max = LIMITS.PROMOTE_EXCERPT_MAX_CHARS;
    const first = block(root).slice(0, Math.floor(max / 2));
    const kept = [];
    let used = first.length;
    for (const reply of replies.filter(live).reverse()) {
      const text = block(reply);
      if (used + text.length + 2 > max) break;
      kept.unshift(text);
      used += text.length + 2;
    }
    const skipped = replies.filter(live).length - kept.length;
    return [first, ...(skipped > 0 ? [`> …`] : []), ...kept].join('\n\n');
  }

  async function promote(command, context) {
    const { channel_id: channelId, root_id: rootId, project_id: projectId, title, note } = command.params;
    const memberId = context.actor?.member_id;
    // The authenticated actor names its member (team-http-server.js resolveActor); without one nothing is written.
    if (typeof memberId !== 'string' || !memberId) return hostFailure('forbidden', 'role_forbidden', command.request_id);
    if (channelProject(channelId) !== projectId) return invalidRoot(command);
    // Asked before and again after the channel's load (an await), as of then.
    const readDenial = () => {
      const sees = authorize({ device_id: context.deviceId }, 'chat.read', { kind: 'channel', id: channelId }, command.request_id);
      return sees?.ok === true ? null : (sees?.ok === false ? sees : hostFailure('forbidden', 'role_forbidden', command.request_id));
    };
    const store = chat();
    if (!store) return hostFailure('unavailable', 'team_chat_store_failed', command.request_id);
    const before = readDenial();
    if (before) return before;
    await store.ensureLoaded(channelId);
    const after = readDenial();
    if (after) return after;
    const thread = threadOf(store, channelId, rootId);
    if (!thread) return invalidRoot(command);
    const made = await newSession(command, context, { title: plainLabel(title, 'Project Chat').slice(0, 200), projectId });
    if (made?.ok !== true) return made;
    const sessionId = made.session.session_id;
    const message = backend.sessionStore ? appendTeamMessage(backend.sessionStore, sessionId,
      { memberId, text: excerpt(channelId, thread) }) : null;
    if (!message) return hostFailure('persistence', 'team_message_write_failed', command.request_id, true);
    // No row in the event: nobody has the new conversation open, and the thread's words stay out of events.
    publish('session_changed', messageChange(sessionId, currentRevision(sessionId), 'post', message.id, null));
    const reply = await hostPost({ channelId, actorId: memberId, deviceId: context.deviceId,
      requestId: `promote_${command.request_id}`.slice(0, 128), text: note, threadRootId: rootId, authorKind: 'member',
      refs: [{ kind: 'conversation', session_id: sessionId }] });
    return { ok: true, session_id: sessionId, message_id: message.id, reply_id: reply?.ok === true ? reply.message_id : null };
  }

  return Object.freeze({
    handles: (operation) => operation === OPERATION,
    dispatch: (command, context) => runReceipt(command, context, () => promote(command, context)),
  });
}

module.exports = { createChannelPromote };
