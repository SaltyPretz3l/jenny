'use strict';

// One serialized owner for every model and engine transition: loadModel,
// unloadModel, the startup default load, and the direct start / stop / restart
// of a managed GPU server (llama-server, NInfer, Strata).
//
// Rules it enforces in one place:
// - Mutual exclusion: one transition runs at a time; the rest queue in order.
// - Latest intent wins: a newer load, unload or engine action aborts a load
//   that is still in flight (its AbortSignal stops the server startup and
//   cancels the sidecar initialize) and, once that load has unwound, runs in
//   its place. The replaced caller is rejected with `superseded: true`, which
//   is not a failure to show.
// - Never under a live response or a GPU lease: an unload or an engine action
//   is refused while a chat stream runs (unless the user confirmed
//   `forceDuringStream`) or a privileged workload holds the GPU. A request
//   that is refused never disturbs the transition in flight. (loadModel's own
//   admission, which knows which loads touch the GPU, runs through `admit`.)

const { AI_ERROR_CODES, SIDECAR_ERROR_CODES } = require('./error-codes');
const { t } = require('../i18n-main');
const { countPrimaryStreams } = require('./turn-stack-slot');

function createSupersededError(label) {
  return Object.assign(new Error(`${label || 'The model change'} was replaced by a newer request.`), {
    error_code: SIDECAR_ERROR_CODES.ABORTED,
    category: 'cancelled',
    superseded: true,
    retryable: false,
  });
}

function createBusyError(message, extra = {}) {
  return Object.assign(new Error(message), {
    error_code: AI_ERROR_CODES.ENGINE_CONNECTION,
    category: 'model_busy',
    retryable: true,
    ...extra,
  });
}

function activeStreamCount(service) {
  // A reply on the second stack (a cloud model, row 212) uses no engine this could take away.
  return countPrimaryStreams(service?.activeStreams);
}

// Throws the refusal for an unload or a direct engine action; returns nothing.
function assertGpuTransitionAllowed(service, { action = 'unload', forceDuringStream = false } = {}) {
  const admission = service?.exclusiveGpuCoordinator?.getState?.();
  if (admission && admission.state !== 'chat_resident') {
    service._emitServiceLog?.('WARN', 'backend.model_transition_refused_gpu_leased', {
      action, admission: admission.state,
    });
    throw createBusyError(
      t('error.gpu.busyPrivilegedWorkload',
        'A privileged local workload is using the GPU. Wait for it to finish or cancel it.'),
      { code: 'gpu_busy_plugin' }
    );
  }
  const streams = activeStreamCount(service);
  if (streams > 0 && forceDuringStream !== true) {
    service._emitServiceLog?.('WARN', 'backend.model_transition_refused_stream_active', {
      action, active_stream_count: streams,
    });
    throw createBusyError('Stop the active response before changing the loaded model.', { code: 'stream_active' });
  }
}

function createModelLifecycleCoordinator({ service } = {}) {
  let tail = Promise.resolve();
  let active = null; // { kind, key, label, controller, preemptible, promise }
  let intent = 0; // bumped by every request that states what the user wants now
  let closed = false;
  let pending = 0; // requests queued or running
  let asked = 0; // bumped by every request, a load still being checked included

  function log(level, event, details) {
    try {
      service?._emitServiceLog?.(level, event, details);
    } catch (_error) { /* logging never fails a transition */ }
  }

  // `preempts`: this request is a newer intent (it aborts an in-flight
  // preemptible transition). `preemptible`: a newer intent may abort this one,
  // and it is dropped unrun if one arrives while it is still queued.
  function enqueue({ kind, key = '', label = kind, preempts = false, preemptible = false }, task) {
    if (closed) return Promise.reject(createSupersededError(label));
    if (preempts) {
      intent += 1;
      asked += 1;
      if (active && active.preemptible && !active.controller.signal.aborted) {
        log('INFO', 'backend.model_transition_superseded', { superseded: active.kind, by: kind });
        active.controller.abort(createSupersededError(active.label));
      }
    }
    const enqueuedIntent = intent;
    const controller = new AbortController();
    const entry = { kind, key, label, controller, preemptible, promise: null };
    const previous = tail;
    pending += 1;
    entry.promise = previous.then(async () => {
      if (closed || (preemptible && enqueuedIntent !== intent)) {
        pending -= 1;
        throw createSupersededError(label);
      }
      active = entry;
      try {
        return await task(controller.signal);
      } catch (error) {
        // The abort is the cause, whatever the unwinding code threw.
        if (controller.signal.aborted && controller.signal.reason?.superseded === true) {
          throw controller.signal.reason;
        }
        throw error;
      } finally {
        pending -= 1;
        if (active === entry) active = null;
      }
    });
    tail = entry.promise.then(() => null, () => null);
    return entry.promise;
  }

  // loadModel. `admit` runs synchronously before anything is disturbed and
  // throws the load's own refusal (active stream, GPU lease, missing key).
  // `check` (async) finds what `admit` cannot without a read, such as a missing build: with another load in
  // flight it runs first, so a model that cannot start leaves that load running.
  // `auto` is the boot's default-model load: it never replaces what the user asked for (it
  // is dropped when a request is queued or running, or arrived since `intentToken` was
  // read), and any explicit request replaces it.
  function loadModel({ key = '', label = 'The model load', admit = null, check = null, auto = false, intentToken } = {}, task) {
    if (auto && (pending > 0 || (intentToken !== undefined && intentToken !== intent))) {
      return Promise.reject(createSupersededError(label));
    }
    if (typeof admit === 'function') admit();
    // The same load asked twice is one load (a chat turn and the picker).
    if (key && active && active.kind === 'load' && active.key === key && !active.controller.signal.aborted) {
      return active.promise;
    }
    const start = () => enqueue({ kind: 'load', key, label, preempts: !auto, preemptible: true }, task);
    if (auto || typeof check !== 'function' || !active?.preemptible || active.controller.signal.aborted) return start();
    asked += 1;
    const mine = asked;
    return Promise.resolve().then(check).then(() => {
      if (mine !== asked) throw createSupersededError(label); // something newer was asked meanwhile
      return start();
    });
  }

  function unloadModel({ forceDuringStream = false } = {}, task) {
    assertGpuTransitionAllowed(service, { action: 'unload', forceDuringStream });
    return enqueue({ kind: 'unload', label: 'The model unload', preempts: true }, task);
  }

  function engineAction({ kind, action, forceDuringStream = false, guarded = true } = {}, task) {
    if (guarded) assertGpuTransitionAllowed(service, { action: `${kind}.${action}`, forceDuringStream });
    return enqueue({ kind: 'engine', label: `The ${kind} ${action}`, preempts: true }, task);
  }

  // Backend stop / dispose: abort what is in flight, refuse what is queued.
  function close(reason = 'backend_stopping') {
    closed = true;
    intent += 1;
    if (active && !active.controller.signal.aborted) {
      active.controller.abort(createSupersededError(`${active.label} (${reason})`));
    }
  }

  function reopen() {
    closed = false;
  }

  return {
    close,
    currentIntent: () => intent,
    engineAction,
    loadModel,
    reopen,
    settled: () => tail,
    unloadModel,
  };
}

// The service's coordinator, created on first use so a bare test double works.
function modelLifecycleCoordinatorFor(service) {
  if (!service._modelLifecycleCoordinator) {
    service._modelLifecycleCoordinator = createModelLifecycleCoordinator({ service });
  }
  return service._modelLifecycleCoordinator;
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) {
    throw signal.reason instanceof Error ? signal.reason : createSupersededError('The model change');
  }
}

module.exports = {
  createModelLifecycleCoordinator,
  modelLifecycleCoordinatorFor,
  throwIfAborted,
};
