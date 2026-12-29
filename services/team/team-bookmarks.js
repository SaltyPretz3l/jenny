'use strict';

// The member's private bookmarks on Team messages, kept on this PC only.
// <userData>/team/<team_id>/bookmarks.json, at most 200 entries a team: { target, name, excerpt, place, message_at,
// created_at }. Nothing here is sent to the host or written to a log (a log line carries the team id, a count and a fixed
// reason only). Changes are rare, so each is written at once and atomically, and the file is read fresh for every call:
// leaving or removing a team takes its directory and the bookmarks with it, with no memory copy to forget. A team with no
// directory is never given one back, a damaged file reads as empty, and a file that cannot
// be read or is of a newer schema is left alone and refuses writes.

const fs = require('node:fs');
const path = require('node:path');

const { removeFileSync } = require('../fs-remove-no-follow');
const { logCode, readJson, writeJson } = require('../host/durable-json');
const { isSessionId } = require('../../server/team/ids');
const { isPlainObject } = require('../../server/team/member-schema');
const { isChannelId, isMessageId } = require('./chat-shapes');
const { invalidRequest } = require('./team-errors');

const SCHEMA_VERSION = 1;
const FILE_NAME = 'bookmarks.json';
const MAX_BOOKMARKS = 200;
const MAX_NAME = 80;
const MAX_PLACE = 200;
const MAX_FILE_BYTES = 2 * 1024 * 1024; // 200 entries, each well under 4 KiB even at 4 bytes a character
const CHAT_MESSAGE_ID = /^[A-Za-z0-9_-]{1,128}$/u; // what the Team view can land on in a project conversation

const hasKeys = (value, keys) => isPlainObject(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const isText = (max) => (value) => typeof value === 'string' && value.length <= max * 2 && [...value].length <= max
  && !/[\p{Cc}\p{Cs}]/u.test(value);
const isName = isText(MAX_NAME);
const isPlace = isText(MAX_PLACE);
const isStamp = (value) => typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value));

function isTarget(value) {
  if (hasKeys(value, ['session_id', 'message_id'])) {
    return isSessionId(value.session_id) && typeof value.message_id === 'string' && CHAT_MESSAGE_ID.test(value.message_id);
  }
  return hasKeys(value, ['channel_id', 'seq', 'message_id', 'root_id']) && isChannelId(value.channel_id)
    && Number.isSafeInteger(value.seq) && value.seq > 0 && isMessageId(value.message_id)
    && (value.root_id === null || isMessageId(value.root_id));
}

const isEntry = (value) => hasKeys(value, ['target', 'name', 'excerpt', 'place', 'message_at', 'created_at']) && isTarget(value.target)
  && isName(value.name) && isName(value.excerpt) && isPlace(value.place) && isStamp(value.message_at) && isStamp(value.created_at);

// One message, whatever seq or thread root a later read names it by.
const keyOf = (target) => (target.session_id || target.channel_id) + '\u0000' + target.message_id;

function createTeamBookmarks({ userDataPath, log = () => {}, now = () => new Date().toISOString() }) {
  if (typeof userDataPath !== 'string' || !path.isAbsolute(userDataPath)) throw new TypeError('The bookmarks need an absolute user data path.');
  const say = (event, fields) => { try { log('WARN', event, fields); } catch { /* best effort */ } };
  const dirOf = (teamId) => path.join(userDataPath, 'team', teamId);
  const fileOf = (teamId) => path.join(dirOf(teamId), FILE_NAME);

  function dirExists(teamId) {
    try {
      const stat = fs.lstatSync(dirOf(teamId));
      return stat.isDirectory() && !stat.isSymbolicLink();
    } catch { return false; }
  }

  function read(teamId) {
    let value;
    try { value = readJson(fileOf(teamId), { maxBytes: MAX_FILE_BYTES }); } catch (error) {
      say('team.bookmarks.unreadable', { team_id: teamId, reason: logCode(error) });
      // Damaged text is replaced by the next change; a file that could not be read just now keeps its bookmarks.
      return { list: [], writable: error instanceof SyntaxError || error?.message === 'invalid_metadata_root' };
    }
    if (!value) return { list: [], writable: true };
    if (value.schema_version !== SCHEMA_VERSION) {
      say('team.bookmarks.version_refused', { team_id: teamId });
      return { list: [], writable: false };
    }
    return { list: (Array.isArray(value.bookmarks) ? value.bookmarks : []).filter(isEntry).slice(0, MAX_BOOKMARKS), writable: true };
  }

  function write(teamId, list) {
    try {
      if (list.length === 0) removeFileSync(fileOf(teamId));
      else writeJson(fileOf(teamId), { schema_version: SCHEMA_VERSION, bookmarks: list });
      return { ok: true };
    } catch (error) {
      say('team.bookmarks.write_failed', { team_id: teamId, count: list.length, reason: logCode(error) });
      return invalidRequest('team_bookmarks_write_failed');
    }
  }

  return {
    /** `teamIds`: the teams this PC belongs to. */
    list(teamIds) {
      return { ok: true, bookmarks: teamIds.filter(dirExists).flatMap((teamId) => read(teamId).list.map((entry) => ({ team_id: teamId, ...entry }))) };
    },
    /** `value` is a payload main already checked: marks (idempotent), renames when `name` is given, or removes. */
    set(value) {
      const { team_id: teamId, target, on } = value;
      if (!dirExists(teamId)) return invalidRequest('team_not_found');
      const { list, writable } = read(teamId);
      if (!writable) return invalidRequest('team_bookmarks_unavailable');
      const key = keyOf(target);
      const at = list.findIndex((entry) => keyOf(entry.target) === key);
      if (on === false) return at < 0 ? { ok: true } : write(teamId, list.filter((_entry, index) => index !== at));
      if (at >= 0) {
        if (value.name === undefined || value.name === list[at].name) return { ok: true };
        return write(teamId, list.map((entry, index) => (index === at ? { ...entry, name: value.name } : entry)));
      }
      if (list.length >= MAX_BOOKMARKS) return invalidRequest('full');
      const createdAt = value.created_at || now();
      return write(teamId, [...list, { target, name: value.name || '', excerpt: value.excerpt || '', place: value.place || '',
        message_at: value.message_at || createdAt, created_at: createdAt }]);
    },
    /** Removed from the team by its owner: the bookmarks go, whatever the file holds. */
    wipe(teamId) {
      if (!dirExists(teamId)) return;
      try { removeFileSync(fileOf(teamId)); } catch (error) {
        if (error?.code !== 'ENOENT') say('team.bookmarks.wipe_failed', { team_id: teamId, reason: logCode(error) });
      }
    },
  };
}

module.exports = { MAX_BOOKMARKS, createTeamBookmarks, isName, isPlace, isStamp, isTarget };
