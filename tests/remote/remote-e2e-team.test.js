'use strict';

// Desktop Remote Control with a Team (row 229 R4.1), end to end: the real service, runtime, router, proxy and
// HTTP server over real sockets, in front of a mocked team facade (the shape the main process hands over:
// `{ getService, subscribe }`). A paired phone reads and writes a team conversation through Desktop only.
// new-test-file: the Team flows over real loopback sockets; the world is shared with remote-e2e.test.js through
// tests/remote/helpers/remote-e2e-world.js and that file is at its line ceiling.

const assert = require('node:assert/strict');
const test = require('node:test');

const { waitUntil, openEvents, setup, pairPhone, command, refused } = require('./helpers/remote-e2e-world');
const {
  TEAM, ANA, PROJECT, SESSION, CHAN, createFakeTeamService, assertNoHostile,
} = require('./helpers/fake-team-service');

function teamFacade(service) {
  const listeners = new Set();
  return {
    listeners,
    getService: () => service,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    emit(channel, payload) { for (const listener of [...listeners]) listener(channel, payload); },
  };
}

const ok = (answer) => { assert.equal(answer.status, 200, JSON.stringify(answer.json)); return answer.json.data; };
const methods = (service) => service.calls.map((call) => call.method);

test('no team: the phone sees no Team, every team operation answers team_unavailable and admin stays on the desktop', async (t) => {
  const ctx = await setup(t);
  const phone = await pairPhone(ctx);
  const boot = ok(await command(ctx, phone, 'remote.bootstrap'));
  assert.equal(boot.capabilities.team, false);
  assert.deepEqual(boot.teams_summary, []);
  refused(await command(ctx, phone, 'team.list'), 503, 'team_unavailable');
  refused(await command(ctx, phone, 'team.channels.list', { team_id: TEAM }), 503, 'team_unavailable');
  refused(await command(ctx, phone, 'team.host.start'), 403, 'desktop_only');
  refused(await command(ctx, phone, 'team.invite.create', { team_id: TEAM }), 403, 'desktop_only');

  // A facade whose service does not exist yet is the same as no team, and nothing creates it.
  const waiting = await setup(t, { team: { getService: () => null, subscribe: () => () => {} } });
  const other = await pairPhone(waiting);
  assert.equal(ok(await command(waiting, other, 'remote.bootstrap')).capabilities.team, false);
  refused(await command(waiting, other, 'team.list'), 503, 'team_unavailable');
});

test('with a team: bootstrap, read, write, Ask Jenny, answer an approval and see a push, all through Desktop', async (t) => {
  const service = createFakeTeamService();
  const team = teamFacade(service);
  const ctx = await setup(t, { team });
  const phone = await pairPhone(ctx);
  const events = await openEvents(t, ctx.port, phone);
  await waitUntil(() => team.listeners.size === 1, 'the team listener');

  const boot = ok(await command(ctx, phone, 'remote.bootstrap'));
  assert.equal(boot.capabilities.team, true);
  assert.deepEqual(boot.teams_summary.map((row) => [row.team_id, row.name, row.can_write, row.unread_count, row.waiting_count]), [[TEAM, 'Crew', true, 6, 1]]);
  // The bootstrap names the phone's own device; the team part carries nothing of the team's.
  assertNoHostile([boot.teams_summary, boot.capabilities], assert, 'bootstrap');

  const channels = ok(await command(ctx, phone, 'team.channels.list', { team_id: TEAM }));
  assert.deepEqual(channels.channels.map((row) => row.channel_id), [CHAN.team, CHAN.project, CHAN.sub]);
  const history = ok(await command(ctx, phone, 'team.channel.messages', { team_id: TEAM, channel_id: CHAN.team }));
  assert.equal(history.messages[0].author_name, 'Ana');
  assertNoHostile([channels, history], assert);

  const posted = ok(await command(ctx, phone, 'team.channel.post', { team_id: TEAM, channel_id: CHAN.team, text: 'ask @Jenny please' }));
  assert.equal(posted.queued, true);
  assert.equal(service.calls.filter((call) => call.method === 'chatPost').at(-1).payload.text, 'ask <@jenny> please');
  refused(await command(ctx, phone, 'team.channel.post', { team_id: TEAM, channel_id: CHAN.dm, text: 'x <@jenny>' }), 400, 'invalid_request');

  // The Needs you list carries the team's waiting approval, after the personal items.
  const inbox = ok(await command(ctx, phone, 'inbox.list'));
  assert.deepEqual(inbox.items.filter((item) => item.kind === 'team_approval').map((item) => [item.team_name, item.session_id, item.count]), [['Crew', SESSION, 1]]);

  const view = ok(await command(ctx, phone, 'team.project.conversation.snapshot', { team_id: TEAM, session_id: SESSION }));
  assert.equal(view.approvals.length, 2);
  assertNoHostile(view, assert, 'snapshot');
  const ask = ok(await command(ctx, phone, 'team.project.ask_jenny', { team_id: TEAM, project_id: PROJECT, session_id: SESSION, prompt: 'go' }));
  assert.equal(ask.revision, 'rev_3');

  const approval = view.approvals[0];
  const decide = (decision, extra = {}) => command(ctx, phone, 'team.project.approval.resolve', {
    team_id: TEAM, session_id: SESSION, stream_id: approval.stream_id, approval_id: approval.approval_id,
    decision_revision: approval.decision_revision, decision, ...extra,
  });
  refused(await decide('always_allow'), 403, 'desktop_only');
  const before = service.calls.filter((call) => call.method === 'conversationDecide').length;
  assert.equal(ok(await decide('approve_once', { display_digest: approval.display_digest })).resolved, true);
  const decided = service.calls.filter((call) => call.method === 'conversationDecide');
  assert.equal(decided.length, before + 1);
  assert.equal(decided.at(-1).payload.approved, true);
  assert.equal('always' in decided.at(-1).payload, false);

  // Desktop's pushes reach the phone, projected, for this team only.
  team.emit('team.onChat', { team_id: TEAM, type: 'messages', channel_id: CHAN.team, reset: false, messages: [{ id: `msg_${'0'.repeat(25)}9`, channel_id: CHAN.team, seq: 9, author: { kind: 'member', member_id: ANA }, created_at: '2026-12-09T11:00:00.000Z', text: 'pushed', thread_root_id: null, reply_count: 0, reactions: {}, deleted: null, served_by: null }] });
  const pushed = await events.type('team_messages');
  assert.equal(pushed.team_id, TEAM);
  assert.deepEqual(pushed.messages.map((row) => [row.author_name, row.text]), [['Ana', 'pushed']]);
  team.emit('team.onChat', { team_id: 'team_other', type: 'channels', channels: [] });
  team.emit('team.onProject', { team_id: TEAM, kind: 'rules', session_id: SESSION });
  team.emit('team.onProject', { team_id: TEAM, kind: 'snapshot', session_id: SESSION, snapshot: { messages: [{ content: 'SECRET' }] } });
  const hint = await events.type('team_conversation');
  assert.equal(hint.session_id, SESSION);
  assert.equal(events.frames.some((frame) => frame.team_id === 'team_other' || frame.event_type === 'team_rules'), false);
  assert.equal(JSON.stringify(events.frames).includes('SECRET'), false);
});

test('revoking a phone gives its viewer slots back, and switching off stops the listener', async (t) => {
  const service = createFakeTeamService();
  const team = teamFacade(service);
  const ctx = await setup(t, { team });
  const phone = await pairPhone(ctx);
  const events = await openEvents(t, ctx.port, phone);
  await waitUntil(() => team.listeners.size === 1, 'the team listener');
  ok(await command(ctx, phone, 'team.project.conversation.snapshot', { team_id: TEAM, session_id: SESSION }));
  assert.equal(methods(service).includes('conversationClose'), false);

  assert.equal((await ctx.service.handle('revokeDevice', { device_id: phone.deviceId })).ok, true);
  await events.ended();
  await waitUntil(() => methods(service).includes('conversationClose'), 'the viewer slot to be closed');
  assert.deepEqual(service.calls.filter((call) => call.method === 'conversationClose').map((call) => call.payload), [{ team_id: TEAM, session_id: SESSION }]);

  const second = await pairPhone(ctx, 'Second');
  ok(await command(ctx, second, 'team.project.conversation.snapshot', { team_id: TEAM, session_id: SESSION }));
  const closes = () => methods(service).filter((method) => method === 'conversationClose').length;
  const before = closes();
  await ctx.service.handle('forgetAll', {});
  await waitUntil(() => closes() === before + 1, 'forget all to close the slot');

  const off = await ctx.service.handle('updateSettings', { enabled: false });
  assert.equal(off.ok, true);
  assert.equal(team.listeners.size, 0, 'nothing listens while Remote Control is off');
});

test('Force local: the team listener goes with the runtime and a team operation is never served', async (t) => {
  const service = createFakeTeamService();
  const team = teamFacade(service);
  const ctx = await setup(t, { team });
  const phone = await pairPhone(ctx);
  await waitUntil(() => team.listeners.size === 1, 'the team listener');
  ok(await command(ctx, phone, 'team.list'));
  const callsBefore = service.calls.length;

  ctx.world.mode = 'force_local';
  await ctx.service.reconcile('config');
  assert.equal(ctx.service.getPhase(), 'held');
  assert.equal(team.listeners.size, 0);
  assert.equal(service.calls.length, callsBefore, 'the team service was not asked while held');
  team.emit('team.onChat', { team_id: TEAM, type: 'channels', channels: [] });
});
