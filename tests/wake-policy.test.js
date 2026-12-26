'use strict';

/* Row 257 1E: the one wake policy both wake paths share (services/wake-policy.js): per-source rate
 * windows, the durable root-run budget and per-key coalescing. Fakes only: a clock and a manual scheduler. */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createWakePolicy, sharedWakePolicy } = require('../services/wake-policy');
const { createWakeBudgetStore } = require('../services/session-runtime/wake-budget');

const WINDOW_MS = 600000;

function memoryIo() {
  const files = new Map();
  return {
    files,
    readJson: (file) => (files.has(file) ? { status: 'ok', value: JSON.parse(files.get(file)) } : { status: 'missing' }),
    writeJsonAtomic: (file, value) => { files.set(file, JSON.stringify(value)); },
  };
}

function harness(options = {}) {
  const state = { clock: 1000000, scheduled: [] };
  const policy = createWakePolicy({
    now: () => state.clock,
    schedule: (fn, ms) => { const handle = { fn, ms, cleared: false }; state.scheduled.push(handle); return handle; },
    ...options,
  });
  return { policy, state };
}

test('the helper window counts per session and the seventh wake inside ten minutes is refused', () => {
  const { policy, state } = harness();
  for (let n = 0; n < 6; n += 1) {
    assert.deepEqual(policy.check('helper', 'sess_a'), { ok: true });
    policy.record('helper', 'sess_a');
  }
  const refused = policy.check('helper', 'sess_a');
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'rate_limited');
  assert.deepEqual(policy.check('helper', 'sess_b'), { ok: true }, 'another parent chat has its own window');
  state.clock += WINDOW_MS + 1;
  assert.deepEqual(policy.check('helper', 'sess_a'), { ok: true }, 'the window slides');
});

test('check only reads: an unrecorded check never fills the window', () => {
  const { policy } = harness();
  for (let n = 0; n < 20; n += 1) assert.equal(policy.check('helper', 'sess_a').ok, true);
});

test('each source has its own window and an unlimited source never refuses', () => {
  const { policy } = harness();
  for (let n = 0; n < 6; n += 1) policy.record('helper', 'sess_a');
  assert.equal(policy.check('helper', 'sess_a').ok, false);
  assert.equal(policy.check('background_job', 'sess_a').ok, true, 'the job window is separate');
  for (let n = 0; n < 50; n += 1) policy.record('message', 'sess_a');
  assert.deepEqual(policy.check('message', 'sess_a'), { ok: true });
  for (let n = 0; n < 6; n += 1) policy.record('background_job', 'sess_a');
  assert.equal(policy.check('background_job', 'sess_a').reason, 'rate_limited');
});

test('custom rate limits replace the defaults', () => {
  const { policy } = harness({ rateLimits: { background_job: { max: 1, windowMs: 1000 } } });
  policy.record('background_job', 'sess_a');
  assert.equal(policy.check('background_job', 'sess_a').reason, 'rate_limited');
});

test('a root is exhausted after 12 charges, and stays exhausted across a fresh store on the same IO', () => {
  const io = memoryIo();
  const storeA = createWakeBudgetStore({ io, root: 'runtime', now: () => 1 });
  const { policy } = harness({ budgetStore: storeA });
  for (let n = 0; n < 12; n += 1) {
    assert.equal(policy.check('helper', `sess_${n}`, { rootRunIds: ['root_1'] }).ok, true, `wake ${n + 1}`);
    policy.record('helper', `sess_${n}`, { rootRunIds: ['root_1'] });
  }
  assert.deepEqual(policy.check('helper', 'sess_next', { rootRunIds: ['root_1'] }), { ok: false, reason: 'budget_exhausted' });
  assert.equal(policy.check('helper', 'sess_next', { rootRunIds: ['root_2'] }).ok, true, 'another root is unaffected');
  assert.deepEqual([policy.exhausted('root_1'), policy.exhausted('root_2'), policy.exhausted('')], [true, false, false]);
  assert.equal(policy.check('helper', 'sess_next').ok, true, 'a report with no root id is never budgeted');
  const fresh = harness({ budgetStore: createWakeBudgetStore({ io, root: 'runtime', now: () => 2 }) }).policy;
  assert.equal(fresh.check('helper', 'sess_next', { rootRunIds: ['root_1'] }).reason, 'budget_exhausted');
});

test('record charges each distinct root once, and only for helper wakes', () => {
  const io = memoryIo();
  const budgetStore = createWakeBudgetStore({ io, root: 'runtime', now: () => 1 });
  const { policy } = harness({ budgetStore });
  policy.record('helper', 'sess_a', { rootRunIds: ['root_1', 'root_1', 'root_2'] });
  assert.equal(budgetStore.count('root_1'), 1);
  assert.equal(budgetStore.count('root_2'), 1);
  policy.record('background_job', 'sess_a', { rootRunIds: ['root_1'] });
  policy.record('message', 'sess_a', { rootRunIds: ['root_1'] });
  assert.equal(budgetStore.count('root_1'), 1);
});

test('coalesce schedules one run per key and later calls join it', () => {
  const { policy, state } = harness();
  const runs = [];
  policy.coalesce('helper:sess_a', () => runs.push('a1'));
  policy.coalesce('helper:sess_a', () => runs.push('a2'));
  policy.coalesce('helper:sess_b', () => runs.push('b1'));
  assert.equal(state.scheduled.length, 2);
  assert.equal(state.scheduled[0].ms, 1500);
  state.scheduled[0].fn();
  assert.deepEqual(runs, ['a1'], 'the first caller\'s function runs once');
  policy.coalesce('helper:sess_a', () => runs.push('a3'));
  assert.equal(state.scheduled.length, 3, 'after the run a new call starts a new batch');
});

test('a throwing run never escapes the timer, and the key is free again after it', () => {
  const { policy, state } = harness();
  policy.coalesce('k', () => { throw new Error('boom'); });
  assert.doesNotThrow(() => state.scheduled[0].fn());
  assert.equal(policy.coalesce('k', () => {}), true);
});

test('JB-330: only windows that ran out are swept, and a pending timer is never evicted', () => {
  const { policy, state } = harness();
  for (let n = 0; n < 6; n += 1) policy.record('helper', 'sess_first');
  for (let n = 0; n < 400; n += 1) policy.record('helper', `sess_${n}`);
  assert.equal(policy.check('helper', 'sess_first').reason, 'rate_limited', 'a live window survives 400 other chats');
  state.clock += 600001;
  policy.record('helper', 'sess_later');
  assert.equal(policy.stats().windows, 1);
  for (let n = 0; n < 400; n += 1) policy.coalesce(`key_${n}`, () => {});
  assert.equal(policy.coalesce('key_0', () => {}), false, 'its timer still runs, so the call joins it');
  for (const { fn } of [...state.scheduled]) fn();
  assert.equal(policy.stats().pending, 0);
});

test('the shared policy is built once per backend, and charges made before the runtime store exists carry over', () => {
  const files = new Map();
  const io = {
    readJson: (file) => (files.has(file) ? { status: 'ok', value: JSON.parse(files.get(file)) } : { status: 'missing' }),
    writeJsonAtomic: (file, value) => { files.set(file, JSON.stringify(value)); },
  };
  const backendService = {};
  const policy = sharedWakePolicy(backendService);
  assert.equal(sharedWakePolicy(backendService), policy, 'both wake paths get the same policy');
  for (let i = 0; i < 11; i += 1) policy.record('helper', 'sess_a', { rootRunIds: ['root_early'] });
  assert.equal(policy.exhausted('root_early'), false);
  backendService.sessionRuntime = { store: { io, root: 'runtime' } };
  policy.record('helper', 'sess_b', { rootRunIds: ['root_early'] });
  assert.equal(policy.exhausted('root_early'), true, 'the eleven early charges were handed over');
  assert.equal(files.size, 1, 'the count is now on disk');
});
