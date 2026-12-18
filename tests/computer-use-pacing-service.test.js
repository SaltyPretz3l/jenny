'use strict';
// new-test-file: row 258 Computer Use step-budget and held-click service tests

const test = require('node:test');
const assert = require('node:assert/strict');
const { helperTimeoutMs, parseInput } = require('../services/computer-use/parse-input');
const { CLICK, focused, helperError, setup } = require('./helpers/computer-use-world');

test('configured step limit snapshots per turn, counts refusals, skips malformed calls, and stops before step N+1', async () => {
  let configuredLimit = 3;
  const s = setup({ options: { getMaxStepsPerTurn: () => configuredLimit } });
  assert.equal((await s.run({ action: 'focus', name: 'game' })).status, 'done'); // step 1 (snapshotted at 3)
  configuredLimit = 10; // mid-turn change must not widen the current turn
  assert.equal((await s.run({ action: 'zoom' })).status, 'invalid'); // malformed consumes 0
  s.world.errors['input.click'] = helperError('refused', 'outside_window');
  assert.equal((await s.run(CLICK)).status, 'refused'); // step 2: refusal consumes 1
  delete s.world.errors['input.click'];
  assert.equal((await s.run(CLICK)).status, 'done'); // step 3: allowed to finish
  s.world.reset();
  const over = await s.run(CLICK); // step 4 (N+1): stopped before helper or grant
  assert.equal(over.status, 'budget');
  assert.equal(over.stepLimit, 3);
  assert.match(over.message, /Computer step limit \(3 steps per turn/);
  assert.match(over.message, /Continue/);
  assert.equal(s.world.calls.length, 0, 'step N+1 must never reach the helper');
  assert.equal((await s.run({ action: 'screenshot' })).status, 'budget', 'further calls in same turn stay stopped');
  // New owner turn snapshots the updated limit (10) and gets a fresh count.
  assert.equal((await s.run({ action: 'screenshot' }, { turnId: 'turn-2' })).status, 'done');
  for (let step = 2; step <= 10; step += 1) {
    assert.equal((await s.run({ action: 'screenshot' }, { turnId: 'turn-2' })).status, 'done', `turn-2 step ${step}`);
  }
  assert.equal((await s.run({ action: 'screenshot' }, { turnId: 'turn-2' })).status, 'budget');
});

test('step limit boundary serializes concurrent calls, isolates chats, and fails closed on restored or corrupt limits', async () => {
  const s = setup({ options: { getMaxStepsPerTurn: () => 2 } });
  await focused(s); // step 1
  s.world.reset();
  const [a, b] = await Promise.all([s.run(CLICK), s.run(CLICK)]);
  assert.deepEqual([a.status, b.status], ['done', 'budget']);
  assert.equal(s.world.ops('input.click').length, 1);

  assert.equal((await s.run({ action: 'screenshot' }, { sessionId: 'chat-2', turnId: 'turn-1' })).status, 'no_target');

  const restored = setup({ options: { getMaxStepsPerTurn: () => 5 } });
  const unknown = await restored.run({ action: 'screenshot' }, { turnId: 'restored-1', restoredTurn: true });
  assert.equal(unknown.status, 'budget');
  assert.match(unknown.message, /cannot verify how many computer steps remain/i);
  assert.equal(restored.world.calls.length, 0);
  assert.equal((await restored.run({ action: 'windows' }, { turnId: 'restored-2', restoredTurn: true, priorComputerSteps: 4 })).status, 'done');
  assert.equal((await restored.run({ action: 'windows' }, { turnId: 'restored-2', restoredTurn: true, priorComputerSteps: 4 })).status, 'budget');

  for (const badReader of [() => 0, () => -5, () => 2.5, () => 'bad', () => { throw new Error('corrupt'); }]) {
    const c = setup({ options: { getMaxStepsPerTurn: badReader } });
    for (let step = 1; step <= 60; step += 1) assert.equal((await c.run({ action: 'windows' })).status, 'done');
    const over = await c.run({ action: 'windows' });
    assert.deepEqual([over.status, over.stepLimit], ['budget', 60]);
  }
});

test('click supports optional hold_ms for single left click, scales timeout, counts as one step, and rejects unsupported combinations', async () => {
  const s = setup({ options: { getMaxStepsPerTurn: () => 3 } });
  await focused(s); // step 1
  s.world.reset();

  const held = await s.run({ action: 'click', x: 100, y: 50, hold_ms: 450 });
  assert.equal(held.status, 'done');
  assert.equal(s.world.ops('input.click')[0].args.hold_ms, 450);
  assert.equal(s.world.ops('input.click')[0].options.timeoutMs, 10450);

  const plain = await s.run({ action: 'click', x: 10, y: 20, hold_ms: 0 });
  assert.equal(plain.status, 'done');
  assert.equal('hold_ms' in s.world.ops('input.click')[1].args, false);
  assert.equal(helperTimeoutMs(parseInput({ action: 'click', x: 10, y: 20, hold_ms: 1500 }).args), 11500);
  assert.equal(helperTimeoutMs(parseInput({ action: 'click', x: 10, y: 20 }).args), 10000);

  s.world.reset();
  for (const bad of [
    { action: 'click', x: 1, y: 1, hold_ms: -1 },
    { action: 'click', x: 1, y: 1, hold_ms: 2001 },
    { action: 'click', x: 1, y: 1, hold_ms: 1.5 },
    { action: 'click', x: 1, y: 1, hold_ms: '100' },
    { action: 'click', x: 1, y: 1, button: 'right', hold_ms: 200 },
    { action: 'click', x: 1, y: 1, button: 'middle', hold_ms: 200 },
    { action: 'click', x: 1, y: 1, count: 2, hold_ms: 200 },
    { action: 'click', x: 1, y: 1, count: 3, hold_ms: 200 },
  ]) {
    assert.equal((await s.run(bad)).status, 'invalid', JSON.stringify(bad));
  }
  assert.equal(s.world.calls.length, 0);
  assert.equal((await s.run({ action: 'click', x: 10, y: 20, hold_ms: 100 })).status, 'budget');
});
