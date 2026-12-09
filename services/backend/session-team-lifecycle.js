'use strict';

// Row 223 Phase 7 (C1): a team conversation's status and pin, kept on the session record as `team_status`
// ('needs_review' or 'resolved'; an active chat has no field) and `team_pinned` (true; an unpinned chat has no field).
// The host owns both (server/team/conversation-lifecycle.js); the stored rule is team-message-fields.js
// `applyTeamSessionFields`.
//
// The fields are written only through `writeTeamLifecycle` (the store's generic `updateSession` strips them), never
// bump the conversation's recency and are not copied into a branch.

const { TEAM_STATUSES, applyTeamSessionFields } = require('./team-message-fields');

const ACTIVE = TEAM_STATUSES[0];

// What a record says beyond the defaults: { team_status?, team_pinned? }.
function lifecycleOf(record) {
  const fields = applyTeamSessionFields(record);
  return {
    ...(fields.team_status && fields.team_status !== ACTIVE ? { team_status: fields.team_status } : {}),
    ...(fields.team_pinned === true ? { team_pinned: true } : {}),
  };
}

/** The stored status and pin of a conversation, read from the cache (never a transcript load): `{}` when neither is set. */
function readTeamLifecycle(store, sessionId) {
  try {
    const record = typeof store?.peekSession === 'function' ? store.peekSession(sessionId) : store?.getSession?.(sessionId);
    return lifecycleOf(record);
  } catch {
    return {};
  }
}

/** Replaces both fields (`active` and `false` remove theirs). True when the values are valid and the write held. */
function writeTeamLifecycle(store, sessionId, { team_status: status = ACTIVE, team_pinned: pinned = false } = {}) {
  if (typeof store?._updateSessionRecord !== 'function') return false;
  if (!TEAM_STATUSES.includes(status) || typeof pinned !== 'boolean') return false;
  return Boolean(store._updateSessionRecord(sessionId,
    { team_status: status === ACTIVE ? undefined : status, team_pinned: pinned ? true : undefined }, { bumpUpdatedAt: false }));
}

module.exports = { ACTIVE_STATUS: ACTIVE, lifecycleOf, readTeamLifecycle, writeTeamLifecycle };
