'use strict';

// Row 223 Phase 7 (C7) on the member client: the closed answers of the project hub's two project-level host
// operations, split out of project-answers.js to keep it under its size cap, and the two status words a listed
// conversation and a snapshot's session carry. Every record is closed (approval-answers.js `closed`): a key it does not
// name, a wrong type or an over-bound text refuses the whole answer, never trimmed. Texts count UTF-16 units as the
// host's bounds do. No state.
//   team.project.conversation.status -> { session_id, team_status, team_pinned, revision }
//   team.search -> { results, more, partial, next_before }: each result exactly one of five shapes (message, chat,
//     decision, brief, file), at most 50 dated rows (everything but a file) and 50 file rows.

const { isSessionId } = require('../../server/team/ids');
const { isPlainObject, isProjectId } = require('../../server/team/member-schema');
const { closed, iso, memberId, oneLine, plain } = require('./approval-answers');
const { BAD, flag, is, list, nullable, oneOf } = require('./answer-rules');
const { isCursor, isExcerpt } = require('./chat-answers');
const { isAuthor } = require('./chat-live');
const { isDecisionId } = require('./ipc-methods-brain');
const { isChannelId, isMessageId } = require('./chat-shapes');
const { STATUSES } = require('./ipc-methods-hub');

const MAX_DATED = 50;
const MAX_FILES = 50;
const TITLE_MAX = 240;
const PATH_MAX = 1024;
const CONTROL = /\p{Cc}/u;

const sessionId = is(isSessionId);
const projectId = is(isProjectId);
const positive = is((value) => Number.isSafeInteger(value) && value >= 1);
const upTo = (max, rule) => (value) => (typeof value === 'string' && value.length <= max ? rule(value) : BAD);
const revision = is((value) => typeof value === 'string' && value.length <= 160 && !CONTROL.test(value));
// A Project Chat row's id (a teammate's message, a turn or a reply): printable, as the host's message references are.
const rowId = is((value) => typeof value === 'string' && /^[!-~]{1,256}$/u.test(value));
const excerpt = is(isExcerpt);
const only = (kind) => oneOf([kind]);

// The channel message author the chat client already validates (chat-live.js `isAuthor`), rebuilt.
const MESSAGE_AUTHOR = (value) => (isAuthor(value) ? { kind: value.kind, member_id: value.member_id } : BAD);
// A chat row's author: Jenny's reply or a member's message (a member id the host no longer knows is null).
const JENNY = closed({ kind: only('jenny') });
const MEMBER = closed({ kind: only('member'), member_id: nullable(memberId) });
const CHAT_AUTHOR = (value) => (isPlainObject(value) && value.kind === 'jenny' ? JENNY(value) : MEMBER(value));

const RESULTS = Object.freeze({
  message: closed({ kind: only('message'), at: iso, channel_id: is(isChannelId), message_id: is(isMessageId), seq: positive,
    root_id: nullable(is(isMessageId)), author: MESSAGE_AUTHOR, excerpt }),
  chat: closed({ kind: only('chat'), at: iso, project_id: projectId, session_id: sessionId, message_id: rowId, author: CHAT_AUTHOR,
    title: upTo(TITLE_MAX, oneLine(0, TITLE_MAX)), excerpt }),
  decision: closed({ kind: only('decision'), at: iso, project_id: projectId, decision_id: is(isDecisionId), author_member_id: nullable(memberId),
    title: upTo(TITLE_MAX, oneLine(0, TITLE_MAX)), excerpt }),
  brief: closed({ kind: only('brief'), at: iso, project_id: projectId, excerpt }),
  file: closed({ kind: only('file'), project_id: projectId, path: upTo(PATH_MAX, plain(1, PATH_MAX)) }),
});

// One result by its kind; a kind with no shape, or a row that fails its shape, is BAD.
const RESULT = (value) => (isPlainObject(value) && typeof value.kind === 'string' && Object.hasOwn(RESULTS, value.kind) ? RESULTS[value.kind](value) : BAD);

// The results of a search: at most 50 dated rows and 50 file rows together; one bad row refuses the answer.
function results(value) {
  const rows = list(RESULT, MAX_DATED + MAX_FILES)(value);
  if (rows === BAD) return BAD;
  const files = rows.filter((row) => row.kind === 'file').length;
  return files <= MAX_FILES && rows.length - files <= MAX_DATED ? rows : BAD;
}

/** Host operation -> the fields of its success answer (without `ok`). */
const HUB_ANSWERS = Object.freeze({
  'team.project.conversation.status': { session_id: sessionId, team_status: oneOf(STATUSES), team_pinned: flag, revision },
  'team.search': { results, more: flag, partial: flag, next_before: nullable(is(isCursor)) },
});

/**
 * `team_status` ('needs_review' or 'resolved' only: an active chat has no key) and `team_pinned` (true only) of a listed
 * conversation or a snapshot's session, when `value` carries them rightly; any other value is left out, not an error.
 */
function teamFlags(value) {
  return { ...(value.team_status === 'needs_review' || value.team_status === 'resolved' ? { team_status: value.team_status } : {}),
    ...(value.team_pinned === true ? { team_pinned: true } : {}) };
}

/** `rule` with the two status words of the raw value added to what it answers; BAD stays BAD. */
const withTeamFlags = (rule) => (value) => {
  const checked = rule(value);
  return checked === BAD ? BAD : { ...checked, ...teamFlags(value) };
};

module.exports = { HUB_ANSWERS, teamFlags, withTeamFlags };
