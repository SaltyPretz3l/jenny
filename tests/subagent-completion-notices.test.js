'use strict';

// new-test-file: row 257 checkpoint 1E, a new module (the completion notice of a background helper's report)
// with a feed that runs on a real store through the chat-messaging desktop wiring.
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createSessionMailStore } = require('../services/backend/session-mail-store');
const { reserveHelperReport } = require('../services/backend/runtime-helper-report');
const { createCompletionNotices, watchReportMail } = require('../services/backend/subagent-completion-notices');
const { createFixture } = require('./helpers/chat-messaging-service-fixture');

const report = (patch = {}) => ({ sessionId: 'chat_a', helperSessionId: 'helper_1', attemptId: 'att_1', title: 'Read the logs',
  outcome: 'completed', ...patch });

test('one notice per attempt: a second report of the same attempt is silent', () => {
  const events = [];
  const notices = createCompletionNotices({ emit: (event) => events.push(event) });
  assert.equal(notices.noteReport(report()), true);
  assert.equal(notices.noteReport(report({ outcome: 'failed' })), false);
  assert.deepEqual(events, [{ kind: 'helper_finished', sessionId: 'chat_a', helperSessionId: 'helper_1', attemptId: 'att_1',
    title: 'Read the logs', outcome: 'completed' }]);
  assert.deepEqual(notices.get('att_1'), { available: true, notified: false, dismissed: false, includedInRequestId: null });
});

test('showing or dismissing a notice never says the parent read the report; only inclusion does', () => {
  const notices = createCompletionNotices();
  notices.noteReport(report());
  for (const foreign of ['chat_b', '', undefined]) { // JB-312: a notice is marked for its own chat only
    assert.equal(notices.markNotified('att_1', foreign), false);
    assert.equal(notices.dismiss('att_1', foreign), false);
  }
  assert.equal(notices.markNotified('att_1', 'chat_a'), true);
  assert.deepEqual(notices.get('att_1'), { available: true, notified: true, dismissed: false, includedInRequestId: null });
  assert.equal(notices.dismiss('att_1', 'chat_a'), true);
  assert.deepEqual(notices.get('att_1'), { available: true, notified: true, dismissed: true, includedInRequestId: null });
  assert.equal(notices.noteIncluded('att_1', 'turn_9'), true);
  assert.deepEqual(notices.get('att_1'), { available: true, notified: true, dismissed: true, includedInRequestId: 'turn_9' });
  assert.equal(notices.noteIncluded('att_1', 'turn_10'), false, 'the first turn to read it stays');
  assert.equal(notices.get('att_1').includedInRequestId, 'turn_9');
  // Inclusion alone leaves the other two facts as they were.
  notices.noteReport(report({ attemptId: 'att_2' }));
  notices.noteIncluded('att_2', 'turn_11');
  assert.deepEqual(notices.get('att_2'), { available: true, notified: false, dismissed: false, includedInRequestId: 'turn_11' });
  for (const unknown of ['nope', '', undefined]) {
    assert.deepEqual(notices.get(unknown), { available: false, notified: false, dismissed: false, includedInRequestId: null });
    assert.equal(notices.markNotified(unknown, 'chat_a'), false);
    assert.equal(notices.dismiss(unknown, 'chat_a'), false);
    assert.equal(notices.noteIncluded(unknown, 'turn_1'), false);
  }
});

test('an owner-stopped helper gets no notice', () => {
  const events = [];
  const stopped = new Set(['helper_stopped']);
  const notices = createCompletionNotices({ emit: (event) => events.push(event), ownerStopped: (id) => stopped.has(id) });
  assert.equal(notices.noteReport(report({ helperSessionId: 'helper_stopped' })), false);
  assert.deepEqual(events, []);
  assert.equal(notices.get('att_1').available, false);
  assert.equal(notices.noteReport(report()), true);
  // A stop check that throws is no stop.
  const broken = createCompletionNotices({ ownerStopped: () => { throw new Error('boom'); } });
  assert.equal(broken.noteReport(report()), true);
});

test('invalid reports are refused, titles are clipped to 80 code points, and a throwing emit never breaks the notice', () => {
  const logs = [];
  const notices = createCompletionNotices({ emit: () => { throw Object.assign(new Error('secret text'), { code: 'bridge_gone' }); },
    log: (...args) => logs.push(args) });
  for (const bad of [{ sessionId: '' }, { helperSessionId: 7 }, { attemptId: '' }, { outcome: 'weird' }, { attemptId: 'x'.repeat(257) }]) {
    assert.equal(notices.noteReport(report(bad)), false, JSON.stringify(bad));
  }
  assert.equal(notices.noteReport(report()), true);
  assert.deepEqual(logs.map((entry) => [entry[0], entry[1], entry[2]]), [['WARN', 'subagent.notice_emit_failed', { code: 'bridge_gone' }]]);
  const events = [];
  const clipped = createCompletionNotices({ emit: (event) => events.push(event) });
  clipped.noteReport(report({ title: '\u{1F600}'.repeat(100) }));
  assert.equal(Array.from(events[0].title).length, 80);
});

test('the notice table is bounded: the oldest notice goes first', () => {
  const notices = createCompletionNotices({ max: 3 });
  for (let n = 1; n <= 5; n += 1) notices.noteReport(report({ attemptId: `att_${n}` }));
  assert.equal(notices.get('att_1').available, false);
  assert.equal(notices.get('att_2').available, false);
  assert.deepEqual([3, 4, 5].map((n) => notices.get(`att_${n}`).available), [true, true, true]);
  assert.deepEqual(notices.awaitingInclusion('chat_a'), ['att_3', 'att_4', 'att_5']);
});

test('the mail feed notices a delivered helper report once, then marks it included when the parent turn reads it', async (t) => {
  const f = createFixture(t);
  const parent = f.sessionId('Parent chat', { projectId: 'project_a' });
  const helper = f.store.createSessionWithId(`sess_child_${'1'.repeat(64)}`, {
    title: 'Survey\u0007 the code', projectId: 'project_a', sessionType: 'helper',
    helperMeta: { schema_version: 1, helper_id: `childwork_${'1'.repeat(64)}`, parent_session_id: parent,
      root_run_id: `rootrun_${'a'.repeat(64)}`, depth: 1, specialist_ref: null, promoted_from: null },
  }).id;
  f.backend.chatMessages = f.service;
  const events = [];
  const notices = createCompletionNotices({ emit: (event) => events.push(event) });
  t.after(watchReportMail(f.backend, notices));
  const slot = reserveHelperReport({ sessionStore: f.store, chatMessages: f.service }, { sessionId: helper, turnId: 'turn_h1', parentSessionId: parent });
  assert.deepEqual(slot, { ok: true });
  assert.deepEqual(events, [], 'a reserved slot is not a report');
  const converted = await f.service.convertReport({ sessionId: helper, turnId: 'turn_h1', outcome: 'completed', body: 'Three modules.', clipped: false, errorCode: null });
  assert.equal(converted.ok, true, JSON.stringify(converted));
  await new Promise((resolve) => setImmediate(resolve));
  const delivered = createSessionMailStore(f.store).read(helper).mail.outbox.find((row) => row.envelope.kind === 'terminal_report');
  assert.equal(delivered.state, 'delivered');
  assert.equal(events.length, 1, JSON.stringify(events));
  assert.deepEqual([events[0].kind, events[0].sessionId, events[0].helperSessionId, events[0].attemptId, events[0].outcome],
    ['helper_finished', parent, helper, delivered.envelope.message_id, 'completed']);
  assert.equal(events[0].title, 'Survey the code', 'control characters are stripped from the title');
  f.service.notify(helper);
  f.service.notify(parent);
  assert.equal(events.length, 1, 'later mail writes never repeat the notice');
  assert.equal(notices.get(delivered.envelope.message_id).includedInRequestId, null);
  // The parent's turn reads the report.
  createSessionMailStore(f.store).mutate(parent, ({ mail: current }) => ({
    mail: { ...current, inbox: current.inbox.map((row) => (row.envelope.message_id !== delivered.envelope.message_id ? row : { ...row,
      context: { state: 'included', turn_id: 'turn_parent_7', snapshot_id: '00000000-0000-4000-8000-000000000001',
        included_at: new Date().toISOString(), canonical_message_id: `ctx_${row.envelope.message_id}` } })) } }));
  f.service.notify(parent);
  assert.equal(notices.get(delivered.envelope.message_id).includedInRequestId, 'turn_parent_7');
  assert.deepEqual(notices.awaitingInclusion(parent), []);
  // A restart forgets the notices: a later mail write on the helper must not raise one for a report already read.
  const afterRestart = [];
  t.after(watchReportMail(f.backend, createCompletionNotices({ emit: (event) => afterRestart.push(event) })));
  f.service.notify(helper);
  assert.deepEqual(afterRestart, [], 'a report the parent already read is old news');
});

test('the mail feed stays silent for an owner-stopped helper and for a chat that is not a helper', async (t) => {
  const f = createFixture(t);
  const parent = f.sessionId('Parent chat', { projectId: 'project_a' });
  const helper = f.store.createSessionWithId(`sess_child_${'2'.repeat(64)}`, {
    title: 'Helper', projectId: 'project_a', sessionType: 'helper',
    helperMeta: { schema_version: 1, helper_id: `childwork_${'2'.repeat(64)}`, parent_session_id: parent,
      root_run_id: `rootrun_${'a'.repeat(64)}`, depth: 1, specialist_ref: null, promoted_from: null },
  }).id;
  f.backend.chatMessages = f.service;
  const events = [];
  const notices = createCompletionNotices({ emit: (event) => events.push(event), ownerStopped: (id) => id === helper });
  t.after(watchReportMail(f.backend, notices));
  reserveHelperReport({ sessionStore: f.store, chatMessages: f.service }, { sessionId: helper, turnId: 'turn_h1', parentSessionId: parent });
  await f.service.convertReport({ sessionId: helper, turnId: 'turn_h1', outcome: 'cancelled', body: 'Stopped.', clipped: false, errorCode: null });
  await new Promise((resolve) => setImmediate(resolve));
  f.service.notify(parent);
  assert.deepEqual(events, []);
  assert.deepEqual(watchReportMail({}, notices)(), undefined, 'a host with no messaging service watches nothing');
});

test('JB-327: a notice pushed out of the table is never raised again, and a deleted chat takes its notices with it', () => {
  const events = [];
  const notices = createCompletionNotices({ max: 1, emit: (event) => events.push(event.attemptId) });
  notices.noteReport(report());
  notices.noteReport(report({ attemptId: 'att_2' }));
  assert.equal(notices.noteReport(report()), false, 'the evicted attempt');
  assert.deepEqual(events, ['att_1', 'att_2']);
  notices.dropSession('chat_b');
  assert.equal(notices.get('att_2').available, true, 'another chat\'s deletion changes nothing');
  notices.dropSession('chat_a');
  assert.equal(notices.get('att_2').available, false);
  assert.equal(notices.noteReport(report({ attemptId: 'att_2' })), false);
});
