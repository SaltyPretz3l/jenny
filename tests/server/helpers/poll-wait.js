'use strict';

// Test-only: wait for a condition by polling it, without paying a clock tick per poll. `setTimeout(resolve, 2)` costs one
// OS timer tick (about 15 ms on Windows) whatever the delay, so a test that polls a condition that turns true in a few
// milliseconds spends most of its time asleep. Here the first SPIN_MS of a wait yields on setImmediate (a turn of the
// event loop: sockets, file callbacks and promise chains all run between two polls); after that the wait falls back to
// the caller's real step, so a condition that needs a timer of the code under test (a debounce, a deadline) does not
// spin the processor. The bound is real time, as in the loops this replaces.

const { performance } = require('node:perf_hooks');

const SPIN_MS = 20;

// Resolves after one turn of the event loop while `since` (a performance.now() reading) is under SPIN_MS old, else after stepMs.
function pollPause(since, stepMs) {
  if (performance.now() - since < SPIN_MS) return new Promise((resolve) => { setImmediate(resolve); });
  return new Promise((resolve) => { setTimeout(resolve, stepMs); });
}

// Answers the first truthy value of `predicate` (sync or async), or the last falsy one once `timeoutMs` of real time has passed.
async function pollUntil(predicate, { timeoutMs = 5000, stepMs = 10 } = {}) {
  const since = performance.now();
  for (;;) {
    const value = await predicate();
    if (value || performance.now() - since >= timeoutMs) return value;
    await pollPause(since, stepMs);
  }
}

module.exports = { pollUntil };
