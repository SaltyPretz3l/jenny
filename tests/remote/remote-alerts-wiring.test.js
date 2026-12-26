'use strict';

// Remote Control alerts as the runtime wires them (row 229 plan 6.4): Team pushes reach the alert rules, and the
// "Desktop is active" signal from the main process gates them. The rules themselves are in remote-alerts.test.js.
// new-test-file: the runtime's wiring of alerts, team events and the main process signal, not one module.

const assert = require('node:assert/strict');
const test = require('node:test');

const { createRemoteRuntime } = require('../../services/remote/remote-runtime');
const { REMOTE_LIMITS } = require('../../services/remote/remote-limits');
const { createE2eBackend } = require('../helpers/remote-e2e-backend');
const {
  TEAM, ME, SESSION, CHAN, createFakeTeamService, message,
} = require('./helpers/fake-team-service');

const settle = async () => { for (let i = 0; i < 25; i += 1) await new Promise((resolve) => { setImmediate(resolve); }); };

// A started runtime (one loopback listener, no phone) whose push service records what it is asked to send. Timers
// are the test's: the alert delay is ticked, not waited for.
async function wire(t, { active = false } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fixture = await createE2eBackend(t);
  const service = createFakeTeamService();
  const listeners = new Set();
  const notified = [];
  const world = { active };
  const runtime = createRemoteRuntime({
    backendService: fixture.backend,
    deviceStore: { listDevices: () => [], authenticate: () => null, onChange: () => () => {} },
    pairing: {},
    push: { notify: async (input) => { notified.push(input); }, handlers: {} },
    team: { getService: () => service, subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); } },
    isDesktopActive: () => world.active,
    getOrigins: () => [],
    getStaticAssets: () => new Map(),
  });
  await runtime.listen({ port: 0 });
  t.after(() => runtime.close());
  assert.equal(listeners.size, 1, 'the team listener is on');
  const emit = async (channel, payload) => { for (const listener of [...listeners]) listener(channel, payload); await settle(); };
  const tick = async () => { t.mock.timers.tick(REMOTE_LIMITS.PUSH_APPROVAL_DELAY_MS); await settle(); };
  return { emit, tick, notified, world };
}

const activity = (approvals) => ({ team_id: TEAM, kind: 'activity', session_id: SESSION, approvals, questions: 0, running: true });

test('a Team approval waiting alerts on the team surface after the delay', async (t) => {
  const w = await wire(t);
  await w.emit('team.onProject', activity(1));
  assert.deepEqual(w.notified, [], 'not before the delay');
  await w.tick();
  assert.deepEqual(w.notified, [{ event: 'approval_waiting', count: 1, surface: 'team', waiting: 1 }]);
});

test('a Team approval alert is not sent while Desktop is active', async (t) => {
  const w = await wire(t, { active: true });
  await w.emit('team.onProject', activity(1));
  await w.tick();
  assert.deepEqual(w.notified, []);
});

test('a Team mention and a direct message alert as team_mention, gathered, and not while Desktop is active', async (t) => {
  const w = await wire(t);
  const id = (n) => `msg_${String(n).padStart(26, '0')}`;
  await w.emit('team.onChat', { team_id: TEAM, type: 'messages', channel_id: CHAN.team, reset: false, messages: [message(id(1), 1, 'hi', { mentions: [ME] })] });
  await w.emit('team.onChat', { team_id: TEAM, type: 'messages', channel_id: CHAN.dm, reset: false, messages: [message(id(2), 1, 'psst', { channel_id: CHAN.dm })] });
  await w.tick();
  assert.deepEqual(w.notified, [{ event: 'team_mention', count: 2, surface: 'team' }]);

  w.world.active = true;
  await w.emit('team.onChat', { team_id: TEAM, type: 'messages', channel_id: CHAN.team, reset: false, messages: [message(id(3), 2, 'again', { mentions: [ME] })] });
  await w.tick();
  assert.equal(w.notified.length, 1);
});
