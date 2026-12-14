'use strict';

// Team chat message writes (`post`, `edit`, `delete`, `rewrite`): composed
// collaborator taking TeamChatStore's narrow storeContext so TeamChatStore stays
// a clean coordinator with explicit delegating methods and no prototype mixins.

const schema = require('./team-chat-schema');
const { isBriefNote, isPulse, isScopeNote } = require('./team-chat-extras');
const retention = require('./team-chat-retention');
const channels = require('./team-chat-channel');
const { corrupt, logChannel, refuse } = require('./team-chat-files');
const { isIdList, itemOf } = require('./team-chat-blobs');

const { LIMITS } = schema;
const { bytesOf, segmentMeta } = channels;
const { sumBytes } = retention;
const HARD = LIMITS.SEGMENT_HARD_MAX_BYTES;
const iso = (ms) => new Date(ms).toISOString();

// The extra fields a post of this author kind takes (row 223 Phase 3): a Jenny reply's `served_by` and `scope_note`, a
// pulse row's `pulse` or (row 226) a daily brief's quiet line's `brief_note`, never both; a member's post takes none.
// `digest` is what joins the request digest (null for none). A field of the wrong kind or shape refuses the post.
function postExtras(authorKind, input) {
  if (authorKind === 'jenny') {
    const servedBy = input.servedBy === undefined ? null : input.servedBy;
    if ((servedBy !== null && !schema.isMemberId(servedBy)) || !isScopeNote(input.scopeNote)) {
      refuse('invalid', 'team_chat_request_invalid');
    }
    return { fields: { served_by: servedBy, scope_note: input.scopeNote }, digest: [servedBy, input.scopeNote] };
  }
  if (authorKind === 'system' && input.briefNote !== undefined) {
    if (input.pulse !== undefined || !isBriefNote(input.briefNote)) refuse('invalid', 'team_chat_request_invalid');
    return { fields: { brief_note: input.briefNote }, digest: [input.briefNote] };
  }
  if (authorKind === 'system') {
    if (!isPulse(input.pulse)) refuse('invalid', 'team_chat_request_invalid');
    return { fields: { pulse: input.pulse }, digest: [input.pulse] };
  }
  if (input.servedBy !== undefined || input.scopeNote !== undefined || input.pulse !== undefined || input.briefNote !== undefined) {
    refuse('invalid', 'team_chat_request_invalid');
  }
  return { fields: {}, digest: null };
}

function createTeamChatWrites(ctx) {
  function textInput(input) {
    if (!schema.isMessageText(input.text)) refuse('invalid', 'team_chat_text_invalid');
    const mentions = input.mentions === undefined ? [] : input.mentions;
    if (!schema.isMentionList(mentions)) refuse('invalid', 'team_chat_request_invalid');
    return { text: input.text, mentions };
  }

  function metaOf(state, n) {
    return state.doc.segments.find((meta) => meta.n === n);
  }

  // Draws again on a collision; repeated collisions are refused, never latched.
  function newId(state, now) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const id = schema.newMessageId(now, ctx.randomBytes);
      if (!state.byId.has(id)) return id;
    }
    ctx.log('WARN', 'team_chat.id_collision', { channel_id: logChannel(state.doc.channel_id) });
    return refuse('persistence', 'team_chat_store_failed');
  }

  // The room check runs on segments built with a revision at least as long as
  // the real one (a prune adds at most one), so it never under-counts. The
  // current head is protected as well as the target: retention removes it on
  // a later pass.
  function append(state, key, digest, message, root, records = []) {
    const channelId = state.doc.channel_id;
    const estimate = channels.buildAppend(state, message, root, ctx.limits);
    const rootSegment = estimate.rootSegment;
    if (rootSegment && bytesOf(rootSegment) > HARD) refuse('limit', 'team_chat_storage_limit');
    const rootGrowth = rootSegment ? bytesOf(rootSegment) - metaOf(state, root.entry.n).bytes : 0;
    const headN = state.head ? state.head.n : null;
    const protectedNs = new Set([estimate.n, headN, root ? root.entry.n : null].filter((n) => n !== null));
    const pruned = ctx.makeRoom(state, protectedNs, 1, bytesOf(estimate.target) - estimate.headBytes + rootGrowth);
    message.rev = state.doc.rev + 1;
    const built = channels.buildAppend(state, message, root, ctx.limits);
    // Every size is known before a byte is written (a write answers bytesOf of what it wrote), so after the blobs
    // move (2c host) nothing but an I/O failure can stop the post.
    const targetBytes = bytesOf(built.target);
    const rootBytes = built.rootSegment ? bytesOf(built.rootSegment) : 0;
    const metas = state.doc.segments.filter((meta) => meta.n !== built.n).map((meta) => (
      built.rootSegment && meta.n === root.entry.n ? segmentMeta(meta.n, built.rootSegment, rootBytes, meta.newest_at) : meta));
    metas.push(segmentMeta(built.n, built.target, targetBytes, built.newestAt));
    const result = { message_id: message.id, seq: message.seq, rev: message.rev };
    const nextDoc = { ...state.doc, next_seq: message.seq + 1, rev: message.rev, segments: metas, bytes: sumBytes(metas),
      requests: channels.requestsWith(state.doc, key, digest, result, ctx.clock()) };
    if (targetBytes > HARD || rootBytes > HARD || bytesOf(nextDoc) > LIMITS.CHANNEL_MAX_BYTES) {
      refuse('limit', 'team_chat_storage_limit');
    }
    if (records.length > 0) ctx.blobs.attach(channelId, message.id, records); // before the message names them
    if (built.roll && state.headDirty) ctx.files.write(ctx.file(channelId, `seg-${headN}.json`), state.head, HARD);
    ctx.files.write(ctx.file(channelId, `seg-${built.n}.json`), built.target, HARD);
    if (built.rootSegment) ctx.files.write(ctx.file(channelId, `seg-${root.entry.n}.json`), built.rootSegment, HARD);
    ctx.commitChannel(state, nextDoc);
    channels.rememberAppend(state, message, built.n, built.target, root ? root.message : null);
    ctx.sweep(state);
    ctx.log('INFO', 'team_chat.posted', { channel_id: logChannel(channelId), seq: message.seq, rev: message.rev, bytes: targetBytes });
    return { ok: true, ...result, replayed: false, pruned };
  }

  // Rewrites the one segment holding a message, then channel.json. A null `key` records no request in the
  // ledger (reactions and pins are idempotent by state and must not evict the entries that protect a post).
  function rewrite(state, key, digest, found, change, pinsAfter = (pins) => pins) {
    const channelId = state.doc.channel_id;
    const n = found.entry.n;
    let updated = null;
    const build = (rev) => {
      updated = change(rev);
      if (!schema.validateMessage(updated, channelId)) throw corrupt('message_build_invalid');
      return channels.withMessage(found.segment, updated);
    };
    const estimate = bytesOf(build(state.doc.rev + 2));
    if (estimate > HARD) refuse('limit', 'team_chat_storage_limit');
    const pruned = ctx.makeRoom(state, new Set([n, ...retention.headOnly(state.doc.segments)]), 0,
      estimate - metaOf(state, n).bytes);
    const rev = state.doc.rev + 1;
    const segment = build(rev);
    const bytes = ctx.files.write(ctx.file(channelId, `seg-${n}.json`), segment, HARD);
    const metas = state.doc.segments.map((meta) => (meta.n === n ? segmentMeta(n, segment, bytes, meta.newest_at) : meta));
    ctx.commitChannel(state, {
      ...state.doc, rev, segments: metas, bytes: sumBytes(metas), pins: pinsAfter(state.doc.pins),
      requests: key === null ? state.doc.requests : channels.requestsWith(state.doc, key, digest, { rev }, ctx.clock()),
    });
    if (state.head && state.head.n === n) Object.assign(state, { head: segment, headDirty: false });
    found.entry.rev = rev;
    channels.rememberMentions(state, updated);
    ctx.sweep(state);
    ctx.log('INFO', 'team_chat.rewritten', { channel_id: logChannel(channelId), seq: found.entry.seq, rev });
    return { ok: true, rev, replayed: false, pruned };
  }

  return {
    rewrite,

    post(input = {}) {
      return ctx.afterLoad(input.channelId, () => ctx.mutate(() => {
        const state = ctx.channel(input.channelId);
        const key = ctx.requestKey(input);
        const authorKind = input.authorKind === undefined ? 'member' : input.authorKind;
        if (!schema.AUTHOR_KINDS.includes(authorKind)) refuse('invalid', 'team_chat_request_invalid');
        const { text, mentions } = textInput(input);
        if (input.refs !== undefined && !schema.isRefList(input.refs)) refuse('invalid', 'team_chat_ref_invalid');
        const refs = schema.normalizeRefs(input.refs || []);
        const threadRootId = input.threadRootId === undefined ? null : input.threadRootId;
        const attachmentIds = input.attachmentIds === undefined ? [] : input.attachmentIds;
        if (!isIdList(attachmentIds)) refuse('invalid', 'team_chat_request_invalid');
        // The ids join the digest only when there are some, so a post's digest without them is unchanged.
        // Row 223 Phase 3: a Jenny reply's `served_by` and `scope_note`, a pulse row's `pulse` (team-chat-extras.js);
        // only the host's own coordinators pass them, and they join the digest only when given.
        const extras = postExtras(authorKind, input);
        const digest = channels.digestOf('post', [key.actorId, authorKind, text, refs, threadRootId,
          ...(attachmentIds.length > 0 ? [attachmentIds] : []), ...(extras.digest ? [extras.digest] : [])]);
        const replay = ctx.replay(state, key, digest);
        if (replay) return replay;
        if (state.doc.archived) refuse('forbidden', 'team_chat_archived');
        const records = ctx.postAttachments(state, key.actorId, attachmentIds);
        const root = threadRootId === null ? null : ctx.find(state, ctx.rootEntry(state, threadRootId).id);
        const now = ctx.clock();
        const message = {
          id: newId(state, now), channel_id: state.doc.channel_id, seq: state.doc.next_seq, rev: state.doc.rev + 2,
          author: { kind: authorKind, member_id: key.actorId }, created_at: iso(now), edited_at: null, text,
          thread_root_id: root ? root.entry.id : null, reply_count: 0, last_reply_at: null, mentions: [...mentions],
          refs, attachments: records.map(itemOf), edits: [], reactions: {}, pinned: null, deleted: null, served_by: null,
          ...extras.fields,
        };
        if (!schema.validateMessage(message, state.doc.channel_id)) throw corrupt('message_build_invalid');
        return ctx.withAttachments(state, records, () => append(state, key, digest, message, root, records));
      }));
    },

    edit(input = {}) {
      return ctx.afterLoad(input.channelId, () => ctx.mutate(() => {
        const state = ctx.channel(input.channelId);
        const key = ctx.requestKey(input);
        const { text, mentions } = textInput(input);
        if (!schema.isPositive(input.expectedRev)) refuse('invalid', 'team_chat_request_invalid');
        const digest = channels.digestOf('edit', [key.actorId, input.messageId, text, input.expectedRev]);
        const replay = ctx.replay(state, key, digest);
        if (replay) return replay;
        const found = ctx.markTarget(state, input.messageId);
        if (found.message.rev !== input.expectedRev) refuse('conflict', 'team_chat_stale');
        const old = found.message;
        const edits = [...old.edits, { text: old.text, edited_at: old.edited_at || old.created_at }].slice(-LIMITS.EDITS_MAX);
        return rewrite(state, key, digest, found,
          (rev) => ({ ...old, text, mentions: [...mentions], edits, edited_at: iso(ctx.clock()), rev }));
      }));
    },

    delete(input = {}) {
      return ctx.afterLoad(input.channelId, () => ctx.mutate(() => {
        const state = ctx.channel(input.channelId);
        const key = ctx.requestKey(input);
        const digest = channels.digestOf('delete', [key.actorId, input.messageId]);
        const replay = ctx.replay(state, key, digest);
        if (replay) return replay;
        if (state.doc.archived) refuse('forbidden', 'team_chat_archived');
        const found = ctx.find(state, input.messageId);
        if (!found) refuse('forbidden', 'team_chat_not_found');
        ctx.blobsReady(state);
        // Already deleted: its tombstone's revision, flagged so nothing is announced twice.
        if (found.message.deleted !== null) {
          return { ok: true, rev: found.message.rev, replayed: false, already_deleted: true, pruned: [] };
        }
        const old = found.message;
        // A tombstone keeps no mentions and its thread no implicit follow it alone created (read before the write,
        // so a read failure never follows a landed segment).
        const follows = channels.followsWithout(state, old, ctx.io);
        const result = rewrite(state, key, digest, found, (rev) => ({
          ...old, text: '', mentions: [], edits: [], reactions: {}, attachments: [], refs: [], pinned: null,
          deleted: { by: key.actorId, at: iso(ctx.clock()) }, rev,
        }), (pins) => pins.filter((messageId) => messageId !== old.id));
        channels.setFollows(state, follows);
        ctx.blobs.removeMessage(state.doc.channel_id, old.id);
        return result;
      }));
    },
  };
}

module.exports = { createTeamChatWrites };
