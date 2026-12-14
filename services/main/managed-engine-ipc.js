'use strict';

// Shared by the llamaServer.* / ninfer.* / strata.* IPC handlers: a direct
// start / stop / restart of a managed GPU server runs as one coordinated engine
// transition on the backend service (model-lifecycle-coordinator.js), and
// ninfer/strata share payload bounds, validation errors, and logged action wrapping.

const { isRecord: isPlainObject } = require('../value-utils');

// The watchdog bounds the settings normalizer enforces; refused at the IPC
// boundary so a bad value never silently resets the saved one.
const WATCHDOG_BOUNDS = Object.freeze({ maxWatts: [100, 1000], maxTempC: [40, 110] });

// A refusal or a replaced action from the lifecycle coordinator has a stable
// reason, never its message; undefined for any other error.
function coordinatorReason(error) {
  if (error?.superseded === true) return 'superseded';
  if (error?.category === 'model_busy') return error.code === 'gpu_busy_plugin' ? 'gpu_busy' : 'stream_active';
  return undefined;
}

// The reason an `{ ok:false, reason }` answer carries: the stable one, else the message.
function engineIpcReason(error) {
  return coordinatorReason(error) || String((error && error.message) || error);
}

// Without a backend service (wiring that has none, or builds it later) the call runs directly.
function runCoordinatedEngineAction(backendService, { kind, action, call, payload, manager }) {
  if (typeof backendService?.runManagedEngineAction !== 'function') return call(manager);
  return backendService.runManagedEngineAction({
    kind,
    action,
    call,
    forceDuringStream: Boolean(payload) && typeof payload === 'object' && payload.forceDuringStream === true,
  });
}

// One kind's start / stop / restart wrapper: `(name, payload, call)` runs `call(manager)` as a coordinated action.
function engineActionFor(backendService, kind, getManager) {
  return (name, payload, call) => runCoordinatedEngineAction(backendService, {
    kind, action: name, call, payload, manager: getManager(),
  });
}

const fail = (reason) => { throw Object.assign(new Error(reason), { reason }); };
const noPayload = (payload) => { if (payload !== undefined) fail('unexpected_payload'); };

// stop takes no payload but the one optional confirmation { forceDuringStream: boolean }.
// The refusal carries `reason`, like the registrations' own payload checks.
function stopPayload(payload) {
  if (payload === undefined) return;
  if (!isPlainObject(payload) || Object.keys(payload).join() !== 'forceDuringStream') fail('unexpected_payload');
  if (typeof payload.forceDuringStream !== 'boolean') fail('invalid_payload');
}

// Validates optional watchdog bounds (maxWatts / maxTempC integers inside WATCHDOG_BOUNDS).
function validateWatchdogBounds(watchdog) {
  if (!watchdog) return;
  for (const [key, [min, max]] of Object.entries(WATCHDOG_BOUNDS)) {
    const value = watchdog[key];
    if (value !== undefined && !(Number.isInteger(value) && value >= min && value <= max)) {
      fail('invalid_payload');
    }
  }
}

// Shared try/catch/gate/log wrapper for ninfer.* and strata.* IPC actions.
function createManagedEngineActionWrapper({
  prefix,
  availability,
  unavailableResult,
  normalizeFailure,
  normalizeThrown,
  log = () => {},
}) {
  const finish = (method, result) => {
    log(result.ok ? 'INFO' : 'WARN', `${prefix}.ipc_${method}`, {
      ok: result.ok,
      ...(result.reason ? { reason: result.reason } : {}),
    });
    return result;
  };
  return (method, validate, run) => async (_event, payload) => {
    let result;
    try {
      const gate = await availability();
      if (gate.eligible !== true) result = unavailableResult(gate);
      else result = await run(validate(payload), payload);
      result = result?.ok === false ? normalizeFailure(result) : { ...result, ok: true };
    } catch (error) {
      result = normalizeThrown(error?.reason ?? coordinatorReason(error));
    }
    return finish(method, result);
  };
}

module.exports = {
  WATCHDOG_BOUNDS,
  coordinatorReason,
  createManagedEngineActionWrapper,
  engineActionFor,
  engineIpcReason,
  fail,
  noPayload,
  runCoordinatedEngineAction,
  stopPayload,
  validateWatchdogBounds,
};
