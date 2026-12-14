'use strict';

// The team host's background sweeps, each on one unref'd timer: deleted project folders (slice 3-4b), deleted boards
// (row 151 T1), parked approvals, project files, model sharing, the pool, board presence and pictures, known keys.
// Each task runs on every tick (and once at the start unless `immediate` is false) and is never awaited by the caller.
// A task that is still running is not started again; one that hangs, throws or fails does not hold the others, and
// never reaches the host as an uncaught error. The caller clears the returned timer at stop (with the same `timers`
// it started it with); a sweep already running then ends on its own (its removals are bounded).

/**
 * tasks: [[failedEvent, run]]: `run()` may be async; a throw or a rejection is reported as `warn(failedEvent)`.
 * intervalMs: the tick. warn(event): a throw from it is ignored. timers: `{ setInterval }` (a test's), default the
 * global one. immediate: false leaves the first run to the first tick.
 */
function startSweeps({ tasks, intervalMs, warn, timers = null, immediate = true }) {
  const running = new Set();
  const report = (event) => {
    try { warn(event); } catch { /* a failing log never stops a sweep */ }
  };
  const tick = () => {
    for (const task of tasks) {
      if (running.has(task)) continue;
      try {
        const pending = task[1]();
        if (typeof pending?.then !== 'function') continue; // a synchronous sweep is finished when it returns
        running.add(task);
        Promise.resolve(pending).catch(() => report(task[0])).finally(() => running.delete(task));
      } catch {
        report(task[0]);
      }
    }
  };
  if (immediate) tick();
  const timer = (timers?.setInterval ?? setInterval)(tick, intervalMs);
  timer?.unref?.();
  return timer;
}

module.exports = { startSweeps };
