'use strict';

// Row 272: a team host's project tickets, put together once (team-collab-host.js): the store, the commands, what Jenny reads of them,
// and the port that reads her replies.
//
// `attach(backend)` sets `backend.ticketReplies`, which the session runtime's chat adapter tells of a completed turn. Only a team host
// sets it, so a desktop chat's `tickets` block stays text. The reply is what followed the newest message a member sent. The prompter is
// the member the turn ran for (`author`: after Regenerate not always who wrote the message, JB-395), else that message's author. All of
// it is read in the caller's own tick, before another turn can begin.

const { memberAuthor } = require('../../../services/backend/message-author');
const { createTicketCommands, ticketsEnabled } = require('./ticket-commands');
const { createTicketContext } = require('./ticket-context');
const { validateDrafts } = require('./ticket-proposals');
const { createTicketStore } = require('./ticket-store');

const attempt = (read, fallback = null) => { try { return read(); } catch { return fallback; } };

// The newest turn's reply: { text, messageId, prompter }, or null when no member's turn ended with words.
function newestReply(rows, author = null) {
  if (!Array.isArray(rows)) return null;
  const start = rows.findLastIndex((row) => row?.role === 'user' && !row.kind);
  const prompter = start < 0 ? null : (memberAuthor(author?.member_id) ?? memberAuthor(rows[start].author?.member_id))?.member_id ?? null;
  const replies = rows.slice(start + 1).filter((row) => row?.role === 'assistant' && typeof row.content === 'string' && row.content.trim() !== '' && row.id);
  return prompter && replies.length > 0 ? { prompter, messageId: String(replies.at(-1).id), text: replies.map((row) => row.content).join('\n\n') } : null;
}

/** members: the member store. chat(): the chat store. backend(): the host's backend. The rest as ticket-commands.js takes them. */
function createTicketHost({ userDataPath, members, audit, authorize, publish, chat, backend, channelAudience, sessionAudience, nameOf, logger, clock, env, storage = null, storageLimits = null, diskRoots = null, statfs = null }) {
  const enabled = ticketsEnabled(env);
  const store = createTicketStore({ userDataPath, logger, clock, validateDrafts, storage, limits: storageLimits, diskRoots, statfs });
  const sessions = () => backend()?.sessionStore ?? null;
  const commands = createTicketCommands({ store, directory: members.directory, audit, authorize, publish, chat, sessions, channelAudience, sessionAudience,
    projects: () => (members.snapshot()?.projects ?? []).filter((row) => row.state === 'active').map((row) => row.project_id), logger, clock, enabled });
  const context = createTicketContext({ store, enabled, mayRead: commands.mayRead, nameOf });

  const replies = Object.freeze({
    async completed({ sessionId, author = null } = {}) {
      const projectId = attempt(() => sessions()?.peekSessionSummary?.(sessionId)?.project_id ?? null);
      const reply = projectId ? newestReply(attempt(() => sessions().peekSessionMessages(sessionId)), author) : null;
      if (!reply) return false;
      const { prompter } = reply;
      return commands.suggest({ projectId, prompter, text: reply.text, source: { kind: 'turn', session_id: sessionId, message_id: reply.messageId },
        stillAllowed: () => commands.memberReads(prompter, projectId) });
    },
  });

  // An @Jenny reply in a channel that was given this section (channel-jenny.js).
  const channel = Object.freeze({
    section: context.forChannel,
    record: ({ section, deviceId, memberId, channelId, messageId, text }) => commands.suggest({ projectId: section.projectId, prompter: memberId, text,
      read: true, source: { kind: 'message', channel_id: channelId, message_id: messageId }, stillAllowed: () => commands.mayRead(deviceId, section.projectId) }),
  });

  return Object.freeze({
    commands, channel, forChat: context.forChat, work: commands.work, noteChange: commands.noteChange,
    attach(host) {
      if (!enabled) return () => {};
      host.ticketReplies = replies;
      return () => { if (host.ticketReplies === replies) delete host.ticketReplies; };
    },
    removeProject: store.remove,
    start(isLive) {
      const pruned = store.prune(isLive);
      store.start();
      return pruned;
    },
    dispose: store.dispose,
  });
}

module.exports = { createTicketHost, newestReply };
