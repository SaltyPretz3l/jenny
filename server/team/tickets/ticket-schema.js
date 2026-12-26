'use strict';

// Row 272 (TEAM_TICKETS_SPEC_2026-12-23.md): what one ticket of a team project is on disk, and what may change on it. Pure:
// no disk, no clock, no logging. One ticket is one file (ticket-store.js), with its comments and changes in one list
// (`activity`, each entry with a rising `seq`), who follows it and what they have not seen yet (`follows[].news`), the Project
// Chats started from it and a small copy of what those chats changed (`work`), and Jenny's waiting suggestion.
//
// The changes below take a ticket the caller has already copied, a member and a time, change it, and answer the members who now
// have news. They decide nothing about who may act: ticket-commands.js asks the one authorization function first.
// A comment that was deleted keeps its place and stamp and nothing else. The oldest changes go first when a ticket holds more
// than TICKET_CHANGES_MAX of them, never a comment and never the creation.

const { channelKind, isIso, isMessageId, PATTERNS } = require('../../../services/host/team-chat-schema');
const { LIMITS, SCHEMA_VERSIONS } = require('../collab-contract');
const { checkVersion, closed, fail, isBodyText, isCollabId, isLabel } = require('../collab-schemas');
const { isId, isSessionId } = require('../ids');
const { isCount, isProjectId } = require('../member-schema');

const STATES = Object.freeze(['todo', 'doing', 'review', 'done', 'wont']);
const CLOSED_STATES = Object.freeze(['done', 'wont']);
const NEWS = Object.freeze(['assigned', 'commented', 'moved']);
const NUMBER_MAX = 999_999;
const FOLLOWS_MAX = 64;
const PATH_MAX_CHARS = 1024;
const BECAUSE_MAX_CHARS = 400;

const TICKET_KEYS = Object.freeze(['schema_version', 'project_id', 'number', 'rev', 'title', 'text', 'state', 'assignee', 'label', 'due',
  'created_by', 'created_at', 'updated_at', 'closed_at', 'source', 'chats', 'work', 'suggestion', 'follows', 'activity', 'last_seq', 'deleted']);
const WORK_KEYS = Object.freeze(['path', 'session_id', 'prompter_member_id', 'approver_member_id', 'rule', 'reverted', 'at']);
const SUGGESTION_KEYS = Object.freeze(['id', 'state', 'from', 'because', 'prompter_member_id', 'session_id', 'message_id', 'at']);
// Entry kind -> the keys it carries besides seq, at, by and kind.
const ENTRY_KEYS = Object.freeze({
  created: [], title: [], text: [], deleted: [], restored: [], comment: ['text', 'edited_at', 'gone'], state: ['from', 'to', 'suggested'],
  assignee: ['to'], label: ['to'], due: ['to'], chat: ['session_id'],
});

const isMember = (value) => isId('member', value);
const nullOr = (check) => (value) => value === null || check(value);
const isState = (value) => STATES.includes(value);
const isClosedState = (value) => CLOSED_STATES.includes(value);
const isNumber = (value) => Number.isSafeInteger(value) && value >= 1 && value <= NUMBER_MAX;
const isTitle = (value) => isLabel(value, 1, LIMITS.TICKET_TITLE_MAX_CHARS) && value === value.trim();
const isText = (value) => isBodyText(value, LIMITS.TICKET_TEXT_MAX_CHARS);
const isComment = (value) => isBodyText(value, LIMITS.TICKET_COMMENT_MAX_CHARS) && value.trim() !== '';
const isTag = (value) => isLabel(value, 1, LIMITS.TICKET_LABEL_MAX_CHARS) && value === value.trim();
const isPath = (value) => isLabel(value, 1, PATH_MAX_CHARS);
const isToken = (value) => typeof value === 'string' && PATTERNS.token.test(value);
const isFlag = (value) => typeof value === 'boolean';

/** A real calendar day, `YYYY-MM-DD`: no time and no time zone. */
function isDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const at = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === value;
}

/** Where a ticket came from: a channel message or a row of a conversation (a decision's source, project-brain.js). */
function isSource(value) {
  if (closed(value, ['kind', 'channel_id', 'message_id']) && value.kind === 'message') {
    return channelKind(value.channel_id) !== null && isMessageId(value.message_id);
  }
  return closed(value, ['kind', 'session_id', 'message_id']) && value.kind === 'turn' && isSessionId(value.session_id) && isToken(value.message_id);
}

function isEntry(entry) {
  const own = typeof entry?.kind === 'string' && Object.hasOwn(ENTRY_KEYS, entry.kind) ? ENTRY_KEYS[entry.kind] : null;
  if (!own || !closed(entry, ['seq', 'at', 'by', 'kind', ...own])) return false;
  if (!Number.isSafeInteger(entry.seq) || entry.seq < 1 || !isIso(entry.at) || !isMember(entry.by)) return false;
  switch (entry.kind) {
    case 'comment': return isFlag(entry.gone) && nullOr(isIso)(entry.edited_at) && (entry.gone ? entry.text === '' : isComment(entry.text));
    case 'state': return isState(entry.from) && isState(entry.to) && isFlag(entry.suggested);
    case 'assignee': return nullOr(isMember)(entry.to);
    case 'label': return nullOr(isTag)(entry.to);
    case 'due': return nullOr(isDay)(entry.to);
    case 'chat': return isSessionId(entry.session_id);
    default: return true;
  }
}

const isChat = (chat) => closed(chat, ['session_id', 'by', 'at']) && isSessionId(chat.session_id) && isMember(chat.by) && isIso(chat.at);
const isWork = (work) => closed(work, WORK_KEYS) && isPath(work.path) && isSessionId(work.session_id) && nullOr(isMember)(work.prompter_member_id)
  && nullOr(isMember)(work.approver_member_id) && isFlag(work.rule) && isFlag(work.reverted) && isIso(work.at);
const isNews = (news) => closed(news, ['change', 'by']) && NEWS.includes(news.change) && isMember(news.by);
const isFollow = (follow) => closed(follow, ['member_id', 'on', 'news']) && isMember(follow.member_id) && isFlag(follow.on) && nullOr(isNews)(follow.news);
const isBecause = (value) => isBodyText(value, BECAUSE_MAX_CHARS);
const isSuggestion = (value) => closed(value, SUGGESTION_KEYS) && isCollabId('sug_', value.id) && isState(value.state) && isState(value.from)
  && isBecause(value.because) && isMember(value.prompter_member_id) && isSessionId(value.session_id) && isToken(value.message_id) && isIso(value.at);

const listOf = (value, max, check) => Array.isArray(value) && value.length <= max && value.every(check);
const uniqueBy = (list, key) => new Set(list.map((item) => item[key])).size === list.length;
const commentsOf = (ticket) => ticket.activity.filter((entry) => entry.kind === 'comment');

function isTicketBody(ticket) {
  return isNumber(ticket.number) && Number.isSafeInteger(ticket.rev) && ticket.rev >= 1 && isTitle(ticket.title) && isText(ticket.text)
    && isState(ticket.state) && nullOr(isMember)(ticket.assignee) && nullOr(isTag)(ticket.label) && nullOr(isDay)(ticket.due)
    && isMember(ticket.created_by) && isIso(ticket.created_at) && isIso(ticket.updated_at)
    && (isClosedState(ticket.state) ? isIso(ticket.closed_at) : ticket.closed_at === null) && nullOr(isSource)(ticket.source)
    && nullOr((value) => closed(value, ['by', 'at']) && isMember(value.by) && isIso(value.at))(ticket.deleted);
}

function isTicketLists(ticket) {
  if (!listOf(ticket.chats, LIMITS.TICKET_CHATS_MAX, isChat) || !uniqueBy(ticket.chats, 'session_id')) return false;
  if (!listOf(ticket.work, LIMITS.TICKET_WORK_MAX, isWork) || !uniqueBy(ticket.work, 'path')) return false;
  if (!listOf(ticket.follows, FOLLOWS_MAX, isFollow) || !uniqueBy(ticket.follows, 'member_id')) return false;
  if (!nullOr(isSuggestion)(ticket.suggestion) || !isCount(ticket.last_seq)) return false;
  if (!listOf(ticket.activity, LIMITS.TICKET_COMMENTS_MAX + LIMITS.TICKET_CHANGES_MAX, isEntry)) return false;
  return commentsOf(ticket).length <= LIMITS.TICKET_COMMENTS_MAX
    && ticket.activity.every((entry, at, all) => entry.seq > (at === 0 ? 0 : all[at - 1].seq) && entry.seq <= ticket.last_seq);
}

/** `{ ok: true }` or `{ ok: false, reason, schema }` (collab-schemas.js): the ticket numbered `number` of `projectId`, closed at every level. */
function validateTicket(ticket, projectId, number) {
  const version = checkVersion(ticket, SCHEMA_VERSIONS.project_ticket);
  if (version) return version;
  return closed(ticket, TICKET_KEYS) && isProjectId(ticket.project_id) && ticket.project_id === projectId && ticket.number === number
    && isTicketBody(ticket) && isTicketLists(ticket) ? { ok: true } : fail('shape_invalid');
}

// ---- changes ----

/** Adds one entry; the oldest changes beyond the cap go (never a comment, never the creation). */
function addEntry(ticket, { by, at }, kind, fields = {}) {
  ticket.last_seq += 1;
  ticket.activity.push({ seq: ticket.last_seq, at, by, kind, ...fields });
  let over = ticket.activity.filter((entry) => entry.kind !== 'comment').length - LIMITS.TICKET_CHANGES_MAX;
  if (over > 0) ticket.activity = ticket.activity.filter((entry) => entry.kind === 'comment' || entry.kind === 'created' || (over -= 1) < 0);
}

// The follow row of a member, made when it is missing. A full list first drops a row that says nothing (stopped, or no news).
function followOf(ticket, memberId) {
  const held = ticket.follows.find((follow) => follow.member_id === memberId);
  if (held) return held;
  if (ticket.follows.length >= FOLLOWS_MAX) {
    const idle = ticket.follows.findIndex((follow) => !follow.on || follow.news === null);
    ticket.follows.splice(Math.max(0, idle), 1);
  }
  const made = { member_id: memberId, on: true, news: null };
  ticket.follows.push(made);
  return made;
}

// Everyone who follows, but the one who acted, has this as news. Answers their ids.
function tell(ticket, by, change) {
  const told = ticket.follows.filter((follow) => follow.on && follow.member_id !== by);
  for (const follow of told) follow.news = { change, by };
  return told.map((follow) => follow.member_id);
}

function newTicket({ projectId, number, title, text, label = null, due = null, source = null }, { by, at }) {
  const ticket = { schema_version: SCHEMA_VERSIONS.project_ticket, project_id: projectId, number, rev: 1, title, text, state: 'todo', assignee: null,
    label, due, created_by: by, created_at: at, updated_at: at, closed_at: null, source, chats: [], work: [], suggestion: null, follows: [],
    activity: [], last_seq: 0, deleted: null };
  addEntry(ticket, { by, at }, 'created');
  followOf(ticket, by);
  return ticket;
}

/** Moves a ticket. A waiting suggestion was about the state it had, so it goes. */
function setState(ticket, to, who, { suggested = false } = {}) {
  if (ticket.state === to) return [];
  addEntry(ticket, who, 'state', { from: ticket.state, to, suggested });
  if (!isClosedState(to)) ticket.closed_at = null;
  else if (!isClosedState(ticket.state)) ticket.closed_at = who.at;
  ticket.state = to;
  ticket.suggestion = null;
  return tell(ticket, who.by, 'moved');
}

/** Gives a ticket to a member, or to nobody. Whoever gets it follows it again, even if they had stopped. */
function setAssignee(ticket, to, who) {
  if (ticket.assignee === to) return [];
  addEntry(ticket, who, 'assignee', { to });
  ticket.assignee = to;
  if (to === null) return [];
  const follow = followOf(ticket, to);
  follow.on = true;
  if (to === who.by) return [];
  follow.news = { change: 'assigned', by: who.by };
  return [to];
}

/** `title`, `text`, `label` or `due`: one change, no news. */
function setField(ticket, field, to, who) {
  if (ticket[field] === to) return;
  ticket[field] = to;
  addEntry(ticket, who, field, field === 'label' || field === 'due' ? { to } : {});
}

function addComment(ticket, text, who) {
  addEntry(ticket, who, 'comment', { text, edited_at: null, gone: false });
  followOf(ticket, who.by);
  return tell(ticket, who.by, 'commented');
}

function setFollow(ticket, memberId, on) {
  const follow = followOf(ticket, memberId);
  follow.on = on;
  if (!on) follow.news = null;
}

/** The newest change to each file made in a linked chat, newest first. */
function addWork(ticket, work) {
  ticket.work = [work, ...ticket.work.filter((item) => item.path !== work.path)].slice(0, LIMITS.TICKET_WORK_MAX);
}

/** What the index keeps of a ticket: everything a list, a filter or a link asks for, and nothing else. */
function rowOf(ticket) {
  return { number: ticket.number, rev: ticket.rev, title: ticket.title, state: ticket.state, assignee: ticket.assignee, label: ticket.label,
    due: ticket.due, created_by: ticket.created_by, created_at: ticket.created_at, updated_at: ticket.updated_at, closed_at: ticket.closed_at,
    comments: commentsOf(ticket).filter((entry) => !entry.gone).length, suggested: ticket.suggestion && { id: ticket.suggestion.id, at: ticket.suggestion.at }, follows: ticket.follows,
    source: ticket.source, chats: ticket.chats.map((chat) => chat.session_id), deleted_at: ticket.deleted?.at ?? null };
}

module.exports = {
  BECAUSE_MAX_CHARS, CLOSED_STATES, ENTRY_KEYS, NUMBER_MAX, STATES, addComment, addEntry, addWork, commentsOf, isBecause, isClosedState, isComment,
  isDay, isFollow, isNumber, isSource, isState, isTag, isText, isTitle, newTicket, rowOf, setAssignee, setField, setFollow, setState, validateTicket,
};
