'use strict';

// Row 272 on the member client: the host's ticket answers and events, rebuilt from checked fields into fresh objects
// before they reach the renderer. A key these tables do not name is dropped (answer-rules.js `fields`), so an older
// client keeps working with a newer host; a missing key, a bad value or a list over its bound refuses the whole
// answer. An activity entry of a kind this client does not know keeps its seq, time, member and kind. Text is
// well-formed, with no control character but tab and line breaks in a text or a comment. No state.

const { isSessionId } = require('../../server/team/ids');
const { isPlainObject, isProjectId } = require('../../server/team/member-schema');
const { channelKind, isMessageId } = require('../host/team-chat-schema');
const { iso, memberId, oneLine, plain } = require('./approval-answers');
const { BAD, count, fields, flag, is, list, nullable, oneOf, optional, record } = require('./answer-rules');
const rules = require('./ipc-methods-tickets');

// What one answer may hold at most. A ticket's whole history is 200 comments and 500 changes.
const MAX_ROWS = 500;
const MAX_LABELS = 40;
const MAX_CHATS = 20;
const MAX_WORK = 100;
const MAX_ENTRIES = 700;
const MAX_FOUND = 200;
const MAX_DRAFTS = 50;
const { BECAUSE_MAX_CHARS: BECAUSE_MAX } = require('../../server/team/tickets/ticket-schema');
const ENTRY_KIND = /^[a-z][a-z0-9_]{0,31}$/u;
const CURSOR = /^[A-Za-z0-9_-]{1,200}$/u;
const TOKEN = /^[A-Za-z0-9_-]{1,128}$/u;
const OTHER_CONTROL = /(?![\t\n\r])\p{Cc}/u;

const projectId = is(isProjectId);
const sessionId = is(isSessionId);
const token = is((value) => typeof value === 'string' && TOKEN.test(value));
const number = is(rules.isNumber);
const positive = is((value) => Number.isSafeInteger(value) && value >= 1);
const state = oneOf(rules.STATES);
const title = is(rules.isTitle);
const label = is(rules.isLabel);
const date = is(rules.isDate);
const text = is(rules.isText);
// Comment text in an entry: a deleted comment's is empty.
const commentText = is((value) => rules.isText(value) && [...value].length <= rules.COMMENT_MAX);
const because = is((value) => typeof value === 'string' && value.length <= BECAUSE_MAX * 2 && [...value].length <= BECAUSE_MAX
  && !OTHER_CONTROL.test(value) && (typeof value.isWellFormed !== 'function' || value.isWellFormed()));
const suggestionId = is(rules.isSuggestionId);
const NEWS_CHANGES = Object.freeze(['assigned', 'commented', 'moved']);
const CHANGES = Object.freeze(['created', 'updated', 'moved', 'assigned', 'commented', 'linked', 'deleted', 'restored', 'suggested']);

const NEWS = record({ change: oneOf(NEWS_CHANGES), by: memberId });
const ROW_SPEC = Object.freeze({
  number, rev: count, title, state, assignee: nullable(memberId), holder_left: flag, label: nullable(label), due: nullable(date),
  created_by: memberId, created_at: iso, updated_at: iso, closed_at: nullable(iso), comments: count, suggested: flag, following: flag,
  news: nullable(NEWS),
});
const ROW = record({ ...ROW_SPEC, project_id: optional(projectId), deleted_at: optional(iso) });
const MINE_ROW = record({ ...ROW_SPEC, project_id: projectId, deleted_at: optional(iso) });
const TRASH_ROW = record({ ...ROW_SPEC, project_id: optional(projectId), deleted_at: iso });

// A ticket's source, rebuilt: a channel message, or a row of a conversation.
const SOURCE = (value) => {
  if (value?.kind === 'message') {
    return fields(value, { kind: oneOf(['message']), channel_id: is((id) => channelKind(id) !== null), message_id: is(isMessageId) });
  }
  return value?.kind === 'turn' ? fields(value, { kind: oneOf(['turn']), session_id: sessionId, message_id: token }) : BAD;
};

// What each entry kind carries besides seq, at, by and kind; a kind with no row here carries nothing else.
const ENTRY_EXTRAS = Object.freeze({
  comment: { text: commentText, edited_at: nullable(iso), gone: flag },
  state: { from: state, to: state, suggested: flag },
  assignee: { to: nullable(memberId) },
  label: { to: nullable(label) },
  due: { to: nullable(date) },
  chat: { session_id: sessionId },
});
const ENTRY_BASE = Object.freeze({ seq: positive, at: iso, by: nullable(memberId),
  kind: is((value) => typeof value === 'string' && ENTRY_KIND.test(value)) });
const ENTRY = (value) => {
  if (!isPlainObject(value)) return BAD;
  const extras = Object.hasOwn(ENTRY_EXTRAS, value.kind) ? ENTRY_EXTRAS[value.kind] : {};
  const checked = fields(value, { ...ENTRY_BASE, ...extras });
  return checked === BAD || (checked.gone === true && checked.text !== '') ? BAD : checked;
};
// Oldest first: `seq` rises strictly within a page.
const ENTRIES = (value) => {
  const rows = list(ENTRY, MAX_ENTRIES)(value);
  return rows === BAD || rows.some((row, at) => at > 0 && row.seq <= rows[at - 1].seq) ? BAD : rows;
};

const CHAT = record({ session_id: sessionId, title: nullable(oneLine(0, 240)), gone: flag, by: memberId, at: iso });
const WORK = record({ path: plain(1, 1024), session_id: sessionId, prompter_member_id: nullable(memberId),
  approver_member_id: nullable(memberId), rule: flag, reverted: flag, at: iso });
const SUGGESTION = record({ id: suggestionId, state, because, at: iso });
const TICKET = record({ ...ROW_SPEC, project_id: optional(projectId), deleted_at: optional(iso), text, source: nullable(SOURCE),
  chats: list(CHAT, MAX_CHATS), work: list(WORK, MAX_WORK), suggestion: nullable(SUGGESTION), activity: ENTRIES, more: flag });

const COUNTS = record(Object.fromEntries(rules.STATES.map((name) => [name, count])));
const FOUND_SPEC = Object.freeze({ project_id: projectId, number, title, state });
const DRAFT = record({ id: suggestionId, project_id: projectId, message_id: token, title, text, looks_like: nullable(number), at: iso });
const ONE = Object.freeze({ ticket: TICKET });

/** Host operation -> the fields of its success answer (without `ok`). */
const TICKET_ANSWERS = Object.freeze({
  'team.project.tickets.list': { tickets: list(ROW, MAX_ROWS),
    next: nullable(is((value) => typeof value === 'string' && CURSOR.test(value))), counts: COUNTS, labels: list(label, MAX_LABELS) },
  'team.project.tickets.get': ONE,
  'team.project.tickets.activity': { activity: ENTRIES, more: flag },
  'team.project.tickets.seen': {},
  'team.project.tickets.follow': { following: flag },
  'team.project.tickets.comment': ONE,
  'team.project.tickets.comment_edit': ONE,
  'team.project.tickets.comment_delete': ONE,
  'team.project.tickets.create': { ticket: TICKET, source_kept: flag },
  'team.project.tickets.update': ONE,
  'team.project.tickets.delete': {},
  'team.project.tickets.restore': ONE,
  'team.project.tickets.trash': { tickets: list(TRASH_ROW, MAX_ROWS) },
  'team.tickets.mine': { tickets: list(MINE_ROW, MAX_ROWS), partial: flag },
  'team.project.tickets.work': { ticket: TICKET, session_id: sessionId, linked: flag },
  'team.tickets.sources': { tickets: list(record({ ...FOUND_SPEC, message_id: token }), MAX_FOUND),
    ticket: nullable(record(FOUND_SPEC)), drafts: list(DRAFT, MAX_DRAFTS),
    read: optional(list(token, MAX_FOUND)) }, // Jenny's replies there that were given the project's tickets
  'team.project.tickets.suggestion': { ticket: nullable(TICKET) },
});

/** Whether a checked ticket answer is about the project and the ticket number that were asked for. */
function ticketAsked(operation, checked, asked) {
  if (!asked || !Object.hasOwn(TICKET_ANSWERS, operation)) return true;
  const rows = [...(checked.tickets ?? []), ...(checked.ticket ? [checked.ticket] : [])];
  // `mine` and `sources` ask about no project.
  if (asked.project_id !== undefined && rows.some((row) => row.project_id !== undefined && row.project_id !== asked.project_id)) return false;
  return asked.number === undefined || !checked.ticket || checked.ticket.number === asked.number;
}

// The two ticket events, forwarded as their own push kinds (project-answers.js `RULE_EVENTS`): ids and one word.
const TICKET_EVENTS = Object.freeze({
  team_project_tickets_changed: { kind: 'tickets_changed', spec: { project_id: projectId,
    number: is((value) => value === 0 || rules.isNumber(value)), rev: count, change: oneOf(CHANGES) } },
  team_ticket_news: { kind: 'ticket_news', spec: { project_id: projectId, number, change: oneOf(NEWS_CHANGES),
    actor_member_id: memberId } },
});

module.exports = { TICKET_ANSWERS, TICKET_EVENTS, ticketAsked };
