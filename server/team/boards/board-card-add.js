'use strict';

// Pin to board (row 223 Phase 7, change C4, spec section 3.6): `team.board.card_add { project_id, board_id, source }`
// turns one message into one card on a team board. The host reads the message itself, so a member client never
// hands the host text to pin.
//
// The router has run the one authorization function for the registry row `board.write` (a writer of the project) and
// validated the closed params. This module adds the two reads the operation makes of its source, each through that
// same function (`authorize`):
//   - source { kind: 'message', channel_id, message_id }: the caller's device may read the channel (`chat.read`). The
//     card is a note holding the message's text, cleaned as the desktop's pin cleans a note and cut at PIN_NOTE_CHARS.
//   - source { kind: 'conversation', session_id, message_id }: the caller's device may read the conversation
//     (`session.read`) and the conversation is in the board's own project. The card is a chat card naming the
//     conversation and the row, with the conversation's title and the row's text as one line.
// Both run before the stores are asked and again inside the board's queue (`check`), so a member who lost access while
// the call waited writes nothing. A source the caller may not read, in either kind, is `team_not_found`: it does not
// say whether the source exists.
//
// Only what a person said is pinned: a teammate's message (not deleted), a prompt and Jenny's reply. A tool row, a
// system row, a thinking segment (never a row of its own), a side-thread reply (kept apart from the rows), a deleted
// message and an id nobody holds are all `team_message_not_found`.
//
// The write is one batch with one `card.add` and no x or y (the board places it in free space), applied as the caller
// under a fresh batch id. A one-card apply is not a bulk removal, so it has no audit entry of its own; the store
// announces the applied batch to the members who have the board open.
//
// Logs carry nothing from here: the command layer logs the operation and a reason word, never a message text, a title,
// a board name, an id or a path.

const crypto = require('node:crypto');

const { hostFailure } = require('../../api-contract');
const { channelKind, channelProject } = require('../../../services/host/team-chat-schema');
const { EXCERPT_MAX, TITLE_MAX, cutAt, cutNote, oneLine } = require('../../../services/boards/board-pin');

const PIN_NOTE_CHARS = 2000;

const unavailable = () => hostFailure('unavailable', 'team_board_unavailable', '', true);
const notFound = () => hostFailure('forbidden', 'team_not_found');
const noMessage = () => hostFailure('conflict', 'team_message_not_found');
const outsideProject = () => hostFailure('invalid', 'team_board_chat_outside_project');
const excerptMismatch = () => hostFailure('invalid', 'team_board_excerpt_mismatch');

// Canonical text comparison for client-selected excerpts (row 259 RC-01): collapses whitespace and control chars,
// and also supports rendered Markdown text where inline markers (`**`, `` ` ``, `[label](url)`) are absent in the DOM.
const HIDDEN_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu;
const canonText = (text) => String(text ?? '').replace(HIDDEN_RE, ' ').replace(/\s+/gu, ' ').trim();
const plainMarkdown = (text) => canonText(String(text ?? '')
  .replace(/^[ \t]*```[^\n]*$/gmu, '')
  .replace(/(^|\n)\s*(?:#{1,6}\s+|>\s+|[-*+]\s+|\d+\.\s+)/gu, '$1')
  .replace(/!\[([^\]]*)\]\([^)]*\)/gu, '$1')
  .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
  .replace(/`+/gu, '')
  .replace(/\*\*|__|~~/gu, '')
  .replace(/(?<=^|[^\p{L}\p{N}])[*_]+(?=\S)|(?<=\S)[*_]+(?=[^\p{L}\p{N}]|$)/gu, ''));

function excerptMatchesSource(sourceText, requested) {
  const needle = canonText(requested);
  if (!needle) return false;
  return canonText(sourceText).includes(needle) || plainMarkdown(sourceText).includes(needle);
}

// The value of a port call, or `fallback` when it throws.
function attempt(fn, fallback = null) {
  try { return fn(); } catch { return fallback; }
}

const noteText = (text) => {
  const clean = cutNote(text);
  return clean.length > PIN_NOTE_CHARS ? `${cutAt(clean, PIN_NOTE_CHARS - 1)}…` : clean;
};

// The text of a session row that may be pinned, or '' for one that may not.
function pinnableText(row) {
  if (row === null || typeof row !== 'object' || typeof row.content !== 'string') return '';
  if (row.kind === 'team_message') return row.deleted ? '' : row.content;
  if (row.kind) return '';
  if (row.role === 'user') return row.content;
  return row.role === 'assistant' && !row.tool_call && !row.tool_result ? row.content : '';
}

/**
 * authorize({ device_id }, action, resource): the host's one authorization function. sources: { chat() -> the chat
 * store (getMessage) or null, sessions() -> the session store (peekSessionMessages, peekSessionSummary) or null }.
 * sessionProject(id): the project a conversation is in, or null. A missing port answers `team_board_unavailable`.
 * Answers { check(call), run(call) } for the operations table of board-commands.js.
 */
function createBoardCardAdd({ authorize, sources, sessionProject } = {}) {
  const ready = typeof authorize === 'function' && typeof sources?.chat === 'function' && typeof sources?.sessions === 'function'
    && typeof sessionProject === 'function';
  const allowed = (deviceId, action, resource) => attempt(() => authorize({ device_id: deviceId }, action, resource)?.ok === true, false);

  // null when the caller may read the source (and a channel/conversation belongs to the project, never a DM), else the refusal.
  function readDenial({ params, deviceId }) {
    if (!ready) return unavailable();
    const { source } = params;
    if (source.kind === 'message') {
      const kind = channelKind(source.channel_id);
      if (!kind || kind === 'dm') return outsideProject();
      if (!allowed(deviceId, 'chat.read', { kind: 'channel', id: source.channel_id })) return notFound();
      const ownerProject = channelProject(source.channel_id);
      return ownerProject === null || ownerProject === params.project_id ? null : outsideProject();
    }
    if (!allowed(deviceId, 'session.read', { kind: 'session', id: source.session_id })) return notFound();
    return attempt(() => sessionProject(source.session_id)) === params.project_id ? null : outsideProject();
  }

  function messageCard(source, requestedExcerpt) {
    const read = attempt(() => sources.chat()?.getMessage?.(source.channel_id, source.message_id));
    if (read === undefined || read === null) return { failure: unavailable() };
    const message = read.ok === true ? read.message : null;
    const raw = message && !message.deleted && typeof message.text === 'string' ? message.text : '';
    if (!noteText(raw)) return { failure: noMessage() };
    if (requestedExcerpt !== undefined) {
      if (!excerptMatchesSource(raw, requestedExcerpt)) return { failure: excerptMismatch() };
      const narrow = noteText(requestedExcerpt);
      return narrow ? { kind: 'note', data: { text: narrow } } : { failure: excerptMismatch() };
    }
    return { kind: 'note', data: { text: noteText(raw) } };
  }

  function conversationCard(source, requestedExcerpt) {
    const store = attempt(() => sources.sessions());
    if (!store) return { failure: unavailable() };
    const rows = attempt(() => store.peekSessionMessages(source.session_id), []);
    const row = Array.isArray(rows) ? rows.find((entry) => entry?.id === source.message_id) : undefined;
    const raw = pinnableText(row);
    const fullExcerpt = oneLine(raw, EXCERPT_MAX);
    if (!fullExcerpt) return { failure: noMessage() };
    let excerpt = fullExcerpt;
    if (requestedExcerpt !== undefined) {
      if (!excerptMatchesSource(raw, requestedExcerpt)) return { failure: excerptMismatch() };
      excerpt = oneLine(requestedExcerpt, EXCERPT_MAX);
      if (!excerpt) return { failure: excerptMismatch() };
    }
    const summary = attempt(() => store.peekSessionSummary(source.session_id));
    const title = oneLine(typeof summary?.title === 'string' ? summary.title : '', TITLE_MAX);
    return { kind: 'chat', data: { session_id: source.session_id, message_id: source.message_id, title, excerpt } };
  }

  async function run(call) {
    const { boards, params, actor, recheck } = call;
    const denied = readDenial(call);
    if (denied) return denied;
    // A channel this host has not read since it started is loaded first (the queue's `check` asks the caller again after).
    if (params.source.kind === 'message') { try { await sources.chat()?.ensureLoaded?.(params.source.channel_id); } catch { return unavailable(); } }
    const card = params.source.kind === 'message' ? messageCard(params.source, params.excerpt) : conversationCard(params.source, params.excerpt);
    if (card.failure) return card.failure;
    const cardId = crypto.randomUUID();
    const batch = { batch_id: `pin-${crypto.randomUUID()}`, board_id: params.board_id,
      ops: [{ op: 'card.add', card: { id: cardId, kind: card.kind, data: card.data } }] };
    const applied = await boards.apply({ projectId: params.project_id, boardId: params.board_id, actor, recheck, batch });
    return applied?.ok === true ? { ok: true, rev: applied.rev, card_id: cardId } : applied;
  }

  return Object.freeze({ check: readDenial, run });
}

module.exports = { PIN_NOTE_CHARS, createBoardCardAdd };
