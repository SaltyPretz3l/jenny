'use strict';

// new-test-file: row 257 checkpoint 1D, a new module (the owner's message to a unified helper travels as
// mail in the helper's own session) on a real store through the chat-messaging desktop wiring.
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createSessionMailStore } = require('../services/backend/session-mail-store');
const { buildIncludedRow } = require('../services/backend/session-message-envelope');
const { createHelperMail, gestureIdFor, guidanceCount } = require('../services/backend/subagent-helper-mail');
const { createFixture } = require('./helpers/chat-messaging-service-fixture');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HEX = 'a'.repeat(64);
const WORK_1 = `childwork_${'1'.repeat(64)}`;
const WORK_2 = `childwork_${'2'.repeat(64)}`;

function setup(t) {
  const f = createFixture(t);
  const parent = f.sessionId('Parent chat', { projectId: 'project_a' });
  const other = f.sessionId('Other chat', { projectId: 'project_a' });
  const helperOf = (parentId, n) => f.store.createSessionWithId(`sess_child_${String(n).repeat(64)}`, {
    title: `Helper ${n}`, projectId: 'project_a', sessionType: 'helper',
    helperMeta: { schema_version: 1, helper_id: `childwork_${String(n).repeat(64)}`, parent_session_id: parentId,
      root_run_id: `rootrun_${HEX}`, depth: 1, specialist_ref: null, promoted_from: null },
  }).id;
  const helper = helperOf(parent, 1);
  const foreign = helperOf(other, 2);
  const live = new Set([helper, foreign]);
  const work = (sessionId, parentId) => ({ session_id: sessionId, input: { kind: 'child_chat',
    request: { runtimeHelper: { tool_call_id: 'call_1', parent_session_id: parentId, parent_request_id: 'str_1', ordinal: 1 } } } });
  const works = new Map([[WORK_1, work(helper, parent)], [WORK_2, work(foreign, other)]]);
  f.backend.sessionRuntime.hasSessionWork = (id) => live.has(id);
  f.backend.sessionRuntime.store = { get: (id) => works.get(id) || null };
  f.backend.chatMessages = f.service;
  const statuses = [];
  const mail = createHelperMail(f.backend, { onStatus: (link, next) => statuses.push([link.actionId, next.status, next.reason]) });
  t.after(() => mail.dispose());
  const binding = (helperId = WORK_1, sessionId = parent, toolCallId = 'call_1', childTaskId = 'batch_1:task:1') => ({
    sessionId, attemptId: 'att_1', helperId, toolCallId, childTaskId, streamId: 'str_1' });
  const inbox = (id) => createSessionMailStore(f.store).read(id).mail.inbox;
  const markIncluded = (sessionId, messageId) => createSessionMailStore(f.store).mutate(sessionId, ({ mail: current }) => ({
    mail: { ...current, inbox: current.inbox.map((row) => (row.envelope.message_id !== messageId ? row : { ...row,
      context: { state: 'included', turn_id: 'turn_h', snapshot_id: '00000000-0000-4000-8000-000000000001',
        included_at: new Date().toISOString(), canonical_message_id: `ctx_${messageId}` } })) } }));
  return { f, parent, other, helper, foreign, live, mail, statuses, binding, inbox, markIncluded };
}

test('the gesture id is a UUID, the same for a retried action and distinct per action and attempt', () => {
  const id = gestureIdFor('att_1', 'msg_a');
  assert.match(id, UUID_RE);
  assert.equal(gestureIdFor('att_1', 'msg_a'), id);
  assert.notEqual(gestureIdFor('att_1', 'msg_b'), id);
  assert.notEqual(gestureIdFor('att_2', 'msg_a'), id);
});

test('a binding resolves only to the helper of its own delegate call in its own chat', (t) => {
  const { mail, helper, foreign, other, binding } = setup(t);
  const sessionOf = (b) => mail.unifiedHelperFor(b)?.sessionId || '';
  assert.deepEqual(mail.unifiedHelperFor(binding()), { workId: WORK_1, sessionId: helper });
  assert.equal(sessionOf(binding(WORK_2)), '', 'another chat\'s helper');
  assert.equal(sessionOf(binding(WORK_1, other)), '');
  assert.equal(sessionOf(binding(WORK_1, undefined, 'call_other')), '', 'another delegate call');
  assert.equal(sessionOf({ sessionId: 'x', attemptId: 'a' }), '');
  // Row 257 1F: while the binding carries the sidecar's placeholder id, the helper is found by its call and task.
  assert.deepEqual(mail.unifiedHelperFor(binding('hlp_queued')), { workId: WORK_1, sessionId: helper });
  assert.equal(sessionOf(binding('hlp_legacy', undefined, 'call_1', 'batch_1:task:2')), '', 'an in-process task keeps the sidecar queue');
  assert.equal(sessionOf({ ...binding('hlp_queued'), streamId: 'str_other' }), '', 'another turn\'s call');
  assert.equal(sessionOf(binding('hlp_queued', other)), foreign, 'each chat finds only its own helper for the same call');
});

test('the owner message lands once in the helper\'s inbox as a person\'s mail from the parent chat', async (t) => {
  const { mail, parent, helper, binding, inbox, f } = setup(t);
  assert.deepEqual(await mail.send(binding(), helper, 'msg_a', 'Focus on the tests first.'), { ok: true, status: 'queued' });
  const [record] = inbox(helper);
  assert.deepEqual([record.envelope.kind, record.envelope.source_session_id, record.envelope.body, record.context.state],
    ['user_message', parent, 'Focus on the tests first.', 'queued']);
  assert.deepEqual(await mail.send(binding(), helper, 'msg_a', 'Focus on the tests first.'), { ok: true, status: 'queued' });
  assert.equal(inbox(helper).length, 1, 'a retried action replays its mail');
  await mail.send(binding(), helper, 'msg_b', 'Then the README.');
  assert.equal(inbox(helper).length, 2);
  assert.equal(f.wakes.length, 0, 'the helper is never woken into a second turn');
});

test('receipts follow the helper\'s mail, a finished helper finalizes the unread ones, and a final receipt never moves', async (t) => {
  const { f, mail, helper, live, binding, inbox, statuses, markIncluded } = setup(t);
  await mail.send(binding(), helper, 'msg_a', 'Check the config.');
  await mail.send(binding(), helper, 'msg_b', 'And the logs.');
  markIncluded(helper, inbox(helper)[0].envelope.message_id);
  f.service.notify(helper);
  assert.deepEqual(statuses.slice(-2), [['msg_a', 'included', ''], ['msg_b', 'queued', '']]);
  // The runtime finished the helper's work before its session stopped reading as busy.
  mail.helperEnded(helper);
  assert.deepEqual(statuses.at(-1), ['msg_b', 'not_delivered', 'settled_before_inclusion']);
  const count = statuses.length;
  live.delete(helper);
  f.service.notify(helper);
  assert.equal(statuses.length, count, 'final receipts are dropped, so later mail writes never move them');
  assert.deepEqual([...mail.settle('att_1')], []);
});

test('a background helper keeps its receipt open until its turn reads it or ends', async (t) => {
  const { mail, helper, live, binding, statuses } = setup(t);
  await mail.send(binding(), helper, 'msg_a', 'One more thing.');
  assert.deepEqual([...mail.settle('att_1')], ['msg_a'], 'the helper keeps running after the hand-off');
  live.delete(helper);
  assert.deepEqual([...mail.settle('att_1')], []);
  assert.deepEqual(statuses.at(-1), ['msg_a', 'not_delivered', 'settled_before_inclusion']);
  assert.deepEqual(await mail.send(binding(), helper, 'msg_b', 'Too late.'),
    { ok: false, status: 'rejected', reason: 'recipient_ineligible' });
});

test('guidance counts a person\'s message from the parent once, from the transcript or the included inbox', async (t) => {
  const { f, mail, parent, helper, binding, inbox, markIncluded } = setup(t);
  await mail.send(binding(), helper, 'msg_a', 'Check the config.');
  await mail.send(binding(), helper, 'msg_b', 'And the logs.');
  const [first, second] = inbox(helper);
  assert.equal(guidanceCount(f.store, helper, parent), 0, 'queued mail is not read yet');
  markIncluded(helper, first.envelope.message_id);
  f.store.appendMessage(helper, buildIncludedRow(first.envelope, { turn_id: 'turn_h' }));
  f.store.appendMessage(helper, buildIncludedRow(second.envelope, { turn_id: 'turn_h' }));
  assert.equal(guidanceCount(f.store, helper, parent), 2, 'the transcript row and the inbox row are one message');
  assert.equal(guidanceCount(f.store, helper, 'someone_else'), 0);
  assert.equal(guidanceCount(null, helper, parent), 0);
});
