'use strict';

// Frozen shapes of three host-owned stores of rows 223 and 145 (TEAM_COLLABORATION_OVERHAUL_2026-12-07.md 3.2, 3.4,
// 3.5): the project brain (brief and decisions), the project policy (review mode, protected paths, approval wait,
// default model, pulse, execution mode) and a conversation's side-threads. Pure functions, written in Phase 0 before
// any store exists: no disk, no clock, no logging; time and randomness come in as arguments. The snapshot manifest,
// the runner document, the queue entry and the parked-approval metadata are in collab-schemas-work.js, which builds
// on the helpers exported here.
//
// Every record is closed: the exact key set, no more and no fewer, and an unknown key is refused, never carried. A
// validator returns `{ ok: true }` or `{ ok: false, reason, schema }` like the chat schema's: `schema: true` marks an
// integer schema_version this build does not support (refused, never treated as corrupt). Text is held in code
// points, well-formed UTF-16, with no control characters (a body may keep tab, line feed and carriage return).

const {
  channelKind, isIso, isMessageId, isMessageText, isReactions, isStamp, LIMITS: CHAT_LIMITS, newMessageId, PATTERNS,
} = require('../../services/host/team-chat-schema');
const { LIMITS, PULSE_EVENTS, REVIEW_MODES, EXECUTION_MODES, SCHEMA_VERSIONS } = require('./collab-contract');
const { isId, isSessionId } = require('./ids');
const { hasExactKeys, isCount, isPlainObject } = require('./member-schema');
const { targetSegments } = require('./project-rules-match');
const { validateProtectedPaths } = require('./protected-paths');
const { isCarriedNames } = require('./path-segments');

// New record ids: a prefix and 26 Crockford base32 characters (a 48-bit time then 80 random bits, as a message id).
const ID_PREFIXES = Object.freeze(['dec_', 'thr_', 'snap_', 'pre_', 'run_', 'q_', 'sug_']);
const COLLAB_ID_PATTERNS = Object.freeze(Object.fromEntries(ID_PREFIXES.map((prefix) =>
  [prefix, new RegExp(`^${prefix}[0-9A-HJKMNP-TV-Z]{26}$`, 'u')])));
// A request, session or board id in a record that another store owns: 1 to 128 URL-safe characters.
const TOKEN = PATTERNS.token;
const DIGEST = PATTERNS.digest;
const THREAD_ROOT_ID = /^[!-~]{1,512}$/u; // as wide as an approval id (its call id is the model's)
const THREAD_ROOT_KINDS = Object.freeze(['message', 'turn', 'plan', 'approval']);
const MODEL_LABEL_MAX_CHARS = 200;
const KEYS = Object.freeze({
  brain: ['schema_version', 'project_id', 'rev', 'brief', 'decisions'],
  brief: ['text', 'updated_by', 'updated_at', 'rev', 'include_jenny_md'],
  decision: ['id', 'title', 'body', 'created_by', 'created_at', 'updated_at', 'source_ref', 'archived'],
  messageRef: ['kind', 'channel_id', 'message_id'],
  turnRef: ['kind', 'session_id', 'message_id'],
  settings: ['schema_version', 'project_id', 'rev', 'review_mode', 'protected_paths', 'approval_ttl_ms', 'default_model',
    'pulse', 'execution_mode', 'carried_names', 'updated_by', 'updated_at'],
  pulse: ['enabled', 'events'],
  threads: ['schema_version', 'session_id', 'rev', 'threads'],
  thread: ['root_id', 'root_kind', 'created_at', 'reply_count', 'last_reply_at', 'replies'],
  reply: ['id', 'author', 'text', 'created_at', 'edited_at', 'edits', 'reactions', 'deleted'],
  // Keys a reply carries only when it has some (later amendments: `mentions`, then row 223 L73's `attachments`); a reply
  // without them carries no such key, as every earlier one.
  replyOptional: ['mentions', 'attachments'],
  replyFile: ['id', 'kind', 'display_name', 'mime_type', 'size_bytes'],
  author: ['kind', 'member_id'],
});

const closed = (value, keys) => isPlainObject(value) && hasExactKeys(value, keys);
const isMemberId = (value) => isId('member', value);
const isNullOrMember = (value) => value === null || isMemberId(value);
const isNullOrIso = (value) => value === null || isIso(value);
const isToken = (value) => typeof value === 'string' && TOKEN.test(value);
const isProjectId = (value) => typeof value === 'string' && PATTERNS.project.test(value);
const isDigest = (value) => typeof value === 'string' && DIGEST.test(value);
const isCollabId = (prefix, value) => typeof value === 'string' && COLLAB_ID_PATTERNS[prefix].test(value);
const allUnique = (list) => new Set(list).size === list.length;
const wellFormed = (value) => typeof value.isWellFormed !== 'function' || value.isWellFormed();
// Code points: a string is never spread past twice its bound, so a hostile one costs nothing to refuse.
const codePoints = (value, max) => value.length <= max * 2 && [...value].length <= max;
const OTHER_CONTROL = /(?![\t\n\r])\p{Cc}/u;
const LINE_BREAKS_AND_CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/u;

// Free text: 0 to `max` code points, well-formed, no control character but tab, line feed and carriage return.
function isBodyText(value, max) {
  return typeof value === 'string' && wellFormed(value) && !OTHER_CONTROL.test(value) && codePoints(value, max);
}

// A single line of text, `min` to `max` code points, not blank when `min` is 1: no control character, no line or
// paragraph separator.
function isLabel(value, min, max) {
  if (typeof value !== 'string' || !wellFormed(value) || LINE_BREAKS_AND_CONTROL.test(value) || !codePoints(value, max)) {
    return false;
  }
  return min === 0 || (value.trim().length > 0 && [...value].length >= min);
}

// A project-relative file path as the upload rules and the rules matcher read it: it has a comparable target on
// every platform and is already in its own normal form (no `.` segment, no `\`, no hidden segment, no `~`).
function isProjectRelativePath(value) {
  const segments = targetSegments(value, { platform: 'linux' });
  return segments !== null && segments.join('/') === value;
}

// `by` and `at` of one change: both set or both null.
const isStampPair = (by, at) => (by === null && at === null) || (isMemberId(by) && isIso(at));

function fail(reason, schema = false) {
  return { ok: false, reason, schema };
}

// Shared head of every document: a plain object whose schema_version is the store's.
function checkVersion(doc, version) {
  if (!isPlainObject(doc)) return fail('not_object');
  if (doc.schema_version !== version) {
    return Number.isSafeInteger(doc.schema_version) ? fail('unsupported_schema', true) : fail('shape_invalid');
  }
  return null;
}

const verdict = (valid) => (valid ? { ok: true } : fail('shape_invalid'));

function newCollabId(prefix, nowMs, randomBytes) {
  if (!ID_PREFIXES.includes(prefix)) throw new TypeError('newCollabId makes dec_, thr_, snap_, pre_, run_, q_ and sug_ ids.');
  return `${prefix}${newMessageId(nowMs, randomBytes).slice('msg_'.length)}`;
}

// ---- brain ----

function isSourceRef(ref) {
  if (ref === null) return true;
  if (!isPlainObject(ref)) return false;
  if (ref.kind === 'message') {
    return hasExactKeys(ref, KEYS.messageRef) && channelKind(ref.channel_id) !== null && isMessageId(ref.message_id);
  }
  return ref.kind === 'turn' && hasExactKeys(ref, KEYS.turnRef) && isSessionId(ref.session_id) && isToken(ref.message_id);
}

function isDecision(item) {
  return closed(item, KEYS.decision) && isCollabId('dec_', item.id) && isLabel(item.title, 1, LIMITS.DECISION_TITLE_MAX_CHARS)
    && isBodyText(item.body, LIMITS.DECISION_BODY_MAX_CHARS) && isMemberId(item.created_by) && isIso(item.created_at)
    && isIso(item.updated_at) && item.updated_at >= item.created_at && isSourceRef(item.source_ref)
    && typeof item.archived === 'boolean';
}

function isBrief(brief) {
  return closed(brief, KEYS.brief) && isBodyText(brief.text, LIMITS.BRIEF_MAX_CHARS) && isStampPair(brief.updated_by, brief.updated_at)
    && isCount(brief.rev) && typeof brief.include_jenny_md === 'boolean';
}

function emptyBrainDoc(projectId) {
  return { schema_version: SCHEMA_VERSIONS.project_brain, project_id: projectId, rev: 0,
    brief: { text: '', updated_by: null, updated_at: null, rev: 0, include_jenny_md: false }, decisions: [] };
}

// The brain of one project: a brief and at most DECISIONS_MAX decisions, the whole file under BRAIN_FILE_MAX_BYTES.
function validateBrainDoc(doc, projectId) {
  const head = checkVersion(doc, SCHEMA_VERSIONS.project_brain);
  if (head) return head;
  if (!closed(doc, KEYS.brain) || !isProjectId(projectId) || doc.project_id !== projectId || !isCount(doc.rev)) {
    return fail('shape_invalid');
  }
  if (!isBrief(doc.brief) || !Array.isArray(doc.decisions) || doc.decisions.length > LIMITS.DECISIONS_MAX) {
    return fail('shape_invalid');
  }
  if (!doc.decisions.every(isDecision) || !allUnique(doc.decisions.map((item) => item.id))) return fail('shape_invalid');
  return verdict(Buffer.byteLength(JSON.stringify(doc), 'utf8') <= LIMITS.BRAIN_FILE_MAX_BYTES);
}

// ---- settings ----

// Pulse and execution start off: a project opts in to either (row 223 3.5, row 145 E1).
function defaultSettings(projectId) {
  return { schema_version: SCHEMA_VERSIONS.project_policy, project_id: projectId, rev: 0, review_mode: REVIEW_MODES[0],
    protected_paths: [], approval_ttl_ms: LIMITS.APPROVAL_TTL_DEFAULT_MS, default_model: null,
    pulse: { enabled: false, events: [...PULSE_EVENTS] }, execution_mode: 'off', carried_names: [], updated_by: null, updated_at: null };
}

function isPulse(pulse) {
  return closed(pulse, KEYS.pulse) && typeof pulse.enabled === 'boolean' && Array.isArray(pulse.events)
    && pulse.events.every((event) => PULSE_EVENTS.includes(event)) && allUnique(pulse.events);
}

// The per-project policy (STORE_DIRS.project_policy).
function validateSettingsDoc(doc, projectId) {
  // Schema 1 is schema 2 without `carried_names` (row 225 wave 4): still read, and written back as 2 at its next change
  // (project-settings-store.js `upgraded`).
  const legacy = isPlainObject(doc) && doc.schema_version === 1;
  const head = legacy ? null : checkVersion(doc, SCHEMA_VERSIONS.project_policy);
  if (head) return head;
  const keys = legacy ? KEYS.settings.filter((key) => key !== 'carried_names') : KEYS.settings;
  if (!closed(doc, keys) || !isProjectId(projectId) || doc.project_id !== projectId || !isCount(doc.rev)) {
    return fail('shape_invalid');
  }
  return verdict((legacy || isCarriedNames(doc.carried_names)) && REVIEW_MODES.includes(doc.review_mode) && validateProtectedPaths(doc.protected_paths).ok
    && Number.isSafeInteger(doc.approval_ttl_ms) && doc.approval_ttl_ms >= LIMITS.APPROVAL_TTL_MIN_MS
    && doc.approval_ttl_ms <= LIMITS.APPROVAL_TTL_MAX_MS
    && (doc.default_model === null || isLabel(doc.default_model, 1, MODEL_LABEL_MAX_CHARS)) && isPulse(doc.pulse)
    && EXECUTION_MODES.includes(doc.execution_mode) && isStampPair(doc.updated_by, doc.updated_at));
}

// ---- side-threads ----

const isReplyText = (text) => isMessageText(text) && codePoints(text, LIMITS.REPLY_MAX_CHARS);

function isEdits(value) {
  return Array.isArray(value) && value.length <= LIMITS.MESSAGE_EDITS_MAX && value.every((edit) =>
    closed(edit, ['text', 'edited_at']) && isReplyText(edit.text) && isIso(edit.edited_at));
}

// Members, each once, at most as many as a chat message names.
const isMentionList = (value) => Array.isArray(value) && value.length <= CHAT_LIMITS.MENTIONS_MAX && value.every(isMemberId)
  && allUnique(value);

// Row 223 L73: a reply's files, the public records conversation-thread-files.js writes: a host-made id, a type of the
// staged store's allowlist with its kind, one clean line of name, at most 4 MiB; at most four, each id once.
const THREAD_FILE_ID = /^tfile_[0-9a-f]{32}$/u;
const THREAD_FILE_TYPES = Object.freeze({ 'image/png': 'image', 'image/jpeg': 'image', 'image/webp': 'image', 'text/plain': 'text' });
const isReplyFile = (file) => closed(file, KEYS.replyFile) && THREAD_FILE_ID.test(file.id) && THREAD_FILE_TYPES[file.mime_type] === file.kind
  && isLabel(file.display_name, 1, 240) && Number.isSafeInteger(file.size_bytes) && file.size_bytes >= 1 && file.size_bytes <= 4 * 1024 * 1024;
const isReplyFiles = (value) => Array.isArray(value) && value.length <= LIMITS.THREAD_REPLY_ATTACHMENTS_MAX && value.every(isReplyFile)
  && allUnique(value.map((file) => file.id));

// A deleted reply keeps its id and place and nothing else: no text, edits, reactions, mentions or files (the channel rule).
function isReply(reply) {
  if (!isPlainObject(reply)) return false;
  const extras = KEYS.replyOptional.filter((key) => Object.hasOwn(reply, key));
  if (!closed(reply, [...KEYS.reply, ...extras])) return false;
  if (extras.includes('mentions') && !isMentionList(reply.mentions)) return false;
  if (extras.includes('attachments') && !isReplyFiles(reply.attachments)) return false;
  if (!isCollabId('thr_', reply.id) || !closed(reply.author, KEYS.author)
    || reply.author.kind !== 'member' || !isMemberId(reply.author.member_id)) return false;
  if (!isIso(reply.created_at) || !isNullOrIso(reply.edited_at) || !isEdits(reply.edits) || !isReactions(reply.reactions)
    || !isStamp(reply.deleted)) return false;
  if (reply.deleted === null) return isReplyText(reply.text);
  return reply.text === '' && reply.edits.length === 0 && Object.keys(reply.reactions).length === 0 && extras.length === 0;
}

function isThread(thread) {
  if (!closed(thread, KEYS.thread) || !THREAD_ROOT_ID.test(thread.root_id) || !THREAD_ROOT_KINDS.includes(thread.root_kind)) {
    return false;
  }
  if (!isIso(thread.created_at) || !isCount(thread.reply_count) || !isNullOrIso(thread.last_reply_at)) return false;
  if (!Array.isArray(thread.replies) || thread.replies.length > LIMITS.REPLIES_PER_THREAD_MAX) return false;
  if (!thread.replies.every(isReply) || thread.reply_count !== thread.replies.filter((reply) => reply.deleted === null).length) {
    return false;
  }
  return (thread.last_reply_at === null) === (thread.replies.length === 0);
}

function emptyThreadsDoc(sessionId) {
  return { schema_version: SCHEMA_VERSIONS.conv_threads, session_id: sessionId, rev: 0, threads: [] };
}

// The side-threads of one conversation (STORE_DIRS.conv_threads): at most THREADS_PER_CONVERSATION_MAX threads, each
// with at most REPLIES_PER_THREAD_MAX replies. Root ids are unique in the document and reply ids across it.
function validateThreadsDoc(doc, sessionId) {
  const head = checkVersion(doc, SCHEMA_VERSIONS.conv_threads);
  if (head) return head;
  if (!closed(doc, KEYS.threads) || !isSessionId(sessionId) || doc.session_id !== sessionId || !isCount(doc.rev)) {
    return fail('shape_invalid');
  }
  if (!Array.isArray(doc.threads) || doc.threads.length > LIMITS.THREADS_PER_CONVERSATION_MAX) return fail('shape_invalid');
  if (!doc.threads.every(isThread) || !allUnique(doc.threads.map((thread) => thread.root_id))) return fail('shape_invalid');
  return verdict(allUnique(doc.threads.flatMap((thread) => thread.replies.map((reply) => reply.id))));
}

module.exports = {
  checkVersion,
  closed,
  defaultSettings,
  emptyBrainDoc,
  emptyThreadsDoc,
  fail,
  isBodyText,
  isCollabId,
  isDigest,
  isLabel,
  isMemberId,
  isNullOrIso,
  isNullOrMember,
  isProjectId,
  isProjectRelativePath,
  isSessionId,
  isToken,
  newCollabId,
  validateBrainDoc,
  validateSettingsDoc,
  validateThreadsDoc,
  verdict,
};
