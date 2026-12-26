'use strict';

const { resolveCanonicalTextMessageOwners } = require('./canonical-text-message-ownership');
const { viewWithCurrentAssetPaths } = require('./session-asset-path-view');
const { hydrateMessagesWithTerminalRepairs } = require('./terminal-repair-service');

// Runtime state is a read-time view, never a rewrite of transcript history.
// Page the scoped index so old paused turns receive the same authority.
function runtimeStatusByTurn(service, sessionId, session) {
  const statuses = new Map();
  const runtimeStore = service.sessionRuntime?.store;
  if (!session || typeof runtimeStore?.listSummaries !== 'function') return statuses;
  const activeTurnId = typeof session.active_turn?.turn_id === 'string'
    ? session.active_turn.turn_id.trim() : '';
  let cursor = null;
  do {
    const page = runtimeStore.listSummaries({ sessionId, cursor, limit: 100 });
    for (const work of page.items) {
      // A terminal response clears active_turn before the scheduler settles its work.
      // Drop that gap's stale running label instead of persisting it in the UI.
      if (
        work.status === 'running'
        && (!session.active_turn || (activeTurnId && activeTurnId !== work.turn_id))
      ) continue;
      if (work.session_id === sessionId) statuses.set(work.turn_id, work.status);
    }
    cursor = page.next_cursor;
  } while (cursor);
  return statuses;
}

/* A chat as the page reads it (sessions.getMessages): the saved record plus what is only known at read
 * time. `session` is the caller's own copy or a record it only reads. */
function buildSessionMessagesView(service, sessionId, session) {
  const messages = Array.isArray(session?.messages) ? [...session.messages] : [];
  const turnEvents = Array.isArray(session?.turn_events) ? [...session.turn_events] : [];
  const runtimeStatuses = runtimeStatusByTurn(service, sessionId, session);
  return {
    object: 'list',
    // Saved attachment paths from an older profile root read as current-root
    // paths (row 216), also a read-time view.
    data: viewWithCurrentAssetPaths(hydrateMessagesWithTerminalRepairs(
      service,
      sessionId,
      messages
    ).map(message => runtimeStatuses.has(message.turn_id)
      ? { ...message, runtime_status: runtimeStatuses.get(message.turn_id) }
      : message), service.attachmentAssetStore),
    turn_event_log_version: Number(session?.turn_event_log_version || 0),
    turn_events: viewWithCurrentAssetPaths(resolveCanonicalTextMessageOwners(turnEvents, messages), service.attachmentAssetStore),
    // Authoritative in-flight signal for the renderer's rehydrate gate: a
    // settled turn has active_turn === null (clearActiveTurn always persists),
    // so reopening it does not resurrect a phantom Active Turn deck
    // (session-persistence audit #2).
    active_turn: session?.active_turn || null,
    has_more: false,
  };
}

module.exports = { buildSessionMessagesView };
