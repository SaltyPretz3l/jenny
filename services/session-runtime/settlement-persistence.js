'use strict';

const { sameAttempt } = require('./abandoned-work-reclaim');
const { persistFencedCancellation } = require('./fenced-cancellation');
const { TERMINAL } = require('./terminal-retention-contract');

// Row 257 audit A3: a producer that proved it finished, whose terminal write then
// failed, must not hold its lane until the backend restarts. Only the WRITE is
// retried; the producer is never started again, so no tool call or model request
// repeats. After the last attempt the lane stays quarantined and attention is
// raised: the restart reclaim is the remaining exit.
const RETRY_DELAYS_MS = Object.freeze([250, 1000, 4000]);

function persistOnce(scheduler, entry, outcome) {
  const id = entry.work.work_id;
  let current = scheduler.store.get(id);
  if (!current || !sameAttempt(current.attempt, entry.attempt)) throw new Error('runtime_attempt_stale');
  let status = current.status;
  if (current.status === 'running') {
    if (scheduler.cancellationFences.has(id) && current.control_request?.kind !== 'cancel') {
      current = persistFencedCancellation(scheduler, current, entry.attempt);
    }
    status = current.control_request?.kind === 'cancel' ? 'cancelled' : outcome.status;
    scheduler.store.transition(id, { expectedRevision: current.revision, expectedAttempt: entry.attempt,
      to: status, reason: 'producer_settled' });
  } else if (!TERMINAL.has(current.status)) {
    throw new Error('runtime_attempt_stale');
  } // Already terminal: the failed write reached the journal and a store reload replayed it.
  if (!scheduler._mutateLanes(() => scheduler.lanes.confirmCleanup(entry.lease))) {
    throw new Error('runtime_cleanup_not_quarantined');
  }
  scheduler._completeEntry(entry, status);
  scheduler.releaseEligibility(entry.eligibilityAdmission);
  scheduler.notifyLaneAvailability();
}

function retrySettlementPersistence(scheduler, entry, outcome, attempt = 0) {
  scheduler.cleanupAttention.setTimer(() => {
    // A late confirmation that settled the entry removed it from `active`; one that was refused
    // (the store still says running) leaves this retry as the only way to free the lane.
    if (scheduler.active.get(entry.work.work_id) !== entry || entry.attempt.incarnation !== scheduler.incarnation) return;
    try { persistOnce(scheduler, entry, outcome); }
    catch {
      if (attempt + 1 < RETRY_DELAYS_MS.length) return retrySettlementPersistence(scheduler, entry, outcome, attempt + 1);
      scheduler._attention(entry.work.work_id, new Error('runtime_settlement_persistence_failed'));
    }
  }, RETRY_DELAYS_MS[attempt])?.unref?.();
}

module.exports = { retrySettlementPersistence };
