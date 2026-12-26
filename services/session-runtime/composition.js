'use strict';

const { pauseRuntimeDecision } = require('../backend/runtime-decision-control');

const path = require('node:path');
const { createMutationJournalProof } = require('./mutation-journal-proof');
const { recoverPausedCancellations } = require('./paused-cancellation-recovery');
const { backfillCancelledPausedTurnEvents, emitCancelledPausedTurnTerminal,
  repairCancelledPausedTurns } = require('../backend/runtime-paused-turn-backfill');
const { reconcileMutationPreparations } = require('./mutation-preparation-recovery');
const { createRuntimeTerminalRetention } = require('../backend/runtime-terminal-retention');
const { createHelperSessionRetention, createHelperStorageFloor } = require('../backend/helper-session-retention');
const { attachSpecialists } = require('../specialists/specialist-service');
const { createHelperWorktrees } = require('../backend/helper-worktree-service');
const { recoverCheckpointRetirements } = require('../backend/runtime-checkpoint-retention');
const { RuntimeLaneAdmission } = require('./lanes');
const { SessionRuntimeScheduler } = require('./scheduler');
const { RuntimeStore } = require('./store');
const { SessionRuntimeService } = require('./service');
const { SessionRuntimeChatAdapter } = require('../backend/session-runtime-chat-adapter');
const { CommandProposalRuntimeAdapter } = require('../backend/command-proposal-runtime-adapter');
const { ResourceBroker } = require('./resource-broker');
const { createWorkLeaseAdapter } = require('./work-lease-adapter');
const { PhysicalPathResolver } = require('./physical-paths');
const { CheckpointStore } = require('./checkpoint-store');
const { RootRunBudgetStore } = require('./budgets');
const { RuntimeLineageStore } = require('./lineage-store');
const { recoverPublishedRuntimeContinuations } = require('../backend/runtime-continuation-recovery');
const { RuntimeChildOperations } = require('./child-operations');
const { recoverRuntimeCancellationTrees } = require('./subtree-cancellation');
const { recoverOwnerRoots } = require('./owner-root');
const { attachedParentSession, backgroundClass, isAutomaticTurn, settleInterruptedHelpers, turnClass } = require('./helper-root');
const { owesHelperReport } = require('../backend/runtime-helper-report');
const { CHILD_WORK_PURPOSE } = require('../backend/runtime-child-publication');
const { RuntimeEligibilityCoordinator } = require('./eligibility');
const { createRuntimeWaitNotices } = require('../backend/runtime-wait-notices');
const { isPrimarySession, primaryChatEnabled } = require('../backend/primary-session');
const { descendsFrom } = require('../session-directory-scope');
const { attachParkedApprovals, noteParkedWorkChange } = require('../backend/parked-approval-service');

function initializeSessionRuntimeComposition(service) {
  if (!Object.hasOwn(service?.featureFlags || {}, 'session_runtime')) return null;
  const userDataPath = String(service?.options?.userDataPath || '').trim();
  if (!userDataPath || !service.sessionExecutionAuthority || !service.sessionStore) {
    throw new Error('session_runtime_production_composition_invalid');
  }
  const log = (level, event, details) => service._emitServiceLog?.(level, event, details);
  const limits = service.configService?.getState?.()?.sessionRuntime;
  const storeLoadStartedAt = Date.now();
  const store = new RuntimeStore(path.join(userDataPath, 'session-runtime'), { logger: log });
  // The store reads every work record it keeps before boot goes on (cold-launch plan C1/C2).
  log('INFO', 'session_runtime.store_loaded', {
    ...(store.loadMetrics || {}),
    records: store.recordFiles.size,
    ms: Date.now() - storeLoadStartedAt,
  });
  let scheduler;
  let eligibilityCoordinator;
  let waitNotices;
  // Row 136: a chat put first takes the chats it spawned with it.
  const peekSummary = sessionId => service.sessionStore.peekSessionSummary?.(sessionId);
  const lanes = new RuntimeLaneAdmission({ limits,
    sameTask: sameTaskOf(peekSummary),
    onChange: () => {
      scheduler?.notifyLaneAvailability();
      eligibilityCoordinator?.wake();
    } });
  // Row 100: cross-process work leases (tests per tree, git writes per repository).
  const workLeases = service.featureFlags?.work_leases === true
    ? createWorkLeaseAdapter({ userDataPath, log }) : null;
  const resourceBroker = new ResourceBroker({ limits: limits?.resources, workLeases });
  const pathResolver = new PhysicalPathResolver();
  const conversationStore = service.sessionStore.conversationStore;
  const checkpointStore = new CheckpointStore(path.join(userDataPath, 'session-runtime-checkpoints'), {
    validateCanonical: (continuation, work, options) => conversationStore.resolvePendingContinuation(continuation, work, options),
  });
  const mutationJournalProof = createMutationJournalProof(userDataPath);
  log('INFO', 'session_runtime.retirement_recovery', recoverCheckpointRetirements(service, {
    store, checkpointStore, conversationStore, mutationJournalProof }));
  const recovery = recoverPublishedRuntimeContinuations({
    runtimeStore: store,
    checkpointStore,
    conversationStore,
    sessionStore: service.sessionStore,
    journal: service.turnEventJournal,
    actorRegistry: service.sessionTurnActors,
    activeStreams: service.activeStreams,
    logger: log,
  });
  log('INFO', 'runtime_continuation.recovery_completed', recovery);
  const lineageStore = new RuntimeLineageStore(path.join(userDataPath, 'session-runtime-lineage'));
  const budgetStore = new RootRunBudgetStore(path.join(userDataPath, 'session-runtime-budgets'));
  const chatAdapter = new SessionRuntimeChatAdapter(service, {
    lanes, resourceBroker, pathResolver, checkpointStore, conversationStore, budgetStore,
  });
  // Exact-command Run work (input.kind command_proposal) has its own ports: a
  // synthetic route, no model or inference lease, and no resume (see the adapter).
  const commandAdapter = new CommandProposalRuntimeAdapter(service, { lanes, resourceBroker, pathResolver });
  const adapterFor = work => (commandAdapter.isCommandWork(work) ? commandAdapter : chatAdapter);
  const isOnLoadedModel = createLoadedModelCheck(store);
  scheduler = new SessionRuntimeScheduler({
    store,
    lanes,
    enabled: service.featureFlags.session_runtime === true,
    // The primary Jenny chat's chat turns take the lane's priority slot (plan Q13): it can answer,
    // stop or message a worker chat while that chat streams or waits on an approval. Its automatic
    // turns (a wake, a resume) queue like any background work (row 257 1E).
    isPriorityTurn: work => primaryChatEnabled(service.featureFlags) && work?.purpose === 'chat'
      && !isAutomaticTurn(work) && isPrimarySession(service.sessionStore, work.session_id),
    // Row 257 1B: a foreground helper of a running ordinary turn runs beside it (lanes.js attachedTo).
    isAttachedTurn: work => attachedParentSession({ store, scheduler, detached: item => runtime.children?.isDetached(item) }, work),
    // Row 257 1C: background work (a detached helper, a wake) never locks an owner-typed turn out.
    turnClass: work => turnClass(runtime, work),
    isBackgroundPending: summary => summary.purpose === CHILD_WORK_PURPOSE
      && owesHelperReport(service.sessionStore, summary.session_id, summary.turn_id),
    // Row 257 1F: a waiting helper that asks for the local model the last admitted turn loaded.
    isOnLoadedModel: summary => isOnLoadedModel(chatAdapter.lastLocalModelKey, summary),
    memberTurns: service.options?.memberTurns === true, // set only by a team host (server/host-core.js)
    resolveRoute: work => adapterFor(work).resolveRoute(work),
    validateWork: (work, route) => adapterFor(work).validateWork(work, route),
    prepareCanonical: (work, route) => adapterFor(work).prepareCanonical(work, route),
    claimCanonical: (work, route) => adapterFor(work).claimCanonical(work, route),
    startProducer: context => adapterFor(context.work).startProducer(context),
    pauseProducer: work => (commandAdapter.isCommandWork(work) ? commandAdapter.pauseProducer(work)
      : pauseRuntimeDecision(service, chatAdapter.contexts.get(work.work_id), work)),
    cancelProducer: (work, reason, options) => adapterFor(work).cancelProducer(work, reason, options),
    discardPending: work => adapterFor(work).discardPending(work),
    provePausedCleanup: (work, options) => adapterFor(work).provePausedCleanup(work, options),
    onAttention: details => log('ERROR', 'session_runtime.attention_required', details),
    onWorkChange: (work, { settled = false } = {}) => {
      // Row 257 1B: helper_batch waits and the live helpers of an ended turn; settled work notifies only these.
      try { runtime?.children?.noteWorkChange(work); } catch (error) { log('WARN', 'session_runtime.helper_change_failed', { reason: String(error?.code || 'unavailable').slice(0, 80) }); }
      if (settled) return;
      eligibilityCoordinator?.wake();
      // A stopped command may leave its lease unconfirmed: waiting replies re-learn why.
      waitNotices?.refresh();
      // A cancelled paused turn never reaches terminal finalization.
      try { backfillCancelledPausedTurnEvents(conversationStore, work); } catch (error) {
        log('WARN', 'session_runtime.paused_turn_backfill_failed', { message: String(error?.message || error) });
      }
      // After the backfill, so the renderer's terminal reconcile reads the repaired turn.
      try { emitCancelledPausedTurnTerminal(service, work, scheduler.incarnation); } catch (error) {
        log('WARN', 'session_runtime.paused_turn_terminal_failed', { message: String(error?.message || error) });
      }
      // Row 186: a stored approval request whose paused turn was stopped by another path is void.
      noteParkedWorkChange(service, work);
    },
    captureEligibility: sessionId => eligibilityCoordinator?.captureAdmission(sessionId),
    releaseEligibility: admission => eligibilityCoordinator?.releaseAdmission(admission),
    onSuspended: ({ work, waitResources, admission }) => {
      const tracked = eligibilityCoordinator?.track(work.work_id, waitResources, { admission });
      // Only a wait the coordinator will end by itself is announced as one.
      if (tracked?.status === 'tracked') waitNotices?.note(work, waitResources);
      return tracked;
    },
    validateCheckpoint: (work, reference) => checkpointStore.validate(work, reference),
  });
  let runtime;
  eligibilityCoordinator = new RuntimeEligibilityCoordinator({
    broker: resourceBroker,
    incarnation: scheduler.incarnation,
    getWork: workId => store.get(workId),
    resume: (workId, revision) => runtime.resume(workId, revision),
    enabled: service.featureFlags.session_runtime === true,
    canDispatch: () => !scheduler.closing,
    onAttention: details => log('ERROR', 'session_runtime.eligibility_attention_required', details),
  });
  waitNotices = createRuntimeWaitNotices({
    emit: payload => service.emit('chat-stream', payload),
    broker: resourceBroker,
    isTracked: workId => eligibilityCoordinator.isTracked(workId),
    getWork: workId => store.get(workId),
    incarnation: scheduler.incarnation,
    log,
  });
  resourceBroker.onAvailabilityChange(() => waitNotices.refresh());
  runtime = new SessionRuntimeService({ store, scheduler, chatAdapter, commandAdapter, resourceBroker, pathResolver,
    checkpointStore, budgetStore, lineageStore, conversationStore, eligibilityCoordinator });
  runtime.workLeases = workLeases;
  runtime.waitNotices = waitNotices; // the session directory reads who a parked chat waits on (row 100 P2)
  runtime.mutationJournalProof = mutationJournalProof;
  runtime.reconcileMutationPreparations = () => reconcileMutationPreparations(service, runtime);
  runtime.recoverPausedCancellations = () => recoverPausedCancellations(runtime);
  service.sessionRuntime = runtime;
  runtime.children = new RuntimeChildOperations(runtime, service);
  runtime.backgroundClass = work => backgroundClass(runtime, work);
  // Row 186: approval requests that wait for the owner live beside the runtime store (desktop only).
  service.detachParkedApprovals = attachParkedApprovals(service, { directory: path.join(userDataPath, 'session-runtime') });
  log('INFO', 'session_runtime.cancellation_recovery', recoverRuntimeCancellationTrees(runtime));
  const ownerRoots = recoverOwnerRoots(runtime, service); // row 257 2G: owner launches an app exit cut short
  if (ownerRoots.retired) log('INFO', 'session_runtime.owner_root_recovery', ownerRoots);
  const interrupted = settleInterruptedHelpers(runtime); // row 257 Wave 3: helpers an app exit cut short
  if (interrupted) log('INFO', 'session_runtime.helpers_interrupted', { settled: interrupted });
  service.helperWorktrees = createHelperWorktrees(service); // row 257 Wave 4
  void service.helperWorktrees.reconcile();
  service.specialists = attachSpecialists(service, { userDataPath }); // row 257 Wave 5
  service.helperStorage = createHelperStorageFloor(userDataPath); // row 257 Wave 3: the 512 MiB floor
  const maintainTerminalDetail = createRuntimeTerminalRetention(service, runtime);
  const pruneHelperSessions = createHelperSessionRetention(service); // row 257 section 8.2
  runtime.maintainTerminalDetail = () => {
    const result = maintainTerminalDetail();
    void pruneHelperSessions();
    return result;
  };
  runtime.maintainTerminalDetail();
  // One repair pass per start; cache availability fires on every settled
  // write, so it only retries a pass that had failed rows (at most 3 passes).
  let pausedTurnRepairPasses = 0;
  const repairPausedTurns = () => {
    if (pausedTurnRepairPasses < 0 || pausedTurnRepairPasses >= 3) return;
    const { appended, failed } = repairCancelledPausedTurns(store, conversationStore);
    pausedTurnRepairPasses = failed ? pausedTurnRepairPasses + 1 : -1;
    if (appended || failed) log('INFO', 'session_runtime.paused_turn_backfill_repaired', { appended, failed });
  };
  repairPausedTurns();
  service.sessionStore.onTranscriptCacheAvailable?.(() => {
    if (service.sessionRuntime === runtime) {
      repairPausedTurns();
      scheduler.notifyLaneAvailability();
      eligibilityCoordinator.wake();
    }
  });
  return runtime;
}

// Row 257 1F: (loadedKey, summary) -> true when that waiting work's engine and the model its own request names are
// the loaded local key (`engine\nmodel`, as the chat adapter's turnModelKey). Read once per work, not every pass.
function createLoadedModelCheck(store, max = 256) {
  const keys = new Map(); // work id -> its `engine\nmodel` key, or '' (a pending work's route and request never change)
  return (loadedKey, summary) => {
    if (typeof loadedKey !== 'string' || !loadedKey) return false;
    const id = summary?.work_id;
    if (!keys.has(id)) {
      if (keys.size >= max) keys.delete(keys.keys().next().value);
      const work = store.get(id);
      const model = String(work?.input?.request?.runtimePreferredModel || '').trim();
      keys.set(id, model ? `${String(work?.input?.route?.engine_type || '')}\n${model}` : '');
    }
    return keys.get(id) === loadedKey;
  };
}

// The lane's first-pick chat and the chats doing its work share its pick: a chat spawned from it, or one of its
// helpers (a helper session has no spawned_from link; its parent chat is on its helper record, row 257).
function sameTaskOf(peekSummary) {
  return (firstSessionId, sessionId) => descendsFrom(peekSummary, sessionId, firstSessionId)
    || peekSummary(sessionId)?.helper_meta?.parent_session_id === firstSessionId;
}

module.exports = { createLoadedModelCheck, initializeSessionRuntimeComposition, sameTaskOf };
