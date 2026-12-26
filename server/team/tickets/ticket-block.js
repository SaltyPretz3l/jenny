'use strict';

// Row 272: the `tickets` block of a reply, the only way Jenny asks for anything about tickets. A closed fence whose lines are:
//
//   ```tickets
//   state: review              move the ticket this chat is about (one of STATES)
//   because: The tests pass.   why, one line, optional
//   new: Fix the login page    draft a ticket, at most DRAFTS_MAX of them
//   more: It fails on Safari.  what it is about, one line, optional
//   ```
//
// Reading is strict: an unclosed fence, or a line that is none of these, reads as nothing. Model output is untrusted: every value is one
// flattened, clipped line. Pure; it changes nothing (ticket-proposals.js records what it answers, a member decides).

const { LIMITS } = require('../collab-contract');
const { BECAUSE_MAX_CHARS, isState } = require('./ticket-schema');

const FENCE = /^ {0,3}```[ \t]*tickets[ \t]*\r?\n([\s\S]*?)^ {0,3}```[ \t]*$/imu;
const LINE = /^(state|because|new|more)[ \t]*:[ \t]*(.*)$/iu;
const DRAFTS_MAX = 5;
const MORE_MAX_CHARS = 2000; // so that a conversation's waiting drafts fit one answer
const REPLY_MAX_CHARS = 400_000; // a longer reply is not read

const oneLine = (value, max) => [...value.toWellFormed().replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/gu, ' ').trim()].slice(0, max).join('').trim();

/** `{ state: null | { to, because }, drafts: [{ title, text }] }`, or null when the reply asks for nothing. */
function readTicketsBlock(text) {
  if (typeof text !== 'string' || text.length > REPLY_MAX_CHARS) return null;
  const body = FENCE.exec(text)?.[1];
  if (body === undefined) return null;
  let state = null;
  const drafts = [];
  let last = null; // what a `because` or a `more` belongs to
  for (const raw of body.split('\n')) {
    if (raw.trim() === '') continue;
    const match = LINE.exec(raw.trim());
    if (!match) return null;
    const word = match[1].toLowerCase();
    if (word === 'state') {
      const to = match[2].trim().toLowerCase();
      if (state !== null || !isState(to)) return null;
      state = last = { to, because: '' };
    } else if (word === 'new') {
      const title = oneLine(match[2], LIMITS.TICKET_TITLE_MAX_CHARS);
      if (title === '') return null;
      last = { title, text: '' };
      drafts.push(last);
    } else {
      const key = word === 'because' ? 'because' : 'text';
      if (last === null || last[key] !== '') return null;
      last[key] = oneLine(match[2], key === 'because' ? BECAUSE_MAX_CHARS : MORE_MAX_CHARS);
    }
  }
  return state === null && drafts.length === 0 ? null : { state, drafts: drafts.slice(0, DRAFTS_MAX) };
}

module.exports = { DRAFTS_MAX, readTicketsBlock };
