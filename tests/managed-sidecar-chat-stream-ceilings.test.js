'use strict';

// Engine-keyed Electron stream ceilings (resolveChatStreamCeilings in
// services/backend/managed-sidecar-chat-helpers.js). These mirror the
// sidecar's cloud loop profile (sidecar/ai/routing/iteration_limits.py):
// cloud frontier engines get a 28,800s turn wall clock and 1,800s silent
// per-tool budget from the sidecar, so the Electron-side idle watchdog and
// absolute backstop must stay strictly WIDER for those engines — otherwise
// Electron hard-aborts (and restarts the sidecar) before the sidecar's own
// graceful wind-down can fire. Local engines keep the original ceilings.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildAutomaticCompactionSendContext,
  createChatStreamWatchdog,
  resolveChatStreamCeilings,
} = require('../services/backend/managed-sidecar-chat-helpers');
const { createModelWaitClock, createModelWaitNotice } = require('../services/backend/managed-sidecar-model-wait');
const {
  CHAT_STREAM_IDLE_TIMEOUT_MS,
  MANAGED_LOCAL_MAX_LOOP_WALL_SECONDS,
  isSessionBusy,
  resolveLocalWallBasisSeconds,
  resolveLocalChatStreamIdleTimeoutMs,
} = require('../services/backend/chat-stream-admission');

// Sidecar-side cloud budgets the Electron ceilings must exceed (kept in
// lockstep with cloud_max_loop_wall_seconds / cloud_tools_execution_timeout_
// seconds in sidecar/ai/config_models.py).
const SIDECAR_CLOUD_WALL_MS = 28_800_000;
const SIDECAR_CLOUD_TOOL_TIMEOUT_MS = 1_800_000;
// The default local working time is 0 = unlimited (row 261); the idle guard uses the 24-hour basis.
const SIDECAR_LOCAL_WALL_MS = resolveLocalWallBasisSeconds(MANAGED_LOCAL_MAX_LOOP_WALL_SECONDS) * 1_000;

test('automatic compaction send context is full-session only with frame-fallback rollback', () => {
  const messages = [{ id: 'u1', role: 'user', content: 'old prompt' }];
  const base = {
    featureFlags: { context_compaction: true },
    frameOutcome: { historyScopeFallback: null },
    canonicalSessionMessages: messages,
    userMessageId: 'u2',
  };
  const eligible = buildAutomaticCompactionSendContext(base);
  assert.equal(eligible.eligible, true);
  assert.equal(eligible.boundaryMessageId, 'u1');
  assert.equal(eligible.currentUserMessageId, 'u2');
  assert.equal(buildAutomaticCompactionSendContext({
    ...base,
    frameOutcome: { historyScopeFallback: 'recent' },
  }).eligible, false);
  assert.equal(buildAutomaticCompactionSendContext({
    ...base,
    narrowedHistory: 'recent',
  }).eligible, false);
});

test('local and unknown engine types keep a finite idle ceiling and no backstop at the unlimited default', () => {
  for (const engineType of [
    '', undefined, null, 'ollama', 'vllm', 'openai-compatible', 'mock', 'replay', 'anything-else',
  ]) {
    const ceilings = resolveChatStreamCeilings(engineType);
    assert.deepEqual(
      ceilings,
      // Row 261: the default local working time is 0 = unlimited. Idle caps at the 660s activity
      // ceiling + 60s margin so hang detection stays in minutes; unlimited has no absolute backstop.
      { idleTimeoutMs: 720_000, absoluteTimeoutMs: Infinity },
      `engineType=${String(engineType)}`
    );
  }
});

test('an explicit unlimited working-time limit (0) keeps minute-scale idle detection and arms no backstop', () => {
  assert.deepEqual(resolveChatStreamCeilings('ollama', 0), { idleTimeoutMs: 720_000, absoluteTimeoutMs: Infinity });
  const realSetTimeout = global.setTimeout;
  const delays = [];
  global.setTimeout = (_callback, delay) => { delays.push(delay); return { unref() {} }; };
  try {
    const watchdog = createChatStreamWatchdog({ isAborted: () => false, onTimeout: () => assert.fail('no timeout'), localMaxLoopWallSeconds: 0 });
    watchdog.applyEngineType('ollama');
    const resume = watchdog.pauseForApproval();
    resume({ freshBudget: true });
    assert.deepEqual(delays, [720_000, 720_000], 'only the idle guard is armed, before and after an approval wait');
  } finally {
    global.setTimeout = realSetTimeout;
  }
  assert.equal(resolveLocalChatStreamIdleTimeoutMs({ configService: { getState: () => ({ maxLoopWallSeconds: 0 }) } }), 720_000);
});

test('unattended local turns, auto-resume included, cap unlimited work at two hours (JB-219)', () => {
  // Two hours plus the settlement margin, so a finite two-hour sidecar wall still winds down first.
  for (const applicationTurn of ['scheduled_check', 'wake', 'digest', 'auto_resume']) {
    assert.equal(resolveChatStreamCeilings('ollama', 0, applicationTurn).absoluteTimeoutMs, 7_260_000, applicationTurn);
    assert.equal(resolveChatStreamCeilings('ollama', 86_400, applicationTurn).absoluteTimeoutMs, 7_260_000, applicationTurn);
  }
  // A shorter configured limit keeps its own, shorter backstop.
  assert.equal(resolveChatStreamCeilings('ollama', 600, 'auto_resume').absoluteTimeoutMs, 1_800_000);
  // Interactive unlimited stays unlimited (owner, 2026-12-19), and so does an unknown marker.
  assert.equal(resolveChatStreamCeilings('ollama', 0, '').absoluteTimeoutMs, Infinity);
  assert.equal(resolveChatStreamCeilings('ollama', 0, 'handoff_preparation').absoluteTimeoutMs, Infinity);
});

function installWatchdogFakeTimers(t) {
  const realSetTimeout = global.setTimeout;
  const realClearTimeout = global.clearTimeout;
  const realDateNow = Date.now;
  const scheduled = [];
  const clock = { now: 0 };
  global.setTimeout = (callback, delay) => {
    const handle = { callback, delay, at: clock.now, cleared: false, unref() {} };
    scheduled.push(handle);
    return handle;
  };
  global.clearTimeout = (handle) => { if (handle) handle.cleared = true; };
  Date.now = () => clock.now;
  t.after(() => {
    global.setTimeout = realSetTimeout;
    global.clearTimeout = realClearTimeout;
    Date.now = realDateNow;
  });
  clock.advance = (ms) => {
    clock.now += ms;
    for (const handle of scheduled) {
      if (!handle.cleared && !handle.fired && handle.at + handle.delay <= clock.now) {
        handle.fired = true;
        handle.callback();
      }
    }
  };
  clock.active = () => scheduled.filter((handle) => !handle.cleared && !handle.fired);
  return clock;
}

test('a queued unattended turn fails with the deadline error once its lane waits pass its own cap (JB-219)', (t) => {
  const clock = installWatchdogFakeTimers(t);
  const timeouts = [];
  let aborted = false;
  const watchdog = createChatStreamWatchdog({ isAborted: () => aborted,
    onTimeout: (message) => { timeouts.push(message); aborted = true; },
    localMaxLoopWallSeconds: 0, applicationTurn: 'auto_resume' });
  watchdog.armAbsolute();
  // Two separate waits for the lane add up: the second ends the turn when the total passes the cap.
  const resumeFirst = watchdog.pauseForModelWait();
  clock.advance(5_000_000);
  resumeFirst();
  assert.deepEqual(timeouts, []);
  watchdog.pauseForModelWait();
  clock.advance(2_259_999);
  assert.deepEqual(timeouts, []);
  clock.advance(1);
  assert.equal(timeouts.length, 1);
  assert.match(timeouts[0], /waited for the model longer than its cap of 7260000ms/);
  watchdog.clear();
  assert.deepEqual(clock.active(), []);
});

test('an unlimited interactive turn may wait for the lane without bound, and a granted wait clears its timer (JB-219)', (t) => {
  const clock = installWatchdogFakeTimers(t);
  const interactive = createChatStreamWatchdog({ isAborted: () => false,
    onTimeout: () => assert.fail('an unlimited interactive turn never times out while queued'), localMaxLoopWallSeconds: 0 });
  interactive.armAbsolute();
  const resume = interactive.pauseForModelWait();
  assert.deepEqual(clock.active(), []);
  clock.advance(100 * 86_400_000);
  resume();
  interactive.clear();
  const unattended = createChatStreamWatchdog({ isAborted: () => false,
    onTimeout: () => assert.fail('a granted wait leaves no lane timer behind'), localMaxLoopWallSeconds: 0,
    applicationTurn: 'scheduled_check' });
  unattended.armAbsolute();
  const resumeUnattended = unattended.pauseForModelWait();
  clock.advance(1_000);
  resumeUnattended();
  resumeUnattended();
  // Only the absolute backstop and the idle timer remain; the lane timer is gone.
  assert.equal(clock.active().length, 2);
  unattended.clear();
  clock.advance(10 * 86_400_000);
});

test('JB-270: an interactive turn with a finite cap waits for the lane like a human wait', (t) => {
  const clock = installWatchdogFakeTimers(t);
  const interactive = createChatStreamWatchdog({ isAborted: () => false,
    onTimeout: () => assert.fail('a queued interactive turn is not ended by the lane wait'), localMaxLoopWallSeconds: 600 });
  interactive.armAbsolute();
  const resume = interactive.pauseForModelWait();
  assert.deepEqual(clock.active(), [], 'no lane timer and the clocks are parked');
  clock.advance(3 * 3_600_000);
  resume();
  interactive.clear();
});

test('local ceilings follow the configured working-time limit', () => {
  assert.deepEqual(
    resolveChatStreamCeilings('ollama', 600),
    { idleTimeoutMs: 660_000, absoluteTimeoutMs: 1_800_000 }
  );
  assert.deepEqual(
    resolveChatStreamCeilings('ollama', 1_800),
    // 2026-08-30: idle capped at the 660s activity ceiling + 60s margin.
    { idleTimeoutMs: 720_000, absoluteTimeoutMs: 1_860_000 }
  );
  // 2026-09-30: the 7200s ceiling keeps the absolute backstop wider than the
  // sidecar's own wall clock by the settlement margin.
  assert.deepEqual(
    resolveChatStreamCeilings('ollama', 7_200),
    { idleTimeoutMs: 720_000, absoluteTimeoutMs: 7_260_000 }
  );
  // Invariant: the idle hang detector always fires before the absolute cap.
  for (const wall of [60, 300, 600, 1_800, 3_600, 7_200]) {
    const ceilings = resolveChatStreamCeilings('ollama', wall);
    assert.ok(
      ceilings.idleTimeoutMs < ceilings.absoluteTimeoutMs,
      `idle must stay below absolute at wall=${wall}s`
    );
  }
});

test('local idle ceiling outlasts legitimate silence and owns orphan freshness', () => {
  const local = resolveChatStreamCeilings('ollama');
  // 2026-08-30: idle no longer scales with the sidecar wall budget (30+ min);
  // instead it must exceed the longest LEGITIMATE silent stretch — a
  // run_command honoring its 600s + 5s carve-out with no output — while the
  // absolute backstop still outlasts the sidecar's graceful wind-down.
  const MAX_LEGITIMATE_SILENCE_MS = 605_000;
  assert.ok(local.idleTimeoutMs > MAX_LEGITIMATE_SILENCE_MS);
  assert.ok(local.absoluteTimeoutMs > SIDECAR_LOCAL_WALL_MS);
  assert.equal(CHAT_STREAM_IDLE_TIMEOUT_MS, local.idleTimeoutMs);

  const now = Date.parse('2026-08-12T12:00:00.000Z');
  const store = {
    getActiveTurn: () => ({
      stream_id: 'controllerless-stream',
      last_event_at: new Date(now - 180_001).toISOString(),
    }),
  };
  const service = { activeStreams: new Map() };
  assert.equal(isSessionBusy(service, { sessionId: 'session-1', store, now }), true);

  store.getActiveTurn = () => ({
    stream_id: 'controllerless-stream',
    last_event_at: new Date(now - CHAT_STREAM_IDLE_TIMEOUT_MS - 1).toISOString(),
  });
  assert.equal(isSessionBusy(service, { sessionId: 'session-1', store, now }), false);
});

test('controller-less orphan freshness follows the configured working-time limit', () => {
  const now = Date.parse('2026-08-12T12:00:00.000Z');
  const store = {
    getActiveTurn: () => ({
      stream_id: 'controllerless-stream',
      last_event_at: new Date(now - 500_000).toISOString(),
    }),
  };
  const service = {
    activeStreams: new Map(),
    configService: { getState: () => ({ maxLoopWallSeconds: 600 }) },
  };

  assert.equal(resolveLocalChatStreamIdleTimeoutMs(service), 660_000);
  assert.equal(isSessionBusy(service, { sessionId: 'session-1', store, now }), true);
});

test('approval pauses both watchdog clocks without consuming absolute time', () => {
  const realSetTimeout = global.setTimeout;
  const realClearTimeout = global.clearTimeout;
  const realDateNow = Date.now;
  const scheduled = [];
  let now = 0;
  global.setTimeout = (_callback, delay) => {
    const handle = { delay, cleared: false, unref() {} };
    scheduled.push(handle);
    return handle;
  };
  global.clearTimeout = (handle) => {
    handle.cleared = true;
  };
  Date.now = () => now;

  try {
    const watchdog = createChatStreamWatchdog({
      isAborted: () => false,
      onTimeout: () => assert.fail('watchdog must not fire in a fake-timer test'),
      localMaxLoopWallSeconds: 600,
    });
    watchdog.armAbsolute();
    now = 100_000;
    // 2026-08-30: pauseForApproval hands back the only resume (refcounted).
    const resumeAfterApproval = watchdog.pauseForApproval();
    now = 500_000;
    resumeAfterApproval();

    const activeDelays = scheduled
      .filter((handle) => !handle.cleared)
      .map((handle) => handle.delay)
      .sort((a, b) => a - b);
    // 600s wall is inside the 660s idle-activity ceiling, so idle stays
    // 660_000; absolute resumes on banked time.
    assert.deepEqual(activeDelays, [660_000, 1_700_000]);
    watchdog.clear();
  } finally {
    global.setTimeout = realSetTimeout;
    global.clearTimeout = realClearTimeout;
    Date.now = realDateNow;
  }
});

test('a notification during an approval wait does not resume either clock', () => {
  const realSetTimeout = global.setTimeout;
  const realClearTimeout = global.clearTimeout;
  const realDateNow = Date.now;
  const scheduled = [];
  let now = 0;
  global.setTimeout = (_callback, delay) => {
    const handle = { delay, cleared: false, unref() {} };
    scheduled.push(handle);
    return handle;
  };
  global.clearTimeout = (handle) => {
    handle.cleared = true;
  };
  Date.now = () => now;
  const activeDelays = () => scheduled
    .filter((handle) => !handle.cleared)
    .map((handle) => handle.delay)
    .sort((a, b) => a - b);

  try {
    const watchdog = createChatStreamWatchdog({
      isAborted: () => false,
      onTimeout: () => assert.fail('watchdog must not fire in a fake-timer test'),
      localMaxLoopWallSeconds: 600,
    });
    watchdog.armAbsolute();
    now = 100_000;
    // 2026-08-30: pauseForApproval hands back the only resume (refcounted).
    const resumeAfterApproval = watchdog.pauseForApproval();

    // A monitor started earlier in the turn emits while the human is still
    // deciding. Stream activity is NOT the approval resolving, so it must not
    // restart either clock -- doing so let a slow human decision abort the turn.
    now = 500_000;
    watchdog.noteActivity();
    assert.deepEqual(activeDelays(), []);

    // Only the approval resolving resumes, and it resumes on banked time.
    resumeAfterApproval();
    assert.deepEqual(activeDelays(), [660_000, 1_700_000]);
    watchdog.clear();
  } finally {
    global.setTimeout = realSetTimeout;
    global.clearTimeout = realClearTimeout;
    Date.now = realDateNow;
  }
});

test('a nested pause keeps the clocks parked until every wait resumes', () => {
  const realSetTimeout = global.setTimeout;
  const realClearTimeout = global.clearTimeout;
  const realDateNow = Date.now;
  const scheduled = [];
  let now = 0;
  global.setTimeout = (_callback, delay) => {
    const handle = { delay, cleared: false, unref() {} };
    scheduled.push(handle);
    return handle;
  };
  global.clearTimeout = (handle) => {
    handle.cleared = true;
  };
  Date.now = () => now;
  const activeDelays = () => scheduled
    .filter((handle) => !handle.cleared)
    .map((handle) => handle.delay)
    .sort((a, b) => a - b);

  try {
    const watchdog = createChatStreamWatchdog({
      isAborted: () => false,
      onTimeout: () => assert.fail('watchdog must not fire in a fake-timer test'),
      localMaxLoopWallSeconds: 600,
    });
    watchdog.armAbsolute();
    now = 100_000;
    // ask_user parks the clocks; a tool approval then arrives mid-wait.
    const resumeAskUser = watchdog.pauseForApproval();
    const resumeApproval = watchdog.pauseForApproval();

    // The inner approval resolving must NOT restart the clocks while the
    // ask_user wait is still pending, and each resume is idempotent.
    now = 200_000;
    resumeApproval();
    resumeApproval();
    assert.deepEqual(activeDelays(), []);

    now = 500_000;
    resumeAskUser();
    assert.deepEqual(activeDelays(), [660_000, 1_700_000]);
    watchdog.clear();
  } finally {
    global.setTimeout = realSetTimeout;
    global.clearTimeout = realClearTimeout;
    Date.now = realDateNow;
  }
});

test('cloud engine types get widened ceilings', () => {
  for (const engineType of ['chatgpt', 'codex-cli', ' ChatGPT ', 'CODEX-CLI']) {
    const ceilings = resolveChatStreamCeilings(engineType);
    assert.deepEqual(
      ceilings,
      { idleTimeoutMs: 1_860_000, absoluteTimeoutMs: 29_400_000 },
      `engineType=${String(engineType)}`
    );
  }
});

test('cloud ceilings stay strictly wider than the sidecar cloud budgets', () => {
  const cloud = resolveChatStreamCeilings('chatgpt');
  // Absolute backstop must outlast the sidecar's full cloud wall clock, so the
  // sidecar's graceful wall-clock wind-down always fires before Electron's
  // hard abort + restart.
  assert.ok(cloud.absoluteTimeoutMs > SIDECAR_CLOUD_WALL_MS);
  // Idle watchdog must outlast a single fully-silent cloud tool call.
  assert.ok(cloud.idleTimeoutMs > SIDECAR_CLOUD_TOOL_TIMEOUT_MS);
});

test('a model request waiting for the lane parks the clocks until it is granted or the asking stops (row 136)', () => {
  const events = [];
  const timers = [];
  const clock = createModelWaitClock({
    suspend: () => { events.push('suspend'); return () => events.push('resume'); },
    livenessMs: 15_000,
    setTimer: (callback, delay) => {
      const handle = { callback, delay, cleared: false, unref() {} };
      timers.push(handle);
      return handle;
    },
    clearTimer: (handle) => { handle.cleared = true; },
  });
  const admit = { kind: 'inference', phase: 'admit' };
  const held = { status: 'waiting', reason: 'lane_capacity' };
  assert.equal(clock.note(admit, held), held);
  clock.note(admit, held);
  // One pause covers the whole wait; each poll only renews the liveness timer.
  assert.deepEqual(events, ['suspend']);
  assert.deepEqual(timers.filter((handle) => !handle.cleared).map((handle) => handle.delay), [15_000]);
  // Only this request's next admit answer ends it.
  clock.note({ kind: 'tool', phase: 'admit' }, { status: 'granted' });
  clock.note({ kind: 'inference', phase: 'settle' }, { status: 'settled' });
  assert.deepEqual(events, ['suspend']);
  clock.note(admit, { status: 'granted' });
  assert.deepEqual(events, ['suspend', 'resume']);
  assert.equal(timers.every((handle) => handle.cleared), true);
  // The sidecar stops asking (it died or gave up): the clocks come back by themselves.
  clock.note(admit, held);
  timers.at(-1).callback();
  assert.deepEqual(events, ['suspend', 'resume', 'suspend', 'resume']);
  // A wait the sidecar does not poll through is never parked.
  clock.note(admit, { status: 'waiting', reason: 'lane_quarantined' });
  assert.equal(events.length, 4);
  // The end of the request resumes once, and a late answer parks nothing on a finished turn.
  clock.note(admit, held);
  clock.close();
  clock.close();
  assert.equal(clock.note(admit, held), held);
  assert.deepEqual(events.slice(4), ['suspend', 'resume']);
  // A clock that cannot be parked or resumed never loses the admission answer.
  const broken = createModelWaitClock({ suspend: () => { throw new Error('transport gone'); } });
  assert.equal(broken.note(admit, held), held);
  const granted = { status: 'granted' };
  const stuck = createModelWaitClock({ suspend: () => () => { throw new Error('watchdog gone'); },
    setTimer: () => ({ unref() {} }), clearTimer: () => {} });
  stuck.note(admit, held);
  assert.equal(stuck.note(admit, granted), granted);
});

test('a model wait is announced after the notice delay, again when its reason changes, and when it ends (row 136)', () => {
  const told = [];
  let nowMs = 0;
  let wait = { blockingSessionId: 'chat_a', heldForFirst: false, firstSetBy: '' };
  const make = () => createModelWaitClock({
    suspend: () => () => {}, setTimer: () => ({ unref() {} }), clearTimer: () => {},
    now: () => nowMs, describe: () => wait, announce: (value) => told.push(value),
  });
  const clock = make();
  const admit = { kind: 'inference', phase: 'admit' };
  const held = { status: 'waiting', reason: 'lane_capacity' };
  clock.note(admit, held);
  nowMs = 2_999;
  clock.note(admit, held);
  // A handover that takes a moment says nothing, and ends without a notice.
  clock.note(admit, { status: 'granted' });
  assert.deepEqual(told, []);
  nowMs = 10_000;
  clock.note(admit, held);
  nowMs = 13_000;
  clock.note(admit, held);
  clock.note(admit, held);
  assert.deepEqual(told, [wait]);
  wait = { blockingSessionId: 'chat_a', heldForFirst: true, firstSetBy: 'user' };
  clock.note(admit, held);
  assert.deepEqual(told.at(-1), wait);
  clock.note(admit, { status: 'granted' });
  assert.deepEqual(told.map((value) => value && value.heldForFirst), [false, true, null]);
  // A wait that is not behind another chat (the reply's own helper has the model) is not
  // announced, and one that turns into that ends its line.
  const own = make();
  const named = wait;
  wait = null;
  own.note(admit, held);
  nowMs += 5_000;
  own.note(admit, held);
  assert.equal(told.length, 3);
  wait = named;
  own.note(admit, held);
  wait = null;
  own.note(admit, held);
  assert.deepEqual(told.slice(3), [named, null]);
  wait = named;
  // The end of the request ends an announced wait too: a reply that pauses gets no terminal event.
  const closing = make();
  closing.note(admit, held);
  nowMs += 5_000;
  closing.note(admit, held);
  assert.equal(told.length, 6);
  closing.close();
  closing.close();
  assert.deepEqual(told.slice(6), [null]);
  // A notice that cannot be described or sent never costs the admission answer.
  for (const describe of [() => { throw new Error('lanes gone'); }, () => named]) {
    let ticks = 0;
    const broken = createModelWaitClock({ suspend: () => () => {}, setTimer: () => ({ unref() {} }),
      clearTimer: () => {}, now: () => (ticks += 5_000), describe,
      announce: () => { throw new Error('window gone'); } });
    assert.equal(broken.note(admit, held), held);
  }
});

test('the model wait notice names the blocker and who put it first (row 136)', () => {
  const emitted = [];
  const service = { emit: (channel, payload) => emitted.push([channel, payload]),
    sessionRuntime: { lanes: { firstSession: () => ({ session_id: 'chat_a', set_by: 'primary', set_at: 1 }) } } };
  const runtime = { getEventBase: () => ({ streamId: 'stream_b', sessionId: 'chat_b' }) };
  let wait = { blocking_session_id: 'chat_a', held_for_first: true };
  const notice = createModelWaitNotice(service, runtime, { inferenceWait: () => wait });
  assert.deepEqual(notice.describe(), { blockingSessionId: 'chat_a', heldForFirst: true, firstSetBy: 'primary',
    holderKind: '', holderTitle: '' });
  wait = { blocking_session_id: null, held_for_first: false };
  assert.deepEqual(notice.describe(), { blockingSessionId: '', heldForFirst: false, firstSetBy: '',
    holderKind: '', holderTitle: '' });
  // Nothing to say when the gateway names no wait behind another chat, or keeps none at all.
  wait = null;
  assert.equal(notice.describe(), null);
  assert.equal(createModelWaitNotice(service, runtime, null).describe(), null);
  notice.announce({ blockingSessionId: 'chat_a', heldForFirst: false, firstSetBy: '' });
  notice.announce(null);
  assert.deepEqual(emitted, [
    ['chat-stream', { type: 'model_waiting', waitState: 'waiting', blockingSessionId: 'chat_a', heldForFirst: false,
      firstSetBy: '', streamId: 'stream_b', sessionId: 'chat_b' }],
    ['chat-stream', { type: 'model_waiting', waitState: 'granted', streamId: 'stream_b', sessionId: 'chat_b' }],
  ]);
});

test('Stop reaches an unattended turn through the same active-turn registry as a typed one (JB-219)', async (t) => {
  const { startManagedSidecarChatStream } = require('../services/backend/managed-sidecar-chat');
  const { cancelChatStream } = require('../services/backend/backend-chat-stream');
  const { buildManagedChatRequest, createManagedChatServiceStub } = require('./helpers/managed-sidecar-chat-lifecycle-helpers');
  const { cleanupTrackedResources } = require('./helpers/resource-cleanup');
  t.after(() => cleanupTrackedResources());
  for (const applicationTurn of ['scheduled_check', 'wake', 'digest', 'auto_resume']) {
    const service = createManagedChatServiceStub();
    const sessionId = `session_unattended_stop_${applicationTurn}`;
    service.sessionStore.createSessionWithId(sessionId, {});
    let sendSignal = null;
    service.sidecarManager = { process: { pid: 4242 }, getStatus: () => ({ phase: 'ready' }) };
    service.sidecarClient = {
      connected: true,
      chatSend(_params, options = {}) {
        sendSignal = options.signal;
        return new Promise((_resolve, reject) => {
          options.signal?.addEventListener('abort', () => reject(options.signal.reason), { once: true });
        });
      },
    };
    const stream = await startManagedSidecarChatStream(service, buildManagedChatRequest({
      sessionId, prompt: 'unattended work', applicationTurn,
    }));
    const controller = service.activeStreams.get(stream.streamId);
    assert.ok(controller, `${applicationTurn}: the turn is registered for Stop`);
    while (!sendSignal) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(cancelChatStream(service, stream.streamId), true, applicationTurn);
    await controller._pendingPromise.catch(() => {});
    assert.equal(sendSignal.aborted, true, `${applicationTurn}: Stop aborts the model request`);
    assert.equal(service.activeStreams.has(stream.streamId), false, applicationTurn);
  }
});
