// ElectronSessionStore active-turn reads and writes (set, touch, clear with
// their CAS and match guards). Installed on the class prototype by
// electron-session-store.js so the store surface is unchanged.
const {
  activeTurnClearMatchIsExplicit,
  activeTurnMatchesRequest,
  activeTurnPassesStreamCas,
  buildTouchedActiveTurn,
  normalizeActiveTurn,
  normalizeActiveTurnMatch,
} = require('./session-normalizers');

const activeTurnMethods = {
  getActiveTurn(sessionId) {
    return normalizeActiveTurn(this.getSession(sessionId)?.active_turn);
  },

  // Cache-neutral active turn from the backend's scan registry (no transcript load): for
  // monitors such as the session directory that poll a chat they do not own.
  peekActiveTurn(sessionId) {
    return normalizeActiveTurn(this._backend.getActiveTurnSnapshots().get(sessionId));
  },

  // `expectedPriorStreamId` is an optional CAS guard (defense-in-depth behind
  // the chat-stream-admission gate): when set, the write is skipped unless the
  // CURRENT active_turn is absent or its stream_id matches. Omitted (default)
  // preserves the historical bare-overwrite behavior for existing callers.
  setActiveTurn(sessionId, activeTurn, { expectedPriorStreamId } = {}) {
    if (
      expectedPriorStreamId
      && !activeTurnPassesStreamCas(this.getActiveTurn(sessionId), expectedPriorStreamId)
    ) {
      return null;
    }
    return this._updateSessionRecord(sessionId, {
      active_turn: normalizeActiveTurn(activeTurn),
    }, {
      bumpUpdatedAt: false,
    });
  },

  touchActiveTurn(sessionId, match = {}, patch = {}) {
    // Read the cached canonical record directly. Routing through
    // getSession() here re-normalized the entire message array on every ~1Hz
    // progress touch even though only active_turn changes.
    const sessionRecord = this._backend.getSession(sessionId);
    const current = normalizeActiveTurn(sessionRecord?.active_turn);
    if (!current) {
      return null;
    }
    const activeTurnMatch = normalizeActiveTurnMatch(match);
    if (!activeTurnMatchesRequest(current, activeTurnMatch)) {
      return null;
    }
    const next = buildTouchedActiveTurn(current, patch);
    // Cache-only fast path: only active_turn changes, so build a shallow session
    // copy that shares the unchanged messages/turn_events arrays and skip the
    // full message-array re-normalization entirely. normalizeActiveTurn
    // keeps the small active_turn object canonical, and alreadyNormalized tells
    // the backend the record is already in normalized shape.
    //
    // Progress touches happen ~1/sec during streaming; skipping disk here means
    // even the O(one session) write doesn't run on every notification. The next
    // persisting write (clearActiveTurn, appendMessage, setSessionPreferences,
    // etc.) flushes the touch state along with its own changes. Crash recovery
    // loses up to one write window of progress markers; setActiveTurn /
    // clearActiveTurn brackets are still persisted so resume detection works.
    const nextSession = {
      ...sessionRecord,
      active_turn: normalizeActiveTurn(next),
    };
    const ok = this._backend.upsertSession(sessionId, nextSession, {
      persist: false,
      alreadyNormalized: true,
    });
    if (!ok) {
      return null;
    }
    return this._toSummary(nextSession);
  },

  clearActiveTurn(sessionId, match = {}) {
    const session = this.getSession(sessionId);
    const current = normalizeActiveTurn(session?.active_turn);
    if (!current) {
      return null;
    }
    const activeTurnMatch = normalizeActiveTurnMatch(match);
    // F-06 containment: every production caller supplies turn identity, so a
    // bare empty match (both ids blank) is never a legitimate "clear
    // whoever's turn is current" wildcard — it is a bug that would otherwise
    // unconditionally clear a session's active_turn regardless of which turn
    // actually owns it. Refuse it as a validation error rather than silently
    // clearing.
    if (!activeTurnClearMatchIsExplicit(activeTurnMatch)) {
      if (this._logger) {
        this._logger('WARN', 'session_store.clear_active_turn_refused_empty_match', {
          sessionId,
        });
      }
      return null;
    }
    if (!activeTurnMatchesRequest(current, activeTurnMatch)) {
      return null;
    }
    return this._updateSessionRecord(sessionId, {
      active_turn: null,
    }, {
      bumpUpdatedAt: false,
    });
  },
};

module.exports = { activeTurnMethods };
