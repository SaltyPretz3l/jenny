'use strict';

// Remote Control Team conversation proxy (row 229 R4.1): the allowlist to Desktop's teamService.handle, the
// refused-by-name families, the projections, the reader and Second Eyes cases, and the viewer slots. Every call
// goes through the real router, contracts and policy; the team service is a fake that taints every answer.

const assert = require('node:assert/strict');
const test = require('node:test');

const { createRemoteTeamProxy, ALLOWED_TEAM_METHODS } = require('../../services/remote/remote-team-proxy');
const { displayDigestOf } = require('../../services/remote/remote-team-projection');
const { createRemoteCommandRouter } = require('../../services/remote/remote-command-router');
const { createDeviceActor } = require('../../services/remote/remote-policy');
const { TEAM_OPERATION_SCHEMAS } = require('../../services/remote/remote-contracts-team');
const {
  TEAM, ME, ANA, PROJECT, READ_PROJECT, SESSION, SESSION_TWO, MSG1, MSG2, QUEUE, CHAN,
  createFakeTeamService, assertNoHostile, statusRow, projectList, snapshot, overview, member,
} = require('./helpers/fake-team-service');

const PHONE = createDeviceActor({ deviceId: 'rdev_AAAAAAAAAAAAAAAA', transport: 'loopback_https', sessionEpoch: 'e1' });
const PHONE_B = createDeviceActor({ deviceId: 'rdev_BBBBBBBBBBBBBBBB', transport: 'loopback_https', sessionEpoch: 'e2' });
const APPROVAL = {
  team_id: TEAM, session_id: SESSION, stream_id: 'stream_1', approval_id: 'appr_1', decision_revision: 'drev_1',
};
// JB-240: the digest of the text a phone is shown for an approval row, as the host snapshot holds it.
const digestIn = ({ snapshot: s }, id) => {
  const live = s.pending_approvals.find((entry) => entry.approval_id === id);
  return displayDigestOf(live || s.parked_approvals.find((entry) => entry.approval_id === id), !live);
};
const DIGEST = digestIn(snapshot(), 'appr_1');

function setup(answers = {}, options = {}) {
  const service = createFakeTeamService(answers);
  const world = { service, held: false, absent: false, time: 1_000_000, requests: 0 };
  const proxy = createRemoteTeamProxy({
    getService: () => (world.absent ? null : world.service),
    isForceLocal: () => world.held,
    now: () => world.time,
    ...options,
  });
  const router = createRemoteCommandRouter({ handlers: proxy.handlers });
  const asDevice = (actor) => async (operation, params) => {
    world.requests += 1;
    const body = { v: 1, request_id: `req_${String(world.requests).padStart(8, '0')}`, operation, params };
    return (await router.dispatch(actor, body)).data;
  };
  const refusal = async (promise) => {
    try { await promise; } catch (err) { return `${err.reason}/${err.detail}`; }
    return 'no refusal';
  };
  const methods = () => service.calls.map((call) => call.method);
  const clear = () => { service.calls.length = 0; };
  const run = asDevice(PHONE);
  // The facts the proxy refuses early on come from reads it already made.
  const warm = async () => {
    await run('team.list', {});
    await run('team.projects.list', { team_id: TEAM });
    clear();
  };
  return { service, world, proxy, router, run, runAs: asDevice, refusal, methods, clear, warm };
}

const TEAM_ONLY = { team_id: TEAM };

test('every allowed operation reaches exactly its Desktop methods with exactly the expected payload', async () => {
  const t = setup();
  const answers = [];
  const cases = [
    ['team.list', {}, [['status', {}], ['chatOverview', TEAM_ONLY], ['projectList', TEAM_ONLY]]],
    ['team.channels.list', TEAM_ONLY, [['chatOverview', TEAM_ONLY]]],
    ['team.channel.messages', { team_id: TEAM, channel_id: CHAN.team }, [['chatHistory', { team_id: TEAM, channel_id: CHAN.team }]]],
    ['team.channel.messages', { team_id: TEAM, channel_id: CHAN.team, before_seq: 9, limit: 20 },
      [['chatHistory', { team_id: TEAM, channel_id: CHAN.team, before_seq: 9, limit: 20 }]]],
    ['team.channel.messages', { team_id: TEAM, channel_id: CHAN.team, root_id: MSG1, limit: 5 },
      [['chatThread', { team_id: TEAM, channel_id: CHAN.team, root_id: MSG1, limit: 5 }]]],
    ['team.channel.post', { team_id: TEAM, channel_id: CHAN.team, text: 'hello', thread_root_id: MSG1 },
      [['chatPost', { team_id: TEAM, channel_id: CHAN.team, text: 'hello', thread_root_id: MSG1 }]]],
    ['team.channel.react', { team_id: TEAM, channel_id: CHAN.team, message_id: MSG1, emoji: '\u{1F44D}', on: true },
      [['chatReact', { team_id: TEAM, channel_id: CHAN.team, message_id: MSG1, emoji: '\u{1F44D}', on: true }]]],
    ['team.dm.open', { team_id: TEAM, member_ids: [ANA] }, [['chatDmOpen', { team_id: TEAM, member_ids: [ANA] }]]],
    ['team.projects.list', TEAM_ONLY, [['projectList', TEAM_ONLY]]],
    ['team.project.conversations', { team_id: TEAM, project_id: PROJECT }, [['projectConversations', { team_id: TEAM, project_id: PROJECT }]]],
    ['team.project.conversation.snapshot', { team_id: TEAM, session_id: SESSION }, [['conversationOpen', { team_id: TEAM, session_id: SESSION }]]],
    ['team.project.conversation.snapshot', { team_id: TEAM, session_id: SESSION, before_message_id: 'm1' },
      [['conversationOpen', { team_id: TEAM, session_id: SESSION, before_message_id: 'm1' }]]],
    ['team.project.message.post', { team_id: TEAM, project_id: PROJECT, session_id: SESSION, text: 'hi', client_message_id: 'client_msg_1' },
      [['conversationMessagePost', { team_id: TEAM, project_id: PROJECT, session_id: SESSION, text: 'hi', client_message_id: 'client_msg_1' }]]],
    ['team.project.ask_jenny', { team_id: TEAM, project_id: PROJECT, session_id: SESSION, prompt: 'go' },
      [['conversationSend', { team_id: TEAM, session_id: SESSION, prompt: 'go' }]]],
    ['team.project.queue.remove', { team_id: TEAM, project_id: PROJECT, session_id: SESSION, queue_id: QUEUE },
      [['conversationQueueRemove', { team_id: TEAM, project_id: PROJECT, session_id: SESSION, queue_id: QUEUE }]]],
    ['team.project.thread.read', { team_id: TEAM, project_id: PROJECT, session_id: SESSION },
      [['conversationThreadRead', { team_id: TEAM, project_id: PROJECT, session_id: SESSION }]]],
    ['team.project.thread.read', { team_id: TEAM, project_id: PROJECT, session_id: SESSION, root_id: 'm1' },
      [['conversationThreadRead', { team_id: TEAM, project_id: PROJECT, session_id: SESSION, root_id: 'm1' }]]],
    ['team.project.thread.post', { team_id: TEAM, project_id: PROJECT, session_id: SESSION, root_id: 'm1', root_kind: 'message', text: 'reply' },
      [['conversationThreadPost', { team_id: TEAM, project_id: PROJECT, session_id: SESSION, root_id: 'm1', root_kind: 'message', text: 'reply' }]]],
    ['team.project.approval.resolve', { ...APPROVAL, decision: 'approve_once', display_digest: DIGEST },
      [['conversationOpen', { team_id: TEAM, session_id: SESSION }], ['conversationDecide', { ...APPROVAL, approved: true }]]],
    ['team.project.conversation.close', { team_id: TEAM, session_id: SESSION }, [['conversationClose', { team_id: TEAM, session_id: SESSION }]]],
  ];
  for (const [operation, params, expected] of cases) {
    if (operation !== 'team.list') await t.warm();
    t.clear();
    answers.push([operation, await t.run(operation, params)]);
    assert.deepEqual(t.service.calls.map((call) => [call.method, call.payload]), expected, `${operation} ${JSON.stringify(params)}`);
  }
  for (const call of t.service.calls) assert.ok(ALLOWED_TEAM_METHODS.has(call.method), call.method);
  for (const [operation, answer] of answers) assertNoHostile(answer, assert, operation);
  assert.equal(Object.isFrozen(ALLOWED_TEAM_METHODS), true);
  assert.equal(ALLOWED_TEAM_METHODS.size, 17);
});

test('every call the proxy makes names Remote Control as the holder, never Desktop (JB-004)', async () => {
  const { service, run } = setup();
  await run('team.project.conversation.snapshot', { team_id: TEAM, session_id: SESSION });
  await run('team.list', {});
  assert.ok(service.holders.length >= 2);
  assert.deepEqual([...new Set(service.holders)], ['remote']);
});

test('the proxy only ever calls a method in ALLOWED_TEAM_METHODS, and never an admin or attachment one', async () => {
  const t = setup();
  const seen = new Set();
  const handle = t.service.handle.bind(t.service);
  t.service.handle = async (method, payload) => { seen.add(method); return handle(method, payload); };
  await t.run('team.list', {});
  await t.run('team.channels.list', TEAM_ONLY);
  await t.run('team.project.conversation.snapshot', { team_id: TEAM, session_id: SESSION });
  await t.run('team.project.ask_jenny', { team_id: TEAM, project_id: PROJECT, session_id: SESSION, prompt: 'x' });
  await t.run('team.project.conversation.close', { team_id: TEAM, session_id: SESSION });
  assert.ok(seen.size >= 6);
  for (const method of seen) assert.ok(ALLOWED_TEAM_METHODS.has(method), method);
  for (const forbidden of ['conversationResume', 'chatUpload', 'conversationAttach', 'hostStart', 'projectSettingsSet', 'projectRulesSet', 'chatChannelDelete', 'invitesCreate']) {
    assert.equal(ALLOWED_TEAM_METHODS.has(forbidden), false, forbidden);
  }
});

test('every refused family answers desktop_only and never reaches the team service', async () => {
  const t = setup();
  const refused = [
    'team.host.start', 'team.host.stop', 'team.invite.create', 'team.pair.open', 'team.member.revoke', 'team.board.read', 'team.board.cards.add',
    'team.project.rules.set', 'team.project.settings.write', 'team.model.offer', 'team.share.start', 'team.export', 'team.restore',
    'team.project.approval.resume', 'team.project.attachments.read', 'team.chat.upload',
  ];
  for (const operation of refused) {
    assert.equal(await t.refusal(t.run(operation, { team_id: TEAM, garbage: [1] })), 'desktop_only/team_admin', operation);
  }
  assert.deepEqual(t.service.calls, []);
});

test('every answer is built field by field: no hostile field or value, no live projection, no queued prompt', async () => {
  const t = setup();
  await t.warm();
  const answer = await t.run('team.project.conversation.snapshot', { team_id: TEAM, session_id: SESSION });
  assertNoHostile(answer, assert, 'snapshot');
  const channels = await t.run('team.channels.list', TEAM_ONLY);
  assertNoHostile(channels, assert, 'channels');
  assert.deepEqual(Object.keys(channels).sort(), ['channels', 'dms', 'members']);
  assert.deepEqual(channels.members, [{ member_id: ME, display_name: 'Me' }, { member_id: ANA, display_name: 'Ana' }, { member_id: 'member_bob', display_name: 'Bob' }]);
});

test('team.list: projected rows, counts from the overview and the project list, held and offline teams still listed', async () => {
  const t = setup({
    status: { ok: true, teams: [statusRow(), statusRow({ team_id: 'team_off', team_name: 'Quiet', state: 'offline', role: 'read_only' }),
      { team_id: 'team_held', team_name: 'Held', state: 'force_local', reason: 'team_force_local' }] },
    chatOverview: overview({ members: [member(ME, 'Me'), { ...member(ANA, 'Ana'), role: 'owner' }] }),
  });
  const answer = await t.run('team.list', {});
  // member_id is this PC's own id (so a DM is named by the others); host_name is the owner's display name.
  assert.deepEqual(answer.teams, [
    { team_id: TEAM, name: 'Crew', state: 'online', role: 'member', can_write: true, unread_count: 6, waiting_count: 1, member_id: ME, host_name: 'Ana' },
    { team_id: 'team_off', name: 'Quiet', state: 'offline', role: 'read_only', can_write: false, unread_count: 0, waiting_count: 0, member_id: ME, host_name: '' },
    { team_id: 'team_held', name: 'Held', state: 'force_local', role: '', can_write: false, unread_count: 0, waiting_count: 0, member_id: '', host_name: '' },
  ]);
  assert.deepEqual(t.methods().filter((m) => m !== 'status'), ['chatOverview', 'projectList']);
});

test('channels: archived rows are dropped, direct messages are listed apart with names', async () => {
  const t = setup();
  await t.run('team.list', {});
  const answer = await t.run('team.channels.list', TEAM_ONLY);
  assert.deepEqual(answer.channels.map((row) => [row.channel_id, row.kind, row.name, row.unread, row.mention, row.project_id]), [
    [CHAN.team, 'team', 'Team', 2, true, undefined],
    [CHAN.project, 'project', 'Apollo', 3, false, PROJECT],
    [CHAN.sub, 'project_sub', 'Design', 0, false, PROJECT],
  ]);
  assert.deepEqual(answer.dms, [{
    channel_id: CHAN.dm, participants: [{ member_id: ME, display_name: 'Me' }, { member_id: ANA, display_name: 'Ana' }], unread: 1,
  }]);
});

test('channel messages: names, reactions with mine, Jenny asked by and served by, a thread with its root', async () => {
  const t = setup();
  await t.run('team.channels.list', TEAM_ONLY);
  const history = await t.run('team.channel.messages', { team_id: TEAM, channel_id: CHAN.team });
  assert.equal(history.has_more, true);
  assert.deepEqual(history.messages[0], {
    message_id: MSG1, seq: 1, author_id: ANA, author_name: 'Ana', text: 'lunch at one?', at: '2026-12-09T10:00:00.000Z', reply_count: 1,
    reactions: [{ emoji: '\u{1F44D}', count: 1, mine: true }],
  });
  assert.deepEqual(history.messages[1].jenny, { asked_by: 'Ana', served_by: 'Bob' });
  const thread = await t.run('team.channel.messages', { team_id: TEAM, channel_id: CHAN.team, root_id: MSG1 });
  assert.equal(thread.root.message_id, MSG1);
  assert.equal(thread.messages[0].thread_root_id, MSG1);
  assert.equal(await t.refusal(t.run('team.channel.messages', { team_id: TEAM, channel_id: CHAN.team, root_id: MSG1, before_seq: 3 })), 'invalid_request/bad_params');
  assertNoHostile([history, thread], assert);
});

test('the post answer is the outbox entry; @Jenny becomes the token in a channel and stays text in a direct message', async () => {
  const t = setup();
  const post = (channel, text) => t.run('team.channel.post', { team_id: TEAM, channel_id: channel, text });
  const sent = () => t.service.calls.filter((call) => call.method === 'chatPost').map((call) => call.payload.text);
  const answer = await post(CHAN.team, 'hey @Jenny what now');
  assert.equal(answer.queued, true);
  assert.match(answer.entry_id, /^out_/);
  await post(CHAN.team, 'mail ana@jennys.example and @JENNY2 and email@jenny');
  await post(CHAN.team, 'before <@jenny> already');
  await post(CHAN.project, 'ask @jenny to plan');
  await post(CHAN.dm, 'hello @Jenny in a dm');
  assert.deepEqual(sent(), [
    'hey <@jenny> what now',
    'mail ana@jennys.example and @JENNY2 and email@jenny',
    'before <@jenny> already',
    'ask <@jenny> to plan',
    'hello @Jenny in a dm',
  ]);
  const before = sent().length;
  assert.equal(await t.refusal(post(CHAN.dm, 'sneaky <@jenny> token')), 'invalid_request/jenny_not_in_dm');
  assert.equal(sent().length, before);
});

test('approval mapping: allow once never sends always, a guided deny sends trimmed guidance, rule words are desktop_only', async () => {
  const t = setup();
  const decide = (extra) => t.run('team.project.approval.resolve', { ...APPROVAL, ...extra });
  const last = () => t.service.calls.filter((call) => call.method === 'conversationDecide').at(-1).payload;
  assert.deepEqual(await decide({ decision: 'approve_once', display_digest: DIGEST }), { resolved: true, decision: 'approve_once' });
  assert.deepEqual(last(), { ...APPROVAL, approved: true });
  assert.equal('always' in last(), false);
  await decide({ decision: 'deny' });
  assert.deepEqual(last(), { ...APPROVAL, approved: false });
  await decide({ decision: 'deny_guided', guidance: '  use the other file  ' });
  assert.deepEqual(last(), { ...APPROVAL, approved: false, guidance: 'use the other file' });
  const decisions = t.service.calls.length;
  for (const decision of ['always_allow', 'allow_rule']) {
    assert.equal(await t.refusal(decide({ decision })), 'desktop_only/always_allow', decision);
  }
  assert.equal(await t.refusal(decide({ decision: 'approve_once', display_digest: DIGEST, guidance: 'x' })), 'invalid_request/guidance_unexpected');
  assert.equal(await t.refusal(decide({ decision: 'deny_guided' })), 'invalid_request/guidance_required');
  assert.equal(await t.refusal(decide({ decision: 'deny_guided', guidance: 'x'.repeat(801) })), 'invalid_request/guidance_too_long');
  assert.equal(t.service.calls.length, decisions);
});

test('R5.2 review: Allow once is checked against the host row: a cut text or a file change with no exact text is refused', async () => {
  const t = setup();
  const decide = (extra) => t.run('team.project.approval.resolve', { ...APPROVAL, ...extra });
  const decided = () => t.service.calls.filter((call) => call.method === 'conversationDecide').length;
  const PARKED = { stream_id: 'stream_0', approval_id: 'appr_p', decision_revision: 'parked_1' };
  // The fixture's parked edit_file carries no exact text: deny only.
  assert.equal(await t.refusal(decide({ ...PARKED, decision: 'approve_once', display_digest: digestIn(snapshot(), 'appr_p') })), 'invalid_request/cannot_allow');
  assert.equal(await t.refusal(decide({ approval_id: 'appr_gone', decision: 'approve_once', display_digest: DIGEST })), 'stale_approval/null');
  const pending = snapshot().snapshot.pending_approvals[0];
  const cutSnap = snapshot({ pending_approvals: [{
    ...pending, exact_approval: { ...pending.exact_approval, fields: [{ name: 'path', text: 'notes.md' }, { name: 'content', text: 'a\u0007b' }] },
  }] });
  t.service.set('conversationOpen', () => cutSnap);
  assert.equal(await t.refusal(decide({ decision: 'approve_once', display_digest: digestIn(cutSnap, 'appr_1') })), 'invalid_request/cannot_allow');
  assert.equal(decided(), 0);
  await decide({ ...PARKED, decision: 'deny' });
  assert.equal(decided(), 1);
});

test('the snapshot merges pending and parked approvals and carries no live projection, control or queued prompt', async () => {
  const t = setup();
  await t.warm();
  const view = await t.run('team.project.conversation.snapshot', { team_id: TEAM, session_id: SESSION });
  assert.deepEqual(view.session, { session_id: SESSION, project_id: PROJECT, title: 'Plan the launch' });
  assert.equal(view.role, 'writer');
  assert.equal(view.has_more, true);
  assert.equal(view.next_before_message_id, 'm1');
  assert.deepEqual(view.active_turn, { running: true, turn_id: 't1' });
  assert.deepEqual(view.queue, [{ queue_id: QUEUE, asked_by: 'Me', position: 1, mine: true }]);
  assert.deepEqual(view.threads, [{ root_id: 'm1', root_kind: 'message', reply_count: 2, last_reply_at: '2026-12-09T10:00:00.000Z' }]);
  assert.deepEqual(view.approvals.map((a) => [a.approval_id, a.decision_revision, a.parked, a.can_answer, a.second_eyes, a.asked_by]), [
    ['appr_1', 'drev_1', false, true, false, 'Ana'],
    ['appr_p', 'parked_1', true, true, false, 'Ana'],
  ]);
  assert.deepEqual(view.approvals[0].exact, { fields: [{ name: 'path', text: 'notes.md' }, { name: 'content', text: 'hello' }], complete: true });
  assert.equal(view.approvals[0].call_id, 'call_1');
  assert.equal(view.messages[0].kind, 'team_message');
  assert.equal(view.messages[0].author_name, 'Ana');
  assert.equal(view.messages[0].reply_count, 2);
  assert.deepEqual(view.messages.map((m) => m.message_id), ['m1', 'm2', 'm3']);
  assert.equal(view.messages[2].role, 'assistant');
});

test('a reader may read but never write: refused early with no team call', async () => {
  const t = setup({ status: { ok: true, teams: [statusRow({ role: 'read_only' })] } });
  const list = await t.run('team.list', {});
  assert.equal(list.teams[0].can_write, false);
  await t.run('team.projects.list', TEAM_ONLY);
  await t.run('team.channels.list', TEAM_ONLY);
  await t.run('team.channel.messages', { team_id: TEAM, channel_id: CHAN.team });
  t.clear();
  assert.equal(await t.refusal(t.run('team.channel.post', { team_id: TEAM, channel_id: CHAN.team, text: 'hi' })), 'desktop_only/team_read_only');
  assert.deepEqual(t.service.calls, []);

  const p = setup();
  await p.warm();
  const room = { team_id: TEAM, project_id: READ_PROJECT, session_id: SESSION_TWO };
  const writes = [
    ['team.project.message.post', { ...room, text: 'hi' }],
    ['team.project.ask_jenny', { ...room, prompt: 'hi' }],
    ['team.project.queue.remove', { ...room, queue_id: QUEUE }],
    ['team.project.thread.post', { ...room, root_id: 'm1', root_kind: 'message', text: 'hi' }],
    ['team.channel.post', { team_id: TEAM, channel_id: `chan_${READ_PROJECT}`, text: 'hi' }],
  ];
  for (const [operation, params] of writes) assert.equal(await p.refusal(p.run(operation, params)), 'desktop_only/team_read_only', operation);
  assert.deepEqual(p.service.calls, []);
  await p.run('team.project.thread.read', room);
  const view = await p.run('team.project.conversation.snapshot', { team_id: TEAM, session_id: SESSION_TWO });
  assert.equal(view.role, 'reader');
  assert.equal(view.approvals.every((a) => a.can_answer === false), true);
});

test('Second Eyes: an approval Desktop itself asked for cannot be answered by the phone, another writer asked is fine', async () => {
  const own = snapshot();
  own.snapshot.review = { mode: 'second_eyes', sole_writer: false };
  own.snapshot.pending_approvals[0].prompter_member_id = ME;
  own.snapshot.parked_approvals[0].prompter_member_id = ME;
  const t = setup({ conversationOpen: own });
  await t.warm();
  const view = await t.run('team.project.conversation.snapshot', { team_id: TEAM, session_id: SESSION });
  assert.deepEqual(view.approvals.map((a) => [a.can_answer, a.second_eyes]), [[false, true], [false, true]]);
  const other = snapshot();
  other.snapshot.review = { mode: 'second_eyes', sole_writer: false };
  const u = setup({ conversationOpen: other });
  await u.warm();
  const free = await u.run('team.project.conversation.snapshot', { team_id: TEAM, session_id: SESSION });
  assert.deepEqual(free.approvals.map((a) => [a.can_answer, a.second_eyes]), [[true, false], [true, false]]);
});

test('team failures map onto the existing reasons and the raw error never reaches the phone', async () => {
  const fail = (code, reason) => ({ ok: false, error: { code, reason, retryable: true, host_secret: 'HOSTILE_HOST_SECRET' } });
  const table = [
    [fail('CMP-TEAM-0005', 'team_force_local'), 'force_local/null'],
    [fail('invalid_request', 'team_not_found'), 'team_unavailable/null'],
    [fail('CMP-TEAM-0001', 'team_not_connected'), 'team_unavailable/null'],
    [fail('invalid_request', 'team_disposed'), 'team_unavailable/null'],
    [fail('CMP-TEAM-0005', 'team_connection_stopped'), 'team_unavailable/null'],
    [fail('CMP-TEAM-0001', 'member_revoked'), 'team_unavailable/null'],
    [fail('CMP-TEAM-0008', 'team_chat_not_found'), 'not_found/null'],
    [fail('CMP-HOST-0001', 'session_not_found'), 'not_found/null'],
    [fail('CMP-HOST-0004', 'decision_stale'), 'stale_approval/null'],
    [fail('invalid_request', 'team_request_invalid'), 'invalid_request/null'],
    [fail('CMP-HOST-0003', 'team_second_eyes_self_approval'), 'desktop_only/team_refused'],
    [fail('CMP-HOST-0003', 'role_forbidden'), 'desktop_only/team_refused'],
    [fail('CMP-HOST-0004', 'team_protected_path'), 'desktop_only/team_refused'],
    [fail('CMP-HOST-0005', 'backend_unavailable'), 'not_reachable/team_error'],
    [fail('CMP-TEAM-0009', 'whatever_else'), 'not_reachable/team_error'],
  ];
  for (const [answer, expected] of table) {
    const t = setup({ conversationDecide: answer });
    const reason = await t.refusal(t.run('team.project.approval.resolve', { ...APPROVAL, decision: 'approve_once', display_digest: DIGEST }));
    assert.equal(reason, expected, `${answer.error.code} ${answer.error.reason}`);
  }
  const t = setup({ conversationDecide: () => { throw new Error('HOSTILE_HOST_SECRET'); } });
  assert.equal(await t.refusal(t.run('team.project.approval.resolve', { ...APPROVAL, decision: 'deny' })), 'team_unavailable/null');
});

test('no team: every operation answers team_unavailable, Remote Force local answers force_local, the summary is empty', async () => {
  const t = setup();
  t.world.absent = true;
  const params = {
    'team.list': {}, 'team.channels.list': TEAM_ONLY, 'team.channel.messages': { team_id: TEAM, channel_id: CHAN.team },
    'team.channel.post': { team_id: TEAM, channel_id: CHAN.team, text: 'x' },
    'team.channel.react': { team_id: TEAM, channel_id: CHAN.team, message_id: MSG1, emoji: '\u{1F44D}', on: true },
    'team.dm.open': { team_id: TEAM, member_ids: [ANA] }, 'team.projects.list': TEAM_ONLY,
    'team.project.conversations': { team_id: TEAM, project_id: PROJECT },
    'team.project.conversation.snapshot': { team_id: TEAM, session_id: SESSION },
    'team.project.conversation.close': { team_id: TEAM, session_id: SESSION },
    'team.project.message.post': { team_id: TEAM, project_id: PROJECT, session_id: SESSION, text: 'x' },
    'team.project.ask_jenny': { team_id: TEAM, project_id: PROJECT, session_id: SESSION, prompt: 'x' },
    'team.project.queue.remove': { team_id: TEAM, project_id: PROJECT, session_id: SESSION, queue_id: QUEUE },
    'team.project.thread.read': { team_id: TEAM, project_id: PROJECT, session_id: SESSION },
    'team.project.thread.post': { team_id: TEAM, project_id: PROJECT, session_id: SESSION, root_id: 'm1', root_kind: 'message', text: 'x' },
    'team.project.approval.resolve': { ...APPROVAL, decision: 'deny' },
  };
  const teamOperations = Object.keys(TEAM_OPERATION_SCHEMAS);
  assert.deepEqual(teamOperations.sort(), Object.keys(params).sort());
  for (const operation of teamOperations) {
    assert.equal(await t.refusal(t.run(operation, params[operation])), 'team_unavailable/null', operation);
  }
  assert.deepEqual(await t.proxy.summary(), []);
  assert.deepEqual(await t.proxy.inboxItems(), []);
  t.world.absent = false;
  t.world.held = true;
  for (const operation of teamOperations) {
    assert.equal(await t.refusal(t.run(operation, params[operation])), 'force_local/null', operation);
  }
  assert.deepEqual(t.service.calls, []);
});

test('viewer slots: one slot per device and conversation, shared between devices until the last leaves', async () => {
  const t = setup();
  const opens = () => t.methods().filter((m) => m === 'conversationOpen').length;
  const closes = () => t.methods().filter((m) => m === 'conversationClose').length;
  const open = (who = t.run) => who('team.project.conversation.snapshot', { team_id: TEAM, session_id: SESSION });
  const close = (who = t.run) => who('team.project.conversation.close', { team_id: TEAM, session_id: SESSION });
  const other = t.runAs(PHONE_B);

  await open();
  await open();
  assert.equal(t.proxy.isOpenByPhone(TEAM, SESSION), true);
  // A second look re-reads (paging and refresh need it) but takes no second slot.
  await open(other);
  await close();
  assert.equal(closes(), 0, 'the other device still holds the slot');
  assert.equal(t.proxy.isOpenByPhone(TEAM, SESSION), true);
  assert.deepEqual(await close(), { closed: true });
  assert.equal(closes(), 0, 'closing twice is harmless');
  assert.deepEqual(await close(other), { closed: true });
  assert.equal(closes(), 1);
  assert.equal(t.proxy.isOpenByPhone(TEAM, SESSION), false);
  assert.equal(opens(), 3);

  // Ask Jenny opens the conversation only when this phone has not.
  t.clear();
  await t.run('team.project.ask_jenny', { team_id: TEAM, project_id: PROJECT, session_id: SESSION, prompt: 'go' });
  await t.run('team.project.ask_jenny', { team_id: TEAM, project_id: PROJECT, session_id: SESSION, prompt: 'again' });
  assert.deepEqual(t.methods(), ['conversationOpen', 'conversationSend', 'conversationSend']);
});

test('viewer slots close when a device is revoked, on forget-all and on stop', async () => {
  const t = setup();
  const closed = () => t.service.calls.filter((call) => call.method === 'conversationClose').map((call) => call.payload.session_id);
  const open = (who, session) => who('team.project.conversation.snapshot', { team_id: TEAM, session_id: session });
  const other = t.runAs(PHONE_B);
  await open(t.run, SESSION);
  await open(t.run, SESSION_TWO);
  await open(other, SESSION);
  t.proxy.closeDevice(PHONE.device_id);
  await t.proxy.idle();
  assert.deepEqual(closed(), [SESSION_TWO], 'the shared conversation stays open for the other device');
  t.proxy.closeAll();
  await t.proxy.idle();
  assert.deepEqual(closed().sort(), [SESSION, SESSION_TWO]);
  assert.equal(t.proxy.isOpenByPhone(TEAM, SESSION), false);
  t.clear();
  t.proxy.closeAll();
  await t.proxy.idle();
  assert.deepEqual(t.service.calls, [], 'nothing left to close');
});

test('the inbox lists a conversation with waiting approvals, and never opens one', async () => {
  const t = setup();
  const items = await t.proxy.inboxItems();
  assert.deepEqual(items, [{
    kind: 'team_approval', team_id: TEAM, team_name: 'Crew', project_id: PROJECT, session_id: SESSION, title: 'Plan the launch',
    count: 1, since: '2026-12-09T10:00:00.000Z',
  }]);
  assert.equal(t.methods().includes('conversationOpen'), false);
  const none = setup({ projectList: projectList({ conversations: [], activity: {} }) });
  assert.deepEqual(await none.proxy.inboxItems(), []);
  assert.equal((await t.proxy.summary()).length, 1);
});

test('known facts are re-read after their lifetime, and a refused early read never needs the network', async () => {
  const t = setup();
  await t.run('team.list', {});
  t.clear();
  await t.run('team.channel.post', { team_id: TEAM, channel_id: CHAN.team, text: 'x' });
  assert.deepEqual(t.methods(), ['chatPost']);
  t.world.time += 10 * 60 * 1000;
  await t.run('team.project.conversation.snapshot', { team_id: TEAM, session_id: SESSION });
  assert.deepEqual(t.methods(), ['chatPost', 'status', 'projectList', 'conversationOpen']);
});

// remote-team-projection.js is the proxy's pure half: ids, bounded text, the failure table and the field-by-field rows.
test('projection: channel kinds and their project, the typed @Jenny word, the failure table and bounded text', () => {
  const projection = require('../../services/remote/remote-team-projection');
  const sub = `chan_psub_project_abc_${'a'.repeat(16)}`;
  assert.deepEqual(
    ['chan_team', 'chan_project_project_abc', `chan_dm_${'a'.repeat(64)}`, `chan_c_${'b'.repeat(16)}`, sub, 'chan_x'].map(projection.channelKind),
    ['team', 'project', 'dm', 'channel', 'project_sub', ''],
  );
  assert.equal(projection.projectOfChannel(sub), 'project_abc');
  assert.equal(projection.projectOfChannel('chan_team'), '');
  assert.equal(projection.askWire('hey @Jenny do it'), 'hey <@jenny> do it');
  assert.equal(projection.askWire('mail@jenny.org and @jennyx'), 'mail@jenny.org and @jennyx');
  assert.equal(projection.askWire('a <@jenny> b @Jenny'), 'a <@jenny> b @Jenny');
  const reasons = (reason, code) => projection.mapFailure({ code: code || 'x', reason }).reason;
  assert.equal(reasons('team_force_local'), 'force_local');
  assert.equal(reasons('team_not_connected'), 'team_unavailable');
  assert.equal(reasons('session_not_found'), 'not_found');
  assert.equal(reasons('decision_stale'), 'stale_approval');
  assert.equal(reasons('protected_path_denied'), 'desktop_only');
  assert.equal(reasons('anything_else'), 'not_reachable');
  assert.equal(projection.mapFailure(undefined).reason, 'not_reachable');
  assert.equal(projection.body('a\u0000b\nc\ud800'), 'ab\nc');
  assert.equal(Array.from(projection.body('x'.repeat(20000))).length, 16000);
  assert.equal(projection.ids.member('member_ok'), 'member_ok');
  assert.equal(projection.ids.member('../etc'), '');
});

test('projection: a team approval says whether its exact text is whole, so the phone never allows over a cut one', () => {
  const projection = require('../../services/remote/remote-team-projection');
  const ctx = { names: new Map(), me: 'member_me', role: 'writer', teamRole: 'member' };
  const entry = (exact) => ({ approval_id: 'a1', decision_revision: 'd1', stream_id: 's1', tool_name: 'run_command', exact_approval: exact });
  const exactOf = (exact) => projection.approvalRow(entry(exact), false, ctx).exact;
  assert.deepEqual(exactOf({ fields: [{ name: 'command', text: 'ls' }] }), { fields: [{ name: 'command', text: 'ls' }], complete: true });
  assert.equal(exactOf({ fields: [{ name: 'command', text: 'x'.repeat(16001) }] }).complete, false, 'cut');
  assert.equal(exactOf({ fields: [{ name: 'command', text: 'echo a\rb' }] }).complete, false, 'a control character was dropped');
  assert.equal(exactOf({ fields: [{ name: 'command', text: 'ls' }, { name: 'bad name', text: 'x' }] }).complete, false, 'a field was left out');
  assert.equal(exactOf({ too_large: true, fields: [] }), undefined, 'nothing to show');
});

test('M7.1: a conversation missing from the cached project list still gets its project, from its snapshot or a fresh list', async () => {
  const bare = (rows) => ({ ok: true, projects: [{ id: PROJECT, name: 'Apollo', root_revision: 1, role: 'writer' }], conversations: rows, activity: {} });
  const own = snapshot();
  own.snapshot.session = { session_id: SESSION, title: 'Plan the launch', revision: 'rev_1', plan_mode: false, project_id: PROJECT };
  const t = setup({ projectList: bare([]), conversationOpen: own });
  const view = await t.run('team.project.conversation.snapshot', { team_id: TEAM, session_id: SESSION });
  assert.equal(view.session.project_id, PROJECT);
  assert.equal(view.role, 'writer');

  // The real host's snapshot session has no project: a list read after the cache went stale supplies it.
  let reads = 0;
  const row = { session_id: SESSION, title: 'Plan the launch', project_id: PROJECT, updated_at: '2026-12-09T10:00:00.000Z' };
  const u = setup({ projectList: () => { reads += 1; return bare(reads > 1 ? [row] : []); } });
  assert.equal((await u.run('team.project.conversation.snapshot', { team_id: TEAM, session_id: SESSION })).session.project_id, '');
  u.world.time += 3000;
  const later = await u.run('team.project.conversation.snapshot', { team_id: TEAM, session_id: SESSION });
  assert.equal(later.session.project_id, PROJECT);
  assert.equal(later.role, 'writer');
});

test('M7.3: Allow once is refused for a desktop-only tool and for a parked approval that is no longer parked', async () => {
  const own = snapshot();
  own.snapshot.pending_approvals[0].tool_name = 'computer';
  delete own.snapshot.pending_approvals[0].exact_approval;
  const parked = { ...own.snapshot.parked_approvals[0], tool_name: 'web_search' };
  own.snapshot.parked_approvals = [
    { ...parked, approval_id: 'appr_live', decision_revision: 'parked_1' },
    { ...parked, approval_id: 'appr_gpu', decision_revision: 'parked_2', state: 'ready_waiting_gpu' },
    { ...parked, approval_id: 'appr_done', decision_revision: 'parked_3', decision: { verdict: 'allow', by: ANA, at: '2026-12-09T10:00:00.000Z' } },
    { ...parked, approval_id: 'appr_desk', decision_revision: 'parked_4', tool_name: 'settings_change' },
  ];
  const t = setup({ conversationOpen: own });
  await t.warm();
  const decide = (extra) => t.run('team.project.approval.resolve', { ...APPROVAL, ...extra });
  const decided = () => t.service.calls.filter((call) => call.method === 'conversationDecide').length;
  const allowOf = (id, revision) => ({ approval_id: id, decision_revision: revision, decision: 'approve_once', display_digest: digestIn(own, id) });
  assert.equal(await t.refusal(decide({ decision: 'approve_once', display_digest: digestIn(own, 'appr_1') })), 'desktop_only/tool');
  assert.equal(await t.refusal(decide(allowOf('appr_desk', 'parked_4'))), 'desktop_only/tool');
  assert.equal(await t.refusal(decide(allowOf('appr_gpu', 'parked_2'))), 'stale_approval/null');
  assert.equal(await t.refusal(decide(allowOf('appr_done', 'parked_3'))), 'stale_approval/null');
  assert.equal(decided(), 0);
  // Deny is still answerable for a desktop-only tool, and a parked tool with a plain summary may be allowed once.
  await decide({ decision: 'deny' });
  await decide(allowOf('appr_live', 'parked_1'));
  assert.equal(decided(), 2);
});

test('JB-026: a look opened or closed while Allow once checks the host row keeps its slot right', async () => {
  const t = setup();
  const closes = () => t.methods().filter((m) => m === 'conversationClose').length;
  const look = (op) => t.run(`team.project.conversation.${op}`, { team_id: TEAM, session_id: SESSION });
  const handle = t.service.handle;
  let gate = null;
  t.service.handle = async (method, ...rest) => {
    if (method === 'conversationOpen' && gate) { const wait = gate; gate = null; await wait.promise; }
    return handle(method, ...rest);
  };
  const pause = () => { let release; const promise = new Promise((resolve) => { release = resolve; }); gate = { promise }; return release; };
  const allow = () => t.run('team.project.approval.resolve', { ...APPROVAL, decision: 'approve_once', display_digest: DIGEST });

  // Opened during the check: the phone's view keeps its slot and the host conversation stays open.
  let release = pause();
  let allowing = allow();
  await new Promise((resolve) => setImmediate(resolve));
  await look('snapshot');
  release();
  await allowing;
  assert.equal(t.proxy.isOpenByPhone(TEAM, SESSION), true);
  assert.equal(closes(), 0);

  // Closed during the check: the slot is let go, not kept for ever.
  release = pause();
  allowing = allow();
  await new Promise((resolve) => setImmediate(resolve));
  await look('close');
  release();
  await allowing;
  assert.equal(t.proxy.isOpenByPhone(TEAM, SESSION), false);
});
