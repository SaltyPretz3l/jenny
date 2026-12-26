'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { applyRuntimeChildSendFields } = require('../../services/session-runtime/child-capabilities');
const { waitFor } = require('../helpers/session-runtime-chat-adapter-harness');
const { initializeSessionRuntimeComposition } = require('../../services/session-runtime/composition');
const { RuntimeApplicationService } = require('../../services/session-runtime/application-service');
const { fixture } = require('../helpers/session-runtime-children-fixture');
const { pauseInRetiredWait } = require('../helpers/session-runtime-paused-fixture');
const { CheckpointStore } = require('../../services/session-runtime/checkpoint-store');
const { isRuntimeChildSession } = require('../../services/main/desktop-notifier');

const tick = () => new Promise(resolve => setImmediate(resolve));

function admit(entry, operationId) {
  const inference = entry.request.runtimeOperationGateway.inference;
  const base = { schema_version: 1, api_version: '2026-10-15', kind: 'inference', operation_id: operationId,
    request_id: inference.requestId, session_id: entry.request.sessionId, authority_revision: inference.authorityRevision };
  const result = inference.handle({ ...base, phase: 'admit', engine_type: 'mock',
    maxima: { inference_requests: 1, input_tokens: 32, output_tokens: 32 } });
  if (result.status === 'granted') inference.handle({ ...base, phase: 'settle', status: 'succeeded',
    cleanup: 'confirmed', consumption: 'unknown', charge_consumption: true });
  return result;
}

test('real parent gateway publishes one durable read-only child, queues without an actor, and shares the root budget', async t => {
  const h = await fixture(t);
  assert.equal(admit(h.starts[0], 'parent_inference').status, 'granted');
  const [first, duplicate] = await Promise.all([h.spawn(), h.spawn()]);
  assert.deepEqual(duplicate, first);
  assert.deepEqual(await h.spawn(), first);
  await assert.rejects(h.spawn('Changed task'), /lineage_spawn_conflict/);
  const child = h.runtime.store.get(first.child_work_id);
  assert.equal(child.status, 'pending');
  assert.equal(child.input.kind, 'child_chat');
  assert.equal(child.input.request.runtimeChildReadOnly, true);
  assert.equal(child.project_id, h.runtime.store.get(h.started.work_id).project_id);
  assert.equal(h.runtime.lineageStore.get(h.started.root_run_id).children.length, 1);
  assert.equal(h.service.sessionStore.getSession(first.session_id).messages.length, 0);
  assert.equal(h.service.sessionTurnActors._actors.has(first.session_id), false);
  await tick();
  assert.equal(h.starts.length, 1);
  h.starts[0].complete();
  await waitFor(() => h.starts.length === 2, () => JSON.stringify(h.logs));
  assert.equal(admit(h.starts[1], 'child_inference').status, 'granted');
  // A published child runs without a stream admission and its lineage never
  // crosses the bridge, so main's desktop notifier asks the runtime store.
  assert.equal(h.starts[1].request.runtimeAdmission, null);
  assert.equal(isRuntimeChildSession(h.runtime, first.session_id), true);
  assert.equal(isRuntimeChildSession(h.runtime, h.sessionId), false);
  const budget = h.runtime.budgetStore.get(h.started.root_run_id);
  assert.equal(h.runtime.budgetStore.snapshot().root_record_count, 1);
  assert.equal(budget.charged.inference_requests, 2);
  assert.equal(budget.reservations.at(-1).work_id, first.child_work_id);
  h.starts[1].complete();
  await waitFor(() => h.runtime.store.get(first.child_work_id).status === 'completed', 'child completion');
});

test('captured descendant limit and later lower limit fence new children', async t => {
  const h = await fixture(t);
  h.runtime.lanes.limits.local.descendants = 1;
  await h.spawn();
  await assert.rejects(h.spawn('Second task', 'spawn_2'), /lineage_descendant_capacity/);
  h.runtime.lanes.limits.local.descendants = 512;
  for (let i = 1; i < 8; i++) await h.spawn(`Task ${i}`, `spawn_${i + 1}`);
  await assert.rejects(h.spawn('Too many', 'spawn_9'), /lineage_descendant_capacity/);
});

test('closing a parent capability during preparation retains evidence without publishing executable child work', async t => {
  const h = await fixture(t);
  const prepare = h.runtime.chatAdapter.prepareImmediate.bind(h.runtime.chatAdapter);
  h.runtime.chatAdapter.prepareImmediate = async (...args) => {
    const prepared = await prepare(...args);
    h.starts[0].request.runtimeOperationGateway.children.close();
    return prepared;
  };
  await assert.rejects(h.spawn(), /runtime_child_parent_not_current/);
  const lineage = h.runtime.lineageStore.get(h.started.root_run_id);
  assert.equal(lineage.children[0].state, 'session_created');
  assert.equal(h.runtime.store.listSummaries({}).items.length, 1);
  assert.equal(h.runtime.children.publications.size, 0);
});

test('policy changes between parent and child preparation refuse broader authority', async t => {
  const h = await fixture(t);
  const prepare = h.runtime.chatAdapter.prepareImmediate.bind(h.runtime.chatAdapter);
  h.runtime.chatAdapter.prepareImmediate = async (...args) => {
    h.service.sessionExecutionAuthority._permissionStore.getSnapshot = () => ({ version: 4, legacy_policies: {}, rules: [] });
    return prepare(...args);
  };
  await assert.rejects(h.spawn(), /runtime_child_grant_expanded/);
  assert.equal(h.runtime.store.listSummaries({}).items.length, 1);
});

test('parent cancellation rejects later spawn and prevents pending child admission', async t => {
  const h = await fixture(t);
  const child = await h.spawn();
  const parent = h.runtime.store.get(h.started.work_id);
  h.runtime.cancel(parent.work_id, { expectedRevision: parent.revision });
  await assert.rejects(h.spawn('late', 'spawn_late'));
  await tick();
  assert.equal(h.starts.length, 1);
  assert.notEqual(h.runtime.store.get(child.child_work_id).status, 'running');
});


test('restart preserves a published child paused and explicit resume retains its original root (JB-305)', async t => {
  const h = await fixture(t);
  const child = await h.spawn();
  h.runtime.scheduler.beginClosing();
  h.starts[0].complete();
  await waitFor(() => h.runtime.store.get(h.started.work_id).status === 'completed', 'parent completion');
  for (const context of [...h.runtime.chatAdapter.contexts.values()]) h.runtime.chatAdapter.discard(context);
  const restored = initializeSessionRuntimeComposition(h.service);
  t.after(() => restored.scheduler.beginClosing());
  assert.equal(restored.store.get(child.child_work_id).status, 'paused');
  await tick();
  assert.equal(h.starts.length, 1);
  const app = new RuntimeApplicationService({ getRuntime: () => restored });
  const result = app.resume({ work_id: child.child_work_id,
    expected_revision: restored.store.get(child.child_work_id).revision });
  assert.equal(result.ok, true, JSON.stringify(result));
  await waitFor(() => h.starts.length === 2, () => JSON.stringify(h.logs));
  assert.equal(admit(h.starts[1], 'restored_child_inference').status, 'granted');
  assert.equal(restored.budgetStore.snapshot().root_record_count, 1);
  assert.equal(restored.budgetStore.get(h.started.root_run_id).charged.inference_requests, 1);
  h.starts[1].complete();
  await waitFor(() => restored.store.get(child.child_work_id).status === 'completed', 'restored child completion');
});

test('ambiguous canonical creation crash refuses to adopt the existing session on retry', async t => {
  const h = await fixture(t);
  const record = h.runtime.lineageStore.recordSession.bind(h.runtime.lineageStore);
  h.runtime.lineageStore.recordSession = () => { throw new Error('creation proof interrupted'); };
  await assert.rejects(h.spawn(), /creation proof interrupted/);
  h.runtime.lineageStore.recordSession = record;
  await assert.rejects(h.spawn(), /runtime_child_session_ambiguous/);
  assert.equal(h.runtime.lineageStore.get(h.started.root_run_id).children[0].state, 'preparing');
  assert.equal(h.runtime.store.listSummaries({}).items.length, 1);
});

test('root cancellation fence blocks child inference even if durable cancellation fails', async t => {
  const h = await fixture(t);
  const child = await h.spawn();
  const rootId = h.started.work_id;
  h.runtime.scheduler.cancellationFences.set(rootId, { session_id: h.sessionId });
  h.runtime.scheduler.notifyLaneAvailability();
  await assert.rejects(h.spawn());
  assert.notEqual(h.runtime.store.get(child.child_work_id).status, 'running');
  h.runtime.scheduler.cancellationFences.delete(rootId);
});


test('an admitted child of an approved run starts no child of its own', async t => {
  const h = await fixture(t);
  await h.spawn();
  assert.deepEqual(h.runtime.lineageStore.get(h.started.root_run_id).limits, { descendants: 8, descendant_depth: 1 });
  h.starts[0].complete();
  await waitFor(() => h.starts.length === 2, 'child admission');
  const { request } = h.starts[1];
  assert.equal(request.runtimeOperationGateway.children, null);
  // Its own preferences are the chat's (its grant holds them); what is sent turns `delegate` off as well.
  const { disabled_tools: chatOff } = h.starts[0].request.toolPreferences;
  assert.deepEqual(request.toolPreferences.disabled_tools, chatOff);
  const params = { execution_context: {}, tool_preferences: { ...request.toolPreferences } };
  applyRuntimeChildSendFields(params, request.runtimeExecutionAuthority, request.runtimeOperationGateway, null, true);
  assert.deepEqual(params.tool_preferences.disabled_tools, [...chatOff, 'delegate'].sort());
  const parent = { execution_context: {}, tool_preferences: { ...h.starts[0].request.toolPreferences } };
  applyRuntimeChildSendFields(parent, h.starts[0].request.runtimeExecutionAuthority, h.starts[0].request.runtimeOperationGateway, null, true);
  assert.deepEqual(parent.tool_preferences.disabled_tools, chatOff, 'the run itself keeps it');
  const readingRun = { execution_context: {} };
  applyRuntimeChildSendFields(readingRun, request.runtimeExecutionAuthority, { children: {} }, {}, true);
  assert.deepEqual([readingRun.runtime_child_read_only, readingRun.tool_preferences], [true, undefined], 'so does a run that only reads');
  h.starts[1].complete();
});

test('a turn that started helpers under older limits may start another, and keeps those limits', async t => {
  const h = await fixture(t, { turn: true });
  const { create } = h.runtime.lineageStore;
  h.runtime.lineageStore.create = function older(args) { return create.call(this, { ...args, limits: { ...args.limits, descendant_depth: 2 } }); };
  const spawn = call => h.starts[0].request.runtimeOperationGateway.children.spawn({ task: 'Read' }, call);
  const first = await spawn('spawn_1');
  h.runtime.lineageStore.create = create;
  await spawn('spawn_2');
  const { limits, children } = h.runtime.lineageStore.get(h.runtime.store.get(first.child_work_id).input.child_run.root_run_id);
  assert.deepEqual([limits.descendant_depth, children.length], [2, 2]);
});

test('an admitted child loses new inference authority when its root is fenced', async t => {
  const h = await fixture(t);
  await h.spawn();
  h.starts[0].complete();
  await waitFor(() => h.starts.length === 2, 'child admission');
  h.runtime.scheduler.cancellationFences.set(h.started.work_id, { session_id: h.sessionId });
  assert.equal(admit(h.starts[1], 'revoked_child_inference').status, 'rejected');
  assert.equal(h.runtime.budgetStore.get(h.started.root_run_id).charged.inference_requests, 0);
  h.runtime.scheduler.cancellationFences.delete(h.started.work_id);
});


test('a run saved in the retired session_wait refuses to resume, keeps its chat and can be discarded', async t => {
  const h = await fixture(t);
  const child = await h.spawn();
  pauseInRetiredWait(h, child);
  await waitFor(() => h.starts.length === 2, () => JSON.stringify(h.logs));
  h.starts[1].complete();
  await waitFor(() => h.runtime.store.get(child.child_work_id).status === 'completed', 'child completion');
  // The store decodes every saved file when it opens, so an old one must not lock it.
  const { root, validateCanonical } = h.runtime.checkpointStore;
  const reopened = new CheckpointStore(root, { validateCanonical });
  assert.equal(reopened.readOnly, false, reopened.reason);
  assert.equal(reopened.findCommittedForWork(h.runtime.store.get(h.started.work_id)).status, 'committed');
  const saved = structuredClone(h.service.sessionStore.getSession(h.sessionId));
  const control = () => ({ work_id: h.started.work_id, expected_revision: h.runtime.store.get(h.started.work_id).revision });
  const refused = h.app.resume(control());
  assert.equal(refused.error?.reason, 'runtime_resume_retired_wait', JSON.stringify(refused));
  // So is a later pause that builds on that wait: only the older checkpoint names the tool.
  const { checkpointStore } = h.runtime;
  const inspect = checkpointStore.inspectReference.bind(checkpointStore);
  const later = h.runtime.store.get(h.started.work_id).checkpoint_ref;
  let reads = 0;
  checkpointStore.inspectReference = (ref) => (reads++ ? inspect(ref)
    : { ...inspect(ref), wait: { kind: 'explicit_pause' }, prior_checkpoint_ref: later });
  assert.equal(h.app.resume(control()).error?.reason, 'runtime_resume_retired_wait');
  assert.equal(reads, 2);
  delete checkpointStore.inspectReference;
  assert.equal(h.runtime.store.get(h.started.work_id).status, 'paused');
  assert.equal(h.starts.length, 2);
  assert.equal(h.app.cancel(control()).ok, true);
  await waitFor(() => h.runtime.store.get(h.started.work_id).status === 'cancelled', 'discarded');
  const after = h.service.sessionStore.getSession(h.sessionId);
  assert.deepEqual(after.messages.slice(0, saved.messages.length), saved.messages);
  assert.deepEqual(after.turn_events.slice(0, saved.turn_events.length), saved.turn_events);
});

test('cancelling a completed root cancels running and queued descendants with durable lineage revocation', async t => {
  const h = await fixture(t);
  const child = await h.spawn();
  const sibling = await h.spawn('Sibling', 'spawn_sibling');
  h.starts[0].complete();
  await waitFor(() => h.starts.length === 2, 'child running');
  const result = h.runtime.cancel(h.started.work_id, { expectedRevision: h.runtime.store.get(h.started.work_id).revision });
  assert.equal(result.descendant_count, 2);
  assert.equal(result.cleanup_confirmed, false);
  assert.equal(h.runtime.lineageStore.get(h.started.root_run_id).cancelled, true);
  const settled = await result.settlement;
  assert.equal(settled.cleanup_confirmed, true, JSON.stringify(settled));
  for (const id of [child.child_work_id, sibling.child_work_id]) {
    assert.equal(h.runtime.store.get(id).status, 'cancelled');
  }
  assert.equal(h.starts.length, 2);
});

test('cancelling a child leaves its sibling eligible', async t => {
  const h = await fixture(t);
  const child = await h.spawn();
  const sibling = await h.spawn('Sibling', 'spawn_sibling');
  h.starts[0].complete();
  await waitFor(() => h.starts.length === 2, 'child running');
  await h.runtime.cancel(child.child_work_id, { expectedRevision: h.runtime.store.get(child.child_work_id).revision }).settlement;
  await waitFor(() => h.starts.length === 3, 'sibling runs');
  assert.equal(h.starts[2].request.sessionId, sibling.session_id);
  assert.equal(h.runtime.lineageStore.get(h.started.root_run_id).cancelled, false);
  h.starts[2].complete();
});


test('failed root cancellation publication stays fenced until durable recovery and explicit retry', async t => {
  const h = await fixture(t);
  const child = await h.spawn();
  h.starts[0].complete();
  await waitFor(() => h.starts.length === 2, 'child running');
  const io = h.runtime.lineageStore.io = { ...h.runtime.lineageStore.io };
  const write = io.writeJsonAtomic;
  io.writeJsonAtomic = () => { throw new Error('disk unavailable'); };
  const result = h.runtime.cancel(h.started.work_id, { expectedRevision: h.runtime.store.get(h.started.work_id).revision });
  assert.equal(result.persisted, false);
  assert.equal((await result.settlement).cleanup_confirmed, false);
  assert.equal(h.runtime.scheduler.cancellationFences.has(h.started.work_id), true);
  assert.equal(h.runtime.store.get(child.child_work_id).status, 'cancelled');
  io.writeJsonAtomic = write;
  h.runtime.lineageStore.recover();
  const retried = h.runtime.cancel(h.started.work_id, { expectedRevision: h.runtime.store.get(h.started.work_id).revision });
  assert.equal(retried.persisted, true);
  assert.equal(retried.cleanup_confirmed, true, JSON.stringify(retried));
  assert.equal(h.runtime.lineageStore.get(h.started.root_run_id).cancelled, true);
});

test('session cancellation waits for children of a completed root in other sessions', async t => {
  const h = await fixture(t);
  const child = await h.spawn();
  h.starts[0].complete();
  await waitFor(() => h.starts.length === 2, 'child running');
  h.service.cancelChatStream = () => {};
  const waiting = h.runtime.cancelSessionAndWait(h.sessionId, { timeoutMs: 1000 });
  await tick();
  assert.equal(h.runtime.store.get(child.child_work_id).control_request.kind, 'cancel');
  let settled = false;
  waiting.then(() => { settled = true; });
  await tick();
  assert.equal(settled, false);
  h.starts[1].complete('cancelled');
  assert.deepEqual(await waiting, { ok: true });
});


test('restart finishes durable root cancellation without resuming its pending child', async t => {
  const h = await fixture(t);
  const child = await h.spawn();
  h.runtime.scheduler.beginClosing();
  h.starts[0].complete();
  await waitFor(() => h.runtime.store.get(h.started.work_id).status === 'completed', 'root completion');
  h.runtime.lineageStore.cancelRoot(h.started.root_run_id);
  const restored = initializeSessionRuntimeComposition(h.service);
  t.after(() => restored.scheduler.beginClosing());
  assert.equal(restored.store.get(child.child_work_id).status, 'cancelled');
  await tick();
  assert.equal(h.starts.length, 1);
  assert.equal(restored.scheduler.cancellationFences.size, 0);
});


test('unreadable lineage still aborts an admitted child when its root is cancelled', async t => {
  const h = await fixture(t);
  const child = await h.spawn();
  h.starts[0].complete();
  await waitFor(() => h.starts.length === 2, 'child running');
  const get = h.runtime.lineageStore.get.bind(h.runtime.lineageStore);
  h.runtime.lineageStore.get = () => { throw new Error('unreadable lineage'); };
  const result = h.runtime.cancel(h.started.work_id, { expectedRevision: h.runtime.store.get(h.started.work_id).revision });
  assert.equal(result.persisted, false);
  assert.equal((await result.settlement).cleanup_confirmed, false);
  assert.equal(h.runtime.store.get(child.child_work_id).status, 'cancelled');
  h.runtime.lineageStore.get = get;
});


test('settled lineage retires only inside an idle or explicit session deletion, while unfinished children block it', async t => {
  const h = await fixture(t);
  const child = await h.spawn();
  h.starts[0].complete();
  await waitFor(() => h.starts.length === 2, 'child starts');
  assert.equal(h.runtime.hasSessionWork(h.sessionId), true);
  assert.equal((await h.runtime.cancelSessionAndWait(h.sessionId, { deletionHandle: {} })).reason, 'runtime_lineage_retained');
  h.starts[1].complete();
  await waitFor(() => h.runtime.store.get(child.child_work_id).status === 'completed', 'child finishes');
  await tick();
  assert.equal(h.runtime.hasSessionWork(h.sessionId), false);
  // The busy check is read-only; a refused idle delete keeps the lineage.
  assert.equal(h.runtime.lineageStore.snapshot().root_record_count, 1);
  const { deleteSessionWithQuiescence } = require('../../services/backend/backend-session-delete-lifecycle');
  assert.equal((await deleteSessionWithQuiescence(h.service, h.sessionId, { onlyIfIdle: true,
    expectedUpdatedAt: 'stale' })).deleted, false);
  assert.equal(h.runtime.lineageStore.snapshot().root_record_count, 1);
  assert.equal((await deleteSessionWithQuiescence(h.service, h.sessionId)).deleted, true);
  assert.equal(h.runtime.lineageStore.snapshot().root_record_count, 0);
  assert.equal(h.service.sessionStore.getSession(h.sessionId), null);
  assert.equal(h.runtime.hasSessionWork(child.session_id), false);
  const childSession = h.service.sessionStore.getSession(child.session_id);
  assert.equal((await deleteSessionWithQuiescence(h.service, child.session_id, { onlyIfIdle: true,
    expectedUpdatedAt: childSession.updated_at })).deleted, true);
});

// Row 257 checkpoint 1A: with the unified runtime on, a child is a durable hidden helper session.
test('unified runtime: a child is a helper session that runs only its own turn and stays out of the chat list', async t => {
  const h = await fixture(t);
  h.service.featureFlags.subagent_unified_runtime = true;
  const child = await h.spawn();
  const session = h.service.sessionStore.getSessionSummary(child.session_id);
  assert.equal(session.session_type, 'helper');
  assert.deepEqual(session.helper_meta, { schema_version: 1, helper_id: child.child_work_id,
    parent_session_id: h.sessionId, root_run_id: h.started.root_run_id, depth: 1, specialist_ref: null, promoted_from: null });
  const { listSessions } = require('../../services/backend/backend-sessions');
  const { listHelperSessions } = require('../../services/backend/helper-session-list');
  assert.deepEqual((await listSessions(h.service)).data.map(row => row.id), [h.sessionId]);
  assert.deepEqual((await listHelperSessions(h.service, h.sessionId)).map(row => row.id), [child.session_id]);
  const { assertChatTurnAdmissible } = require('../../services/backend/chat-turn-admission');
  assert.throws(() => assertChatTurnAdmissible(h.service, child.session_id), { code: 'session_type_mismatch' });
  assert.throws(() => assertChatTurnAdmissible(h.service, child.session_id, null, { helperWorkId: h.started.work_id }),
    { code: 'session_type_mismatch' }, 'another work id never opens the helper');
  h.starts[0].complete();
  await waitFor(() => h.starts.length === 2, () => JSON.stringify(h.logs));
  assert.equal(h.starts[1].request.sessionId, child.session_id);
  h.starts[1].complete();
  await waitFor(() => h.runtime.store.get(child.child_work_id).status === 'completed', 'helper completion');
});

test('unified runtime: a hosted or team host never makes a helper session, whatever the flag says', async t => {
  const h = await fixture(t);
  h.service.featureFlags.subagent_unified_runtime = true;
  h.service.hostMode = 'server';
  const child = await h.spawn();
  const session = h.service.sessionStore.getSessionSummary(child.session_id);
  assert.notEqual(session.session_type, 'helper');
  assert.equal(session.helper_meta, undefined);
});

test('unified runtime: deleting the parent chat cancels its running helper and deletes the helper session with it', async t => {
  const h = await fixture(t);
  h.service.featureFlags.subagent_unified_runtime = true;
  const child = await h.spawn();
  h.starts[0].complete();
  await waitFor(() => h.starts.length === 2, 'helper starts');
  const { deleteSessionWithQuiescence } = require('../../services/backend/backend-session-delete-lifecycle');
  assert.equal((await deleteSessionWithQuiescence(h.service, h.sessionId)).deleted, true);
  assert.equal(h.runtime.store.get(child.child_work_id).status, 'cancelled');
  assert.equal(h.service.sessionStore.getSession(h.sessionId), null);
  assert.equal(h.service.sessionStore.getSession(child.session_id), null, 'the helper session went with its parent');
  assert.equal(h.runtime.lineageStore.snapshot().root_record_count, 0);
  const lanes = h.runtime.lanes.snapshot();
  assert.deepEqual([lanes.active_leases, lanes.quarantined], [0, 0]);
  assert.equal(h.starts.length, 2, 'nothing was started again');
});

// Row 257 audit A4 and A3: the checks a queued helper passes again at dispatch, and a failed admission write.
test('a permission change after publication stops the queued child at dispatch with no producer and no held lane', async t => {
  const h = await fixture(t);
  const child = await h.spawn();
  h.service.sessionExecutionAuthority._permissionStore.getSnapshot = () => ({ version: 4, legacy_policies: {}, rules: [] });
  h.starts[0].complete();
  await waitFor(() => h.runtime.store.get(child.child_work_id).status !== 'pending', 'child leaves the queue');
  await tick();
  assert.equal(h.starts.length, 1, 'the drifted child never reaches a producer');
  assert.notEqual(h.runtime.store.get(child.child_work_id).status, 'running');
  const lanes = h.runtime.lanes.snapshot();
  assert.deepEqual([lanes.active_leases, lanes.quarantined], [0, 0]);
});

test('a failed admission write refuses the spawn: no child work, no producer, no extra lease', async t => {
  const h = await fixture(t);
  const before = h.runtime.lanes.snapshot().active_leases;
  const io = h.runtime.store.io = { ...h.runtime.store.io };
  const write = io.writeJsonAtomic;
  io.writeJsonAtomic = () => { throw new Error('disk unavailable'); };
  await assert.rejects(h.spawn());
  io.writeJsonAtomic = write;
  await tick();
  assert.equal(h.starts.length, 1);
  assert.equal(h.runtime.store.listSummaries({}).items.filter(row => row.status === 'pending').length, 0);
  assert.equal(h.runtime.lanes.snapshot().active_leases, before);
});
