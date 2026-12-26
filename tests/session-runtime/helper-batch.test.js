'use strict';
// new-test-file: new surface (helper_batch operation); child-publication.test.js is at 584 lines

const assert = require('node:assert/strict');
const test = require('node:test');
const { waitFor } = require('../helpers/session-runtime-chat-adapter-harness');
const { fixture } = require('../helpers/session-runtime-children-fixture');

const spawnParams = (patch = {}) => ({ action: 'spawn', call_id: 'delegate_1', ordinal: 1, count: 1,
  task: 'Read the project', ...patch });

test('ordinary turn spawns a helper through helper_batch', async t => {
  const h = await fixture(t, { turn: true });
  const parent = h.runtime.store.get(h.started.work_id);
  assert.equal(parent.input.kind, 'immediate_chat');
  assert.equal(h.runtime.lineageStore.snapshot().root_record_count, 0, 'no lineage before the first spawn');
  // A provider's combined call id is accepted as the sidecar sends it.
  const result = await h.batch(spawnParams({ call_id: 'call_1|fc_2', title: 'Survey the code' }));
  const { turnRootId } = require('../../services/session-runtime/helper-root');
  const rootId = turnRootId(parent);
  assert.equal(result.status, 'ok', JSON.stringify(result));
  const receipt = result.helper_batch;
  assert.deepEqual(Object.keys(receipt).sort(), ['child_work_id', 'session_id', 'turn_id']);
  const child = h.runtime.store.get(receipt.child_work_id);
  assert.equal(child.input.kind, 'child_chat');
  assert.equal(child.input.child_run.schema_version, 2);
  assert.equal(child.input.child_run.root_kind, 'turn');
  assert.equal(child.input.child_run.root_run_id, rootId);
  const session = h.service.sessionStore.getSessionSummary(receipt.session_id);
  assert.equal(session.session_type, 'helper');
  assert.equal(session.helper_meta.parent_session_id, h.sessionId);
  assert.equal(session.title, 'Survey the code');
  assert.deepEqual(child.input.request.runtimeHelper, { schema_version: 1,
    parent_request_id: parent.attempt.stream_id, parent_session_id: h.sessionId, tool_call_id: 'call_1|fc_2',
    ordinal: 1, count: 1, title: 'Survey the code' });
  assert.equal(h.runtime.lineageStore.get(rootId).children.length, 1);
  assert.equal(h.runtime.budgetStore.rootIds.has(rootId), false, 'a turn root has no budget');
  assert.equal(h.runtime.budgetStore.snapshot().root_record_count, 0);
});

const tick = () => new Promise(resolve => setImmediate(resolve));
const { createSessionMailStore } = require('../../services/backend/session-mail-store');
const { makeInbox } = require('../helpers/session-mail-fixtures');
const { RUNTIME_ERROR_CODES, TOOL_ERROR_CODES } = require('../../services/backend/error-codes');

function reply(h, receipt, content) {
  h.service.sessionStore.appendMessage(receipt.session_id, { id: `reply_${receipt.child_work_id}`, role: 'assistant',
    kind: 'message', turn_id: receipt.turn_id, content, timestamp: new Date().toISOString() });
}
const startOf = (h, receipt) => h.starts.find(entry => entry.request.sessionId === receipt.session_id);
// The parent's first model call ends before its delegate call runs: its inference slot is free again.
function modelCallDone(entry, operationId = 'parent_inference') {
  const inference = entry.request.runtimeOperationGateway.inference;
  const base = { schema_version: 1, api_version: '2026-10-15', kind: 'inference', operation_id: operationId,
    request_id: inference.requestId, session_id: entry.request.sessionId, authority_revision: inference.authorityRevision };
  assert.equal(inference.handle({ ...base, phase: 'admit', engine_type: 'mock' }).status, 'granted');
  assert.equal(inference.handle({ ...base, phase: 'settle', status: 'succeeded', cleanup: 'confirmed',
    consumption: 'unknown', charge_consumption: true }).status, 'settled');
}
async function turnFixture(t) {
  const h = await fixture(t, { turn: true });
  modelCallDone(h.starts[0]);
  return h;
}
async function spawnRunning(h, patch = {}) {
  const result = await h.batch(spawnParams(patch));
  assert.equal(result.status, 'ok', JSON.stringify(result));
  await waitFor(() => startOf(h, result.helper_batch), () => JSON.stringify(h.logs));
  // Model calls stay serialized: the helper's first one ends before the next turn can take the model.
  modelCallDone(startOf(h, result.helper_batch), `helper_inference_${patch.ordinal || 1}`);
  return result.helper_batch;
}
const wait = (h, ids, timeout = 0) => h.batch({ action: 'wait', child_work_ids: ids, timeout_ms: timeout });

test('flag off: an ordinary turn has no child capability and helper_batch is refused', async t => {
  const { helperBatchUnavailable } = require('../../services/session-runtime/helper-batch');
  const h = await fixture(t, { turn: true, unified: false });
  assert.equal(h.starts[0].request.runtimeOperationGateway.children, null);
  const refused = helperBatchUnavailable({ kind: 'helper_batch', operation_id: 'op_1', action: 'spawn' });
  assert.deepEqual(refused, { schema_version: 1, status: 'rejected', operation_id: 'op_1',
    error: { code: TOOL_ERROR_CODES.POLICY_DENIED, reason: 'runtime_child_capability_required',
      message: refused.error.message } });
  assert.equal(h.runtime.lineageStore.snapshot().root_record_count, 0);
});

test('a hosted host refuses helper_batch even on a bound turn', async t => {
  const h = await fixture(t, { turn: true });
  h.service.hostMode = 'server';
  const refused = await h.batch(spawnParams());
  assert.equal(refused.error.reason, 'runtime_child_capability_required');
  assert.equal(h.runtime.lineageStore.snapshot().root_record_count, 0);
});

test('one-slot lane: the helper runs beside its parent while an unrelated chat still waits', async t => {
  const h = await turnFixture(t);
  assert.equal(h.runtime.lanes.snapshot().configured.local.runnable_turns, 1);
  const receipt = await spawnRunning(h);
  assert.equal(h.runtime.store.get(h.started.work_id).status, 'running', 'the parent is still running');
  assert.equal(h.runtime.store.get(receipt.child_work_id).status, 'running');
  const other = h.service.sessionStore.createSession({ title: 'Unrelated' }).id;
  const unrelated = await h.runtime.submit({ sessionId: other, prompt: 'hello' }, { idempotencyKey: 'other_1' });
  await tick();
  await tick();
  assert.equal(h.runtime.store.get(unrelated.work_id).status, 'pending');
  // Both model calls are settled, so only the turn lane holds it back (projected as model_busy).
  assert.equal(h.runtime.lanes.snapshot().lanes[0].inference_requests, 0);
  assert.equal(h.runtime.scheduler.admissionWait(unrelated.work_id)?.blocking_session_id, h.sessionId);
  assert.equal(h.runtime.lanes.tryAcquireTurn({ sessionId: other, route: h.starts[0].request.runtimeRoute }).reason,
    'lane_capacity');
  assert.equal(h.starts.length, 2);
  // A helper starts no helper: its gateway has no child capability, and its call would be refused.
  assert.equal(startOf(h, receipt).request.runtimeOperationGateway.children, null);
  assert.equal(startOf(h, receipt).request.runtimeOperationGateway.inference.budget, null);
});

test('wait reports queued or running, then settles with the helper text, and a long-poll wakes on completion', async t => {
  const h = await turnFixture(t);
  const receipt = await spawnRunning(h);
  const now = await wait(h, [receipt.child_work_id]);
  assert.equal(now.status, 'ok');
  assert.deepEqual(now.helper_batch.children, [{ child_work_id: receipt.child_work_id, state: 'running', status: null,
    result: '', truncated: false, terminal_reason: null, guidance_received: 0, partial: false, failure: null }]);
  const started = Date.now();
  const polling = wait(h, [receipt.child_work_id], 20000);
  await tick();
  const conflict = await wait(h, [receipt.child_work_id], 1000);
  assert.equal(conflict.error.reason, 'helper_batch_wait_conflict');
  assert.equal(conflict.error.code, RUNTIME_ERROR_CODES.INVALID_REQUEST);
  reply(h, receipt, 'The project has three modules.');
  startOf(h, receipt).complete();
  const settled = await polling;
  assert.ok(Date.now() - started < 5000, 'the wait woke on completion, not on its timeout');
  assert.deepEqual(settled.helper_batch.children, [{ child_work_id: receipt.child_work_id, state: 'settled',
    status: 'completed', result: 'The project has three modules.', truncated: false, terminal_reason: null,
    guidance_received: 0, partial: false, failure: null }]);
  assert.deepEqual((await wait(h, [receipt.child_work_id])).helper_batch, settled.helper_batch);
});

test('stopping one of two helpers reports owner_stopped while the sibling completes with its text', async t => {
  const h = await turnFixture(t);
  const first = await spawnRunning(h, { count: 2 });
  const second = await spawnRunning(h, { ordinal: 2, count: 2, task: 'Read the tests' });
  const polling = wait(h, [first.child_work_id, second.child_work_id], 20000);
  await tick();
  // The owner's Stop reaches Electron as the sidecar's cancel for that one helper.
  const stop = await h.batch({ action: 'cancel', child_work_ids: [first.child_work_id], reason: 'owner_stopped' });
  assert.equal(stop.status, 'ok', JSON.stringify(stop));
  // The wait answers at the first settlement; the sibling is still running.
  const early = await polling;
  assert.equal(early.status, 'ok', JSON.stringify(early));
  const [stopped, running] = early.helper_batch.children;
  assert.deepEqual([stopped.state, stopped.status, stopped.terminal_reason], ['settled', 'cancelled', 'owner_stopped']);
  assert.equal(running.state, 'running');
  const rest = wait(h, [second.child_work_id], 20000);
  await tick();
  reply(h, second, 'Tests pass.');
  startOf(h, second).complete();
  const [done] = (await rest).helper_batch.children;
  assert.deepEqual([done.status, done.result, done.terminal_reason], ['completed', 'Tests pass.', null]);
});

test('cancelling the parent cancels its live helpers; a parent that completes takes its live helper with it', async t => {
  const h = await turnFixture(t);
  const receipt = await spawnRunning(h);
  const parent = h.runtime.store.get(h.started.work_id);
  const cancelled = h.runtime.cancel(parent.work_id, { expectedRevision: parent.revision });
  assert.equal(cancelled.descendant_count, 1);
  await cancelled.settlement;
  assert.equal(h.runtime.store.get(receipt.child_work_id).status, 'cancelled');
  await waitFor(() => h.runtime.lanes.snapshot().active_leases === 0, 'lanes drain');

  const next = await turnFixture(t);
  const live = await spawnRunning(next);
  next.starts[0].complete();
  await waitFor(() => next.runtime.store.get(live.child_work_id).status === 'cancelled', () => JSON.stringify(next.logs));
  assert.equal(next.runtime.store.get(next.started.work_id).status, 'completed');
  assert.equal(next.runtime.store.get(live.child_work_id).control_request.reason, 'parent_cancelled');
  await waitFor(() => next.runtime.lanes.snapshot().active_leases === 0, 'lanes drain');
});

test('refusals: closed and unknown options, a changed task, and another parent\'s helper in wait or cancel', async t => {
  const h = await turnFixture(t);
  const children = h.starts[0].request.runtimeOperationGateway.children;
  const options = extra => ({ schema_version: 2, batch: { call_id: 'delegate_x', ordinal: 1, count: 1 }, ...extra });
  await assert.rejects(children.spawn({ task: 'Read', options: options({ tool_subset: ['read'] }) }, 'call_a'),
    { code: 'runtime_child_option_unavailable' });
  await assert.rejects(children.spawn({ task: 'Read', options: options({ colour: 'red' }) }, 'call_b'),
    { code: 'runtime_child_arguments_invalid' });
  const invalid = await h.batch({ ...spawnParams(), extra: true });
  assert.deepEqual([invalid.error.reason, invalid.error.code], ['helper_batch_invalid', RUNTIME_ERROR_CODES.INVALID_REQUEST]);
  assert.equal((await h.batch(spawnParams({ ordinal: 4, count: 4 }))).error.reason, 'helper_batch_invalid');
  assert.equal((await h.batch(spawnParams({ title: 'Two\nlines' }))).error.reason, 'runtime_child_arguments_invalid');
  const first = await h.batch(spawnParams());
  await waitFor(() => startOf(h, first.helper_batch), () => JSON.stringify(h.logs));
  modelCallDone(startOf(h, first.helper_batch), 'helper_inference');
  assert.deepEqual(await h.batch(spawnParams()), first, 'a repeated spawn returns the same receipt');
  const changed = await h.batch(spawnParams({ task: 'Something else' }));
  assert.equal(changed.error.reason, 'lineage_spawn_conflict');
  // A second ordinary turn in another chat, with its own helper.
  h.runtime.lanes.limits.local.runnable_turns = 2;
  const otherSession = h.service.sessionStore.createSession({ title: 'Other parent' }).id;
  await h.runtime.submit({ sessionId: otherSession, prompt: 'Look' }, { idempotencyKey: 'turn_2' });
  await waitFor(() => h.starts.some(entry => entry.request.sessionId === otherSession), () => JSON.stringify(h.logs));
  const otherParent = h.starts.find(entry => entry.request.sessionId === otherSession);
  const foreign = (await h.batch(spawnParams(), otherParent)).helper_batch;
  for (const refused of [await wait(h, [first.helper_batch.child_work_id, foreign.child_work_id]),
    await h.batch({ action: 'cancel', child_work_ids: [foreign.child_work_id], reason: 'deadline_exceeded' })]) {
    assert.deepEqual([refused.status, refused.error.reason], ['rejected', 'runtime_child_result_unavailable']);
  }
  assert.notEqual(h.runtime.store.get(foreign.child_work_id).status, 'cancelled');
});

test('cancel with deadline_exceeded stops a running helper and the wait reports that reason', async t => {
  const h = await turnFixture(t);
  const receipt = await spawnRunning(h);
  const cancelled = await h.batch({ action: 'cancel', child_work_ids: [receipt.child_work_id], reason: 'deadline_exceeded' });
  assert.deepEqual(cancelled.helper_batch, { children: [{ child_work_id: receipt.child_work_id, cancelled: true }] });
  const result = await wait(h, [receipt.child_work_id], 20000);
  assert.deepEqual(result.helper_batch.children.map(child => [child.status, child.terminal_reason]),
    [['cancelled', 'deadline_exceeded']]);
  const again = await h.batch({ action: 'cancel', child_work_ids: [receipt.child_work_id], reason: 'parent_cancelled' });
  assert.deepEqual(again.helper_batch.children, [{ child_work_id: receipt.child_work_id, cancelled: false }]);
});

test('chat.send fields: a parenting turn offers helper_batch and a helper request names its parent call', () => {
  const { applyRuntimeChildSendFields } = require('../../services/session-runtime/child-capabilities');
  const send = gateway => {
    const params = { execution_context: {} };
    applyRuntimeChildSendFields(params, null, gateway, null, false);
    return params;
  };
  assert.equal(send({ children: { batch: () => {} }, helper: null }).runtime_helpers_enabled, true);
  const helper = { schema_version: 1, parent_request_id: 'req', parent_session_id: 's', tool_call_id: 'c', ordinal: 1, count: 1, title: null };
  assert.deepEqual(send({ children: null, helper }), { execution_context: {}, runtime_helper: helper,
    tool_preferences: { disabled_tools: ['delegate'] } });
  assert.deepEqual(send({ children: null, helper: null }), { execution_context: {} });
  assert.deepEqual(send(null), { execution_context: {} });
});

// Row 257 checkpoint 1C: background launch and promotion. The report itself is delivered by the
// terminal-report code (tests/session-report-*.test.js); here the fixture's turns end without it.
function withReports(h) {
  h.service.chatMessages = { convertReport: async () => ({ ok: true }), notify() {} };
  return h;
}
const reportSlots = (h, receipt) => h.service.sessionStore.getSession(receipt.session_id).session_mail?.report_reservations || [];
const DETACHED = id => ({ child_work_id: id, state: 'detached', status: null, result: '', truncated: false, terminal_reason: null,
  guidance_received: 0, partial: false, failure: null });

test('a background helper reports by mail, waits for the lane, and outlives its parent turn', async t => {
  const h = withReports(await turnFixture(t));
  const result = await h.batch(spawnParams({ background: true }));
  assert.equal(result.status, 'ok', JSON.stringify(result));
  const receipt = result.helper_batch;
  const id = receipt.child_work_id;
  const [slot] = reportSlots(h, receipt);
  assert.deepEqual([slot.turn_id, slot.parent_session_id], [receipt.turn_id, h.sessionId]);
  // On a one-slot lane it does not run beside its parent: the attached slot is for foreground helpers.
  await tick();
  await tick();
  assert.equal(h.runtime.store.get(id).status, 'pending');
  assert.equal(h.starts.length, 1);
  // A long wait answers at once, without the helper's text, and the parent's deadline no longer owns it.
  assert.deepEqual((await wait(h, [id], 20000)).helper_batch.children, [DETACHED(id)]);
  const cancel = await h.batch({ action: 'cancel', child_work_ids: [id], reason: 'deadline_exceeded' });
  assert.deepEqual(cancel.helper_batch.children, [{ child_work_id: id, cancelled: false }]);
  h.starts[0].complete();
  await waitFor(() => startOf(h, receipt), () => JSON.stringify(h.logs));
  assert.equal(h.runtime.store.get(h.started.work_id).status, 'completed');
  assert.equal(h.runtime.store.get(id).status, 'running');
  // Its grant still holds under a finished parent, and its requests are background work of the parent chat.
  modelCallDone(startOf(h, receipt), 'helper_inference_background');
  const child = h.runtime.store.get(id);
  assert.deepEqual(h.runtime.backgroundClass(child), { group: `${child.project_id}|${h.sessionId}`, wake: false });
  assert.equal(h.runtime.backgroundClass(h.runtime.store.get(h.started.work_id)), null);
  assert.equal((await h.batch({ ...spawnParams({ call_id: 'delegate_2' }), background: false })).error.reason, 'helper_batch_invalid');
});

test('promotion detaches a running helper in place: same attempt, the wait answers detached, parent Stop spares it', async t => {
  const h = withReports(await turnFixture(t));
  const receipt = await spawnRunning(h);
  const id = receipt.child_work_id;
  const before = h.runtime.store.get(id);
  const polling = wait(h, [id], 20000);
  await tick();
  assert.deepEqual(h.runtime.children.detach(id), { status: 'detached', changed: true });
  assert.deepEqual((await polling).helper_batch.children, [DETACHED(id)]);
  const after = h.runtime.store.get(id);
  assert.deepEqual([after.status, after.revision, after.attempt], ['running', before.revision, before.attempt]);
  assert.equal(h.starts.length, 2, 'nothing was relaunched');
  assert.equal(reportSlots(h, receipt).length, 1);
  assert.deepEqual(h.runtime.children.detach(id), { status: 'detached', changed: false });
  // The owner stops the parent turn after the commit: the helper keeps running under its own grant.
  const parent = h.runtime.store.get(h.started.work_id);
  const stopped = h.runtime.cancel(parent.work_id, { expectedRevision: parent.revision });
  await stopped.settlement;
  await waitFor(() => h.runtime.store.get(parent.work_id).status === 'cancelled', () => JSON.stringify(h.logs));
  assert.equal(h.runtime.store.get(id).status, 'running');
  modelCallDone(startOf(h, receipt), 'helper_inference_after_parent_stop');
  // Its own Stop still works, and a finished detached helper never hands its text to a wait.
  h.runtime.cancel(id, { reason: 'owner_stopped' });
  await waitFor(() => h.runtime.store.get(id).status === 'cancelled', () => JSON.stringify(h.logs));
  assert.equal(h.runtime.children.isDetached(h.runtime.store.get(id)), true);
  await waitFor(() => h.runtime.lanes.snapshot().active_leases === 0, 'lanes drain');
});

test('a promoted helper ignores the parent\'s interrupt but not the owner\'s Stop sent through the call', async t => {
  const h = withReports(await turnFixture(t));
  const receipt = await spawnRunning(h);
  const id = receipt.child_work_id;
  assert.equal(h.runtime.children.detach(id).status, 'detached');
  const cancel = reason => h.batch({ action: 'cancel', child_work_ids: [id], reason });
  assert.deepEqual((await cancel('parent_cancelled')).helper_batch.children, [{ child_work_id: id, cancelled: false }]);
  assert.deepEqual((await cancel('owner_stopped')).helper_batch.children, [{ child_work_id: id, cancelled: true }]);
  await waitFor(() => h.runtime.store.get(id).status === 'cancelled', () => JSON.stringify(h.logs));
});

test('deleting the chat stops its detached helpers, so the deletion is not refused', async t => {
  const h = withReports(await turnFixture(t));
  const receipt = await spawnRunning(h);
  const id = receipt.child_work_id;
  assert.equal(h.runtime.children.detach(id).status, 'detached');
  // The parent turn ends first: only the helper is left running, outside the turn's subtree.
  h.starts[0].complete();
  await waitFor(() => h.runtime.store.get(h.started.work_id).status === 'completed', () => JSON.stringify(h.logs));
  assert.equal(h.runtime.store.get(id).status, 'running');
  const deleted = await h.runtime.cancelSessionAndWait(h.sessionId, { reason: 'session_deleted', timeoutMs: 2000,
    deletionHandle: {}, cascade: true });
  assert.equal(deleted.ok, true, JSON.stringify(deleted));
  assert.equal(h.runtime.store.get(id).status, 'cancelled');
});

test('promotion refusals, and a parent Stop before the commit takes the helper with it', async t => {
  const h = await turnFixture(t);
  const receipt = await spawnRunning(h);
  const id = receipt.child_work_id;
  assert.deepEqual(h.runtime.children.detach('childwork_unknown'), { status: 'rejected', reason: 'not_found' });
  assert.deepEqual(h.runtime.children.detach(h.started.work_id), { status: 'rejected', reason: 'not_found' });
  // The background switch off: no route into the background, and nothing is written.
  h.service.featureFlags.subagent_background = false;
  assert.deepEqual(h.runtime.children.detach(id), { status: 'rejected', reason: 'disabled' });
  assert.equal(h.runtime.children.isDetached(h.runtime.store.get(id)), false);
  h.service.featureFlags.subagent_background = true;
  // No service can deliver a report: nothing is written and the helper stays in the foreground.
  assert.deepEqual(h.runtime.children.detach(id), { status: 'rejected', reason: 'unavailable' });
  assert.equal(reportSlots(h, receipt).length, 0);
  assert.equal((await wait(h, [id])).helper_batch.children[0].state, 'running');
  const refused = await h.batch(spawnParams({ call_id: 'delegate_bg', background: true }));
  assert.equal(refused.status, 'rejected', JSON.stringify(refused));
  withReports(h);
  const parent = h.runtime.store.get(h.started.work_id);
  const stopped = h.runtime.cancel(parent.work_id, { expectedRevision: parent.revision });
  assert.deepEqual(h.runtime.children.detach(id), { status: 'rejected', reason: 'already_settled' });
  await stopped.settlement;
  await waitFor(() => h.runtime.store.get(id).status === 'cancelled', () => JSON.stringify(h.logs));
  assert.equal(reportSlots(h, receipt).length, 0);
  // The durable fact is the slot or, once the turn ended, the report it became.
  const { owesHelperReport } = require('../../services/backend/runtime-helper-report');
  const store = mail => ({ peekSession: () => ({ session_mail: mail }) });
  assert.equal(owesHelperReport(store({ report_reservations: [{ turn_id: 't1' }] }), 's', 't1'), true);
  assert.equal(owesHelperReport(store({ outbox: [{ envelope: { kind: 'terminal_report', source_turn_id: 't1' } }] }), 's', 't1'), true);
  assert.equal(owesHelperReport(store({ outbox: [{ envelope: { kind: 'agent_message', source_turn_id: 't1' } }] }), 's', 't1'), false);
  assert.equal(owesHelperReport(store({ report_reservations: [{ turn_id: 't2' }] }), 's', 't1'), false);
});

test('row 257 1D: a settled helper\'s row counts the owner messages its own turn read', async t => {
  const h = await turnFixture(t);
  const receipt = await spawnRunning(h);
  const included = (n, source) => {
    const row = makeInbox(n, {}, { source: { session_id: source }, destination: { session_id: receipt.session_id } });
    return { ...row, context: { state: 'included', turn_id: 'turn_h', snapshot_id: '00000000-0000-4000-8000-000000000009',
      included_at: new Date().toISOString(), canonical_message_id: `ctx_${row.envelope.message_id}` } };
  };
  const written = createSessionMailStore(h.service.sessionStore).mutate(receipt.session_id, ({ mail }) => ({
    mail: { ...mail, next_receive_sequence: 4, inbox: [included(1, h.sessionId), included(2, 'sess_someone_else'), makeInbox(3, {},
      { source: { session_id: h.sessionId }, destination: { session_id: receipt.session_id } })] } }));
  assert.equal(written.ok, true, JSON.stringify(written));
  reply(h, receipt, 'Done.');
  startOf(h, receipt).complete();
  const settled = await wait(h, [receipt.child_work_id], 20000);
  assert.equal(settled.helper_batch.children[0].guidance_received, 1);
});

test('row 257 1D: a helper\'s finished work tells subagent control, which settles the owner messages it never read', async t => {
  const h = await turnFixture(t);
  const ended = [];
  h.service.subagentControl = { noteHelperEnded: (sessionId) => ended.push(sessionId) };
  const receipt = await spawnRunning(h);
  assert.deepEqual(ended, []);
  reply(h, receipt, 'Done.');
  startOf(h, receipt).complete();
  await waitFor(() => ended.includes(receipt.session_id), () => JSON.stringify(ended));
  assert.ok(ended.every((id) => id === receipt.session_id), 'only the helper, never its parent chat');
});

test('row 257 1E: the primary chat\'s automatic turns do not take the priority slot', async t => {
  const { APPLICATION_TURN_WAKE } = require('../../services/backend/application-turns');
  const h = await turnFixture(t);
  const store = h.service.sessionStore;
  const peek = store.peekSessionSummary?.bind(store);
  store.peekSessionSummary = id => ({ ...(peek ? peek(id) : store.getSessionSummary(id)), session_role: 'primary' });
  const turn = h.runtime.store.get(h.started.work_id);
  assert.equal(h.runtime.scheduler.isPriorityTurn(turn), true, 'an owner turn of the primary chat');
  const wake = { ...turn, input: { ...turn.input, request: { ...turn.input.request, applicationTurn: APPLICATION_TURN_WAKE } } };
  assert.equal(h.runtime.scheduler.isPriorityTurn(wake), false, 'its wake turn queues like background work');
});

test('row 257 1F: the lane counts a chat spawned from the first pick, and its helpers, as the same task', () => {
  const { sameTaskOf } = require('../../services/session-runtime/composition');
  const summaries = {
    first: { id: 'first' },
    spawned: { id: 'spawned', spawned_from: { parent_session_id: 'first' } },
    helper: { id: 'helper', session_type: 'helper', helper_meta: { parent_session_id: 'first' } },
    other_helper: { id: 'other_helper', session_type: 'helper', helper_meta: { parent_session_id: 'other' } },
    other: { id: 'other' },
  };
  const sameTask = sameTaskOf((id) => summaries[id] || null);
  assert.deepEqual(['spawned', 'helper', 'other_helper', 'other', 'missing'].map((id) => sameTask('first', id)),
    [true, true, false, false, false]);
});

// Row 257 checkpoint 1F: background kill switch, a helper's own model and effort, and `partial`.
const sendFields = gateway => {
  const { applyRuntimeChildSendFields } = require('../../services/session-runtime/child-capabilities');
  const params = { execution_context: {} };
  applyRuntimeChildSendFields(params, null, gateway, null, false);
  return params;
};

test('row 257 1F: runtime_helpers_background rides with runtime_helpers_enabled only while background helpers are on', async t => {
  const batch = () => {};
  assert.equal(sendFields({ children: { batch, background: true }, helper: null }).runtime_helpers_background, true);
  assert.equal(sendFields({ children: { batch, background: false }, helper: null }).runtime_helpers_enabled, true);
  for (const gateway of [{ children: { batch, background: false }, helper: null }, { children: { batch }, helper: null },
    { children: null, helper: null }]) assert.equal('runtime_helpers_background' in sendFields(gateway), false);
  const unavailable = { children: { batch: null, background: true }, helper: null };
  assert.equal('runtime_helpers_background' in sendFields(unavailable), false, 'never without runtime_helpers_enabled');
  const on = await fixture(t, { turn: true });
  assert.equal(on.starts[0].request.runtimeOperationGateway.children.background, true);
  const off = await fixture(t, { turn: true, background: false });
  assert.equal(off.starts[0].request.runtimeOperationGateway.children.background, false);
});

test('row 257 1F: with the background switch off a spawn that asks for the background is refused', async t => {
  const off = await fixture(t, { turn: true, background: false });
  modelCallDone(off.starts[0]);
  assert.equal((await off.batch(spawnParams({ background: true }))).error.reason, 'helper_batch_invalid');
  assert.notEqual((await off.batch(spawnParams({ call_id: 'delegate_2' }))).status, 'rejected', 'a foreground spawn never needed it');
  const h = await turnFixture(t);
  h.service.featureFlags.subagent_background = false; // a flip mid-turn: the turn keeps what the sidecar was told
  const mid = await h.batch(spawnParams({ background: true }));
  assert.equal(mid.status, 'rejected', 'no report service in this fixture');
  assert.notEqual(mid.error?.reason, 'helper_batch_invalid');
});

test('row 257 1F: a spawn carries its own model and effort to the helper\'s request, else the parent\'s', async t => {
  const h = await fixture(t, { turn: true, model: 'parent-model' });
  modelCallDone(h.starts[0]);
  const parent = h.runtime.store.get(h.started.work_id);
  assert.equal(parent.input.request.runtimePreferredModel, 'parent-model');
  const same = await h.batch(spawnParams({ call_id: 'delegate_a', model: 'parent-model', effort: 'xhigh' }));
  assert.equal(same.status, 'ok', JSON.stringify(same));
  const request = h.runtime.store.get(same.helper_batch.child_work_id).input.request;
  assert.deepEqual([request.runtimePreferredModel, request.normalizedPreferences.reasoning_effort], ['parent-model', 'xhigh']);
  const plain = await h.batch(spawnParams({ call_id: 'delegate_b' }));
  const inherited = h.runtime.store.get(plain.helper_batch.child_work_id).input.request;
  assert.deepEqual([inherited.runtimePreferredModel, inherited.normalizedPreferences.reasoning_effort],
    ['parent-model', parent.input.request.normalizedPreferences.reasoning_effort]);
  // 'default' (the provider's own effort) is named, so the helper does not run at the parent's explicit effort.
  const automatic = await h.batch(spawnParams({ call_id: 'delegate_c', effort: 'default' }));
  assert.equal(automatic.status, 'ok', JSON.stringify(automatic));
  assert.equal(h.runtime.store.get(automatic.helper_batch.child_work_id).input.request.normalizedPreferences.reasoning_effort, 'default');
});

test('row 257 1F: a local parent route refuses a helper model other than its own', async t => {
  const h = await fixture(t, { turn: true, model: 'parent-model' });
  modelCallDone(h.starts[0]);
  const refused = await h.batch(spawnParams({ model: 'other-model' }));
  assert.deepEqual([refused.status, refused.error.reason, refused.error.code],
    ['rejected', 'runtime_child_option_unavailable', RUNTIME_ERROR_CODES.INVALID_REQUEST]);
  assert.equal(h.runtime.lineageStore.snapshot().root_record_count, 0, 'refused before any lineage or session');
  const bare = await fixture(t, { turn: true });
  assert.equal((await bare.batch(spawnParams({ model: 'any-model' }))).error.reason, 'runtime_child_option_unavailable');
});

test('row 257 1F: a cloud parent route lets a helper carry another model of the same engine', () => {
  const { childRequest, assertHelperOptions } = require('../../services/backend/runtime-child-publication');
  const parent = { route: { engine_type: 'chatgpt', resource_class: 'cloud' },
    request: { runtimePreferredModel: 'gpt-parent', normalizedPreferences: { reasoning_effort: 'low', plan_mode: false },
      toolPreferences: null } };
  const work = { session_id: 's1', attempt: { stream_id: 'req_1' } };
  const batch = { call_id: 'delegate_1', ordinal: 1, count: 1 };
  assert.doesNotThrow(() => assertHelperOptions(parent, { batch, model: 'gpt-helper' }));
  const own = childRequest(parent, { session_id: 'c1' }, 'Task', work, { batch, model: 'gpt-helper', effort: 'max' });
  assert.deepEqual([own.runtimePreferredEngineType, own.runtimePreferredModel, own.normalizedPreferences.reasoning_effort,
    own.normalizedPreferences.plan_mode], ['chatgpt', 'gpt-helper', 'max', false]);
  const inherited = childRequest(parent, { session_id: 'c1' }, 'Task', work, { batch });
  assert.deepEqual([inherited.runtimePreferredModel, inherited.normalizedPreferences.reasoning_effort], ['gpt-parent', 'low']);
  assert.equal(parent.request.normalizedPreferences.reasoning_effort, 'low', 'the parent\'s own preferences are untouched');
  const local = { ...parent, route: { engine_type: 'ollama', resource_class: 'local' } };
  assert.throws(() => assertHelperOptions(local, { batch, model: 'gpt-helper' }), { code: 'runtime_child_option_unavailable' });
  assert.doesNotThrow(() => assertHelperOptions(local, { batch, model: 'gpt-parent', effort: 'high' }));
});

test('row 257 1F: model and effort are validated exactly, and the other options stay closed', async t => {
  const h = await turnFixture(t);
  const bad = [{ model: '' }, { model: 'm'.repeat(201) }, { model: 'two words' }, { model: 'semi;colon' }, { model: 7 }, { model: null },
    { effort: 'extreme' }, { effort: '' }, { effort: 'High' }, { effort: 3 }, { effort: null }];
  for (const [index, patch] of bad.entries()) {
    const refused = await h.batch(spawnParams({ call_id: `delegate_bad_${index}`, ...patch }));
    assert.equal(refused.error?.reason, 'helper_batch_invalid', JSON.stringify(patch));
  }
  const children = h.starts[0].request.runtimeOperationGateway.children;
  const options = extra => ({ schema_version: 2, batch: { call_id: 'delegate_x', ordinal: 1, count: 1 }, ...extra });
  for (const [index, patch] of [{ model: 'two words' }, { effort: 'extreme' }, { model: 7 }].entries()) {
    await assert.rejects(children.spawn({ task: 'Read', options: options(patch) }, `call_bad_${index}`),
      { code: 'runtime_child_arguments_invalid' });
  }
  for (const key of ['tool_subset']) {
    await assert.rejects(children.spawn({ task: 'Read', options: options({ [key]: 'x' }) }, `call_${key}`),
      { code: 'runtime_child_option_unavailable' });
  }
  for (const effort of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
    const ok = await h.batch(spawnParams({ call_id: `delegate_${effort}`, effort }));
    assert.equal(ok.status, 'ok', `${effort}: ${JSON.stringify(ok)}`);
  }
});

test('row 257 1F: a settled helper is partial only when it completed on a resumable stop', async t => {
  const h = await turnFixture(t);
  const stopped = await spawnRunning(h, { count: 3 });
  const finished = await spawnRunning(h, { ordinal: 2, count: 3, task: 'Read the tests' });
  const failed = await spawnRunning(h, { ordinal: 3, count: 3, task: 'Read the docs' });
  const ids = [stopped, finished, failed].map(receipt => receipt.child_work_id);
  const live = await wait(h, ids);
  assert.deepEqual(live.helper_batch.children.map(child => [child.state, child.partial]),
    [['running', false], ['running', false], ['running', false]]);
  h.service.sessionStore.appendMessage(stopped.session_id, { id: 'reply_stopped', role: 'assistant', kind: 'message',
    turn_id: stopped.turn_id, content: 'PARTIAL: read half.', resumable_stop: 'max_iterations', timestamp: new Date().toISOString() });
  startOf(h, stopped).complete();
  reply(h, finished, 'All read.');
  startOf(h, finished).complete();
  h.service.sessionStore.appendMessage(failed.session_id, { id: 'reply_failed', role: 'assistant', kind: 'message',
    turn_id: failed.turn_id, content: 'Cut off.', resumable_stop: 'max_iterations', timestamp: new Date().toISOString() });
  startOf(h, failed).complete('failed');
  await waitFor(() => ids.every(id => h.runtime.store.get(id).status !== 'running'), () => JSON.stringify(h.logs));
  const done = (await wait(h, ids)).helper_batch.children;
  assert.deepEqual(done.map(child => [child.status, child.partial]), [['completed', true], ['completed', false], ['failed', false]]);
  assert.ok(done.every(child => typeof child.partial === 'boolean'));
  assert.deepEqual(done.map(child => child.failure), [null, null, null], 'a failed helper that saved no error row has none');
});

test('row 257 panel: a wait returns the final report only, its PARTIAL line, and why a helper failed', async t => {
  const h = await turnFixture(t);
  const noted = await spawnRunning(h, { count: 3 });
  const short = await spawnRunning(h, { ordinal: 2, count: 3, task: 'Read the tests' });
  const broken = await spawnRunning(h, { ordinal: 3, count: 3, task: 'Read the docs' });
  const row = (receipt, id, patch) => h.service.sessionStore.appendMessage(receipt.session_id, { id: `${id}_${receipt.child_work_id}`,
    role: 'assistant', kind: 'message', turn_id: receipt.turn_id, content: '', timestamp: new Date().toISOString(), ...patch });
  row(noted, 'note', { content: 'Looking at the files.' });
  row(noted, 'call', { tool_call: { call_id: 'c1', tool_name: 'read_file' } });
  row(noted, 'final', { content: 'Three modules.' });
  row(short, 'final', { content: '**PARTIAL:** read half.' });
  row(broken, 'error', { content: 'Reading.', stream_error: 'upstream said zzz-raw (CMP-AI-0005)', error_code: 'CMP-AI-0005' });
  startOf(h, noted).complete();
  startOf(h, short).complete();
  startOf(h, broken).complete('failed');
  const ids = [noted, short, broken].map(receipt => receipt.child_work_id);
  await waitFor(() => ids.every(id => h.runtime.store.get(id).status !== 'running'), () => JSON.stringify(h.logs));
  const done = (await wait(h, ids)).helper_batch.children;
  assert.deepEqual(done.map(child => [child.result, child.partial]),
    [['Three modules.', false], ['**PARTIAL:** read half.', true], ['Reading.', false]]);
  assert.deepEqual(done.map(child => child.failure),
    [null, null, { code: 'CMP-AI-0005', message: 'The model stopped with an error while it was writing.' }]);
});

test('JB-301: helpers an earlier turn left running count against the chat, so a new turn cannot queue another full set', async t => {
  const h = withReports(await turnFixture(t));
  h.runtime.lanes.limits.local.descendants = 1;
  h.runtime.lanes.limits.local.runnable_turns = 2;
  const first = (await h.batch(spawnParams({ background: true }))).helper_batch;
  h.starts[0].complete();
  await waitFor(() => startOf(h, first), () => JSON.stringify(h.logs));
  modelCallDone(startOf(h, first), 'helper_inference_1');
  const next = await h.runtime.submit({ sessionId: h.sessionId, prompt: 'And more' }, { idempotencyKey: 'turn_2' });
  const nextStart = () => h.starts.find(entry => entry.request.turnLease.identity.turnId === next.turn_id);
  await waitFor(nextStart, () => JSON.stringify(h.logs));
  const refused = await h.batch(spawnParams({ background: true }), nextStart());
  assert.deepEqual([refused.status, refused.error.reason, refused.error.code],
    ['rejected', 'runtime_child_chat_capacity', RUNTIME_ERROR_CODES.RESOURCE_EXCEEDED], JSON.stringify(refused));
  assert.match(refused.error.message, /already has as many unfinished helpers/);
  startOf(h, first).complete();
  await waitFor(() => h.runtime.store.get(first.child_work_id).status === 'completed', () => JSON.stringify(h.logs));
  assert.equal((await h.batch(spawnParams({ background: true }), nextStart())).status, 'ok', 'a finished helper frees its place');
});
