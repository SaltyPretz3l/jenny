'use strict';

// When a paired phone is told that something waits (row 229 R2.2).

const assert = require('node:assert/strict');
const test = require('node:test');

const { createRemoteAlerts } = require('../../services/remote/remote-alerts');
const { REMOTE_LIMITS } = require('../../services/remote/remote-limits');

function setup({ counts = { approvals: 1, questions: 0, parked: 0 }, watched = false, active = false } = {}) {
  const world = { sent: [], timers: [], cleared: 0, at: 1000, counts, watched, active };
  const alerts = createRemoteAlerts({
    notify: async (input) => { world.sent.push(input); },
    countPending: () => world.counts,
    isWatched: () => world.watched,
    isDesktopActive: () => world.active,
    now: () => world.at,
    setTimer: (fn, ms) => { const timer = { fn, ms }; world.timers.push(timer); return timer; },
    clearTimer: () => { world.cleared += 1; },
  });
  return { alerts, world };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('a waiting decision alerts once after the delay, with a total and nothing else', async () => {
  const { alerts, world } = setup({ counts: { approvals: 2, questions: 1, parked: 1 } });
  alerts.observe('pending_changed', { stream_id: 's1', session_id: 'chat_a' });
  alerts.observe('pending_changed', { stream_id: 's2', session_id: 'chat_b' });
  assert.equal(world.timers.length, 1);
  assert.equal(world.timers[0].ms, REMOTE_LIMITS.PUSH_APPROVAL_DELAY_MS);
  assert.deepEqual(world.sent, []);
  world.timers[0].fn();
  await settle();
  assert.deepEqual(world.sent, [{ event: 'approval_waiting', count: 4, surface: 'personal' }]);
  // The next change arms a new timer.
  alerts.observe('pending_changed', { stream_id: 's1' });
  assert.equal(world.timers.length, 2);
});

test('nothing is sent when the decision was answered in time or a phone is watching', async () => {
  const answered = setup({ counts: { approvals: 0, questions: 0, parked: 0 } });
  answered.alerts.observe('pending_changed', { stream_id: 's1' });
  answered.world.timers[0].fn();
  await settle();
  assert.deepEqual(answered.world.sent, []);

  const watched = setup({ watched: true });
  watched.alerts.observe('pending_changed', { stream_id: 's1' });
  watched.world.timers[0].fn();
  watched.alerts.observe('turn_started', { stream_id: 's1' });
  watched.world.at += REMOTE_LIMITS.PUSH_LONG_RUN_MS;
  watched.alerts.observe('turn_finished', { stream_id: 's1' });
  await settle();
  assert.deepEqual(watched.world.sent, []);
});

test('only a long run that this process saw start announces its end', async () => {
  const { alerts, world } = setup();
  alerts.observe('turn_started', { stream_id: 'quick' });
  world.at += REMOTE_LIMITS.PUSH_LONG_RUN_MS - 1;
  alerts.observe('turn_finished', { stream_id: 'quick' });
  alerts.observe('turn_finished', { stream_id: 'never_started' });
  alerts.observe('turn_started', { stream_id: 'long' });
  world.at += REMOTE_LIMITS.PUSH_LONG_RUN_MS;
  alerts.observe('turn_finished', { stream_id: 'long' });
  alerts.observe('turn_finished', { stream_id: 'long' });
  await settle();
  assert.deepEqual(world.sent, [{ event: 'run_finished', count: 1, surface: 'personal' }]);
});

test('bad input, a failing reader and a failing sender never throw; dispose silences it', async () => {
  const { alerts, world } = setup();
  for (const payload of [null, 'x', 7, {}, { stream_id: 9 }]) alerts.observe('turn_started', payload);
  alerts.observe('delta', { stream_id: 's1', text: 'secret' });
  assert.deepEqual(world.timers, []);

  const held = {};
  const failing = createRemoteAlerts({
    notify: () => { throw new Error('down'); },
    countPending: () => { throw new Error('down'); },
    setTimer: (fn) => { held.fn = fn; return {}; },
    clearTimer: () => {},
  });
  failing.observe('pending_changed', { stream_id: 's1' });
  held.fn();
  await settle();

  alerts.observe('pending_changed', { stream_id: 's1' });
  alerts.dispose();
  assert.equal(world.cleared, 1);
  world.timers[0].fn();
  alerts.observe('turn_started', { stream_id: 'x' });
  await settle();
  assert.deepEqual(world.sent, []);
  assert.throws(() => createRemoteAlerts({}), TypeError);
});

// Plan 6.4: the long-run alert and the Team alerts stay quiet while the owner is at an active Desktop; an approval waiting
// on the owner still alerts (trigger 1 keeps its rule).
test('a finished long run does not alert while Desktop is active, and does once it is not', async () => {
  const { alerts, world } = setup({ active: true });
  const finishLongRun = (id) => {
    alerts.observe('turn_started', { stream_id: id });
    world.at += REMOTE_LIMITS.PUSH_LONG_RUN_MS;
    alerts.observe('turn_finished', { stream_id: id });
  };
  finishLongRun('a');
  await settle();
  assert.deepEqual(world.sent, []);
  world.active = false;
  finishLongRun('b');
  await settle();
  assert.deepEqual(world.sent, [{ event: 'run_finished', count: 1, surface: 'personal' }]);
});

test('a personal approval waiting still alerts while Desktop is active (it keeps its own rule)', async () => {
  const { alerts, world } = setup({ active: true });
  alerts.observe('pending_changed', { stream_id: 's1' });
  world.timers[0].fn();
  await settle();
  assert.deepEqual(world.sent, [{ event: 'approval_waiting', count: 1, surface: 'personal' }]);
});

test('a Team approval waiting alerts after the delay with a total, once per new approval', async () => {
  const { alerts, world } = setup();
  alerts.observe('team_activity', { team_id: 'team_a', session_id: 's1', approvals: 1, questions: 0, running: true });
  alerts.observe('team_activity', { team_id: 'team_a', session_id: 's2', approvals: 2, questions: 0, running: true });
  assert.equal(world.timers.length, 1);
  assert.equal(world.timers[0].ms, REMOTE_LIMITS.PUSH_APPROVAL_DELAY_MS);
  world.timers[0].fn();
  await settle();
  assert.deepEqual(world.sent, [{ event: 'approval_waiting', count: 3, surface: 'team' }]);
  // The same count again (a running flag flipped) is not a new approval.
  alerts.observe('team_activity', { team_id: 'team_a', session_id: 's1', approvals: 1, questions: 0, running: false });
  assert.equal(world.timers.length, 1);
  // A new one arms again.
  alerts.observe('team_activity', { team_id: 'team_a', session_id: 's1', approvals: 2, questions: 0, running: false });
  assert.equal(world.timers.length, 2);
});

test('a Team approval answered in time, or seen on an active Desktop or a watching phone, sends nothing', async () => {
  const answered = setup();
  answered.alerts.observe('team_activity', { team_id: 'team_a', session_id: 's1', approvals: 1, running: true });
  answered.alerts.observe('team_activity', { team_id: 'team_a', session_id: 's1', approvals: 0, running: true });
  answered.world.timers[0].fn();
  const active = setup({ active: true });
  active.alerts.observe('team_activity', { team_id: 'team_a', session_id: 's1', approvals: 1, running: true });
  active.world.timers[0].fn();
  const watched = setup({ watched: true });
  watched.alerts.observe('team_activity', { team_id: 'team_a', session_id: 's1', approvals: 1, running: true });
  watched.world.timers[0].fn();
  await settle();
  assert.deepEqual([answered, active, watched].map((one) => one.world.sent), [[], [], []]);
});

test('Team mentions are gathered into one alert after the delay, and stay quiet on an active Desktop', async () => {
  const { alerts, world } = setup();
  alerts.observeTeamMention();
  alerts.observeTeamMention();
  assert.equal(world.timers.length, 1);
  world.timers[0].fn();
  await settle();
  assert.deepEqual(world.sent, [{ event: 'team_mention', count: 2, surface: 'team' }]);
  world.active = true;
  alerts.observeTeamMention();
  world.timers[1].fn();
  await settle();
  assert.equal(world.sent.length, 1);
});

test('dispose clears the Team timers too, and a disposed alert object ignores Team signals', async () => {
  const { alerts, world } = setup();
  alerts.observe('team_activity', { team_id: 'team_a', session_id: 's1', approvals: 1, running: true });
  alerts.observeTeamMention();
  alerts.dispose();
  assert.equal(world.cleared, 2);
  alerts.observeTeamMention();
  alerts.observe('team_activity', { team_id: 'team_a', session_id: 's2', approvals: 1, running: true });
  assert.equal(world.timers.length, 2);
});
