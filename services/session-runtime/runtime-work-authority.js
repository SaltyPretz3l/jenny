'use strict';

const { stableJson } = require('./contracts');
const { exact, fail, sha } = require('./lineage-contracts');
const { rootDefinition, authorityFingerprint, assertRootStart, bindRootInferenceBudget } = require('./root-run-start');
const { createInferenceBudget } = require('./inference-budget');
const { turnRootId, ownerRootIds } = require('./helper-root');

const CHILD_KEYS = ['args_sha256', 'authority_fingerprint', 'parent_turn_id', 'parent_work_id',
  'root_run_id', 'root_work_id', 'schema_version', 'spawn_call_id'];

// 'read', or the kind of write plan the child was published with (Wave 4); null for anything else.
function childAccess(request) {
  const write = request?.runtimeChildWrite;
  if (request?.runtimeChildReadOnly === true) return write === undefined ? 'read' : null;
  return request?.runtimeChildReadOnly === false && ['worktree', 'shared'].includes(write) ? write : null;
}
function assertAncestor(work, runtime) {
  if (!work || runtime.scheduler.cancellationFences.has(work.work_id) || ['failed', 'cancelled', 'needs_attention'].includes(work.status)
    || work.control_request?.kind === 'cancel') fail('runtime_child_ancestor_unavailable');
}
// The grant's root kind: schema 1 is always an approved run; schema 2 names 'run', 'turn' or (2G) 'owner'.
function grantRootKind(grant) {
  if (grant?.schema_version === 1) return exact(grant, CHILD_KEYS) ? 'run' : null;
  return grant?.schema_version === 2 && exact(grant, [...CHILD_KEYS, 'root_kind'])
    && ['run', 'turn', 'owner'].includes(grant.root_kind) ? grant.root_kind : null;
}
// Row 257 2G: an owner root has no root work. Its root work and turn ids are the ones derived from its root id, its
// helper sits directly under it, and its lineage record names the chat the helper reports to.
function provenOwnerRoot(runtime, work, grant) {
  const ids = ownerRootIds(grant.root_run_id);
  if (grant.root_work_id !== ids.workId || grant.parent_work_id !== ids.workId || grant.parent_turn_id !== ids.turnId
    || runtime.store.get(ids.workId)) fail('runtime_child_root_invalid');
  return { work_id: ids.workId, turn_id: ids.turnId, session_id: work.input.request?.runtimeHelper?.parent_session_id };
}
// A run root is re-read from its root work; a turn root's fingerprint and limits are the
// ones its lineage record captured at the first spawn.
function provenRoot(kind, rootWork, grant) {
  if (kind === 'owner') return null;
  if (kind === 'turn') {
    if (rootWork.input?.kind !== 'immediate_chat' || turnRootId(rootWork) !== grant.root_run_id) fail('runtime_child_root_invalid');
    return null;
  }
  const root = rootDefinition(rootWork);
  if (root?.schema_version !== 2 || root.root_run_id !== grant.root_run_id) fail('runtime_child_root_invalid');
  return root;
}
function resolveChildLineage(runtime, work) {
  const grant = work?.input?.child_run;
  const kind = grantRootKind(grant);
  if (!exact(work?.input, ['child_run', 'kind', 'request', 'route', 'schema_version'])
    || work.input.schema_version !== 1 || work.input.kind !== 'child_chat'
    || !kind || !sha(grant.authority_fingerprint)
    || !sha(grant.args_sha256) || !childAccess(work.input.request)) {
    fail('runtime_child_definition_invalid');
  }
  const owner = kind === 'owner';
  const rootWork = owner ? null : runtime.store.get(grant.root_work_id);
  // A detached helper (1C) keeps its own grant after its parent turn ends, fails or is stopped; the
  // parent record must still exist. A turn-rooted helper sits directly under its root.
  const detached = kind === 'turn' && Boolean(rootWork) && runtime.children?.isDetached(work) === true;
  if (!detached && !owner) assertAncestor(rootWork, runtime);
  const runRoot = provenRoot(kind, rootWork, grant);
  const rootIds = owner ? provenOwnerRoot(runtime, work, grant) : rootWork;
  const lineage = runtime.lineageStore.get(grant.root_run_id);
  if (lineage.cancelled || lineage.restored || lineage.root_work_id !== rootIds.work_id
    || lineage.root_turn_id !== rootIds.turn_id || lineage.root_session_id !== rootIds.session_id
    || lineage.project_id !== work.project_id || lineage.provider_id !== work.input.route?.provider_id
    || (runRoot && (lineage.authority_fingerprint !== runRoot.authority_fingerprint
      || stableJson(lineage.limits) !== stableJson(runRoot.orchestration_limits)))) fail('runtime_child_lineage_unavailable');
  const root = runRoot || { schema_version: 2, root_kind: kind, root_run_id: lineage.root_run_id,
    authority_fingerprint: lineage.authority_fingerprint, orchestration_limits: lineage.limits };
  const child = lineage.children.find(row => row.work_id === work.work_id);
  if (!child || child.state !== 'committed' || child.session_id !== work.session_id || child.turn_id !== work.turn_id
    || child.parent_work_id !== grant.parent_work_id || child.parent_turn_id !== grant.parent_turn_id
    || child.call_id !== grant.spawn_call_id || child.args_sha256 !== grant.args_sha256
    || child.submission_sha256 !== work.submission_hash || child.restored_submission_sha256 !== null) {
    fail('runtime_child_publication_unproven');
  }
  // An owner-launched helper has no parent work: it is depth 1 under its owner root.
  if (owner) {
    if (child.depth !== 1) fail('runtime_child_ancestry_invalid');
    return { root, child };
  }
  let parentId = child.parent_work_id;
  for (let depth = child.depth; depth > 0; depth--) {
    const parent = runtime.store.get(parentId);
    if (!(detached && parentId === rootWork.work_id)) assertAncestor(parent, runtime);
    if (parentId === rootWork.work_id) return { root, child };
    const ancestor = lineage.children.find(row => row.work_id === parentId && row.state === 'committed');
    if (!ancestor || ancestor.submission_sha256 !== parent.submission_hash) fail('runtime_child_ancestor_unavailable');
    parentId = ancestor.parent_work_id;
  }
  fail('runtime_child_ancestry_invalid');
}
function assertRuntimeWork(store, service, work, context) {
  if (work?.input?.kind !== 'child_chat') return assertRootStart(store, service, work, context);
  const { root, child } = resolveChildLineage(service.sessionRuntime, work);
  const access = childAccess(work.input.request);
  // A writing helper writes only while its switch is on and its own record names the same plan.
  if (access !== 'read' && (service.helperWorktrees?.enabled() !== true
    || service.sessionStore.getSessionSummary(work.session_id)?.helper_meta?.write?.kind !== access)) fail('runtime_child_capability_required');
  if (context.trusted.readOnly !== (access === 'read') || childAccess(context.request) !== access
    || authorityFingerprint(service, context) !== work.input.child_run.authority_fingerprint
    || stableJson(context.trusted.authority) !== stableJson(work.authority)) fail('runtime_child_authority_changed');
  if (context.lease && context.lease.identity.sessionIncarnation !== child.session_incarnation) {
    fail('runtime_child_session_changed');
  }
  // A turn or owner root has no budget record.
  if (root.root_kind === 'turn' || root.root_kind === 'owner') return root;
  const budget = store.get(root.root_run_id);
  if (budget.authority_fingerprint !== root.authority_fingerprint
    || stableJson(budget.limits) !== stableJson(root.limits)
    || stableJson(budget.allowed_provider_ids) !== stableJson(root.allowed_provider_ids)) fail('runtime_child_budget_changed');
  return root;
}
function bindRuntimeInferenceBudget(store, service, work, context) {
  if (work?.input?.kind !== 'child_chat') return bindRootInferenceBudget(store, service, work, context);
  const root = assertRuntimeWork(store, service, work, context);
  if (root.root_kind === 'turn' || root.root_kind === 'owner') return null;
  return createInferenceBudget({ store, rootRunId: root.root_run_id, workId: work.work_id,
    attemptId: work.attempt.attempt_id, providerId: context.route.provider_id,
    authorityFingerprint: root.authority_fingerprint });
}

module.exports = { assertAncestor, childAccess, resolveChildLineage, assertRuntimeWork, bindRuntimeInferenceBudget };
