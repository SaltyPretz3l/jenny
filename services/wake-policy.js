'use strict';

/* services/wake-policy.js - row 257 1E: the one policy every automatic wake of a chat shares.
 *
 * - A per-source rate window per chat (helper reports and background jobs: 6 per 10 minutes). Ordinary mail
 *   (`message`) has none (owner, 2026-11-10).
 * - A per-root-run budget for helper reports, kept by an injected store so it survives a restart.
 * - Coalescing: the first caller for a key starts a short timer and later callers join its run.
 *
 * `check` only reads; the caller calls `record` once a submit was accepted and created. Maps are per process.
 * Windows that ran out are swept once there are more than 256; a live window or a pending timer is never evicted
 * (JB-330: an evicted window let a chat past its limit, an evicted timer ran a chat's wake twice). The message- and job-specific parts stay in their adapters (chat-messaging-wake.js,
 * background-job-wake.js). Logs carry ids, reasons and counts only.
 */

const { createWakeBudgetStore } = require('./session-runtime/wake-budget');

const DEFAULT_RATE_LIMITS = Object.freeze({
  helper: Object.freeze({ max: 6, windowMs: 600000 }),
  background_job: Object.freeze({ max: 6, windowMs: 600000 }),
});
const SWEEP_ABOVE = 256;
const BUDGETED_SOURCE = 'helper';

function createWakePolicy({
  now = () => Date.now(),
  schedule = (fn, ms) => { const handle = setTimeout(fn, ms); handle.unref?.(); return handle; },
  budgetStore = null,
  rateLimits = {},
  coalesceMs = 1500,
  log = () => {},
} = {}) {
  const limits = { ...DEFAULT_RATE_LIMITS, ...rateLimits };
  const windows = new Map(); // `${source}:${session}` -> submit times (ms) inside the window
  const pending = new Map(); // coalescing key -> timer handle

  const clock = () => { const value = Number(now()); return Number.isFinite(value) ? value : Date.now(); };
  const windowKey = (source, sessionId) => `${source}:${sessionId}`;
  const recent = (source, sessionId, windowMs) => {
    const cutoff = clock() - windowMs;
    return (windows.get(windowKey(source, sessionId)) || []).filter((at) => at > cutoff);
  };
  const distinctRoots = (rootRunIds) => [...new Set((Array.isArray(rootRunIds) ? rootRunIds : []).filter((id) => typeof id === 'string' && id))];

  // -> { ok: true } or { ok: false, reason: 'rate_limited' | 'budget_exhausted' }. Reads only.
  function check(source, sessionId, { rootRunIds = [] } = {}) {
    const limit = limits[source];
    if (limit) {
      const count = recent(source, sessionId, limit.windowMs).length;
      if (count >= limit.max) return { ok: false, reason: 'rate_limited', count };
    }
    if (source === BUDGETED_SOURCE && budgetStore) {
      for (const id of distinctRoots(rootRunIds)) {
        if (exhausted(id)) return { ok: false, reason: 'budget_exhausted' };
      }
    }
    return { ok: true };
  }

  // True once a helper root run has spent its wake budget.
  const exhausted = (rootRunId) => Boolean(budgetStore && typeof rootRunId === 'string' && rootRunId
    && budgetStore.exhausted(rootRunId));

  function putWindow(source, sessionId, times) {
    windows.set(windowKey(source, sessionId), times);
    if (windows.size <= SWEEP_ABOVE) return;
    const at = clock();
    for (const [key, entry] of windows) if (!(entry.at(-1) > at - limits[key.slice(0, key.indexOf(':'))].windowMs)) windows.delete(key);
  }

  // After a submit was accepted and created: counts it in the window and charges each distinct root once.
  function record(source, sessionId, { rootRunIds = [] } = {}) {
    const limit = limits[source];
    if (limit) putWindow(source, sessionId, [...recent(source, sessionId, limit.windowMs), clock()].slice(-limit.max));
    if (source === BUDGETED_SOURCE && budgetStore) {
      for (const id of distinctRoots(rootRunIds)) budgetStore.charge(id);
    }
  }

  // The first call for a key schedules `fn`; calls while it is pending join it and return. -> true when scheduled.
  function coalesce(key, fn) {
    if (pending.has(key)) return false;
    const handle = schedule(() => {
      pending.delete(key);
      try {
        return fn();
      } catch {
        log('WARN', 'chat_messaging.wake_coalesce_failed', { reason: 'exception' });
        return undefined;
      }
    }, coalesceMs);
    pending.set(key, handle);
    return true;
  }

  const stats = () => ({ windows: windows.size, pending: pending.size });

  return { check, exhausted, record, coalesce, stats };
}

// Row 257 1E: the wake budget lives beside the session runtime's store. The runtime attaches after this
// composition, so the store is resolved on first use; until it is reachable the count is kept in memory and
// handed to the durable store when it appears.
function createLazyWakeBudget(backendService, { now, log }) {
  let memory = createWakeBudgetStore({ io: null, now, log });
  let durable = null;
  const pick = () => {
    if (durable) return durable;
    const runtimeStore = backendService.sessionRuntime?.store;
    if (runtimeStore?.io && typeof runtimeStore.root === 'string' && runtimeStore.root) {
      durable = createWakeBudgetStore({ io: runtimeStore.io, root: runtimeStore.root, now, log });
      for (const [id, wakes] of memory.entries()) durable.charge(id, wakes);
      memory = null;
    }
    return durable || memory;
  };
  return { exhausted: (id) => pick().exhausted(id), charge: (id) => pick().charge(id) };
}

// The one wake policy the helper report wake and the background job wake share (backendService.wakePolicy).
// The one policy both wake paths share (helper reports and background jobs), built by whichever wiring runs first.
function sharedWakePolicy(backendService, { now = () => Date.now(), log = () => {} } = {}) {
  if (!backendService.wakePolicy) {
    backendService.wakePolicy = createWakePolicy({ now, log, budgetStore: createLazyWakeBudget(backendService, { now, log }) });
  }
  return backendService.wakePolicy;
}

module.exports = { DEFAULT_RATE_LIMITS, createWakePolicy, sharedWakePolicy };
