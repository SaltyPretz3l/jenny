'use strict';

// Staying reachable (row 277): keep this PC awake while Remote Control runs, and try a busy port again.
// new-test-file: a new main-process module with its own lifetime; remote-lifecycle.test.js is at the line cap.

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');

const { createRemoteKeepAwake } = require('../../services/main/remote-keep-awake');

function setup() {
  const held = new Set();
  let next = 0;
  const powerMonitor = new EventEmitter();
  powerMonitor.battery = false;
  powerMonitor.isOnBatteryPower = () => powerMonitor.battery;
  const powerSaveBlocker = {
    start: (type) => { assert.equal(type, 'prevent-app-suspension'); held.add(next); next += 1; return next - 1; },
    stop: (id) => { assert.ok(held.delete(id)); },
  };
  const timers = new Set();
  const keeper = createRemoteKeepAwake({
    powerSaveBlocker, powerMonitor, setTimer: (fn) => { timers.add(fn); return fn; }, clearTimer: (fn) => timers.delete(fn),
  });
  return { held, powerMonitor, timers, keeper };
}
const state = (keepAwake, phase = 'running') => ({ phase, settings: { keep_awake: keepAwake } });
const listeners = (monitor) => monitor.listenerCount('on-ac') + monitor.listenerCount('on-battery');

test('nothing is held while it is off, or while Remote Control is not running', () => {
  const { held, keeper, powerMonitor } = setup();
  for (const snapshot of [state('off'), state('always', 'off'), state('always', 'held'), state('plugged_in', 'error'), null]) keeper.sync(snapshot);
  assert.equal(held.size, 0);
  assert.equal(listeners(powerMonitor), 0);
});

test('plugged_in follows the power source, and always ignores it', () => {
  const { held, keeper, powerMonitor } = setup();
  keeper.sync(state('plugged_in'));
  keeper.sync(state('plugged_in'));
  assert.equal(held.size, 1);
  powerMonitor.battery = true;
  powerMonitor.emit('on-battery');
  assert.equal(held.size, 0);
  powerMonitor.battery = false;
  powerMonitor.emit('on-ac');
  assert.equal(held.size, 1);
  powerMonitor.battery = true;
  keeper.sync(state('always'));
  assert.equal(held.size, 1);
  assert.equal(listeners(powerMonitor), 0);
});

// Electron names `on-battery` for macOS only: on Windows and Linux the timer sees the plug pulled.
test('pulling the plug is noticed without an event', () => {
  const { held, keeper, powerMonitor, timers } = setup();
  keeper.sync(state('plugged_in'));
  powerMonitor.battery = true;
  assert.equal(timers.size, 1);
  [...timers][0]();
  assert.equal(held.size, 0);
  keeper.sync(state('always'));
  assert.equal(timers.size, 0, 'no timer when the source does not matter');
});

test('a stop or a quit lets the PC sleep again', () => {
  const { held, keeper, powerMonitor } = setup();
  keeper.sync(state('plugged_in'));
  keeper.sync(state('plugged_in', 'off'));
  assert.equal(held.size, 0);
  keeper.sync(state('plugged_in'));
  keeper.dispose();
  assert.equal(held.size, 0);
  assert.equal(listeners(powerMonitor), 0);
});

// A port another program holds: tried again by itself, on the same port, said once.
test('a busy port is tried again every 30 seconds and Remote Control starts once it is free', async () => {
  const { createRemoteControlService } = require('../../services/remote/remote-control-service');
  const { normalizeRemoteControl } = require('../../services/shell-config-remote-control');
  const { remoteError } = require('../../services/remote/remote-errors');
  const config = { remoteControl: normalizeRemoteControl({}) };
  const ports = [];
  const phases = [];
  const timers = new Set();
  let busy = true;
  const service = createRemoteControlService({
    backendService: {},
    shellConfigService: {
      getState: () => config,
      updateRemoteControlSettings: (patch) => { config.remoteControl = normalizeRemoteControl({ ...config.remoteControl, ...patch }); },
    },
    getSecureStore: () => ({ getStatus: () => ({ ready: true, storageBackend: 'dpapi' }), get: () => '', set() {}, delete() {} }),
    readOfflineMode: () => 'disabled',
    staticDir: 'C:\\app\\build\\remote',
    loadStatic: () => ({ ok: true, assets: new Map() }),
    detect: async () => null,
    listLan: async () => [],
    sendState: (state) => { if (phases.at(-1) !== state.phase) phases.push(state.phase); },
    setTimer: (fn, ms) => { const timer = { fn, ms }; timers.add(timer); return timer; },
    clearTimer: (timer) => timers.delete(timer),
    createRuntime: () => ({
      listen: async ({ port }) => { ports.push(port); if (busy) throw remoteError('not_reachable', 'port_in_use'); return { port }; },
      sever() {}, close: async () => {}, revokeDevice() {}, dropAllDevices() {}, dropOrigins() {}, connectedDeviceIds: () => [],
    }),
  });
  const again = async () => {
    assert.deepEqual([...timers].map((timer) => timer.ms), [30_000]);
    [...timers][0].fn();
    await service.reconcile('settled'); // joins the queue behind the retry
  };
  const { state } = await service.handle('updateSettings', { enabled: true });
  assert.equal(state.error_reason, 'port_in_use');
  phases.length = 0;
  [...timers][0].fn();
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.deepEqual(phases, [], 'a try that finds the port still busy shows nothing new');
  busy = false;
  await again();
  assert.equal((await service.handle('getState', {})).state.phase, 'running');
  assert.deepEqual([...new Set(ports)], [41720], 'never another port');
  busy = true;
  await service.handle('updateSettings', { enabled: false });
  assert.equal(timers.size, 0, 'off tries nothing');
  await service.dispose();
});
