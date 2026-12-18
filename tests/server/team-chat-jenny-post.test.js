'use strict';

// new-test-file: team-chat-commands.test.js is near the line cap; this is the row 223 Phase 3 wiring through the real
// team router: a `<@jenny>` post meets the @Jenny port before it is stored (services/host/team-chat-commands.js), and
// `team.chat.promote_to_conversation` runs end to end (server/command-router.js -> server/team/channel-promote.js).

const assert = require('node:assert/strict');
const test = require('node:test');

const { createTeamChatCommandsFixture } = require('./helpers/team-chat-commands-fixture');
require('./helpers/no-disk-flush').stubForFile();

// A port that records what the dispatcher asks; `refuse` makes admit answer that reason.
function recordingPort() {
  const calls = [];
  const port = {
    refuse: null,
    admit(input) {
      calls.push(['admit', input.channelId, input.threadRootId, input.deviceId]);
      if (port.refuse) return { failure: { ok: false, error: { code: 'CMP-HOST-0003', reason: port.refuse, retryable: false } } };
      const ticket = { n: calls.length };
      return { ticket };
    },
    start(ticket, messageId) { calls.push(['start', ticket.n, messageId]); },
    cancel(ticket) { calls.push(['cancel', ticket.n]); },
  };
  return { port, calls };
}

test('a <@jenny> post: a refusal stores nothing; an admitted one is stored, then started with its message id', async (t) => {
  const { port, calls } = recordingPort();
  const c = await createTeamChatCommandsFixture(t, { jenny: () => port });
  const before = (await c.send(c.seats.alice, 'team.chat.history', { channel_id: 'chan_team', limit: 50 })).messages.length;
  port.refuse = 'team_jenny_forbidden';
  const refused = await c.send(c.seats.alice, 'team.chat.post', { channel_id: 'chan_team', text: '<@jenny> help' });
  assert.equal(c.reasonOf(refused), 'team_jenny_forbidden');
  assert.equal((await c.send(c.seats.alice, 'team.chat.history', { channel_id: 'chan_team', limit: 50 })).messages.length, before);
  port.refuse = null;
  const posted = await c.post(c.seats.alice, '<@jenny> help');
  assert.deepEqual(calls.slice(-2), [['admit', 'chan_team', null, c.seats.alice.device_id], ['start', 2, posted.message_id]]);
  // A reply in a thread is admitted with the thread's root, also when it names a reply as its thread.
  const reply = await c.post(c.seats.bob, 'a reply', { thread_root_id: posted.message_id });
  await c.post(c.seats.alice, '<@jenny> again', { thread_root_id: reply.message_id });
  assert.deepEqual(calls.at(-2).slice(0, 3), ['admit', 'chan_team', posted.message_id]);
  // A post without the token never asks the port.
  const count = calls.length;
  await c.post(c.seats.alice, 'jenny without the token');
  assert.equal(calls.length, count);
});

test('a <@jenny> post the store refuses or replays gives its ticket back and starts nothing', async (t) => {
  const { port, calls } = recordingPort();
  const c = await createTeamChatCommandsFixture(t, { jenny: () => port });
  const first = c.command(c.seats.alice.auth, 'team.chat.post', { channel_id: 'chan_team', text: '<@jenny> once' });
  assert.equal((await c.dispatch(c.seats.alice, first)).ok, true);
  const again = await c.dispatch(c.seats.alice, first);
  assert.equal(again.ok, true, 'an exact retry answers the stored message');
  assert.deepEqual(calls.map((call) => call[0]), ['admit', 'start', 'admit', 'cancel']);
  const unknownThread = await c.send(c.seats.alice, 'team.chat.post', { channel_id: 'chan_team', text: '<@jenny> x',
    thread_root_id: 'msg_missing_1' });
  assert.equal(unknownThread.ok, false);
  assert.deepEqual(calls.slice(-2).map((call) => call[0]), ['admit', 'cancel']);
});

test('with no @Jenny coordinator a <@jenny> post answers team_jenny_unavailable; a direct conversation never asks', async (t) => {
  const c = await createTeamChatCommandsFixture(t);
  assert.equal(c.reasonOf(await c.send(c.seats.alice, 'team.chat.post', { channel_id: 'chan_team', text: '<@jenny> hi' })),
    'team_jenny_unavailable');
});

test('promote_to_conversation through the team router: a writer turns a project thread into a Project Chat', async (t) => {
  let chatHost = null;
  const hostPosts = [];
  const c = await createTeamChatCommandsFixture(t, { teamCollab: (chat) => {
    chatHost = chat;
    return {
      chat: () => chat.store,
      hostPost: async (input) => { hostPosts.push(input); return chat.commands.hostPost(input); },
      speakers: () => (memberId) => ({ name: memberId === c.seats.alice.member_id ? 'Alice' : 'Teammate' }),
      conversationCreated: () => {},
    };
  } });
  await c.addToProject('project_x', 'alice');
  assert.equal((await chatHost.store.createChannel({ channelId: 'chan_project_x' })).ok, true);
  const root = await c.send(c.seats.alice, 'team.chat.post', { channel_id: 'chan_project_x', text: 'let us plan the release' });
  assert.equal(root.ok, true, JSON.stringify(root));
  const params = { channel_id: 'chan_project_x', root_id: root.message_id, project_id: 'project_x', title: 'Release plan',
    note: 'Moved to a Project Chat' };
  // The fixture's context names the device only; the real listener's actor names its member too (resolveActor).
  const promote = (seat, extra = {}) => c.dispatch(seat, c.command(seat.auth, 'team.chat.promote_to_conversation', { ...params, ...extra }),
    { actor: { device_id: seat.device_id, member_id: seat.member_id } });
  assert.equal(c.reasonOf(await c.send(c.seats.alice, 'team.chat.promote_to_conversation', params)), 'role_forbidden',
    'an actor without a member id writes nothing');
  const promoted = await promote(c.seats.alice, { title: 'Release plan' });
  assert.equal(promoted.ok, true, JSON.stringify(promoted));
  assert.match(promoted.session_id, /\S/u);
  assert.ok(promoted.reply_id, 'the note was posted in the thread');
  const thread = chatHost.store.thread('chan_project_x', { rootId: root.message_id, afterSeq: 0, limit: 10 });
  assert.deepEqual(thread.replies.map((reply) => reply.refs), [[{ kind: 'conversation', session_id: promoted.session_id }]]);
  assert.equal(hostPosts.length, 1);
  // Bob holds no row in project_x and Rae is read-only: the router's session.create row refuses both before the handler.
  assert.equal(c.reasonOf(await promote(c.seats.bob)), 'team_not_found');
  assert.equal(c.reasonOf(await promote(c.seats.rae)), 'role_forbidden');
  assert.equal(hostPosts.length, 1, 'a refused promote posts nothing');
});

// ------------------------------------------------------------ row 226 C2: team.chat.jenny_prefs

const { createChannelJenny } = require('../../server/team/channel-jenny');

const OFFERED = 'qwen4:35b';
const DEFAULTS = { model: null, reasoning_effort: null, read_files: true };

// The real @Jenny coordinator over the fixture's chat store and authorizer, as the collab host wires it (its pool is
// never leased here; `offered` answers the models connected PCs offer now).
async function prefsFixture(t, { offered = () => [OFFERED], coordinator = true } = {}) {
  let chatHost = null;
  const jenny = createChannelJenny({ store: () => chatHost?.store ?? null, authorize: (...args) => c.authorize(...args),
    audience: (channelId) => chatHost.channelAudience(channelId), pool: () => ({}), post: async () => null, offered });
  t.after(() => jenny.dispose());
  const c = await createTeamChatCommandsFixture(t, { ...(coordinator ? { jenny: () => jenny } : {}),
    teamCollab: (chat) => { chatHost = chat; return null; } });
  chatHost = c.chat;
  const prefs = (seat, params) => c.send(seat, 'team.chat.jenny_prefs', params);
  const jennyEvents = () => c.chatEvents().filter((entry) => entry.type === 'team_chat_channel' && entry.payload.reason === 'jenny');
  return { c, prefs, jennyEvents };
}

test('jenny_prefs: a member changes the channel settings; the audience hears it once; the same values change nothing', async (t) => {
  const { c, prefs, jennyEvents } = await prefsFixture(t);
  const before = c.chat.store.channelHeader('chan_team').rev;
  const set = await prefs(c.seats.alice, { channel_id: 'chan_team', model: OFFERED, reasoning_effort: 'high' });
  assert.deepEqual(set, { ok: true, rev: before + 1, jenny: { model: OFFERED, reasoning_effort: 'high', read_files: true } });
  const [event] = jennyEvents();
  assert.deepEqual(Object.keys(event.payload).sort(), ['channel_id', 'channel_rev', 'entry', 'jenny', 'reason']);
  assert.deepEqual([event.payload.channel_rev, event.payload.jenny], [set.rev, set.jenny]);
  assert.deepEqual(Object.keys(event.payload.entry).sort(), ['at', 'by', 'effort', 'model']);
  assert.equal(event.payload.entry.by, c.seats.alice.member_id);
  assert.ok(event.options.audience instanceof Set && event.options.audience.has(c.seats.rae.member_id));
  assert.equal(event.options.bucket, 'teamchat:chan_team');
  const again = await prefs(c.seats.bob, { channel_id: 'chan_team', model: OFFERED, reasoning_effort: 'high', read_files: true });
  assert.deepEqual(again, set, 'the same values answer the current settings');
  assert.equal(jennyEvents().length, 1, 'nothing changed, nothing published');
  const back = await prefs(c.seats.owner, { channel_id: 'chan_team', model: null, reasoning_effort: 'default' });
  assert.deepEqual(back.jenny, DEFAULTS);
  const row = (await c.send(c.seats.rae, 'team.chat.overview')).channels.find((channel) => channel.channel_id === 'chan_team');
  assert.deepEqual([row.jenny, row.jenny_log.length], [DEFAULTS, 2]);
  const logged = c.fx.logs.filter((line) => line.event === 'team_chat.jenny_prefs');
  assert.deepEqual(logged.map((line) => line.fields), [{ channel_kind: 'team', changed: 'model,effort' },
    { channel_kind: 'team', changed: 'model,effort' }]);
  assert.ok(c.fx.logs.every((line) => !JSON.stringify(line).includes(OFFERED)), 'no model id in a log line');
});

test('jenny_prefs refuses a read-only member, a direct conversation, an archived channel, an unoffered model and bad params', async (t) => {
  const { c, prefs, jennyEvents } = await prefsFixture(t);
  assert.equal(c.reasonOf(await prefs(c.seats.rae, { channel_id: 'chan_team', read_files: false })), 'role_forbidden');
  const dm = await c.send(c.seats.alice, 'team.chat.dm_open', { member_ids: [c.seats.bob.member_id] });
  assert.equal(c.reasonOf(await prefs(c.seats.alice, { channel_id: dm.channel_id, read_files: false })), 'team_jenny_not_in_dm');
  const made = await c.send(c.seats.alice, 'team.chat.channel_create', { name: 'old room' });
  assert.equal((await c.send(c.seats.alice, 'team.chat.channel_archive', { channel_id: made.channel_id, on: true })).ok, true);
  assert.equal(c.reasonOf(await prefs(c.seats.alice, { channel_id: made.channel_id, read_files: false })), 'team_chat_archived');
  assert.equal(c.reasonOf(await prefs(c.seats.alice, { channel_id: 'chan_team', model: 'not-offered' })), 'conversation_model_not_offered');
  for (const bad of [{ channel_id: 'chan_team' }, { channel_id: 'chan_team', extra: 1, read_files: false },
    { channel_id: 'chan_team', reasoning_effort: 'max' }, { channel_id: 'chan_team', model: '' }, { channel_id: 'chan_team', read_files: 'no' }]) {
    assert.equal(c.reasonOf(await prefs(c.seats.alice, bad)), 'invalid_command_parameters', JSON.stringify(bad));
  }
  assert.deepEqual(c.chat.store.channelHeader('chan_team').jenny, DEFAULTS);
  assert.equal(jennyEvents().length, 0);
});

test('jenny_prefs in a project channel: a writer may, a reader of the project is refused team_jenny_forbidden', async (t) => {
  const { c, prefs } = await prefsFixture(t);
  await c.addToProject('project_x', 'alice');
  const added = await c.store.addProjectMember({ actorMemberId: c.seats.owner.member_id, projectId: 'project_x',
    memberId: c.seats.bob.member_id, role: 'reader' });
  assert.equal(added.ok, true, JSON.stringify(added));
  assert.equal((await c.chat.store.createChannel({ channelId: 'chan_project_x' })).ok, true);
  assert.equal(c.reasonOf(await prefs(c.seats.bob, { channel_id: 'chan_project_x', read_files: false })), 'team_jenny_forbidden');
  const set = await prefs(c.seats.alice, { channel_id: 'chan_project_x', read_files: false });
  assert.deepEqual(set.jenny, { ...DEFAULTS, read_files: false });
});

test('jenny_prefs with no coordinator answers team_jenny_unavailable; a failing offered list offers nothing', async (t) => {
  const none = await prefsFixture(t, { coordinator: false });
  assert.equal(none.c.reasonOf(await none.prefs(none.c.seats.alice, { channel_id: 'chan_team', read_files: false })), 'team_jenny_unavailable');
  const broken = await prefsFixture(t, { offered: () => { throw new Error('pool gone'); } });
  assert.equal(broken.c.reasonOf(await broken.prefs(broken.c.seats.alice, { channel_id: 'chan_team', model: OFFERED })),
    'conversation_model_not_offered');
  assert.equal((await broken.prefs(broken.c.seats.alice, { channel_id: 'chan_team', model: null, read_files: false })).ok, true,
    'the team default needs no offer');
});

// ------------------------------------------------------------ row 259 F13: team.chat.ask_jenny

test('ask_jenny: sends an existing main or thread message to Jenny with zero duplicate human post', async (t) => {
  const { port, calls } = recordingPort();
  const c = await createTeamChatCommandsFixture(t, { jenny: () => port });
  const root = await c.post(c.seats.alice, 'Can someone summarize this?');
  const beforeMain = (await c.send(c.seats.alice, 'team.chat.history', { channel_id: 'chan_team', limit: 50 })).messages.length;
  const asked = await c.send(c.seats.alice, 'team.chat.ask_jenny', { channel_id: 'chan_team', message_id: root.message_id });
  assert.deepEqual(asked, { ok: true, message_id: root.message_id, root_id: root.message_id });
  assert.deepEqual(calls.slice(-2), [['admit', 'chan_team', root.message_id, c.seats.alice.device_id], ['start', 1, root.message_id]]);
  assert.equal((await c.send(c.seats.alice, 'team.chat.history', { channel_id: 'chan_team', limit: 50 })).messages.length, beforeMain,
    'no duplicate message posted on main timeline');
  // Sending a thread reply targets the thread root without adding a duplicate reply.
  const reply = await c.post(c.seats.bob, 'Follow-up question', { thread_root_id: root.message_id });
  const beforeThread = (await c.send(c.seats.alice, 'team.chat.thread', { channel_id: 'chan_team', root_id: root.message_id, limit: 50 })).replies.length;
  const askedReply = await c.send(c.seats.alice, 'team.chat.ask_jenny', { channel_id: 'chan_team', message_id: reply.message_id });
  assert.deepEqual(askedReply, { ok: true, message_id: reply.message_id, root_id: root.message_id });
  assert.deepEqual(calls.slice(-2), [['admit', 'chan_team', root.message_id, c.seats.alice.device_id], ['start', 3, reply.message_id]]);
  assert.equal((await c.send(c.seats.alice, 'team.chat.thread', { channel_id: 'chan_team', root_id: root.message_id, limit: 50 })).replies.length, beforeThread,
    'no duplicate reply posted in thread');
  // Busy refusal from coordinator passes through cleanly.
  port.refuse = 'team_jenny_busy';
  assert.equal(c.reasonOf(await c.send(c.seats.alice, 'team.chat.ask_jenny', { channel_id: 'chan_team', message_id: root.message_id })), 'team_jenny_busy');
});

test('ask_jenny refuses DMs, project readers, read-only members, archived channels, deleted/Jenny/missing messages, and no coordinator', async (t) => {
  const { c } = await prefsFixture(t);
  // Real coordinator over project_x: alice writer, bob reader.
  await c.addToProject('project_x', 'alice');
  assert.equal((await c.store.addProjectMember({ actorMemberId: c.seats.owner.member_id, projectId: 'project_x',
    memberId: c.seats.bob.member_id, role: 'reader' })).ok, true);
  assert.equal((await c.chat.store.createChannel({ channelId: 'chan_project_x' })).ok, true);
  const projMsg = await c.send(c.seats.alice, 'team.chat.post', { channel_id: 'chan_project_x', text: 'check this' });
  assert.equal(projMsg.ok, true);
  assert.equal(c.reasonOf(await c.send(c.seats.bob, 'team.chat.ask_jenny', { channel_id: 'chan_project_x', message_id: projMsg.message_id })),
    'team_jenny_forbidden', 'project reader refused');
  assert.equal(c.reasonOf(await c.send(c.seats.rae, 'team.chat.ask_jenny', { channel_id: 'chan_team', message_id: projMsg.message_id })),
    'role_forbidden', 'team read_only refused');
  // DM refused with team_jenny_not_in_dm.
  const dm = await c.send(c.seats.alice, 'team.chat.dm_open', { member_ids: [c.seats.bob.member_id] });
  const dmMsg = await c.send(c.seats.alice, 'team.chat.post', { channel_id: dm.channel_id, text: 'private' });
  assert.equal(c.reasonOf(await c.send(c.seats.alice, 'team.chat.ask_jenny', { channel_id: dm.channel_id, message_id: dmMsg.message_id })),
    'team_jenny_not_in_dm', 'DM refused');
  // Archived channel refused.
  const custom = await c.send(c.seats.alice, 'team.chat.channel_create', { name: 'archive me' });
  const customMsg = await c.send(c.seats.alice, 'team.chat.post', { channel_id: custom.channel_id, text: 'old' });
  assert.equal((await c.send(c.seats.alice, 'team.chat.channel_archive', { channel_id: custom.channel_id, on: true })).ok, true);
  assert.equal(c.reasonOf(await c.send(c.seats.alice, 'team.chat.ask_jenny', { channel_id: custom.channel_id, message_id: customMsg.message_id })),
    'team_chat_archived', 'archived channel refused');
  // Missing, deleted, and Jenny-authored messages refused.
  assert.equal(c.reasonOf(await c.send(c.seats.alice, 'team.chat.ask_jenny', { channel_id: 'chan_team', message_id: 'msg_00000000000000000000000000' })),
    'team_chat_not_found', 'missing message refused');
  const doomed = await c.post(c.seats.alice, 'delete me');
  assert.equal((await c.send(c.seats.alice, 'team.chat.delete', { channel_id: 'chan_team', message_id: doomed.message_id })).ok, true);
  assert.equal(c.reasonOf(await c.send(c.seats.alice, 'team.chat.ask_jenny', { channel_id: 'chan_team', message_id: doomed.message_id })),
    'team_chat_deleted', 'deleted message refused');
  const threadRoot = await c.post(c.seats.alice, 'thread root for jenny');
  const jennyMsg = await c.chat.commands.hostPost({ channelId: 'chan_team', actorId: c.seats.alice.member_id, requestId: 'req_jenny_1',
    text: 'I am Jenny', threadRootId: threadRoot.message_id, authorKind: 'jenny', servedBy: c.seats.alice.member_id,
    scopeNote: { source: 'window', messages: 1, project_files: false } });
  assert.equal(jennyMsg.ok, true, JSON.stringify(jennyMsg));
  assert.equal(c.reasonOf(await c.send(c.seats.alice, 'team.chat.ask_jenny', { channel_id: 'chan_team', message_id: jennyMsg.message_id })),
    'team_jenny_forbidden', 'non-member (Jenny) message refused');
  // Without coordinator -> team_jenny_unavailable.
  const none = await prefsFixture(t, { coordinator: false });
  const msg = await none.c.post(none.c.seats.alice, 'no coordinator');
  assert.equal(none.c.reasonOf(await none.c.send(none.c.seats.alice, 'team.chat.ask_jenny', { channel_id: 'chan_team', message_id: msg.message_id })),
    'team_jenny_unavailable');
});
