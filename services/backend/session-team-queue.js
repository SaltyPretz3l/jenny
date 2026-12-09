'use strict';

// Row 223 Phase 1 (C3): a team conversation's shared "Next up" queue, kept on the session record as `team_queue` so
// a host restart keeps it. The host owns it (server/team/shared-turn-queue.js) and validates every entry with
// server/team/collab-schemas-work.js `validateQueueEntry`; the store only bounds what it keeps: at most eight plain
// records of the entry's closed keys, each value of the expected type and size. Anything else is dropped on read,
// so a damaged record costs a queued prompt, never the conversation.
//
// The field is written only through `writeTeamQueue` (the store's generic `updateSession` strips it), never bumps
// the conversation's recency, is not part of the summary and is not copied into a branch.

const QUEUE_MAX = 8; // collab-contract.js LIMITS.QUEUE_MAX (tests/server/team-shared-turn-queue.test.js holds them equal)
const PROMPT_MAX_UNITS = 32000; // twice LIMITS.MESSAGE_MAX_CHARS: code points are the host's check
const ID_MAX = 128;
const ATTACHMENTS_MAX = 8;
const KEYS = Object.freeze(['queue_id', 'member_id', 'device_id', 'prompt', 'board_id', 'attachment_ids', 'created_at']);

const shortString = (value) => typeof value === 'string' && value.length > 0 && value.length <= ID_MAX;

function isStoredEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const keys = Object.keys(entry);
  if (keys.length !== KEYS.length || !KEYS.every((key) => Object.hasOwn(entry, key))) return false;
  return shortString(entry.queue_id) && shortString(entry.member_id) && shortString(entry.device_id)
    && typeof entry.prompt === 'string' && entry.prompt.length > 0 && entry.prompt.length <= PROMPT_MAX_UNITS
    && (entry.board_id === null || shortString(entry.board_id)) && shortString(entry.created_at)
    && Array.isArray(entry.attachment_ids) && entry.attachment_ids.length <= ATTACHMENTS_MAX
    && entry.attachment_ids.every(shortString);
}

/** `{ team_queue }` when the record holds a non-empty queue (bad entries dropped, eight at most), else `{}`. */
function teamQueueField(record) {
  const list = Array.isArray(record?.team_queue) ? record.team_queue : [];
  const kept = list.filter(isStoredEntry).slice(0, QUEUE_MAX)
    .map((entry) => ({ ...entry, attachment_ids: [...entry.attachment_ids] }));
  return kept.length ? { team_queue: kept } : {};
}

/** The stored queue of a conversation, read by reference from the cache (never a transcript load): an array. */
function readTeamQueue(store, sessionId) {
  try {
    const record = typeof store?.peekSession === 'function' ? store.peekSession(sessionId) : store?.getSession?.(sessionId);
    return teamQueueField(record).team_queue ?? [];
  } catch {
    return [];
  }
}

/** Replaces the conversation's queue (an empty list removes the field). True when the write held. */
function writeTeamQueue(store, sessionId, entries) {
  if (typeof store?._updateSessionRecord !== 'function' || !Array.isArray(entries)) return false;
  const field = teamQueueField({ team_queue: entries });
  return Boolean(store._updateSessionRecord(sessionId, { team_queue: field.team_queue ?? [] }, { bumpUpdatedAt: false }));
}

module.exports = { QUEUE_KEYS: KEYS, QUEUE_MAX, readTeamQueue, teamQueueField, writeTeamQueue };
