'use strict';

// Show all (row 277, G5): a command or change too long for a phone's card, read there in parts. The PC keeps which parts
// it has sent to which phone, so Allow over a long text is taken only after its last part went out, and only for the
// very input those parts came from. Kept in memory; a phone that starts over reads again.
const { remoteError } = require('./remote-errors');
const { wholeText } = require('./remote-approval-cards');
const { REMOTE_LIMITS } = require('./remote-limits');

const keyOf = (actor, card, digest) => `${actor?.device_id}\n${card}\n${digest}`;

// Between two characters: a pair that stands for one character is never cut in half.
function cutAt(text, index) {
  const code = text.charCodeAt(index - 1);
  return index < text.length && code >= 0xd800 && code <= 0xdbff ? index - 1 : index;
}

function createApprovalText({ partChars = REMOTE_LIMITS.APPROVAL_TEXT_PART_CHARS, maxCards = REMOTE_LIMITS.APPROVAL_TEXT_CARDS } = {}) {
  const sent = new Map();

  function readPart(actor, { card, digest, exact, part }) {
    const text = wholeText(exact);
    const parts = Math.max(1, Math.ceil(text.length / partChars));
    if (part >= parts) throw remoteError('invalid_request', 'bad_part');
    const key = keyOf(actor, card, digest);
    const read = sent.get(key) || { parts, seen: new Set() };
    read.seen.add(part);
    sent.delete(key);
    sent.set(key, read);
    while (sent.size > maxCards) sent.delete(sent.keys().next().value);
    return { part, parts, text: text.slice(cutAt(text, part * partChars), cutAt(text, (part + 1) * partChars)) };
  }

  function wasRead(actor, card, digest) {
    const read = sent.get(keyOf(actor, card, digest));
    return Boolean(read) && read.seen.size === read.parts;
  }

  return Object.freeze({ read: readPart, wasRead });
}

module.exports = { createApprovalText };
