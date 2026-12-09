'use strict';

/**
 * Human messages in a team project conversation, and the conversation's team status (row 223 Phase 0; session
 * store schema 30). The numbers are the plan's (server/team/collab-contract.js); tests/team-message-fields.test.js
 * pins them equal.
 *
 * A team message is a stored row with `kind: 'team_message'`. It is a human row, never a model turn: it is admitted
 * only on a `user` row that carries a valid author (message-author.js), it never carries a `turn_id`, and it is
 * never sent to a model by itself (@Jenny is a separate act). An admitted row always carries the full field set
 * (`mentions`, `refs`, `reactions`, `edited_at`, `edits`, `deleted`, `reply_count`, `last_reply_at`), each field
 * checked on its own and replaced by its default when it is not valid. A row that claims the kind without being
 * admitted becomes `kind: 'team_message_rejected'`, loses those fields and its `turn_id`, and so stays out of every
 * `!row.kind` prompt path; every other row that carries one of the fields loses it: no other kind uses these names. A deleted row keeps its place, its author and its deletion stamp and
 * nothing else, so a thread and a reply count never lose their anchor.
 *
 * The session gains two optional fields, `team_status` ('active', 'needs_review' or 'resolved') and `team_pinned`
 * (boolean). Both stay absent until a team host writes one, so an ordinary chat is byte for byte what it was.
 *
 * Pure: no disk, clock or logging. `services/backend` must not import `server/` or `services/host/`, so the ref,
 * reaction and ISO checks are copies of `services/host/team-chat-schema.js`; a test pins equal verdicts. Every write
 * applies the rule (message-normalization.js) and the v30 step applies it once to what is stored; the step adds
 * nothing to a row or a session that lacks the fields.
 */

const { MEMBER_ID_PATTERN, isPlainRecord, messageAuthorFor } = require('./message-author');

const TEAM_MESSAGE_KIND = 'team_message';
const TEAM_MESSAGE_REJECTED_KIND = 'team_message_rejected';
const TEAM_STATUSES = Object.freeze(['active', 'needs_review', 'resolved']);

const LIMITS = Object.freeze({
  MESSAGE_MAX_CHARS: 16000,
  MENTIONS_MAX: 16,
  REFS_MAX: 8,
  EDITS_MAX: 10,
  REACTIONS_MAX: 20,
  REACTORS_MAX: 64,
  REACTION_KEY_MAX: 32,
  REF_PATH_MAX_CHARS: 1024,
});

// The keys only an admitted team message carries.
const TEAM_MESSAGE_KEYS = Object.freeze(['mentions', 'refs', 'reactions', 'edited_at', 'edits', 'deleted', 'reply_count', 'last_reply_at']);

const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;
const PROJECT_PATTERN = /^project_[A-Za-z0-9_-]{1,128}$/u;
const MESSAGE_ID_PATTERN = /^msg_[0-9A-HJKMNP-TV-Z]{26}$/u;
const CHANNEL_PATTERNS = Object.freeze([
  /^chan_team$/u, /^chan_project_[A-Za-z0-9_-]{1,128}$/u, /^chan_dm_[a-f0-9]{64}$/u, /^chan_c_[a-z2-7]{16}$/u,
  /^chan_psub_project_[A-Za-z0-9_-]{1,128}_[a-z2-7]{16}$/u,
]);

function hasExactKeys(value, keys) {
  if (!isPlainRecord(value)) return false;
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

const isMemberId = (value) => typeof value === 'string' && MEMBER_ID_PATTERN.test(value);
const isPositive = (value) => Number.isSafeInteger(value) && value >= 1;
const isCount = (value) => Number.isSafeInteger(value) && value >= 0;

function isIso(value) {
  if (typeof value !== 'string' || !ISO_PATTERN.test(value)) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}

function isSafeLabel(value, maxChars) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxChars
    && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)
    && (typeof value.isWellFormed !== 'function' || value.isWellFormed());
}

// Refs schema 2 (row 223 Phase 7), the same rule as services/host/team-chat-schema.js `isRef`
// (tests/team-message-fields.test.js holds the two verdicts equal).
const REFS_SCHEMA_VERSION = 2;
const REF_PATTERNS = Object.freeze({ board: /^board_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u,
  card: /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u, decision: /^dec_[0-9A-HJKMNP-TV-Z]{26}$/u });
const optional = (ref, key) => (Object.hasOwn(ref, key) ? [key] : []);
const fits = (pattern, value) => typeof value === 'string' && pattern.test(value);

function isRef(ref) {
  if (!isPlainRecord(ref)) return false;
  if (ref.kind === 'conversation') {
    return hasExactKeys(ref, ['kind', 'session_id', ...optional(ref, 'message_id')]) && fits(TOKEN_PATTERN, ref.session_id)
      && (!Object.hasOwn(ref, 'message_id') || fits(TOKEN_PATTERN, ref.message_id));
  }
  if (ref.kind === 'board') {
    return hasExactKeys(ref, ['kind', 'project_id', 'board_id', ...optional(ref, 'card_id')]) && fits(PROJECT_PATTERN, ref.project_id)
      && fits(REF_PATTERNS.board, ref.board_id) && (!Object.hasOwn(ref, 'card_id') || fits(REF_PATTERNS.card, ref.card_id));
  }
  if (ref.kind === 'decision') {
    return hasExactKeys(ref, ['kind', 'project_id', 'decision_id']) && fits(PROJECT_PATTERN, ref.project_id)
      && fits(REF_PATTERNS.decision, ref.decision_id);
  }
  if (ref.kind === 'file') {
    return hasExactKeys(ref, ['kind', 'project_id', 'path', 'line']) && typeof ref.project_id === 'string' && PROJECT_PATTERN.test(ref.project_id)
      && isSafeLabel(ref.path, LIMITS.REF_PATH_MAX_CHARS) && (ref.line === null || isPositive(ref.line));
  }
  if (ref.kind === 'message') {
    return hasExactKeys(ref, ['kind', 'channel_id', 'message_id']) && typeof ref.channel_id === 'string' && ref.channel_id.length <= 160
      && CHANNEL_PATTERNS.some((pattern) => pattern.test(ref.channel_id)) && typeof ref.message_id === 'string' && MESSAGE_ID_PATTERN.test(ref.message_id);
  }
  return false;
}

// A valid ref rebuilt in a fixed key order, so equal payloads compare equal.
function rebuildRef(ref) {
  if (ref.kind === 'conversation') return { kind: ref.kind, session_id: ref.session_id, ...(ref.message_id ? { message_id: ref.message_id } : {}) };
  if (ref.kind === 'board') return { kind: ref.kind, project_id: ref.project_id, board_id: ref.board_id, ...(ref.card_id ? { card_id: ref.card_id } : {}) };
  if (ref.kind === 'decision') return { kind: ref.kind, project_id: ref.project_id, decision_id: ref.decision_id };
  if (ref.kind === 'file') return { kind: ref.kind, project_id: ref.project_id, path: ref.path, line: ref.line };
  return { kind: ref.kind, channel_id: ref.channel_id, message_id: ref.message_id };
}

function readRefs(value) {
  return Array.isArray(value) && value.length <= LIMITS.REFS_MAX && value.every(isRef) ? value.map(rebuildRef) : [];
}

// Member ids only: a team message never summons Jenny and never mentions the channel.
function readMentions(value) {
  if (!Array.isArray(value) || value.length > LIMITS.MENTIONS_MAX || !value.every(isMemberId) || new Set(value).size !== value.length) return [];
  return [...value];
}

// A reaction key holds at least one non-ASCII character (so never a prototype name) and no control or space characters.
function isReactionKey(key) {
  return key.length >= 1 && key.length <= LIMITS.REACTION_KEY_MAX && !/^\p{ASCII}*$/u.test(key) && !/[\p{Cc}\p{Z}]/u.test(key);
}

function readReactions(value) {
  if (!isPlainRecord(value)) return {};
  const keys = Object.keys(value);
  if (keys.length > LIMITS.REACTIONS_MAX) return {};
  const valid = keys.every((key) => {
    const ids = value[key];
    return isReactionKey(key) && Array.isArray(ids) && ids.length >= 1 && ids.length <= LIMITS.REACTORS_MAX
      && ids.every(isMemberId) && new Set(ids).size === ids.length;
  });
  return valid ? Object.fromEntries(keys.map((key) => [key, [...value[key]]])) : {};
}

// 1 to 16000 code points of well-formed text.
function isEditText(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > LIMITS.MESSAGE_MAX_CHARS * 2) return false;
  if (typeof value.isWellFormed === 'function' && !value.isWellFormed()) return false;
  return [...value].length <= LIMITS.MESSAGE_MAX_CHARS;
}

function readEdits(value) {
  const valid = Array.isArray(value) && value.length <= LIMITS.EDITS_MAX
    && value.every((edit) => hasExactKeys(edit, ['text', 'edited_at']) && isEditText(edit.text) && isIso(edit.edited_at));
  return valid ? value.map((edit) => ({ text: edit.text, edited_at: edit.edited_at })) : [];
}

function readDeleted(value) {
  return hasExactKeys(value, ['by', 'at']) && isMemberId(value.by) && isIso(value.at) ? { by: value.by, at: value.at } : null;
}

// Runs on every message write of every chat, so the common case (no team key) is a plain loop that allocates
// nothing; a row with a stray key is rebuilt without it rather than deleted from, which keeps it a fast object.
function withoutTeamKeys(message) {
  let found = false;
  for (let index = 0; index < TEAM_MESSAGE_KEYS.length; index += 1) {
    if (Object.hasOwn(message, TEAM_MESSAGE_KEYS[index])) { found = true; break; }
  }
  if (!found) return message;
  const rest = {};
  for (const key of Object.keys(message)) if (!TEAM_MESSAGE_KEYS.includes(key)) rest[key] = message[key];
  return rest;
}

/**
 * Apply the rule to one message and return the row to keep. A row that is not a team message loses the team keys
 * (and is returned as it came when it has none); a team message that is not admitted becomes an ordinary row; an
 * admitted one is rebuilt with every field valid.
 */
function applyTeamMessageRule(message) {
  if (!isPlainRecord(message)) return message;
  if (message.kind !== TEAM_MESSAGE_KIND) return withoutTeamKeys(message);
  const author = messageAuthorFor(message.role, message.author);
  // Not admitted: a distinct kind keeps it out of every `!row.kind` prompt path (history, newest sender, branch),
  // and it never carries a turn. Only the host writes this kind, with a trusted author, so such a row is damage.
  if (!author) {
    const { turn_id: _dropped, ...ordinary } = withoutTeamKeys(message);
    return { ...ordinary, kind: TEAM_MESSAGE_REJECTED_KIND };
  }
  const { turn_id: _turnId, ...rest } = message;
  const deleted = readDeleted(message.deleted);
  const row = {
    ...rest,
    author,
    mentions: readMentions(message.mentions),
    refs: readRefs(message.refs),
    reactions: readReactions(message.reactions),
    edited_at: isIso(message.edited_at) ? message.edited_at : null,
    edits: readEdits(message.edits),
    deleted,
    reply_count: isCount(message.reply_count) ? message.reply_count : 0,
    last_reply_at: isIso(message.last_reply_at) ? message.last_reply_at : null,
  };
  if (!deleted) return row;
  // The text lives in `content` and in the visible segments it is rebuilt from; both go, or a reload would bring it back.
  const emptied = { ...row, content: '', mentions: [], refs: [], reactions: {}, edits: [] };
  if (Object.hasOwn(emptied, 'attachments')) emptied.attachments = [];
  if (Object.hasOwn(emptied, 'visible_segments')) emptied.visible_segments = [];
  return emptied;
}

/** The session fields a record may keep: `{ team_status?, team_pinned? }`, each present only when valid. */
function applyTeamSessionFields(session) {
  if (!isPlainRecord(session)) return {};
  return {
    ...(TEAM_STATUSES.includes(session.team_status) ? { team_status: session.team_status } : {}),
    ...(typeof session.team_pinned === 'boolean' ? { team_pinned: session.team_pinned } : {}),
  };
}

// v30 adds the team_message rows and the two session fields; the step applies both rules once and adds nothing.
function repairSessionForV30(session = {}) {
  const source = isPlainRecord(session) ? session : {};
  const valid = applyTeamSessionFields(source);
  const repaired = { ...source };
  for (const key of ['team_status', 'team_pinned']) {
    if (Object.hasOwn(repaired, key) && !Object.hasOwn(valid, key)) delete repaired[key];
  }
  if (Array.isArray(source.messages)) repaired.messages = source.messages.map(applyTeamMessageRule);
  return repaired;
}

module.exports = {
  LIMITS,
  REFS_SCHEMA_VERSION,
  TEAM_MESSAGE_KEYS,
  TEAM_MESSAGE_KIND,
  TEAM_MESSAGE_REJECTED_KIND,
  TEAM_STATUSES,
  applyTeamMessageRule,
  applyTeamSessionFields,
  repairSessionForV30,
};
