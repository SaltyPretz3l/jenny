// ElectronSessionStore list and summary reads (index summaries, bulk lifecycle
// records, empty-chat sweep). Installed on the class prototype by
// electron-session-store.js so the store surface is unchanged.
const {
  normalizeActiveTurn,
  normalizeSessionWorktreePath,
  sanitizePublicSessionSummary,
} = require('./session-normalizers');
const {
  normalizeBranchOrigin,
  normalizeDiagnosticMetadata,
  normalizeLinkedTaskId,
} = require('./session-store-migrations');
const { isPrimaryRole } = require('./primary-session');
const { isHelperSession } = require('./session-type');

const listSummaryMethods = {
  listSessions() {
    const indexSessions = this._backend.getIndexSnapshot().sessions || {};
    const summaries = Object.values(indexSessions);
    summaries.sort((left, right) => String(right.updated_at || '').localeCompare(String(left.updated_at || '')));
    return summaries.map((summary) => sanitizePublicSessionSummary({
      ...summary, ...normalizeDiagnosticMetadata(summary),
      linked_task_id: normalizeLinkedTaskId(summary?.linked_task_id),
      branch_origin: normalizeBranchOrigin(summary?.branch_origin || summary?.branchOrigin),
    }));
  },

  // Row 257: the helper rows only, newest first, shared by reference (read-only). No per-row
  // normalization, so a profile with no helpers pays one pass over the index.
  listHelperSummaries() {
    const helpers = Object.values(this._backend.getIndexSnapshot().sessions || {}).filter(isHelperSession);
    return helpers.sort((left, right) => String(right.updated_at || '').localeCompare(String(left.updated_at || '')));
  },

  // Row 257 2F: the chats opened from one chat's helpers, by their breadcrumb, in one pass over the index (read-only).
  listPromotedFrom(originSessionId) {
    const id = String(originSessionId || '').trim();
    if (!id) return [];
    return Object.values(this._backend.getIndexSnapshot().sessions || {})
      .filter((summary) => !isHelperSession(summary) && summary?.promoted_from?.origin_session_id === id);
  },

  // Index summary reads: peek (hot paths) shares the summary by reference and must only be read.
  peekSessionSummary(sessionId) {
    const id = String(sessionId || '').trim();
    if (!id) return null;
    const backend = this._backend;
    const sessions = typeof backend.peekIndexSummary === 'function' ? null : backend.getIndexSnapshot().sessions;
    const summary = sessions ? (Object.hasOwn(sessions, id) ? sessions[id] : null) : backend.peekIndexSummary(id);
    return summary && typeof summary === 'object' && !Array.isArray(summary) ? summary : null;
  },
  getSessionSummary(sessionId) {
    const summary = this.peekSessionSummary(sessionId);
    return summary ? sanitizePublicSessionSummary({ ...structuredClone(summary), id: String(sessionId).trim() }) : null;
  },
  getSessionWorktreePath(sessionId) { return normalizeSessionWorktreePath(this.peekSessionSummary(sessionId)?.worktree_path); },
  setSessionWorktreePath(sessionId, worktreePath, { durable = true } = {}) {
    const next = worktreePath == null ? null : normalizeSessionWorktreePath(worktreePath);
    if (worktreePath != null && !next) return null;
    // Row 257 Wave 4: a helper works where the app put it; it never moves to another worktree.
    if (next && isHelperSession(this.peekSessionSummary(sessionId))) return null;
    const updated = this._updateSessionRecord(sessionId, { worktree_path: next }, { bumpUpdatedAt: false });
    if (updated && durable) this.flushSession(sessionId);
    return updated;
  },

  // Bulk lifecycle summaries plus active turns, without loading transcript bodies.
  listSessionRecords() {
    const activeTurns = this._backend.getActiveTurnSnapshots();
    return this.listSessions().map((summary) => ({
      ...summary,
      active_turn: normalizeActiveTurn(activeTurns.get(summary.id)),
    }));
  },

  sweepEmptySessions({ dryRun = false, currentSessionId = null } = {}) {
    const indexSessions = this._backend.getIndexSnapshot().sessions || {};
    const candidateIds = [];
    for (const [sessionId, summary] of Object.entries(indexSessions)) {
      if (sessionId === currentSessionId) continue;
      if (summary.pinned === true || isPrimaryRole(summary)) continue;
      if (Number(summary.message_count || 0) > 0) continue;
      const title = String(summary.title || '').trim();
      if (title && title !== 'New Chat') continue;
      if (summary.spawned_from != null || this._backend.getSession(sessionId)?.spawned_from != null) continue;
      candidateIds.push(sessionId);
    }
    if (dryRun) {
      return { candidateIds, deleted: 0 };
    }
    let deleted = 0;
    for (const sessionId of candidateIds) {
      if (this.deleteSession(sessionId)) deleted += 1;
    }
    return { candidateIds, deleted };
  },
};

module.exports = { listSummaryMethods };
