'use strict';

// The member client's rules for the parts of a conversation snapshot that carry people's words and waiting decisions (row 123
// slice 3-9 onward), split out of project-answers.js in row 236 (slice W4.2) to keep it under its size cap: a pending approval
// and a pending question, and the side-threads of a conversation (a summary, a thread, its replies, reactions and files, and the
// change event's ids and counts). Every record is checked by the rules in answer-rules.js and approval-answers.js: a key it does
// not name, a wrong type or an over-bound text refuses the whole answer, never trimmed. No state.

const { LIMITS, isCount, isPlainObject } = require('../../server/team/member-schema');
const {
  BAD, CONTROL, boundedText, count, fields, is, jsonCopy, list, memberId, nullable, oneOf, optional, record, wordId,
} = require('./answer-rules');
const approvals = require('./approval-answers');

const { closed } = approvals;
// Byte bound for copied structured content: one part of a snapshot.
const MAX_PART_BYTES = 1024 * 1024;

// Row 175 F5: the exact change a pending write_file / edit_file approval shows (the host's presentation, schema 1), kept
// only when it validates; anything else is dropped and the entry carries no `exact_approval` key. Text is data here.
const EXACT_FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/u;
const SHA256_HEX = /^[0-9a-f]{64}$/u;
const EXACT_MAX_FIELDS = 16;
const EXACT_MAX_TEXT_BYTES = 32 * 1024;
// Row 214 Q7: the counts of a hidden write or edit; no text.
const hiddenCounts = (value) => {
  if (!isPlainObject(value) || (value.kind !== 'write' && value.kind !== 'edit')) return null;
  const out = { kind: value.kind };
  for (const name of ['lines', 'edits', 'removed_lines', 'added_lines']) if (isCount(value[name])) out[name] = value[name];
  return out;
};
const EXACT_APPROVAL = (value) => {
  if (!isPlainObject(value) || value.schema_version !== 1) return BAD;
  if (value.too_large === true) {
    return isCount(value.bytes) && isCount(value.limit_bytes)
      ? { schema_version: 1, too_large: true, bytes: value.bytes, limit_bytes: value.limit_bytes } : BAD;
  }
  if (!Array.isArray(value.fields) || value.fields.length > EXACT_MAX_FIELDS || !isCount(value.bytes)
    || typeof value.sha256 !== 'string' || !SHA256_HEX.test(value.sha256)) return BAD;
  const out = [];
  let total = 0;
  for (const field of value.fields) {
    if (!isPlainObject(field) || typeof field.name !== 'string' || !EXACT_FIELD_NAME.test(field.name)
      || typeof field.text !== 'string') return BAD;
    total += Buffer.byteLength(field.text, 'utf8');
    if (total > EXACT_MAX_TEXT_BYTES) return BAD;
    out.push({ name: field.name, text: field.text });
  }
  return { schema_version: 1, fields: out, bytes: value.bytes, sha256: value.sha256,
    ...(value.sensitive === true ? { sensitive: true, hidden: hiddenCounts(value.hidden) } : {}) };
};

const PENDING_APPROVAL = (value) => {
  const checked = fields(value, { approval_id: boundedText(512), decision_revision: wordId, stream_id: wordId,
    tool_name: boundedText(128), prompter_member_id: optional(nullable(memberId)), ...approvals.PENDING_SPEC });
  if (checked === BAD) return BAD;
  const rest = jsonCopy(MAX_PART_BYTES)({ call_id: value.call_id, summary: value.summary, policy_scope: value.policy_scope,
    policy_consequence: value.policy_consequence, reason: value.reason });
  if (rest === BAD) return BAD;
  // Row 175 F5, fail closed: a presentation the host sent as null or that fails the check stays as null, so the card
  // shows no Allow; only a host that sends no key at all keeps the summary card.
  const exact = Object.hasOwn(value, 'exact_approval') ? EXACT_APPROVAL(value.exact_approval) : undefined;
  return { ...rest, ...checked, prompter_member_id: checked.prompter_member_id ?? null,
    ...(exact === undefined ? {} : { exact_approval: exact === BAD ? null : exact }) };
};

const PENDING_QUESTIONS = (value) => {
  const checked = fields(value, { question_ref: boundedText(512), stream_id: wordId,
    prompter_member_id: optional(nullable(memberId)) });
  if (checked === BAD) return BAD;
  const questions = jsonCopy(MAX_PART_BYTES)(value.questions ?? []);
  return questions === BAD ? BAD : { ...checked, call_id: typeof value.call_id === 'string' ? value.call_id.slice(0, 128) : '',
    questions, prompter_member_id: checked.prompter_member_id ?? null };
};

// Row 223 Phase 2: a side-thread on one row of the conversation (server/team/conversation-threads.js). A summary is
// ids and counts; a thread's replies are a member's text (lines kept, at most 32,000 UTF-16 units), at most 200 of
// them, each a closed record. A deleted reply keeps its place and stamp and nothing else.
const MAX_THREADS = 500;
const MAX_REPLIES = 200;
const MAX_REPLY_EDITS = 10;
const MAX_REACTION_KEYS = 20;
const THREAD_ROOT = is((value) => typeof value === 'string' && /^[!-~]{1,512}$/u.test(value));
const THREAD_ROOT_KIND = oneOf(['message', 'turn', 'plan', 'approval']);
const THREAD_REPLY_ID = is((value) => typeof value === 'string' && /^thr_[0-9A-HJKMNP-TV-Z]{26}$/u.test(value));
const replyText = is((value) => typeof value === 'string' && value.length <= 32000);
// `rev` is the thread document's revision (a host older than that sends none): of two readings the higher is newer.
const THREAD_SUMMARY = record({ root_id: THREAD_ROOT, root_kind: THREAD_ROOT_KIND, reply_count: count,
  last_reply_at: nullable(boundedText(40)), rev: optional(count) });
// A reaction: a key (1 to 32 characters, no control character) and the members who gave it (at most 64, each once).
const REACTIONS = (value) => {
  if (!isPlainObject(value) || Object.getPrototypeOf(value) !== Object.prototype) return BAD;
  const keys = Object.keys(value);
  if (keys.length > MAX_REACTION_KEYS) return BAD;
  const out = [];
  for (const key of keys) {
    const members = list(memberId, LIMITS.MAX_MEMBER_RECORDS)(value[key]);
    if (key.length < 1 || key.length > 32 || CONTROL.test(key) || members === BAD || new Set(members).size !== members.length) return BAD;
    out.push([key, members]);
  }
  return Object.fromEntries(out); // own keys only, so a key named `__proto__` stays data
};
// A reply is stored closed by the host: a key it does not name refuses the reply (and the read), not dropped.
// Row 223 L73: a reply's file, the public record a sent prompt's attachment shows (one clean line of name, a host-made id).
const REPLY_FILE_TYPES = Object.freeze({ 'image/png': 'image', 'image/jpeg': 'image', 'image/webp': 'image', 'text/plain': 'text' });
const REPLY_FILE = (value) => {
  const checked = closed({ id: is((v) => typeof v === 'string' && /^tfile_[0-9a-f]{32}$/u.test(v)), kind: oneOf(['image', 'text']), mime_type: oneOf(Object.keys(REPLY_FILE_TYPES)),
    display_name: is((v) => typeof v === 'string' && v.length >= 1 && v.length <= 480 && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(v)), size_bytes: is((v) => Number.isSafeInteger(v) && v >= 1 && v <= 4 * 1024 * 1024) })(value);
  return checked !== BAD && REPLY_FILE_TYPES[checked.mime_type] === checked.kind ? checked : BAD;
};
const REPLY = (value) => {
  const checked = closed({ id: THREAD_REPLY_ID, author: closed({ kind: oneOf(['member']), member_id: memberId }),
    text: replyText, created_at: boundedText(40), edited_at: nullable(boundedText(40)),
    edits: list(closed({ text: replyText, edited_at: boundedText(40) }), MAX_REPLY_EDITS),
    reactions: REACTIONS, deleted: nullable(closed({ by: memberId, at: boundedText(40) })),
    mentions: optional(list(memberId, 16)), attachments: optional(list(REPLY_FILE, 4)) })(value); // a reply without a mention or file carries none
  if (checked === BAD) return BAD;
  // A deleted reply has no text, edits, reactions or mentions; a live one has text.
  if (checked.deleted !== null) return checked.text === '' && checked.edits.length === 0 && Object.keys(checked.reactions).length === 0 && !checked.mentions && !checked.attachments ? checked : BAD;
  return checked.text.length >= 1 ? checked : BAD;
};
const THREAD = record({ root_id: THREAD_ROOT, root_kind: THREAD_ROOT_KIND, created_at: boundedText(40), reply_count: count,
  last_reply_at: nullable(boundedText(40)), replies: list(REPLY, MAX_REPLIES) });
// The change event is ids and counts: a payload that carries any of the thread's content is refused, not trimmed.
const THREAD_CONTENT_KEYS = Object.freeze(['text', 'replies', 'reply', 'thread', 'edits', 'reactions', 'author']);
const THREAD_CHANGE = { root_id: THREAD_ROOT, reply_id: THREAD_REPLY_ID, reply_count: count, rev: count };

module.exports = { MAX_PART_BYTES, MAX_THREADS, PENDING_APPROVAL, PENDING_QUESTIONS, THREAD, THREAD_CHANGE, THREAD_CONTENT_KEYS,
  THREAD_REPLY_ID, THREAD_ROOT, THREAD_ROOT_KIND, THREAD_SUMMARY };
