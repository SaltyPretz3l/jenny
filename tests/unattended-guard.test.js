'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createUnattendedGuard } = require('../services/main/unattended-guard');

function createHarness({
  idleSeconds = 0,
  thresholdMinutes = 5,
  enabled = true,
  runMode = 'auto',
  pauseResult = { requested: true },
  powerMonitor = null,
  getRealInputAgeMs = null,
  now = Date.now,
} = {}) {
  let currentIdleSeconds = idleSeconds;
  let currentThresholdMinutes = thresholdMinutes;
  let currentEnabled = enabled;
  let currentPauseResult = pauseResult;
  const activeStreams = new Map([['stream-1', {}]]);
  const sessions = new Map([['session-1', {
    id: 'session-1',
    run_mode: runMode,
    active_turn: { stream_id: 'stream-1' },
  }]]);
  const pauseCalls = [];
  const runtimePauseCalls = [];
  const pauseOrder = [];
  const bridgeEvents = [];
  const logs = [];
  const intervals = [];
  const cleared = [];
  const backend = {
    activeStreams,
    sessionRuntime: {
      pausePending(options) {
        pauseOrder.push('runtime');
        runtimePauseCalls.push(options);
        return { paused: 1 };
      },
    },
    sessionStore: {
      listSessionRecords: () => [...sessions.values()],
    },
    pauseSessionAutoRun(sessionId, options) {
      pauseOrder.push('active');
      pauseCalls.push({ sessionId, options });
      if (currentPauseResult instanceof Error) throw currentPauseResult;
      return currentPauseResult;
    },
  };
  const guard = createUnattendedGuard({
    powerMonitor: powerMonitor || {
      getSystemIdleTime: () => currentIdleSeconds,
    },
    getBackendService: () => backend,
    getThresholdMinutes: () => currentThresholdMinutes,
    isEnabled: () => currentEnabled,
    sendBridgeEvent: (event, payload) => bridgeEvents.push({ event, payload }),
    log: (level, event, details) => logs.push({ level, event, details }),
    setIntervalFn(callback, intervalMs) {
      const timer = { callback, intervalMs, unrefCalls: 0, unref() { this.unrefCalls += 1; } };
      intervals.push(timer);
      return timer;
    },
    clearIntervalFn: (timer) => cleared.push(timer),
    getRealInputAgeMs,
    now,
  });
  return {
    activeStreams,
    backend,
    bridgeEvents,
    cleared,
    guard,
    intervals,
    logs,
    pauseCalls,
    pauseOrder,
    runtimePauseCalls,
    sessions,
    setEnabled: (value) => { currentEnabled = value; },
    setIdleSeconds: (value) => { currentIdleSeconds = value; },
    setPauseResult: (value) => { currentPauseResult = value; },
    setThresholdMinutes: (value) => { currentThresholdMinutes = value; },
  };
}

test('idle threshold pauses queued auto work without requiring an active stream', () => {
  const harness = createHarness({ idleSeconds: 300 });
  harness.activeStreams.clear();

  harness.guard.tick();

  assert.deepEqual(harness.runtimePauseCalls, [{
    sessionId: 'session-1', reason: 'unattended_idle',
  }]);
  assert.deepEqual(harness.pauseCalls, []);
  assert.equal(harness.logs.at(-1).event, 'unattended_guard.pending_paused');
});

test('idle threshold requests one unattended pause per auto stream', () => {
  const harness = createHarness({ idleSeconds: 299 });

  harness.guard.tick();
  assert.deepEqual(harness.pauseCalls, []);

  harness.setIdleSeconds(300);
  harness.guard.tick();
  harness.guard.tick();

  assert.deepEqual(harness.pauseOrder.slice(0, 2), ['runtime', 'active']);
  assert.deepEqual(harness.pauseCalls, [{
    sessionId: 'session-1',
    options: { streamId: 'stream-1', reason: 'unattended_idle', idleSeconds: 300 },
  }]);
  assert.deepEqual(harness.bridgeEvents, [{
    event: 'safety.onUnattendedPause',
    payload: {
      session_id: 'session-1',
      stream_id: 'stream-1',
      idle_seconds: 300,
      threshold_minutes: 5,
      state: 'requested',
    },
  }]);
});

test('a removed stream is pruned and a replacement stream can pause', () => {
  const harness = createHarness({ idleSeconds: 300 });

  harness.guard.tick();
  harness.activeStreams.delete('stream-1');
  harness.guard.tick();
  harness.sessions.set('session-1', {
    id: 'session-1',
    run_mode: 'auto',
    active_turn: { request_id: 'stream-2' },
  });
  harness.activeStreams.set('stream-2', {});
  harness.guard.tick();

  assert.deepEqual(harness.pauseCalls.map((call) => call.options.streamId), [
    'stream-1',
    'stream-2',
  ]);
  assert.deepEqual(harness.guard.snapshot().pausedStreamIds, ['stream-2']);
});

test('non-auto sessions are skipped', () => {
  const harness = createHarness({ idleSeconds: 300, runMode: 'ask' });

  harness.guard.tick();

  assert.deepEqual(harness.pauseCalls, []);
  assert.deepEqual(harness.bridgeEvents, []);
});

test('disabled and invalid-threshold ticks stay inert', () => {
  const harness = createHarness({ idleSeconds: 999, enabled: false });

  harness.guard.tick();
  harness.setEnabled(true);
  for (const threshold of [0, undefined, Number.NaN]) {
    harness.setThresholdMinutes(threshold);
    harness.guard.tick();
  }

  assert.deepEqual(harness.pauseCalls, []);
  assert.deepEqual(harness.bridgeEvents, []);
});

test('start logs a missing idle API once and stays unavailable', () => {
  const harness = createHarness({ powerMonitor: {} });

  harness.guard.start();
  harness.guard.start();

  assert.equal(harness.guard.snapshot().unavailable, true);
  assert.equal(harness.guard.snapshot().running, false);
  assert.equal(harness.intervals.length, 0);
  assert.deepEqual(harness.logs, [{
    level: 'WARN',
    event: 'unattended_guard.unavailable',
    details: { reason: 'no_idle_api' },
  }]);
});

test('a rejected pause stays retryable and a successful retry is one-shot', () => {
  const harness = createHarness({
    idleSeconds: 300,
    pauseResult: { requested: false, reason: 'transport_unavailable' },
  });

  harness.guard.tick();

  assert.deepEqual(harness.bridgeEvents, []);
  assert.equal(harness.logs.at(-1).event, 'unattended_guard.pause_skipped');
  assert.equal(harness.logs.at(-1).details.reason, 'transport_unavailable');

  harness.setPauseResult({ requested: true });
  harness.guard.tick();
  harness.guard.tick();

  assert.equal(harness.pauseCalls.length, 2);
  assert.equal(harness.bridgeEvents.length, 1);
});

test('tick swallows a thrown backend error and retries on the next tick', () => {
  const harness = createHarness({
    idleSeconds: 300,
    pauseResult: new Error('backend exploded'),
  });

  assert.doesNotThrow(() => harness.guard.tick());
  harness.setPauseResult({ requested: true });
  assert.doesNotThrow(() => harness.guard.tick());

  assert.equal(harness.pauseCalls.length, 2);
  assert.equal(harness.bridgeEvents.length, 1);
  assert.equal(
    harness.logs.filter((entry) => entry.event === 'unattended_guard.tick_failed').length,
    1
  );
});

test('start is idempotent, ticks immediately, unrefs the timer, and stop clears state', () => {
  const harness = createHarness({ idleSeconds: 300 });

  harness.guard.start();
  harness.guard.start();

  assert.equal(harness.pauseCalls.length, 1);
  assert.equal(harness.intervals.length, 1);
  assert.equal(harness.intervals[0].unrefCalls, 1);
  assert.equal(harness.guard.snapshot().running, true);

  harness.guard.stop();
  harness.guard.stop();

  assert.deepEqual(harness.cleared, [harness.intervals[0]]);
  assert.deepEqual(harness.guard.snapshot(), {
    running: false,
    pausedStreamIds: [],
    unavailable: false,
  });
});

function createFullAutoHarness(isFullAutoArmed) {
  const sessions = [
    { id: 'armed-1', run_mode: 'auto', active_turn: { stream_id: 'stream-armed' } },
    { id: 'plain-1', run_mode: 'auto', active_turn: { stream_id: 'stream-plain' } },
  ];
  const activeStreams = new Map([['stream-armed', {}], ['stream-plain', {}]]);
  const runtimePauseSessionIds = [];
  const pausedSessionIds = [];
  const backend = {
    activeStreams,
    sessionRuntime: {
      pausePending({ sessionId }) {
        runtimePauseSessionIds.push(sessionId);
        return { paused: 1 };
      },
    },
    sessionStore: { listSessionRecords: () => sessions },
    primaryFullAuto: { isArmed: isFullAutoArmed },
    pauseSessionAutoRun(sessionId) {
      pausedSessionIds.push(sessionId);
      return { requested: true };
    },
  };
  const guard = createUnattendedGuard({
    powerMonitor: { getSystemIdleTime: () => 600 },
    getBackendService: () => backend,
    getThresholdMinutes: () => 5,
    isEnabled: () => true,
    sendBridgeEvent: () => {},
    log: () => {},
    setIntervalFn: () => ({ unref() {} }),
    clearIntervalFn: () => {},
  });
  return { guard, runtimePauseSessionIds, pausedSessionIds };
}

test('an armed Full auto session is left alone while an unarmed Auto session is still paused', () => {
  const harness = createFullAutoHarness((sessionId) => sessionId === 'armed-1');

  harness.guard.tick();

  assert.deepEqual(harness.runtimePauseSessionIds, ['plain-1']);
  assert.deepEqual(harness.pausedSessionIds, ['plain-1']);
  assert.deepEqual(harness.guard.snapshot().pausedStreamIds, ['stream-plain']);
});

test('an armed Full auto session gets neither a pending nor an active-stream pause', () => {
  const harness = createFullAutoHarness((sessionId) => sessionId === 'armed-1');

  harness.guard.tick();

  assert.equal(harness.runtimePauseSessionIds.includes('armed-1'), false);
  assert.equal(harness.pausedSessionIds.includes('armed-1'), false);
});

test('a throwing isFullAutoArmed fails closed: the guard still pauses', () => {
  const harness = createFullAutoHarness(() => { throw new Error('armed check broke'); });

  harness.guard.tick();

  assert.deepEqual(harness.runtimePauseSessionIds, ['armed-1', 'plain-1']);
  assert.deepEqual(harness.pausedSessionIds, ['armed-1', 'plain-1']);
});

test('row 196: while a computer turn injects input, the owner\'s real idle time from the helper decides', async () => {
  let clock = 1000000;
  let realAgeMs = 400000;
  const harness = createHarness({ idleSeconds: 2, getRealInputAgeMs: async () => realAgeMs, now: () => clock });
  harness.activeStreams.clear();
  harness.guard.tick();
  assert.deepEqual(harness.runtimePauseCalls, [], 'the first tick only reads the helper; Windows says 2 s idle');
  await new Promise((resolve) => setImmediate(resolve));
  harness.guard.tick();
  assert.equal(harness.runtimePauseCalls.length, 1, 'the owner has been away 400 s, past the 5 minute threshold');

  realAgeMs = null; // the watch stopped
  await new Promise((resolve) => setImmediate(resolve));
  harness.guard.tick();
  await new Promise((resolve) => setImmediate(resolve));
  clock += 1000;
  harness.guard.tick();
  assert.equal(harness.runtimePauseCalls.length, 2, 'the tick that read null still used the last fresh value once');
  harness.guard.tick();
  assert.equal(harness.runtimePauseCalls.length, 2, 'with no watch, Windows\' idle time decides again');
});

test('row 196: a stale or throwing real-input reader falls back to Windows\' idle time', async () => {
  let clock = 0;
  const harness = createHarness({ idleSeconds: 2, getRealInputAgeMs: async () => 400000, now: () => clock });
  harness.activeStreams.clear();
  harness.guard.tick();
  await new Promise((resolve) => setImmediate(resolve));
  clock += 120000; // older than two intervals
  harness.guard.tick();
  assert.deepEqual(harness.runtimePauseCalls, []);
  const throwing = createHarness({ idleSeconds: 2, getRealInputAgeMs: () => { throw new Error('gone'); } });
  throwing.activeStreams.clear();
  throwing.guard.tick();
  throwing.guard.tick();
  assert.deepEqual(throwing.runtimePauseCalls, []);
});

// Row 186: the backend asks this guard whether the owner is away before it stores an approval request.
test('isAway answers by the guard\'s own rule and fails to "not away"', () => {
  const harness = createHarness({ idleSeconds: 299, thresholdMinutes: 5 });
  assert.equal(harness.guard.isAway(), false);
  harness.setIdleSeconds(300);
  assert.equal(harness.guard.isAway(), true);
  assert.deepEqual([harness.pauseCalls, harness.runtimePauseCalls], [[], []], 'asking pauses nothing');
  harness.setEnabled(false);
  assert.equal(harness.guard.isAway(), false, 'a guard that is off never reports away');
  harness.setEnabled(true);
  harness.setThresholdMinutes(0);
  assert.equal(harness.guard.isAway(), false);
  assert.equal(createHarness({ powerMonitor: {} }).guard.isAway(), false, 'no idle API');
  const throwing = createHarness({ powerMonitor: { getSystemIdleTime() { throw new Error('idle api'); } } });
  assert.equal(throwing.guard.isAway(), false);
});
