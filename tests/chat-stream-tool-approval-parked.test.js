'use strict';
// new-test-file: stored (parked) approval requests are a new surface (row 186); chat-stream-tool-approval.test.js is at its line cap
const test = require('node:test');
const assert = require('node:assert/strict');

const { ParkedDecisionStore } = require('../services/session-runtime/parked-decisions');
const { cardMayPark, immediateParkTrigger, visibleInputDigest } = require('../services/backend/parked-approval-gate');
const {
  answerParkedApproval, attachParkedApprovals, closeReplacedRequests, listParkedApprovals, noteParkedWorkChange, parkToolApproval,
  parkWaitingCardsForStream, parkedApprovalCounts, requestParkedSweep, sweepParkedApprovals,
} = require('../services/backend/parked-approval-service');
const { PARKED_APPROVAL_ERROR_CODES } = require('../services/backend/error-codes');
const {
  DAY, SESSION, STREAM, WORK, TURN, INPUT, settle, createService, storeRecord, ask, offerPause, cardShown, resolvedEvent, seedAskedRow,
} = require('./helpers/parked-approval-fixture');

test('the stored Allow answers the exact call once, with no card, as Allow once', async (t) => {
  const service = createService(t);
  service.runtime.run();
  const record = storeRecord(service, { status: 'approved' });
  const first = ask(service);
  assert.equal(await first.promise, true);
  assert.equal(cardShown(service), false);
  assert.equal(resolvedEvent(first.turnEvents).payload.approval_scope, 'once');
  assert.equal(service.parkedDecisions.get(record.parked_id), null, 'the grant is spent');
  assert.deepEqual(service.changed, [[SESSION]]);
  // Reused: the same call asked again finds nothing and shows its card. With nothing kept for the chat, the
  // running work (a deep copy per read in the real store) is not read at all.
  let reads = 0;
  const readWork = service.runtime.store.get;
  service.runtime.store.get = (id) => { reads += 1; return readWork(id); };
  const second = ask(service);
  await settle();
  assert.equal(reads, 0);
  assert.equal(second.settled(), undefined);
  assert.equal(cardShown(service), true);
  second.controller.abort();
  await second.promise;
});

test('a stored Allow never answers a different input, tool, chat state or time; the record is deleted unused', async (t) => {
  const cases = [
    ['input', service => storeRecord(service, { status: 'approved', input: { ...INPUT, content: 'Other.' } })],
    ['tool', service => storeRecord(service, { status: 'approved', toolName: 'edit_file' })],
    ['plan mode', (service) => { service.summary = { run_mode: 'ask', plan_mode: true }; return storeRecord(service, { status: 'approved' }); }],
    ['plan run mode', (service) => { service.summary = { run_mode: 'plan' }; return storeRecord(service, { status: 'approved' }); }],
    ['read-only (propose)', (service) => { service.summary = { run_mode: 'propose' }; return storeRecord(service, { status: 'approved' }); }],
    ['flag off', (service) => { const record = storeRecord(service, { status: 'approved' }); service.featureFlags = { deferred_approvals: false }; return record; }],
    ['server host', (service) => { const record = storeRecord(service, { status: 'approved' }); service.hostMode = 'server'; return record; }],
    ['not answered', service => storeRecord(service, { status: 'parked' })],
    ['expired', (service) => {
      service.clock.at = Date.now() - 8 * DAY;
      return storeRecord(service, { status: 'approved' });
    }],
  ];
  for (const [name, arrange] of cases) {
    const service = createService(t);
    service.runtime.run();
    const record = arrange(service);
    const asked = ask(service);
    await settle();
    assert.equal(asked.settled(), undefined, `${name}: the call must wait for a person`);
    assert.equal(cardShown(service), true, `${name}: the card is shown`);
    assert.equal(service.parkedDecisions.get(record.parked_id), null, `${name}: the record is deleted`);
    asked.controller.abort();
    assert.equal(await asked.promise, false);
  }
});

test('a deny rule added while the request waited wins, and the grant is deleted unused', async (t) => {
  const service = createService(t);
  service.runtime.run();
  service.primaryActionRules = { denial: () => ({ effect: 'deny', rule_id: 'rule_1' }) };
  const record = storeRecord(service, { status: 'approved', toolName: 'session_stop', input: { session_id: 'session_2' } });
  const asked = ask(service, { toolName: 'session_stop', input: { session_id: 'session_2' } });
  const result = await asked.promise;
  assert.equal(result.approved, false);
  assert.equal(result.decision, 'app_refused');
  assert.equal(cardShown(service), false);
  assert.equal(service.parkedDecisions.get(record.parked_id), null);
});

test('a stopped stream is cancelled before a stored Allow is used', async (t) => {
  const service = createService(t);
  service.runtime.run();
  storeRecord(service, { status: 'approved' });
  const controller = new AbortController();
  controller.abort();
  const asked = ask(service, { controller });
  assert.equal(await asked.promise, false);
  assert.equal(resolvedEvent(asked.turnEvents).payload.approval_state, 'cancelled');
});

test('only a restorable generic card whose stored row shows the whole input may wait', (t) => {
  const service = createService(t);
  const base = { toolName: 'write_file', input: INPUT, storedInput: INPUT, requireExactRef: true };
  assert.equal(cardMayPark(service, base), true);
  assert.equal(cardMayPark(service, { ...base, requireExactRef: false }), false);
  assert.equal(cardMayPark(service, { ...base, storedInput: { ...INPUT, content: 'Three li...' } }), false, 'a clipped row');
  assert.equal(cardMayPark(service, { ...base, ownCard: true }), false);
  for (const toolName of ['exit_plan_mode', 'session_message', 'browser', 'computer', 'settings_change', 'schedule_change', 'session_stop', 'project_create']) {
    assert.equal(cardMayPark(service, { ...base, toolName }), false, toolName);
  }
  assert.equal(cardMayPark({ ...service, hostMode: 'server' }, base), false);
  assert.equal(cardMayPark({ ...service, featureFlags: { deferred_approvals: false } }, base), false);
  assert.equal(cardMayPark({ ...service, parkedDecisions: null }, base), false);
});

test('a card waits at once only for an unattended turn with the owner away, or a stream the idle guard flagged', (t) => {
  const service = createService(t);
  assert.equal(immediateParkTrigger(service, {}, 'scheduled_check'), '', 'no presence port means not away');
  service.ownerPresence = { isAway: () => true };
  assert.equal(immediateParkTrigger(service, {}, 'scheduled_check'), 'away');
  assert.equal(immediateParkTrigger(service, {}, 'wake'), 'away');
  assert.equal(immediateParkTrigger(service, {}, ''), '', 'a turn the owner typed keeps its live window');
  assert.equal(immediateParkTrigger(service, {}, 'auto_resume'), '');
  service.ownerPresence = { isAway: () => { throw new Error('idle api'); } };
  assert.equal(immediateParkTrigger(service, {}, 'scheduled_check'), '');
  assert.equal(immediateParkTrigger(service, { unattendedPauseRequested: true }, ''), 'away');
});

test('an unanswered card is stored in place of the timeout: the turn pauses and the tool row stays pending', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const modulePath = require.resolve('../services/backend/chat-stream-tool-approval');
  delete require.cache[modulePath];
  const { waitForApproval } = require(modulePath);
  delete require.cache[modulePath];
  const service = createService(t);
  service.runtime.run(WORK, { request: { applicationTurn: 'scheduled_check', visiblePrompt: 'Scheduled check: Overnight\tsummary' } });
  const controller = offerPause(service);
  const promise = waitForApproval(service, STREAM, SESSION, 'req-1', { tool_call_id: 'call_1', tool_name: 'write_file', tool_input: INPUT,
    runtime_decision: { kind: 'approval', decision_id: 'decision_1', call_id: 'call_1', execution_started: false } },
  controller, { turnId: TURN, noteEvent: event => event }, { binding_id: 'binding_1' }, () => { throw new Error('no terminal result'); });
  await settle();
  assert.equal(service.runtime.pauses.length, 0, 'the owner is not away, so the card keeps its live window');
  // Gates sweep 2026-12-08: Python's own 600 s wait starts before this card's timer, so the card is stored
  // 30 s ahead of the 10-minute mark; at exactly 600 s Python had already ended the turn as timed out.
  t.mock.timers.tick(10 * 60 * 1000 - 30 * 1000);
  await settle();
  assert.equal(service.runtime.pauses.length, 1, 'stored before the sidecar\'s own 10-minute wait ends');
  assert.deepEqual(await promise, { paused: true }, 'the waiter resolves with the pause, never a decision');
  await settle();
  assert.deepEqual(service.runtime.pauses, [{ workId: WORK, expectedRevision: 1, reason: 'approval_parked' }]);
  assert.equal(service.pendingToolApprovals.size, 0);
  assert.equal(service.emitted.filter(event => event.type === 'tool_approval_withdrawn').length, 1);
  const listed = listParkedApprovals(service);
  assert.equal(listed.ok, true);
  assert.equal(listed.parked.length, 1);
  const [{ exact_approval: exact, ...view }] = listed.parked;
  // The card gets the exact text back, rebuilt from the stored row.
  assert.deepEqual(exact.fields, [{ name: 'path', text: INPUT.path }, { name: 'content', text: INPUT.content }]);
  assert.deepEqual({ ...view, parked_id: 'x', parked_at: 0, expires_at: 0 }, { schema_version: 2, parked_id: 'x', kind: 'tool_approval',
    status: 'parked', closing_as: null, trigger: 'timeout', session_id: SESSION, work_id: WORK, turn_id: TURN, call_id: 'call_1',
    tool_name: 'write_file', project_id: 'project_1', policy_decision_id: '', preview: view.preview,
    origin: { application_turn: 'scheduled_check', label: 'Overnight summary' }, parked_at: 0, expires_at: 0 });
  assert.equal(view.expires_at - view.parked_at, 7 * DAY);
  assert.equal(Object.hasOwn(view, 'visible_input_sha256') || Object.hasOwn(view, 'checkpoint_id'), false);
  const stored = service.parkedDecisions.get(view.parked_id);
  assert.deepEqual([stored.checkpoint_id, stored.effective_args_sha256, stored.visible_input_sha256],
    ['cp_1', 'e'.repeat(64), visibleInputDigest(INPUT)]);
  const row = service.messages.find(message => message.kind === 'tool_use');
  assert.deepEqual([row.tool_call.status, row.tool_call.approval_state], ['pending_approval', 'pending']);
  assert.deepEqual(parkedApprovalCounts(service), new Map([[SESSION, 1]]));
});

test('a scheduled check with the owner away is stored at once; a card that cannot wait times out as before', async (t) => {
  const service = createService(t);
  service.ownerPresence = { isAway: () => true };
  service.runtime.run(WORK, { request: { applicationTurn: 'scheduled_check' } });
  const asked = ask(service, { controller: offerPause(service), decision: true });
  assert.deepEqual(await asked.promise, { paused: true });
  await settle();
  assert.equal(listParkedApprovals(service).parked[0].trigger, 'away');

  // The idle guard flags a stream whose card is already waiting.
  const later = createService(t);
  later.runtime.run();
  const waiting = ask(later, { controller: offerPause(later), decision: true });
  await settle();
  assert.equal(waiting.settled(), undefined);
  assert.equal(parkWaitingCardsForStream(later, 'another_stream'), 0);
  assert.equal(parkWaitingCardsForStream(later, STREAM), 1);
  assert.deepEqual(await waiting.promise, { paused: true });
  await settle();
  assert.equal(listParkedApprovals(later).parked.length, 1);

  // No pause on offer (a card that is not restorable): nothing to store, and no pause is requested.
  const plain = createService(t);
  plain.runtime.run();
  const kept = ask(plain);
  await settle();
  const [approvalId, waiter] = [...plain.pendingToolApprovals.entries()][0];
  assert.equal(waiter.park, undefined);
  assert.deepEqual(await parkToolApproval(plain, approvalId, { trigger: 'timeout' }),
    { ok: false, code: PARKED_APPROVAL_ERROR_CODES.UNAVAILABLE, reason: 'unavailable' });
  assert.equal(plain.runtime.pauses.length, 0);
  kept.controller.abort();
  await kept.promise;
});

test('storing fails closed: bad arguments, a refused pause, a pause on another checkpoint, and a full store', async (t) => {
  const service = createService(t);
  service.runtime.run();
  const controller = offerPause(service);
  const asked = ask(service, { controller, decision: true });
  await settle();
  const [approvalId] = [...service.pendingToolApprovals.keys()];
  assert.equal((await parkToolApproval(service, approvalId, { trigger: 'later' })).reason, 'invalid_request');
  assert.equal((await parkToolApproval(service, 'approval_missing', { trigger: 'timeout' })).reason, 'not_found');
  service.runtime.onPause = () => ({ status: 'rejected', reason: 'revision_conflict' });
  assert.deepEqual(await parkToolApproval(service, approvalId, { trigger: 'timeout' }),
    { ok: false, code: PARKED_APPROVAL_ERROR_CODES.UNAVAILABLE, reason: 'unavailable' });
  assert.deepEqual(service.parkedDecisions.list({ statuses: ['parking', 'parked'] }), [], 'a refused pause leaves no record');
  assert.equal(service.pendingToolApprovals.has(approvalId), true, 'and the live card stays');
  // The pause lands, but on a checkpoint that is not this decision.
  service.runtime.onPause = (workId) => {
    controller.offered.suspend({ paused: true });
    service.runtime.pauseOn(workId, 'cp_other', { callId: 'call_other' });
    return { status: 'requested' };
  };
  assert.equal((await parkToolApproval(service, approvalId, { trigger: 'timeout' })).reason, 'stale');
  assert.deepEqual(service.parkedDecisions.list({ statuses: ['parking', 'parked'] }), []);
  assert.deepEqual(await asked.promise, { paused: true });

  const full = createService(t);
  for (let n = 0; n < 32; n += 1) storeRecord(full, { callId: `call_${n}`, workId: `work_${n}`, sessionId: `session_${n}` });
  full.runtime.run();
  const blocked = ask(full, { callId: 'call_new', controller: offerPause(full), decision: true });
  await settle();
  const [fullId] = [...full.pendingToolApprovals.keys()];
  assert.deepEqual(await parkToolApproval(full, fullId, { trigger: 'timeout' }),
    { ok: false, code: PARKED_APPROVAL_ERROR_CODES.CAPACITY, reason: 'capacity' });
  assert.equal(full.runtime.pauses.length, 0, 'a full store never pauses the turn');
  blocked.controller.abort();
  await blocked.promise;
});

test('a fifth request in one chat expires that chat\'s oldest first', async (t) => {
  const service = createService(t);
  for (let n = 0; n < 4; n += 1) {
    service.clock.at += 1000;
    service.runtime.run(`work_${n}`, { streamId: `stream_${n}` });
    service.runtime.pauseOn(`work_${n}`, `cp_${n}`, { callId: `call_${n}` });
    storeRecord(service, { callId: `call_${n}`, workId: `work_${n}`, checkpointId: `cp_${n}` });
  }
  service.runtime.run();
  service.clock.at += 1000;
  const asked = ask(service, { callId: 'call_5', controller: offerPause(service, { checkpointId: 'cp_5' }), decision: true });
  await settle();
  const [approvalId] = [...service.pendingToolApprovals.keys()];
  const stored = await parkToolApproval(service, approvalId, { trigger: 'timeout' });
  assert.equal(stored.ok, true, JSON.stringify(stored));
  assert.deepEqual(listParkedApprovals(service, { session_id: SESSION }).parked.map(view => view.call_id), ['call_1', 'call_2', 'call_3', 'call_5']);
  assert.deepEqual(service.runtime.cancels.map(cancel => [cancel.workId, cancel.reason]), [['work_0', 'parked_approval_expired']]);
  assert.equal(service.parkedDecisions.list({ statuses: ['closing'] })[0].closing_as, 'expired', 'its cancel waits for the chat to go idle');
  await asked.promise;
  // Once the cancel goes through, the sweep finishes it. It did not wait 7 days, so its receipt is the ordinary timeout.
  seedAskedRow(service, 'call_0');
  service.runtime.onCancel = (workId) => { service.runtime.end(workId, 'cancelled', 'parked_approval_expired'); return { status: 'cancelled', cleanup_confirmed: true }; };
  assert.equal((await sweepParkedApprovals(service, { now: () => service.clock.at })).closed, 1);
  assert.deepEqual([service.events.at(-1).payload.approval_state, Object.hasOwn(service.events.at(-1).payload, 'approval_scope')], ['timed_out', false]);
});

test('Allow resumes the paused turn at once and writes nothing to the row; a refused resume leaves the request waiting', async (t) => {
  const service = createService(t);
  service.runtime.run();
  service.runtime.pauseOn(WORK, 'cp_1');
  const record = storeRecord(service);
  service.onResume = () => ({ ok: false, error: { reason: 'runtime_closing' } });
  assert.deepEqual(await answerParkedApproval(service, { parked_id: record.parked_id, decision: 'approve' }),
    { ok: false, code: PARKED_APPROVAL_ERROR_CODES.UNAVAILABLE, reason: 'unavailable', detail: 'runtime_closing' });
  assert.equal(service.parkedDecisions.get(record.parked_id).status, 'parked');
  service.onResume = () => ({ ok: true });
  assert.deepEqual(await answerParkedApproval(service, { parked_id: record.parked_id, decision: 'approve' }),
    { ok: true, status: 'approved', work_id: WORK });
  assert.deepEqual(service.resumes[1], { work_id: WORK, expected_revision: 2 });
  assert.equal(service.parkedDecisions.get(record.parked_id).status, 'approved');
  // Answered, not yet picked up by its turn: listed as answered, counted as waiting no longer. This record has
  // no stored tool row, so its command or file text cannot be rebuilt and the card offers no Allow.
  assert.deepEqual(listParkedApprovals(service).parked.map(view => [view.status, view.exact_approval]), [['approved', null]]);
  assert.deepEqual(parkedApprovalCounts(service), new Map());
  assert.deepEqual([service.messages.length, service.events.length], [0, 0]);
  assert.equal((await answerParkedApproval(service, { parked_id: record.parked_id, decision: 'approve' })).reason, 'not_found');
  assert.equal((await answerParkedApproval(service, { parked_id: record.parked_id, decision: 'maybe' })).reason, 'invalid_request');
  assert.equal((await answerParkedApproval(service, { parked_id: 7, decision: 'deny' })).reason, 'invalid_request');
});

test('Deny with guidance resumes the turn, and its restored call is denied with that guidance and no card (R5.3)', async (t) => {
  const service = createService(t);
  service.runtime.run();
  service.runtime.pauseOn(WORK, 'cp_1');
  const record = storeRecord(service);
  service.onResume = () => ({ ok: true });
  for (const bad of [{ decision: 'approve', guidance: 'x' }, { decision: 'deny', guidance: 7 }, { decision: 'deny', guidance: 'g'.repeat(2401) }]) {
    assert.equal((await answerParkedApproval(service, { parked_id: record.parked_id, ...bad })).reason, 'invalid_request');
  }
  assert.deepEqual(await answerParkedApproval(service, { parked_id: record.parked_id, decision: 'deny', guidance: ' Write it to drafts/ instead. ' }),
    { ok: true, status: 'denied_guided', work_id: WORK });
  assert.deepEqual(service.resumes[0], { work_id: WORK, expected_revision: 2 });
  assert.equal(service.parkedDecisions.get(record.parked_id).guidance, 'Write it to drafts/ instead.');
  service.runtime.run();
  const restored = ask(service);
  assert.deepEqual(await restored.promise, { approved: false, decision: 'app_refused', feedback: 'Write it to drafts/ instead.' });
  assert.equal(cardShown(service), false);
  // Recorded exactly as a live card's Deny with guidance: denied, with the guidance as the call's result.
  assert.deepEqual([resolvedEvent(restored.turnEvents).payload.approval_state, resolvedEvent(restored.turnEvents).payload.approved], ['denied', false]);
  assert.equal(service.parkedDecisions.get(record.parked_id), null, 'the answer is spent');
});

test('Deny cancels the paused turn first and records the outcome only once the cancel is confirmed', async (t) => {
  const service = createService(t);
  service.runtime.run();
  service.runtime.pauseOn(WORK, 'cp_1');
  seedAskedRow(service);
  const record = storeRecord(service);
  // Another turn is running in the chat: the cancel is requested, not confirmed.
  assert.deepEqual(await answerParkedApproval(service, { parked_id: record.parked_id, decision: 'deny' }),
    { ok: true, status: 'closing', work_id: WORK });
  assert.deepEqual(service.runtime.cancels[0], { workId: WORK, expectedRevision: 2, reason: 'parked_approval_denied' });
  assert.equal(service.parkedDecisions.get(record.parked_id).status, 'closing');
  assert.deepEqual(listParkedApprovals(service).parked, [], 'it leaves the list at once');
  assert.equal(service.messages[0].tool_call.status, 'pending_approval', 'the row is untouched while the turn is still paused');
  assert.equal(service.events.length, 1);
  // The sweep tries again once the chat is idle; this time the cancel is confirmed through its settlement.
  service.runtime.onCancel = workId => ({ status: 'requested', cleanup_confirmed: false,
    settlement: Promise.resolve().then(() => { service.runtime.end(workId, 'cancelled', 'parked_approval_denied'); return { cleanup_confirmed: true }; }) });
  assert.deepEqual(await sweepParkedApprovals(service), { expired: 0, closed: 1, pending: 0, removed: 0, repaired: 0 });
  assert.equal(service.parkedDecisions.get(record.parked_id), null);
  // The stored step stays as a stopped paused turn leaves it, and the outcome is one event outside the turn's
  // stream: anything else reads as a started effect and the turn's checkpoint could never be retired.
  assert.deepEqual([service.messages[0].tool_call.status, service.messages[0].tool_call.approval_state], ['pending_approval', 'pending']);
  const resolved = service.events[1];
  assert.deepEqual([resolved.kind, resolved.status, resolved.event_id, resolved.event_seq, resolved.tool_call_id],
    ['approval_resolved', 'completed', `${record.parked_id}:approval:resolved:call_1`, undefined, 'call_1']);
  assert.deepEqual(resolved.payload, { approval_id: 'approval-call_1', approval_state: 'denied', approved: false, tool_name: 'write_file' });
  assert.equal(service.resumes.length, 0, 'a denial never resumes the turn');
});

test('a request past its 7 days expires: nothing runs and the receipt says why', async (t) => {
  const service = createService(t);
  service.runtime.run();
  service.runtime.pauseOn(WORK, 'cp_1');
  seedAskedRow(service);
  const record = storeRecord(service);
  service.runtime.onCancel = (workId) => { service.runtime.end(workId, 'cancelled', 'parked_approval_expired'); return { status: 'cancelled', cleanup_confirmed: true }; };
  const sweepAt = at => sweepParkedApprovals(service, { now: () => at });
  assert.deepEqual(await sweepAt(record.expires_at - 1), { expired: 0, closed: 0, pending: 0, removed: 0, repaired: 0 });
  // An answer at the deadline is refused and closes the request the same way.
  assert.equal((await answerParkedApproval(service, { parked_id: record.parked_id, decision: 'approve' }, { now: () => record.expires_at })).reason, 'not_found');
  assert.equal(service.parkedDecisions.get(record.parked_id), null);
  assert.equal(service.runtime.cancels[0].reason, 'parked_approval_expired');
  assert.equal(service.messages[0].tool_call.status, 'pending_approval');
  assert.deepEqual(service.events[1].payload, { approval_id: 'approval-call_1', approval_state: 'timed_out', approved: false,
    approval_scope: 'parked', tool_name: 'write_file' });
  assert.equal(service.resumes.length, 0);
});

test('Regenerate or an edit takes the waiting request of the turn it replaced with it, and no other', async (t) => {
  const service = createService(t);
  service.runtime.run();
  service.runtime.pauseOn(WORK, 'cp_1');
  const record = storeRecord(service);
  service.messages.push({ id: 'user_1', role: 'user', turn_id: TURN });
  closeReplacedRequests(service, SESSION);
  assert.equal(listParkedApprovals(service).parked.length, 1, 'its turn is still in the chat');
  service.messages[0].turn_id = 'turn_new';
  closeReplacedRequests(service, SESSION);
  assert.deepEqual(listParkedApprovals(service).parked, [], 'it leaves the list at once');
  assert.deepEqual(service.runtime.cancels.map(call => [call.workId, call.reason]), [[WORK, 'parked_approval_changed']]);
  assert.equal(service.parkedDecisions.get(record.parked_id).status, 'closing', 'the sweep ends the turn once the chat is idle');
});

test('a request whose turn moved on by another path is void: answers are refused and the sweep deletes it', async (t) => {
  const service = createService(t);
  service.runtime.run();
  service.runtime.pauseOn(WORK, 'cp_1');
  const resumed = storeRecord(service);
  // The owner pressed the plain Resume: the turn runs again and will ask live.
  service.runtime.works.get(WORK).status = 'running';
  assert.equal(noteParkedWorkChange(service, service.runtime.store.get(WORK)), 1);
  assert.equal(service.parkedDecisions.get(resumed.parked_id), null);

  service.runtime.pauseOn(WORK, 'cp_2');
  const stale = storeRecord(service, { checkpointId: 'cp_1' });
  assert.deepEqual(await answerParkedApproval(service, { parked_id: stale.parked_id, decision: 'approve' }),
    { ok: false, code: PARKED_APPROVAL_ERROR_CODES.STALE, reason: 'stale' });
  assert.equal(service.parkedDecisions.get(stale.parked_id), null);
  assert.equal(service.resumes.length, 0);

  // Stop, or a deleted chat, while a Deny was waiting for its cancel: nothing is written for it.
  service.runtime.pauseOn(WORK, 'cp_3');
  const closing = storeRecord(service, { checkpointId: 'cp_3' });
  service.parkedDecisions.close(closing.parked_id, 'denied');
  service.runtime.end(WORK, 'cancelled', 'user');
  assert.deepEqual(await sweepParkedApprovals(service), { expired: 0, closed: 0, pending: 0, removed: 1, repaired: 0 });
  assert.deepEqual(service.runtime.cancels, []);
  assert.equal(service.messages.length, 0);
});

test('the sweep repairs what an interrupted run left: a half-stored request and an Allow whose resume never ran', async (t) => {
  const service = createService(t);
  service.runtime.run('work_a', { streamId: 'stream_a' });
  service.runtime.pauseOn('work_a', 'cp_a', { callId: 'call_a' });
  const halfStored = storeRecord(service, { status: 'parking', callId: 'call_a', workId: 'work_a' });
  service.runtime.run('work_b', { streamId: 'stream_b' });
  service.runtime.end('work_b', 'failed');
  const orphan = storeRecord(service, { status: 'parking', callId: 'call_b', workId: 'work_b' });
  service.runtime.run('work_c', { streamId: 'stream_c' });
  service.runtime.pauseOn('work_c', 'cp_c', { callId: 'call_c' });
  const unranAllow = storeRecord(service, { status: 'approved', callId: 'call_c', workId: 'work_c', checkpointId: 'cp_c' });
  service.runtime.run('work_d', { streamId: 'stream_d' });
  const running = storeRecord(service, { status: 'approved', callId: 'call_d', workId: 'work_d', checkpointId: 'cp_d' });
  assert.deepEqual(await sweepParkedApprovals(service), { expired: 0, closed: 0, pending: 0, removed: 1, repaired: 2 });
  assert.deepEqual([service.parkedDecisions.get(halfStored.parked_id).status, service.parkedDecisions.get(halfStored.parked_id).checkpoint_id],
    ['parked', 'cp_a']);
  assert.equal(service.parkedDecisions.get(orphan.parked_id), null);
  assert.deepEqual([service.parkedDecisions.get(unranAllow.parked_id).status, service.parkedDecisions.get(unranAllow.parked_id).granted_at],
    ['parked', null], 'the request waits again, unanswered');
  assert.equal(service.parkedDecisions.get(running.parked_id).status, 'approved', 'a resume in flight keeps its grant');
});

test('listing is empty, not an error, while the feature is off; a bad filter is refused', (t) => {
  const service = createService(t);
  service.runtime.run();
  service.runtime.pauseOn(WORK, 'cp_1');
  storeRecord(service);
  assert.equal(listParkedApprovals(service, { session_id: 'session_other' }).parked.length, 0);
  assert.equal(listParkedApprovals(service, { session_id: SESSION }).parked.length, 1);
  assert.equal(listParkedApprovals(service, { session_id: 7 }).reason, 'invalid_request');
  service.featureFlags = { deferred_approvals: false };
  assert.deepEqual(listParkedApprovals(service), { ok: true, parked: [] });
  assert.deepEqual(parkedApprovalCounts(service), new Map());
});

test('a desktop backend gets its record file, an hourly sweep, and a sweep when a turn ends in a chat that holds a request', async (t) => {
  const service = createService(t);
  const { directory } = service.parkedDecisions;
  const server = { hostMode: 'server' };
  assert.equal(typeof attachParkedApprovals(server, { directory }), 'function');
  assert.equal(server.parkedDecisions, undefined, 'a team or hosted server stores no requests');
  const off = { featureFlags: { deferred_approvals: false }, on() { throw new Error('no listener when off'); } };
  attachParkedApprovals(off, { directory, setTimer() { throw new Error('no timer when off'); } });
  assert.equal(off.parkedDecisions, undefined, 'switched off (the command-line host): no store, timer or listener');
  const listeners = new Map();
  const timers = [];
  Object.assign(service, { parkedDecisions: null, on: (name, fn) => listeners.set(name, fn), off: name => listeners.delete(name) });
  const detach = attachParkedApprovals(service, { directory,
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.at(-1); }, clearTimer: (timer) => { timer.cleared = true; } });
  assert.deepEqual([service.parkedDecisions instanceof ParkedDecisionStore, timers[0].ms], [true, 60 * 60 * 1000]);
  service.runtime.run();
  service.runtime.pauseOn(WORK, 'cp_1');
  seedAskedRow(service);
  const record = storeRecord(service);
  // Denied while another turn runs in the chat: the cancel is not confirmed until that turn ends.
  assert.equal((await answerParkedApproval(service, { parked_id: record.parked_id, decision: 'deny' })).status, 'closing');
  const confirmCancel = reason => (workId) => { service.runtime.end(workId, 'cancelled', reason); return { status: 'cancelled', cleanup_confirmed: true }; };
  service.runtime.onCancel = confirmCancel('parked_approval_denied');
  const onStream = listeners.get('chat-stream');
  onStream({ type: 'token', sessionId: SESSION });
  onStream({ type: 'complete', sessionId: 'session_other' });
  assert.equal(service._parkedSweeps.running, null, 'a token, or a turn ending in a chat with no request, sweeps nothing');
  onStream({ type: 'complete', sessionId: SESSION });
  await service._parkedSweeps.running;
  assert.deepEqual([service.parkedDecisions.get(record.parked_id), service.events.at(-1).payload.approval_state], [null, 'denied']);
  // The hourly pass covers every chat: here a request whose run ended before its turn paused.
  service.runtime.run('work_2', { streamId: 'stream_2', sessionId: 'session_2' });
  service.runtime.end('work_2', 'failed');
  const orphan = storeRecord(service, { status: 'parking', callId: 'call_2', workId: 'work_2', sessionId: 'session_2' });
  timers[0].fn();
  await service._parkedSweeps.running;
  assert.equal(service.parkedDecisions.get(orphan.parked_id), null);
  // A Deny whose cancel landed by another path (a restart's retry): the turn's change asks for the chat's sweep.
  service.runtime.run('work_3', { streamId: 'stream_3' });
  service.runtime.pauseOn('work_3', 'cp_3', { callId: 'call_3' });
  seedAskedRow(service, 'call_3');
  const late = storeRecord(service, { callId: 'call_3', workId: 'work_3', checkpointId: 'cp_3' });
  service.parkedDecisions.close(late.parked_id, 'denied');
  service.runtime.end('work_3', 'cancelled', 'parked_approval_denied');
  assert.equal(noteParkedWorkChange(service, service.runtime.store.get('work_3')), 0);
  await service._parkedSweeps.running;
  assert.deepEqual([service.parkedDecisions.get(late.parked_id), service.events.at(-1).tool_call_id], [null, 'call_3']);
  // An allowed request whose resumed turn stops because its subject changed (D5c) is closed as changed, and
  // its outcome is written once that turn has ended.
  service.runtime.run('work_4', { streamId: 'stream_4' });
  seedAskedRow(service, 'call_4');
  const allowed = storeRecord(service, { status: 'approved', callId: 'call_4', workId: 'work_4', checkpointId: 'cp_4' });
  const stopped = { type: 'error', sessionId: SESSION, runtimeAdmission: { work_id: 'work_4' },
    message: 'Continuation resume requires attention: decision_frozen_input_changed' };
  onStream({ ...stopped, message: 'Model request failed' });
  await service._parkedSweeps.running;
  assert.equal(service.parkedDecisions.get(allowed.parked_id).status, 'approved', 'any other failure leaves the answer for the gate');
  // The error event comes before the scheduler records the ending; an earlier turn used the same call id.
  service.events.push({ event_id: 'stream_0:approval:resolved:call_4', turn_id: 'turn_0', kind: 'approval_resolved', tool_call_id: 'call_4',
    payload: { approval_state: 'approved' } });
  let recorded;
  service.runtime.scheduler.active.get('work_4').completion = new Promise((resolve) => { recorded = resolve; });
  onStream(stopped);
  await settle();
  assert.deepEqual([service.parkedDecisions.get(allowed.parked_id).closing_as, service.events.at(-1).turn_id], ['changed', 'turn_0'],
    'nothing is written while the turn is still ending');
  service.runtime.end('work_4', 'failed');
  recorded();
  await service._parkedSweeps.running;
  const { tool_call_id: closedCall, payload: closedAs } = service.events.at(-1);
  assert.deepEqual([service.parkedDecisions.get(allowed.parked_id), closedCall, closedAs.approval_state, closedAs.approval_scope, closedAs.approved],
    [null, 'call_4', 'cancelled', 'changed', false]);
  // An allowed request whose resumed turn is stopped before it asks again is deleted when that turn changes.
  service.runtime.run('work_5', { streamId: 'stream_5' });
  const unused = storeRecord(service, { status: 'approved', callId: 'call_5', workId: 'work_5', checkpointId: 'cp_5' });
  service.runtime.end('work_5', 'cancelled', 'user');
  assert.equal(noteParkedWorkChange(service, service.runtime.store.get('work_5')), 0);
  await service._parkedSweeps.running;
  assert.equal(service.parkedDecisions.get(unused.parked_id), null);
  // A write the chat's store refuses is tried again by the next sweep; a pass asked for after detach does nothing.
  service.runtime.run('work_6', { streamId: 'stream_6' });
  service.runtime.pauseOn('work_6', 'cp_6', { callId: 'call_6' });
  seedAskedRow(service, 'call_6');
  const refused = storeRecord(service, { callId: 'call_6', workId: 'work_6', checkpointId: 'cp_6' });
  service.parkedDecisions.close(refused.parked_id, 'denied');
  service.runtime.end('work_6', 'cancelled', 'parked_approval_denied');
  const append = service.sessionStore.appendTurnEvents;
  service.sessionStore.appendTurnEvents = () => ({ ok: false, reason: 'newer_schema' });
  assert.equal((await sweepParkedApprovals(service)).pending, 1);
  service.sessionStore.appendTurnEvents = append;
  detach();
  assert.deepEqual([timers[0].cleared, listeners.size], [true, 0]);
  await requestParkedSweep(service);
  assert.equal(service.parkedDecisions.get(refused.parked_id).status, 'closing', 'no sweep after the backend is disposed');
  assert.equal((await sweepParkedApprovals(service)).closed, 1);
});

test('sweep requests run one pass at a time, after the caller\'s step; one made during a pass joins the next', async (t) => {
  const service = createService(t);
  const [store, scopes] = [service.parkedDecisions, []];
  const list = store.list.bind(store);
  store.list = (filter) => {
    if (scopes.push(filter.session_id || 'all') && filter.session_id === 'chat_a') requestParkedSweep(service, 'chat_c');
    return list(filter);
  };
  const first = requestParkedSweep(service, 'chat_a');
  assert.equal(requestParkedSweep(service, 'chat_b'), first);
  assert.equal(requestParkedSweep(service, 'chat_a'), first);
  assert.deepEqual(scopes, []);
  await first;
  assert.deepEqual(scopes, ['chat_a', 'chat_b', 'chat_c']);
  requestParkedSweep(service, 'chat_b');
  await requestParkedSweep(service);
  assert.deepEqual(scopes.slice(3), ['all'], 'a pass over every chat covers the chats asked for');
});

test('a sweep that looks while a request is being stored does not make the store fail', async (t) => {
  const service = createService(t);
  service.runtime.run();
  const controller = offerPause(service);
  // The pause is requested and the turn checkpoints a moment later, just as a sweep looks.
  service.runtime.onPause = () => (controller.offered.suspend({ paused: true }) === true ? { status: 'requested' } : { status: 'rejected' });
  const asked = ask(service, { controller, decision: true });
  await settle();
  const [approvalId] = [...service.pendingToolApprovals.keys()];
  let swept = null;
  const wait = async () => { service.runtime.pauseOn(WORK, 'cp_1'); swept = await sweepParkedApprovals(service); };
  const stored = await parkToolApproval(service, approvalId, { trigger: 'timeout' }, { wait });
  // The sweep finds the turn paused on this call and confirms the record first; the store call takes that.
  assert.deepEqual(swept, { expired: 0, closed: 0, pending: 0, removed: 0, repaired: 1 });
  assert.equal(stored.ok, true, JSON.stringify(stored));
  assert.equal(service.parkedDecisions.get(stored.parked.parked_id).status, 'parked');
  await asked.promise;
});

// W3 audit. The checkpoint's pending call is the first call of the batch, not always the one asked about; and
// the sidecar's own checkpoint exchange can take longer than the 30 seconds the store call polls for.
test('a card on a later call of its batch, in a turn slow to pause, is still stored; the sweep keeps it after a restart', async (t) => {
  const service = createService(t);
  service.runtime.run();
  const controller = offerPause(service);
  service.runtime.onPause = () => (controller.offered.suspend({ paused: true }) === true ? { status: 'requested' } : { status: 'rejected' });
  const asked = ask(service, { controller, decision: true });
  await settle();
  const [approvalId] = [...service.pendingToolApprovals.keys()];
  let recorded;
  service.runtime.scheduler.active.get(WORK).completion = new Promise((resolve) => { recorded = resolve; });
  const storing = parkToolApproval(service, approvalId, { trigger: 'timeout' }, { settleTimeoutMs: 0 });
  await settle();
  assert.deepEqual(await asked.promise, { paused: true }, 'the card is withdrawn');
  assert.equal(service.parkedDecisions.list({ statuses: ['parking'] }).length, 1, 'past the deadline the record is kept, not dropped');
  service.runtime.pauseOn(WORK, 'cp_1', { firstCallId: 'call_0', firstToolId: 'list_dir' });
  recorded();
  const stored = await storing;
  assert.deepEqual([stored.ok, service.parkedDecisions.get(stored.parked?.parked_id)?.status], [true, 'parked'], JSON.stringify(stored));

  // The same batch, the app stopped between the record and the pause: the next sweep confirms it.
  const later = createService(t);
  later.runtime.run();
  const half = storeRecord(later, { status: 'parking' });
  later.runtime.pauseOn(WORK, 'cp_1', { firstCallId: 'call_0', firstToolId: 'list_dir' });
  assert.equal((await sweepParkedApprovals(later)).repaired, 1);
  assert.equal(later.parkedDecisions.get(half.parked_id).status, 'parked');
});
