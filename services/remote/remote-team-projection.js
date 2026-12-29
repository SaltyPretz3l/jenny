'use strict';

// What the Team proxy lets through (row 229 R4.1): identifier shapes, bounded text, the failure table and the
// field-by-field projections of a team answer. Pure: no state, no calls to the team service. A team answer is
// untrusted data; every function here builds a fresh object from named fields and never spreads its input.
const crypto = require('node:crypto');
const { remoteError } = require('./remote-errors');
const { COMMAND_TOOLS, FILE_TOOLS, isDesktopOnlyTool } = require('./remote-policy');
const { cleanText, projectMessage } = require('./remote-snapshot-projector');
const { HOST_ERROR_CODES, TEAM_ERROR_CODES } = require('../backend/error-codes');

const WRITE_TOOLS = new Set(['edit_file', 'write_file', 'run_command']);
// Tools a phone may allow only over their whole exact text (R5.2): commands and file changes.
const WHOLE_TEXT_TOOLS = new Set([...COMMAND_TOOLS, ...FILE_TOOLS]);
const TEAM_ROLES = new Set(['owner', 'member', 'read_only']);
const PROJECT_ROLES = new Set(['owner', 'admin', 'writer', 'reader']);
const ROOT_KINDS = new Set(['message', 'turn', 'plan', 'approval']);
const TOKEN_RE = /[^a-z_]/g;
const TYPED_JENNY = /(?<![\p{L}\p{N}_@])@jenny(?![\p{L}\p{N}_])/iu;
const JENNY_TOKEN = '<@jenny>';

const idOf = (pattern) => (value) => (typeof value === 'string' && pattern.test(value) ? value : '');
const ids = Object.freeze({
  team: idOf(/^team_[A-Za-z0-9_-]{1,64}$/u),
  member: idOf(/^member_[A-Za-z0-9_-]{1,64}$/u),
  project: idOf(/^project_[A-Za-z0-9_-]{1,128}$/u),
  session: idOf(/^sess_[A-Za-z0-9_-]{1,123}$/u),
  channel: idOf(/^chan_[A-Za-z0-9_-]{1,160}$/u),
  message: idOf(/^msg_[0-9A-HJKMNP-TV-Z]{26}$/u),
  file: idOf(/^att_[0-9A-HJKMNP-TV-Z]{26}$/u),
  queue: idOf(/^q_[0-9A-HJKMNP-TV-Z]{26}$/u),
  entry: idOf(/^out_[A-Za-z0-9_-]{16,64}$/u),
  word: idOf(/^[A-Za-z0-9_-]{1,128}$/u),
  printable: idOf(/^[!-~]{1,512}$/u),
});

const { isRecord } = require('../value-utils');
const list = (value, max) => (Array.isArray(value) ? value.slice(0, max) : []);
const count = (value) => (Number.isSafeInteger(value) && value > 0 ? value : 0);
const stamp = (value) => (typeof value === 'string' && value.length <= 40 ? cleanText(value, 40) : '');
const token = (value) => (typeof value === 'string' ? value.toLowerCase().replace(TOKEN_RE, '').slice(0, 32) : '');
const line = (value, max) => cleanText(value, max);

// Message text keeps its lines; other control characters and lone surrogates go.
function body(value, max = 16000) {
  if (typeof value !== 'string') return '';
  const clean = value.replace(/[\p{Cc}\p{Cs}]/gu, (ch) => (ch === '\n' || ch === '\t' ? ch : ''));
  return clean.length > max ? Array.from(clean).slice(0, max).join('') : clean;
}

function channelKind(id) {
  if (id === 'chan_team') return 'team';
  if (/^chan_project_[A-Za-z0-9_-]{1,128}$/u.test(id)) return 'project';
  if (/^chan_dm_[a-f0-9]{64}$/u.test(id)) return 'dm';
  if (/^chan_c_[a-z2-7]{16}$/u.test(id)) return 'channel';
  if (/^chan_psub_project_[A-Za-z0-9_-]{1,128}_[a-z2-7]{16}$/u.test(id)) return 'project_sub';
  return '';
}

// The project a project channel or sub-channel belongs to, from its id.
function projectOfChannel(id) {
  const kind = channelKind(id);
  if (kind === 'project') return id.slice('chan_'.length);
  if (kind === 'project_sub') return id.slice('chan_psub_'.length, -17);
  return '';
}

// The team's host refusals and client failures, onto the reasons a phone knows. The raw error never travels.
const NOT_FOUND = new Set([
  'team_chat_not_found', 'project_not_found', 'session_not_found', 'team_message_not_found', 'team_queue_not_found',
  'team_thread_root_not_found', 'team_conversation_not_open',
]);
const UNAVAILABLE = new Set([
  'team_not_found', 'team_not_connected', 'team_disposed', 'team_connection_stopped', 'member_revoked', 'team_unavailable',
]);
const STALE = new Set(['decision_stale', 'team_approval_target_changed', 'revision_conflict']);
const CLIENT_FAULT = new Set(['team_answer_invalid', 'team_envelope_invalid', 'team_chat_answer_invalid']);
const REFUSED_RE = /forbidden|read_only|second_eyes|protected_path|not_author/u;
const RATE_RE = /rate_limit|retry_later/u;

function mapFailure(error) {
  const reason = isRecord(error) && typeof error.reason === 'string' ? error.reason : '';
  const code = isRecord(error) && typeof error.code === 'string' ? error.code : '';
  if (reason === 'team_force_local') return remoteError('force_local');
  if (UNAVAILABLE.has(reason) || code === TEAM_ERROR_CODES.CONNECTION_FAILED || code === TEAM_ERROR_CODES.HOST_STOPPED) return remoteError('team_unavailable');
  if (NOT_FOUND.has(reason) || code === TEAM_ERROR_CODES.CHAT_NOT_FOUND) return remoteError('not_found');
  if (STALE.has(reason)) return remoteError('stale_approval');
  if (REFUSED_RE.test(reason) || code === HOST_ERROR_CODES.FORBIDDEN) return remoteError('desktop_only', 'team_refused');
  if (CLIENT_FAULT.has(reason)) return remoteError('not_reachable', 'team_error');
  if (code === 'invalid_request' || reason.endsWith('_invalid')) return remoteError('invalid_request');
  if (RATE_RE.test(reason) || code === TEAM_ERROR_CODES.CHAT_RETRY_LATER || code === HOST_ERROR_CODES.LIMIT) return remoteError('rate_limited');
  return remoteError('not_reachable', 'team_error');
}

// The renderer's rule for typing her name: `@Jenny` at a word start becomes her token, once.
function askWire(text) {
  if (text.includes(JENNY_TOKEN)) return text;
  const hit = TYPED_JENNY.exec(text);
  return hit ? text.slice(0, hit.index) + JENNY_TOKEN + text.slice(hit.index + hit[0].length) : text;
}

function reactionRows(map, me) {
  if (!isRecord(map)) return [];
  const rows = [];
  for (const [emoji, members] of Object.entries(map)) {
    if (rows.length >= 20) break;
    // A reaction key is a short non-ASCII picture, never a word.
    if (!Array.isArray(members) || emoji.length > 32 || /^\p{ASCII}*$/u.test(emoji) || /[\p{Cc}\p{Z}]/u.test(emoji)) continue;
    const total = members.filter((id) => ids.member(id)).length;
    if (total > 0) rows.push({ emoji, count: total, mine: me !== '' && members.includes(me) });
  }
  return rows;
}

function conversationRow(row, activity, fallbackProject) {
  const sessionId = isRecord(row) ? ids.session(row.session_id) : '';
  if (!sessionId) return null;
  const projectId = ids.project(row.project_id) || fallbackProject;
  const act = Object.hasOwn(activity, sessionId) && isRecord(activity[sessionId]) ? activity[sessionId] : null;
  const waiting = isRecord(row.waiting) ? row.waiting : {};
  return {
    session_id: sessionId,
    project_id: projectId,
    title: line(row.title, 240),
    updated_at: stamp(row.updated_at),
    waiting_approvals: count(act ? act.approvals : waiting.approvals),
    waiting_questions: count(act && act.questions !== undefined ? act.questions : waiting.questions),
    running: act !== null && act.running === true,
    since: stamp(waiting.since),
  };
}

const publicRow = ({ since, ...row }) => row;
const nameFor = (names, memberId) => (memberId ? names.get(memberId) || memberId : '');

const fileRows = (rows) => list(rows, 8).map((row) => (isRecord(row) && ids.file(row.id)
  ? { file_id: row.id, name: line(row.name, 255) || 'file', size: count(row.size_bytes), image: row.kind === 'image' } : null)).filter(Boolean);

function channelMessage(record, { names, me }) {
  const id = isRecord(record) ? ids.message(record.id) : '';
  if (!id) return null;
  const author = isRecord(record.author) ? record.author : {};
  const authorId = ids.member(author.member_id);
  const out = {
    message_id: id,
    seq: count(record.seq),
    author_id: authorId,
    author_name: names.get(authorId) || '',
    text: isRecord(record.deleted) ? '' : body(record.text),
    at: stamp(record.created_at),
  };
  const rootId = ids.message(record.thread_root_id);
  if (rootId) out.thread_root_id = rootId;
  if (count(record.reply_count) > 0) out.reply_count = count(record.reply_count);
  const reactions = reactionRows(record.reactions, me);
  if (reactions.length > 0) out.reactions = reactions;
  const files = isRecord(record.deleted) ? [] : fileRows(record.attachments);
  if (files.length > 0) out.files = files;
  if (author.kind === 'jenny') {
    out.jenny = { asked_by: nameFor(names, authorId), served_by: nameFor(names, ids.member(record.served_by)) };
  }
  return out;
}

function conversationMessage(row, { names, me }) {
  if (!isRecord(row)) return null;
  const author = isRecord(row.author) && row.author.kind === 'member' ? ids.member(row.author.member_id) : '';
  let out;
  if (row.kind === 'team_message') {
    const id = ids.printable(row.id);
    if (!id) return null;
    out = { message_id: id, kind: 'team_message', role: 'user', created_at: stamp(row.timestamp), text: isRecord(row.deleted) ? '' : body(row.content) };
    if (isRecord(row.deleted)) out.deleted = true;
    else if (typeof row.edited_at === 'string' && row.edited_at) out.edited = true;
    if (count(row.reply_count) > 0) out.reply_count = count(row.reply_count);
    const reactions = reactionRows(row.reactions, me);
    if (reactions.length > 0) out.reactions = reactions;
  } else {
    out = projectMessage(row);
    if (!out) return null;
    if (out.role === 'user' && typeof row.prompt_edited_at === 'string' && row.prompt_edited_at) out.edited = true;
  }
  if (author) {
    out.author_id = author;
    out.author_name = names.get(author) || '';
  }
  return out;
}

// The messages of a snapshot. Who ran a finished turn goes on its last reply that shows words.
function conversationRows(messages, runningTurn, ctx) {
  const rows = [];
  const served = new Map();
  const lastReply = new Map();
  for (const source of list(messages, 100)) {
    const row = conversationMessage(source, ctx);
    if (row) rows.push(row);
    const turn = isRecord(source) && source.role === 'assistant' && typeof source.turn_id === 'string' ? source.turn_id : '';
    if (!turn) continue;
    const member = ids.member(source.served_by);
    if (member) served.set(turn, member);
    if (row && row.role === 'assistant' && row.text) lastReply.set(turn, row);
  }
  for (const [turn, row] of lastReply) {
    const member = served.get(turn);
    if (member && turn !== runningTurn) row.ran_on = { name: ctx.names.get(member) || '', mine: member === ctx.me };
  }
  return rows;
}

function approvalRow(entry, parked, ctx) {
  const approvalId = isRecord(entry) ? ids.printable(entry.approval_id) : '';
  const revision = ids.word(entry?.decision_revision);
  const streamId = ids.word(entry?.stream_id);
  if (!approvalId || !revision || !streamId) return null;
  const tool = line(entry.tool_name, 128);
  const asker = ids.member(entry.prompter_member_id);
  // Second Eyes: the person whose turn asked may not allow it, and the host would refuse.
  const secondEyes = ctx.review?.mode === 'second_eyes' && asker !== '' && asker === ctx.me && WRITE_TOOLS.has(tool);
  const reader = ctx.role === 'reader' || ctx.teamRole === 'read_only';
  const row = {
    approval_id: approvalId,
    decision_revision: revision,
    stream_id: streamId,
    call_id: line(entry.call_id, 128),
    tool_name: tool,
    summary: line(entry.summary, 300),
    asked_by: nameFor(ctx.names, asker),
    parked,
    can_answer: !reader && !secondEyes,
    second_eyes: secondEyes,
    display_digest: displayDigestOf(entry, parked),
  };
  const exact = exactOfEntry(entry, parked);
  if (exact) row.exact = exact;
  return row;
}

// JB-240: sha256 over a fixed-order serialization of what a phone renders for an approval: the row's identity, the
// tool, the summary and the exact text with its completeness. The phone sends it back with Allow once, and the proxy
// recomputes it from the host's row as it is now, so a text that changed at the same revision is not allowed.
function displayDigestOf(entry, parked) {
  const row = isRecord(entry) ? entry : {};
  const shown = [
    ids.printable(row.approval_id),
    ids.word(row.decision_revision),
    line(row.tool_name, 128),
    line(row.summary, 300),
    Boolean(parked),
    exactOfEntry(row, Boolean(parked)),
  ];
  return crypto.createHash('sha256').update(JSON.stringify(shown), 'utf8').digest('hex');
}

// The exact text a phone is shown for a team approval, or null.
function exactOfEntry(entry, parked) {
  const exact = !parked && isRecord(entry) && isRecord(entry.exact_approval) ? entry.exact_approval : null;
  const fields = exact ? list(exact.fields, 16) : [];
  const shown = fields.filter((field) => isRecord(field) && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/u.test(String(field.name)));
  if (shown.length === 0) return null;
  const texts = shown.map((field) => ({ name: field.name, text: body(field.text, 16000) }));
  // Whole only when every field came through unchanged: none left out, cut or cleaned of a control character.
  const complete = exact.too_large !== true && Array.isArray(exact.fields) && shown.length === exact.fields.length
    && texts.every((field, index) => field.text === shown[index].text);
  return { fields: texts, complete };
}

// True when a phone may not allow this approval: its exact text is not whole, or a command or file
// change came with no exact text at all.
function allowBlocked(toolName, exact) {
  if (exact) return exact.complete !== true;
  return WHOLE_TEXT_TOOLS.has(toolName);
}

// The thread roots of a snapshot or a thread read: ids and counts only.
function threadRows(value) {
  return list(value, 200).map((entry) => ({
    root_id: ids.printable(entry?.root_id),
    root_kind: ROOT_KINDS.has(entry?.root_kind) ? entry.root_kind : 'message',
    reply_count: count(entry?.reply_count),
    last_reply_at: stamp(entry?.last_reply_at),
  })).filter((entry) => entry.root_id);
}

// One thread with its live replies, rebuilt field by field.
function threadView(thread, names) {
  const replies = list(thread.replies, 200).filter((reply) => isRecord(reply) && !isRecord(reply.deleted));
  return {
    root_id: ids.printable(thread.root_id),
    root_kind: ROOT_KINDS.has(thread.root_kind) ? thread.root_kind : 'message',
    reply_count: count(thread.reply_count),
    replies: replies.map((reply) => {
      const authorId = ids.member(reply.author?.member_id);
      return {
        reply_id: ids.printable(reply.id),
        author_id: authorId,
        author_name: names.get(authorId) || '',
        text: body(reply.text, 32000),
        at: stamp(reply.created_at),
        ...(typeof reply.edited_at === 'string' && reply.edited_at ? { edited: true } : {}),
      };
    }).filter((reply) => reply.reply_id),
  };
}

function projectSnapshot(raw, ctx) {
  const snap = isRecord(raw) ? raw : {};
  const session = isRecord(snap.session) ? snap.session : {};
  const active = isRecord(snap.active_turn) ? snap.active_turn : null;
  const status = active ? token(active.status || active.state) : '';
  const running = active !== null && !['complete', 'error', 'cancelled', 'canceled', 'failed'].includes(status);
  const pending = list(snap.pending_approvals, 64).map((entry) => approvalRow(entry, false, ctx));
  const parked = list(snap.parked_approvals, 32)
    .filter((entry) => isRecord(entry) && entry.state === 'parked' && !entry.decision)
    .map((entry) => approvalRow(entry, true, ctx));
  const out = {
    session: { session_id: ctx.sessionId, project_id: ctx.projectId, title: line(session.title, 240) },
    role: ctx.role,
    messages: conversationRows(snap.messages, running ? active.turn_id : '', ctx),
    has_more: snap.has_more === true,
    active_turn: running ? { running: true, turn_id: ids.word(active.turn_id) } : { running: false },
    queue: list(snap.queue, 8).map((entry) => ({
      queue_id: ids.queue(entry?.queue_id),
      asked_by: nameFor(ctx.names, ids.member(entry?.member_id)),
      position: count(entry?.position),
      mine: ctx.me !== '' && ids.member(entry?.member_id) === ctx.me,
    })).filter((entry) => entry.queue_id),
    threads: threadRows(snap.threads),
    approvals: [...pending, ...parked].filter(Boolean),
  };
  const cursor = ids.printable(snap.next_before_message_id);
  if (cursor) out.next_before_message_id = cursor.slice(0, 256);
  if (out.active_turn.running && !out.active_turn.turn_id) delete out.active_turn.turn_id;
  return out;
}

// Why the host's current row may not be allowed from a phone: 'stale' when it is gone, changed or no longer parked,
// 'desktop_only' for a tool a phone never answers, 'cannot_allow' when its text is not whole, null when it may.
function allowRefusal(snapshot, approvalId, revision, displayDigest) {
  const raw = isRecord(snapshot) ? snapshot : {};
  const match = (entry) => isRecord(entry) && entry.approval_id === approvalId && entry.decision_revision === revision;
  const live = list(raw.pending_approvals, 64).find(match);
  // A parked row counts only as projectSnapshot shows it: still parked and undecided.
  const parked = live ? null : list(raw.parked_approvals, 32).find((entry) => match(entry) && entry.state === 'parked' && !entry.decision);
  const entry = live || parked;
  if (!entry) return 'stale';
  // What the phone showed is not what the host holds now (or the phone showed nothing): the row is stale for it.
  if (displayDigest !== displayDigestOf(entry, Boolean(parked))) return 'stale';
  const tool = String(entry.tool_name || '');
  if (isDesktopOnlyTool(tool)) return 'desktop_only';
  return allowBlocked(tool, exactOfEntry(entry, Boolean(parked))) ? 'cannot_allow' : null;
}

// The refusal a phone gets for an allowRefusal word.
function refusalError(word) {
  if (word === 'stale') return remoteError('stale_approval');
  return word === 'desktop_only' ? remoteError('desktop_only', 'tool') : remoteError('invalid_request', 'cannot_allow');
}

module.exports = {
  allowBlocked,
  allowRefusal,
  displayDigestOf,
  refusalError,
  TEAM_ROLES,
  PROJECT_ROLES,
  ROOT_KINDS,
  JENNY_TOKEN,
  ids,
  isRecord,
  list,
  count,
  stamp,
  token,
  line,
  body,
  channelKind,
  projectOfChannel,
  mapFailure,
  askWire,
  reactionRows,
  conversationRow,
  publicRow,
  nameFor,
  channelMessage,
  conversationMessage,
  approvalRow,
  projectSnapshot,
  threadRows,
  threadView,
};
