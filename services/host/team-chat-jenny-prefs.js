'use strict';

// A channel's own Jenny settings in the team chat store (row 226 C1): which model an @Jenny reply and a channel's
// "Catch me up" lease, the thinking effort they ask for, and whether Jenny may read the project's files in that
// channel. They live in the channel's own document (`channel.json`, schema 5), so a deleted channel takes them with it.
//
//   jenny      { model: string|null, reasoning_effort: string|null, read_files: boolean }
//              null model: the team default; null effort: the model's own default; read_files on unless turned off.
//   jenny_log  at most JENNY_LOG_MAX changes, oldest dropped first: { by, at, model?, effort?, read_files? }, each
//              holding only the keys that change made.
//
// A record written before schema 5 reads as the defaults (team-chat-schema.js `currentChannelDoc`) and is written
// in the new shape only by its channel's next write. A direct conversation always holds the defaults and an empty log:
// Jenny never answers there, so nothing can change them (`team_jenny_not_in_dm`).
//
// `createTeamChatJennyPrefs` takes TeamChatStore's narrow storeContext and runs inside the channel's write chain. Model ids are held to
// the conversation model rule (`teamModelPick`) and efforts to the team effort set (`teamEffort`); whether a model is
// offered now is the command's check, not the store's. Nothing here logs a model id or a name.

const { isId } = require('../../server/team/ids');
const { teamEffort, teamModelPick } = require('../backend/session-normalizers');
const { refuse } = require('./team-chat-files');

const JENNY_LOG_MAX = 50;
const JENNY_KEYS = Object.freeze(['model', 'reasoning_effort', 'read_files']);
const LOG_FIELDS = Object.freeze({ model: 'model', reasoning_effort: 'effort', read_files: 'read_files' });
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

const jennyDefaults = () => ({ model: null, reasoning_effort: null, read_files: true });
const { isRecord: isPlain } = require('../value-utils');
const ownKeys = (value, allowed) => Object.keys(value).every((key) => allowed.includes(key));
const isIso = (value) => typeof value === 'string' && ISO.test(value) && new Date(Date.parse(value)).toISOString() === value;

// A stored model: null (the team default) or a name the conversation model rule keeps as it is.
const isModel = (value) => value === null || (typeof value === 'string' && teamModelPick(value) === value);
// A stored effort: null (the model's default) or one of the team efforts other than `default`.
const isEffort = (value) => value === null || (typeof value === 'string' && value !== 'default' && teamEffort(value) === value);

function isJennySettings(value) {
  return isPlain(value) && Object.keys(value).length === JENNY_KEYS.length && ownKeys(value, JENNY_KEYS)
    && isModel(value.model) && isEffort(value.reasoning_effort) && typeof value.read_files === 'boolean';
}

function isJennyLogEntry(value) {
  if (!isPlain(value) || !ownKeys(value, ['by', 'at', 'model', 'effort', 'read_files'])) return false;
  if (!isId('member', value.by) || !isIso(value.at)) return false;
  const has = (key) => Object.hasOwn(value, key);
  if (!has('model') && !has('effort') && !has('read_files')) return false;
  return (!has('model') || isModel(value.model)) && (!has('effort') || isEffort(value.effort))
    && (!has('read_files') || typeof value.read_files === 'boolean');
}

/** Schema 5's two fields on a channel document of `kind`; a direct conversation holds only the defaults. */
function isJennyFields(doc, kind) {
  if (!isJennySettings(doc.jenny) || !Array.isArray(doc.jenny_log) || doc.jenny_log.length > JENNY_LOG_MAX
    || !doc.jenny_log.every(isJennyLogEntry)) return false;
  if (kind !== 'dm') return true;
  const fresh = jennyDefaults();
  return doc.jenny_log.length === 0 && JENNY_KEYS.every((key) => doc.jenny[key] === fresh[key]);
}

/** The settings as a reader gets them: a fresh copy, the defaults for anything not well formed. */
function jennyOf(doc) {
  return isJennySettings(doc?.jenny) ? { ...doc.jenny } : jennyDefaults();
}

/** The newest `count` log entries (at most the stored bound), each its own copy. */
function jennyLogOf(doc, count = JENNY_LOG_MAX) {
  const log = Array.isArray(doc?.jenny_log) ? doc.jenny_log : [];
  return log.slice(-Math.max(0, Math.min(count, JENNY_LOG_MAX))).map((entry) => ({ ...entry }));
}

// The wanted settings from a change's three optional inputs over `current`; a malformed value refuses.
function wantedSettings(current, { model, effort, readFiles }) {
  if (model === undefined && effort === undefined && readFiles === undefined) refuse('invalid', 'team_chat_request_invalid');
  const next = { ...current };
  if (model !== undefined) {
    if (!isModel(model)) refuse('invalid', 'team_chat_request_invalid');
    next.model = model;
  }
  if (effort !== undefined) {
    const value = effort === 'default' ? null : effort;
    if (!isEffort(value)) refuse('invalid', 'team_chat_request_invalid');
    next.reasoning_effort = value;
  }
  if (readFiles !== undefined) {
    if (typeof readFiles !== 'boolean') refuse('invalid', 'team_chat_request_invalid');
    next.read_files = readFiles;
  }
  return next;
}

function createTeamChatJennyPrefs(ctx) {
  return {
    // A change to the channel's Jenny settings by `actorId`: any of `model` (null: the team default), `effort` (null or
    // `default`: the model's default) and `readFiles`. Answers { ok, rev, jenny, changed, entry }: a change bumps the
    // channel revision and appends one log entry with the keys it changed; the same values change nothing, write
    // nothing and answer `changed: false` with the current revision. A direct conversation is refused
    // `team_jenny_not_in_dm`, an archived channel `team_chat_archived`.
    setJenny(input = {}) {
      return ctx.mutate(() => {
        const state = ctx.channelDoc(input.channelId);
        const { doc } = state;
        if (doc.kind === 'dm') refuse('forbidden', 'team_jenny_not_in_dm');
        if (!isId('member', input.actorId)) refuse('invalid', 'team_chat_request_invalid');
        const current = jennyOf(doc);
        const next = wantedSettings(current, input);
        if (doc.archived) refuse('forbidden', 'team_chat_archived');
        const changed = JENNY_KEYS.filter((key) => next[key] !== current[key]);
        if (changed.length === 0) return { ok: true, rev: doc.rev, jenny: current, changed: false, entry: null };
        const entry = { by: input.actorId, at: new Date(ctx.clock()).toISOString() };
        for (const key of changed) entry[LOG_FIELDS[key]] = next[key];
        const rev = doc.rev + 1;
        ctx.commitProfile(state, { ...doc, rev, jenny: next,
          jenny_log: [...jennyLogOf(doc), entry].slice(-JENNY_LOG_MAX) });
        return { ok: true, rev, jenny: { ...next }, changed: true, entry: { ...entry } };
      });
    },
  };
}

module.exports = { JENNY_LOG_MAX, createTeamChatJennyPrefs, isJennyFields, isJennyLogEntry, isJennySettings, jennyDefaults, jennyLogOf, jennyOf };
