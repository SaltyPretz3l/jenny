'use strict';

// Startup-readiness gate for the owner-run screenshot harness.
//
// NEVER reintroduce a fixed sleep as the primary readiness
// mechanism — the pollIntervalMs sleep here only paces the poll loop between
// probe reads; resolution is driven by the probes, not the clock.

// backendPhase flips to 'ready' when the sidecar spawns, but the composer and
// the current surfaces only settle once the FULL backend start finishes. Both
// of these events are mirrored into the renderer log ring; either one proves
// the start actually completed. Mirrors gui-smoke-harness.js's launch gate.
const DEFAULT_READY_EVENTS = Object.freeze([
  'backend.start_completed',
  'app.deferred_services_started',
]);

const DEFAULT_TIMEOUT_MS = 90_000;
const DEFAULT_POLL_INTERVAL_MS = 250;

class CaptureReadinessTimeoutError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = 'CaptureReadinessTimeoutError';
    this.detail = detail || {};
  }
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Resolves { ready, phase, seenEvents, waitedMs } once the renderer reports the
// required phase AND at least one required event has been observed across the
// poll history. Rejects with CaptureReadinessTimeoutError (carrying a
// structured detail) if the budget elapses first.
async function waitForCaptureReady({
  readBackendPhase,          // () => string   e.g. getStateSnapshot().backendPhase
  drainEvents,               // () => string[] event names since the last drain
  requiredEvents = DEFAULT_READY_EVENTS,
  requiredPhase = 'ready',
  timeoutMs = DEFAULT_TIMEOUT_MS,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  now = Date.now,
  sleep = defaultSleep,
} = {}) {
  if (typeof readBackendPhase !== 'function') {
    throw new TypeError('waitForCaptureReady requires a readBackendPhase() probe');
  }
  if (typeof drainEvents !== 'function') {
    throw new TypeError('waitForCaptureReady requires a drainEvents() probe');
  }

  const required = new Set([...requiredEvents].map((event) => String(event)));
  const seen = new Set();
  const startedAt = now();
  let lastPhase;

  for (;;) {
    lastPhase = String(readBackendPhase() || '');
    const phaseReady = lastPhase === requiredPhase;
    // drainEvents() is consume-once (it mirrors drainClientLogs), so events are
    // accumulated into `seen` — phase and event need not co-occur in one tick.
    for (const event of drainEvents() || []) {
      const name = String(event);
      if (required.has(name)) {
        seen.add(name);
      }
    }

    const eventReady = required.size === 0 || seen.size > 0;
    if (phaseReady && eventReady) {
      return {
        ready: true,
        phase: lastPhase,
        seenEvents: [...seen],
        waitedMs: now() - startedAt,
      };
    }

    if (now() - startedAt >= timeoutMs) {
      throw new CaptureReadinessTimeoutError(
        `capture readiness timed out after ${timeoutMs}ms `
          + `(phase=${lastPhase || '<empty>'}, phaseReady=${phaseReady}, `
          + `seenEvents=[${[...seen].join(', ')}])`,
        {
          phase: lastPhase,
          phaseReady,
          seenEvents: [...seen],
          requiredEvents: [...required],
          waitedMs: now() - startedAt,
        }
      );
    }

    await sleep(pollIntervalMs);
  }
}

module.exports = {
  waitForCaptureReady,
  CaptureReadinessTimeoutError,
  DEFAULT_READY_EVENTS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_POLL_INTERVAL_MS,
};
