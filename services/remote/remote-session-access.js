'use strict';

// The one place Remote Control (row 229) decides whether a personal chat
// exists for a paired device. Every list, read, send, steer, approval and
// event goes through here, so a locked-down chat cannot be reached by an id
// and an unknown id answers exactly the same refusal.
const { remoteError } = require('./remote-errors');
const { isSessionVisible } = require('./remote-policy');

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;

function createSessionAccess({ backendService, lockdownGate } = {}) {
  if (!backendService) throw new TypeError('remote session access needs the backend service');

  function store() {
    const sessionStore = backendService.sessionStore;
    if (!sessionStore || typeof sessionStore.getSessionSummary !== 'function') {
      throw remoteError('not_reachable', 'backend');
    }
    return sessionStore;
  }

  // A chat a paired device may see: a real personal chat that is not locked
  // down, not archived, and not a diagnostic or plugin session.
  function isVisibleSummary(summary) {
    if (!summary || typeof summary !== 'object' || typeof summary.id !== 'string') return false;
    if (summary.archived_at || summary.diagnostic_mode || summary.plugin_session) return false;
    if (summary.session_type === 'plugin') return false;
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

  function isVisible(sessionId) {
    try {
      return isVisibleSummary(readSummary(sessionId));
    } catch {
      return false;
    }
  }

  // Every visible chat, newest first as the backend lists them.
  function listVisible() {
    let rows;
    try {
      rows = store().listSessions();
    } catch {
      throw remoteError('not_reachable', 'backend');
    }
    return (Array.isArray(rows) ? rows : []).filter(isVisibleSummary);
  }

  return Object.freeze({ isVisibleSummary, requireVisible, isVisible, listVisible });
}

module.exports = { createSessionAccess };
