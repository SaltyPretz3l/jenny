'use strict';

// The one place Remote Control (row 229) decides whether a personal chat
// exists for a paired device. Every list, read, send, steer, approval and
// event goes through here, so a locked-down chat cannot be reached by an id
// and an unknown id answers exactly the same refusal.
const { remoteError } = require('./remote-errors');
const { isSessionVisible } = require('./remote-policy');
const { isHelperSession } = require('../backend/session-type');
const { isSessionBusy } = require('../backend/chat-stream-admission');

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;

// Whether a reply runs in this chat. One that cannot be told counts as running.
function isBusyOrUnknown(backendService, sessionId, now) {
  try { return isSessionBusy(backendService, { sessionId, store: backendService.sessionStore, now }); } catch { return true; }
}

function createSessionAccess({ backendService, lockdownGate } = {}) {
  if (!backendService) throw new TypeError('remote session access needs the backend service');

  function store() {
    const sessionStore = backendService.sessionStore;
    if (!sessionStore || typeof sessionStore.getSessionSummary !== 'function') {
      throw remoteError('not_reachable', 'backend');
    }
    return sessionStore;
  }

  // Chats a phone deleted, for the few seconds its Undo lasts (row 277, G6): gone for every phone meanwhile.
  const leaving = new Set();

  // A chat a paired device may see: a real personal chat that is not locked
  // down, not archived, and not a diagnostic or plugin session.
  function isVisibleSummary(summary) {
    return !summary?.archived_at && isPersonalSummary(summary);
  }

  // The same, archived or not: what a phone with Full control may bring back or delete.
  function isPersonalSummary(summary) {
    if (!summary || typeof summary !== 'object' || typeof summary.id !== 'string' || leaving.has(summary.id)) return false;
    if (summary.diagnostic_mode || summary.plugin_session) return false;
    if (summary.session_type === 'plugin') return false;
    // Row 257: a helper is indistinguishable from an unknown id for every paired device.
    if (isHelperSession(summary)) return false;
    return isSessionVisible(summary, { featureFlags: backendService.featureFlags, lockdownGate });
  }

  function readSummary(sessionId) {
    if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) return null;
    try {
      return store().getSessionSummary(sessionId) || null;
    } catch (err) {
      if (err && err.name === 'RemoteError') throw err;
      return null;
    }
  }

  // The summary, or not_found. Never says why.
  function requireVisible(sessionId) {
    const summary = readSummary(sessionId);
    if (!isVisibleSummary(summary)) throw remoteError('not_found');
    return summary;
  }

  function requirePersonal(sessionId) {
    const summary = readSummary(sessionId);
    if (!isPersonalSummary(summary)) throw remoteError('not_found');
    return summary;
  }

  function isVisible(sessionId) {
    try {
      return isVisibleSummary(readSummary(sessionId));
    } catch {
      return false;
    }
  }

  // A chat that is there and that phones may not see. One that is gone hides nothing; one that cannot be read does.
  function isHidden(sessionId) {
    if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) return false;
    try {
      // Not readSummary: it takes a store that fails for a chat that is gone.
      const summary = store().getSessionSummary(sessionId);
      return Boolean(summary) && !isPersonalSummary(summary);
    } catch {
      return true;
    }
  }

  // Every visible chat, newest first as the backend lists them.
  function listVisible() {
    return listBy(isVisibleSummary);
  }

  function listArchived() {
    return listBy((summary) => Boolean(summary?.archived_at) && isPersonalSummary(summary));
  }

  function listBy(wanted) {
    let rows;
    try {
      rows = store().listSessions();
    } catch {
      throw remoteError('not_reachable', 'backend');
    }
    return (Array.isArray(rows) ? rows : []).filter(wanted);
  }

  return Object.freeze({
    isVisibleSummary,
    requireVisible,
    requirePersonal,
    isVisible,
    isHidden,
    listVisible,
    listArchived,
    leave: (sessionId) => { leaving.add(sessionId); },
    stay: (sessionId) => { leaving.delete(sessionId); },
  });
}

module.exports = { SESSION_ID_RE, createSessionAccess, isBusyOrUnknown };
