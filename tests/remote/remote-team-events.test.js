'use strict';

// Remote Control Team pushes (row 229 R4.1): Desktop's team.onChat / onProject / onState reach a phone only for
// teams Desktop joined and conversations it can read, projected, with no text of a notice and nothing of a rule,
// setting, board, presence or member.

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');

const { createRemoteTeamEvents } = require('../../services/remote/remote-team-events');
const { createRemoteTeamProxy } = require('../../services/remote/remote-team-proxy');
const { createRemoteEventBus } = require('../../services/remote/remote-event-bus');
const { REMOTE_LIMITS } = require('../../services/remote/remote-limits');
const { createDeviceActor } = require('../../services/remote/remote-policy');
const {
  TEAM, ME, ANA, SESSION, SESSION_TWO, MSG1, MSG2, CHAN, createFakeTeamService, assertNoHostile, taint, overview, channel, message,
} = require('./helpers/fake-team-service');

const PHONE = createDeviceActor({ deviceId: 'rdev_AAAAAAAAAAAAAAAA', transport: 'loopback_https', sessionEpoch: 'e1' });
const OTHER_CHANNEL = 'chan_c_zzzzzzzzzzzzzzzz';

function setup(answers = {}, { eventBus } = {}) {
  const service = createFakeTeamService(answers);
  const proxy = createRemoteTeamProxy({ getService: () => service, now: () => 1_000_000 });
  const listeners = new Set();
  const facade = {
    getService: () => service,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  };
  const published = [];
  const bus = eventBus || { publish: (type, payload, options) => published.push({ type, payload, options }) };
  const timers = [];
  const mentioned = [];
  const events = createRemoteTeamEvents({
    team: facade, proxy, eventBus: bus, onMention: () => mentioned.push(1),
    setTimer: (fn, ms) => { const timer = { fn, ms, cleared: false }; timers.push(timer); return timer; },
    clearTimer: (timer) => { timer.cleared = true; },
  });
  const emit = async (channelName, payload) => {
    for (const listener of [...listeners]) listener(channelName, payload);
    await events.idle();
  };
  const fire = () => { for (const timer of timers.splice(0)) if (!timer.cleared) timer.fn(); };
  return { service, proxy, facade, listeners, published, events, emit, timers, fire, mentioned };
}

const chat = (type, fields = {}) => ({ team_id: TEAM, type, ...fields });
const project = (kind, fields = {}) => ({ team_id: TEAM, kind, ...fields });
const types = (t) => t.published.map((entry) => entry.type);

test('start subscribes once through the facade and stop unsubscribes; nothing flows before or after', async () => {
  const t = setup();
  await t.emit('team.onChat', chat('channels', { channels: [] }));
  assert.deepEqual(t.published, [], 'not started yet');
  t.events.start();
  t.events.start();
  assert.equal(t.listeners.size, 1);
  await t.emit('team.onChat', chat('channels', { channels: [] }));
  assert.deepEqual(types(t), ['team_channels']);
  t.events.stop();
  t.events.stop();
  assert.equal(t.listeners.size, 0);
  await t.emit('team.onChat', chat('channels', { channels: [] }));
  assert.equal(t.published.length, 1);
});

test('messages in a readable channel of a joined team are forwarded projected', async () => {
  const t = setup();
  t.events.start();
  const records = [message(MSG1, 5, 'lunch at one?'), message(MSG2, 6, 'sure', { author: { kind: 'member', member_id: ME } })];
  await t.emit('team.onChat', taint(chat('messages', { channel_id: CHAN.team, messages: records, reset: false })));
  assert.equal(t.published.length, 1);
  const [{ type, payload }] = t.published;
  assert.equal(type, 'team_messages');
  assert.deepEqual(Object.keys(payload).sort(), ['channel_id', 'messages', 'reset', 'team_id']);
  assert.equal(payload.team_id, TEAM);
  assert.equal(payload.channel_id, CHAN.team);
  assert.equal(payload.reset, false);
  assert.deepEqual(payload.messages.map((m) => [m.message_id, m.seq, m.author_name, m.text]), [
    [MSG1, 5, 'Ana', 'lunch at one?'], [MSG2, 6, 'Me', 'sure'],
  ]);
  assertNoHostile(t.published, assert);
});

test('another team, an unreadable channel and an archived channel are dropped', async () => {
  const t = setup();
  t.events.start();
  const record = message(MSG1, 1, 'x');
  await t.emit('team.onChat', { team_id: 'team_other', type: 'messages', channel_id: CHAN.team, messages: [record], reset: false });
  await t.emit('team.onChat', chat('messages', { channel_id: OTHER_CHANNEL, messages: [record], reset: false }));
  await t.emit('team.onChat', chat('messages', { channel_id: CHAN.archived, messages: [record], reset: false }));
  await t.emit('team.onProject', { team_id: 'team_other', kind: 'activity', session_id: SESSION, approvals: 1, running: false });
  assert.deepEqual(t.published, []);
});

test('a channels push is a hint to re-list, and it makes a newly added channel readable', async () => {
  const t = setup();
  t.events.start();
  const record = message(MSG1, 1, 'new');
  await t.emit('team.onChat', chat('messages', { channel_id: OTHER_CHANNEL, messages: [record], reset: false }));
  assert.deepEqual(t.published, []);
  t.service.set('chatOverview', () => overview({
    channels: [channel(CHAN.team, 'team', { name: 'Team', topic: '', created_by: ME, archived_by: null, changes: [] }),
      channel(OTHER_CHANNEL, 'channel', { name: 'New', topic: '', created_by: ME, archived_by: null, changes: [] })],
  }));
  await t.emit('team.onChat', chat('channels', { channels: [{ channel_id: OTHER_CHANNEL, name: 'SECRET NAME', ...taint({}) }], partial: true }));
  await t.emit('team.onChat', chat('messages', { channel_id: OTHER_CHANNEL, messages: [record], reset: false }));
  assert.deepEqual(types(t), ['team_channels', 'team_messages']);
  assert.deepEqual(t.published[0].payload, { team_id: TEAM });
});

test('presence, typing, members, catch-up, clears and unknown chat types are dropped', async () => {
  const t = setup();
  t.events.start();
  for (const type of ['presence', 'typing', 'members', 'catch_up', 'cleared', 'read', 'surprise']) {
    await t.emit('team.onChat', chat(type, { channel_id: CHAN.team, members: [{ member_id: ME }], text: 'SECRET' }));
  }
  await t.emit('team.onModel', { team_id: TEAM, kind: 'offers' });
  await t.emit('team.onBoard', { team_id: TEAM, kind: 'cards' });
  await t.emit('team.onHostState', { state: 'running' });
  assert.deepEqual(t.published, []);
});

test('outbox settlements become team_posted with the entry and the verdict only', async () => {
  const t = setup();
  t.events.start();
  await t.emit('team.onChat', taint(chat('outbox', {
    outbox: [{ entry_id: 'out_pending', text: 'SECRET' }],
    settled: [{ entry_id: `out_${'1'.repeat(20)}`, ok: true, message_id: MSG1 }, { entry_id: `out_${'2'.repeat(20)}`, ok: false, error: { code: 'X', reason: 'y' } }],
  })));
  assert.deepEqual(t.published.map((entry) => [entry.type, entry.payload]), [
    ['team_posted', { team_id: TEAM, entry_id: `out_${'1'.repeat(20)}`, ok: true }],
    ['team_posted', { team_id: TEAM, entry_id: `out_${'2'.repeat(20)}`, ok: false }],
  ]);
  await t.emit('team.onChat', chat('outbox', { outbox: [], settled: [] }));
  assert.equal(t.published.length, 2);
});

test('Jenny stream frames ride the live-only lane, coalesced, with a finished frame sent at once', async () => {
  const t = setup();
  t.events.start();
  const frame = (state, text) => chat('jenny_stream', { channel_id: CHAN.team, root_id: MSG1, ask_id: MSG2, state, text, position: null, served_by: ANA, reason: null, message_id: null });
  await t.emit('team.onChat', frame('waiting', null));
  await t.emit('team.onChat', frame('writing', 'Hel'));
  await t.emit('team.onChat', frame('writing', 'Hello'));
  assert.equal(t.published.length, 0, 'held for the coalescing window');
  assert.equal(t.timers.length >= 1, true);
  assert.equal(t.timers[0].ms, REMOTE_LIMITS.TAIL_COALESCE_MS);
  t.fire();
  assert.deepEqual(t.published.map((entry) => [entry.type, entry.payload, entry.options]), [
    ['team_jenny', { team_id: TEAM, channel_id: CHAN.team, root_id: MSG1, state: 'writing', text: 'Hello' }, { ephemeral: true }],
  ]);
  await t.emit('team.onChat', frame('done', null));
  assert.deepEqual(t.published.map((entry) => entry.payload.state), ['writing', 'done']);
  assert.equal('text' in t.published[1].payload, false);
  await t.emit('team.onChat', { ...frame('writing', 'x'), channel_id: OTHER_CHANNEL });
  t.fire();
  assert.equal(t.published.length, 2);
});

test('project activity, waiting and notices carry counts and ids, never a title or a text', async () => {
  const t = setup();
  t.events.start();
  await t.emit('team.onProject', project('activity', { session_id: SESSION, approvals: 2, running: true, questions: 1 }));
  await t.emit('team.onProject', project('project_waiting', { session_id: SESSION, project_id: 'project_p1', title: 'SECRET TITLE', count: 3, since: '2026-12-09T10:00:00.000Z' }));
  await t.emit('team.onProject', project('project_notice', { session_id: SESSION, project_id: 'project_p1', title: 'SECRET TITLE', notice: 'approval', notice_id: 'n1', note: 'SECRET NOTE' }));
  assert.deepEqual(t.published.map((entry) => [entry.type, entry.payload]), [
    ['team_activity', { team_id: TEAM, session_id: SESSION, approvals: 2, questions: 1, running: true }],
    ['team_activity', { team_id: TEAM, session_id: SESSION, approvals: 3 }],
    ['team_activity', { team_id: TEAM, session_id: SESSION }],
  ]);
  assert.equal(JSON.stringify(t.published).includes('SECRET'), false);
});

test('snapshot hints and closes reach only conversations a phone has open', async () => {
  const t = setup();
  t.events.start();
  await t.emit('team.onProject', project('snapshot', { session_id: SESSION, snapshot: { messages: [{ content: 'SECRET' }] } }));
  await t.emit('team.onProject', project('closed', { session_id: SESSION, reason: 'project_not_found' }));
  assert.deepEqual(t.published, []);
  await t.proxy.handlers['team.project.conversation.snapshot'](PHONE, { team_id: TEAM, session_id: SESSION });
  await t.emit('team.onProject', project('snapshot', { session_id: SESSION, snapshot: { messages: [{ content: 'SECRET' }] } }));
  await t.emit('team.onProject', project('snapshot', { session_id: SESSION_TWO, snapshot: {} }));
  assert.deepEqual(t.published.map((entry) => [entry.type, entry.payload]), [['team_conversation', { team_id: TEAM, session_id: SESSION }]]);
  await t.emit('team.onProject', project('closed', { session_id: SESSION, reason: 'project_not_found' }));
  assert.deepEqual(types(t), ['team_conversation', 'team_conversation_closed']);
  assert.equal(t.proxy.isOpenByPhone(TEAM, SESSION), false, 'Desktop closed it, so the slot is gone');
  assert.equal(JSON.stringify(t.published).includes('SECRET'), false);
});

test('rules, settings, brain, changes, boards, viewers, raw conversation events and the project list are dropped', async () => {
  const t = setup();
  t.events.start();
  await t.proxy.handlers['team.project.conversation.snapshot'](PHONE, { team_id: TEAM, session_id: SESSION });
  for (const kind of ['rules', 'rule_requests', 'settings', 'brain', 'changes', 'viewers', 'conversation_event', 'projects', 'team_gone', 'transfer', 'surprise']) {
    await t.emit('team.onProject', project(kind, { session_id: SESSION, projects: [{ id: 'project_p1', name: 'SECRET' }], event: { text: 'SECRET' } }));
  }
  assert.deepEqual(t.published, []);
});

test('a state push forwards the joined teams projected, with no key, path or fingerprint', async () => {
  const t = setup();
  t.events.start();
  await t.emit('team.onState', taint({
    teams: [{ team_id: TEAM, team_name: 'Crew', state: 'reconnecting', role: 'read_only', member_id: ME, path: 'C:\\sock', device_fingerprint: 'fp' }],
    sharing: { secret: 'SECRET' }, pools: {},
  }));
  assert.equal(t.published.length, 1);
  assert.equal(t.published[0].type, 'team_state');
  assert.deepEqual(t.published[0].payload.teams.map((row) => [row.team_id, row.name, row.state, row.role, row.can_write]), [[TEAM, 'Crew', 'reconnecting', 'read_only', false]]);
  assertNoHostile(t.published, assert);
  assert.equal(JSON.stringify(t.published).includes('SECRET'), false);
});

test('a failing proxy or bus never breaks the listener, and a missing facade is harmless', async () => {
  const t = setup();
  t.events.start();
  t.service.set('status', () => { throw new Error('boom'); });
  await t.emit('team.onChat', chat('messages', { channel_id: CHAN.team, messages: [message(MSG1, 1, 'x')], reset: false }));
  assert.deepEqual(t.published, []);
  const none = createRemoteTeamEvents({ team: null, proxy: t.proxy, eventBus: { publish() {} } });
  none.start();
  none.stop();
  const throwing = setup();
  throwing.events.stop();
  const bad = createRemoteTeamEvents({
    team: throwing.facade, proxy: throwing.proxy, eventBus: { publish() { throw new Error('bus'); } },
  });
  bad.start();
  await Promise.resolve();
  for (const listener of throwing.listeners) listener('team.onChat', chat('channels', { channels: [] }));
  await bad.idle();
  bad.stop();
});

test('with the real bus, nothing is published while the runtime is not admitting', async () => {
  class FakeResponse extends EventEmitter {
    constructor() { super(); this.frames = []; this.writableLength = 0; this.destroyed = false; }
    setHeader() {}
    writeHead() {}
    write(frame) { this.frames.push(frame); return true; }
    end() { this.emit('close'); }
    destroy() { this.destroyed = true; this.emit('close'); }
  }
  const state = { admitted: true };
  const bus = createRemoteEventBus({ bootEpoch: 'boot1', isAdmitted: () => state.admitted });
  const response = new FakeResponse();
  assert.equal(bus.subscribe({ response, deviceId: PHONE.device_id }).ok, true);
  const t = setup({}, { eventBus: bus });
  t.events.start();
  const frames = () => response.frames.filter((frame) => frame.startsWith('id:')).map((frame) => JSON.parse(frame.split('\n').find((line) => line.startsWith('data: ')).slice(6)));
  await t.emit('team.onChat', chat('channels', { channels: [] }));
  assert.deepEqual(frames().map((frame) => frame.event_type), ['team_channels']);
  assert.equal(frames()[0].team_id, TEAM);
  state.admitted = false;
  await t.emit('team.onChat', chat('channels', { channels: [] }));
  await t.emit('team.onState', { teams: [] });
  assert.equal(frames().length, 1);
  t.events.stop();
  bus.dispose();
});

// Plan 6.4 trigger 3: a mention of the owner or a direct message to the owner is told to the alerts as a bare
// signal (no name, text or id), from what the team push already carries.
test('a mention of the owner, an @channel and a direct message each signal once; nothing else does', async () => {
  const t = setup();
  t.events.start();
  const id = (n) => `msg_${String(n).padStart(26, '0')}`;
  const push = (records, extra = {}) => t.emit('team.onChat', chat('messages', { channel_id: CHAN.team, messages: records, reset: false, ...extra }));
  await push([message(id(1), 1, 'plain words')]);
  assert.equal(t.mentioned.length, 0, 'no mention in the record');
  await push([message(id(2), 2, 'hey', { mentions: [ME] })]);
  assert.equal(t.mentioned.length, 1, 'a mention of this PC owner');
  await push([message(id(3), 3, 'all', { mentions: ['channel'] })]);
  assert.equal(t.mentioned.length, 2, '@channel');
  await push([message(id(4), 4, 'someone else', { mentions: ['member_bob'] })]);
  assert.equal(t.mentioned.length, 2, 'a mention of another member');
  await push([message(id(5), 5, 'mine', { author: { kind: 'member', member_id: ME }, mentions: [ME] })]);
  assert.equal(t.mentioned.length, 2, 'the owner own message');
  await push([message(id(6), 6, 'Jenny', { author: { kind: 'jenny', member_id: ANA }, mentions: [ME] })]);
  assert.equal(t.mentioned.length, 2, 'a Jenny reply is not a person');
  await push([message(id(2), 2, 'hey', { mentions: [ME] })]);
  assert.equal(t.mentioned.length, 2, 'the same message is not told twice');
  await push([message(id(7), 7, 'history', { mentions: [ME] })], { reset: true });
  assert.equal(t.mentioned.length, 2, 'a reload of the channel is not news');
  const dm = (n, extra = {}) => t.emit('team.onChat', chat('messages', { channel_id: CHAN.dm, messages: [message(id(n), 1, 'psst', { channel_id: CHAN.dm, ...extra })], reset: false }));
  await dm(8);
  assert.equal(t.mentioned.length, 3, 'a direct message from another member');
  await dm(9, { author: { kind: 'member', member_id: ME } });
  assert.equal(t.mentioned.length, 3, 'the owner own direct message');
  await t.emit('team.onChat', chat('messages', { channel_id: OTHER_CHANNEL, messages: [message(id(10), 1, 'hey', { mentions: [ME] })], reset: false }));
  assert.equal(t.mentioned.length, 3, 'a channel Desktop cannot read');
});
