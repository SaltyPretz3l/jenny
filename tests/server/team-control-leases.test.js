'use strict';

// Control leases after Row 223 C4 / Row 235 W2.5:
// - Single-owner browser host keeps `ControlLeases` and `control.*` (no `member_id` key).
// - Team hosts hold no `ControlLeases`, refuse `control.acquire`/`heartbeat`/`release` with
//   `unsupported_operation`, and drop `control_changed` and `team_deleted` in `event-scope`.
// - `session.takeover_running` stays intact for `stopRefusal` (project admin / owner on seen session).

const assert = require('node:assert/strict');
const test = require('node:test');

const { ControlLeases } = require('../../server/control-leases');
const { createAuthorizer } = require('../../server/team/authorize');
const { createEventScope } = require('../../server/team/event-scope');
const { ACTIONS, RESERVED_ACTIONS, ROUTER_ACTIONS } = require('../../server/team/operation-registry');
const { subscribeProjectChanges } = require('../../server/team/team-project-commands');
const { createFixture, command, createSession } = require('../helpers/command-router-fixture');
const { createTeamDirectoryFixture } = require('./helpers/team-directory-fixture');
const { startMountedHost } = require('./helpers/team-engine-mount-fixture');

const BOUNDED = Object.freeze({ timeout: 30_000 });

function startTurn(store, sessionId, starter = null) {
  const now = new Date().toISOString();
  assert.ok(store.appendMessage(sessionId, { id: 'message_turn', role: 'user', content: 'secret prompt',
    ...(starter ? { author: { kind: 'member', member_id: starter } } : {}) }));
  store.setActiveTurn(sessionId, { request_id: 'stream_turn', stream_id: 'stream_turn', user_message_id: 'message_turn',
    started_at: now, last_event_at: now, status: 'awaiting_assistant' });
}

test('ControlLeases is single-owner only (no member_id, no revokeMember)', () => {
  const leases = new ControlLeases();
  assert.equal(typeof leases.revokeMember, 'undefined');
  const single = leases.acquire('session_b', 'client_b', 'device_b');
  assert.deepEqual(Object.keys(single).sort(), ['client_id', 'device_id', 'expires_at', 'generation']);
  assert.equal(Object.hasOwn(leases.heartbeat('session_b', 'client_b', 'device_b', single.generation), 'member_id'), false);
  const reacquired = leases.acquire('session_b', 'client_b', 'device_b');
  assert.equal(reacquired.generation, single.generation);
  assert.equal(leases.release('session_b', 'client_b', 'device_b', single.generation), true);
  assert.equal(leases.get('session_b'), null);
});

test('session.takeover_running: a project admin, or the active owner on a conversation they can see', () => {
  const row = ACTIONS['session.takeover_running'];
  assert.equal(row.project, 'admin');
  assert.equal(row.resource, 'session');
  assert.equal(row.ownerSeen, true);
  assert.deepEqual(Object.entries(ACTIONS).filter(([, value]) => value.ownerSeen === true).map(([action]) => action),
    ['session.takeover_running']);
  assert.deepEqual(ROUTER_ACTIONS, ['session.takeover_running']);
  assert.equal(RESERVED_ACTIONS.includes('session.takeover_running'), false);
  const fixture = createTeamDirectoryFixture({ projects: { project_x: { members: {} }, project_del: { state: 'deleting' } } });
  const where = { session_x: 'project_x', session_del: 'project_del', session_none: 'project_none' };
  const { authorize } = createAuthorizer({ directory: fixture.directory, sessionProject: (id) => where[id] ?? null });
  const reason = (who, id) => {
    const verdict = authorize(fixture.actors[who], 'session.takeover_running', { kind: 'session', id });
    return verdict.ok ? 'ok' : verdict.error.reason;
  };
  assert.equal(reason('owner', 'session_x'), 'team_not_found', 'the owner has not joined project_x');
  fixture.setProjectRole(fixture.actors.owner.member_id, 'project_x', 'writer');
  assert.equal(reason('owner', 'session_x'), 'ok', 'joined as a writer');
  fixture.setProjectRole(fixture.actors.member.member_id, 'project_x', 'writer');
  assert.equal(reason('member', 'session_x'), 'role_forbidden');
  fixture.setProjectRole(fixture.actors.member.member_id, 'project_x', 'admin');
  assert.equal(reason('member', 'session_x'), 'ok');
  assert.equal(reason('owner', 'session_general'), 'ok', 'General');
  assert.equal(reason('owner', 'session_none'), 'ok', 'a project with no team row');
  assert.equal(reason('owner', 'session_del'), 'team_project_deleting');
  assert.equal(reason('member', 'session_general'), 'team_not_found');
  assert.equal(authorize(null, 'session.takeover_running', { kind: 'session', id: 'session_x' }).ok, false);
  const blind = createAuthorizer({ directory: fixture.directory }).authorize;
  assert.equal(blind(fixture.actors.member, 'session.takeover_running', { kind: 'session', id: 'session_x' }).error.reason,
    'team_not_found', 'no lookup: General, the owner\'s alone');
});

test('event-scope drops retired control_changed and team_deleted events on team hosts', () => {
  const scope = createEventScope({ sessionScope: { audience: () => new Set(['member_a']) } });
  assert.equal(scope('control_changed', { session_id: 'session_1' }), null);
  assert.equal(scope('team_deleted', { owner_name: 'Owner', deleted_at: 1 }, { audience: new Set(['member_a']) }), null);
  assert.equal(scope.dropCounts()['control_changed:event_type_unlisted'], 1);
  assert.equal(scope.dropCounts()['team_deleted:event_type_unlisted'], 1);
});

test('subscribeProjectChanges isolates throwing callbacks and still announces', () => {
  const calls = { announce: 0, viewers: 0, files: 0 };
  let listener = null;
  const store = { onProjectChange(fn) { listener = fn; return () => {}; }, onMembershipChange: () => () => {} };
  subscribeProjectChanges({
    store,
    announce: () => { calls.announce += 1; },
    dropViewers: () => { calls.viewers += 1; throw new Error('boom'); },
    dropFiles: () => { calls.files += 1; },
  });
  for (const reason of ['members', 'deleting', 'deleted']) {
    assert.doesNotThrow(() => listener({ project_id: 'project_x', reason, member_ids: ['member_a'] }));
  }
  listener({ project_id: 'project_x', reason: 'renamed', member_ids: ['member_a'] });
  assert.deepEqual(calls, { announce: 4, viewers: 3, files: 3 });
});

test('mounted team host holds no ControlLeases and refuses control.* operations', BOUNDED, async (t) => {
  const m = await startMountedHost(t);
  const { member, second } = await m.seed();
  assert.equal(m.context.leases, undefined);
  const router = m.context.router;
  const registered = new Map();
  const send = (seat, operation, params = {}, extra = {}) => {
    if (!registered.has(seat.device_id)) registered.set(seat.device_id, m.context.clients.register(seat.device_id));
    const auth = registered.get(seat.device_id);
    return router.dispatch({ api_version: 1, operation, request_id: `request_${Math.random().toString(36).slice(2)}`,
      client_id: auth.client_id, boot_epoch: m.context.bootEpoch, params, ...extra },
    { deviceId: seat.device_id, clientToken: auth.client_token, isAuthenticated: () => true,
      actor: { member_id: seat.member_id, device_id: seat.device_id } });
  };
  const must = async (promise) => { const answer = await promise; assert.equal(answer.ok, true, JSON.stringify(answer)); return answer; };
  const projectId = (await must(send(member, 'team.project.create', { name: 'Wired' }))).project_id;
  await must(send(member, 'team.project.members.add', { project_id: projectId, member_id: second.member_id, role: 'writer' }));
  const sessionId = (await must(send(member, 'sessions.create', { title: 'Wired', project_id: projectId }))).session.session_id;
  for (const [op, params] of [['control.acquire', { takeover: false }], ['control.heartbeat', {}], ['control.release', {}]]) {
    const res = await send(second, op, params, { session_id: sessionId });
    assert.equal(res.ok, false, op);
    assert.equal(res.error.reason, 'unsupported_operation', op);
  }
  const snap = await must(send(member, 'sessions.snapshot', {}, { session_id: sessionId }));
  assert.equal(snap.snapshot.control, null);
});

test('single-owner: a lease has no member_id key, the event none, and a takeover during a turn still succeeds', async (t) => {
  const f = createFixture();
  t.after(() => f.close());
  const sessionId = await createSession(f);
  const lease = await f.router.dispatch(command(f.a, 'control.acquire', { takeover: false }, { session_id: sessionId }), f.contextA);
  assert.equal(lease.ok, true);
  assert.deepEqual(Object.keys(lease.lease).sort(), ['client_id', 'device_id', 'expires_at', 'generation']);
  const event = f.eventStream.events.filter((entry) => entry.type === 'control_changed').at(-1);
  assert.equal(Object.hasOwn(event.payload, 'member_id'), false);
  startTurn(f.backend.sessionStore, sessionId);
  const taken = await f.router.dispatch(command(f.b, 'control.acquire', { takeover: true }, { session_id: sessionId }), f.contextB);
  assert.equal(taken.ok, true, JSON.stringify(taken));
  assert.equal(Object.hasOwn(taken.lease, 'member_id'), false);
  assert.equal(Object.hasOwn(f.router.snapshot(sessionId).control, 'member_id'), false);
});
