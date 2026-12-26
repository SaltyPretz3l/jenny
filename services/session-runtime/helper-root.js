'use strict';

// Row 257 checkpoint 1B: with `subagent_unified_runtime` on, an ordinary chat turn
// (`immediate_chat`) may parent helpers. Its lineage root is derived from the turn and
// has no token budget; its lineage record is created by the first spawn.
const { createHash } = require('node:crypto');
const { stableJson } = require('./contracts');
const { authorityFingerprint } = require('./root-run-start');
const { HELPER_DEPTH } = require('./lineage-contracts');
const { TERMINAL } = require('./terminal-retention-contract');
const { APPLICATION_TURN_WAKE, APPLICATION_TURN_AUTO_RESUME, APPLICATION_TURN_SCHEDULED_CHECK,
  APPLICATION_TURN_DIGEST } = require('../backend/application-turns');

// Turns the app starts on its own; with detached helpers they are the background class (1C).
const AUTOMATIC_TURNS = new Set([APPLICATION_TURN_WAKE, APPLICATION_TURN_AUTO_RESUME, APPLICATION_TURN_SCHEDULED_CHECK,
  APPLICATION_TURN_DIGEST]);

function turnRootId(work) {
  return `rootrun_${createHash('sha256').update(stableJson(['turn', work.work_id, work.turn_id])).digest('hex')}`;
}
// Hosted and Team hosts never get a helper capability.
function turnRootsEnabled(service) {
  return service?.featureFlags?.subagent_unified_runtime === true && service.hostMode !== 'server';
}
// Row 257 2G: a helper the owner launched from a chat has an owner root, one per launch. It has no root work: its
// root work and turn ids are derived from the root id and never name a work record (store ids are `work_`,
// `childwork_`), so every reader that looks the root work up finds none.
const OWNER_ROOT_WORK_RE = /^ownerroot_[0-9a-f]{64}$/u;
function ownerRootId(sessionId, launchId) {
  return `rootrun_${createHash('sha256').update(stableJson(['owner', sessionId, launchId])).digest('hex')}`;
}
function ownerRootIds(rootRunId) {
  const hex = String(rootRunId).slice('rootrun_'.length);
  return { workId: `ownerroot_${hex}`, turnId: `ownerturn_${hex}` };
}
const isOwnerRootWorkId = id => typeof id === 'string' && OWNER_ROOT_WORK_RE.test(id);
// Whether any owner root is held, from the in-memory index (no lineage read): a profile that never launched a helper
// by hand pays nothing at boot or on chat deletion.
function hasOwnerRoots(lineageStore) {
  for (const id of lineageStore?.rootWorkIds || []) if (isOwnerRootWorkId(id)) return true;
  return false;
}
// The unfinished helper works the owner launched from a chat: the children of its owner roots.
function ownerLaunchedWork(runtime, sessionId) {
  if (!hasOwnerRoots(runtime.lineageStore)) return [];
  const works = [];
  for (const { document } of runtime.lineageStore.exportPortableSnapshot().records) {
    if (document.root_session_id !== sessionId || !isOwnerRootWorkId(document.root_work_id)) continue;
    for (const child of document.children) {
      const work = runtime.store.get(child.work_id);
      if (work && !TERMINAL.has(work.status)) works.push(work);
    }
  }
  return works;
}
// The unified runtime and the background switch, never on a hosted or team host: an owner launch is always background.
function ownerLaunchEnabled(service) {
  return turnRootsEnabled(service) && service.featureFlags.subagent_background === true;
}
// A turn that already started helpers keeps the limits its record captured then, whatever changed since.
function turnRoot(service, work, context, { lanes, lineageStore }) {
  const rootRunId = turnRootId(work);
  const recorded = lineageStore.rootIds.has(rootRunId) ? lineageStore.get(rootRunId).limits : null;
  const lane = lanes.snapshot().configured[context.route.resource_class];
  return { schema_version: 2, root_kind: 'turn', root_run_id: rootRunId,
    authority_fingerprint: authorityFingerprint(service, context),
    orchestration_limits: recorded || { descendants: lane.descendants, descendant_depth: HELPER_DEPTH } };
}
// A child whose grant names a helper root with no budget (child_run schema 2): a chat turn's (1B) or, since 2G,
// the owner's. Every reader treats both alike (no budget, detachable, cannot spawn); `isOwnerRooted` tells them apart.
function isHelperRooted(work) {
  const grant = work?.input?.child_run;
  return grant?.schema_version === 2 && (grant.root_kind === 'turn' || grant.root_kind === 'owner');
}
function isOwnerRooted(work) {
  const grant = work?.input?.child_run;
  return grant?.schema_version === 2 && grant.root_kind === 'owner';
}
// The turn root of an ordinary chat turn that has published helpers, or null (one Set lookup).
function publishedTurnRootId(runtime, work) {
  if (work?.input?.kind !== 'immediate_chat' || !runtime.lineageStore?.rootIds.size) return null;
  const rootId = turnRootId(work);
  return runtime.lineageStore.rootIds.has(rootId) ? rootId : null;
}

// Why a work was cancelled or is being cancelled: the pending cancel request, else the transition that ended it.
function stopReasonOf(work) {
  const request = work?.control_request?.kind === 'cancel' ? work.control_request : work?.transition;
  return typeof request?.reason === 'string' ? request.reason : '';
}

// A turn the app started by itself (a wake, an automatic resume, a scheduled check), not the owner.
function isAutomaticTurn(work) {
  try { return AUTOMATIC_TURNS.has(work?.input?.request?.applicationTurn); } catch (_error) { return false; }
}

// Row 257 1C: `{ group, wake }` for background work, which yields the model to interactive work
// (lanes.js), else null. A chat's helpers and its own automatic turns share one group. Never throws.
function backgroundClass(runtime, work) {
  try {
    const helper = runtime.children?.isDetached(work) === true;
    const automatic = !helper && isAutomaticTurn(work);
    if (!helper && !automatic) return null;
    const chat = helper ? work.input.request?.runtimeHelper?.parent_session_id || work.session_id : work.session_id;
    return { group: `${work.project_id || ''}|${chat}`, wake: automatic };
  } catch (_error) { return null; }
}
// 'background', 'owner' (an owner-typed chat turn) or null, for turn admission.
function turnClass(runtime, work) {
  if (backgroundClass(runtime, work)) return 'background';
  return work?.purpose === 'chat' && !work.input?.request?.applicationTurn ? 'owner' : null;
}

// The scheduler's attached-turn port: a turn-rooted helper whose parent work is running
// and admitted names the parent's session; anything else is null. Never throws.
function attachedParentSession({ store, scheduler, detached = null }, work) {
  try {
    if (work?.input?.kind !== 'child_chat' || !isHelperRooted(work) || detached?.(work) === true) return null;
    const parentId = work.input.child_run.parent_work_id;
    const parent = scheduler.active.has(parentId) ? store.get(parentId) : null;
    return parent?.status === 'running' ? parent.session_id : null;
  } catch (_error) { return null; }
}

// Row 257 Wave 3: at start, before anything is dispatched, a helper an app exit left paused (`restart_paused`) is
// settled as cancelled with reason `restart_interrupted`. Nothing is replayed: its slot is freed, the messaging start-up
// repair turns its report slot into an "interrupted" report (held: no wake after a restart), and it offers Start fresh.
// A child of an approved run is no such helper: it stays paused and the run's own Resume continues it (JB-305).
// -> how many were settled. Never throws.
function settleInterruptedHelpers(runtime) {
  let settled = 0;
  const paused = () => {
    try { return runtime.store.readOnly ? [] : runtime.store.index.summaries.filter(row => row.status === 'paused'); }
    catch (_error) { return []; }
  };
  for (const summary of paused()) {
    try {
      const work = runtime.store.get(summary.work_id);
      if (work?.input?.kind !== 'child_chat' || !isHelperRooted(work) || work.status !== 'paused' || work.recovery?.kind !== 'restart_paused') continue;
      runtime.store.transition(work.work_id, { expectedRevision: work.revision, to: 'cancelled', reason: 'restart_interrupted' });
      settled += 1;
    } catch (_error) { /* Left paused: the owner can still stop it, and the next start tries again. */ }
  }
  return settled;
}

module.exports = { settleInterruptedHelpers, hasOwnerRoots, turnRootId, turnRootsEnabled, turnRoot, isHelperRooted, publishedTurnRootId, attachedParentSession,
  backgroundClass, turnClass, isAutomaticTurn, stopReasonOf, ownerRootId, ownerRootIds, isOwnerRootWorkId, isOwnerRooted,
  ownerLaunchEnabled, ownerLaunchedWork };
