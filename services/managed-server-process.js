'use strict';

// Shared core for the managed GPU chat servers (llama-server, NInfer, Strata).
// A stop is confirmed by the child's own 'exit' event, never by a liveness
// probe: on Windows process.kill(pid, 0) reports a terminated process gone
// 0.7-2.2 s before 'exit', while the kernel is still releasing its VRAM.

const MIN_GRACEFUL_WAIT_MS = 500;
const DEFAULT_FORCE_EXIT_WAIT_MS = 5000;

// How long a readiness wait sleeps between probes, by time spent waiting: a warm
// server answers within the first second, a cold model load takes tens of seconds
// and gains nothing from a faster poll. An explicit caller interval wins over it.
function adaptivePollIntervalMs(elapsedMs) {
  const elapsed = Number(elapsedMs) || 0;
  if (elapsed < 1000) return 50;
  return elapsed < 10_000 ? 100 : 250;
}

function createExitSignal() {
  const ref = { exited: false };
  let resolvePromise;
  const promise = new Promise((resolve) => { resolvePromise = resolve; });
  const mark = () => {
    ref.exited = true;
    resolvePromise(true);
  };
  return { ref, promise, mark };
}

// Resolves true when the signal is marked, false after timeoutMs. No polling;
// the timer is cleared on exit so it never keeps a process alive.
function waitForChildExit(exitSignal, timeoutMs) {
  if (exitSignal.ref.exited) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), Math.max(Number(timeoutMs) || 0, 0));
    exitSignal.promise.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

// The wait after a confirmed force kill. The 'exit' event is the proof; when it
// never comes (a lost worker, a swallowed event) the same liveness probe the
// force kill used decides: gone means only the event was lost, alive or
// unreadable means the stop is not confirmed. Bounded by waitMs.
async function awaitForcedExit({
  exitSignal, isGone, waitMs = DEFAULT_FORCE_EXIT_WAIT_MS, log = null, kind = 'managed', pid = 0,
}) {
  if (await waitForChildExit(exitSignal, waitMs)) return true;
  let gone = false;
  try {
    gone = typeof isGone === 'function' && isGone() === true;
  } catch (_error) { /* an unreadable probe proves nothing */ }
  if (gone && typeof log === 'function') log('WARN', `${kind}.server.exit_event_missing`, { pid: Number(pid) || 0 });
  return gone;
}

async function stopChildConfirmed({
  child,
  exitSignal,
  timeoutMs,
  forceKill,
  forceExitWaitMs = DEFAULT_FORCE_EXIT_WAIT_MS,
  isGone = null,
  log = null,
  kind = 'managed',
}) {
  if (exitSignal.ref.exited || !child.pid) {
    return { confirmed: true, forced: false, exitObserved: exitSignal.ref.exited };
  }
  try {
    child.kill();
  } catch (_error) { /* already exited */ }
  const graceful = await waitForChildExit(exitSignal, Math.max(Number(timeoutMs) || 0, MIN_GRACEFUL_WAIT_MS));
  if (graceful) {
    return { confirmed: true, forced: false, exitObserved: true };
  }
  if (!forceKill()) {
    return { confirmed: false, forced: true, exitObserved: false };
  }
  const confirmed = await awaitForcedExit({
    exitSignal, isGone, waitMs: forceExitWaitMs, log, kind, pid: child.pid,
  });
  return { confirmed, forced: true, exitObserved: exitSignal.ref.exited };
}

module.exports = {
  DEFAULT_FORCE_EXIT_WAIT_MS,
  adaptivePollIntervalMs,
  awaitForcedExit,
  createExitSignal,
  stopChildConfirmed,
  waitForChildExit,
};
