'use strict';

// The shared managed-server state machine (D8) on its own: the serial chain,
// the launch generation, the startup abort, the halted and cleanup-unconfirmed
// latches, stoppedBy, retained identity and observer isolation. The three
// managers' behaviour over it is covered by their own test files.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createManagedServerStateMachine, exitReason } = require('../services/managed-server-state-machine');

function makeMachine(overrides = {}) {
  const logs = [];
  const transitions = [];
  let clock = 100;
  const reconcile = { confirmed: false, calls: 0 };
  const sm = createManagedServerStateMachine({
    kind: 'test_server',
    initialStatus: { pid: 0, alias: '', lastError: '', stoppedBy: '', identityRetained: false, identityReused: false, changedAt: 0 },
    onStateChange: (status) => { transitions.push(status); },
    log: (level, event, fields) => logs.push({ level, event, fields }),
    now: () => ++clock,
    downPatch: { pid: 0 },
    reconcile: () => {
      reconcile.calls += 1;
      return { confirmed: reconcile.confirmed };
    },
    ...overrides,
  });
  return { sm, logs, transitions, reconcile };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

// A minimal adapter: a launch that spawns unless the machine refuses it.
function adapter(sm, spawned) {
  return {
    reuseIdentity: false,
    resume: () => sm.getStatus(),
    needsRelaunch: () => sm.state !== 'ready',
    stopCurrent: async () => sm.settleIdleStop(''),
    relaunch: () => sm.admitLaunch() || (spawned.push(sm.nextGeneration()), sm.setState('ready', { pid: 7 }), sm.getStatus()),
  };
}

test('setState stamps changedAt, applies the down patch, returns the observer value and rejects unknown states', () => {
  const { sm, transitions } = makeMachine({ onStateChange: (status) => `seen:${status.state}` });
  assert.equal(sm.setState('ready', { pid: 42, alias: 'm' }), 'seen:ready');
  assert.deepEqual(sm.getStatus(), { state: 'ready', pid: 42, alias: 'm', lastError: '', stoppedBy: '', identityRetained: false, identityReused: false, changedAt: 101 });
  sm.setState('crashed', { pid: 9 });
  assert.equal(sm.getStatus().pid, 0, 'the down patch wins over the caller patch');
  assert.equal(sm.getStatus().changedAt, 102);
  assert.throws(() => sm.setState('paused'), /test_server_manager_invalid_state:paused/u);
  assert.deepEqual(transitions, []);
  const copy = sm.getStatus();
  copy.alias = 'mutated';
  assert.equal(sm.getStatus().alias, 'm', 'getStatus returns a copy');
});

test('a throwing state listener never breaks the transition', () => {
  const { sm } = makeMachine({ onStateChange: () => { throw new Error('observer boom'); } });
  assert.equal(sm.setState('starting', { alias: 'm' }), undefined);
  assert.equal(sm.state, 'starting');
  assert.equal(sm.getStatus().alias, 'm');
});

test('serialize runs operations in order, each after the previous settles, even when one throws', async () => {
  const { sm } = makeMachine();
  const order = [];
  let release;
  const first = sm.serialize(() => new Promise((resolve) => { release = resolve; }).then(() => order.push('first')));
  const second = sm.serialize(async () => { order.push('second'); throw new Error('second failed'); });
  const third = sm.serialize(async () => { order.push('third'); return 'done'; });
  await tick();
  assert.deepEqual(order, []);
  release();
  await first;
  await assert.rejects(second, /second failed/u);
  assert.equal(await third, 'done');
  assert.deepEqual(order, ['first', 'second', 'third']);
  assert.equal((await sm.settled()).state, 'stopped');
});

test('a superseded generation is no longer current, and an early exit is kept for its launch only', () => {
  const { sm } = makeMachine();
  const launch = sm.beginLaunch();
  assert.equal(sm.isCurrent(launch), true);
  sm.setState('starting');
  assert.equal(sm.exitIsCrash(launch, { pid: 5, code: 3 }, 0), false, 'an exit while starting is not a crash');
  assert.deepEqual(sm.takeEarlyExit(5), { pid: 5, code: 3 });
  assert.equal(sm.takeEarlyExit(5), null, 'taken once');
  sm.setState('ready', { pid: 6 });
  assert.equal(sm.exitIsCrash(launch, { pid: 5 }, 6), false, 'another child of the same launch is noise');
  assert.equal(sm.exitIsCrash(launch, { pid: 6, code: 1 }, 6), true);
  sm.nextGeneration();
  assert.equal(sm.isCurrent(launch), false);
  assert.equal(sm.exitIsCrash(launch, { pid: 6 }, 6), false, 'a retired launch never moves the state');
  assert.equal(exitReason({ code: 0 }), '0');
  assert.equal(exitReason({ code: null, signal: 'SIGKILL' }), 'SIGKILL');
  assert.equal(exitReason(null), 'unknown');
});

test('abortStartup aborts the current controller, moves the epoch, and endStartup ignores a replaced one', async () => {
  const { sm } = makeMachine();
  const first = sm.beginStartup();
  const second = sm.beginStartup();
  sm.endStartup(first);
  const epoch = sm.startupEpoch;
  sm.abortStartup();
  assert.equal(second.signal.aborted, true);
  assert.equal(first.signal.aborted, false, 'only the current startup is aborted');
  assert.equal(sm.startupEpoch, epoch + 1);
  sm.abortStartup();
  assert.equal(sm.startupEpoch, epoch + 2, 'the epoch moves even with no startup in flight');

  const waiting = sm.beginStartup();
  let done = false;
  const wait = sm.awaitObserver(new Promise(() => {}), waiting).then(() => { done = true; });
  await tick();
  assert.equal(done, false, 'the launch waits for its observer');
  sm.abortStartup();
  await wait;
  assert.equal(done, true, 'an abort ends the wait');
});

test('halt refuses a start already queued and every new one, and nothing spawns', async () => {
  const { sm, logs } = makeMachine();
  const spawned = [];
  let release;
  const blocker = sm.serialize(() => new Promise((resolve) => { release = resolve; }));
  const queued = sm.ensureRunning(adapter(sm, spawned));
  await tick();
  sm.halt();
  release();
  await blocker;
  const status = await queued;
  assert.equal(status.state, 'stopped');
  assert.equal(status.lastError, 'test_server_halted');
  assert.equal((await sm.ensureRunning(adapter(sm, spawned))).lastError, 'test_server_halted');
  assert.equal((await sm.restart(adapter(sm, spawned))).lastError, 'test_server_halted');
  assert.deepEqual(spawned, []);
  assert.equal(sm.isHalted(), true);
  assert.ok(logs.some((entry) => entry.event === 'test.server.launch_refused' && entry.fields.reason === 'test_server_halted'));
});

test('the emergency stop halts, retires the generation, kills the child and stops once', () => {
  const { sm } = makeMachine();
  const killed = [];
  const launch = sm.beginLaunch();
  const controller = sm.beginStartup();
  sm.setState('ready', { pid: 3, stoppedBy: '' });
  sm.retainIdentity({ apiKey: 'k' });
  sm.emergencyStop({ stopSync: () => killed.push(3) }, { alias: '' });
  assert.deepEqual(killed, [3]);
  assert.equal(controller.signal.aborted, true);
  assert.equal(sm.isCurrent(launch), false);
  assert.equal(sm.hasRetainedIdentity(), false);
  assert.equal(sm.isHalted(), true);
  assert.deepEqual({ ...sm.getStatus(), changedAt: 0 }, { state: 'stopped', pid: 0, alias: '', lastError: '', stoppedBy: '', identityRetained: false, identityReused: false, changedAt: 0 });
  const changedAt = sm.getStatus().changedAt;
  sm.emergencyStop(null);
  assert.equal(sm.getStatus().changedAt, changedAt, 'a second emergency stop does not transition again');
});

test('the cleanup-unconfirmed latch refuses launches until a reconcile confirms the exit', async () => {
  const { sm, reconcile, logs } = makeMachine();
  assert.equal(sm.cleanupUnconfirmed(), false);
  assert.equal(reconcile.calls, 0, 'no reconcile without a pending latch');
  sm.markCleanupUnconfirmed();
  assert.equal(sm.cleanupUnconfirmed(), true);
  const spawned = [];
  const refused = await sm.ensureRunning(adapter(sm, spawned));
  assert.equal(refused.lastError, 'stop_unconfirmed');
  assert.deepEqual(spawned, []);
  assert.deepEqual(logs.at(-1), { level: 'WARN', event: 'test.server.launch_refused', fields: { reason: 'stop_unconfirmed' } });
  reconcile.confirmed = true;
  assert.equal(sm.cleanupUnconfirmed(), false);
  assert.equal((await sm.ensureRunning(adapter(sm, spawned))).state, 'ready');
  assert.equal(spawned.length, 1);

  const throwing = makeMachine({ reconcile: () => { throw new Error('reaper failed'); } });
  throwing.sm.markCleanupUnconfirmed();
  assert.equal(throwing.sm.cleanupUnconfirmed(), true, 'a throwing reconcile fails closed');
});

test('a failed child stop sets the latch and is never laundered into a clean stop', async () => {
  const { sm, logs } = makeMachine();
  sm.setState('ready', { pid: 4 });
  assert.equal(await sm.stopTrackedChild({ stop: async () => ({ confirmed: false }) }), 'stop_unconfirmed');
  assert.equal(sm.state, 'stopping');
  assert.equal(sm.finishStop({ stopError: 'stop_unconfirmed', stoppedBy: 'engine_switch' }).stoppedBy, '');
  assert.equal(sm.settleIdleStop('engine_switch').lastError, 'stop_unconfirmed', 'the next stop stays unclean');
  assert.equal(await sm.stopTrackedChild({ stop: async () => { throw new Error('taskkill'); } }), 'stop_failed:taskkill');
  assert.ok(logs.some((entry) => entry.event === 'test.server.stop_failed'));
  const terse = makeMachine({ stopFailureDetail: false });
  assert.equal(await terse.sm.stopTrackedChild({ stop: async () => { throw new Error('x'); } }), 'stop_failed');
});

test('stoppedBy is set by a confirmed stop and cleared by the next start', async () => {
  const { sm } = makeMachine();
  sm.setState('ready', { pid: 4 });
  assert.equal(await sm.stopTrackedChild({ stop: async () => ({ confirmed: true }) }), '');
  assert.equal(sm.finishStop({ stopError: '', stoppedBy: 'engine_switch' }).stoppedBy, 'engine_switch');
  assert.equal(sm.settleIdleStop('watchdog').stoppedBy, 'engine_switch', 'a clean idle stop does not transition again');
  sm.setState('starting', { alias: 'm' });
  assert.equal(sm.getStatus().stoppedBy, '');
  sm.setState('stopped', { lastError: 'boom' });
  assert.equal(sm.settleIdleStop('engine_switch').stoppedBy, 'engine_switch', 'an idle stop after a failure records who asked');
});

test('a retained identity is parked only by a confirmed stop and resumed exactly once', async () => {
  const { sm, logs } = makeMachine();
  sm.setState('stopping');
  assert.equal(sm.finishStop({ stopError: 'stop_unconfirmed', identity: { apiKey: 'k' } }).identityRetained, false);
  sm.setState('stopping');
  assert.equal(sm.finishStop({ stopError: '', identity: { apiKey: 'k' } }).identityRetained, true);
  const relaunched = [];
  await sm.resumeRetainedIdentity((identity) => { relaunched.push(identity.apiKey); return sm.getStatus(); });
  assert.deepEqual(relaunched, ['k']);
  assert.equal(sm.getStatus().identityRetained, false);
  const missing = await sm.resumeRetainedIdentity(() => assert.fail('nothing parked'));
  assert.equal(missing.lastError, 'test_server_identity_missing');
  assert.ok(logs.some((entry) => entry.event === 'test.server.identity_restore_skipped'));
});

test('a refused launch never touches a ready server, and a throwing gate admits', async () => {
  const { sm } = makeMachine({ launchGate: () => 'gpu_lease_active' });
  sm.setState('ready', { pid: 4, lastError: '' });
  assert.equal(sm.refusedStatus('gpu_lease_active').lastError, '');
  const spawned = [];
  const early = await sm.restart(adapter(sm, spawned));
  assert.equal(early.state, 'ready');
  assert.equal(early.lastError, '');
  assert.deepEqual(spawned, []);
  const throwing = makeMachine({ launchGate: () => { throw new Error('gate boom'); } });
  assert.equal(throwing.sm.launchRefusal(), '');
});

test('a stop asked while a launch is still queued retires it before it spawns', async () => {
  const { sm } = makeMachine();
  const spawned = [];
  let release;
  const busy = sm.serialize(() => new Promise((resolve) => { release = resolve; }));
  const queued = sm.ensureRunning(adapter(sm, spawned));
  const queuedRestart = sm.restart(adapter(sm, spawned));
  sm.abortStartup(); // what stop() and a superseding restart() do before they queue
  await tick();
  release();
  await busy;
  assert.equal((await queued).state, 'stopped');
  await queuedRestart;
  assert.deepEqual(spawned, [], 'neither queued launch spawned');
  await sm.ensureRunning(adapter(sm, spawned));
  assert.equal(spawned.length, 1, 'a launch asked after the stop runs');
});

test('a watchdog trip stops the tracked server once and ignores a trip for a replaced one', async () => {
  const { sm, logs } = makeMachine();
  const stops = [];
  const handle = { pid: 7 };
  const options = { getHandle: () => handle, stopCurrent: async (request) => { stops.push(request); return sm.getStatus(); } };

  sm.setState('ready', { pid: 7 });
  const trip = { watts: 650, tempC: 91 };
  await sm.tripWatchdog(trip, options);
  assert.deepEqual(stops, [{ stoppedBy: 'watchdog', trip }]);
  assert.deepEqual(logs.find((entry) => entry.event === 'test.server.watchdog_stop').fields, { pid: 7, watts: 650, tempC: 91 });

  sm.setState('ready', { pid: 8 });
  await sm.tripWatchdog(trip, { ...options, getHandle: () => ({ pid: 9 }) });
  assert.equal(stops.length, 1, 'a handle other than the tripped pid is never stopped');
  sm.setState('stopped');
  await sm.tripWatchdog(trip, { ...options, getHandle: () => null });
  assert.equal(stops.length, 1);
});

test('the boot autostart launches only the last used server, with startup loading on and openai-compatible active', async () => {
  const { sm, logs } = makeMachine();
  const launched = [];
  const config = { localEngines: { startupModelLoad: true }, preferred: 'openai-compatible' };
  const shell = () => ({ getLocalEngines: () => config.localEngines, getState: () => ({ preferredEngineType: config.preferred }) });
  const boot = (extra = {}) => sm.startFromSettings({
    getShellConfigService: shell, lastUsed: () => extra.target ?? 'artifact-a', launch: async (target) => { launched.push(target); return sm.getStatus(); }, ...extra,
  });

  assert.equal((await boot({ target: '' })).autostarted, false, 'not the last used server');
  config.localEngines = { startupModelLoad: false };
  assert.equal((await boot()).autostarted, false);
  assert.ok(logs.some((entry) => entry.event === 'test.server.autostart_disabled'));
  config.localEngines = { startupModelLoad: true };
  assert.equal((await boot({ engineType: 'ollama' })).autostarted, false);
  assert.ok(logs.some((entry) => entry.event === 'test.server.autostart_skipped'));
  assert.deepEqual(launched, []);

  assert.equal((await boot()).autostarted, true);
  assert.deepEqual(launched, ['artifact-a']);
  sm.setState('ready', { pid: 3 });
  assert.equal((await boot()).autostarted, false, 'a ready server is left as it is');
  assert.equal(launched.length, 1);
});

test('the boot autostart answers a refused launch without launching', async () => {
  const { sm } = makeMachine({ launchGate: () => 'gpu_lease_held' });
  const status = await sm.startFromSettings({
    getShellConfigService: () => ({ getLocalEngines: () => ({}), getState: () => ({}) }),
    lastUsed: () => true,
    launch: () => assert.fail('a refused launch never runs'),
  });
  assert.equal(status.lastError, 'gpu_lease_held');
  assert.equal(status.autostarted, false);
});
