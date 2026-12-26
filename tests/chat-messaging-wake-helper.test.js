'use strict';

// new-test-file: row 257 1E wake policy for helper reports; chat-messaging-wake.test.js is at its line cap.
/* Row 257 1E: a helper's terminal report wakes its parent chat through the shared wake policy
 * (services/chat-messaging-wake.js + services/wake-policy.js): 1.5 s coalescing into one wake, the
 * 6-per-10-minute window, the durable per-root budget, and suppression for an owner-stopped helper
 * or the auto-wake setting. Fakes only: a clock, a manual coalescing timer and a recording submit. */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');

const { createWakeOps, wakeIdempotencyKey, REPORT_WAKE_PROMPT } = require('../services/chat-messaging-wake');
const { createWakePolicy } = require('../services/wake-policy');
const { createWakeBudgetStore } = require('../services/session-runtime/wake-budget');

const START_MS = Date.parse('2026-12-20T10:00:00.000Z');
const WINDOW_MS = 600000;
const PARENT = 'sess_parent';

function chat(title, extra = {}) {
  return {
    id: extra.id || title, title, session_type: 'chat', archived_at: null, lockdown: false, messaging_addressable: true,
    preferred_model: 'qwen-local', reasoning_effort: 'high', plan_mode: false, run_mode: 'ask', ...extra,
  };
}

function helper(id, root = 'root_1') {
  return {
    id, title: `Helper ${id}`, session_type: 'helper', archived_at: null, lockdown: false,
    helper_meta: { schema_version: 1, helper_id: id, parent_session_id: PARENT, root_run_id: root, depth: 1 },
  };
}

function memoryIo() {
  const files = new Map();
  return {
    readJson: (file) => (files.has(file) ? { status: 'ok', value: JSON.parse(files.get(file)) } : { status: 'missing' }),
    writeJsonAtomic: (file, value) => { files.set(file, JSON.stringify(value)); },
  };
}

function harness({ budgetStore, ownerStopped = () => false, autoWake = () => true, midTurn = null, destinations = [PARENT] } = {}) {
  const state = {
    clock: START_MS, scheduled: [], submits: [], held: [], pushes: [], logs: [], activeTurn: new Map(), work: new Set(),
    inbox: new Map(), summaries: {}, results: [], rootTurns: new Map(),
  };
  for (const id of destinations) state.summaries[id] = chat(id === PARENT ? 'Jenny' : `Chat ${id}`);
  const policy = createWakePolicy({
    now: () => state.clock,
    schedule: (fn, ms) => { const handle = { fn, ms }; state.scheduled.push(handle); return handle; },
    budgetStore,
  });
  let turn = 0;
  const ops = createWakeOps({
    wakePolicy: policy,
    getSessionSummary: (id) => state.summaries[id] || null,
    getActiveTurn: (id) => state.activeTurn.get(id) || null,
    hasSessionWork: (id) => state.work.has(id),
    readInbox: (id) => state.inbox.get(id) || [],
    submitTurn: async (request, options) => {
      state.submits.push({ request, options });
      if (state.results.length) return state.results.shift();
      turn += 1;
      return { ok: true, created: true, work_id: `work_${turn}`, turn_id: `turn_wake_${turn}` };
    },
    helperReportInfo: (envelope) => {
      const source = state.summaries[envelope.source_session_id];
      return source?.session_type === 'helper' ? { rootRunId: source.helper_meta.root_run_id,
        rootTurnId: state.rootTurns.get(source.helper_meta.root_run_id) || '' } : null;
    },
    autoWakeEnabled: autoWake,
    wakeSuppressed: (entry) => ownerStopped(entry.source_session_id) === true,
    onHeld: (event) => state.held.push(event),
    ...(midTurn ? { deliverMidTurn: (id, ids) => { state.pushes.push({ id, ids }); return midTurn(id, ids); } } : {}),
    scheduleRecheck: () => null,
    log: (level, event, details) => state.logs.push({ level, event, details }),
  });
  let n = 0;
  const deliver = (source, { destination = PARENT, kind = 'terminal_report' } = {}) => {
    n += 1;
    const envelope = {
      message_id: `msg_${String(n).padStart(4, '0')}`, kind, source_session_id: source, destination_session_id: destination,
      source_turn_id: `turn_src_${n}`, body: 'a report body',
    };
    const inbox = state.inbox.get(destination) || [];
    inbox.push({ envelope, context: { state: 'queued' } });
    state.inbox.set(destination, inbox);
    return { operation_id: `op_${n}`, state: 'delivered', envelope };
  };
  const addHelper = (id, root) => { state.summaries[id] = helper(id, root); return id; };
  // Runs every pending coalescing timer, oldest first, and answers what the last one returned.
  const fire = async () => {
    let last;
    while (state.scheduled.length) last = await state.scheduled.shift().fn();
    return last;
  };
  return { ops, state, deliver, addHelper, fire, policy };
}

const sha = (text) => createHash('sha256').update(text).digest('hex');

test('three helper reports to an idle parent inside the window give exactly one wake with the batch key', async () => {
  const { ops, state, deliver, addHelper, fire } = harness();
  const ops3 = ['h1', 'h2', 'h3'].map((id) => deliver(addHelper(id)));
  for (const op of ops3) assert.equal((await ops.onDelivered(op)).outcome, 'coalescing');
  assert.equal(state.submits.length, 0, 'nothing is submitted before the timer');
  assert.equal(state.scheduled.length, 1, 'one timer for the parent');
  assert.equal(state.scheduled[0].ms, 1500);
  assert.equal((await fire()).outcome, 'submitted');
  assert.equal(state.submits.length, 1);
  const ids = ops3.map((op) => op.envelope.message_id).sort();
  assert.equal(state.submits[0].options.idempotencyKey, `wake_${sha(ids.join(',')).slice(0, 32)}`);
  assert.match(state.submits[0].options.idempotencyKey, /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u);
  assert.equal(state.submits[0].request.prompt, REPORT_WAKE_PROMPT);
  assert.equal(state.submits[0].request.visiblePrompt, 'Woken by a report from Helper h1', 'the oldest entry builds the request');
  assert.equal(ops.stats().attempted, 3, 'every message of the batch is marked attempted');
  assert.equal((await ops.onDelivered(ops3[1])).outcome, 'duplicate');
});

test('the batch key does not depend on arrival order', async () => {
  const a = harness();
  const b = harness();
  const opsA = ['h1', 'h2'].map((id) => a.deliver(a.addHelper(id)));
  const opsB = ['h1', 'h2'].map((id) => b.deliver(b.addHelper(id)));
  for (const op of opsA) await a.ops.onDelivered(op);
  for (const op of [...opsB].reverse()) await b.ops.onDelivered(op);
  await a.fire();
  await b.fire();
  assert.equal(a.state.submits[0].options.idempotencyKey, b.state.submits[0].options.idempotencyKey);
});

test('one helper report keeps the exact single-message key', async () => {
  const { ops, state, deliver, addHelper, fire } = harness();
  const op = deliver(addHelper('h1'));
  await ops.onDelivered(op);
  await fire();
  assert.equal(state.submits[0].options.idempotencyKey, wakeIdempotencyKey(op.envelope.message_id));
  assert.equal(state.submits[0].options.idempotencyKey, `wake_${sha(op.envelope.message_id).slice(0, 32)}`);
});

test('the wake carries the parent chat\'s own stored model, effort and run mode', async () => {
  const { ops, state, deliver, addHelper, fire } = harness();
  state.summaries[PARENT] = chat('Jenny', { preferred_model: 'stored-model', reasoning_effort: 'low', run_mode: 'auto', plan_mode: true });
  await ops.onDelivered(deliver(addHelper('h1')));
  await fire();
  const { request } = state.submits[0];
  assert.equal(request.preferredModel, 'stored-model');
  assert.equal(request.reasoningEffort, 'low');
  assert.equal(request.approvalMode, 'auto_run');
  assert.equal(request.planMode, true);
  assert.equal(request.applicationTurn, 'wake');
});

test('the seventh helper wake in ten minutes is held: no submit, one onHeld, entries left unattempted', async () => {
  const { ops, state, deliver, addHelper, fire } = harness();
  for (let n = 1; n <= 6; n += 1) {
    await ops.onDelivered(deliver(addHelper(`h${n}`, `root_${n}`)));
    assert.equal((await fire()).outcome, 'submitted', `wake ${n}`);
    state.clock += 1000;
  }
  const seventh = deliver(addHelper('h7', 'root_7'));
  await ops.onDelivered(seventh);
  assert.equal((await fire()).outcome, 'held');
  assert.equal(state.submits.length, 6);
  assert.deepEqual(state.held, [{ sessionId: PARENT, reason: 'rate_limited', count: 1 }]);
  assert.equal(ops.stats().deferred, 0, 'a held wake is not deferred');
  assert.equal(ops.stats().attempted, 6, 'and not attempted');
  state.clock += WINDOW_MS;
  assert.equal((await ops.onDelivered(seventh)).outcome, 'coalescing', 'the same mail may wake once the window slides');
  assert.equal((await fire()).outcome, 'submitted');
  assert.equal(state.held.length, 1);
});

test('a batch held by the window reports the whole batch size once', async () => {
  const { ops, state, deliver, addHelper, fire, policy } = harness();
  for (let n = 0; n < 6; n += 1) policy.record('helper', PARENT);
  for (const id of ['h1', 'h2', 'h3']) await ops.onDelivered(deliver(addHelper(id)));
  await fire();
  assert.equal(state.submits.length, 0);
  assert.deepEqual(state.held, [{ sessionId: PARENT, reason: 'rate_limited', count: 3 }]);
});

test('twelve wakes for one root exhaust it, and a new ops instance on the same budget store is held', async () => {
  const destinations = Array.from({ length: 13 }, (_unused, n) => `sess_p${n}`);
  const io = memoryIo();
  const budgetStore = createWakeBudgetStore({ io, root: 'runtime', now: () => START_MS });
  const first = harness({ budgetStore, destinations });
  for (let n = 0; n < 12; n += 1) {
    const helperId = first.addHelper(`h${n}`, 'root_busy');
    await first.ops.onDelivered(first.deliver(helperId, { destination: destinations[n] }));
    assert.equal((await first.fire()).outcome, 'submitted', `wake ${n + 1}`);
  }
  assert.equal(first.state.submits.length, 12);
  await first.ops.onDelivered(first.deliver(first.addHelper('h12', 'root_busy'), { destination: destinations[12] }));
  assert.equal((await first.fire()).outcome, 'held');
  assert.equal(first.state.submits.length, 12);
  assert.deepEqual(first.state.held, [{ sessionId: destinations[12], reason: 'budget_exhausted', count: 1 }]);

  const second = harness({ budgetStore: createWakeBudgetStore({ io, root: 'runtime', now: () => START_MS }), destinations });
  await second.ops.onDelivered(second.deliver(second.addHelper('h99', 'root_busy'), { destination: destinations[0] }));
  assert.equal((await second.fire()).outcome, 'held', 'a restart does not reset the budget');
  assert.equal(second.state.held[0].reason, 'budget_exhausted');
  await second.ops.onDelivered(second.deliver(second.addHelper('h100', 'root_fresh'), { destination: destinations[1] }));
  assert.equal((await second.fire()).outcome, 'submitted', 'another root is untouched');
});

test('a refused or replayed submit charges nothing', async () => {
  const budgetStore = createWakeBudgetStore({ io: null, now: () => START_MS });
  const { ops, state, deliver, addHelper, fire, policy } = harness({ budgetStore });
  state.results.push({ ok: false, reason: 'runtime_unavailable' }, { ok: true, created: false, turn_id: 'turn_old' });
  await ops.onDelivered(deliver(addHelper('h1', 'root_1')));
  assert.equal((await fire()).outcome, 'refused');
  await ops.onDelivered(deliver(addHelper('h2', 'root_1')));
  assert.equal((await fire()).outcome, 'submitted');
  assert.equal(budgetStore.count('root_1'), 0, 'neither the refusal nor the replay counted');
  assert.equal(policy.check('helper', PARENT).ok, true, 'and neither entered the window');
  await ops.onDelivered(deliver(addHelper('h3', 'root_1')));
  await fire();
  assert.equal(budgetStore.count('root_1'), 1, 'a created submit is charged once');
});

test('a batch charges each distinct root once', async () => {
  const budgetStore = createWakeBudgetStore({ io: null, now: () => START_MS });
  const { ops, deliver, addHelper, fire } = harness({ budgetStore });
  for (const [id, root] of [['h1', 'root_a'], ['h2', 'root_a'], ['h3', 'root_b']]) await ops.onDelivered(deliver(addHelper(id, root)));
  await fire();
  assert.equal(budgetStore.count('root_a'), 1);
  assert.equal(budgetStore.count('root_b'), 1);
});

test('an owner-stopped helper wakes nothing and pushes nothing, whatever the parent is doing', async () => {
  const stopped = new Set(['h_stop']);
  const { ops, state, deliver, addHelper, fire } = harness({ ownerStopped: (id) => stopped.has(id), midTurn: () => ({ ok: true }) });
  const op = deliver(addHelper('h_stop'));
  assert.equal((await ops.onDelivered(op)).outcome, 'suppressed');
  assert.equal(state.scheduled.length, 0, 'no timer');
  state.activeTurn.set(PARENT, { turn_id: 'turn_live' });
  assert.equal((await ops.onDelivered(deliver('h_stop'))).outcome, 'suppressed');
  assert.equal(state.pushes.length, 0, 'no mid-turn push into a live parent');
  assert.equal(state.submits.length, 0);
  assert.equal(ops.stats().deferred, 0);
  const suppressed = state.logs.filter((entry) => entry.event === 'chat_messaging.wake_suppressed');
  assert.equal(suppressed.length, 2);
  assert.equal(suppressed[0].details.reason, 'owner_stopped');
  assert.deepEqual(Object.keys(suppressed[0].details).sort(), ['destination_session_id', 'kind', 'message_id', 'reason']);
  await fire();
  assert.equal(state.submits.length, 0);
});

test('a helper that was not stopped still wakes beside a stopped one', async () => {
  const { ops, state, deliver, addHelper, fire } = harness({ ownerStopped: (id) => id === 'h_stop' });
  addHelper('h_stop');
  await ops.onDelivered(deliver('h_stop'));
  await ops.onDelivered(deliver(addHelper('h_ok')));
  await fire();
  assert.equal(state.submits.length, 1);
  assert.match(state.submits[0].request.visiblePrompt, /Helper h_ok$/);
});

test('with the auto-wake setting off a helper report wakes nothing and stays queued', async () => {
  let on = false;
  const { ops, state, deliver, addHelper, fire } = harness({ autoWake: () => on });
  const op = deliver(addHelper('h1'));
  assert.equal((await ops.onDelivered(op)).outcome, 'suppressed');
  assert.equal(state.scheduled.length, 0);
  await fire();
  assert.equal(state.submits.length, 0);
  assert.equal(state.logs.find((entry) => entry.event === 'chat_messaging.wake_suppressed').details.reason, 'auto_wake_off');
  assert.equal(state.inbox.get(PARENT)[0].context.state, 'queued', 'the mail is untouched');
  on = true;
  assert.equal((await ops.onDelivered(op)).outcome, 'coalescing', 'turning it back on wakes the next delivery');
});

test('a non-helper report and ordinary mail still wake at once with no coalescing delay', async () => {
  const { ops, state, deliver, addHelper } = harness({ autoWake: () => false, ownerStopped: () => true, destinations: [PARENT, 'sess_other'] });
  state.summaries.sess_peer = chat('Peer');
  const report = deliver('sess_peer', { kind: 'terminal_report' });
  assert.equal((await ops.onDelivered(report)).outcome, 'submitted');
  const mail = deliver('sess_peer', { kind: 'user_message', destination: 'sess_other' });
  assert.equal((await ops.onDelivered(mail)).outcome, 'submitted');
  assert.equal(state.scheduled.length, 0, 'no timer was ever scheduled');
  assert.equal(state.submits.length, 2);
  assert.equal(state.submits[0].options.idempotencyKey, wakeIdempotencyKey(report.envelope.message_id));
  assert.equal(state.submits[1].options.idempotencyKey, wakeIdempotencyKey(mail.envelope.message_id));
  assert.ok(addHelper);
});

test('ordinary mail and non-helper reports are not rate limited', async () => {
  const destinations = [PARENT];
  const { ops, state, deliver } = harness({ destinations });
  state.summaries.sess_peer = chat('Peer');
  for (let n = 0; n < 10; n += 1) {
    assert.equal((await ops.onDelivered(deliver('sess_peer', { kind: 'terminal_report' }))).outcome, 'submitted');
  }
  assert.equal(state.submits.length, 10);
  assert.equal(state.held.length, 0);
});

test('a busy parent takes helper reports through the live-turn push at once, with no timer', async () => {
  const { ops, state, deliver, addHelper } = harness({ midTurn: () => ({ ok: true }) });
  state.activeTurn.set(PARENT, { turn_id: 'turn_live' });
  const op = deliver(addHelper('h1'));
  assert.equal((await ops.onDelivered(op)).outcome, 'delivered_mid_turn');
  assert.equal(state.scheduled.length, 0);
  assert.deepEqual(state.pushes, [{ id: PARENT, ids: [op.envelope.message_id] }]);
  assert.equal(ops.stats().deferred, 1, 'the settle still decides what the turn did not read');
});

test('a parent that turned busy while the batch waited takes each report through the busy path', async () => {
  const { ops, state, deliver, addHelper, fire } = harness({ midTurn: () => ({ ok: true }) });
  const first = deliver(addHelper('h1'));
  const second = deliver(addHelper('h2'));
  await ops.onDelivered(first);
  await ops.onDelivered(second);
  state.activeTurn.set(PARENT, { turn_id: 'turn_user' });
  await fire();
  assert.equal(state.submits.length, 0);
  assert.deepEqual(state.pushes.map((push) => push.ids[0]), [first.envelope.message_id, second.envelope.message_id]);
  assert.equal(ops.stats().deferred, 2);
});

test('a batch whose mail the parent already admitted is forgotten, not woken', async () => {
  const { ops, state, deliver, addHelper, fire } = harness();
  const op = deliver(addHelper('h1'));
  await ops.onDelivered(op);
  state.inbox.get(PARENT)[0].context = { state: 'included' };
  assert.equal((await fire()).outcome, 'none');
  assert.equal(state.submits.length, 0);
});

test('a deferred helper report woken by the settle drain passes the same check', async () => {
  const { ops, state, deliver, addHelper, policy } = harness({ midTurn: () => ({ ok: false, reason: 'no_live_stream' }) });
  state.activeTurn.set(PARENT, { turn_id: 'turn_user' });
  await ops.onDelivered(deliver(addHelper('h1')));
  assert.equal(ops.stats().deferred, 1);
  state.activeTurn.clear();
  for (let n = 0; n < 6; n += 1) policy.record('helper', PARENT);
  assert.equal((await ops.onTurnSettled(PARENT)).outcome, 'held');
  assert.equal(state.submits.length, 0);
  assert.deepEqual(state.held, [{ sessionId: PARENT, reason: 'rate_limited', count: 1 }]);
  assert.equal(ops.stats().deferred, 0, 'the mail stays queued in the inbox, not in the deferred set');
});

test('the settle drain wakes a deferred helper report within the budget and charges it', async () => {
  const budgetStore = createWakeBudgetStore({ io: null, now: () => START_MS });
  const { ops, state, deliver, addHelper } = harness({ budgetStore, midTurn: () => ({ ok: false, reason: 'no_live_stream' }) });
  state.activeTurn.set(PARENT, { turn_id: 'turn_user' });
  await ops.onDelivered(deliver(addHelper('h1', 'root_d')));
  state.activeTurn.clear();
  assert.equal((await ops.onTurnSettled(PARENT)).outcome, 'submitted');
  assert.equal(budgetStore.count('root_d'), 1);
});

test('the settle drain drops a deferred helper report whose helper was stopped meanwhile', async () => {
  const stopped = new Set();
  const { ops, state, deliver, addHelper } = harness({ ownerStopped: (id) => stopped.has(id), midTurn: () => ({ ok: false, reason: 'no_live_stream' }) });
  state.activeTurn.set(PARENT, { turn_id: 'turn_user' });
  await ops.onDelivered(deliver(addHelper('h1')));
  stopped.add('h1');
  state.activeTurn.clear();
  assert.equal((await ops.onTurnSettled(PARENT)).outcome, 'none');
  assert.equal(state.submits.length, 0);
});

test('the kill switch and an ineligible parent leave a coalesced batch queued', async () => {
  const { ops, state, deliver, addHelper, fire } = harness();
  await ops.onDelivered(deliver(addHelper('h1')));
  state.summaries[PARENT] = chat('Jenny', { archived_at: '2026-12-20T09:00:00.000Z' });
  assert.equal((await fire()).outcome, 'ineligible');
  assert.equal(state.submits.length, 0);
  assert.equal(ops.stats().deferred, 0);
  assert.equal(state.held.length, 0, 'ineligible is not a held wake');
});

// ---------- through the desktop wiring: real store and mail, a helper's settled report ----------

const { createFixture } = require('./helpers/chat-messaging-service-fixture');
const { createSessionMailStore } = require('../services/backend/session-mail-store');
const { finishTerminalReport, prepareTerminalReport } = require('../services/backend/session-report-admission');
const { reserveReportBack } = require('../services/backend/session-report-records');

const HEX = 'b'.repeat(64);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function wiredSetup(t) {
  const f = createFixture(t);
  const parent = f.sessionId('Parent chat', { projectId: 'project_a' });
  const helperId = `sess_child_${'1'.repeat(64)}`;
  f.store.createSessionWithId(helperId, {
    title: 'Helper one', projectId: 'project_a', sessionType: 'helper',
    helperMeta: { schema_version: 1, helper_id: `childwork_${'1'.repeat(64)}`, parent_session_id: parent,
      root_run_id: `rootrun_${HEX}`, depth: 1, specialist_ref: null, promoted_from: null },
  });
  const mail = createSessionMailStore(f.store);
  let turns = 0;
  // The helper's turn ends and its report slot converts into a terminal_report in the parent's inbox.
  const finishHelperTurn = async (rendererPayload = {}, kind = 'complete') => {
    turns += 1;
    const turnId = `turn_helper_${turns}`;
    const reserved = mail.mutate(helperId, ({ mail: current, session }) => {
      const next = reserveReportBack(current, {
        childSessionId: helperId, childIncarnation: session.session_incarnation, parentSessionId: parent,
        parentIncarnation: f.store.getSession(parent).session_incarnation, messageId: `msg_slot_${turns}`, turnId, now: new Date(),
      });
      return next.mail ? { mail: next.mail } : { abort: { reason: next.skip || next.refused } };
    });
    assert.equal(reserved.ok, true);
    const ctx = {
      service: { sessionStore: f.store, chatMessages: f.service, _emitServiceLog() {} },
      turnLease: { identity: { sessionId: helperId, turnId, userMessageId: `user_${turnId}` } },
      assistantText: 'The helper found three files.', completion: {},
    };
    const report = prepareTerminalReport(ctx, { kind, mutation: { messages: [{ role: 'assistant' }] }, rendererPayload });
    assert.ok(report, 'the settle finds the helper\'s reservation');
    finishTerminalReport(ctx, report, { handled: true, result: { durableTerminal: true } });
    await pause(20);
    return report;
  };
  return { f, parent, helperId, finishHelperTurn };
}

test('wiring: a helper report wakes its parent once, after the coalescing window, under the parent\'s own settings', async (t) => {
  const { f, parent, finishHelperTurn } = wiredSetup(t);
  await finishHelperTurn();
  assert.equal(f.wakes.length, 0, 'not before the 1.5 s window ends');
  assert.equal(f.backend.wakePolicy.stats().pending, 1);
  await pause(1700);
  assert.equal(f.wakes.length, 1);
  assert.equal(f.wakes[0].request.sessionId, parent);
  assert.equal(f.wakes[0].request.prompt, REPORT_WAKE_PROMPT);
  assert.equal(f.wakes[0].request.approvalMode, 'prompt');
});

test('wiring: a helper the control service saw stopped by the owner wakes nothing', async (t) => {
  const { f, helperId, finishHelperTurn } = wiredSetup(t);
  f.backend.subagentControl = { wasOwnerStopped: (id) => id === helperId };
  await finishHelperTurn();
  assert.equal(f.backend.wakePolicy.stats().pending, 0, 'no timer for a recorded stop');
  assert.ok(f.logs.some(([, event, details]) => event === 'chat_messaging.wake_suppressed' && details.reason === 'owner_stopped'));
  assert.equal(f.wakes.length, 0);
});

test('wiring: the Settings toggle and the feature flag turn the helper wake off', async (t) => {
  const { f, finishHelperTurn } = wiredSetup(t);
  f.backend.configService = { getChatUiState: () => ({ helpersWakeJenny: false }) };
  await finishHelperTurn();
  assert.equal(f.backend.wakePolicy.stats().pending, 0);
  f.backend.configService = { getChatUiState: () => ({ helpersWakeJenny: true }) };
  f.backend.featureFlags = { ...f.backend.featureFlags, subagent_auto_wake: false };
  await finishHelperTurn();
  assert.equal(f.backend.wakePolicy.stats().pending, 0);
  assert.equal(f.wakes.length, 0);
  const reasons = f.logs.filter(([, event]) => event === 'chat_messaging.wake_suppressed').map(([, , details]) => details.reason);
  assert.deepEqual(reasons, ['auto_wake_off', 'auto_wake_off']);
});

test('wiring: a wake held by the window tells the control service once and leaves the report queued', async (t) => {
  const { f, parent, finishHelperTurn } = wiredSetup(t);
  const notes = [];
  f.backend.subagentControl = { noteWakeHeld: (event) => notes.push(event) };
  for (let n = 0; n < 6; n += 1) f.backend.wakePolicy.record('helper', parent);
  await finishHelperTurn();
  await pause(1700);
  assert.equal(f.wakes.length, 0);
  assert.deepEqual(notes, [{ sessionId: parent, reason: 'rate_limited', count: 1 }]);
  const reports = f.store.getSession(parent).session_mail.inbox.filter((record) => record.envelope.kind === 'terminal_report');
  assert.equal(reports.length, 1);
  assert.equal(reports[0].context.state, 'queued');
});

test('wiring: a throwing control service never breaks the held wake', async (t) => {
  const { f, parent, finishHelperTurn } = wiredSetup(t);
  f.backend.subagentControl = { noteWakeHeld: () => { throw new Error('boom'); } };
  for (let n = 0; n < 6; n += 1) f.backend.wakePolicy.record('helper', parent);
  await finishHelperTurn();
  await pause(1700);
  assert.equal(f.wakes.length, 0);
});

test('a root past its budget holds only its own reports; the rest of the batch still wakes', async () => {
  const budgetStore = createWakeBudgetStore({ io: null, now: () => START_MS });
  for (let i = 0; i < 12; i += 1) budgetStore.charge('root_spent');
  const { ops, state, deliver, addHelper, fire } = harness({ budgetStore });
  await ops.onDelivered(deliver(addHelper('h1', 'root_spent')));
  await ops.onDelivered(deliver(addHelper('h2', 'root_ok')));
  assert.equal((await fire()).outcome, 'submitted');
  assert.equal(state.submits.length, 1);
  assert.equal(state.submits[0].request.visiblePrompt, 'Woken by a report from Helper h2', 'the spent root is left out');
  assert.deepEqual(state.held, [{ sessionId: PARENT, reason: 'budget_exhausted', count: 1 }]);
  assert.equal(budgetStore.count('root_ok'), 1);
  assert.equal(budgetStore.count('root_spent'), 12, 'a held root is not charged again');
});

test('a batch whose every root is spent is held, and its mail stays queued', async () => {
  const budgetStore = createWakeBudgetStore({ io: null, now: () => START_MS });
  for (let i = 0; i < 12; i += 1) budgetStore.charge('root_spent');
  const { ops, state, deliver, addHelper, fire } = harness({ budgetStore });
  await ops.onDelivered(deliver(addHelper('h1', 'root_spent')));
  assert.deepEqual(await fire(), { outcome: 'held', reason: 'budget_exhausted' });
  assert.equal(state.submits.length, 0);
});

test('a setting turned off during the coalescing window still stops the wake when the timer fires', async () => {
  let on = true;
  const { ops, state, deliver, addHelper, fire } = harness({ autoWake: () => on });
  assert.equal((await ops.onDelivered(deliver(addHelper('h1')))).outcome, 'coalescing');
  on = false;
  assert.deepEqual(await fire(), { outcome: 'none' });
  assert.equal(state.submits.length, 0);
  assert.ok(state.logs.some((entry) => entry.event === 'chat_messaging.wake_suppressed' && entry.details.reason === 'auto_wake_off'));
});

test('with the setting off a live parent turn still takes a helper report; only an idle wake is off', async () => {
  const { ops, state, deliver, addHelper } = harness({ autoWake: () => false, midTurn: () => ({ ok: true }) });
  state.activeTurn.set(PARENT, { turn_id: 'turn_live' });
  assert.equal((await ops.onDelivered(deliver(addHelper('h1')))).outcome, 'delivered_mid_turn');
  assert.equal(state.pushes.length, 1);
  state.activeTurn.delete(PARENT);
  assert.equal((await ops.onDelivered(deliver(addHelper('h2')))).reason, 'auto_wake_off');
  assert.equal(state.submits.length, 0);
});

// JB-300: helper `id` of a run whose chat turn is `turnId`.
function helperOfTurn(h, id, turnId) {
  h.state.rootTurns.set(`root_${id}`, turnId);
  return h.addHelper(id, `root_${id}`);
}

test('JB-300: a chat that starts a helper from each of its own wakes stops at the depth cap, however slowly', async () => {
  const h = harness();
  const outcomes = [];
  for (const [id, turnId] of [['h1', 'turn_owner'], ['h2', 'turn_wake_1'], ['h3', 'turn_wake_2'], ['h4', 'turn_wake_3']]) {
    h.state.clock += WINDOW_MS + 1; // the rate window never fills
    await h.ops.onDelivered(h.deliver(helperOfTurn(h, id, turnId)));
    outcomes.push((await h.fire()).outcome);
  }
  assert.deepEqual(outcomes, ['submitted', 'submitted', 'submitted', 'held']);
  assert.deepEqual(['turn_wake_1', 'turn_wake_2', 'turn_wake_3'].map(h.ops.depthForTurn), [1, 2, 3]);
  assert.deepEqual(h.state.held, [{ sessionId: PARENT, reason: 'depth_exceeded', count: 1 }], 'the person is told');
  // A helper of the person's next turn wakes the chat again, and that wake reads the held report too.
  await h.ops.onDelivered(h.deliver(helperOfTurn(h, 'h5', 'turn_owner_2')));
  assert.equal((await h.fire()).outcome, 'submitted');
});

test('JB-300: a batch holds only the reports past the cap; the rest wake', async () => {
  const h = harness();
  h.ops.noteWakeTurn('turn_deep', 3);
  await h.ops.onDelivered(h.deliver(helperOfTurn(h, 'deep', 'turn_deep')));
  await h.ops.onDelivered(h.deliver(helperOfTurn(h, 'fresh', 'turn_owner')));
  assert.equal((await h.fire()).outcome, 'submitted');
  assert.equal(h.state.submits[0].request.visiblePrompt, 'Woken by a report from Helper fresh');
  assert.deepEqual(h.state.held, [{ sessionId: PARENT, reason: 'depth_exceeded', count: 1 }]);
});

test('JB-300: a live turn takes a report past the cap, and helper reports never use up its depth', async () => {
  const h = harness({ midTurn: () => ({ ok: true }) });
  h.ops.noteWakeTurn('turn_deep', 3);
  h.state.activeTurn.set(PARENT, { turn_id: 'turn_live' });
  assert.equal((await h.ops.onDelivered(h.deliver(helperOfTurn(h, 'deep', 'turn_deep')))).outcome, 'delivered_mid_turn');
  assert.equal(h.ops.depthForTurn('turn_live'), 0);
  h.state.activeTurn.delete(PARENT); // unread when the turn ended: it waits for the person
  assert.deepEqual(await h.ops.onTurnSettled(PARENT), { outcome: 'held', reason: 'depth_exceeded' });
  assert.equal(h.state.submits.length, 0);
});

test('a held helper report does not hold back an ordinary message that waited beside it', async () => {
  for (const hold of ['depth_exceeded', 'rate_limited']) {
    const h = harness({ midTurn: () => ({ ok: false, reason: 'no_live_stream' }), destinations: [PARENT, 'sess_other'] });
    if (hold === 'depth_exceeded') h.ops.noteWakeTurn('turn_deep', 3);
    h.state.activeTurn.set(PARENT, { turn_id: 'turn_live' });
    await h.ops.onDelivered(h.deliver(helperOfTurn(h, 'first', 'turn_deep')));
    await h.ops.onDelivered(h.deliver('sess_other', { kind: 'agent_message' }));
    h.state.activeTurn.clear();
    if (hold === 'rate_limited') for (let n = 0; n < 6; n += 1) h.policy.record('helper', PARENT);
    assert.equal((await h.ops.onTurnSettled(PARENT)).outcome, 'submitted', hold);
    assert.equal(h.state.submits.length, 1);
    assert.deepEqual(h.state.held.map((event) => event.reason), [hold]);
  }
});

test('JB-300 wiring: a report\'s depth comes from the chat turn in its run\'s lineage record', async (t) => {
  const { f, finishHelperTurn } = wiredSetup(t);
  const depths = () => f.logs.filter(([, event]) => event === 'chat_messaging.wake_submitted').map(([, , details]) => details.depth);
  const asked = [];
  let rootTurn = 'turn_owner';
  f.backend.sessionRuntime.lineageStore = { get: (id) => { asked.push(id); return { root_turn_id: rootTurn }; } };
  const submit = f.backend.sessionRuntime.submitApplicationTurn;
  f.backend.sessionRuntime.submitApplicationTurn = async (...args) => {
    const answer = await submit(...args);
    rootTurn = answer.turn_id;
    return answer;
  };
  await finishHelperTurn();
  await pause(1700);
  await finishHelperTurn();
  await pause(1700);
  assert.deepEqual(depths(), [1, 2]);
  assert.ok(asked.every((id) => id === `rootrun_${HEX}`));
});
