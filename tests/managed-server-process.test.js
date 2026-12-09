'use strict';

// new-test-file: new module services/managed-server-process.js

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  adaptivePollIntervalMs,
  awaitForcedExit,
  createExitSignal,
  stopChildConfirmed,
  waitForChildExit,
} = require('../services/managed-server-process');

function stubChild({ pid = 7001, exitAfterMs = null, signal = null } = {}) {
  const child = { pid, killCalls: 0 };
  child.kill = () => {
    child.killCalls += 1;
    if (exitAfterMs !== null && signal) setTimeout(() => signal.mark(), exitAfterMs);
  };
  return child;
}

test('mark() sets the ref and resolves the promise, and is idempotent', async () => {
  const signal = createExitSignal();
  assert.deepEqual(signal.ref, { exited: false });
  signal.mark();
  signal.mark();
  assert.equal(signal.ref.exited, true);
  assert.equal(await signal.promise, true);
});

test('waitForChildExit resolves true on exit and false on timeout, without polling', async () => {
  const marked = createExitSignal();
  const waiting = waitForChildExit(marked, 5000);
  setTimeout(() => marked.mark(), 20);
  assert.equal(await waiting, true);
  assert.equal(await waitForChildExit(marked, 5000), true, 'an already-marked signal resolves at once');

  const never = createExitSignal();
  const started = Date.now();
  assert.equal(await waitForChildExit(never, 40), false);
  assert.ok(Date.now() - started >= 30);
  assert.equal(never.ref.exited, false);
});

test('stopChildConfirmed: an already-exited or pid-less child is confirmed without a kill', async () => {
  const exited = createExitSignal();
  exited.mark();
  const child = stubChild();
  assert.deepEqual(
    await stopChildConfirmed({ child, exitSignal: exited, timeoutMs: 500, forceKill: () => assert.fail('no force kill') }),
    { confirmed: true, forced: false, exitObserved: true }
  );
  const live = createExitSignal();
  const noPid = stubChild({ pid: 0 });
  assert.deepEqual(
    await stopChildConfirmed({ child: noPid, exitSignal: live, timeoutMs: 500, forceKill: () => assert.fail('no force kill') }),
    { confirmed: true, forced: false, exitObserved: false }
  );
  assert.equal(child.killCalls + noPid.killCalls, 0);
});

test('stopChildConfirmed: a graceful exit event confirms without a force kill', async () => {
  const exitSignal = createExitSignal();
  const child = stubChild({ exitAfterMs: 30, signal: exitSignal });
  const result = await stopChildConfirmed({
    child, exitSignal, timeoutMs: 2000, forceKill: () => assert.fail('no force kill'),
  });
  assert.deepEqual(result, { confirmed: true, forced: false, exitObserved: true });
  assert.equal(child.killCalls, 1);
});

test('stopChildConfirmed: a throwing kill() is tolerated and the wait still runs', async () => {
  const exitSignal = createExitSignal();
  const child = { pid: 7002, kill: () => { setTimeout(() => exitSignal.mark(), 10); throw new Error('already gone'); } };
  assert.deepEqual(
    await stopChildConfirmed({ child, exitSignal, timeoutMs: 2000, forceKill: () => assert.fail('no force kill') }),
    { confirmed: true, forced: false, exitObserved: true }
  );
});

test('stopChildConfirmed: a timeout force-kills, an unconfirmed force kill is not confirmed', async () => {
  const exitSignal = createExitSignal();
  const child = stubChild();
  let forced = 0;
  const result = await stopChildConfirmed({
    child, exitSignal, timeoutMs: 1, forceKill: () => { forced += 1; return false; },
  });
  assert.deepEqual(result, { confirmed: false, forced: true, exitObserved: false });
  assert.equal(forced, 1);
});

test('stopChildConfirmed: a confirmed force kill still waits for the exit event, bounded', async () => {
  const lateExit = createExitSignal();
  const lateChild = stubChild();
  const withExit = await stopChildConfirmed({
    child: lateChild,
    exitSignal: lateExit,
    timeoutMs: 1,
    forceKill: () => { setTimeout(() => lateExit.mark(), 30); return true; },
    forceExitWaitMs: 2000,
  });
  assert.deepEqual(withExit, { confirmed: true, forced: true, exitObserved: true });

});

test('stopChildConfirmed: no exit event after a force kill is confirmed only when the re-probe reads gone', async () => {
  const logs = [];
  const log = (level, event, details) => logs.push({ level, event, details });
  const gone = await stopChildConfirmed({
    child: stubChild({ pid: 7003 }),
    exitSignal: createExitSignal(),
    timeoutMs: 1,
    forceKill: () => true,
    forceExitWaitMs: 40,
    isGone: () => true,
    log,
    kind: 'ninfer',
  });
  assert.deepEqual(gone, { confirmed: true, forced: true, exitObserved: false });
  assert.deepEqual(logs, [{ level: 'WARN', event: 'ninfer.server.exit_event_missing', details: { pid: 7003 } }]);

  const alive = await stopChildConfirmed({
    child: stubChild(), exitSignal: createExitSignal(), timeoutMs: 1, forceKill: () => true, forceExitWaitMs: 40, isGone: () => false,
  });
  assert.deepEqual(alive, { confirmed: false, forced: true, exitObserved: false });

  const unknown = await stopChildConfirmed({
    child: stubChild(), exitSignal: createExitSignal(), timeoutMs: 1, forceKill: () => true, forceExitWaitMs: 40,
  });
  assert.equal(unknown.confirmed, false, 'with no probe the missing event cannot be explained');
  const throwing = await stopChildConfirmed({
    child: stubChild(), exitSignal: createExitSignal(), timeoutMs: 1, forceKill: () => true, forceExitWaitMs: 40,
    isGone: () => { throw new Error('probe failed'); },
  });
  assert.equal(throwing.confirmed, false);
});

test('awaitForcedExit: an event confirms, a missing event follows the probe, and the wait is bounded', async () => {
  const marked = createExitSignal();
  marked.mark();
  assert.equal(await awaitForcedExit({ exitSignal: marked, isGone: () => assert.fail('no probe'), waitMs: 40 }), true);
  assert.equal(await awaitForcedExit({ exitSignal: createExitSignal(), isGone: () => true, waitMs: 20 }), true);
  assert.equal(await awaitForcedExit({ exitSignal: createExitSignal(), isGone: () => false, waitMs: 20 }), false);
});

test('adaptivePollIntervalMs: 50 ms in the first second, 100 ms to 10 s, 250 ms after', () => {
  assert.deepEqual([0, 999, 1000, 9999, 10_000, 120_000].map(adaptivePollIntervalMs), [50, 50, 100, 100, 250, 250]);
  assert.equal(adaptivePollIntervalMs(-5), 50);
  assert.equal(adaptivePollIntervalMs(Number.NaN), 50);
  assert.equal(adaptivePollIntervalMs(undefined), 50);
});
