'use strict';

// Crash recovery of an orphaned active-turn bracket for SessionTurnActorRegistry:
// restore a consumed continuation, persist the interrupted assistant row, and
// clear the bracket durably. Installed on the registry prototype; the method
// runs with the registry as `this`.

const {
  hasTerminalMessageEvidence,
  isTerminalMessageStatus,
  messageMatchesStream,
} = require('./active-turn-terminal-evidence');
const {
  getContinuationToken,
  getPendingQuestionBatch,
} = require('./session-turn-continuation');
const { asGeneration, recoveryError } = require('./session-turn-actor-active-turn');
const { sessionMessages } = require('./session-turn-actor-resume');
const { normalizeId } = require('../shared/normalize');

const INTERRUPTED_MESSAGE = 'This turn was interrupted before it could finish.';
const RETRYABLE_TERMINAL_STATUSES = new Set([
  'cancelled', 'denied', 'error', 'errored', 'failed', 'interrupted', 'preempted',
  'runtime_error', 'timeout']);
function normalizeStatus(value) {
  return normalizeId(value).replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[\s.-]+/g, '_').toLowerCase();
}
function terminalConsumesContinuation(messages, streamId) {
  const terminal = [...(Array.isArray(messages) ? messages : [])].reverse().find(
    (message) => messageMatchesStream(message, streamId)
      && isTerminalMessageStatus(message?.status)
  );
  if (!terminal) return false;
  const status = normalizeStatus(terminal.terminal_status || terminal.status);
  if (
    RETRYABLE_TERMINAL_STATUSES.has(status)
    || terminal.retryable === true
    || Boolean(normalizeId(terminal.stream_error))
    || Boolean(normalizeId(terminal.error_code))
  ) return false;
  return true;
}

const sessionTurnActorRecoveryMethods = {
  _recoverOrphan(actor, store, activeTurn) {
    const { sessionId } = actor;
    const requestId = normalizeId(activeTurn.request_id);
    const streamId = normalizeId(activeTurn.stream_id || requestId);
    if (!requestId || !streamId) {
      actor.recoveryBlocked = 'invalid_active_turn';
      throw recoveryError(actor.recoveryBlocked);
    }
    try {
      const messages = sessionMessages(store, sessionId);
      const terminalEvidence = hasTerminalMessageEvidence(messages, streamId);
      const session = store.getSession(sessionId);
      const pendingBatch = getPendingQuestionBatch(session);
      const continuationToken = getContinuationToken(session, pendingBatch);
      const restoreRequired = activeTurn.continuation_restore_required === true;
      const terminalConsumedContinuation = terminalEvidence
        && terminalConsumesContinuation(messages, streamId);
      if (
        pendingBatch
        && continuationToken?.consumed
        && (!terminalConsumedContinuation || restoreRequired)
      ) {
        const restoredToken = { ...continuationToken, consumed: false };
        if (!this._writeBatch(store, sessionId, {
          ...pendingBatch,
          continuation_token: restoredToken,
        }, restoredToken)) {
          throw recoveryError('continuation_restore_failed');
        }
        this._log('INFO', 'lifecycle.orphan_continuation_restored', {
          sessionId,
          streamId,
          generation: asGeneration(activeTurn.generation, null),
        });
      }
      if (!terminalEvidence) {
        const timestamp = this._timestamp();
        const existing = sessionMessages(store, sessionId)
          .find((message) => normalizeId(message?.id) === `assistant_${streamId}`);
        const row = {
          id: `assistant_${streamId}`, role: 'assistant', content: INTERRUPTED_MESSAGE,
          status: 'interrupted', terminal_status: 'interrupted', stream_error: INTERRUPTED_MESSAGE,
          category: 'interrupted', retryable: true, parent_stream_id: streamId, timestamp,
          finalizedAt: timestamp,
          client_message_id: `assistant_${streamId}`,
        };
        let persisted;
        if (existing && typeof store.updateMessage === 'function') {
          persisted = store.updateMessage(sessionId, row.id,
            { ...row, content: String(existing.content || INTERRUPTED_MESSAGE) });
        } else {
          persisted = typeof store.appendMessage === 'function'
            ? store.appendMessage(sessionId, row, { updatePreview: true })
            : store.appendLocalMessage?.(sessionId, row, { updatePreview: true });
        }
        if (!persisted) throw recoveryError('interrupted_persist_refused');
        this._flush(store, sessionId, 'interrupted_flush_refused');
      }
      if (!this._clearOrphanActiveTurnDurably(store, sessionId, activeTurn)) {
        throw recoveryError('active_turn_clear_durability_failed');
      }
      actor.generation = Math.max(actor.generation, asGeneration(activeTurn.generation));
      actor.recoveryBlocked = '';
      this._log('INFO', 'lifecycle.orphan_turn_interrupted', {
        sessionId, streamId, generation: asGeneration(activeTurn.generation, null),
      });
    } catch (error) {
      const normalized = error?.code === 'active_turn_recovery_failed'
        ? error
        : recoveryError('recovery_exception', error);
      actor.recoveryBlocked = normalized.reason;
      throw normalized;
    }
  },
};

module.exports = { sessionTurnActorRecoveryMethods };
