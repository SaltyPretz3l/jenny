'use strict';

// Row 272: the links between a ticket and what people said. A ticket may name the message it was made from (a channel message, or a
// row of a Project Chat); nothing is written on the message itself, whose `refs` are a closed list an older client checks.
//
// - `readable(source, deviceId)`: the maker can read that message now, through its own row of the one authorization function.
// - `shared(source, audience)`: every member who can read the project can read that conversation, so the link tells nobody of a
//   conversation they are not in. A direct conversation never passes. What does not pass is left out of the ticket.
// - `list(...)`: the tickets made from one conversation's messages, the ticket a Project Chat belongs to and Jenny's waiting drafts
//   there, for a caller who can read both that conversation and each ticket's project; anything else reads as nothing.

const { hostFailure } = require('../../api-contract');
const { channelKind } = require('../../../services/host/team-chat-schema');

const TICKETS_MAX = 200;
const DRAFTS_MAX = 50;
const READ_MAX = 200;
const attempt = (read, fallback = null) => { try { return read(); } catch { return fallback; } };

/**
 * store: ticket-store.js. chat(): the chat store. sessions(): the session store. authorize: the one authorization function.
 * channelAudience(channelId), sessionAudience(sessionId): who may read it now, a Set. visibleProjects(deviceId): the ids of the
 * projects whose tickets that device may read now. shown(project, conversation): its waiting drafts and which of Jenny's replies there
 * read the tickets (ticket-proposals.js).
 */
function createTicketSources({ store, chat, sessions, authorize, channelAudience, sessionAudience, visibleProjects, shown }) {
  const may = (deviceId, action, resource) => attempt(() => authorize({ device_id: deviceId }, action, resource)?.ok === true, false);
  const conversationOf = (source) => (source.kind === 'message' ? source.channel_id : source.session_id);
  const mayReadConversation = (deviceId, { channelId, sessionId }) => (channelId !== undefined
    ? may(deviceId, 'chat.read', { kind: 'channel', id: channelId }) : may(deviceId, 'session.read', { kind: 'session', id: sessionId }));

  function readable(source, deviceId) {
    if (source.kind === 'message') {
      if (!mayReadConversation(deviceId, { channelId: source.channel_id })) return false;
      const read = attempt(() => chat()?.getMessage?.(source.channel_id, source.message_id));
      return read?.ok === true && Boolean(read.message) && read.message.deleted === null;
    }
    if (!mayReadConversation(deviceId, { sessionId: source.session_id })) return false;
    const rows = attempt(() => sessions()?.peekSessionMessages?.(source.session_id), []);
    return Array.isArray(rows) && rows.some((row) => (row?.id === source.message_id || row?.turn_id === source.message_id)
      && row.kind !== 'team_message_rejected' && !(row.kind === 'team_message' && row.deleted));
  }

  function shared(source, audience) {
    if (source.kind === 'message' && channelKind(source.channel_id) === 'dm') return false;
    const readers = attempt(() => (source.kind === 'message' ? channelAudience(source.channel_id) : sessionAudience(source.session_id)));
    return readers instanceof Set && audience.size > 0 && [...audience].every((memberId) => readers.has(memberId));
  }

  async function list({ params, actor }) {
    const channelId = params.channel_id;
    const sessionId = params.session_id;
    const conversation = channelId ?? sessionId;
    const refused = () => hostFailure('forbidden', 'team_not_found');
    if (!mayReadConversation(actor.device_id, { channelId, sessionId })) return refused();
    const found = [];
    const drafts = [];
    const read = [];
    let ticket = null;
    const opened = [];
    for (const projectId of visibleProjects(actor.device_id)) opened.push([projectId, await store.open(projectId)]);
    // Asked again after the waits: what the caller may read now, not when the read began.
    if (!mayReadConversation(actor.device_id, { channelId, sessionId })) return refused();
    const visible = new Set(visibleProjects(actor.device_id));
    for (const [projectId, answer] of opened) {
      if (!answer.ok || !visible.has(projectId)) continue;
      for (const row of answer.project.rows()) {
        if (row.deleted_at !== null) continue;
        const named = { project_id: projectId, number: row.number, title: row.title, state: row.state };
        if (row.source !== null && conversationOf(row.source) === conversation) found.push({ at: row.created_at, view: { ...named, message_id: row.source.message_id } });
        if (sessionId !== undefined && row.chats.includes(sessionId)) ticket = named;
      }
      const waiting = shown(answer.project, conversation);
      drafts.push(...waiting.drafts);
      read.push(...waiting.read);
    }
    found.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : b.view.number - a.view.number));
    return { ok: true, tickets: found.slice(0, TICKETS_MAX).map((item) => item.view), ticket, drafts: drafts.slice(-DRAFTS_MAX), read: read.slice(-READ_MAX) };
  }

  return Object.freeze({ readable, shared, list });
}

module.exports = { createTicketSources };
