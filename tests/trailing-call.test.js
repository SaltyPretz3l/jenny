const test = require('node:test');
const assert = require('node:assert/strict');

const { createTrailingCall } = require('../services/main/trailing-call');

test('a burst of calls runs the function once, after the quiet window', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let runs = 0;
  const burst = createTrailingCall(() => { runs += 1; }, 500);
  burst.call();
  t.mock.timers.tick(300);
  burst.call();
  t.mock.timers.tick(499);
  assert.equal(runs, 0);
  t.mock.timers.tick(1);
  assert.equal(runs, 1);
  burst.call();
  t.mock.timers.tick(500);
  assert.equal(runs, 2, 'a later burst is a new window');
});

test('cancel drops a pending call and the timer never holds the process open', () => {
  const timer = { unrefCalls: 0, unref() { this.unrefCalls += 1; } };
  const cleared = [];
  let runs = 0;
  const burst = createTrailingCall(() => { runs += 1; }, 500, {
    setTimer: () => timer,
    clearTimer: (handle) => cleared.push(handle),
  });
  burst.call();
  assert.equal(timer.unrefCalls, 1);
  burst.cancel();
  assert.deepEqual(cleared, [timer]);
  burst.cancel();
  assert.equal(cleared.length, 1, 'nothing pending: nothing to clear');
  assert.equal(runs, 0);
});
