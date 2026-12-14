'use strict';

// Removing project channels from the team chat store (owner decision E67, 2026-11-14; review X3c-F01). Composed
// collaborator taking TeamChatStore's narrow storeContext. Deleting a team project removes its channel: the channel
// document, every segment, its read state, its attachments and its index row, so the 1,024 channel cap counts live
// channels only. Row 173: deleting an archived custom channel removes it the same way (a live one is refused
// `team_chat_channel_live`), after its audit entry. Row 223: a project's sub-channel (`project_sub`) goes the same way:
// a member's delete (an `audit` given) only when archived, the host's `force` any, and `removeProjectSubChannels`
// takes every sub-channel of a deleted project in one index write; the start pass takes those of a dead project. The
// team channel and direct conversations are never removed here.
//
// Order: index.json without the channel (the commit point), then the channel folder and the attachment folder.
// Removing files never fails the store: a file that will not go is logged and left, and the folder stays with it.
// A removal cut after its commit leaves a folder no index row names; the next removal of that channel (the project
// delete that the host start's reconcile finishes) or the start pass (`removeDeadProjectChannels`) removes it, and
// the blob open walk already empties an attachment folder no channel names. Every file passes the store's path
// guard before it is removed, and a folder that is a link or a junction, or is reached through one, is never
// entered: nothing a link points at is removed. Logs carry ids and counts; the start pass logs counts only. A custom
// channel folder no index row names (a torn create or a cut removal) is a leftover the start pass removes too.

const fs = require('node:fs');
const path = require('node:path');

const schema = require('./team-chat-schema');
const { logChannel, refuse } = require('./team-chat-files');
const { audited } = require('./team-chat-manage');
const { hostFailure } = require('../../server/api-contract');

const { LIMITS, SCHEMA_VERSION } = schema;
const INDEX_FILE = 'index.json';
const PROJECT_PREFIX = 'chan_';
// Entries of the chat folder and of the attachment folder the start pass looks at for leftovers.
const LEFTOVER_SCAN_MAX = 2 * LIMITS.CHANNELS_MAX;

const isProjectChannel = (channelId) => schema.channelKind(channelId) === 'project';
// The kinds a removal takes: a project's channel, a custom channel and a project's sub-channel.
const isRemovable = (channelId) => ['project', 'channel', 'project_sub'].includes(schema.channelKind(channelId));
// The project a project channel or a sub-channel belongs to (`project_...`), else null.
const projectOf = (channelId) => (isProjectChannel(channelId) ? channelId.slice(PROJECT_PREFIX.length)
  : schema.subChannelProject(channelId));

function lstatOrNull(target) {
  try { return fs.lstatSync(target); } catch (error) { if (error?.code === 'ENOENT') return null; throw error; }
}

function createTeamChatRemove(ctx) {
  // Writes index.json without the listed ones among `channelIds`, then forgets them in memory. Answers how many.
  function removeIndexed(channelIds) {
    const gone = new Set(channelIds.filter((channelId) => ctx.channels.has(channelId)));
    if (gone.size === 0) return 0;
    const index = { schema_version: SCHEMA_VERSION,
      channels: ctx.index.channels.filter((entry) => !gone.has(entry.channel_id)) };
    ctx.files.write(path.join(ctx.dir, INDEX_FILE), index, LIMITS.INDEX_MAX_BYTES);
    ctx.setIndex(index);
    for (const channelId of gone) {
      ctx.channels.delete(channelId);
      ctx.loadFailures.delete(channelId);
      ctx.blobs.dropChannel(channelId);
    }
    return gone.size;
  }

  // The files of one folder through the guard, then the folder. A link, a junction or a folder reached through
  // one is left whole (counted as one entry left); so is anything that is not a plain file.
  function removeFolder(directory, logId) {
    let names;
    try {
      const stat = lstatOrNull(directory);
      if (stat === null) return 0;
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw Object.assign(new Error('unsafe'), { reason: 'unsafe_path' });
      }
      names = ctx.files.list(directory); // the guard refuses a folder reached through a link (unsafe_path)
    } catch (error) {
      const code = error?.reason === 'unsafe_path' ? 'unsafe_path' : 'list_failed';
      ctx.log('WARN', 'team_chat.channel_folder_kept', { channel_id: logChannel(logId), code });
      return 1;
    }
    let left = 0;
    for (const name of names) if (!ctx.files.remove(path.join(directory, name), logId)) left += 1;
    if (left > 0) return left;
    try {
      ctx.files.list(directory); // the guard once more, right before the folder goes
      fs.rmdirSync(directory);
      return 0;
    } catch (error) {
      if (error?.code === 'ENOENT') return 0;
      ctx.log('WARN', 'team_chat.channel_folder_kept', { channel_id: logChannel(logId), code: 'rmdir_failed' });
      return 1;
    }
  }

  // Removes a channel's folder and its attachment folder. Never throws; answers the number of entries left. A
  // warning names `logId` (null in the start pass, which logs counts only).
  function removeFolders(channelId, logId = channelId) {
    return removeFolder(path.join(ctx.dir, channelId), logId)
      + removeFolder(path.join(ctx.dir, 'blobs', channelId), logId);
  }

  // Project, custom and sub-channel folders, in the chat folder or the attachment folder, that the index does not list.
  function unlistedFolders() {
    const found = new Set();
    for (const directory of [ctx.dir, path.join(ctx.dir, 'blobs')]) {
      let names = [];
      try { if (lstatOrNull(directory)?.isDirectory()) names = ctx.files.list(directory); } catch { names = []; }
      for (const name of names.slice(0, LEFTOVER_SCAN_MAX)) {
        if (isRemovable(name) && !ctx.channels.has(name)) found.add(name);
      }
    }
    return [...found];
  }

  return {
    // Removes one project channel, one archived custom channel or one archived sub-channel (`audit(name)` runs before
    // anything is written; their answer also carries `channel_rev`, the revision plus one for the removal). With
    // `force` the host takes a sub-channel live and with no audit. A channel the index does not list (never made, or a
    // removal cut after its commit) answers ok with `removed: false`, after any folder it left is removed.
    removeChannel(input = {}) {
      return ctx.mutate(() => {
        const channelId = input.channelId;
        if (!isRemovable(channelId)) refuse('forbidden', 'team_chat_not_found');
        const state = ctx.channels.get(channelId);
        const kind = schema.channelKind(channelId);
        const forced = kind === 'project_sub' && input.force === true;
        const checked = state !== undefined && (kind === 'channel' || kind === 'project_sub');
        if (checked && !forced) {
          if (state.doc.archived === null) refuse('forbidden', 'team_chat_channel_live');
          audited(input.audit, state.doc.name);
        }
        const channelRev = checked ? state.doc.rev + 1 : null;
        const removed = removeIndexed([channelId]);
        const left = removeFolders(channelId);
        if (removed > 0) ctx.log('INFO', 'team_chat.channel_removed', { channel_id: logChannel(channelId), left });
        return { ok: true, removed: removed > 0, ...(checked ? { channel_rev: channelRev } : {}) };
      });
    },

    // A deleted project's sub-channels, live or archived: every one in one index write, then their folders. Answers
    // { ok, removed }; a project with none answers removed 0. The start pass finishes a removal cut after its commit.
    removeProjectSubChannels(input = {}) {
      const projectId = input.projectId;
      if (typeof projectId !== 'string' || !schema.PATTERNS.project.test(projectId)) {
        return Promise.resolve(hostFailure('invalid', 'team_chat_request_invalid'));
      }
      return ctx.mutate(() => {
        const doomed = ctx.index.channels.filter((entry) => schema.subChannelProject(entry.channel_id) === projectId)
          .map((entry) => entry.channel_id);
        const removed = removeIndexed(doomed);
        for (const channelId of doomed) {
          const left = removeFolders(channelId);
          ctx.log('INFO', 'team_chat.channel_removed', { channel_id: logChannel(channelId), left });
        }
        return { ok: true, removed };
      });
    },

    // The host start's pass: every listed project channel and sub-channel whose project `isLive(projectId)` does not
    // hold is removed in one index write (a lookup that throws keeps the channel), then the project and custom channel folders no index
    // row names. Bounded by the channel cap and LEFTOVER_SCAN_MAX entries. Answers { ok, removed, leftovers }.
    removeDeadProjectChannels(input = {}) {
      const isLive = input.isLive;
      if (typeof isLive !== 'function') return Promise.resolve(hostFailure('invalid', 'team_chat_request_invalid'));
      return ctx.mutate(() => {
        const live = (channelId) => {
          try { return isLive(projectOf(channelId)) !== false; } catch { return true; }
        };
        const unlisted = unlistedFolders();
        const dead = ctx.index.channels.filter((entry) => projectOf(entry.channel_id) !== null && !live(entry.channel_id))
          .map((entry) => entry.channel_id);
        const removed = removeIndexed(dead);
        for (const channelId of dead) removeFolders(channelId, null);
        let leftovers = 0;
        for (const channelId of unlisted) if (removeFolders(channelId, null) === 0) leftovers += 1;
        if (removed + leftovers > 0) ctx.log('INFO', 'team_chat.dead_channels_removed', { removed, leftovers });
        return { ok: true, removed, leftovers };
      });
    },
  };
}

module.exports = { createTeamChatRemove };
