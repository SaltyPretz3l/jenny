'use strict';

// new-test-file: row 257 audit A3, a new module (settlement-persistence.js); scheduler.test.js is at the line cap.
const test = require('node:test');
const assert = require('node:assert/strict');
const { harness } = require('../helpers/session-runtime-scheduler-harness');

// Row 257 audit A3: a proven outcome whose terminal write failed is persisted by a
// bounded retry, which frees the lane without starting the producer again.
function persistenceFailureHarness(t, failures) {
  const timers = [];
  const h = harness(t, { setTimer: (fn, ms) => { timers.push({ fn, ms }); return null; } });
  const write = h.store.io.writeJsonAtomic;
  let remaining = failures;
  h.store.io.writeJsonAtomic = (filePath, value) => {
    if (filePath === h.store.journalPath && value.record.status === 'completed' && remaining-- > 0) {
      throw new Error('disk unavailable at settlement');
    }
    return write(filePath, value);
  };
  const runTimers = ms => timers.splice(0).filter(timer => timer.ms === ms).forEach(timer => timer.fn());
  return { ...h, timers, runTimers };
}

test('a failed terminal write is retried and frees the lane with no second producer call', async t => {
  const h = persistenceFailureHarness(t, 2);
  const work = h.submit('a');
  const next = h.submit('b');
  const started = h.scheduler.tryDispatch(work.work_id);
  await Promise.resolve();
  h.producerCalls[0].waiting.resolve({ status: 'completed', producerSettled: true, canonicalSettled: true });
  assert.equal((await started.completion).status, 'needs_attention');
  assert.equal(h.lanes.snapshot().quarantined, 1);
  h.runTimers(250); // second write fails too
  assert.equal(h.store.get(work.work_id).status, 'running');
  assert.equal(h.lanes.snapshot().quarantined, 1);
  h.runTimers(1000);
  assert.equal(h.store.get(work.work_id).status, 'completed');
  assert.deepEqual([h.lanes.snapshot().quarantined, h.lanes.snapshot().active_leases], [0, 0]);
  assert.equal(h.scheduler.active.size, 0);
  assert.equal(h.producerCalls.length, 1, 'the write is retried, never the producer');
  assert.equal(h.scheduler.tryDispatch(next.work_id).status, 'started', 'an unrelated chat takes the freed lane');
});

test('persistence retries are bounded: the lane stays quarantined and attention is raised', async t => {
  const h = persistenceFailureHarness(t, Infinity);
  const work = h.submit('a');
  const started = h.scheduler.tryDispatch(work.work_id);
  await Promise.resolve();
  h.producerCalls[0].waiting.resolve({ status: 'completed', producerSettled: true, canonicalSettled: true });
  await started.completion;
  for (const ms of [250, 1000, 4000]) h.runTimers(ms);
  assert.equal(h.timers.length, 0, 'no fourth retry is scheduled');
  assert.equal(h.store.get(work.work_id).status, 'running');
  assert.equal(h.lanes.snapshot().quarantined, 1);
  assert.equal(h.attention.some(event => event.reason === 'runtime_settlement_persistence_failed'), true);
  assert.equal(h.producerCalls.length, 1);
});

test('a retried write honours a cancellation requested while the lane was quarantined', async t => {
  const h = persistenceFailureHarness(t, 1);
  const work = h.submit('a');
  const started = h.scheduler.tryDispatch(work.work_id);
  await Promise.resolve();
  h.producerCalls[0].waiting.resolve({ status: 'completed', producerSettled: true, canonicalSettled: true });
  await started.completion;
  const current = h.store.get(work.work_id);
  h.scheduler.requestCancellation(work.work_id, { expectedRevision: current.revision, reason: 'user' });
  h.runTimers(250);
  assert.equal(h.store.get(work.work_id).status, 'cancelled');
  assert.equal(h.lanes.snapshot().quarantined, 0);
});

test('a late confirmation refused while the store still says running does not stop the retry', async t => {
  const h = persistenceFailureHarness(t, 1);
  const work = h.submit('a');
  const started = h.scheduler.tryDispatch(work.work_id);
  await Promise.resolve();
  const outcome = { status: 'completed', producerSettled: true, canonicalSettled: true };
  h.producerCalls[0].waiting.resolve(outcome);
  await started.completion;
  const late = await h.scheduler.confirmLateSettlement({ workId: work.work_id, attempt: h.producerCalls[0].attempt, outcome });
  assert.notEqual(late.status, 'completed');
  h.runTimers(250);
  assert.equal(h.store.get(work.work_id).status, 'completed');
  assert.equal(h.lanes.snapshot().quarantined, 0);
});
