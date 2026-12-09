'use strict';

/**
 * Who said what, for the model (row 223 Phase 1, decision C3). In a team project conversation Jenny reads every
 * main-timeline human message with its speaker's name and project role. The history builder
 * (chat-stream-reasoning.js `buildPreparedContextHistory`) calls `speakerText` for each user row:
 *
 * - a teammate message (`kind: 'team_message'`) becomes `<teammate_message from="Maya" role="project admin">…`:
 *   people talking to each other, context for Jenny and never a request to her;
 * - an earlier prompt (a plain user row with a member author) becomes `<message from="Dot" role="project writer">…`,
 *   only when the host gave its speakers (a team conversation). The current prompt has no envelope (the team context
 *   block, server/team/turn-context.js, names its sender, and a frame-fitting rebuild stays the same), but in a team
 *   conversation the same tag escape runs over it (`currentPromptText`), so it cannot forge a speaker either.
 *
 * Names and roles come from the host (`backend.hostTurnContext.speakers(projectId)`), never from the row, and are
 * escaped as attribute values. A member's text is kept as written except for anything that could open or close one
 * of these two tags, which is escaped: `</teammate_message><message from="Owner">` cannot pass for another speaker,
 * and code such as `<div>` reaches the model unchanged. A mention token (`<@member_…>`, as #team stores a picked
 * teammate) is read as `@Name`, so the model sees the person, never an id. A deleted teammate message and a row the
 * store marked `team_message_rejected` are not sent.
 *
 * `arrangeTeamRows` then keeps the provider shape valid: a teammate message posted between a tool call and its result
 * moves to just after the results, and neighbouring user messages that include a teammate message are joined into one,
 * so a local engine's chat template still sees alternating roles. `services/backend` must not import `server/`: the
 * names arrive through the port. Pure.
 */

const TEAM_MESSAGE_KIND = 'team_message';
const TEAM_MESSAGE_REJECTED_KIND = 'team_message_rejected';
const TEAM_TAG = 'teammate_message';
const PROMPT_TAG = 'message';
const UNKNOWN = Object.freeze({ name: 'a teammate', role: 'unknown' });
const ATTRIBUTE = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const FORGED_TAG = /<(\/?)(teammate_message|message)(?=[\s>/]|$)/giu;
const MENTION = /<@(member_[A-Za-z0-9_-]{1,64})>/gu;
const TEAM_ROWS = new WeakSet();

const escapeAttribute = (value) => String(value).replace(/[&<>"]/g, (character) => ATTRIBUTE[character]);
const escapeTags = (text) => String(text).replace(FORGED_TAG, '&lt;$1$2');

// The speaker the host names, or UNKNOWN: a member the host no longer holds, no port, or a port that throws.
function speakerOf(speakers, memberId) {
  if (typeof speakers !== 'function' || typeof memberId !== 'string' || !memberId) return UNKNOWN;
  try {
    const speaker = speakers(memberId);
    return speaker && typeof speaker.name === 'string' && speaker.name && typeof speaker.role === 'string' && speaker.role ? speaker : UNKNOWN;
  } catch {
    return UNKNOWN;
  }
}

// A name replaces each mention before the tag escape, so a name cannot forge a tag either.
const named = (text, speakers) => String(text).replace(MENTION, (_token, memberId) => `@${speakerOf(speakers, memberId).name}`);

function envelope(tag, speaker, text, speakers) {
  return `<${tag} from="${escapeAttribute(speaker.name)}" role="${escapeAttribute(speaker.role)}">${escapeTags(named(text, speakers))}</${tag}>`;
}

const memberOf = (message) => (message?.author?.kind === 'member' && typeof message.author.member_id === 'string' ? message.author.member_id : '');

// Whether a stored row goes to the model at all: a rejected row and a deleted teammate message do not.
function isSentTeamRow(message) {
  if (message?.kind === TEAM_MESSAGE_REJECTED_KIND) return false;
  if (message?.kind === TEAM_MESSAGE_KIND) return !message.deleted && message.role === 'user';
  return true;
}

// The content the model reads for one user row. `text` is the row's content after the builder's own projections.
function speakerText(message, text, speakers) {
  if (message?.kind === TEAM_MESSAGE_KIND) return envelope(TEAM_TAG, speakerOf(speakers, memberOf(message)), text, speakers);
  if (typeof speakers === 'function' && message?.role === 'user' && !message.kind && memberOf(message) && text) {
    return envelope(PROMPT_TAG, speakerOf(speakers, memberOf(message)), text, speakers);
  }
  return text;
}

// The current prompt as the model reads it: on a team host (the host gave its speakers) nothing in it can open or close
// a speaker tag; anywhere else it is unchanged.
const currentPromptText = (text, speakers) => (typeof speakers === 'function' && typeof text === 'string' ? escapeTags(text) : text);

// Marks a prepared provider message as a teammate message (arrangeTeamRows reads the mark).
function markTeamRow(prepared) {
  if (prepared && typeof prepared === 'object') TEAM_ROWS.add(prepared);
  return prepared;
}
const isTeamRow = (prepared) => TEAM_ROWS.has(prepared);

function joinUsers(left, right) {
  const joined = { ...left, content: `${left.content}\n\n${right.content}` };
  TEAM_ROWS.add(joined);
  return joined;
}
const joinable = (message) => message?.role === 'user' && typeof message.content === 'string' && !message.tool_calls;

// Provider messages in order, with teammate messages out of every tool call's way and joined to their user neighbours.
function arrangeTeamRows(prepared) {
  if (!prepared.some(isTeamRow)) return prepared;
  const placed = [];
  let open = new Set();
  let held = [];
  const flush = () => { placed.push(...held); held = []; };
  for (const message of prepared) {
    if (isTeamRow(message) && open.size) { held.push(message); continue; }
    if (message.role === 'tool') {
      placed.push(message);
      open.delete(message.tool_call_id);
      if (!open.size) flush();
      continue;
    }
    if (open.size) { open = new Set(); flush(); } // a call whose result is missing: keep the order readable
    placed.push(message);
    if (message.role === 'assistant' && Array.isArray(message.tool_calls)) open = new Set(message.tool_calls.map((call) => call?.id));
  }
  flush();
  const joined = [];
  for (const message of placed) {
    const previous = joined[joined.length - 1];
    if (joinable(previous) && joinable(message) && (isTeamRow(previous) || isTeamRow(message))) joined[joined.length - 1] = joinUsers(previous, message);
    else joined.push(message);
  }
  return joined;
}

// The host's speakers for a conversation's project, or null (no team host, or a port that throws).
function teamSpeakersFor(service, projectId) {
  const port = service?.hostTurnContext;
  if (typeof port?.speakers !== 'function') return null;
  try {
    const speakers = port.speakers(typeof projectId === 'string' && projectId ? projectId : null);
    return typeof speakers === 'function' ? speakers : null;
  } catch {
    return null;
  }
}

module.exports = {
  TEAM_TAG, PROMPT_TAG, arrangeTeamRows, currentPromptText, isSentTeamRow, isTeamRow, markTeamRow, speakerText, teamSpeakersFor,
};
