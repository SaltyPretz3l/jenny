'use strict';

const { hasDurableProof } = require('../backend/conversation-store-port');
const { GENERAL_PROJECT_ID } = require('./project-schema');

function isFutureSchema(store) {
  return typeof store?.hasNewerSchema === 'function' && store.hasNewerSchema() === true;
}

function usablePort(store) {
  const port = store?.conversationStore;
  return port
    && typeof port.getSession === 'function'
    && typeof port.getRollbackSnapshot === 'function'
    && typeof port.restoreSnapshot === 'function'
    && typeof port.updateSession === 'function'
    ? port
    : null;
}

function restoreSnapshot(port, sessionId, snapshot) {
  if (!snapshot) return true;
  try {
    return hasDurableProof(port.restoreSnapshot(sessionId, snapshot));
  } catch (_error) {
    return false;
  }
}

function failedAssignment(reason, failureStore, {
  canonicalRestored = true,
} = {}) {
  return {
    ok: false,
    reason,
    repair: {
      failure_store: failureStore,
      canonical_restored: canonicalRestored,
      repair_required: !canonicalRestored,
    },
  };
}

// A new chat that is still empty may be moved to General before its first message: it then keeps files in a folder of
// its own, as a chat started in General does (session-store-create-record.js). One that has been used gains nothing.
function startsInGeneral(session, projectId) {
  return projectId === GENERAL_PROJECT_ID && session?.session_type === 'chat' && !session.session_role && !session.spawned_from
    && Array.isArray(session.messages) && session.messages.length === 0;
}

function assignSessionProjectDurably({
  sessionStore,
  sessionId,
  projectId,
} = {}) {
  const canonicalPort = usablePort(sessionStore);
  if (!canonicalPort) {
    return failedAssignment('session_store_unavailable', 'preflight');
  }
  if (isFutureSchema(sessionStore)) {
    return failedAssignment('session_store_future_schema', 'canonical');
  }

  const canonicalSnapshot = canonicalPort.getRollbackSnapshot(sessionId);
  if (!canonicalSnapshot) return failedAssignment('session_not_found', 'canonical');
  // A move keeps the chat's place in time, as pin and archive do (owner, 2026-12-07).
  // Moving (or re-assigning) a chat always clears any prior per-chat worktree binding.
  const patch = { project_id: projectId, worktree_path: null,
    ...(startsInGeneral(canonicalPort.getSession(sessionId), projectId) ? { general_scratch_enabled: true } : {}) };
  const keepRecency = { durable: true, bumpUpdatedAt: false };

  let canonicalCommit;
  try {
    canonicalCommit = canonicalPort.updateSession(sessionId, patch, keepRecency);
  } catch (_error) {
    canonicalCommit = null;
  }
  if (!hasDurableProof(canonicalCommit)) {
    const canonicalRestored = restoreSnapshot(canonicalPort, sessionId, canonicalSnapshot);
    return failedAssignment('session_update_failed', 'canonical', { canonicalRestored });
  }

  return { ok: true, session: sessionStore.getSessionSummary(sessionId) };
}

module.exports = { assignSessionProjectDurably };
