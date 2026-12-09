'use strict';

// Shared by the llamaServer.* / ninfer.* / strata.* IPC handlers: a direct
// start / stop / restart of a managed GPU server runs as one coordinated engine
// transition on the backend service (model-lifecycle-coordinator.js).

const { isRecord: isPlainObject } = require('../value-utils');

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

// stop takes no payload but the one optional confirmation { forceDuringStream: boolean }.
// The refusal carries `reason`, like the registrations' own payload checks.
const fail = (reason) => { throw Object.assign(new Error(reason), { reason }); };
function stopPayload(payload) {
  if (payload === undefined) return;
  if (!isPlainObject(payload) || Object.keys(payload).join() !== 'forceDuringStream') fail('unexpected_payload');
  if (typeof payload.forceDuringStream !== 'boolean') fail('invalid_payload');
}

module.exports = { coordinatorReason, engineActionFor, engineIpcReason, runCoordinatedEngineAction, stopPayload };
