'use strict';

const { hasDurableProof } = require('./conversation-store-port');
const { stableJson } = require('../session-runtime/contracts');
const { authorityFingerprint } = require('../session-runtime/root-run-start');
const { fail } = require('../session-runtime/lineage-contracts');
const { buildContextFork, forkEnabled } = require('../session-runtime/context-fork');
const { turnRootsEnabled } = require('../session-runtime/helper-root');
const { childGrantViolation } = require('./runtime-child-grant');
const { releaseHelperReport, reserveHelperReport } = require('./runtime-helper-report');

// Application-set purpose of a child's work record (the model cannot choose
// it). Readers use it to pre-filter before confirming the record's kind; a writing helper (Wave 4) carries it too.
const CHILD_WORK_PURPOSE = 'Read-only child task';

function executionSnapshot(service, context) {
  const { authority_revision: _revision, ...snapshot } = service.sessionExecutionAuthority.toExecutionContext(context.binding);
  return snapshot;
}
// Row 257 section 8.1: with the unified runtime on, a child is a durable 'helper' session,
// so every list, search, Remote Control and messaging reader excludes it by type.
// Row 257 Wave 3: a continuation also names its attempt and is born with the copy of its source's transcript.
// `fork` (Wave 6): how much of its transcript is the copy of the chat it was born with; a follow-up copies that too.
function helperMetaFor(service, root, child, work, { continuation, issued, specialist, copy }) {
  if (!turnRootsEnabled(service)) return undefined; // flag on and never on a hosted or team host
  const fork = copy ? { rows: copy.rows, omitted: copy.omitted } : continuation?.seed
    ? service.sessionStore.getSessionSummary(continuation.attempt.source_session_id)?.helper_meta?.fork : null;
  return { schema_version: 1, helper_id: child.work_id, parent_session_id: work.session_id,
    root_run_id: root.root_run_id, depth: child.depth, specialist_ref: specialist?.ref || null, promoted_from: null,
    ...(continuation ? { attempt: continuation.attempt } : {}),
    ...(fork ? { fork } : {}),
    ...(issued ? { write: issued.write } : {}) };
}
function ensureChildSession(coordinator, root, child, assertCurrent, work, { title, runMode, continuation, issued, specialist, copy }) {
  const { runtime, service } = coordinator;
  // JB-434: offline lockdown is the chat's, so its helper is born with it, and one made before it is not used again.
  const locked = service.sessionStore.getSessionSummary(work.session_id)?.lockdown === true;
  if (child.state === 'preparing') {
    if (service.sessionStore.getSessionSummary(child.session_id)) fail('runtime_child_session_ambiguous');
    const helperMeta = helperMetaFor(service, root, child, work, { continuation, issued, specialist, copy });
    if ((continuation || issued || specialist || copy) && !helperMeta) fail('runtime_child_capability_required');
    const born = copy || continuation?.seed;
    const seed = born ? { seed: { messages: born.messages, compactionSnapshot: born.compactionSnapshot || null } } : {};
    const commit = runtime.conversationStore.createSession(child.session_id,
      { title, projectId: root.project_id, preferences: { ...(issued ? { run_mode: runMode } : {}), ...(locked ? { lockdown: true } : {}) } },
      { durable: true, ...(helperMeta ? { helperMeta } : {}), ...seed,
        ...(issued?.path ? { helperWorktreePath: issued.path } : {}) });
    if (!hasDurableProof(commit)) fail('runtime_child_session_not_durable');
    assertCurrent();
    const session = runtime.conversationStore.getSession(child.session_id);
    if (!session || session.project_id !== root.project_id) fail('runtime_child_session_changed');
    return runtime.lineageStore.recordSession({ rootRunId: root.root_run_id, childWorkId: child.work_id,
      sessionIncarnation: session.session_incarnation });
  }
  const session = runtime.conversationStore.getSession(child.session_id);
  if (!session || session.session_incarnation !== child.session_incarnation
    || session.project_id !== root.project_id || (locked && session.lockdown !== true)) fail('runtime_child_session_changed');
  return child;
}
// Row 257 1F: a helper may name its own model and effort, but never another engine or provider. On a local
// engine route the loaded model is the parent's, so any other model is refused (checked before a session exists).
function assertHelperOptions(parent, options) {
  if (options?.model !== undefined && parent.route.resource_class === 'local'
    && options.model !== parent.request.runtimePreferredModel) fail('runtime_child_option_unavailable');
}
// A helper_batch spawn (options.batch) tells the helper's own request which parent request
// and delegate call it serves; every value comes from the parent's work, not the model.
// `write` (Wave 4): the kind of the write plan the app issued. The helper then asks as its chat does, except in the
// project folder itself, where every edit asks until the owner confirmed that helper.
// `specialist` (Wave 5): the app-issued record of the specialist it runs as. `fork` (Wave 6): it starts with a copy.
function childRequest(parent, child, task, work, options, write = null, specialist = null, fork = false) {
  const batch = options?.batch;
  const preferences = structuredClone(parent.request.normalizedPreferences || {});
  if (options?.effort !== undefined) preferences.reasoning_effort = options.effort;
  return { sessionId: child.session_id, prompt: task, visiblePrompt: task, attachments: [],
    runtimePreferredEngineType: parent.route.engine_type,
    runtimePreferredModel: options?.model ?? parent.request.runtimePreferredModel,
    normalizedPreferences: preferences,
    normalizedInteractiveResponse: null, toolPreferences: structuredClone(parent.request.toolPreferences || null),
    runtimeChildReadOnly: !write,
    ...(specialist ? { runtimeHelperSpecialist: specialist } : {}),
    ...(fork ? { runtimeHelperFork: true } : {}),
    ...(options?.in_turn ? { runtimeHelperInTurn: true } : {}),
    ...(write ? { runtimeChildWrite: write,
      approvalMode: write === 'worktree' && parent.request.approvalMode === 'auto_run' ? 'auto_run' : 'prompt' } : {}),
    ...(batch ? { runtimeHelper: { schema_version: 1, parent_request_id: work.attempt.stream_id,
      parent_session_id: work.session_id, tool_call_id: batch.call_id, ordinal: batch.ordinal, count: batch.count,
      title: options.title || null } } : {}) };
}
// Schema 1 for a `{ task }` spawn under an approved run (unchanged); schema 2 names the root kind ('owner': 2G).
function childRunGrant(service, prepared, { work, root, child, options }) {
  const grant = { schema_version: 1, root_run_id: root.root_run_id, root_work_id: work.work_id,
    parent_work_id: work.work_id, parent_turn_id: work.turn_id, spawn_call_id: child.call_id,
    args_sha256: child.args_sha256, authority_fingerprint: authorityFingerprint(service, prepared) };
  const helperRoot = root.root_kind === 'turn' || root.root_kind === 'owner';
  return helperRoot || options ? { ...grant, schema_version: 2, root_kind: helperRoot ? root.root_kind : 'run' } : grant;
}
// Row 257 1E: an owner Stop of this delegate call that landed after the spawn's precheck could not name the helper
// yet. Control service remembers the Stop; a helper created after it ends at once. Never fails the spawn.
function stopIfOwnerStopped({ runtime, service }, { work, child, options, created }) {
  const batch = options?.batch;
  if (!created || !batch) return;
  try {
    if (service.subagentControl?.wasHelperCallStopped?.({ parentRequestId: work.attempt.stream_id,
      callId: batch.call_id, ordinal: batch.ordinal }) === true) runtime.cancel(child.work_id, { reason: 'owner_stopped' });
  } catch (error) {
    service._emitServiceLog?.('WARN', 'runtime.child_stop_after_spawn_failed', { workId: child.work_id,
      reason: String(error?.code || 'unavailable').slice(0, 80) });
  }
}
// Wave 3: a continuation whose work was never written leaves no seeded copy behind; it would stand as the chain's
// newest attempt and refuse every later resume as `not_latest`.
function dropUnpublishedAttempt(service, child) {
  try {
    const summary = service.sessionStore.getSessionSummary(child.session_id);
    if (summary?.helper_meta?.helper_id === child.work_id) service.sessionStore.deleteSession(child.session_id);
  } catch (_error) { /* Helper retention removes an orphan the next pass. */ }
}
// Wave 4: a write helper's plan and worktree, made before its session exists. A publication retried after its session
// was written reads back what that session was born with.
async function issueWrite(service, { work, context, child, options, continuation }) {
  if (options?.write !== true) return null;
  if (!service.helperWorktrees) fail('runtime_child_write_disabled');
  const born = child.state === 'preparing' ? null : service.sessionStore.getSessionSummary(child.session_id);
  const takeOver = born ? { write: born.helper_meta?.write, path: service.sessionStore.getSessionWorktreePath(child.session_id) }
    : continuation?.write || null;
  if (born && !takeOver.write) fail('runtime_child_session_changed');
  return service.helperWorktrees.issue({ context, sessionId: child.session_id, parentSessionId: work.session_id,
    title: options.title, takeOver });
}
// Wave 5: the specialist's record, from its file as it is now, and for a launch by the owner the options with the
// definition's own model and effort where none was picked. A delegate task comes with the route the sidecar settled
// under the owner's helper settings; a continuation keeps the one of its source.
function issueSpecialist(service, { work, context, root, options, continuation, writes }) {
  if (!options?.specialist_ref) return { specialist: null, options };
  if (!service.specialists) fail('runtime_child_specialist_disabled');
  const { record, options: own } = service.specialists.issue({ pick: options.specialist_ref, parent: context,
    chatId: work.session_id, writes });
  return { specialist: record, options: !continuation && root.root_kind === 'owner' ? { ...own, ...options } : options };
}
// Wave 6: the copy of the chat, taken before the first wait so it is the chat as it was when the helper was asked for.
function forkFor(service, { work, context, child, options, continuation }) {
  if (continuation || child.state !== 'preparing') return null;
  const asked = options?.fork === true || forkEnabled(service) && Boolean(options?.specialist_ref)
    && service.specialists?.asksForCopy?.(options.specialist_ref, context.authority?.project_id) === true;
  if (!asked) return null;
  return buildContextFork(service, work.session_id);
}
// `continuation` (Wave 3): `{ attempt, seed, verify(prepared) }` from helper-continuation.js, or null.
async function publishRuntimeChild(coordinator, { work, context, root, child, task, options: asked = null, assertCurrent,
  continuation = null }) {
  const { runtime, service } = coordinator;
  const copy = forkFor(service, { work, context, child, options: asked, continuation });
  const seeded = Boolean(continuation || copy) && child.state === 'preparing';
  const issued = await issueWrite(service, { work, context, child, options: asked, continuation });
  const runMode = context.request.approvalMode === 'auto_run' ? 'auto' : 'ask';
  let recorded;
  let specialist;
  let options;
  try {
    assertCurrent();
    ({ specialist, options } = issueSpecialist(service, { work, context, root, options: asked, continuation, writes: Boolean(issued) }));
    recorded = ensureChildSession(coordinator, { ...root, project_id: work.project_id }, child, assertCurrent, work,
      { title: options?.title || 'Child task', continuation, issued, runMode, specialist, copy });
    assertCurrent();
  } catch (error) {
    if (issued?.issued) dropUnpublishedAttempt(service, child);
    if (issued) await service.helperWorktrees.release(issued);
    throw error;
  }
  let prepared;
  let submitted;
  let reserved = false;
  const slot = { sessionId: child.session_id, turnId: child.turn_id, parentSessionId: work.session_id };
  try {
    prepared = await runtime.chatAdapter.prepareImmediate(childRequest(context, recorded, task, work, options, issued?.write.kind, specialist,
      Boolean(service.sessionStore.getSessionSummary(child.session_id)?.helper_meta?.fork)),
      { getCurrentWork: () => runtime.store.get(recorded.work_id) },
      { workId: recorded.work_id, turnId: recorded.turn_id });
    prepared.started.promise.catch(() => {});
    assertCurrent();
    // The parent's route is its durable one (work.input.route); the child's must be a route
    // this app branded and, in Wave 1, the same provider configuration.
    const violation = stableJson(prepared.input.route) !== stableJson(work.input.route) ? 'route' : childGrantViolation({
      write: issued ? { kind: issued.write.kind, authority: issued.authority } : null,
      childScratchRoot: service.generalScratchService?.plannedScratchDir?.(child.session_id) || null,
      parent: { readOnly: context.trusted.readOnly, approvalMode: context.request.approvalMode, mode: context.trusted.mode, authority: context.authority, route: context.route,
        execution: executionSnapshot(service, context), toolPreferences: context.request.toolPreferences },
      child: { readOnly: prepared.trusted.readOnly, approvalMode: prepared.request.approvalMode, mode: prepared.trusted.mode, authority: prepared.authority,
        route: prepared.route, execution: executionSnapshot(service, prepared),
        toolPreferences: prepared.request.toolPreferences },
    });
    if (violation) {
      service._emitServiceLog?.('WARN', 'runtime.child_grant_expanded', { workId: child.work_id, property: violation });
      fail('runtime_child_grant_expanded');
    }
    // The continuation identity is compared on the context the attempt will really run under (A2, A4).
    continuation?.verify(prepared);
    // Wave 5: every wait is over. The file must still be the approved one whose text this helper was given.
    service.specialists?.recheck(specialist);
    // A background helper's report slot exists before its work does, so no turn of it ends without one (1C).
    if (options?.background) {
      if (!reserveHelperReport(service, slot).ok) fail('runtime_child_background_unavailable');
      reserved = true;
    }
    prepared.input = { ...prepared.input, kind: 'child_chat',
      child_run: childRunGrant(service, prepared, { work, root, child, options }) };
    submitted = runtime.store.submit({ idempotencyKey: child.work_id, workId: child.work_id, turnId: child.turn_id,
      projectId: work.project_id, sessionId: child.session_id, purpose: CHILD_WORK_PURPOSE,
      input: prepared.input, authority: prepared.authority });
    if (submitted.record.attempt) fail('runtime_child_uncommitted_attempt');
    assertCurrent();
    runtime.lineageStore.commitSpawn({ rootRunId: root.root_run_id, childWorkId: child.work_id,
      sessionIncarnation: recorded.session_incarnation, submissionSha256: submitted.record.submission_hash });
    assertCurrent();
    if (submitted.created && submitted.record.status === 'pending') {
      prepared.awaitingAcknowledgement = true;
      runtime.chatAdapter.register(child.work_id, prepared);
      setImmediate(() => { prepared.awaitingAcknowledgement = false; runtime.scheduler.notifyLaneAvailability(); });
    } else runtime.chatAdapter.discard(prepared);
    continuation?.published?.();
    stopIfOwnerStopped(coordinator, { work, child, options, created: submitted.created });
    return submitted.record;
  } catch (error) {
    if (prepared) runtime.chatAdapter.discard(prepared);
    if (reserved) releaseHelperReport(service, slot);
    if (submitted?.created) {
      try { runtime.store.transition(child.work_id, { expectedRevision: submitted.record.revision,
        to: 'paused', reason: 'child_publication_incomplete' }); } catch (_error) { /* Retain unresolved evidence. */ }
    } else if (seeded || issued || specialist) dropUnpublishedAttempt(service, child);
    if (issued && !submitted?.created) await service.helperWorktrees.release(issued);
    throw error;
  }
}

module.exports = { CHILD_WORK_PURPOSE, assertHelperOptions, childRequest, publishRuntimeChild };
