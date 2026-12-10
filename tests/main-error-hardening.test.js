'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const {
  DEFAULT_UNRESPONSIVE_GRACE_MS,
  createMainErrorHardening,
} = require('../services/main-error-hardening');

function createHarness(overrides = {}) {
  const logs = [];
  const shutdownCalls = [];
  const failedStatusCalls = [];
  const appExitCalls = [];
  let clock = 1000;
  let nextTimerId = 1;
  const timers = new Map();

  const windowRef = new EventEmitter();
  windowRef.webContents = new EventEmitter();
  let destroyed = false;
  windowRef.isDestroyed = () => destroyed;
  windowRef.destroy = () => {
    destroyed = true;
    windowRef.emit('closed');
  };

  const hardening = createMainErrorHardening({
    app: { exit: (code) => appExitCalls.push(code) },
    processRef: new EventEmitter(),
    log: (level, event, details) => logs.push({ level, event, details }),
    stopRuntimeBeforeQuit: async () => {},
    getMainLifecycle: () => ({
      requestEmergencyShutdown: async (opts) => {
        shutdownCalls.push(opts);
      },
    }),
    emitFailedBackendStatus: (detail, ctx) => failedStatusCalls.push({ detail, ctx }),
    setTimer: (fn, delay) => {
      const id = nextTimerId++;
      timers.set(id, { fn, delay, unrefed: false });
      return {
        id,
        unref() {
          const entry = timers.get(id);
          if (entry) entry.unrefed = true;
        },
      };
    },
    clearTimer: (handle) => {
      if (handle && timers.has(handle.id)) timers.delete(handle.id);
    },
    now: () => clock,
    ...overrides,
  });

  hardening.attachWindowCrashGuards(windowRef);

  return {
    hardening,
    windowRef,
    logs,
    shutdownCalls,
    failedStatusCalls,
    appExitCalls,
    timers,
    advanceClock(ms) { clock += ms; },
    fireNextTimer() {
      const first = timers.entries().next();
      if (first.done) return false;
      const [id, entry] = first.value;
      timers.delete(id);
      entry.fn();
      return true;
    },
  };
}

test('transient window.unresponsive logs WARN and recovers cleanly when responsive fires within grace period', () => {
  const h = createHarness();

  h.windowRef.emit('unresponsive');
  assert.equal(h.shutdownCalls.length, 0, 'does not immediately shut down on first unresponsive event');
  assert.equal(h.timers.size, 1, 'arms one grace timer');
  const [timer] = h.timers.values();
  assert.equal(timer.delay, DEFAULT_UNRESPONSIVE_GRACE_MS);
  assert.equal(timer.unrefed, true);
  assert.ok(h.logs.some((l) => l.level === 'WARN' && l.event === 'window.unresponsive'));

  // Duplicate unresponsive events while waiting must not arm extra timers.
  h.windowRef.emit('unresponsive');
  assert.equal(h.timers.size, 1);

  h.advanceClock(6200);
  h.windowRef.emit('responsive');
  assert.equal(h.timers.size, 0, 'responsive clears the grace timer');
  assert.equal(h.shutdownCalls.length, 0);
  const recovery = h.logs.find((l) => l.level === 'INFO' && l.event === 'window.responsive');
  assert.ok(recovery);
  assert.equal(recovery.details.elapsedMs, 6200);
});

test('sustained window.unresponsive escalates to emergency shutdown after grace period expires', () => {
  const h = createHarness({ unresponsiveGraceMs: 15000 });

  h.windowRef.emit('unresponsive');
  assert.equal(h.shutdownCalls.length, 0);

  h.advanceClock(15000);
  assert.equal(h.fireNextTimer(), true);
  assert.deepEqual(h.shutdownCalls, [{ exitCode: 1 }]);
  const failure = h.logs.find((l) => l.level === 'ERROR' && l.event === 'app.unhandled_failure');
  assert.ok(failure);
  assert.equal(failure.details.reason, 'renderer-unresponsive');
  assert.equal(failure.details.graceMs, 15000);
});

test('closing the window or render-process-gone cancels any pending unresponsive timer', () => {
  const h = createHarness();
  h.windowRef.emit('unresponsive');
  assert.equal(h.timers.size, 1);

  h.windowRef.destroy();
  assert.equal(h.timers.size, 0, 'closed window cancels grace timer');
  assert.equal(h.shutdownCalls.length, 0);

  const h2 = createHarness();
  h2.windowRef.emit('unresponsive');
  h2.windowRef.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 139 });
  assert.equal(h2.timers.size, 0, 'render-process-gone clears grace timer');
  assert.deepEqual(h2.shutdownCalls, [{ exitCode: 1 }]);
  const crashLog = h2.logs.find((l) => l.level === 'ERROR' && l.event === 'app.unhandled_failure');
  assert.equal(crashLog.details.event, 'window.render_process_gone');
});
