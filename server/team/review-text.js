'use strict';

// Row 223 Phase 5: the text rules of a review, one copy for the host (approval-review.js, team-parked.js) and for main
// (services/team/ipc-methods-approvals.js checks the same values before anything is sent). No other dependency than the
// frozen limits, so main can load it without the host's modules.

const { LIMITS } = require('./collab-contract');

const GUIDANCE_CONTROL = /(?![\t\n\r])\p{Cc}/u;
const LINE_CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/u;

const codePoints = (value) => [...value].length;

/** Guidance as a member typed it: 1 to 800 code points, not blank, tab and line breaks only as control characters. */
function guidanceValid(value) {
  return typeof value === 'string' && value.length <= LIMITS.GUIDANCE_MAX_CHARS * 2 && value.isWellFormed()
    && !GUIDANCE_CONTROL.test(value) && value.trim() !== '' && codePoints(value) <= LIMITS.GUIDANCE_MAX_CHARS;
}

/** An ask's note: one line of 0 to 200 code points. */
function askNoteValid(value) {
  return typeof value === 'string' && value.length <= LIMITS.ASK_NOTE_MAX_CHARS * 2 && value.isWellFormed()
    && !LINE_CONTROL.test(value) && codePoints(value) <= LIMITS.ASK_NOTE_MAX_CHARS;
}

/** Host text made safe for the client's closed records: control characters as spaces, at most `max` code points, well formed. */
function safeLabel(value, max) {
  return [...String(value ?? '').replace(/\p{Cc}/gu, ' ')].slice(0, max).join('').toWellFormed();
}

module.exports = { LINE_CONTROL, askNoteValid, guidanceValid, safeLabel };
