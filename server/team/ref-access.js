'use strict';

const { hostFailure } = require('../api-contract');

/**
 * Row 223 Phase 7 (C2): what a member must be able to read to link it in a message. A ref is a pointer, never a copy,
 * so the check is the target's own read row of the one authorization function, asked for the posting member's device
 * at post time:
 *
 *   conversation -> `session.read` on the conversation      message  -> `chat.read` on the channel
 *   file         -> `project.files.read` on the project     board    -> `board.read` on the project
 *   decision     -> `project.brain.read` on the project
 *
 * One ref the poster cannot read refuses the whole post (`team_chat_ref_invalid`, the word a malformed ref already
 * gets): nothing is dropped silently and no answer says which ref it was. Whether the target still exists is not
 * asked here: a reader's client shows a ref it cannot open as such.
 */
const REF_ROWS = Object.freeze({
  conversation: (ref) => ['session.read', { kind: 'session', id: ref.session_id }],
  message: (ref) => ['chat.read', { kind: 'channel', id: ref.channel_id }],
  file: (ref) => ['project.files.read', { kind: 'project', id: ref.project_id }],
  board: (ref) => ['board.read', { kind: 'project', id: ref.project_id }],
  decision: (ref) => ['project.brain.read', { kind: 'project', id: ref.project_id }],
});

/** True when `can(action, resource)` allows every ref's read row (an unknown kind is never readable). */
function refsReadable(refs, can) {
  if (refs === undefined) return true;
  if (!Array.isArray(refs) || typeof can !== 'function') return false;
  return refs.every((ref) => {
    const row = Object.hasOwn(REF_ROWS, ref?.kind) ? REF_ROWS[ref.kind](ref) : null;
    try { return row !== null && can(row[0], row[1]) === true; } catch { return false; }
  });
}

/** null when the poster may link every ref, else the refusal. */
function refRefusal(refs, can, requestId = '') {
  return refsReadable(refs, can) ? null : hostFailure('forbidden', 'team_chat_ref_invalid', requestId);
}

/** For a caller that holds the one function and a device id: (deviceId, refs) -> null or the refusal. */
function createRefAccess({ authorize }) {
  if (typeof authorize !== 'function') throw new TypeError('createRefAccess requires authorize.');
  return (deviceId, refs) => refRefusal(refs, (action, resource) => authorize({ device_id: deviceId }, action, resource)?.ok === true);
}

module.exports = { REF_ROWS, createRefAccess, refRefusal, refsReadable };
