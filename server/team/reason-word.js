'use strict';

// The shape of a reason word (`team_jenny_failed`, `team_chat_archived`): lower case, digits and underscores, at most 80
// characters. A reason that leaves a coordinator, a log line or an event must have this shape; anything else is
// replaced by the caller's fallback, so free text never travels as a reason.

const REASON_WORD = /^[a-z][a-z0-9_]{0,79}$/u;

/** `value` when it is a reason word, else `fallback`. */
const reasonWord = (value, fallback) => (typeof value === 'string' && REASON_WORD.test(value) ? value : fallback);

module.exports = { REASON_WORD, reasonWord };
