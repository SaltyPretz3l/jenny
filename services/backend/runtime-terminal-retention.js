'use strict';

const { RETENTION_MS, TERMINAL, isTerminalTombstone } = require('../session-runtime/terminal-retention-contract');
const { PRUNE_RETENTION_MS, MAX_RETAINED_TOMBSTONES } = require('../session-runtime/terminal-prune');
const { isoNow } = require('../session-runtime/store-control');
const { retireWorkCheckpoints } = require('./runtime-checkpoint-retention');
const { isHelperRooted, isOwnerRootWorkId, publishedTurnRootId } = require('../session-runtime/helper-root');
const ROOT_PRUNE_SOFT_CAP = 3072;
function createRuntimeTerminalRetention(service, runtime) {
  let afterSequence = 0;
  let pruneAfterSequence = 0;
  let rootAfterSequence = 0;
  let running = false;
  const isChatShaped = work => ['immediate_chat', 'root_chat', 'child_chat'].includes(work.input?.kind)
    && work.input.request?.sessionId === work.session_id;
  const sessionBusy = work => runtime.scheduler.hasSessionActiveWork(work.session_id)
    || Boolean(service.sessionTurnActors?.getQueuedSubmissionBlock(work.session_id))
    || service.sessionStore.hasPendingWrites() !== false
    || service.turnEventJournal.list(work.session_id, work.turn_id).length !== 0;
  // A turn cancelled while it waited on a checkpoint: Stop on a paused turn, or a stored approval request that
  // was denied or ran out (row 186). The runtime settles that cancel only once the turn's cleanup is proven
  // (paused-cancellation-recovery.js), it writes no reply and it is never resumed, so its checkpoint is
  // retired like any other ended turn's. Its work detail is kept: only `settled` work is compacted.
  function cancelledWhilePaused(work, cutoff) {
    if (work.input?.schema_version !== 1 || !isChatShaped(work) || work.status !== 'cancelled' || !work.attempt
      || !work.checkpoint_ref || !['paused', 'pending'].includes(work.transition.from)
      || Date.parse(work.transition.at) > cutoff) return false;
    if (sessionBusy(work) || !treeSettled(work, cutoff)) return false;
    const session = service.sessionStore.getSession(work.session_id);
    return Boolean(session) && !session.active_turn;
  }
  function settled(work, cutoff) {
    // An exact-command Run (command_proposal) is retained and compacted like a settled chat turn.
    if (work.input?.schema_version !== 1 || !(isChatShaped(work) || work.input.kind === 'command_proposal')
      || !TERMINAL.has(work.status) || Date.parse(work.transition.at) > cutoff) return false;
    if (sessionBusy(work)) return false;
    if (!treeSettled(work, cutoff)) return false;
    if (!work.attempt) return work.status === 'cancelled';
    // Runtime terminal settlement requires physical AND canonical proof. Retain
    // imported/custom terminal states without this settlement proof conservatively.
    if (work.transition.reason !== 'producer_settled') return false;
    const session = service.sessionStore.getSession(work.session_id);
    if (!session || session.active_turn) return false;
    const epochs = runtime.conversationStore.getEpochs(work.session_id);
    return epochs.dirtyEpoch > 0 && epochs.durableEpoch >= epochs.dirtyEpoch
      && service.sessionStore.hasPendingWrites() === false
      && session.messages.some(message => message.role === 'assistant' && message.turn_id === work.turn_id);
  }
  // An ordinary turn's helpers (row 257 1B) hang off its turn root, which has no budget. An owner root (2G) has
  // no budget and no work of its own: only its helper is read.
  function treeSettled(work, cutoff) {
    const rootId = work.input.root_run?.root_run_id || work.input.child_run?.root_run_id
      || publishedTurnRootId(runtime, work);
    if (!rootId) return true;
    const budgeted = work.input.root_run || (work.input.child_run && !isHelperRooted(work));
    if (budgeted && runtime.budgetStore.get(rootId).reservations.some(row => row.settlement === null)) return false;
    if (!runtime.lineageStore.rootIds.has(rootId)) return work.input.kind === 'root_chat';
    const lineage = runtime.lineageStore.get(rootId);
    if (lineage.children.some(row => row.state !== 'committed')) return false;
    return [lineage.root_work_id, ...lineage.children.map(row => row.work_id)].every(id => {
      const item = runtime.store.get(id);
      if (!item && isOwnerRootWorkId(id)) return true;
      return item && TERMINAL.has(item.status) && Date.parse(item.transition.at) <= cutoff;
    });
  }
  function canCompact(work) {
    return settled(work, Date.parse(isoNow(runtime.store.now)) - RETENTION_MS)
      && runtime.checkpointStore.canDiscardWorkContext(work.work_id)
      && !(service.sessionStore.getSession(work.session_id)?.runtime_continuations?.entries?.length);
  }
  function canPruneWork(work) {
    return !sessionBusy(work)
      && runtime.checkpointStore.canPruneWorkRecord?.(work.work_id) === true
      && !(service.sessionStore.getSession(work.session_id)?.runtime_continuations?.entries?.length);
  }
  function pruneSettledRootTrees(nowMs) {
    const underRootPressure = runtime.budgetStore.rootIds.size > ROOT_PRUNE_SOFT_CAP
      || runtime.lineageStore.rootIds.size > ROOT_PRUNE_SOFT_CAP
      || runtime.store.index.summaries.length > MAX_RETAINED_TOMBSTONES;
    const tombstoneCutoff = nowMs - PRUNE_RETENTION_MS;
    const ordered = [...runtime.store.index.summaries].sort((a, b) => a.submission_sequence - b.submission_sequence);
    const candidates = ordered.filter(row => row.submission_sequence > rootAfterSequence);
    const batch = candidates.slice(0, 16);
    let prunedRoots = 0;
    for (const row of batch) {
      if (prunedRoots >= 2) break;
      if (!TERMINAL.has(row.status) || Date.parse(row.updated_at) > nowMs - RETENTION_MS) continue;
      const work = runtime.store.get(row.work_id);
      const rootId = work?.input?.original_kind === 'root_chat' ? work.input.root_run?.root_run_id : null;
      if (!rootId || !isTerminalTombstone(work.input) || work.checkpoint_ref) continue;
      const compactedMs = Date.parse(work.input.compacted_at);
      if (!underRootPressure && (!Number.isFinite(compactedMs) || compactedMs > tombstoneCutoff)) continue;
      if (runtime.budgetStore.rootIds.has(rootId)) {
        const budget = runtime.budgetStore.get(rootId);
        if (budget.reservations.some(item => item.settlement === null)) continue;
      }
      const hasLineage = runtime.lineageStore.rootIds.has(rootId);
      const lineage = hasLineage ? runtime.lineageStore.get(rootId) : null;
      if (lineage && lineage.children.some(child => child.state !== 'committed'
        || Boolean(service.sessionStore.getSession(child.session_id)))) continue;
      const treeIds = lineage ? [lineage.root_work_id, ...lineage.children.map(child => child.work_id)] : [work.work_id];
      const allEligible = treeIds.every(id => {
        const item = runtime.store.get(id);
        const itemCompactedMs = Date.parse(item?.input?.compacted_at);
        return item && TERMINAL.has(item.status) && isTerminalTombstone(item.input) && !item.checkpoint_ref
          && (underRootPressure || (Number.isFinite(itemCompactedMs) && itemCompactedMs <= tombstoneCutoff))
          && canPruneWork(item);
      });
      if (!allEligible) continue;
      // Retire in reverse dependency order so a mid-step crash never orphans lineage/budget crosslinks.
      if (hasLineage) runtime.lineageStore.retireRoot(rootId, () => true);
      if (runtime.budgetStore.rootIds.has(rootId)) runtime.budgetStore.retire(rootId);
      runtime.store.pruneWorkIds(treeIds);
      prunedRoots += 1;
    }
    rootAfterSequence = candidates.length > batch.length ? batch.at(-1).submission_sequence : 0;
    return prunedRoots;
  }
  function reportDeferred(error) {
    try { service._emitServiceLog?.('WARN', 'session_runtime.retention_deferred',
      { reason: error?.code || 'retention_unavailable' }); } catch (_error) { /* Diagnostics only. */ }
  }
  return function maintainTerminalDetail() {
    if (running || runtime.scheduler.closing || runtime.hasPendingOrAdmittedWork()) return null;
    running = true;
    try {
      const lanes = runtime.lanes.snapshot();
      const resources = runtime.resourceBroker.snapshot();
      if (lanes.active_leases || lanes.quarantined || resources.lease_count || resources.waiter_count
        || resources.quarantined_count || runtime.scheduler.cancellationFences.size
        || runtime.children?.publications.size || runtime.lineageStore.readOnly || runtime.budgetStore.readOnly) return null;
      const at = isoNow(runtime.store.now);
      const cutoff = Date.parse(at) - RETENTION_MS;
      const batch = runtime.store.index.summaries.filter(row => row.submission_sequence > afterSequence).slice(0, 8);
      for (const row of batch) {
        if (!TERMINAL.has(row.status) || Date.parse(row.updated_at) > cutoff) continue;
        const work = runtime.store.get(row.work_id);
        try {
          if (!isTerminalTombstone(work.input) && (settled(work, cutoff) || cancelledWhilePaused(work, cutoff))) {
            retireWorkCheckpoints(service, runtime, work, at);
          }
        } catch (error) { reportDeferred(error); }
      }
      const result = runtime.store.compactTerminalDetail({ afterSequence, canCompact });
      afterSequence = result.next_sequence;
      let pruned = 0;
      try {
        const standalone = runtime.store.pruneTerminalTombstones({
          limit: 8,
          afterSequence: pruneAfterSequence,
          // A turn that rooted helpers keeps its record while its lineage does (row 257 1B).
          canPrune: work => !work.input?.root_run && !work.input?.child_run
            && !publishedTurnRootId(runtime, work) && canPruneWork(work),
        });
        pruneAfterSequence = standalone.next_sequence;
        pruned += standalone.pruned;
        pruned += pruneSettledRootTrees(Date.parse(at));
      } catch (error) { reportDeferred(error); }
      return Object.freeze({ ...result, pruned });
    } catch (error) {
      reportDeferred(error);
      return null;
    } finally { running = false; }
  };
}

module.exports = { createRuntimeTerminalRetention };
