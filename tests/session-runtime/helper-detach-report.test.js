'use strict';
// new-test-file: new surface (row 257 1E late report slot and Stop-versus-spawn race); helper-batch.test.js carries the 1B and 1C cases

const assert = require('node:assert/strict');
const test = require('node:test');
const { waitFor } = require('../helpers/session-runtime-chat-adapter-harness');
const { fixture } = require('../helpers/session-runtime-children-fixture');
const { releaseHelperReport } = require('../../services/backend/runtime-helper-report');

const spawnParams = (patch = {}) => ({ action: 'spawn', call_id: 'delegate_1', ordinal: 1, count: 1,
  task: 'Read the project', ...patch });
const startOf = (h, receipt) => h.starts.find(entry => entry.request.sessionId === receipt.session_id);
const tick = () => new Promise(resolve => setImmediate(resolve));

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
  // The fixture's turns end without the terminal-report code, so the settle never converts a slot here.
  h.converted = [];
  h.service.chatMessages = { convertReport: async request => { h.converted.push(request); return { ok: true }; }, notify() {} };
  return h;
}
async function spawnRunning(h, patch = {}) {
  const result = await h.batch(spawnParams(patch));
  assert.equal(result.status, 'ok', JSON.stringify(result));
  await waitFor(() => startOf(h, result.helper_batch), () => JSON.stringify(h.logs));
  modelCallDone(startOf(h, result.helper_batch), 'helper_inference_1');
  return result.helper_batch;
}
function reply(h, receipt, content) {
  h.service.sessionStore.appendMessage(receipt.session_id, { id: `reply_${receipt.child_work_id}`, role: 'assistant',
    kind: 'message', turn_id: receipt.turn_id, content, timestamp: new Date().toISOString() });
}

test('a helper promoted after its turn looked for a report slot still reports when its work ends', async t => {
  const h = await turnFixture(t);
  const receipt = await spawnRunning(h);
  assert.equal(h.runtime.children.detach(receipt.child_work_id).status, 'detached', 'the slot is reserved late');
  reply(h, receipt, 'The helper finished late.');
  startOf(h, receipt).complete();
  await waitFor(() => h.converted.length === 1, () => JSON.stringify(h.logs));
  assert.deepEqual(h.converted, [{ sessionId: receipt.session_id, turnId: receipt.turn_id, outcome: 'completed',
    body: 'The helper finished late.', clipped: false, errorCode: null }]);
});

test('a late-slot helper the owner stopped reports as cancelled, and a slot already released converts nothing', async t => {
  const h = await turnFixture(t);
  const stopped = await spawnRunning(h);
  assert.equal(h.runtime.children.detach(stopped.child_work_id).status, 'detached');
  h.runtime.cancel(stopped.child_work_id, { reason: 'owner_stopped' });
  await waitFor(() => h.converted.length === 1, () => JSON.stringify(h.logs));
  assert.equal(h.converted[0].turnId, stopped.turn_id);
  assert.equal(h.converted[0].outcome, 'cancelled');
  assert.equal(h.runtime.store.get(stopped.child_work_id).status, 'cancelled');

  const settled = await spawnRunning(h, { call_id: 'delegate_2', ordinal: 1 });
  assert.equal(h.runtime.children.detach(settled.child_work_id).status, 'detached');
  // The settle's own conversion got there first: nothing is left to convert.
  releaseHelperReport(h.service, { sessionId: settled.session_id, turnId: settled.turn_id });
  reply(h, settled, 'Done.');
  startOf(h, settled).complete();
  await waitFor(() => h.runtime.store.get(settled.child_work_id).status === 'completed', () => JSON.stringify(h.logs));
  await tick();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(h.converted.length, 1, 'only the stopped helper converted');
});

test('a Stop that lands between the spawn precheck and the helper\'s creation cancels the new helper at once', async t => {
  const h = await turnFixture(t);
  const asked = [];
  let stopped = false;
  h.service.subagentControl = { wasHelperCallStopped: key => { asked.push(key); return stopped; } };
  // The precheck has passed when the helper's chat request is prepared; the owner's Stop lands there.
  const prepare = h.runtime.chatAdapter.prepareImmediate.bind(h.runtime.chatAdapter);
  h.runtime.chatAdapter.prepareImmediate = async (...args) => { stopped = true; return prepare(...args); };
  const result = await h.batch(spawnParams({ background: true }));
  assert.equal(result.status, 'ok', JSON.stringify(result));
  const id = result.helper_batch.child_work_id;
  assert.deepEqual(asked, [{ parentRequestId: h.starts[0].request.turnLease.identity.streamId, callId: 'delegate_1', ordinal: 1 }]);
  const work = h.runtime.store.get(id);
  assert.equal(work.status, 'cancelled');
  assert.equal(work.transition?.reason ?? work.control_request?.reason, 'owner_stopped');
  assert.equal(h.starts.length, 1, 'the helper never started');
});

test('a Stop of another call leaves a new helper running', async t => {
  const h = await turnFixture(t);
  h.service.subagentControl = { wasHelperCallStopped: ({ callId }) => callId === 'some_other_call' };
  const receipt = await spawnRunning(h);
  assert.equal(h.runtime.store.get(receipt.child_work_id).status, 'running');
});

test('row 257 1F: a detached helper that stopped at its step limit reports completed; the report itself adds the line', async t => {
  const h = await turnFixture(t);
  const receipt = await spawnRunning(h);
  assert.equal(h.runtime.children.detach(receipt.child_work_id).status, 'detached');
  h.service.sessionStore.appendMessage(receipt.session_id, { id: 'reply_limit', role: 'assistant', kind: 'message',
    turn_id: receipt.turn_id, content: 'I read two of the four modules.', resumable_stop: 'max_iterations',
    timestamp: new Date().toISOString() });
  startOf(h, receipt).complete();
  await waitFor(() => h.converted.length === 1, () => JSON.stringify(h.logs));
  // The late path hands over the answer as it is: convertReport (chat-messaging-reports.js) is the one place
  // the step-limit line is added, so a report never carries it twice.
  assert.deepEqual(h.converted, [{ sessionId: receipt.session_id, turnId: receipt.turn_id, outcome: 'completed',
    body: 'I read two of the four modules.', clipped: false, errorCode: null }]);
});

test('row 257 panel: a finished background helper mails its report without its working notes, a failed one its reason', async t => {
  const h = await turnFixture(t);
  const finished = await spawnRunning(h);
  const failed = await spawnRunning(h, { call_id: 'delegate_2' });
  const row = (receipt, id, patch) => h.service.sessionStore.appendMessage(receipt.session_id, { id: `${id}_${receipt.child_work_id}`,
    role: 'assistant', kind: 'message', turn_id: receipt.turn_id, content: '', timestamp: new Date().toISOString(), ...patch });
  for (const receipt of [finished, failed]) {
    assert.equal(h.runtime.children.detach(receipt.child_work_id).status, 'detached');
    row(receipt, 'note', { content: 'Looking at the files.' });
    row(receipt, 'call', { tool_call: { call_id: 'c1', tool_name: 'read_file' } });
  }
  row(finished, 'final', { content: 'Three modules.' });
  row(failed, 'error', { stream_error: 'upstream said zzz-raw (CMP-AI-0005)', error_code: 'CMP-AI-0005' });
  startOf(h, finished).complete();
  await waitFor(() => h.converted.length === 1, () => JSON.stringify(h.logs));
  startOf(h, failed).complete('failed');
  await waitFor(() => h.converted.length === 2, () => JSON.stringify(h.logs));
  assert.deepEqual(h.converted.map(request => request.body), ['Three modules.',
    'The model stopped with an error while it was writing.\n\nLooking at the files.']);
});
