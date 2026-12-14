'use strict';

// Team chat store reads (row 123; split out of team-chat-store.js in slice
// 2a-3b). Composed collaborator taking TeamChatStore's narrow storeContext.
// Every read is synchronous; a read of a channel not yet loaded loads it in
// one block, so the command layer awaits `ensureLoaded` (team-chat-loader.js)
// first.

const schema = require('./team-chat-schema');
const channels = require('./team-chat-channel');
const { refuse } = require('./team-chat-files');
const { PROFILE_KINDS } = require('./team-chat-kinds');
const { jennyLogOf, jennyOf } = require('./team-chat-jenny-prefs');

function createTeamChatReads(ctx) {
  // The committed document's view; `rev` can rise on first load after a torn write.
  function docInfo(state) {
    const doc = state.doc;
    return { channel_id: doc.channel_id, kind: doc.kind, rev: doc.rev, last_seq: doc.next_seq - 1,
      floor_seq: doc.floor_seq, archived: doc.archived !== null, broken: state.broken !== null, pin_count: doc.pins.length,
      // A direct conversation's stored participants (2d); no other channel has the key.
      ...(doc.participants ? { participants: doc.participants } : {}),
      // The team channel's, a custom channel's and a project sub-channel's profile (row 173, row 223); a project or
      // direct channel has none.
      ...(PROFILE_KINDS.has(doc.kind) ? {
        name: doc.name, topic: doc.topic, created_by: doc.created_by, archived_by: doc.archived ? doc.archived.by : null,
        changes: doc.changes.map((change) => ({ ...change })),
      } : {}),
      // A sub-channel's own project (row 223); no other kind has the key.
      ...(doc.kind === 'project_sub' ? { project_id: doc.project_id } : {}),
      // The channel's own Jenny settings and their log, each a copy (row 226); a direct conversation has neither.
      ...(doc.kind === 'dm' ? {} : { jenny: jennyOf(doc), jenny_log: jennyLogOf(doc) }) };
  }

  return {
    // Segments and attachment blobs (slice 2c host), as retention counts the tree.
    totalBytes() {
      let total = ctx.blobs.total();
      for (const state of ctx.channels.values()) total += state.doc.bytes;
      return total;
    },

    // The latched store reason, or null (a latched store answers it until restart).
    brokenReason() { return ctx.broken; },

    // The channel document's view without loading a segment (typing's existence check).
    channelHeader(channelId) {
      return ctx.readOp(() => ({ ok: true, ...docInfo(ctx.channelDoc(channelId)) }));
    },

    channelInfo(channelId) {
      return ctx.readOp(() => {
        const state = ctx.channel(channelId);
        return { ok: true, ...docInfo(state), message_count: state.entries.length, pins: [...state.doc.pins] };
      });
    },

    listChannels() {
      return ctx.readOp(() => ({
        ok: true, channels: ctx.index.channels.map((entry) => docInfo(ctx.channels.get(entry.channel_id))),
      }));
    },

    getMessage(channelId, messageId) {
      return ctx.readOp(() => {
        const state = ctx.channel(channelId);
        const found = ctx.find(state, messageId);
        return { ok: true, message: found ? channels.presentMessage(state, found.message) : null };
      });
    },

    // Timeline messages (replies excluded) before `beforeSeq`: the newest page,
    // returned oldest first.
    history(channelId, { beforeSeq, limit } = {}) {
      return ctx.readOp(() => {
        const state = ctx.channel(channelId);
        const page = channels.historyPage(state, { beforeSeq, limit });
        if (!page) refuse('invalid', 'team_chat_request_invalid');
        return { ok: true, messages: ctx.materialize(state, page.entries), has_more: page.hasMore,
          floor_seq: state.doc.floor_seq, channel_rev: state.doc.rev };
      });
    },

    // Every message changed after `afterRev`, ordered by rev then seq.
    changedAfter(channelId, { afterRev, limit } = {}) {
      return ctx.readOp(() => {
        const state = ctx.channel(channelId);
        const page = channels.changedPage(state, { afterRev, limit });
        if (!page) refuse('invalid', 'team_chat_request_invalid');
        return { ok: true, messages: ctx.materialize(state, page.entries), channel_rev: state.doc.rev,
          floor_seq: state.doc.floor_seq, more: page.more };
      });
    },

    thread(channelId, { rootId, afterSeq, limit } = {}) {
      return ctx.readOp(() => {
        const state = ctx.channel(channelId);
        const root = ctx.rootEntry(state, rootId);
        const page = channels.threadPage(state, root, { afterSeq, limit });
        if (!page) refuse('invalid', 'team_chat_request_invalid');
        const [rootMessage, ...replies] = ctx.materialize(state, [root, ...page.entries]);
        return { ok: true, root: rootMessage, replies, has_more: page.hasMore };
      });
    },

    // Search's walk: one segment's visible messages before `beforeSeq` (0: from
    // the newest), newest first, as light records; `next` continues, null at the floor.
    segmentBefore(channelId, beforeSeq) {
      return ctx.readOp(() => {
        const state = ctx.channel(channelId);
        const page = channels.segmentBefore(state, beforeSeq, ctx.io);
        if (!page) refuse('invalid', 'team_chat_request_invalid');
        return { ok: true, messages: page.messages, next: page.next };
      });
    },

    // The unread walk: messages after `afterSeq`, newest first, every timeline
    // message and the replies whose thread `follows(rootId, members)` admits;
    // at most `limit` (1 to RECENT_LIMIT_MAX), `more` when further ones exist. Timeline messages count only after
    // `timelineAfter` (default `afterSeq`; E59 walks back to the oldest thread mark).
    // Light records only: { seq, root_id, author, mentions, deleted } (deleted a boolean).
    recentMessages(channelId, { afterSeq, limit, follows, timelineAfter = afterSeq } = {}) {
      return ctx.readOp(() => {
        const state = ctx.channel(channelId);
        if (!schema.isCount(afterSeq) || !schema.isPositive(limit) || limit > schema.LIMITS.RECENT_LIMIT_MAX
          || typeof follows !== 'function' || !schema.isCount(timelineAfter)) {
          refuse('invalid', 'team_chat_request_invalid');
        }
        const page = channels.recentEntries(state, { afterSeq, limit, follows, timelineAfter });
        return { ok: true, messages: channels.unreadRecords(state, page.entries, ctx.io), more: page.more };
      });
    },

    // The thread root a message id names (itself, or a reply's root) from the
    // loaded index: no segment read and no copy. Typing uses it; post and follow
    // apply the same rule (`_rootEntry`) inside their write.
    rootIdOf(channelId, messageId) {
      return ctx.readOp(() => ({ ok: true, root_id: ctx.rootEntry(ctx.channel(channelId), messageId).id }));
    },
  };
}

module.exports = { createTeamChatReads };
