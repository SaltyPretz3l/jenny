'use strict';
// new-test-file: row 223 Phase 5 team approvals that wait (guided deny, grace timer, parking gate, session list and snapshot parts, unattended park); chat-stream-tool-approval-parked.test.js and team-approvals.test.js are at or near their 600-line cap
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  INPUT, SESSION, STREAM, TURN, WORK, createService, offerPause, settle, storeRecord, ask,
} = require('./helpers/parked-approval-fixture');
const { CanonicalTurnEventCollector } = require('../services/backend/canonical-turn-event-collector');
const { approveToolCall, denyToolCall } = require('../services/backend/backend-chat-stream');
const { GUIDED_DENY_SCOPE } = require('../services/backend/chat-stream-tool-approval');
const { cardMayPark, parkGraceMs, parkedApprovalsEnabled } = require('../services/backend/parked-approval-gate');
const { attachParkedApprovals, closeParked, parkToolApproval } = require('../services/backend/parked-approval-service');
const { createSessionList } = require('../server/command-router-session-list');
const { buildSessionSnapshot } = require('../server/session-snapshots');
const { BOUNDED, STREAM: TEAM_STREAM, SECRET_PATH, frames, setup, startTurn } = require('./server/helpers/team-approvals-fixture');

const GUIDANCE = 'Ana (a member of this team) denied this tool call and asked you to do this instead:\nUse notes/other.md';
const resultRow = (service) => service.messages.find((message) => message.kind === 'tool_result');
const toolRow = (service) => service.messages.find((message) => message.kind === 'tool_use');
const approvalIdOf = (service) => [...service.pendingToolApprovals.keys()][0];

// ---- The waiter: a Deny with guidance --------------------------------------------------

test('a guided Deny settles the row denied, stores the guidance as the result and hands the model app_refused', async (t) => {
  assert.equal(GUIDED_DENY_SCOPE, 'guided');
  const service = createService(t);
  const asked = ask(service);
  await settle();
  assert.equal(denyToolCall(service, approvalIdOf(service), { guidance: GUIDANCE }), true);
  assert.deepEqual(await asked.promise, { approved: false, decision: 'app_refused', feedback: GUIDANCE });
  assert.deepEqual([toolRow(service).tool_call.status, toolRow(service).tool_call.approval_state], ['denied', 'denied']);
  assert.equal(JSON.stringify(resultRow(service)).includes(GUIDANCE.split('\n')[1]), true, 'the result carries the guidance');
  assert.equal(resultRow(service).tool_result.output_text, GUIDANCE);
  assert.equal(service.pendingToolApprovals.size, 0);
});

test('a plain Deny stays a plain deny, and an empty or missing guidance is a plain Deny', async (t) => {
  for (const options of [undefined, {}, { guidance: '' }, { guidance: 7 }]) {
    const service = createService(t);
    const asked = ask(service);
    await settle();
    assert.equal(denyToolCall(service, approvalIdOf(service), options), true);
    assert.equal(await asked.promise, false, JSON.stringify(options));
    assert.equal(toolRow(service).tool_call.status, 'denied');
    assert.equal(JSON.stringify(resultRow(service)).includes('asked you to do this instead'), false);
  }
});

test('guidance on a message or a plan proposal is a plain Deny, never the model\'s result', async (t) => {
  const messageApproval = { schema_version: 1, operation_id: 'op_1', envelope_sha256: 'a'.repeat(64), body: 'hello',
    one_off_only: true, destination: { session_id: 'session_2', title: 'Other', project_label: null } };
  const cases = [
    ['session_message', { tool_input: { session_id: 'session_2', message: 'hello' }, messageFields: { session_message_approval: messageApproval } }],
    ['exit_plan_mode', { tool_input: { title: 'Plan', steps: ['One'] } }],
  ];
  for (const [toolName, extra] of cases) {
    const service = createService(t);
    const controller = new AbortController();
    const { waitForToolApproval } = require('../services/backend/chat-stream-tool-handling');
    const promise = waitForToolApproval(service, STREAM, SESSION, 'req-1', { tool_call_id: 'call_1', tool_name: toolName, ...extra },
      controller, new CanonicalTurnEventCollector({ turnId: TURN, sessionId: SESSION }), { binding_id: 'binding_1' });
    await settle();
    assert.equal(service.pendingToolApprovals.size, 1, `${toolName} waits`);
    assert.equal(denyToolCall(service, approvalIdOf(service), { guidance: GUIDANCE }), true);
    const result = await promise;
    assert.notEqual(result?.decision, 'app_refused', toolName);
    assert.equal(result?.feedback, undefined, toolName);
    assert.equal(result === false || result.approved === false, true, toolName);
    assert.equal(JSON.stringify(service.messages).includes(GUIDANCE.split('\n')[1]), false, `${toolName}: the guidance is stored nowhere`);
  }
});

// ---- The waiter: the grace timer -------------------------------------------------------

// A copy of the waiter module whose timers are recorded, never run: its module-level setTimeout and clearTimeout
// are read while the module loads.
function loadWaiterWithTimers() {
  const timers = [];
  const cleared = [];
  const realSet = global.setTimeout;
  const realClear = global.clearTimeout;
  global.setTimeout = (fn, ms) => { const handle = { fn, ms, unref() { return this; } }; timers.push(handle); return handle; };
  global.clearTimeout = (handle) => { cleared.push(handle); };
  const modulePath = require.resolve('../services/backend/chat-stream-tool-approval');
  delete require.cache[modulePath];
  let waitForApproval;
  try { ({ waitForApproval } = require(modulePath)); } finally {
    global.setTimeout = realSet;
    global.clearTimeout = realClear;
    delete require.cache[modulePath];
  }
  return { waitForApproval, timers, cleared };
}

// A parkable card (its pause on offer) on a service shaped by `configure`; parkNow is a spy.
async function parkableCard(t, configure) {
  const { waitForApproval, timers, cleared } = loadWaiterWithTimers();
  const service = createService(t);
  configure(service);
  service.runtime.run();
  const controller = offerPause(service);
  const promise = waitForApproval(service, STREAM, SESSION, 'req-1', { tool_call_id: 'call_1', tool_name: 'write_file',
    tool_input: INPUT, runtime_decision: { kind: 'approval', decision_id: 'decision_1', call_id: 'call_1', execution_started: false } },
  controller, { turnId: TURN, noteEvent: (event) => event }, null, () => { throw new Error('no terminal result'); });
  await settle();
  const approvalId = approvalIdOf(service);
  const waiter = service.pendingToolApprovals.get(approvalId);
  const parked = [];
  assert.equal(typeof waiter.parkNow, 'function', 'the card may park');
  waiter.parkNow = (trigger) => { parked.push(trigger); };
  const done = async () => { controller.abort(); await promise; };
  return { service, timers, cleared, parked, approvalId, done };
}

const teamHost = (extra = {}) => (service) => {
  service.hostMode = 'server';
  service.teamParking = { mayPark: () => true, graceMs: 30_000, onParked() {}, ...extra };
};

test('a team host arms the grace timer for a card that may park; it parks the card with the timeout trigger', async (t) => {
  const card = await parkableCard(t, teamHost());
  const grace = card.timers.filter((timer) => timer.ms === 30_000);
  assert.equal(grace.length, 1);
  assert.deepEqual(card.timers.map((timer) => timer.ms).sort((a, b) => a - b), [30_000, 10 * 60 * 1000]);
  assert.deepEqual(card.parked, []);
  grace[0].fn();
  assert.deepEqual(card.parked, ['timeout']);
  await card.done();
});

test('answering before the grace ends clears the timer and parks nothing', async (t) => {
  const card = await parkableCard(t, teamHost());
  const [grace] = card.timers.filter((timer) => timer.ms === 30_000);
  assert.equal(approveToolCall(card.service, card.approvalId), true);
  await settle();
  assert.equal(card.cleared.includes(grace), true, 'the grace timer is cleared');
  assert.deepEqual(card.parked, []);
});

// Without a grace the card parks 30 s before its ten-minute window ends, ahead of Python's own timeout.
test('no grace timer without a team parking port or a positive grace', async (t) => {
  const cases = [
    ['a desktop host', () => {}],
    ['a team port without graceMs', (service) => { service.hostMode = 'server'; service.teamParking = { mayPark: () => true }; }],
    ['a zero grace', teamHost({ graceMs: 0 })],
    ['a fractional grace', teamHost({ graceMs: 1.5 })],
  ];
  for (const [name, configure] of cases) {
    const card = await parkableCard(t, configure);
    assert.deepEqual(card.timers.map((timer) => timer.ms), [10 * 60 * 1000, 10 * 60 * 1000 - 30 * 1000],
      `${name}: the ten-minute timeout and the park just before it`);
    await card.done();
  }
});

test('a card the port will not park arms no grace timer', async (t) => {
  const { waitForApproval, timers } = loadWaiterWithTimers();
  const service = createService(t);
  teamHost({ mayPark: () => false })(service);
  service.runtime.run();
  const controller = offerPause(service);
  const promise = waitForApproval(service, STREAM, SESSION, 'req-1', { tool_call_id: 'call_1', tool_name: 'write_file',
    tool_input: INPUT, runtime_decision: { kind: 'approval', decision_id: 'decision_1', call_id: 'call_1', execution_started: false } },
  controller, { turnId: TURN, noteEvent: (event) => event }, { binding_id: 'binding_1' }, () => { throw new Error('no terminal result'); });
  await settle();
  assert.equal(service.pendingToolApprovals.get(approvalIdOf(service)).parkNow, undefined);
  assert.deepEqual(timers.map((timer) => timer.ms), [10 * 60 * 1000]);
  controller.abort();
  await promise;
});

// ---- The parking gate ------------------------------------------------------------------

test('a server backend parks only once the team parking port is set; the grace is the port\'s positive integer', (t) => {
  const service = createService(t);
  const server = { ...service, hostMode: 'server' };
  assert.equal(parkedApprovalsEnabled(server), false, 'a single-owner hosted server has none');
  assert.equal(parkedApprovalsEnabled({ ...server, teamParking: {} }), false, 'a port with no mayPark is no port');
  assert.equal(parkedApprovalsEnabled({ ...server, teamParking: { mayPark: () => true } }), true);
  assert.equal(parkedApprovalsEnabled({ ...server, teamParking: { mayPark: () => true }, parkedDecisions: null }), false, 'no store');
  assert.equal(parkedApprovalsEnabled({ ...server, teamParking: { mayPark: () => true }, featureFlags: { deferred_approvals: false } }), false);
  assert.equal(parkedApprovalsEnabled(service), true, 'desktop is unchanged');
  assert.equal(parkGraceMs(server), 0);
  assert.equal(parkGraceMs({ ...server, teamParking: { mayPark: () => true } }), 0);
  for (const [graceMs, expected] of [[30_000, 30_000], [0, 0], [-5, 0], [1.5, 0], ['30000', 0], [Number.MAX_SAFE_INTEGER + 1, 0]]) {
    assert.equal(parkGraceMs({ ...server, teamParking: { mayPark: () => true, graceMs } }), expected, String(graceMs));
  }
  assert.equal(parkGraceMs({ ...service, teamParking: { mayPark: () => true, graceMs: 30_000 } }), 0, 'a desktop host ignores the port');
});

test('a team host parks a card only when the port says so, with the conversation, tool and input it asked about', (t) => {
  const service = createService(t);
  const base = { sessionId: SESSION, toolName: 'write_file', input: INPUT, storedInput: INPUT, requireExactRef: true };
  const seen = [];
  const host = (mayPark) => ({ ...service, hostMode: 'server', teamParking: { mayPark } });
  assert.equal(cardMayPark(host((args) => { seen.push(args); return true; }), base), true);
  assert.deepEqual(seen, [{ sessionId: SESSION, toolName: 'write_file', input: INPUT }]);
  for (const [name, answer] of [['false', () => false], ['a truthy non-true answer', () => 1], ['nothing', () => undefined],
    ['a throw', () => { throw new Error('no folder'); }]]) {
    assert.equal(cardMayPark(host(answer), base), false, name);
  }
  assert.equal(cardMayPark(host(() => true), { ...base, requireExactRef: false }), false, 'the port never widens the other rules');
});

// ---- Row 186 on a team host ------------------------------------------------------------

test('attachParkedApprovals: a server backend gets none unless it says team; team gets its store and a working detach', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-team-parked-attach-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const listeners = new Set();
  const cleared = [];
  const make = (extra = {}) => ({ hostMode: 'server', featureFlags: {}, on: (_name, fn) => listeners.add(fn), off: (_name, fn) => listeners.delete(fn), ...extra });
  const timers = { setTimer: () => ({ unref() {}, id: 'timer' }), clearTimer: (timer) => cleared.push(timer.id) };
  const plain = make();
  const noop = attachParkedApprovals(plain, { directory: dir, ...timers });
  assert.equal(typeof noop, 'function');
  assert.equal(plain.parkedDecisions, undefined, 'no store without team: true');
  assert.equal(listeners.size, 0);
  const off = make({ featureFlags: { deferred_approvals: false } });
  attachParkedApprovals(off, { directory: dir, team: true, ...timers });
  assert.equal(off.parkedDecisions, undefined, 'the feature flag still switches it off');
  const team = make();
  const detach = attachParkedApprovals(team, { directory: dir, team: true, ...timers });
  assert.equal(typeof team.parkedDecisions.available, 'function');
  assert.equal(team.parkedDecisions.available(), true);
  assert.equal(listeners.size, 1);
  detach();
  assert.equal(listeners.size, 0);
  assert.deepEqual(cleared, ['timer']);
});

test('closeParked changed cancels a turn still paused on the record, with its own reason; a running turn is not cancelled', async (t) => {
  const service = createService(t);
  service.runtime.run();
  service.runtime.pauseOn(WORK, 'cp_1');
  const record = storeRecord(service);
  const result = await closeParked(service, record, 'changed');
  assert.deepEqual(result, { ok: true, status: 'closing', work_id: WORK });
  assert.deepEqual(service.runtime.cancels, [{ workId: WORK, expectedRevision: 2, reason: 'parked_approval_changed' }]);
  assert.equal(service.parkedDecisions.get(record.parked_id).closing_as, 'changed');

  const running = createService(t);
  running.runtime.run();
  const resumed = storeRecord(running);
  assert.equal((await closeParked(running, resumed, 'changed')).status, 'closing');
  assert.deepEqual(running.runtime.cancels, [], 'the resumed turn stops itself: nothing to cancel');
});

test('a parked card tells the team port: approval, stream, the parked view and the input', async (t) => {
  const service = createService(t);
  const told = [];
  teamHost({ onParked: (details) => told.push(details) })(service);
  service.runtime.run();
  const asked = ask(service, { controller: offerPause(service), decision: true });
  await settle();
  const approvalId = approvalIdOf(service);
  const result = await parkToolApproval(service, approvalId, { trigger: 'timeout' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(told.length, 1);
  assert.deepEqual([told[0].approvalId, told[0].streamId, told[0].toolInput], [approvalId, STREAM, INPUT]);
  assert.deepEqual([told[0].parked.session_id, told[0].parked.call_id, told[0].parked.trigger], [SESSION, 'call_1', 'timeout']);
  assert.deepEqual(await asked.promise, { paused: true });
  // A port that throws never undoes the wait.
  const second = createService(t);
  teamHost({ onParked: () => { throw new Error('sweep failed'); } })(second);
  second.runtime.run();
  const again = ask(second, { controller: offerPause(second), decision: true });
  await settle();
  assert.equal((await parkToolApproval(second, approvalIdOf(second), { trigger: 'away' })).ok, true);
  assert.deepEqual(await again.promise, { paused: true });
});

// ---- The conversation list and the snapshot --------------------------------------------

function listing({ parked, live = [], sessions = ['session_a', 'session_b', 'session_c'], waitingCounts = true } = {}) {
  const calls = [];
  const backend = {
    listSessions: async () => sessions.map((id) => ({ session_id: id })),
    pendingToolApprovals: new Map(live.map((id, n) => [`approval_${n}`, { sessionId: id }])),
    pendingUserQuestions: new Map([['questions_1', { sessionId: 'session_b' }]]),
    ...(parked ? { parkedDecisions: { list: (query) => { calls.push(query); return parked(); } } } : {}),
  };
  const run = createSessionList({ backend, identity: () => null, allows: () => true, safeSession: (row) => row,
    safeBackendError: (error) => ({ ok: false, error: { reason: String(error?.message) } }), waitingCounts });
  return { calls, list: () => run({ request_id: 'request_1' }, {}) };
}
const waitingOf = (answer) => Object.fromEntries(answer.sessions.map((row) => [row.session_id, row.waiting]));

test('the conversation list counts the cards that wait durably with the live ones', async (t) => {
  const { calls, list } = listing({ live: ['session_a'],
    parked: () => [{ session_id: 'session_a' }, { session_id: 'session_a' }, { session_id: 'session_b' }, { session_id: 7 }, null] });
  assert.deepEqual(waitingOf(await list()), {
    session_a: { approvals: 3, questions: 0 }, session_b: { approvals: 1, questions: 1 }, session_c: { approvals: 0, questions: 0 } });
  assert.deepEqual(calls, [{ statuses: ['parked'] }], 'only the cards still waiting, one read');
  const many = listing({ parked: () => Array.from({ length: 80 }, () => ({ session_id: 'session_a' })) });
  assert.equal(waitingOf(await many.list()).session_a.approvals, 64, 'capped like the live ones');
  for (const parked of [() => { throw new Error('store gone'); }, () => null]) {
    assert.deepEqual(waitingOf(await listing({ live: ['session_a'], parked }).list()).session_a, { approvals: 1, questions: 0 });
  }
  assert.deepEqual(waitingOf(await listing({ live: ['session_a'] }).list()).session_a, { approvals: 1, questions: 0 }, 'no store');
  const off = await listing({ parked: () => [{ session_id: 'session_a' }], waitingCounts: false }).list();
  assert.equal(off.sessions.some((row) => Object.hasOwn(row, 'waiting')), false, 'the single-owner host keeps its keys');
});

function snapshotOf(reviewOf) {
  const store = { getSession: (id) => ({ id, title: 'Plan', messages: [] }) };
  const decisionAdapter = { listApprovals: () => [{ approval_id: 'approval_1', tool_name: 'write_file' }, { approval_id: 'approval_2', tool_name: 'edit_file' }],
    listQuestions: () => [] };
  return buildSessionSnapshot({ backend: { sessionStore: store }, decisionAdapter, sessionId: SESSION, revision: 'rev_1', reviewOf });
}

test('the snapshot decorates each pending approval and carries the waiting cards and the review mode, only with a review port', () => {
  const asked = [];
  const part = { decorate: (entry) => ({ ...entry, requested_reviewer: null, protected_path: entry.tool_name === 'edit_file' ? 'secrets/key.txt' : null }),
    parked_approvals: [{ parked_id: 'parked_1' }], review: { mode: 'second_eyes' } };
  const snapshot = snapshotOf((sessionId) => { asked.push(sessionId); return part; });
  assert.deepEqual(asked, [SESSION]);
  assert.deepEqual(snapshot.pending_approvals.map((entry) => [entry.approval_id, entry.requested_reviewer, entry.protected_path]),
    [['approval_1', null, null], ['approval_2', null, 'secrets/key.txt']]);
  assert.deepEqual(snapshot.parked_approvals, [{ parked_id: 'parked_1' }]);
  assert.deepEqual(snapshot.review, { mode: 'second_eyes' });
  for (const none of [undefined, () => null, () => { throw new Error('review down'); }]) {
    const plain = snapshotOf(none);
    assert.equal(Object.hasOwn(plain, 'parked_approvals'), false);
    assert.equal(Object.hasOwn(plain, 'review'), false);
    assert.equal(Object.hasOwn(plain.pending_approvals[0], 'requested_reviewer'), false);
    assert.equal(plain.pending_approvals.length, 2);
  }
});

// ---- Unattended approvals park at once --------------------------------------------------

// An approval the backend waits on, whose waiter has a parkNow spy; the same events the fixture's openApproval sends.
function openParkable(s, sessionId, call, parkNow) {
  const backend = s.h.backend;
  if (!backend.sessionStore.peekActiveTurn(sessionId)) startTurn(backend.sessionStore, sessionId, s.member('alice'));
  const approvalId = `approval_${sessionId}_${TEAM_STREAM}_${call}`;
  backend.pendingToolApprovals.set(approvalId, { approvalId, sessionId, streamId: TEAM_STREAM, callId: call, toolName: 'write_file',
    toolInput: { path: SECRET_PATH, content: 'secret content' }, messageId: 'message_tool', resolve: () => {}, parkNow });
  backend.emit('chat-stream', { type: 'tool_approval_needed', sessionId, streamId: TEAM_STREAM, approvalId, callId: call,
    toolName: 'write_file', summary: 'Write a file' });
  return approvalId;
}

test('an approval opened with no writer viewing parks at once as away; one a writer views is left alone', BOUNDED, async (t) => {
  const s = await setup(t);
  const parked = [];
  const unattended = openParkable(s, s.sP, 'call_1', (trigger) => { parked.push(['unwatched', trigger]); });
  assert.deepEqual(parked, [['unwatched', 'away']]);
  await s.look('carl', s.sP);
  openParkable(s, s.sP, 'call_2', (trigger) => { parked.push(['watched', trigger]); });
  assert.deepEqual(parked, [['unwatched', 'away']], 'a writer views it: no park');
  // The same approval seen again changes nothing.
  s.h.backend.emit('chat-stream', { type: 'tool_approval_needed', sessionId: s.sP, streamId: TEAM_STREAM, approvalId: unattended,
    callId: 'call_1', toolName: 'write_file' });
  assert.equal(parked.length, 1);
});

test('the last viewing writer leaving parks the waiting card once; a parkNow that throws does not stop the notice', BOUNDED, async (t) => {
  const s = await setup(t);
  const rae = s.h.attach('rae');
  await s.look('carl', s.sP);
  const parked = [];
  openParkable(s, s.sP, 'call_1', (trigger) => { parked.push(trigger); });
  const throwing = openParkable(s, s.sP, 'call_2', () => { throw new Error('park failed'); });
  const recheck = async () => { s.h.approvals.recheckUnattended(); await new Promise(setImmediate); };
  await recheck();
  assert.deepEqual(parked, [], 'a writer still views it');
  s.advance(46_000);
  await recheck();
  await recheck();
  assert.deepEqual(parked, ['away'], 'parked once, however often it is checked');
  assert.equal(frames(rae, 'approval_unattended').some((frame) => frame.approval_id === throwing), true,
    'the failing card still publishes its notice');
});
