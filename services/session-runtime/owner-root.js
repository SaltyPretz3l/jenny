'use strict';

// Row 257 checkpoint 2G: a helper the owner launches from a chat, with no model and no parent turn. Each launch has
// its own owner root (`ownerRootId(chat, launchId)`) holding one read-only helper at depth 1, background from the
// start. `parent` is the context a turn in that chat would run under now (captured by the caller and kept open until
// this settles); the helper is published through the same path as a turn's helper, so its grant is derived from that
// context and checked by the same validator. A failed launch leaves nothing behind: no lineage record, no session.
const { TERMINAL } = require('./terminal-retention-contract');
const { HELPER_DEPTH, fail, spawnIdentity } = require('./lineage-contracts');
const { authorityFingerprint } = require('./root-run-start');
const { hasOwnerRoots, isOwnerRootWorkId, ownerLaunchEnabled, ownerRootId, ownerRootIds } = require('./helper-root');
const { publishRuntimeChild } = require('../backend/runtime-child-publication');
const { isHelperSession } = require('../backend/session-type');

const OWNER_CALL_ID = 'owner_launch';
// One helper per owner root, directly under it; the chat's own cap on live launches is the lane's `descendants`.
const OWNER_LIMITS = Object.freeze({ descendants: 1, descendant_depth: HELPER_DEPTH });

function ownerIdentity(sessionId, launchId) {
  const rootRunId = ownerRootId(sessionId, launchId);
  const ids = ownerRootIds(rootRunId);
  return { rootRunId, ids, child: spawnIdentity({ rootRunId, parentWorkId: ids.workId, parentTurnId: ids.turnId,
    callId: OWNER_CALL_ID }) };
}

// The work an earlier launch with this id committed, or null when none did. Throws `lineage_spawn_conflict` when the
// id was used with other arguments.
function replayOwnerLaunch(runtime, { sessionId, launchId, argsSha256 }) {
  const { rootRunId } = ownerIdentity(sessionId, launchId);
  if (!runtime.lineageStore.rootIds.has(rootRunId)) return null;
  const [child] = runtime.lineageStore.get(rootRunId).children;
  if (!child) return null;
  if (child.args_sha256 !== argsSha256) fail('lineage_spawn_conflict');
  return child.state === 'committed' ? runtime.store.get(child.work_id) : null;
}

// Undoes a launch that published nothing runnable. A submitted work (left paused by the publication) is cancelled
// first, so the root it hangs off retires as settled. Never throws: what cannot be undone stays for retention.
function rollback(runtime, service, rootRunId, ids, child) {
  try {
    const work = child ? runtime.store.get(child.work_id) : null;
    if (work && ['pending', 'paused'].includes(work.status)) {
      runtime.store.transition(child.work_id, { expectedRevision: work.revision, to: 'cancelled',
        reason: 'child_publication_incomplete' });
    }
    const settled = id => {
      const item = id === ids.workId ? null : runtime.store.get(id);
      return !item || TERMINAL.has(item.status);
    };
    if (runtime.lineageStore.rootIds.has(rootRunId)) runtime.lineageStore.retireRoot(rootRunId, settled);
  } catch (_error) { /* The lineage store blocks itself on a failed write; retention owns what is left. */ }
  if (!child) return;
  try {
    const summary = service.sessionStore.getSessionSummary(child.session_id);
    if (isHelperSession(summary) && summary.helper_meta?.helper_id === child.work_id) service.sessionStore.deleteSession(child.session_id);
  } catch (_error) { /* An empty helper session is removed by helper retention. */ }
}

// -> the helper's submitted work record. `assertParent()` re-checks the chat and its captured context; it runs at
// every step the publication re-checks a parent turn.
// `continuation` (Wave 3) makes the helper the next attempt of an earlier one (helper-continuation.js).
function publishOwnerHelper(runtime, service, { sessionId, launchId, task, options, argsSha256, parent, assertParent,
  continuation = null }) {
  const children = runtime.children;
  const { rootRunId, ids, child: identity } = ownerIdentity(sessionId, launchId);
  const active = children.publications.get(identity.work_id);
  if (active) {
    if (active.argsSha256 !== argsSha256) fail('lineage_spawn_conflict');
    return active.promise;
  }
  if (children.publications.size >= 256) fail('runtime_child_publication_capacity');
  const assertCurrent = () => {
    if (!ownerLaunchEnabled(service)) fail('runtime_child_capability_required');
    if (!runtime.scheduler.enabled || runtime.scheduler.closing) fail('runtime_child_parent_not_current');
    assertParent();
  };
  // The root's stand-in for a parent work: ids only, and the route the chat's turn would use.
  const work = { work_id: ids.workId, turn_id: ids.turnId, session_id: sessionId, project_id: parent.authority.project_id,
    attempt: { stream_id: ids.workId }, input: { route: parent.input.route } };
  const promise = Promise.resolve().then(async () => {
    assertCurrent();
    const root = { schema_version: 2, root_kind: 'owner', root_run_id: rootRunId,
      authority_fingerprint: authorityFingerprint(service, parent), orchestration_limits: { ...OWNER_LIMITS } };
    runtime.lineageStore.create({ rootRunId, rootWorkId: ids.workId, rootSessionId: sessionId, rootTurnId: ids.turnId,
      projectId: work.project_id, providerId: parent.route.provider_id, authorityFingerprint: root.authority_fingerprint,
      limits: root.orchestration_limits });
    let child;
    try {
      ({ child } = runtime.lineageStore.beginSpawn({ rootRunId, parentWorkId: ids.workId, parentTurnId: ids.turnId,
        callId: OWNER_CALL_ID, argsSha256 }));
    } catch (error) {
      if (error?.code !== 'lineage_spawn_conflict') rollback(runtime, service, rootRunId, ids, null); // never another launch's
      throw error;
    }
    // An earlier launch under this id committed meanwhile: its work is the answer.
    if (child.state === 'committed') return runtime.store.get(child.work_id) || fail('runtime_child_publication_unproven');
    try {
      return await publishRuntimeChild(children, { work, context: parent, root, child, task, options,
        assertCurrent, continuation });
    } catch (error) {
      rollback(runtime, service, rootRunId, ids, child);
      throw error;
    }
  }).finally(() => children.publications.delete(identity.work_id));
  children.publications.set(identity.work_id, { argsSha256, promise });
  return promise;
}

// At start: an owner root an app exit left mid-admission (its helper never committed) is undone like a failed
// launch. A submitted work is cancelled before the scheduler can dispatch it, so nothing is replayed. Runs before
// dispatch, with no publication in flight. -> { retired } (roots removed). Never throws.
function recoverOwnerRoots(runtime, service) {
  let retired = 0;
  let records = [];
  try { if (!runtime.lineageStore.readOnly && hasOwnerRoots(runtime.lineageStore)) records = runtime.lineageStore.exportPortableSnapshot().records; }
  catch (_error) { records = []; }
  for (const { document } of records) {
    if (!isOwnerRootWorkId(document.root_work_id) || document.children.some(child => child.state === 'committed')) continue;
    const ids = ownerRootIds(document.root_run_id);
    if (ids.workId !== document.root_work_id) continue;
    rollback(runtime, service, document.root_run_id, ids, document.children[0] || null);
    if (!runtime.lineageStore.rootIds.has(document.root_run_id)) retired += 1;
  }
  return { retired };
}

module.exports = { OWNER_CALL_ID, ownerIdentity, publishOwnerHelper, recoverOwnerRoots, replayOwnerLaunch };
