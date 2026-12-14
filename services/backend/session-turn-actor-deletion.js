'use strict';

// Session-deletion handshake for SessionTurnActorRegistry: begin, quiesce,
// commit and roll back a delete. Installed on the registry prototype; every
// method runs with the registry as `this`.

const { normalizeId } = require('../shared/normalize');
const { isRecord } = require('../value-utils');

const DEFAULT_QUIESCENCE_TIMEOUT_MS = 5_000;
const MAX_QUIESCENCE_TIMEOUT_MS = 60_000;

const sessionTurnActorDeletionMethods = {
  beginDeletion(sessionId, { cancel = null, onlyIfIdle = false } = {}) {
    const id = normalizeId(sessionId);
    if (!id) throw new TypeError('SessionTurnActor.beginDeletion requires sessionId.');
    const actor = this._getActor(id, null);
    if (onlyIfIdle && (actor.deletionHandle || actor.lease || actor.controller || actor.pendingMutations.size)) return null;
    if (actor.deletionHandle) return actor.deletionHandle;
    if (actor.tombstoned) {
      return {
        sessionId: id,
        sessionIncarnation: actor.sessionIncarnation,
        deletionId: this._id('deletion'),
        actor,
        lease: null,
        controller: null,
        quiesced: true,
        committed: true,
        rolledBack: false,
        alreadyCommitted: true,
        result: actor.deletionResult || { object: 'session', id, deleted: true },
      };
    }
    actor.deleting = true;
    const lease = actor.lease;
    const controller = actor.controller
      || lease?.controller || lease?.activeStreams?.get?.(lease?.identity?.streamId) || null;
    const handle = {
      sessionId: id, sessionIncarnation: actor.sessionIncarnation,
      deletionId: this._id('deletion'), actor, lease, controller,
      cancel: typeof cancel === 'function' ? cancel : null,
      pendingMutationPromises: [...actor.pendingMutations],
      quiesced: false, committed: false, rolledBack: false, commitPromise: null,
    };
    actor.deletionHandle = handle;
    this._cancelForDeletion(actor, lease, controller);
    return handle;
  },
  async awaitQuiescence(handle, { timeoutMs = DEFAULT_QUIESCENCE_TIMEOUT_MS } = {}) {
    if (handle?.alreadyCommitted) {
      return { ok: true, quiesced: true, timedOut: false, alreadyCommitted: true };
    }
    if (!this._currentDeletion(handle)) {
      return { ok: false, quiesced: false, reason: 'stale_deletion_handle' };
    }
    const barriers = [
      ...(handle.lease?.providerQuiescedPromise ? [handle.lease.providerQuiescedPromise] : []),
      ...(handle.lease?.settledPromise ? [handle.lease.settledPromise] : []),
      ...(Array.isArray(handle.pendingMutationPromises) ? handle.pendingMutationPromises : []),
    ];
    if (!barriers.length) {
      handle.quiesced = true;
      return { ok: true, quiesced: true, timedOut: false };
    }
    const pending = Promise.allSettled(barriers);
    const parsed = Number(timeoutMs);
    const delay = Math.min(Math.max(
      Number.isFinite(parsed) ? parsed : DEFAULT_QUIESCENCE_TIMEOUT_MS, 0
    ), MAX_QUIESCENCE_TIMEOUT_MS);
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true }), delay);
    });
    const settled = Promise.resolve(pending).then(
      () => ({ timedOut: false, rejected: false }),
      () => ({ timedOut: false, rejected: true })
    );
    const result = await Promise.race([settled, timeout]);
    clearTimeout(timer);
    handle.quiesced = result.timedOut !== true;
    if (result.timedOut) {
      return { ok: false, quiesced: false, timedOut: true, reason: 'quiescence_timeout' };
    }
    return { ok: true, quiesced: true, timedOut: false, rejected: result.rejected };
  },
  commitDeletion(handle, mutation) {
    if (handle?.alreadyCommitted) {
      return Promise.resolve({ ok: true, result: handle.result, alreadyCommitted: true });
    }
    if (!this._currentDeletion(handle)) {
      return Promise.resolve({ ok: false, reason: 'stale_deletion_handle' });
    }
    if (!handle.quiesced) return Promise.resolve({ ok: false, reason: 'not_quiesced' });
    if (typeof mutation !== 'function') {
      throw new TypeError('SessionTurnActor.commitDeletion requires a mutation function.');
    }
    if (handle.commitPromise) return handle.commitPromise;
    const actor = handle.actor;
    actor.tombstoned = true;
    handle.commitPromise = (async () => {
      const result = await mutation();
      const explicitlyDeleted = result === true || (
        isRecord(result)
        && (result.deleted === true || (result.ok === true && result.deleted !== false))
      );
      if (!explicitlyDeleted) {
        return { ok: false, reason: 'delete_refused', result };
      }
      if (handle.lease) {
        this._removeController(handle.lease, actor);
        handle.lease.released = true;
        handle.lease.settleLease();
      }
      actor.lease = null;
      actor.deleting = false;
      actor.tombstoned = true;
      actor.deletionResult = result;
      actor.deletionHandle = null;
      handle.committed = true;
      this._touch(actor);
      return { ok: true, result };
    })();
    return handle.commitPromise;
  },
  rollbackDeletion(handle) {
    if (!this._currentDeletion(handle)) return false;
    const actor = handle.actor;
    actor.deleting = false;
    actor.tombstoned = false;
    actor.deletionHandle = null;
    handle.rolledBack = true;
    if (handle.lease && actor.lease === handle.lease) {
      // A timed-out cancellation may still be executing. Keep that lease as
      // the admission barrier until its own terminal path releases it; a new
      // generation must never overlap the unresolved zombie.
      this._log('WARN', 'lifecycle.session_delete_rollback_pending_turn', {
        sessionId: handle.sessionId,
        streamId: handle.lease.identity.streamId,
        generation: handle.lease.identity.generation,
      });
    }
    this._touch(actor);
    return true;
  },
  _cancelForDeletion(actor, lease, controller) {
    const handle = actor.deletionHandle;
    try {
      if (handle?.cancel) {
        handle.cancel(lease?.identity?.streamId || '', controller || null);
      } else {
        controller?.abort?.();
      }
    } catch (error) {
      this._log('WARN', 'lifecycle.deletion_abort_failed', {
        sessionId: actor.sessionId,
        message: String(error?.message || error).slice(0, 300),
      });
    }
  },
  _currentDeletion(handle) {
    return Boolean(
      handle
      && this._actors.get(handle.sessionId) === handle.actor
      && handle.actor.deletionHandle === handle
      && !handle.committed
      && !handle.rolledBack
    );
  },
};

module.exports = { sessionTurnActorDeletionMethods };
