'use strict';

// The one state machine behind the managed GPU chat servers (owner decision
// D8): services/main/llama-server-manager.js, ninfer-manager.js and
// strata-manager.js are thin adapters over it. It owns what the three shared:
//
//   stopped -> starting -> ready -> stopping -> stopped
//                   \-> stopped (start failed)      ready -> crashed
//
// the status object and its transitions, one serial operation chain, the
// launch generation (a superseded launch kills its own child), the startup
// abort controller, the two latches (`halted`: stopSync() refuses every later
// launch; `cleanupUnconfirmed`: a stop that could not confirm the child's exit
// refuses the next launch until a reconcile proves it gone), retained
// identity for the chat GPU handoff, and the public operation shells.
// Engine work (spec normalisation, launch plans, lifecycle calls, watchdog
// thresholds, each manager's own status fields) stays in the managers.

const STATES = Object.freeze(['stopped', 'starting', 'ready', 'stopping', 'crashed']);
const DOWN_STATES = Object.freeze(['stopped', 'crashed']);

// The code or signal a child exited with, for `<kind>_exited:<reason>`.
function exitReason(info) {
  if (info && info.code != null) return String(info.code);
  return info && info.signal ? String(info.signal) : 'unknown';
}

function createManagedServerStateMachine({
  // 'llama_server' | 'ninfer' | 'strata': error codes (`<kind>_halted`) and
  // log names (`llama.server.*`, `ninfer.server.*`, `strata.server.*`).
  kind,
  initialStatus = {},
  // Called with getStatus() after every transition; its return value (the
  // sidecar re-broker promise on `ready`) is handed back to the caller.
  onStateChange = () => {},
  log = () => {},
  now = Date.now,
  // Fields every move to `stopped` / `crashed` resets, and a hook run first
  // (the watchdog stop, main-only launch facts).
  downPatch = {},
  onDown = () => {},
  // Settles the retained PID record of an unconfirmed stop: { confirmed }.
  // Throwing or anything but confirmed === true keeps the latch (fail closed).
  reconcile = () => null,
  // Refusal reason ('' admits) read before every launch that is not an
  // identity restore (the chat GPU handoff's lease / closing latch).
  launchGate = () => '',
  // false: a throwing handle stop reports 'stop_failed' without its message.
  stopFailureDetail = true,
  states = STATES,
  downStates = DOWN_STATES,
} = {}) {
  const eventPrefix = `${String(kind).replace(/_server$/u, '')}.server`;
  const status = { ...initialStatus };
  let state = 'stopped';
  let chain = Promise.resolve();
  let generation = 0;
  let startupController = null;
  let startupEpoch = 0;
  let halted = false;
  let cleanupPending = false;
  let retainedIdentity = null;
  // Exits reported while a launch of the same generation is still `starting`,
  // by pid: the child died between its readiness answer and the launch
  // recording it (a killed attempt's late exit must not overwrite a retry's).
  let earlyExits = new Map();

  function getStatus() {
    return { state, ...status };
  }

  function setState(next, patch = {}) {
    if (!states.includes(next)) throw new Error(`${kind}_manager_invalid_state:${next}`);
    state = next;
    const down = downStates.includes(next);
    if (down) onDown();
    // `stoppedBy` names who stopped the server until the next start.
    Object.assign(status, next === 'starting' ? { stoppedBy: '' } : {}, patch, { ...(down ? downPatch : {}), changedAt: now() });
    try {
      return onStateChange(getStatus());
    } catch (_error) { /* observers never break the state machine */ }
    return undefined;
  }

  // Each operation waits for the previous one to settle.
  function serialize(task) {
    const run = chain.then(task, task);
    chain = run.catch(() => {});
    return run;
  }

  function settled() {
    return chain.then(() => getStatus());
  }

  function nextGeneration() {
    generation += 1;
    return generation;
  }

  function isCurrent(candidate) {
    return candidate === generation;
  }

  function beginStartup() {
    startupController = new AbortController();
    return startupController;
  }

  function endStartup(controller) {
    if (startupController === controller) startupController = null;
  }

  // Also moves the startup epoch, which retires a launch still preparing.
  function abortStartup() {
    startupEpoch += 1;
    if (startupController) {
      startupController.abort();
      startupController = null;
    }
  }

  // Callers resume only once the observer settles (the sidecar holds the new
  // key); an abort ends the wait so a stop never queues behind a stalled re-broker.
  async function awaitObserver(observed, controller) {
    await new Promise((resolve) => {
      Promise.resolve(observed).then(resolve, resolve);
      controller.signal.addEventListener('abort', () => resolve(), { once: true });
    });
    endStartup(controller);
  }

  function beginLaunch() {
    earlyExits = new Map();
    return nextGeneration();
  }

  // True when a child exit is a crash of the tracked server; an exit while the
  // same launch is still `starting` is recorded for takeEarlyExit().
  function exitIsCrash(startGeneration, info, trackedPid) {
    if (!isCurrent(startGeneration)) return false;
    if (state === 'starting') {
      if (info && info.pid) earlyExits.set(info.pid, info);
      return false;
    }
    if (state !== 'ready') return false;
    return !(trackedPid && info && info.pid && info.pid !== trackedPid);
  }

  function takeEarlyExit(pid) {
    const early = pid ? earlyExits.get(pid) || null : null;
    earlyExits = new Map();
    return early;
  }

  function markCleanupUnconfirmed() {
    cleanupPending = true;
  }

  function reconcileCleanup() {
    if (!cleanupPending) return true;
    try {
      const result = reconcile();
      if (result && result.confirmed === true) {
        cleanupPending = false;
        return true;
      }
    } catch (_error) { /* fail closed: still unconfirmed */ }
    return false;
  }

  // True while an earlier stop could not be confirmed and the recorded pid is
  // still alive: the GPU may still be held, so launch gates treat it as running.
  function cleanupUnconfirmed() {
    return !reconcileCleanup();
  }

  function launchRefusal() {
    try {
      return String(launchGate() || '');
    } catch (_error) {
      return '';
    }
  }

  // A refused launch never touches a ready server; a down one records why.
  function refusedStatus(refusal) {
    log('WARN', `${eventPrefix}.launch_refused`, { reason: refusal, state });
    if (state !== 'ready') status.lastError = refusal;
    return getStatus();
  }

  function halt() {
    halted = true;
  }

  function isHalted() {
    return halted;
  }

  function haltedStatus() {
    return refusedStatus(`${kind}_halted`);
  }

  // null admits a launch; otherwise the status it resolves without spawning.
  function admitLaunch() {
    if (halted) return haltedStatus();
    if (reconcileCleanup()) return null;
    setState('stopped', { lastError: 'stop_unconfirmed' });
    log('WARN', `${eventPrefix}.launch_refused`, { reason: 'stop_unconfirmed' });
    return getStatus();
  }

  function retainIdentity(identity) {
    retainedIdentity = identity || null;
  }

  function dropRetainedIdentity() {
    retainedIdentity = null;
  }

  function hasRetainedIdentity() {
    return Boolean(retainedIdentity);
  }

  // `relaunch(identity)` brings the parked server back exactly (same plan, key).
  function resumeRetainedIdentity(relaunch) {
    const identity = retainedIdentity;
    retainedIdentity = null;
    status.identityRetained = false;
    if (state === 'ready') return Promise.resolve(getStatus());
    if (!identity) {
      log('WARN', `${eventPrefix}.identity_restore_skipped`, { state });
      status.lastError = `${kind}_identity_missing`;
      return Promise.resolve(getStatus());
    }
    return relaunch(identity);
  }

  // A stop with no tracked child: an unconfirmed earlier stop stays visible,
  // otherwise a down or failed status settles to a clean stop by `stoppedBy`.
  function settleIdleStop(stoppedBy, patch = {}) {
    if (!reconcileCleanup()) {
      setState('stopped', { ...patch, lastError: 'stop_unconfirmed', stoppedBy: '' });
    } else if (state !== 'stopped' || status.lastError) {
      setState('stopped', { ...patch, lastError: '', stoppedBy });
    }
    return getStatus();
  }

  // Stops a tracked child: retires its exit hook, reports `stopping`, and
  // resolves '' on a confirmed exit or the error the stopped status carries
  // (either failure sets the cleanup latch).
  async function stopTrackedChild(current) {
    nextGeneration();
    setState('stopping');
    try {
      const result = await current.stop();
      if (result && result.confirmed === false) {
        cleanupPending = true;
        return 'stop_unconfirmed';
      }
      return '';
    } catch (error) {
      cleanupPending = true;
      const message = String(error && error.message || error);
      log('WARN', `${eventPrefix}.stop_failed`, { message });
      return stopFailureDetail ? `stop_failed:${message}` : 'stop_failed';
    }
  }

  // The last transition of a stop. Only a confirmed stop parks an identity,
  // and an unconfirmed one never claims who asked for it.
  function finishStop({ stopError, identity = null, stoppedBy = '', patch = {} }) {
    if (identity && !stopError) retainedIdentity = identity;
    setState('stopped', {
      ...patch, identityReused: false, identityRetained: Boolean(retainedIdentity),
      lastError: stopError, stoppedBy: stopError ? '' : stoppedBy,
    });
    return getStatus();
  }

  // Emergency path: synchronous, best effort. The latch refuses every later
  // launch; the generation bump makes a launch completing afterwards kill
  // its own child instead of resurrecting the state.
  function emergencyStop(current, patch = {}) {
    halt();
    try { abortStartup(); } catch (_error) { /* best effort only */ }
    retainedIdentity = null;
    nextGeneration();
    try {
      if (current && typeof current.stopSync === 'function') current.stopSync();
    } catch (_error) { /* best effort only */ }
    if (state !== 'stopped') {
      setState('stopped', { ...patch, identityRetained: false, identityReused: false, stoppedBy: '' });
    }
  }

  // The public shells. ensureRunning: ready and matching is a no-op, a ready
  // server that must change is stopped first, anything else launches.
  // The epoch is read when the request is made, not when the chain reaches it: a stop or restart
  // asked meanwhile (it has no startup controller to abort yet) retires this launch before it spawns.
  function ensureRunning({ reuseIdentity = false, resume, needsRelaunch, stopCurrent, relaunch }) {
    const epoch = startupEpoch;
    return serialize(async () => {
      if (reuseIdentity) return resume();
      if (!needsRelaunch()) return getStatus();
      const refusal = launchRefusal();
      if (refusal) return refusedStatus(refusal);
      if (epoch !== startupEpoch) return getStatus();
      if (state === 'ready') await stopCurrent();
      return epoch === startupEpoch ? relaunch() : getStatus();
    });
  }

  // A restart the gate refuses must not abort an identity restore in flight;
  // the gate is read again under the chain.
  function restart({ stopCurrent, relaunch }) {
    const early = launchRefusal();
    if (early) return Promise.resolve(refusedStatus(early));
    abortStartup();
    const epoch = startupEpoch;
    return serialize(async () => {
      const refusal = launchRefusal();
      if (refusal) return refusedStatus(refusal);
      await stopCurrent();
      return epoch === startupEpoch ? relaunch() : getStatus();
    });
  }

  // Aborts an in-flight startup at once, then stops once the chain reaches it.
  function stop(stopCurrent) {
    abortStartup();
    return serialize(stopCurrent);
  }

  // The GPU watchdog's trip lands on the chain like any stop; a trip for a server already
  // replaced is ignored by the pid check under the chain. A ready launch may still hold the
  // chain while the sidecar takes its key (the re-broker wait), so the trip ends that wait first.
  function tripWatchdog(trip, { getHandle, stopCurrent }) {
    const tripPid = status.pid;
    const live = getHandle();
    if (state === 'ready' && live && live.pid === tripPid) abortStartup();
    return serialize(async () => {
      const handle = getHandle();
      if (state !== 'ready' || !handle || (tripPid && handle.pid !== tripPid)) return getStatus();
      log('WARN', `${eventPrefix}.watchdog_stop`, { pid: handle.pid, watts: trip.watts, tempC: trip.tempC });
      return stopCurrent({ stoppedBy: 'watchdog', trip });
    });
  }

  // The boot autostart: only a server that was the last one used launches, with startup model
  // loading on and the backend booting openai-compatible. `lastUsed()` answers the launch target
  // (falsy: not the last used), `launch(target)` the manager's own launch.
  function startFromSettings({ engineType, getShellConfigService, lastUsed, launch }) {
    return serialize(async () => {
      if (state === 'ready') return { ...getStatus(), autostarted: false };
      const target = lastUsed();
      const localEngines = getShellConfigService()?.getLocalEngines?.() || null;
      if (!target || localEngines?.startupModelLoad === false) {
        // Named in the log, so "did not start at boot" has a line.
        if (target) log('INFO', `${eventPrefix}.autostart_disabled`, { reason: 'startup_model_load_off' });
        return { ...getStatus(), autostarted: false };
      }
      const activeEngine = String(engineType || getShellConfigService()?.getState?.()?.preferredEngineType || '');
      if (activeEngine && activeEngine !== 'openai-compatible') {
        log('INFO', `${eventPrefix}.autostart_skipped`, { reason: 'engine_not_active' });
        return { ...getStatus(), autostarted: false };
      }
      const refusal = launchRefusal();
      if (refusal) return { ...refusedStatus(refusal), autostarted: false };
      return { ...await launch(target), autostarted: true };
    });
  }

  return {
    get state() { return state; },
    get generation() { return generation; },
    get startupEpoch() { return startupEpoch; },
    status,
    abortStartup,
    admitLaunch,
    awaitObserver,
    beginLaunch,
    beginStartup,
    cleanupUnconfirmed,
    dropRetainedIdentity,
    emergencyStop,
    endStartup,
    ensureRunning,
    exitIsCrash,
    finishStop,
    getStatus,
    halt,
    haltedStatus,
    hasRetainedIdentity,
    isCurrent,
    isHalted,
    launchRefusal,
    markCleanupUnconfirmed,
    nextGeneration,
    reconcileCleanup,
    refusedStatus,
    restart,
    resumeRetainedIdentity,
    retainIdentity,
    serialize,
    setState,
    settleIdleStop,
    settled,
    stop,
    startFromSettings,
    stopTrackedChild,
    takeEarlyExit,
    tripWatchdog,
  };
}

module.exports = {
  createManagedServerStateMachine,
  exitReason,
};
