'use strict';

// The team's daily channel briefs on a team host (row 226 C9): one JSON document under the host profile,
// `<profile>/team-channel-briefs.json` (collab-contract.js STORE_FILES.channel_briefs, schema `channel_briefs` 1), read
// with BRIEF_LIMITS.FILE_MAX_BYTES and written atomically (temp file, fsync, rename: services/host/durable-json.js), as
// the project brain's store writes. It holds at most one brief per channel and at most BRIEFS_MAX on the team, and each
// brief holds exactly its settings, who set it and when, and its last-run marks (`last_run_at`, `last_result`, and
// `last_day`, the local date of the last timer attempt): no transcript, no text, no name.
//
// The reader is tolerant: a missing file reads as no briefs; a file that is not JSON or not this shape reads as no
// briefs and is left as it is until the next save replaces it; a schema newer than this build reads as no briefs and is
// never written over (a save answers unavailable). A passing fs error answers unavailable and the next read retries.
//
// The shape checks here are shared with the member client (services/team/chat-collab.js, ipc-methods-brain.js), so what
// a client may send or accept is what the host keeps. Who may set a brief is channel-briefs.js's; nothing here logs a
// channel id, a name or a path.

const path = require('node:path');

const { hostFailure } = require('../api-contract');
const { STORE_FILES, SCHEMA_VERSIONS } = require('./collab-contract');
const { isId, isSessionId } = require('./ids');
const { isPlainObject, isProjectId } = require('./member-schema');
const { safeLogger } = require('./safe-logger');
const { logCode, readBytes, writeText } = require('../../services/host/durable-json');
const { teamModelPick } = require('../../services/backend/session-normalizers');
const { channelKind } = require('../../services/host/team-chat-schema');

const BRIEF_SCHEMA_VERSION = SCHEMA_VERSIONS.channel_briefs;
const BRIEF_LIMITS = Object.freeze({
  FILE: STORE_FILES.channel_briefs,
  BRIEFS_MAX: 32,
  CHATS_MAX: 20,
  PROJECTS_MAX: 16,
  MODEL_MAX_CHARS: 256,
  FILE_MAX_BYTES: 256 * 1024,
});
const DAYS = Object.freeze(['weekdays', 'every']);
const RESULTS = Object.freeze(['posted', 'nothing', 'missed', 'failed', 'paused']);
const SETTING_KEYS = Object.freeze(['on', 'time', 'days', 'covers', 'model', 'runs_on', 'first_idle']);
const BRIEF_KEYS = Object.freeze(['channel_id', 'rev', ...SETTING_KEYS, 'set_by', 'set_at', 'last_run_at', 'last_result', 'paused']);
const RECORD_KEYS = Object.freeze([...BRIEF_KEYS, 'last_day']);
const COVERS_KEYS = Object.freeze(['channels', 'chats', 'decisions', 'projects']);
const OPTION_KEYS = Object.freeze(['project_id', 'name', 'channel_id', 'coverable', 'missing', 'total']);
const HHMM = /^(?:[01]\d|2[0-3]):[0-5]\d$/u;
const DAY = /^\d{4}-\d{2}-\d{2}$/u;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

const exactKeys = (value, keys) => isPlainObject(value) && Object.keys(value).length === keys.length
  && keys.every((key) => Object.hasOwn(value, key));
const isIso = (value) => typeof value === 'string' && ISO.test(value) && Number.isFinite(Date.parse(value));
const isMember = (value) => isId('member', value);
const unique = (list) => new Set(list).size === list.length;
const isCount = (value) => Number.isSafeInteger(value) && value >= 0;

/** 'HH:MM' on a 24-hour clock. */
const isBriefTime = (value) => typeof value === 'string' && HHMM.test(value);
/** A brief's model: null (the team default) or a name the conversation model rule keeps as it is. */
const isBriefModel = (value) => value === null || (typeof value === 'string' && value.length <= BRIEF_LIMITS.MODEL_MAX_CHARS
  && teamModelPick(value) === value);

/** The covers' shape alone (the per-channel-kind rules are `coversFitChannel`). */
function isBriefCovers(value) {
  if (!exactKeys(value, COVERS_KEYS) || typeof value.channels !== 'boolean' || typeof value.decisions !== 'boolean') return false;
  const chats = value.chats === null || value.chats === 'all' || (Array.isArray(value.chats) && value.chats.length <= BRIEF_LIMITS.CHATS_MAX
    && value.chats.every(isSessionId) && unique(value.chats));
  return chats && Array.isArray(value.projects) && value.projects.length <= BRIEF_LIMITS.PROJECTS_MAX
    && value.projects.every(isProjectId) && unique(value.projects);
}

/**
 * The covers' rules for a channel of `kind`: a project channel or sub-channel covers its own project's chats and
 * decisions and names no project; #team and a custom channel name projects and no chat or decision. At least one thing.
 */
function coversFitChannel(covers, kind) {
  if (!isBriefCovers(covers)) return false;
  const chats = covers.chats === 'all' || (Array.isArray(covers.chats) && covers.chats.length > 0);
  if (kind === 'project' || kind === 'project_sub') {
    return covers.projects.length === 0 && (covers.channels || chats || covers.decisions);
  }
  if (kind === 'team' || kind === 'channel') {
    return covers.chats === null && covers.decisions === false && (covers.channels || covers.projects.length > 0);
  }
  return false;
}

/** The settings a save takes, before the per-kind rules and the rights: exactly these seven, each well formed. */
function isBriefSettings(value) {
  return exactKeys(value, SETTING_KEYS) && typeof value.on === 'boolean' && isBriefTime(value.time) && DAYS.includes(value.days)
    && isBriefCovers(value.covers) && isBriefModel(value.model) && (value.runs_on === null || isMember(value.runs_on))
    && typeof value.first_idle === 'boolean';
}

/** A brief as the wire carries it (no `last_day`). */
function isBrief(value) {
  if (!exactKeys(value, BRIEF_KEYS)) return false;
  const { channel_id: channelId, rev, set_by: setBy, set_at: setAt, last_run_at: lastRun, last_result: result, paused } = value;
  const settings = Object.fromEntries(SETTING_KEYS.map((key) => [key, value[key]]));
  const kind = channelKind(channelId);
  return kind !== null && kind !== 'dm' && Number.isSafeInteger(rev) && rev >= 1 && isBriefSettings(settings)
    && coversFitChannel(value.covers, kind) && isMember(setBy) && isIso(setAt) && (lastRun === null || isIso(lastRun))
    && (result === null || RESULTS.includes(result)) && typeof paused === 'boolean';
}

/** A stored brief: the wire's fields and `last_day`. */
function isBriefRecord(value) {
  if (!exactKeys(value, RECORD_KEYS)) return false;
  const { last_day: lastDay, ...brief } = value;
  return isBrief(brief) && (lastDay === null || (typeof lastDay === 'string' && DAY.test(lastDay)));
}

/** A project a #team or custom channel's brief may name, with how many of the channel's readers are not in it. */
function isProjectOption(value) {
  return exactKeys(value, OPTION_KEYS) && isProjectId(value.project_id) && typeof value.name === 'string' && value.name.length <= 512
    && value.channel_id === `chan_${value.project_id}` && isCount(value.missing) && isCount(value.total) && value.missing <= value.total
    && value.coverable === (value.missing === 0);
}

const copyCovers = (covers) => ({ channels: covers.channels, chats: Array.isArray(covers.chats) ? [...covers.chats] : covers.chats,
  decisions: covers.decisions, projects: [...covers.projects] });
/** A record's wire view: its own copy, without `last_day`. */
const briefView = (record) => Object.fromEntries(BRIEF_KEYS.map((key) => [key, key === 'covers' ? copyCovers(record.covers) : record[key]]));
const copyRecord = (record) => ({ ...briefView(record), last_day: record.last_day });

// The document to hold: { briefs } (no file, or a refused one: none), or { newer: true }.
function parse(bytes) {
  let doc;
  try { doc = JSON.parse(bytes.toString('utf8')); } catch { return { briefs: [], refused: true }; }
  if (isPlainObject(doc) && Number.isSafeInteger(doc.schema_version) && doc.schema_version > BRIEF_SCHEMA_VERSION) return { newer: true };
  if (!exactKeys(doc, ['schema_version', 'briefs']) || doc.schema_version !== BRIEF_SCHEMA_VERSION || !Array.isArray(doc.briefs)) {
    return { briefs: [], refused: true };
  }
  // A record that is not a brief, or a second one for a channel, is left out; the others are kept.
  const seen = new Set();
  const kept = doc.briefs.filter((brief) => isBriefRecord(brief) && !seen.has(brief.channel_id) && Boolean(seen.add(brief.channel_id)))
    .slice(0, BRIEF_LIMITS.BRIEFS_MAX);
  return { briefs: kept.map(copyRecord), ...(kept.length === doc.briefs.length ? {} : { refused: true }) };
}

/**
 * userDataPath: the host profile. Answers { read() -> { ok: true, briefs: [record] } | failure, write(briefs) -> { ok }
 * | failure }. The last good read or write is held, so a run reads no file; a refused or newer file is read again only
 * at the next call after a failure.
 */
function createChannelBriefStore({ userDataPath, logger = null } = {}) {
  if (typeof userDataPath !== 'string' || !userDataPath) throw new TypeError('createChannelBriefStore requires userDataPath.');
  const file = path.join(userDataPath, BRIEF_LIMITS.FILE);
  const log = safeLogger(logger);
  const unavailable = () => hostFailure('unavailable', 'team_brief_unavailable', '', true);
  let held = null; // the briefs as last read or written
  let newer = false;

  function read() {
    if (held) return { ok: true, briefs: held.map(copyRecord) };
    let bytes;
    try {
      bytes = readBytes(file, { maxBytes: BRIEF_LIMITS.FILE_MAX_BYTES });
    } catch (error) {
      log('WARN', 'team_channel_briefs.read_failed', { reason: logCode(error) });
      return typeof error?.code === 'string' && error.code !== 'ELOOP' ? unavailable() : { ok: true, briefs: [] };
    }
    if (bytes === null) { held = []; return { ok: true, briefs: [] }; }
    const parsed = parse(bytes);
    newer = parsed.newer === true;
    if (newer) { log('WARN', 'team_channel_briefs.schema_newer', {}); return { ok: true, briefs: [] }; }
    if (parsed.refused) log('WARN', 'team_channel_briefs.refused', {});
    held = parsed.briefs;
    return { ok: true, briefs: held.map(copyRecord) };
  }

  function write(briefs) {
    if (newer) return unavailable();
    if (!Array.isArray(briefs) || briefs.length > BRIEF_LIMITS.BRIEFS_MAX || !briefs.every(isBriefRecord)
      || !unique(briefs.map((brief) => brief.channel_id))) return hostFailure('invalid', 'team_brief_invalid');
    const next = briefs.map(copyRecord);
    try {
      writeText(file, JSON.stringify({ schema_version: BRIEF_SCHEMA_VERSION, briefs: next }));
    } catch (error) {
      log('WARN', 'team_channel_briefs.write_failed', { reason: logCode(error) });
      held = null;
      return unavailable();
    }
    held = next;
    return { ok: true };
  }

  return Object.freeze({ read, write });
}

module.exports = {
  BRIEF_LIMITS, BRIEF_SCHEMA_VERSION, briefView, coversFitChannel, createChannelBriefStore, isBrief, isBriefCovers, isBriefModel,
  isBriefRecord, isBriefSettings, isBriefTime, isProjectOption,
};
