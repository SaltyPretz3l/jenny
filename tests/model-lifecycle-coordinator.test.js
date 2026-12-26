'use strict';

// The one serialized owner of every model and engine transition: latest intent wins, a refusal
// is decided before anything in flight is disturbed, one transition runs at a time.
const test = require('node:test');
const assert = require('node:assert/strict');

const { SIDECAR_ERROR_CODES } = require('../services/backend/error-codes');
const {
  createModelLifecycleCoordinator, modelLifecycleCoordinatorFor, throwIfAborted,
} = require('../services/backend/model-lifecycle-coordinator');

const tick = () => new Promise((resolve) => setImmediate(resolve));

function deferred() {
  const gate = {};
  gate.promise = new Promise((resolve) => { gate.resolve = resolve; });
  return gate;
}

function fakeService({ gpuState = 'chat_resident' } = {}) {
  const service = {
    activeStreams: new Map(),
    logs: [],
    exclusiveGpuCoordinator: { getState: () => ({ state: service.gpuState }) },
    gpuState,
    _emitServiceLog(level, event, details) { service.logs.push({ level, event, details }); },
  };
  return service;
}

const isSuperseded = (error) => error.superseded === true && error.error_code === SIDECAR_ERROR_CODES.ABORTED;

// A load that waits on `gate` and unwinds with the abort when its signal fires.
function gatedTask(events, name, gate, signals = {}) {
  return async (signal) => {
    signals[name] = signal;
    events.push(`${name} start`);
    await gate.promise;
    events.push(`${name} end aborted=${signal.aborted}`);
    throwIfAborted(signal);
    return name;
  };
}

test('a load whose check refuses it leaves the load in flight running; the newest of two checked ones wins', async () => {
  const coordinator = createModelLifecycleCoordinator({ service: fakeService() });
  const events = [];
  const signals = {};
  const gate = deferred();
  const first = coordinator.loadModel({ key: 'a' }, gatedTask(events, 'a', gate, signals));
  await tick();
  await assert.rejects(coordinator.loadModel({ key: 'b', check: async () => { throw new Error('no build'); } }, async () => 'b'), /no build/);
  assert.equal(signals.a.aborted, false);
  const slow = deferred();
  const older = coordinator.loadModel({ key: 'c', check: () => slow.promise }, async () => 'c');
  const settled = assert.rejects(older, isSuperseded);
  const newer = coordinator.loadModel({ key: 'd', check: async () => {} }, async () => 'd');
  await tick();
  assert.equal(signals.a.aborted, true, 'a load that can start replaces it');
  slow.resolve();
  await settled;
  gate.resolve();
  await assert.rejects(first, isSuperseded);
  assert.equal(await newer, 'd');
});

test('a newer load aborts the load in flight, the replaced caller is superseded, and the new one starts after it unwound', async () => {
  const coordinator = createModelLifecycleCoordinator({ service: fakeService() });
  const events = [];
  const signals = {};
  const gate = deferred();
  const loadA = coordinator.loadModel({ key: 'A' }, gatedTask(events, 'A', gate, signals));
  const settledA = assert.rejects(loadA, isSuperseded);
  await tick();
  const loadB = coordinator.loadModel({ key: 'B' }, async () => { events.push('B start'); return 'b'; });

  assert.equal(signals.A.aborted, true, 'the in-flight load is told to stop');
  await tick();
  assert.deepEqual(events, ['A start'], 'B waits for A to unwind');
  gate.resolve();
  await settledA;
  assert.equal(await loadB, 'b');
  assert.deepEqual(events, ['A start', 'A end aborted=true', 'B start']);
});

test('a refused request leaves the load in flight undisturbed', async () => {
  const service = fakeService();
  const coordinator = createModelLifecycleCoordinator({ service });
  const events = [];
  const signals = {};
  const gate = deferred();
  const loadA = coordinator.loadModel({ key: 'A' }, gatedTask(events, 'A', gate, signals));
  await tick();

  const refusal = Object.assign(new Error('busy'), { category: 'model_busy', code: 'stream_active' });
  assert.throws(() => coordinator.loadModel({ key: 'B', admit: () => { throw refusal; } }, async () => 'b'), refusal);
  service.activeStreams.set('s1', {});
  assert.throws(() => coordinator.unloadModel({}, async () => 'u'), { category: 'model_busy', code: 'stream_active' });
  assert.throws(() => coordinator.engineAction({ kind: 'ninfer', action: 'restart' }, async () => 'e'), { category: 'model_busy' });

  assert.equal(signals.A.aborted, false);
  gate.resolve();
  assert.equal(await loadA, 'A');
});

test('the same key asked twice while it is active is one load', async () => {
  const coordinator = createModelLifecycleCoordinator({ service: fakeService() });
  const gate = deferred();
  let runs = 0;
  const task = async () => { runs += 1; await gate.promise; return 'done'; };
  const first = coordinator.loadModel({ key: 'A' }, task);
  await tick();
  const second = coordinator.loadModel({ key: 'A' }, task);
  assert.equal(second, first);
  gate.resolve();
  assert.equal(await first, 'done');
  assert.equal(runs, 1);
  // Once it settled, the same key is a new load.
  await coordinator.loadModel({ key: 'A' }, task);
  assert.equal(runs, 2);
});

test('three loads back to back: the first is aborted, the middle never runs, the last runs', async () => {
  const coordinator = createModelLifecycleCoordinator({ service: fakeService() });
  const events = [];
  const signals = {};
  const gate = deferred();
  const loadA = coordinator.loadModel({ key: 'A' }, gatedTask(events, 'A', gate, signals));
  const settledA = assert.rejects(loadA, isSuperseded);
  await tick();
  const loadB = coordinator.loadModel({ key: 'B' }, async () => { events.push('B start'); return 'b'; });
  const settledB = assert.rejects(loadB, isSuperseded);
  const loadC = coordinator.loadModel({ key: 'C' }, async () => { events.push('C start'); return 'c'; });

  assert.equal(signals.A.aborted, true);
  gate.resolve();
  await Promise.all([settledA, settledB]);
  assert.equal(await loadC, 'c');
  assert.deepEqual(events, ['A start', 'A end aborted=true', 'C start']);
});

test('an unload is refused under a response or a GPU lease, runs when forced, and replaces a load in flight', async () => {
  const service = fakeService();
  const coordinator = createModelLifecycleCoordinator({ service });

  service.activeStreams.set('s1', {});
  assert.throws(() => coordinator.unloadModel({}, async () => 'u'), { category: 'model_busy', code: 'stream_active' });
  assert.equal(await coordinator.unloadModel({ forceDuringStream: true }, async () => 'forced'), 'forced');
  service.activeStreams.clear();

  service.gpuState = 'leased';
  assert.throws(() => coordinator.unloadModel({}, async () => 'u'), { category: 'model_busy', code: 'gpu_busy_plugin' });
  assert.throws(() => coordinator.unloadModel({ forceDuringStream: true }, async () => 'u'), { code: 'gpu_busy_plugin' },
    'a lease is not something the user can force through');
  service.gpuState = 'chat_resident';

  const events = [];
  const signals = {};
  const gate = deferred();
  const load = coordinator.loadModel({ key: 'A' }, gatedTask(events, 'A', gate, signals));
  const settledLoad = assert.rejects(load, isSuperseded);
  await tick();
  const unload = coordinator.unloadModel({}, async () => { events.push('unload'); return 'u'; });
  assert.equal(signals.A.aborted, true);
  gate.resolve();
  await settledLoad;
  assert.equal(await unload, 'u');
  assert.deepEqual(events, ['A start', 'A end aborted=true', 'unload']);
});

test('the startup default load never replaces what the user asked for, and any explicit request replaces it', async () => {
  const coordinator = createModelLifecycleCoordinator({ service: fakeService() });
  const events = [];

  // A stale token: something was asked after the default's catalog read began.
  const staleToken = coordinator.currentIntent();
  await coordinator.loadModel({ key: 'user' }, async () => 'user');
  await assert.rejects(
    coordinator.loadModel({ key: 'default', auto: true, intentToken: staleToken }, async () => { events.push('stale ran'); }),
    isSuperseded
  );
  assert.deepEqual(events, []);

  // An auto load never queues behind a load in flight: it would replace the user's model after it.
  const signals = {};
  const gate = deferred();
  const explicit = coordinator.loadModel({ key: 'A' }, gatedTask(events, 'A', gate, signals));
  await tick();
  const auto = coordinator.loadModel({ key: 'default', auto: true, intentToken: coordinator.currentIntent() },
    async () => { events.push('auto ran'); return 'auto'; });
  await assert.rejects(auto, isSuperseded);
  assert.equal(signals.A.aborted, false);
  gate.resolve();
  assert.equal(await explicit, 'A');
  assert.equal(events.includes('auto ran'), false);

  // An explicit load aborts an auto load that is in flight.
  const autoGate = deferred();
  const autoSignals = {};
  const running = coordinator.loadModel({ key: 'default', auto: true, intentToken: coordinator.currentIntent() },
    gatedTask(events, 'auto2', autoGate, autoSignals));
  const settledAuto = assert.rejects(running, isSuperseded);
  await tick();
  const replacement = coordinator.loadModel({ key: 'B' }, async () => 'b');
  assert.equal(autoSignals.auto2.aborted, true);
  autoGate.resolve();
  await settledAuto;
  assert.equal(await replacement, 'b');
});

test('close aborts the load in flight and refuses new requests until reopen', async () => {
  const coordinator = createModelLifecycleCoordinator({ service: fakeService() });
  const events = [];
  const signals = {};
  const gate = deferred();
  const load = coordinator.loadModel({ key: 'A' }, gatedTask(events, 'A', gate, signals));
  const settledLoad = assert.rejects(load, isSuperseded);
  await tick();

  coordinator.close();
  assert.equal(signals.A.aborted, true);
  await assert.rejects(coordinator.loadModel({ key: 'B' }, async () => 'b'), isSuperseded);
  await assert.rejects(coordinator.unloadModel({}, async () => 'u'), isSuperseded);
  gate.resolve();
  await settledLoad;
  await coordinator.settled();

  coordinator.reopen();
  assert.equal(await coordinator.loadModel({ key: 'C' }, async () => 'c'), 'c');
});

test('an unguarded engine action is not refused under a response; a guarded one is', async () => {
  const service = fakeService();
  const coordinator = createModelLifecycleCoordinator({ service });
  service.activeStreams.set('s1', {});

  assert.throws(() => coordinator.engineAction({ kind: 'strata', action: 'start' }, async () => 'x'), { code: 'stream_active' });
  assert.equal(await coordinator.engineAction({ kind: 'strata', action: 'stop', guarded: false }, async () => 'stopped'), 'stopped');
  assert.equal(await coordinator.engineAction({ kind: 'strata', action: 'start', forceDuringStream: true }, async () => 'forced'), 'forced');
});

test('transitions run one at a time in the order asked, and the service keeps one coordinator', async () => {
  const service = fakeService();
  const coordinator = modelLifecycleCoordinatorFor(service);
  assert.equal(modelLifecycleCoordinatorFor(service), coordinator);
  const events = [];
  const gate = deferred();
  const first = coordinator.engineAction({ kind: 'ninfer', action: 'start' }, async () => {
    events.push('first start');
    await gate.promise;
    events.push('first end');
  });
  const second = coordinator.unloadModel({}, async () => { events.push('second'); });
  await tick();
  assert.deepEqual(events, ['first start'], 'an engine action is not preempted by the next request');
  gate.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(events, ['first start', 'first end', 'second']);
  await coordinator.settled();
});
