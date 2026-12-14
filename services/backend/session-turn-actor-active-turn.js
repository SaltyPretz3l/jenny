'use strict';

// Durable active-turn bracket helpers for SessionTurnActorRegistry: the claim
// shape, identity match, flush, and the clear/ensure operations that restore
// the conservative in-flight bracket on failure. Installed on the registry
// prototype; every method runs with the registry as `this`.

const { normalizeId } = require('../shared/normalize');

function asGeneration(value, fallback = 0) { const parsed = Number(value); return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback; }
function recoveryError(reason, cause = null) {
  const error = Object.assign(new Error(
    'The previous interrupted turn could not be recovered durably.'
  ), {
    code: 'active_turn_recovery_failed', category: 'persistence', retryable: true,
    reason: normalizeId(reason) || 'recovery_failed',
  });
  if (cause) error.cause = cause;
  return error;
}

const sessionTurnActorActiveTurnMethods = {
  _flush(store, sessionId, reason) {
    const flushed = typeof store.flushSession === 'function'
      ? store.flushSession(sessionId)
      : store.flush?.();
    if (flushed !== true) throw recoveryError(reason);
  },
  _activeTurnMatches(activeTurn, identity) {
    return Boolean(
      activeTurn
      && normalizeId(activeTurn.request_id) === identity.turnId
      && normalizeId(activeTurn.turn_id) === identity.turnId
      && normalizeId(activeTurn.stream_id) === identity.streamId
      && normalizeId(activeTurn.user_message_id) === identity.userMessageId
      && normalizeId(activeTurn.session_incarnation) === identity.sessionIncarnation
      && asGeneration(activeTurn.generation, -1) === identity.generation
    );
  },
  _buildActiveTurnClaim(lease, traceId = '') {
    const timestamp = this._timestamp();
    const { identity } = lease;
    return {
      request_id: identity.turnId,
      turn_id: identity.turnId,
      stream_id: identity.streamId,
      user_message_id: identity.userMessageId,
      trace_id: normalizeId(traceId) || identity.streamId,
      session_incarnation: identity.sessionIncarnation,
      generation: identity.generation,
      started_at: timestamp,
      last_event_at: timestamp,
      status: 'awaiting_assistant',
    };
  },
  _clearActiveTurnDurably(lease) {
    const { store, identity } = lease;
    const before = store.getActiveTurn(identity.sessionId);
    try {
      if (before) {
        if (!this._activeTurnMatches(before, identity)) return false;
        const cleared = store.clearActiveTurn(identity.sessionId, {
          request_id: identity.turnId,
          stream_id: identity.streamId,
        });
        if (!cleared) return false;
      }
      this._flush(store, identity.sessionId, 'active_turn_release_flush_refused');
      if (!store.getActiveTurn(identity.sessionId)) return true;
    } catch (_error) {
      // Restore the conservative in-flight bracket below.
    }
    try {
      const restored = store.setActiveTurn(
        identity.sessionId,
        before || lease.activeTurnClaim,
        { expectedPriorStreamId: identity.streamId }
      );
      if (restored) {
        this._flush(store, identity.sessionId, 'active_turn_release_rollback_flush_refused');
      }
    } catch (_error) {
      // The caller installs a fail-closed recovery barrier.
    }
    return false;
  },
  _clearOrphanActiveTurnDurably(store, sessionId, activeTurn) {
    const requestId = normalizeId(activeTurn?.request_id);
    const streamId = normalizeId(activeTurn?.stream_id || requestId);
    try {
      const cleared = store.clearActiveTurn(sessionId, {
        request_id: requestId,
        stream_id: streamId,
      });
      if (!cleared) return false;
      this._flush(store, sessionId, 'active_turn_clear_flush_refused');
      if (!store.getActiveTurn(sessionId)) return true;
    } catch (_error) {
      // Restore the exact crash-recovery bracket below.
    }
    try {
      const restored = store.setActiveTurn(
        sessionId,
        activeTurn,
        { expectedPriorStreamId: streamId }
      );
      if (restored) {
        this._flush(store, sessionId, 'active_turn_clear_rollback_flush_refused');
      }
    } catch (_error) {
      // The caller leaves a fail-closed in-memory recovery barrier.
    }
    return false;
  },
  _ensureActiveTurnDurably(lease) {
    const { store, identity } = lease;
    try {
      const current = store.getActiveTurn(identity.sessionId);
      if (current && !this._activeTurnMatches(current, identity)) return false;
      const markerRequired = lease.activeTurnClaim?.continuation_restore_required === true;
      if (!current || (markerRequired && current.continuation_restore_required !== true)) {
        const restored = store.setActiveTurn(
          identity.sessionId,
          lease.activeTurnClaim,
          { expectedPriorStreamId: identity.streamId }
        );
        if (!restored) return false;
      }
      this._flush(store, identity.sessionId, 'active_turn_preserve_flush_refused');
      return this._activeTurnMatches(store.getActiveTurn(identity.sessionId), identity);
    } catch (_error) {
      return false;
    }
  },
};

module.exports = { asGeneration, recoveryError, sessionTurnActorActiveTurnMethods };
