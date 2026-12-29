const { randomUUID } = require('node:crypto');
const { createSessionBusyError } = require('./chat-stream-admission');
const { recordLifecycleDiagnostic } = require('./chat-lifecycle-diagnostics');
const { getContinuationToken } = require('./session-turn-continuation');
const { normalizeIdentifier } = require('./generated-chat-lifecycle-contract');
const {
  adoptPendingTerminalRepair: adoptRepairLease,
  blockCheckpointOrphan: blockCheckpointOrphanLease,
  createLeaseLifecycle,
  finalizeTerminal: finalizeTerminalLease,
  pauseForCheckpoint: pauseCheckpointLease,
  pauseRecoveredCheckpoint: pauseRecoveredCheckpointLease,
  markProviderQuiesced: markLeaseProviderQuiesced,
  pendingRepairForActiveTurn,
  prepareTerminalTransition: prepareLeaseTerminalTransition,
  releaseLease,
  runTerminalMutation: runLeaseTerminalMutation,
  settleCheckpointOrphan: settleCheckpointOrphanLease,
} = require('./session-turn-actor-terminal');
const {
  assertEditAnchor,
  provePausedRuntimeCleanup,
  queuedSubmissionBlock,
  requireStore,
  resolveCheckpointResumeIdentity,
} = require('./session-turn-actor-resume');
const {
  asGeneration,
  recoveryError,
  sessionTurnActorActiveTurnMethods,
} = require('./session-turn-actor-active-turn');
const { sessionTurnActorContinuationMethods } = require('./session-turn-actor-continuation');
const { sessionTurnActorDeletionMethods } = require('./session-turn-actor-deletion');
const { sessionTurnActorRecoveryMethods } = require('./session-turn-actor-recovery');
const { installPrototypeMethods } = require('../shared/install-prototype-methods');
const { normalizeId } = require('../shared/normalize');
const DEFAULT_MAX_ACTORS = 512;
const MAX_CALLERS_PER_SESSION = 16;
class SessionTurnActorRegistry {
  constructor({ maxActors = DEFAULT_MAX_ACTORS, logger = null,
    now = () => Date.now(), createId = () => randomUUID(), terminalRepairStore = null } = {}) {
    const parsedMax = Number(maxActors);
    this.maxActors = Number.isSafeInteger(parsedMax) && parsedMax > 0 ? parsedMax : DEFAULT_MAX_ACTORS;
    this._logger = typeof logger === 'function' ? logger : null;
    this._now = typeof now === 'function' ? now : () => Date.now();
    this._createId = typeof createId === 'function' ? createId : () => randomUUID();
    this._terminalRepairStore = terminalRepairStore;
    this._actors = new Map();
    this._callers = new Map(); // session -> [{ userMessageId, memberId, turnId }]: who started its turn (JB-498)
  }
  get size() { return this._actors.size; }
  pendingUnattachedLeaseSettlementBarriers() {
    return [...this._actors.values()]
      .map((actor) => actor.lease)
      .filter((lease) => lease && !lease.controller && !lease.released)
      .map((lease) => lease.settledPromise);
  }
  reserveStart({
    sessionId,
    store,
    activeStreams,
    interactiveResponse = null,
    editedMessageId = '',
    deferEditValidation = false,
    prompt = '',
    path = '',
    traceId = '',
    logicalTurnId, // Internal scheduler seam; public/model payloads never forward this.
    checkpointResume = null, // Branded app-only identity from a validated checkpoint.
    callerMemberId = null, // A team host's authenticated member who starts this turn; never from a payload.
  } = {}) {
    const id = normalizeId(sessionId);
    if (!id) throw new TypeError('SessionTurnActor.reserveStart requires sessionId.');
    const logicalTurn = logicalTurnId === undefined ? null : normalizeIdentifier(logicalTurnId);
    if (logicalTurn && !logicalTurn.ok) throw Object.assign(
      new TypeError('SessionTurnActor.reserveStart received an invalid logicalTurnId.'),
      { code: 'invalid_logical_turn_id', reason: logicalTurn.reason }
    );
    requireStore(store);
    if (!activeStreams || typeof activeStreams.get !== 'function') {
      throw new TypeError('SessionTurnActor.reserveStart requires activeStreams.');
    }
    const actor = this._getActor(id, store);
    if (actor.checkpointRecoveryBarrier) {
      throw recoveryError(actor.checkpointRecoveryBarrier.reason);
    }
    if (actor.tombstoned || actor.deleting || actor.lease) {
      const deleting = actor.tombstoned || actor.deleting;
      this._recordLeaseConflict(path, id, deleting ? 'session_deleting' : 'lease_active');
      const error = createSessionBusyError(
        deleting ? 'the session is being deleted' : 'a turn is already running'
      );
      error.reason = deleting ? 'session_deleting' : 'lease_active';
      throw error;
    }
    let activeTurn = store.getActiveTurn(id);
    const pendingRepair = pendingRepairForActiveTurn(this, store, id, activeTurn);
    if (pendingRepair) {
      const repairReason = pendingRepair.reason || (pendingRepair.exact
        ? (pendingRepair.artifact?.state === 'discarded'
            ? 'terminal_repair_discard_pending'
            : 'terminal_repair_pending')
        : 'terminal_repair_identity_mismatch');
      this._recordLeaseConflict(path, id, repairReason);
      const error = createSessionBusyError('a terminal repair is pending');
      error.reason = repairReason;
      throw error;
    }
    if (actor.recoveryBlocked) {
      if (!activeTurn) throw recoveryError(actor.recoveryBlocked);
      this._recoverOrphan(actor, store, activeTurn);
      activeTurn = store.getActiveTurn(id);
    }
    if (activeTurn) {
      const activeStreamId = normalizeId(activeTurn.stream_id || activeTurn.request_id);
      if (activeStreamId && activeStreams.get(activeStreamId)) {
        this._recordLeaseConflict(path, id, 'active_stream');
        throw createSessionBusyError();
      }
      // A bracket without the actor lease/controller is crash evidence, even when fresh.
      this._recoverOrphan(actor, store, activeTurn);
    }
    const resume = resolveCheckpointResumeIdentity(checkpointResume, { sessionId: id, store,
      interactiveResponse, editedMessageId, deferEditValidation, logicalTurnId });
    const editId = normalizeId(editedMessageId);
    if (editId && deferEditValidation !== true) assertEditAnchor(store, id, editId);
    const continuation = interactiveResponse
      ? this._validateContinuation(actor, store, interactiveResponse)
      : null;
    const previousGeneration = actor.generation;
    const streamId = this._id('stream');
    const identity = Object.freeze({
      sessionId: id, sessionIncarnation: actor.sessionIncarnation,
      generation: previousGeneration + 1, turnId: resume?.turnId || logicalTurn?.value || streamId, streamId,
      userMessageId: resume?.userMessageId || editId || `user_${streamId}`, sessionRevision: null,
    });
    const leaseLifecycle = createLeaseLifecycle();
    const lease = {
      identity, store, activeStreams, prompt: String(prompt || ''),
      editedMessageId: editId || null, consumedContinuation: null,
      reuseExistingUserMessage: Boolean(resume),
      editValidationDeferred: Boolean(editId && deferEditValidation === true),
      continuationReplaced: false, controller: null, released: false,
      ...leaseLifecycle,
    };
    // Publish the session-local CAS before any caller can await.
    actor.generation = identity.generation;
    actor.lease = lease;
    actor.store = store;
    this._touch(actor);
    let claimAttempted = false;
    try {
      const identityPersisted = typeof store.setTurnIdentity === 'function'
        ? store.setTurnIdentity(id, { session_incarnation: identity.sessionIncarnation,
            turn_generation: identity.generation })
        : null;
      if (!identityPersisted) throw recoveryError('turn_identity_persist_refused');
      const timestamp = this._timestamp();
      lease.activeTurnClaim = {
        request_id: identity.turnId, turn_id: identity.turnId,
        stream_id: identity.streamId, user_message_id: identity.userMessageId,
        trace_id: normalizeId(traceId) || identity.streamId,
        session_incarnation: identity.sessionIncarnation,
        generation: identity.generation, started_at: timestamp, last_event_at: timestamp,
        status: 'awaiting_assistant',
      };
      claimAttempted = true;
      const claimed = store.setActiveTurn(
        id,
        lease.activeTurnClaim,
        { expectedPriorStreamId: identity.streamId }
      );
      if (!claimed) throw new Error('active_turn claim was refused');
      if (!this._activeTurnMatches(store.getActiveTurn(id), identity)) {
        throw recoveryError('active_turn_claim_unverified');
      }
      this._flush(store, id, 'active_turn_claim_flush_refused');
      const persistedSession = store.getSession(id);
      if (
        normalizeId(persistedSession?.session_incarnation) !== identity.sessionIncarnation
        || asGeneration(persistedSession?.turn_generation, -1) !== identity.generation
      ) {
        throw recoveryError('turn_identity_unverified_after_flush');
      }
      if (!this._activeTurnMatches(store.getActiveTurn(id), identity)) {
        throw recoveryError('active_turn_claim_unverified_after_flush');
      }
      // Claim the crash-recovery bracket before consuming a continuation.
      // The safe intermediate state is an orphaned lease with a retryable
      // token, never a consumed token with no durable generation evidence.
      if (continuation) this._consumeContinuation(lease, continuation);
      this._noteCaller(id, identity.userMessageId, callerMemberId, Boolean(resume), identity.turnId);
      return lease;
    } catch (error) {
      const continuationRollbackBlocked = lease.consumedContinuation
        ? !this._restoreContinuation(lease) : false;
      let rollbackConfirmed = false;
      if (continuationRollbackBlocked) {
        actor.recoveryBlocked = 'continuation_restore_failed';
        lease.activeTurnClaim = {
          ...(lease.activeTurnClaim || this._buildActiveTurnClaim(lease, traceId)), continuation_restore_required: true,
        };
        this._ensureActiveTurnDurably(lease);
      }
      if (claimAttempted && !continuationRollbackBlocked) {
        rollbackConfirmed = this._clearActiveTurnDurably(lease);
        if (!rollbackConfirmed) {
          actor.recoveryBlocked = 'active_turn_claim_rollback_failed';
          this._log('ERROR', 'lifecycle.active_turn_claim_rollback_failed', {
            sessionId: id,
            streamId: identity.streamId,
            generation: identity.generation,
            reason: actor.recoveryBlocked,
          });
        }
      }
      if (claimAttempted && error && typeof error === 'object') error.claimState = rollbackConfirmed ? 'not_claimed' : 'uncertain';
      actor.lease = null;
      lease.released = true;
      lease.providerQuiesced = true;
      lease.settleProvider();
      lease.settleLease();
      throw error;
    }
  }
  // The member who started the turn on `userMessageId`, or null (the message's author then stands). A resumed turn
  // keeps the caller it had. Kept after release: a parked turn resumes under it. A seed answers for the turn it was made
  // for and for no other: another turn may be running meanwhile (JB-636).
  callerOf(sessionId, userMessageId, turnId = null) {
    const held = this._callers.get(normalizeId(sessionId)) || [];
    const own = (turnId && held.find((entry) => entry.userMessageId === null && entry.turnId === turnId))
      || (userMessageId && held.find((entry) => entry.userMessageId === userMessageId));
    return own ? own.memberId : null;
  }
  // A host that recorded the caller of a turn it parked names it before that turn resumes, also after a restart. It is a
  // seed (no message yet) until the turn claims it. The answer takes it back when the turn did not resume, unless the
  // turn has claimed it (JB-595). Resumes in one chat can overlap, so each claims the seed of its own turn (JB-631).
  seedResumeCaller(sessionId, memberId, turnId = null) {
    const id = normalizeId(sessionId);
    const seed = { userMessageId: null, memberId, turnId };
    this._keepCallers(id, [seed, ...(this._callers.get(id) || [])]);
    return () => {
      if (seed.userMessageId === null) this._keepCallers(id, (this._callers.get(id) || []).filter((entry) => entry !== seed));
    };
  }
  // The first entry of a session's list is who the running turn belongs to.
  _keepCallers(id, entries) {
    this._callers.delete(id);
    if (!id || !entries.length) return;
    this._callers.set(id, entries.slice(0, MAX_CALLERS_PER_SESSION));
    if (this._callers.size > this.maxActors) this._callers.delete(this._callers.keys().next().value);
  }
  _noteCaller(sessionId, userMessageId, memberId, resumed, turnId = null) {
    const held = this._callers.get(sessionId) || [];
    const seeds = held.filter((entry) => entry.userMessageId === null);
    let own = null;
    if (resumed && !memberId) {
      own = seeds.find((entry) => entry.turnId !== null && entry.turnId === turnId);
      if (!own && held[0]?.userMessageId !== null) return; // no seed stands in front, so who stood before still does
      own ||= seeds.find((entry) => entry.turnId === null) || held.find((entry) => entry.userMessageId === userMessageId);
      if (own) own.userMessageId = userMessageId;
    }
    const others = seeds.filter((entry) => entry !== own && entry.turnId !== null); // each waits for its own turn
    if (own || memberId || others.length) this._keepCallers(sessionId, [own || { userMessageId, memberId, turnId }, ...others]);
    else this._callers.delete(sessionId);
  }
  guard(lease, site, mutation) {
    if (typeof mutation !== 'function') {
      throw new TypeError('SessionTurnActor.guard requires a mutation function.');
    }
    const reason = this._leaseReason(lease);
    if (!reason) return mutation();
    this._logDrop(lease, site, reason);
    return null;
  }
  attachController(lease, controller) {
    const reason = this._leaseReason(lease);
    if (reason) {
      this._logDrop(lease, 'attach_controller', reason);
      return false;
    }
    const actor = this._actors.get(lease.identity.sessionId);
    actor.controller = controller || null;
    lease.controller = controller || null;
    if (controller && typeof lease.activeStreams.set === 'function') {
      lease.activeStreams.set(lease.identity.streamId, controller);
    }
    if (actor.deleting) {
      const handle = actor.deletionHandle;
      if (handle) handle.controller = controller || null;
      this._cancelForDeletion(actor, lease, controller);
      return false;
    }
    return true;
  }
  runSessionMutation(sessionId, site, operation, commit = null, { requireIdle = false } = {}) {
    const id = normalizeId(sessionId);
    if (!id || typeof operation !== 'function') {
      throw new TypeError('SessionTurnActor.runSessionMutation requires a session and operation.');
    }
    const actor = this._getActor(id, null);
    if (actor.tombstoned || actor.deleting) {
      throw createSessionBusyError('the session is being deleted');
    }
    if (requireIdle && actor.lease) {
      this._recordLeaseConflict('session_mutation', id, 'lease_active');
      throw createSessionBusyError('a turn is already running');
    }
    const incarnation = actor.sessionIncarnation;
    let pending;
    pending = Promise.resolve()
      .then(operation)
      .then((result) => {
        const stale = actor.tombstoned
          || actor.deleting
          || (requireIdle && Boolean(actor.lease))
          || actor.sessionIncarnation !== incarnation
          || this._actors.get(id) !== actor;
        if (stale) {
          this._log('WARN', 'lifecycle.stale_mutation_dropped', {
            sessionId: id,
            sessionIncarnation: incarnation,
            generation: actor.generation,
            turnId: null,
            streamId: null,
            site: normalizeId(site) || 'session_mutation',
            reason: actor.tombstoned ? 'session_tombstoned' : 'session_deleting',
          });
          if (requireIdle && actor.lease) {
            throw createSessionBusyError('a turn is already running');
          }
          return result;
        }
        return typeof commit === 'function' ? commit(result) : result;
      })
      .finally(() => {
        actor.pendingMutations.delete(pending);
        this._touch(actor);
      });
    actor.pendingMutations.add(pending);
    return pending;
  }
  markProviderQuiesced(lease) {
    return markLeaseProviderQuiesced(this, lease);
  }
  adoptPendingTerminalRepair(options) {
    return adoptRepairLease(this, options);
  }
  prepareTerminalTransition(lease, options) {
    return prepareLeaseTerminalTransition(this, lease, options);
  }
  runTerminalMutation(lease, operation) {
    return runLeaseTerminalMutation(this, lease, operation);
  }
  finalizeTerminal(lease, commitResult, options) {
    return finalizeTerminalLease(this, lease, commitResult, options);
  }
  release(lease, options) { return releaseLease(this, lease, options); }
  pauseForCheckpoint(lease, options) { return pauseCheckpointLease(this, lease, options); }
  blockCheckpointOrphan(options) { return blockCheckpointOrphanLease(this, options); }
  pauseRecoveredCheckpoint(options) { return pauseRecoveredCheckpointLease(this, options); }
  settleCheckpointOrphan(options) { return settleCheckpointOrphanLease(this, options); }
  _getActor(sessionId, store) {
    const existing = this._actors.get(sessionId);
    if (existing) {
      if (store && !existing.store) {
        const persisted = this._persistedState(store, sessionId);
        if (!existing.lease) {
          existing.sessionIncarnation = persisted.sessionIncarnation
            || existing.sessionIncarnation;
          existing.generation = Math.max(existing.generation, persisted.generation || 0);
        }
        existing.store = store;
      }
      this._touch(existing);
      return existing;
    }
    this._evict();
    const persisted = store ? this._persistedState(store, sessionId) : {};
    const actor = {
      sessionId,
      sessionIncarnation: persisted.sessionIncarnation || this._id('incarnation'),
      generation: persisted.generation || 0, store: store || null,
      lease: null, controller: null, deleting: false, tombstoned: false,
      checkpointRecoveryBarrier: null,
      deletionHandle: null, recoveryBlocked: '', legacyContinuationTokenId: '',
      deletionResult: null,
      pendingMutations: new Set(),
    };
    this._actors.set(sessionId, actor);
    return actor;
  }
  _persistedState(store, sessionId) {
    const session = store.getSession(sessionId) || {};
    const active = store.getActiveTurn(sessionId) || {};
    const token = getContinuationToken(session);
    return {
      sessionIncarnation: normalizeId(
        session.session_incarnation || active.session_incarnation || token?.session_incarnation
      ),
      generation: Math.max(
        asGeneration(session.turn_generation),
        asGeneration(active.generation),
        token ? token.prior_generation + (token.consumed ? 1 : 0) : 0
      ),
    };
  }
  _evict() {
    if (this._actors.size < this.maxActors) return;
    for (const [sessionId, actor] of this._actors) {
      if (
        !actor.lease
        && !actor.deleting
        && !actor.recoveryBlocked
        && !actor.checkpointRecoveryBarrier
        && actor.pendingMutations.size === 0
      ) {
        this._actors.delete(sessionId);
        this._log('DEBUG', 'lifecycle.session_turn_actor_evicted', { sessionId });
        return;
      }
    }
    throw Object.assign(new Error('The session turn actor registry is at capacity.'), {
      code: 'actor_registry_full', category: 'resource_limit', retryable: true,
    });
  }
  _leaseReason(lease, allowDeleting = false) {
    const identity = lease?.identity;
    const actor = this._actors.get(normalizeId(identity?.sessionId));
    if (!actor) return 'actor_missing';
    if (!allowDeleting && actor.tombstoned) {
      return 'session_tombstoned';
    }
    if (actor.lease !== lease || lease.released) return 'stale_lease';
    if (
      identity.sessionIncarnation !== actor.sessionIncarnation
      || identity.generation !== actor.generation
    ) return 'identity_mismatch';
    return '';
  }
  _removeController(lease, actor) {
    const registered = lease.activeStreams?.get?.(lease.identity.streamId);
    if (!lease.controller || registered === lease.controller) {
      lease.activeStreams?.delete?.(lease.identity.streamId);
    }
    actor.controller = null;
    lease.controller = null;
  }
  getQueuedSubmissionBlock(sessionId) { return queuedSubmissionBlock(this, sessionId); }
  hasActiveLifecycle(sessionId) {
    const actor = this._actors.get(normalizeId(sessionId));
    return Boolean(
      actor
      && (actor.lease || actor.deleting || actor.tombstoned || actor.pendingMutations.size)
    );
  }
  provePausedRuntimeCleanup(sessionId, handle) { return provePausedRuntimeCleanup(this, sessionId, handle); }
  _touch(actor) {
    if (this._actors.get(actor.sessionId) !== actor) return;
    this._actors.delete(actor.sessionId);
    this._actors.set(actor.sessionId, actor);
  }
  _id(prefix) { return `${prefix}_${normalizeId(this._createId()) || randomUUID()}`; }
  _timestamp() { return new Date(this._now()).toISOString(); }
  _logDrop(lease, site, reason) {
    const identity = lease?.identity || {};
    this._log('WARN', 'lifecycle.stale_mutation_dropped', {
      sessionId: normalizeId(identity.sessionId) || null,
      sessionIncarnation: normalizeId(identity.sessionIncarnation) || null,
      generation: Number.isSafeInteger(identity.generation) ? identity.generation : null,
      turnId: normalizeId(identity.turnId) || null, streamId: normalizeId(identity.streamId) || null,
      site: normalizeId(site) || 'unknown', reason,
    });
  }
  _recordLeaseConflict(path, sessionId, reason) {
    recordLifecycleDiagnostic(
      (level, event, details) => this._log(level, event, details),
      'lease_conflict',
      { path: normalizeId(path) || 'actor', sessionId, reason }
    );
  }
  _log(level, event, details) {
    try {
      this._logger?.(level, event, details);
    } catch (_error) {
      // Observability must never reopen a lifecycle race.
    }
  }
}
installPrototypeMethods(
  SessionTurnActorRegistry.prototype,
  sessionTurnActorActiveTurnMethods,
  sessionTurnActorContinuationMethods,
  sessionTurnActorDeletionMethods,
  sessionTurnActorRecoveryMethods
);
function ensureSessionTurnActorRegistry(service) {
  if (!service || typeof service !== 'object') {
    throw new TypeError('ensureSessionTurnActorRegistry requires a service object.');
  }
  const existing = service.sessionTurnActorRegistry || service.sessionTurnActors;
  if (existing instanceof SessionTurnActorRegistry) {
    if (!existing._terminalRepairStore && service.terminalRepairStore) {
      existing._terminalRepairStore = service.terminalRepairStore;
    }
    service.sessionTurnActorRegistry = existing;
    service.sessionTurnActors = existing;
    return existing;
  }
  const registry = new SessionTurnActorRegistry({
    maxActors: service.sessionTurnActorRegistryMaxActors,
    terminalRepairStore: service.terminalRepairStore || null,
    logger: typeof service._emitServiceLog === 'function'
      ? (level, event, details) => service._emitServiceLog(level, event, details)
      : null,
  });
  service.sessionTurnActorRegistry = registry;
  service.sessionTurnActors = registry;
  return registry;
}
module.exports = {
  DEFAULT_MAX_ACTORS,
  SessionTurnActorRegistry,
  ensureSessionTurnActorRegistry,
};
