'use strict';

// new-test-file: row 257 checkpoint 1D, a new surface (a chat's own helper as a mail recipient) on a real
// store through the desktop wiring; chat-messaging-agent.test.js is at its line cap.
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createFixture } = require('./helpers/chat-messaging-service-fixture');

const HEX = 'a'.repeat(64);

function setup(t) {
  const f = createFixture(t);
  const parent = f.sessionId('Parent chat', { projectId: 'project_a' });
  const other = f.sessionId('Other chat', { projectId: 'project_a' });
  const helperOf = (parentId, n) => f.store.createSessionWithId(`sess_child_${String(n).repeat(64).slice(0, 64)}`, {
    title: `Helper ${n}`, projectId: 'project_a', sessionType: 'helper',
    helperMeta: { schema_version: 1, helper_id: `childwork_${String(n).repeat(64).slice(0, 64)}`, parent_session_id: parentId,
      root_run_id: `rootrun_${HEX}`, depth: 1, specialist_ref: null, promoted_from: null },
  }).id;
  const helper = helperOf(parent, 1);
  const otherHelper = helperOf(other, 2);
  const live = new Set([helper, otherHelper]);
  f.backend.sessionRuntime.hasSessionWork = (id) => live.has(id);
  const inc = (id) => f.store.getSession(id).session_incarnation;
  let call = 0;
  const prepare = (source, destination, extra = {}) => f.service.agentPrepare({
    sourceSessionId: source, sourceIncarnation: inc(source), turnId: 'turn_1', toolCallId: `call_${call += 1}`,
    destinationSessionId: destination, body: 'Also check the README.', ...extra,
  });
  const targets = async (source) => (await f.service.listAgentTargets({ sourceSessionId: source, sourceIncarnation: inc(source) })).targets;
  return { f, parent, other, helper, otherHelper, live, prepare, targets };
}

test('a chat lists its own live helpers as targets, never another chat\'s and never a finished one', async (t) => {
  const { parent, helper, live, targets } = setup(t);
  const [listed] = (await targets(parent)).filter((target) => target.session_id.startsWith('sess_child_'));
  assert.deepEqual([listed.session_id, listed.own_helper, listed.free_form_allowed], [helper, true, true]);
  assert.equal((await targets(parent)).filter((target) => target.session_id.startsWith('sess_child_')).length, 1);
  live.delete(helper);
  assert.equal((await targets(parent)).some((target) => target.session_id === helper), false);
});

test('the parent turn messages its live helper with no card, and the helper is not woken into a turn', async (t) => {
  const { f, parent, helper, prepare } = setup(t);
  const prepared = await prepare(parent, helper);
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  assert.equal(prepared.own_helper, true);
  const sent = await f.service.agentSend({ sourceSessionId: parent, operationId: prepared.operation_id, authorization: { kind: 'own_helper' } });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const [record] = f.mail(helper).inbox;
  assert.deepEqual([record.envelope.kind, record.envelope.source_session_id, record.context.state], ['agent_message', parent, 'queued']);
  assert.equal(f.wakes.length, 0, 'a helper has exactly one turn: nothing submits another');
  assert.ok(f.logs.some(([, event, details]) => event === 'chat_messaging.wake_skipped' && details.reason === 'helper'));
});

test('the own-helper authorization is re-checked at send: a helper that ended in between is refused', async (t) => {
  const { f, parent, helper, live, prepare } = setup(t);
  const prepared = await prepare(parent, helper);
  live.delete(helper);
  const sent = await f.service.agentSend({ sourceSessionId: parent, operationId: prepared.operation_id, authorization: { kind: 'own_helper' } });
  assert.equal(sent.ok, false);
  assert.equal(sent.reason, 'authorization_required');
  assert.equal(f.mail(helper).inbox.length, 0);
});

test('only the helper\'s own parent may write to it, as the agent or as the person', async (t) => {
  const { f, parent, other, helper, otherHelper, prepare } = setup(t);
  assert.equal((await prepare(other, helper)).reason, 'recipient_ineligible');
  assert.equal((await prepare(parent, otherHelper)).reason, 'recipient_ineligible');
  // The owner's message from the parent chat's Helpers card is a person's message from the parent chat.
  const { sent } = await f.sendNew(parent, helper, 'Focus on the tests first.');
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.equal(f.mail(helper).inbox[0].envelope.kind, 'user_message');
  assert.equal((await f.prepare(other, helper)).reason, 'recipient_ineligible');
  // Never with a forged authorization kind on someone else's send.
  const foreign = await prepare(parent, other);
  const forged = await f.service.agentSend({ sourceSessionId: parent, operationId: foreign.operation_id, authorization: { kind: 'own_helper' } });
  assert.equal(forged.reason, 'authorization_required');
});
