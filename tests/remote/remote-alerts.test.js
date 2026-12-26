'use strict';

// When a paired phone is told that something waits (row 229 R2.2).

const assert = require('node:assert/strict');
const test = require('node:test');

const { createRemoteAlerts } = require('../../services/remote/remote-alerts');
const { REMOTE_LIMITS } = require('../../services/remote/remote-limits');

function setup({ counts = { approvals: 1, questions: 0, parked: 0 }, watched = false, active = false, visible = () => true, teamRows } = {}) {
  const world = { sent: [], timers: [], cleared: 0, at: 1000, counts, watched, active, visible, counted: 0 };
  const alerts = createRemoteAlerts({
    notify: async (input) => { world.sent.push(input); },
    countPending: () => { world.counted += 1; return world.counts; },
    isVisibleSession: (id) => world.visible(id),
    ...(teamRows ? { countTeamRows: teamRows } : {}),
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
  assert.deepEqual(world.sent, [{ event: 'approval_waiting', count: 4, surface: 'personal', waiting: 4 }]);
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

test('row 277: an answer given on the PC never raises an alert about the cards still waiting', () => {
  const { alerts, world } = setup();
  alerts.observe('pending_changed', { stream_id: 's1', answered: true });
  assert.equal(world.timers.length, 0);
});

test('a personal approval waiting still alerts while Desktop is active (it keeps its own rule)', async () => {
  const { alerts, world } = setup({ active: true });
  alerts.observe('pending_changed', { stream_id: 's1' });
  world.timers[0].fn();
  await settle();
  assert.deepEqual(world.sent, [{ event: 'approval_waiting', count: 1, surface: 'personal', waiting: 1 }]);
});

test('a Team approval waiting alerts after the delay with a total, once per new approval', async () => {
  const { alerts, world } = setup();
  alerts.observe('team_activity', { team_id: 'team_a', session_id: 's1', approvals: 1, questions: 0, running: true });
  alerts.observe('team_activity', { team_id: 'team_a', session_id: 's2', approvals: 2, questions: 0, running: true });
  assert.equal(world.timers.length, 1);
  assert.equal(world.timers[0].ms, REMOTE_LIMITS.PUSH_APPROVAL_DELAY_MS);
  world.timers[0].fn();
  await settle();
  assert.deepEqual(world.sent, [{ event: 'approval_waiting', count: 3, surface: 'team', waiting: 3 }]);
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

// The phone's icon count is the length of its Needs you list: a personal decision is a row, a waiting Team chat is one row.
test('waiting is the personal decisions plus the Team conversations that wait, on both surfaces', async () => {
  const { alerts, world } = setup({ counts: { approvals: 1, questions: 1, parked: 1 } });
  alerts.observe('team_activity', { team_id: 'team_a', session_id: 's1', approvals: 5, running: true });
  alerts.observe('team_activity', { team_id: 'team_a', session_id: 's2', approvals: 1, running: true });
  alerts.observe('pending_changed', { stream_id: 'p1' });
  world.timers[0].fn();
  world.timers[1].fn();
  await settle();
  assert.deepEqual(world.sent.sort((a, b) => a.surface.localeCompare(b.surface)), [
    { event: 'approval_waiting', count: 3, surface: 'personal', waiting: 5 },
    { event: 'approval_waiting', count: 6, surface: 'team', waiting: 5 },
  ]);
});

test('a Team chat that waited before listening started is counted too, and a list that cannot be read is not', async () => {
  for (const [teamRows, waiting] of [[async () => 2, 3], [async () => { throw new Error('down'); }, 1], [async () => 'x', 1]]) {
    const { alerts, world } = setup({ teamRows });
    alerts.observe('pending_changed', { stream_id: 's1' });
    world.timers[0].fn();
    await settle();
    assert.equal(world.sent[0].waiting, waiting);
  }
});

test('a Team alert leaves waiting out when the personal count cannot be read, and reads nothing when it stays quiet', async () => {
  for (const counts of [null, 'x']) {
    const { alerts, world } = setup({ counts });
    alerts.observe('team_activity', { team_id: 'team_a', session_id: 's1', approvals: 2, running: true });
    world.timers[0].fn();
    await settle();
    assert.deepEqual(world.sent, [{ event: 'approval_waiting', count: 2, surface: 'team' }]);
  }
  const rejected = [];
  let fire = null;
  const failing = createRemoteAlerts({
    notify: async (input) => { rejected.push(input); },
    countPending: async () => { throw new Error('down'); },
    setTimer: (fn) => { fire = fn; return {}; },
    clearTimer: () => {},
  });
  failing.observe('team_activity', { team_id: 'team_a', session_id: 's1', approvals: 1, running: true });
  fire();
  await settle();
  assert.deepEqual(rejected, [{ event: 'approval_waiting', count: 1, surface: 'team' }]);

  for (const quiet of [{ active: true }, { watched: true }]) {
    const { alerts, world } = setup(quiet);
    alerts.observe('team_activity', { team_id: 'team_a', session_id: 's1', approvals: 1, running: true });
    world.timers[0].fn();
    await settle();
    assert.equal(world.counted, 0, JSON.stringify(quiet));
  }
});

test('a finished long run names its chat only while a phone may see it, and is sent either way', async () => {
  const asked = [];
  const { alerts, world } = setup({ visible: (id) => { asked.push(id); if (id === 'chat_throws') throw new Error('store'); return id === 'chat_a'; } });
  const run = async (stream, sessionId) => {
    alerts.observe('turn_started', { stream_id: stream }, sessionId);
    world.at += REMOTE_LIMITS.PUSH_LONG_RUN_MS;
    assert.equal(asked.includes(sessionId), false, 'asked when the alert goes out, not before');
    alerts.observe('turn_finished', { stream_id: stream }, sessionId);
    await settle();
    return world.sent.pop();
  };
  const bare = { event: 'run_finished', count: 1, surface: 'personal' };
  assert.deepEqual(await run('a', 'chat_a'), { ...bare, session_id: 'chat_a' });
  assert.deepEqual(await run('b', 'chat_hidden'), bare);
  assert.deepEqual(await run('c', 'chat_throws'), bare);
  assert.deepEqual(await run('d', 'bad id\n'), bare);
  assert.deepEqual(await run('e', 'x'.repeat(129)), bare);
  assert.deepEqual(await run('f', undefined), bare);
  assert.deepEqual(asked, ['chat_a', 'chat_hidden', 'chat_throws'], 'an id off the wire pattern is never looked up');
});

test('without a visibility reader no alert names a chat', async () => {
  const sent = [];
  let at = 0;
  const alerts = createRemoteAlerts({ notify: async (input) => { sent.push(input); }, countPending: () => null, now: () => at });
  alerts.observe('turn_started', { stream_id: 'a' }, 'chat_a');
  at = REMOTE_LIMITS.PUSH_LONG_RUN_MS;
  alerts.observe('turn_finished', { stream_id: 'a' }, 'chat_a');
  await settle();
  assert.deepEqual(sent, [{ event: 'run_finished', count: 1, surface: 'personal' }]);
});

test('JB-511: a notice about a Team chat carries no count and leaves the waiting approval alone', async () => {
  const { alerts, world } = setup();
  alerts.observe('team_activity', { team_id: 'team_a', session_id: 's1', approvals: 1 });
  // The push that follows `project_waiting` on the same tick: ids only.
  alerts.observe('team_activity', { team_id: 'team_a', session_id: 's1' });
  world.timers[0].fn();
  await settle();
  assert.deepEqual(world.sent, [{ event: 'approval_waiting', count: 1, surface: 'team', waiting: 2 }]);
});
