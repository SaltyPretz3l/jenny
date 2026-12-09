'use strict';

// The two message fields row 223 Phase 3 adds to the team chat message record, each carried by one author kind only
// (services/host/team-chat-schema.js `validateMessage` asks for the key set here). Pure; no disk, no clock.
//
// - A Jenny reply (`author.kind: 'jenny'`, channel-jenny.js) carries `scope_note`: what went to the model, so every
//   reader sees it. { source: 'thread' | 'window', messages: how many channel messages were sent (1 to 41),
//   project_files: whether the reply could read the project's files, board?: true when a linked board of that project
//   went to the model (Phase 7 C5), brief?: true when the project's brief (or its JENNY.md) went to the model,
//   decisions?: true when its active decisions did; each is absent otherwise, `false` is never stored }. The renderer
//   words it; the host stores no sentence. `served_by` (already in the record) names the member whose PC answered.
// - A milestone pulse row (`author.kind: 'system'`, milestone-pulse.js) carries `pulse`: { event: one of the four
//   pulse events, count: a number the row names (files uploaded) or null }. Its link rides `refs`. A system row has
//   no mentions, so it never raises a mention badge.
// - Row 226, the daily channel brief (server/team/channel-briefs.js). The brief itself is a Jenny reply whose
//   `scope_note` also carries the five brief keys, all or none (`brief_model` is what marks a daily brief; `brief`
//   keeps its meaning above, the project's brief went to the model): `brief_chats`, `brief_channels`,
//   `brief_decisions`, `brief_projects` (counts of what it read, 0 to BRIEF_COUNT_MAX) and `brief_model` (the model id
//   that wrote it, printable, at most 128 characters); its `messages` may be 0 (a brief that read no channel message).
//   Its quiet line is a system row that carries `brief_note` in place of `pulse`: { kind: 'missed' | 'nothing' |
//   'paused', reason, pc, time, since } (`isBriefNote` holds which are set for each kind).
//
// A record of any other author kind carries neither key, so every record stored before Phase 3 still validates.

const SCOPE_SOURCES = Object.freeze(['thread', 'window']);
const SCOPE_KEYS = Object.freeze(['source', 'messages', 'project_files']);
const SCOPE_OPTIONAL = Object.freeze(['board', 'brief', 'decisions']); // each present only as `true`
const BRIEF_COUNT_KEYS = Object.freeze(['brief_chats', 'brief_channels', 'brief_decisions', 'brief_projects']);
const BRIEF_SCOPE_KEYS = Object.freeze([...BRIEF_COUNT_KEYS, 'brief_model']);
const BRIEF_COUNT_MAX = 1000;
const BRIEF_MODEL = /^[\x21-\x7e][\x20-\x7e]{0,127}$/u;
const BRIEF_NOTE_KINDS = Object.freeze(['missed', 'nothing', 'paused']);
const BRIEF_NOTE_KEYS = Object.freeze(['kind', 'reason', 'pc', 'time', 'since']);
const REASON = /^[a-z][a-z0-9_]{0,79}$/u;
const MEMBER = /^member_[A-Za-z0-9_-]{1,64}$/u;
const HHMM = /^(?:[01]\d|2[0-3]):[0-5]\d$/u;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const PULSE_KINDS = Object.freeze(['plan', 'upload', 'conversation', 'approval']);
// The thread's root and its 40 latest replies (collab-contract.js LIMITS.CHANNEL_THREAD_REPLIES_READ).
const SCOPE_MESSAGES_MAX = 41;
const PULSE_COUNT_MAX = 1_000_000;

const isPlainRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.getPrototypeOf(value) === Object.prototype;
const exactKeys = (value, keys) => isPlainRecord(value) && Object.keys(value).length === keys.length
  && keys.every((key) => Object.hasOwn(value, key));
const inRange = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;

// Whether a scope note is a daily brief's: it holds any brief key (then it must hold all five).
const isBriefScope = (value) => isPlainRecord(value) && BRIEF_SCOPE_KEYS.some((key) => Object.hasOwn(value, key));

function isScopeNote(value) {
  const optional = isPlainRecord(value) ? SCOPE_OPTIONAL.filter((key) => Object.hasOwn(value, key)) : [];
  const brief = isBriefScope(value);
  return exactKeys(value, [...SCOPE_KEYS, ...optional, ...(brief ? BRIEF_SCOPE_KEYS : [])]) && SCOPE_SOURCES.includes(value.source)
    && inRange(value.messages, brief ? 0 : 1, SCOPE_MESSAGES_MAX) && typeof value.project_files === 'boolean'
    && optional.every((key) => value[key] === true)
    && (!brief || (BRIEF_COUNT_KEYS.every((key) => inRange(value[key], 0, BRIEF_COUNT_MAX))
      && typeof value.brief_model === 'string' && BRIEF_MODEL.test(value.brief_model)));
}

/** The scope note without the daily brief's five keys (a client drops a malformed brief part, not the message). */
function withoutBriefScope(value) {
  if (!isPlainRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !BRIEF_SCOPE_KEYS.includes(key)));
}

// A brief's quiet line: `missed` names its reason word and the local time (and the chosen PC's member, or null),
// `nothing` the previous run's time (null on a first run), `paused` nothing else.
function isBriefNote(value) {
  if (!exactKeys(value, BRIEF_NOTE_KEYS) || !BRIEF_NOTE_KINDS.includes(value.kind)) return false;
  const pc = value.pc === null || (typeof value.pc === 'string' && MEMBER.test(value.pc));
  const since = value.since === null || (typeof value.since === 'string' && ISO.test(value.since) && Number.isFinite(Date.parse(value.since)));
  if (value.kind === 'missed') {
    return typeof value.reason === 'string' && REASON.test(value.reason) && pc && typeof value.time === 'string'
      && HHMM.test(value.time) && value.since === null;
  }
  if (value.kind === 'nothing') return value.reason === null && value.pc === null && value.time === null && since;
  return value.reason === null && value.pc === null && value.time === null && value.since === null;
}

function isPulse(value) {
  return exactKeys(value, ['event', 'count']) && PULSE_KINDS.includes(value.event)
    && (value.count === null || inRange(value.count, 1, PULSE_COUNT_MAX));
}

// The extra key an author kind's record carries, or null. A system row carries `brief_note` (row 226) when it holds
// one, else `pulse`.
const EXTRA_KEY = Object.freeze({ jenny: 'scope_note', system: 'pulse' });
const CHECKS = Object.freeze({ scope_note: isScopeNote, pulse: isPulse, brief_note: isBriefNote });
const extraOf = (authorKind, message) => {
  if (authorKind === 'system' && isPlainRecord(message) && Object.hasOwn(message, 'brief_note')) return 'brief_note';
  return Object.hasOwn(EXTRA_KEY, authorKind) ? EXTRA_KEY[authorKind] : null;
};

/** The message keys a record of this author kind must hold exactly: `base` plus its extra key, if any. */
function messageKeysFor(base, authorKind, message = null) {
  const extra = extraOf(authorKind, message);
  return extra ? [...base, extra] : base;
}

/** Whether a record's extra field (when its kind has one) is valid. A deleted record keeps it: it holds no words. */
function extrasValid(message) {
  const extra = extraOf(message.author.kind, message);
  return !extra || CHECKS[extra](message[extra]);
}

module.exports = { BRIEF_COUNT_MAX, PULSE_KINDS, SCOPE_MESSAGES_MAX, SCOPE_SOURCES, extrasValid, isBriefNote, isPulse, isScopeNote,
  messageKeysFor, withoutBriefScope };
