'use strict';

// new-test-file: row 223 Phase 3's `team.chat.promote_to_conversation` ("Continue in Project Chat") is a new surface
// (server/team/channel-promote.js); no existing file covers its authorization matrix, excerpt or refusals.
//
// The registry row `session.create` is asked through the cast's real authorizer for every persona; the handler runs over
// a real chat store with fakes only for the router's own pieces (newSession, appendMessage, publish, runReceipt).

const assert = require('node:assert/strict');
const test = require('node:test');

const { hostFailure, validateCommand } = require('../../server/api-contract');
const { createChannelPromote } = require('../../server/team/channel-promote');
const { LIMITS } = require('../../server/team/collab-contract');
const { resolveCommand } = require('../../server/team/operation-registry');
const { subChannelId } = require('../../services/host/team-chat-schema');
const { createFixture: createRouterFixture, command: routerCommand } = require('../helpers/command-router-fixture');
const { createCollabCast, PERSONAS } = require('./helpers/team-collab-cast');
const { createChatFixture } = require('./helpers/team-chat-fixture');

const OP = 'team.chat.promote_to_conversation';
const ALPHA = 'project_alpha';
const ALPHA_CHANNEL = 'chan_project_alpha';
const NEW_SESSION = 'sess_promoted_1';
const MISSING_ROOT = `msg_${'0'.repeat(26)}`;
const SECRET = { root: 'SECRET-ROOT-WORDS', reply: 'SECRET-REPLY-WORDS', title: 'SECRET-TITLE-WORDS', note: 'SECRET-NOTE-WORDS' };
const NAMES = { member_a: 'An`n', member_b: 'Ben', member_admin: 'Ada' };
const reasonOf = (answer) => (answer.ok ? 'ok' : answer.error.reason);

test('the operation is routed to the row session.create on the named project', () => {
  const params = { channel_id: ALPHA_CHANNEL, root_id: MISSING_ROOT, project_id: 'project_beta', title: 'T', note: 'N' };
  assert.deepEqual(resolveCommand({ operation: OP, params }),
    { action: 'session.create', resource: { kind: 'project', id: 'project_beta' },
      resources: [{ kind: 'project', id: 'project_beta' }] });
});

test('matrix: session.create for every persona on project_alpha, project_beta and the deleting project', () => {
  const cast = createCollabCast();
  const row = (projectId) => {
    const resolved = resolveCommand({ operation: OP, params: { channel_id: `chan_${projectId}`, root_id: MISSING_ROOT,
      project_id: projectId, title: 'T', note: 'N' } });
    return PERSONAS.map((persona) => cast.verdict(persona, resolved.action, resolved.resource));
  };
  // Order: owner, admin, writer, writer2, reader, read_only, pending, revoked, invite, outsider.
  assert.deepEqual(row('project_alpha'), ['ok', 'ok', 'ok', 'ok', 'team_project_read_only', 'role_forbidden',
    'member_pending', 'member_revoked', 'role_forbidden', 'team_not_found']);
  assert.deepEqual(row('project_beta'), ['team_not_found', 'team_not_found', 'team_not_found', 'team_not_found',
    'team_not_found', 'role_forbidden', 'member_pending', 'member_revoked', 'role_forbidden', 'ok']);
  // The deleting project is refused for everyone: the owner is told why, every other active member sees nothing.
  assert.deepEqual(row('project_gone'), ['team_project_deleting', 'team_not_found', 'team_not_found', 'team_not_found',
    'team_not_found', 'role_forbidden', 'member_pending', 'member_revoked', 'role_forbidden', 'team_not_found']);
});

test('single-owner host: its authorizer knows no team project, and its router does not serve the operation', async () => {
  const cast = createCollabCast();
  const single = cast.singleOwner();
  const resolved = resolveCommand({ operation: OP, params: { channel_id: ALPHA_CHANNEL, root_id: MISSING_ROOT,
    project_id: ALPHA, title: 'T', note: 'N' } });
  // The constant owner passes every row, so what keeps a single-owner host out is the router: no team host, no handler.
  assert.equal(single.authorize(single.actor, resolved.action, resolved.resource).ok, true);
  const fixture = createRouterFixture();
  try {
    const answer = await fixture.router.dispatch(routerCommand(fixture.a, OP, { channel_id: ALPHA_CHANNEL,
      root_id: MISSING_ROOT, project_id: ALPHA, title: 'T', note: 'N' }), fixture.contextA);
    assert.equal(reasonOf(answer), 'unsupported_operation');
    assert.equal(fixture.eventStream.events.some((event) => event.type === 'session_changed'), false);
  } finally { await fixture.close(); }
});

test('param schema: all five fields required, title 1-200, note 1-2000, no extra key', () => {
  const params = { channel_id: ALPHA_CHANNEL, root_id: MISSING_ROOT, project_id: ALPHA, title: 'T', note: 'N' };
  const check = (changed) => validateCommand({ api_version: 1, operation: OP, request_id: 'request_1',
    client_id: 'a'.repeat(32), boot_epoch: 'boot_test', params: changed });
  assert.equal(check(params).ok, true);
  assert.equal(check({ ...params, title: 'x'.repeat(200), note: 'x'.repeat(2000) }).ok, true);
  const { note, ...withoutNote } = params;
  assert.equal(note, 'N');
  for (const bad of [withoutNote, { ...params, note: 'x'.repeat(2001) }, { ...params, note: '' }, { ...params, title: 'x'.repeat(201) },
    { ...params, title: '' }, { ...params, extra: 1 }]) {
    assert.deepEqual(check(bad), { ok: false, reason: 'invalid_command_parameters' });
  }
  for (const key of ['channel_id', 'root_id', 'project_id', 'title']) {
    const { [key]: _gone, ...missing } = params;
    assert.equal(check(missing).ok, false, key);
  }
});

// ---------------------------------------------------------------------------------------------------- the handler

// A promote handler over a real store holding `channels`, with the router's own pieces faked and recorded. `h.opts`
// switches one failure on: `budget` (authorizations before the caller loses its read), `newSession`, `append`,
// `hostPost`, `noChat`.
async function setup(t, { persona = 'writer', channels = [ALPHA_CHANNEL] } = {}) {
  const fx = createChatFixture(t);
  const logs = [];
  const store = fx.openStore({ logger: (level, event, fields) => logs.push({ level, event, fields }) });
  for (const id of channels) await fx.createChannel(store, id);
  const cast = createCollabCast();
  const h = { fx, store, cast, logs, opts: { budget: Infinity, append: true }, order: [], newSessions: [], appended: [],
    published: [], hostPosts: [], authorized: [], speakerChannels: [], receipts: [] };
  const byDevice = (deviceId) => Object.values(cast.actors).find((actor) => actor.device_id === deviceId);
  const promote = createChannelPromote({
    chat: () => (h.opts.noChat ? null : store),
    hostPost: async (input) => {
      h.order.push('hostPost');
      h.hostPosts.push(input);
      if (h.opts.hostPost) return h.opts.hostPost;
      const posted = await store.post({ ...input, mentions: [] });
      return posted.ok ? { ok: true, message_id: posted.message_id } : posted;
    },
    speakers: (channelId) => { h.speakerChannels.push(channelId); return (memberId) => (NAMES[memberId] ? { name: NAMES[memberId] } : null); },
    newSession: async (command, context, input) => {
      h.order.push('newSession');
      h.newSessions.push(input);
      return h.opts.newSession ?? { ok: true, session: { session_id: NEW_SESSION }, revision: 1 };
    },
    authorize: (live, action, resource, requestId) => {
      h.authorized.push([action, resource.id]);
      if (h.authorized.length > h.opts.budget) return hostFailure('forbidden', 'role_forbidden', requestId);
      return cast.authorize(byDevice(live.device_id), action, resource, requestId);
    },
    runReceipt: async (command, context, run) => {
      h.receipts.push(command.request_id);
      const memo = h.memo?.get(command.request_id);
      if (memo) return memo;
      const answer = await run();
      h.memo?.set(command.request_id, answer);
      return answer;
    },
    backend: { sessionStore: { appendMessage: (sessionId, message, options) => {
      h.order.push('append');
      h.appended.push({ sessionId, message, options });
      return h.opts.append;
    } } },
    publish: (type, payload) => { h.order.push('publish'); h.published.push({ type, payload }); },
    currentRevision: () => 7,
  });
  const actor = cast.actors[persona];
  const context = { deviceId: actor.device_id, actor: { member_id: actor.member_id } };
  let counter = 0;
  h.promote = promote;
  h.run = (params, extra = {}) => {
    counter += 1;
    const command = { api_version: 1, operation: OP, request_id: extra.requestId ?? `request_${counter}`,
      params: { channel_id: ALPHA_CHANNEL, root_id: MISSING_ROOT, project_id: ALPHA, title: 'Release plan',
        note: 'Moving this to a chat', ...params } };
    return promote.dispatch(command, context);
  };
  h.post = async (persona2, text, extra = {}) => {
    const who = cast.actors[persona2];
    const posted = await store.post({ actorId: who.member_id, deviceId: who.device_id, requestId: fx.newRequestId(),
      channelId: ALPHA_CHANNEL, text, mentions: [], ...extra });
    assert.equal(posted.ok, true, JSON.stringify(posted));
    return posted.message_id;
  };
  h.untouched = () => {
    assert.deepEqual([h.newSessions.length, h.appended.length, h.published.length, h.hostPosts.length], [0, 0, 0, 0]);
  };
  return h;
}

async function basicThread(h) {
  const rootId = await h.post('writer', `${SECRET.root} <@member_b> today?`);
  await h.post('writer2', `${SECRET.reply} ok`, { threadRootId: rootId });
  return rootId;
}

test('a writer promotes a thread: the conversation, the quoted excerpt, session_changed and the linked note', async (t) => {
  const h = await setup(t);
  const rootId = await h.post('writer', 'Ship <@member_b> today? <@jenny> thoughts\nsecond line');
  await h.post('writer2', '<@member_a> yes <@channel> heads up', { threadRootId: rootId });
  await h.post('writer', 'Looks fine', { threadRootId: rootId, authorKind: 'jenny',
    scopeNote: { source: 'thread', messages: 1, project_files: false } });
  const removed = await h.post('writer2', 'GONE-WORDS', { threadRootId: rootId });
  const deleted = await h.store.delete({ actorId: 'member_b', deviceId: 'device_b1', requestId: h.fx.newRequestId(),
    channelId: ALPHA_CHANNEL, messageId: removed });
  assert.equal(deleted.ok, true);
  await h.post('writer', 'Hi <@member_nobody>', { threadRootId: rootId, actorId: 'member_zed', deviceId: 'device_zed1' });
  const answer = await h.run({ root_id: rootId, title: 'Release plan', note: 'Continuing in a chat' });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual(Object.keys(answer).sort(), ['message_id', 'ok', 'reply_id', 'session_id']);
  assert.equal(answer.session_id, NEW_SESSION);
  assert.deepEqual(h.newSessions, [{ title: 'Release plan', projectId: ALPHA }]);
  // One appended message: a teammate message of the caller, no preview change, no model turn.
  assert.equal(h.appended.length, 1);
  const [{ sessionId, message, options }] = h.appended;
  assert.equal(sessionId, NEW_SESSION);
  assert.equal(message.id, answer.message_id);
  assert.deepEqual([message.kind, message.role, message.author, message.mentions],
    ['team_message', 'user', { kind: 'member', member_id: 'member_a' }, []]);
  assert.deepEqual(options, { updatePreview: false, keepDraft: true });
  assert.equal(message.content, [
    '> **Ann:** Ship @Ben today? @Jenny thoughts\n> second line',
    '> **Ben:** @Ann yes @channel heads up',
    '> **Jenny:** Looks fine',
    '> **a teammate:** Hi @a teammate',
  ].join('\n\n'));
  assert.equal(message.content.includes('GONE-WORDS'), false, 'a deleted reply is not quoted');
  assert.deepEqual(h.speakerChannels, [ALPHA_CHANNEL]);
  assert.deepEqual(h.published, [{ type: 'session_changed', payload: { session_id: NEW_SESSION, revision: 7, reason: 'message',
    change: 'post', message_id: message.id } }], 'the event names the message and carries no words');
  assert.deepEqual(h.order, ['newSession', 'append', 'publish', 'hostPost']);
  // The note is a member reply in the thread, linking the new conversation.
  const thread = h.store.thread(ALPHA_CHANNEL, { rootId, afterSeq: 0, limit: 100 });
  const reply = thread.replies.at(-1);
  assert.equal(reply.id, answer.reply_id);
  assert.deepEqual([reply.text, reply.thread_root_id, reply.author, reply.refs],
    ['Continuing in a chat', rootId, { kind: 'member', member_id: 'member_a' }, [{ kind: 'conversation', session_id: NEW_SESSION }]]);
  assert.deepEqual([h.hostPosts[0].authorKind, h.hostPosts[0].threadRootId, h.hostPosts[0].actorId, h.hostPosts[0].deviceId],
    ['member', rootId, 'member_a', 'device_a1']);
});

test('the excerpt fits PROMOTE_EXCERPT_MAX_CHARS: the root and the latest replies stay, a marker stands for the rest', async (t) => {
  const h = await setup(t);
  const rootId = await h.post('writer', `[root] ${'r'.repeat(9000)}`);
  for (let i = 1; i <= 12; i += 1) {
    await h.post('writer2', `[r${String(i).padStart(2, '0')}] ${'x'.repeat(2500)}`, { threadRootId: rootId });
  }
  const answer = await h.run({ root_id: rootId });
  assert.equal(answer.ok, true);
  const { content } = h.appended[0].message;
  assert.ok(content.length <= LIMITS.PROMOTE_EXCERPT_MAX_CHARS, `excerpt is ${content.length} characters`);
  assert.ok(content.startsWith('> **Ann:** [root] '));
  const blocks = content.split('\n\n');
  assert.equal(blocks[0].length, LIMITS.PROMOTE_EXCERPT_MAX_CHARS / 2, 'a long root is cut to half the budget');
  assert.equal(blocks[1], '> …');
  assert.deepEqual(blocks.slice(2).map((block) => block.slice(0, 18)), ['> **Ben:** [r11] x', '> **Ben:** [r12] x']);
  for (let i = 1; i <= 10; i += 1) assert.equal(content.includes(`[r${String(i).padStart(2, '0')}]`), false, `r${i}`);
  // A short thread has no marker.
  const second = await setup(t);
  const shortRoot = await second.post('writer', 'short');
  await second.post('writer2', 'reply', { threadRootId: shortRoot });
  assert.equal((await second.run({ root_id: shortRoot })).ok, true);
  assert.equal(second.appended[0].message.content, '> **Ann:** short\n\n> **Ben:** reply');
});

test('a sub-channel of the project is accepted as the channel', async (t) => {
  const h = await setup(t, { channels: [] });
  const made = await h.store.createSubChannel({ actorId: 'member_a', deviceId: 'device_a1', requestId: h.fx.newRequestId(),
    projectId: ALPHA, name: 'Plans' });
  assert.equal(made.ok, true);
  const channelId = made.channel_id;
  const posted = await h.store.post({ actorId: 'member_a', deviceId: 'device_a1', requestId: h.fx.newRequestId(), channelId,
    text: 'in a sub-channel', mentions: [] });
  const answer = await h.run({ channel_id: channelId, root_id: posted.message_id });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(h.appended[0].message.content, '> **Ann:** in a sub-channel');
  assert.deepEqual(h.authorized[0], ['chat.read', channelId]);
  assert.equal(h.store.thread(channelId, { rootId: posted.message_id, afterSeq: 0, limit: 10 }).replies.length, 1);
});

test('a channel that is not the project\'s own is refused as team_promote_root_invalid before anything is made', async (t) => {
  const h = await setup(t, { channels: [ALPHA_CHANNEL, 'chan_project_beta', 'chan_team'] });
  const custom = await h.store.createCustomChannel({ actorId: 'member_a', deviceId: 'device_a1', requestId: h.fx.newRequestId(),
    name: 'Random' });
  assert.equal(custom.ok, true);
  const rootId = await h.post('writer', 'hello');
  for (const channelId of ['chan_project_beta', 'chan_team', custom.channel_id, subChannelId('project_beta', 'abcdefghijklmnop'),
    'chan_nowhere']) {
    const answer = await h.run({ channel_id: channelId, root_id: rootId });
    assert.equal(reasonOf(answer), 'team_promote_root_invalid', channelId);
  }
  h.untouched();
  assert.equal(h.authorized.length, 0, 'the channel shape is checked before anything is asked');
  // A root of another channel's thread is no root of this one.
  const betaRoot = (await h.store.post({ actorId: 'member_out', deviceId: 'device_out', requestId: h.fx.newRequestId(),
    channelId: 'chan_project_beta', text: 'beta', mentions: [] })).message_id;
  assert.equal(reasonOf(await h.run({ root_id: betaRoot })), 'team_promote_root_invalid');
  h.untouched();
});

test('a root that is a reply, deleted or unknown is refused as team_promote_root_invalid', async (t) => {
  const h = await setup(t);
  const rootId = await h.post('writer', 'a root');
  const replyId = await h.post('writer2', 'a reply', { threadRootId: rootId });
  const goneId = await h.post('writer', 'to be deleted');
  assert.equal((await h.store.delete({ actorId: 'member_a', deviceId: 'device_a1', requestId: h.fx.newRequestId(),
    channelId: ALPHA_CHANNEL, messageId: goneId })).ok, true);
  for (const [label, id] of [['a reply', replyId], ['a deleted root', goneId], ['an unknown id', MISSING_ROOT]]) {
    assert.equal(reasonOf(await h.run({ root_id: id })), 'team_promote_root_invalid', label);
  }
  h.untouched();
  assert.equal((await h.run({ root_id: rootId })).ok, true, 'the live root still promotes');
});

test('the handler asks chat.read itself: a caller without it is refused with its own reason and nothing is made', async (t) => {
  for (const [persona, reason] of [['outsider', 'team_chat_not_found'], ['revoked', 'member_revoked'], ['pending', 'member_pending'],
    ['invite', 'role_forbidden']]) {
    const h = await setup(t, { persona });
    assert.equal(reasonOf(await h.run({ root_id: MISSING_ROOT })), reason, persona);
    h.untouched();
  }
  const reader = await setup(t, { persona: 'reader' });
  const rootId = await reader.post('writer', 'root');
  assert.equal((await reader.run({ root_id: rootId })).ok, true,
    'the project role is the router\'s row, not this handler\'s: a reader reads');
});

test('a caller who loses chat.read between the two checks is refused and no conversation is made', async (t) => {
  for (const budget of [0, 1]) {
    const h = await setup(t);
    const rootId = await basicThread(h);
    h.opts.budget = budget;
    const answer = await h.run({ root_id: rootId });
    assert.equal(reasonOf(answer), 'role_forbidden', `after ${budget} authorizations`);
    assert.deepEqual(h.authorized.map(([action]) => action), budget === 0 ? ['chat.read'] : ['chat.read', 'chat.read']);
    h.untouched();
  }
  const missing = await setup(t);
  missing.opts.noChat = true;
  assert.equal(reasonOf(await missing.run({ root_id: MISSING_ROOT })), 'team_chat_store_failed');
  missing.untouched();
});

test('failures: newSession refused answers its failure, appendMessage failing, hostPost failing', async (t) => {
  const refused = await setup(t);
  const rootId = await basicThread(refused);
  refused.opts.newSession = hostFailure('limit', 'session_capacity', 'request_1');
  const answer = await refused.run({ root_id: rootId });
  assert.equal(reasonOf(answer), 'session_capacity');
  assert.deepEqual([refused.appended.length, refused.published.length, refused.hostPosts.length], [0, 0, 0]);
  assert.equal(refused.store.thread(ALPHA_CHANNEL, { rootId, afterSeq: 0, limit: 10 }).replies.length, 1, 'no note was posted');

  const unwritable = await setup(t);
  const root2 = await basicThread(unwritable);
  unwritable.opts.append = false;
  const failed = await unwritable.run({ root_id: root2 });
  assert.equal(reasonOf(failed), 'team_message_write_failed');
  assert.equal(failed.error.retryable, true);
  assert.deepEqual([unwritable.published.length, unwritable.hostPosts.length], [0, 0]);

  const silent = await setup(t);
  const root3 = await basicThread(silent);
  silent.opts.hostPost = hostFailure('unavailable', 'team_unavailable', '', true);
  const partial = await silent.run({ root_id: root3 });
  assert.deepEqual([partial.ok, partial.session_id, partial.reply_id], [true, NEW_SESSION, null]);
  assert.equal(typeof partial.message_id, 'string');
  assert.equal(silent.published.length, 1);
});

test('an exact retry answers the same conversation through the receipt, a new request makes another', async (t) => {
  const h = await setup(t);
  h.memo = new Map();
  const rootId = await basicThread(h);
  const first = await h.run({ root_id: rootId }, { requestId: 'request_same' });
  const again = await h.run({ root_id: rootId }, { requestId: 'request_same' });
  assert.deepEqual(again, first);
  assert.deepEqual([h.newSessions.length, h.appended.length, h.hostPosts.length], [1, 1, 1]);
  assert.deepEqual(h.receipts, ['request_same', 'request_same']);
  assert.equal(h.promote.handles(OP), true);
  assert.equal(h.promote.handles('team.chat.post'), false);
});

test('title: markup is flattened and an empty one falls back to Project Chat', async (t) => {
  const h = await setup(t);
  const rootId = await basicThread(h);
  await h.run({ root_id: rootId, title: '**Ship** `it`' });
  await h.run({ root_id: rootId, title: '***' }, { requestId: 'request_other' });
  assert.deepEqual(h.newSessions.map((input) => input.title), ['Ship it', 'Project Chat']);
});

test('logs and failures carry ids and reasons only: never the thread, the title or the note', async (t) => {
  const h = await setup(t);
  const rootId = await basicThread(h);
  const answers = [];
  answers.push(await h.run({ root_id: rootId, title: SECRET.title, note: SECRET.note }));
  h.opts.hostPost = hostFailure('unavailable', 'team_unavailable', '', true);
  answers.push(await h.run({ root_id: rootId, title: SECRET.title, note: SECRET.note }, { requestId: 'request_b' }));
  h.opts.append = false;
  answers.push(await h.run({ root_id: rootId, title: SECRET.title, note: SECRET.note }, { requestId: 'request_c' }));
  answers.push(await h.run({ root_id: MISSING_ROOT, title: SECRET.title, note: SECRET.note }, { requestId: 'request_d' }));
  assert.ok(h.logs.length > 0, 'the recording logger saw the store');
  const everything = JSON.stringify([h.logs, answers, h.published]);
  for (const [name, words] of Object.entries(SECRET)) {
    assert.equal(everything.includes(words), false, `${name} reached a log, an answer or an event`);
  }
  // The words do reach the conversation itself (the excerpt) and the thread (the note): the check above is not vacuous.
  assert.ok(h.appended[0].message.content.includes(SECRET.root));
  assert.equal(h.hostPosts[0].text, SECRET.note);
});
