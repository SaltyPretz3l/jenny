'use strict';

// sessions.list (split out of command-router.js for slice 3-2): only the
// conversations the caller may read, each re-checked through the one
// authorization function after the awaited read, and `total` is that count.
// On the single-owner host every well-formed row is readable; `total` counts the
// rows returned (before slice 3-2 it also counted rows with no id).
//
// Row 175 F9 (`waitingCounts`, a team host only): each row carries `waiting: { approvals, questions }`, the backend's
// pending approvals and question batches of that conversation at read time, each capped at MAX_WAITING, so a member
// client knows them at connect without waiting for the next event. One pass over each pending map per read; the
// single-owner host's rows keep their keys.

const { hostFailure } = require('./api-contract');

const MAX_WAITING = 64;

// Pending entries per conversation id in one backend map (`sessionId` on each entry), capped per conversation.
function countBySession(map) {
  const counts = new Map();
  if (!(map instanceof Map)) return counts;
  for (const pending of map.values()) {
    const id = typeof pending?.sessionId === 'string' ? pending.sessionId : '';
    if (id) counts.set(id, Math.min(MAX_WAITING, (counts.get(id) ?? 0) + 1));
  }
  return counts;
}

// Row 223 Phase 5: a card that waits durably (row 186's parked record on a team host) still waits, also after a restart.
// `since` keeps each conversation's oldest wait (ms), for the row's `waiting.since`.
function addParked(counts, backend, since) {
  let records;
  try { records = backend.parkedDecisions?.list?.({ statuses: ['parked'] }) ?? []; } catch { records = []; }
  for (const record of records) {
    const id = typeof record?.session_id === 'string' ? record.session_id : '';
    if (!id) continue;
    counts.set(id, Math.min(MAX_WAITING, (counts.get(id) ?? 0) + 1));
    if (Number.isSafeInteger(record.parked_at) && !(since.get(id) <= record.parked_at)) since.set(id, record.parked_at);
  }
  return counts;
}

function createSessionList({ backend, identity, allows, safeSession, safeBackendError, waitingCounts = false }) {
  return async function listSessions(command, context) {
    try {
      const value = await backend.listSessions();
      const failure = identity(command, context);
      if (failure) return failure;
      const data = Array.isArray(value?.data) ? value.data : (Array.isArray(value) ? value : []);
      const sessions = data.map(safeSession).filter((session) => session
        && allows(command, context, 'session.read', { kind: 'session', id: session.session_id }));
      if (waitingCounts) {
        const since = new Map();
        const approvals = addParked(countBySession(backend.pendingToolApprovals), backend, since);
        const questions = countBySession(backend.pendingUserQuestions);
        for (const session of sessions) {
          session.waiting = { approvals: approvals.get(session.session_id) ?? 0,
            questions: questions.get(session.session_id) ?? 0,
            ...(since.has(session.session_id) ? { since: new Date(since.get(session.session_id)).toISOString() } : {}) };
        }
      }
      return { ok: true, sessions, total: sessions.length };
    } catch (error) { return safeBackendError(error, command.request_id); }
  };
}

// sessions.create's create (row 223 Phase 3: split out so `team.chat.promote_to_conversation` makes its conversation the
// same way, inside its own receipt): one create at a time, the session cap, the post-await identity checks, the revision
// and `session_changed`. On a team host `teamCollab.conversationCreated` tells the milestone pulse (best effort).
function createSessionCreate({ backend, identity, assertPostAwaitIdentity, safeSession, unwrapData, bumpRevision, publish,
  maxSessions, teamCollab = null }) {
  let creating = false;
  return async function newSession(command, context, { title, projectId }) {
    const initialFailure = identity(command, context);
    if (initialFailure) throw Object.assign(new Error(initialFailure.error.reason), { routerFailure: initialFailure });
    if (creating) return hostFailure('conflict', 'session_create_busy', command.request_id, true);
    creating = true;
    try {
      const listed = await backend.listSessions();
      assertPostAwaitIdentity(command, context);
      const rows = Array.isArray(listed) ? listed : listed?.data;
      if (!Array.isArray(rows)) return hostFailure('unavailable', 'sessions_unavailable', command.request_id);
      if (rows.length >= maxSessions) return hostFailure('limit', 'session_capacity', command.request_id);
      const value = await backend.createSession({ title, projectId });
      assertPostAwaitIdentity(command, context);
      const session = safeSession(unwrapData(value));
      if (!session) return hostFailure('persistence', 'session_create_failed', command.request_id);
      const revision = bumpRevision(session.session_id);
      publish('session_changed', { session_id: session.session_id, revision, reason: 'created' });
      try {
        teamCollab?.conversationCreated?.({ sessionId: session.session_id, projectId, memberId: context?.actor?.member_id });
      } catch (_error) { /* the pulse is best effort */ }
      return { ok: true, session, revision };
    } finally { creating = false; }
  };
}

module.exports = { MAX_WAITING, createSessionCreate, createSessionList };
