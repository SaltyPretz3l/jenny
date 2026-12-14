'use strict';

// Interactive-continuation token methods for SessionTurnActorRegistry: issue,
// validate, consume and restore the durable question-batch token. Installed on
// the registry prototype; every method runs with the registry as `this`.

const { INTERACTIVE_ERROR_CODES } = require('./error-codes');
const {
  continuationSnapshotMatches,
  getContinuationToken,
  getPendingQuestionBatch,
  normalizeContinuationToken,
} = require('./session-turn-continuation');
const { normalizeId } = require('../shared/normalize');

function continuationError(reason, retryable = false) {
  const code = INTERACTIVE_ERROR_CODES.INVALID_CONTINUATION;
  return Object.assign(new Error(`Interactive continuation rejected (${code}).`), {
    code, category: 'interactive_continuation',
    reason: normalizeId(reason) || 'invalid_continuation',
    retryable: Boolean(retryable),
  });
}

const sessionTurnActorContinuationMethods = {
  attachContinuationToken(lease, batch) {
    const reason = this._leaseReason(lease);
    if (reason) {
      this._logDrop(lease, 'attach_continuation_token', reason);
      throw continuationError(reason);
    }
    const batchId = normalizeId(batch?.batch_id);
    if (!batchId) throw continuationError('missing_batch_id');
    const token = {
      token_id: this._id('continuation'), session_id: lease.identity.sessionId,
      session_incarnation: lease.identity.sessionIncarnation,
      batch_id: batchId, prior_generation: lease.identity.generation,
      consumed: false, issued_at: this._timestamp(),
    };
    const nextBatch = { ...batch, continuation_token: token };
    if (!this._writeBatch(lease.store, lease.identity.sessionId, nextBatch, token)) {
      throw continuationError('token_persist_failed', true);
    }
    lease.continuationReplaced = true;
    lease.consumedContinuation = null;
    return nextBatch;
  },
  _validateContinuation(actor, store, response) {
    const session = store.getSession(actor.sessionId);
    const batch = getPendingQuestionBatch(session);
    const persisted = getContinuationToken(session, batch);
    const submitted = normalizeContinuationToken(
      response?.continuation_token || response?.continuationToken
    );
    if (!batch) throw continuationError('missing_persisted_batch');
    const batchId = normalizeId(batch.batch_id);
    if (!batchId) throw continuationError('missing_batch_id');
    if (normalizeId(response?.batch_id || response?.batchId) !== batchId) {
      throw continuationError('batch_mismatch');
    }
    if (!continuationSnapshotMatches(batch, response)) {
      throw continuationError('batch_snapshot_mismatch');
    }
    if (!persisted && !submitted) {
      const priorGeneration = Math.max(actor.generation, 1);
      const token = {
        token_id: this._id('continuation'),
        session_id: actor.sessionId,
        session_incarnation: actor.sessionIncarnation,
        batch_id: batchId,
        prior_generation: priorGeneration,
        consumed: false,
        issued_at: this._timestamp(),
      };
      actor.generation = priorGeneration;
      actor.legacyContinuationTokenId = token.token_id;
      return { batch, token, legacy: true };
    }
    if (!persisted) throw continuationError('missing_persisted_token');
    if (!submitted && actor.legacyContinuationTokenId !== persisted.token_id) {
      throw continuationError('missing_submitted_token');
    }
    const candidate = submitted || persisted;
    const fields = [
      'token_id', 'session_id', 'session_incarnation', 'batch_id', 'prior_generation',
    ];
    if (fields.some((field) => candidate[field] !== persisted[field])) {
      throw continuationError('token_mismatch');
    }
    if (
      persisted.session_id !== actor.sessionId
      || persisted.batch_id !== batchId
      || persisted.session_incarnation !== actor.sessionIncarnation
    ) {
      throw continuationError('token_scope_mismatch');
    }
    if (persisted.prior_generation <= 0 || persisted.prior_generation > actor.generation) {
      throw continuationError('stale_generation');
    }
    if (persisted.consumed || candidate.consumed) {
      throw continuationError('token_consumed');
    }
    return { batch, token: persisted };
  },
  _consumeContinuation(lease, continuation) {
    const token = { ...continuation.token, consumed: true };
    const batch = { ...continuation.batch, continuation_token: token };
    // Record the rollback snapshot before the store mutation. Some stores
    // update their in-memory cache before reporting a failed flush; the outer
    // reservation rollback must still be able to restore the retry token.
    lease.consumedContinuation = continuation;
    if (!this._writeBatch(lease.store, lease.identity.sessionId, batch, token)) {
      throw continuationError('consume_persist_failed', true);
    }
  },
  _restoreContinuation(lease) {
    const consumed = lease.consumedContinuation;
    if (!consumed) return false;
    const session = lease.store.getSession(lease.identity.sessionId);
    const batch = getPendingQuestionBatch(session);
    const current = getContinuationToken(session, batch);
    if (!batch || !current || current.token_id !== consumed.token.token_id) {
      return false;
    }
    if (!current.consumed) return true;
    const token = { ...current, consumed: false };
    const restored = this._writeBatch(lease.store, lease.identity.sessionId, {
      ...batch, continuation_token: token,
    }, token);
    if (!restored) {
      this._log('ERROR', 'lifecycle.continuation_restore_failed', {
        sessionId: lease.identity.sessionId, streamId: lease.identity.streamId,
        generation: lease.identity.generation,
      });
    }
    return restored;
  },
  _writeBatch(store, sessionId, batch, token) {
    const previousBatch = getPendingQuestionBatch(store.getSession(sessionId));
    const result = this._setBatch(store, sessionId, batch);
    if (!result) return false;
    const session = store.getSession(sessionId);
    const persistedBatch = getPendingQuestionBatch(session);
    const persistedToken = getContinuationToken(session, persistedBatch);
    const verified = normalizeId(persistedBatch?.batch_id) === normalizeId(batch?.batch_id)
      && persistedToken?.token_id === token.token_id
      && persistedToken?.consumed === token.consumed;
    const flushed = verified
      && (typeof store.flushSession === 'function'
        ? store.flushSession(sessionId)
        : store.flush?.()) === true;
    if (flushed) return true;
    const rolledBack = this._setBatch(store, sessionId, previousBatch);
    const rollbackFlushed = rolledBack
      && (typeof store.flushSession === 'function'
        ? store.flushSession(sessionId)
        : store.flush?.()) === true;
    if (!rollbackFlushed) {
      this._log('ERROR', 'lifecycle.continuation_write_rollback_failed', {
        sessionId,
        tokenId: normalizeId(token?.token_id) || null,
      });
    }
    return false;
  },
  _setBatch(store, sessionId, batch) {
    const patch = { pending_question_batch: batch };
    if (typeof store.setSessionPreferences === 'function') {
      return store.setSessionPreferences(sessionId, patch);
    }
    if (typeof store.updateSession === 'function') {
      return store.updateSession(sessionId, patch);
    }
    if (typeof store.upsertSession === 'function') {
      return store.upsertSession(sessionId, patch);
    }
    return null;
  },
};

module.exports = { sessionTurnActorContinuationMethods };
