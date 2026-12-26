'use strict';

// The phone's Team list, rooms and side threads under live updates: what did not change keeps its node, an answered
// approval shows it is busy, and new things arrive without disturbing the rest.
// new-test-file: live-update behaviour is its own subject, and remote-pwa-team.test.js is at 577 of 600 lines.

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  TEAM, SESSION, CHAN_TEAM, PROJECT, TEAM_ROW, CHANNEL_ROOM, PROJECT_ROOM,
  settle, deferred, rig, mountRoom, mountThread, threadParamsOf, snapshot, channelMessages, createTeamRoomView,
} = require('./helpers/team-room-rig');
const { createTeamView } = require('../../renderer/remote/views/team-view');
const { clearScrollMemory } = require('../../renderer/remote/views/team-room-view');

test.beforeEach(() => { clearScrollMemory(); });

const APPROVAL = {
  approval_id: 'appr_1', decision_revision: 'drev_1', stream_id: 'stream_1', call_id: 'call_1', tool_name: 'write_file', summary: 'Write notes.md', asked_by: 'Ana', parked: false, can_answer: true, second_eyes: false,
  exact: { fields: [{ name: 'path', text: 'notes.md' }, { name: 'content', text: 'hello' }], complete: true },
  display_digest: 'c'.repeat(64),
};

const channels = (unread = 2) => ({
  channels: [{ channel_id: CHAN_TEAM, kind: 'team', name: 'Team', unread }],
  dms: [],
});
const projects = () => ({
  projects: [{ project_id: PROJECT, name: 'Apollo' }],
  conversations: [{ session_id: SESSION, project_id: PROJECT, title: 'Plan the launch', running: true }],
});

const sessionEvent = { type: 'team_conversation', session_id: SESSION, data: { team_id: TEAM, session_id: SESSION } };

async function mountList(handlers) {
  const r = rig({
    teams: [TEAM_ROW],
    handlers: { 'team.channels.list': () => channels(), 'team.projects.list': () => projects(), ...handlers },
  });
  r.view = createTeamView(r.ctx);
  r.view.mount(r.host, {});
  await settle();
  return r;
}

const listEvent = { type: 'team_channels', session_id: '', data: { team_id: TEAM } };

// ---- what did not change keeps its node ----

test('a team row is the same node after a refresh that changes nothing about it', async () => {
  const r = await mountList();
  const before = r.q('[data-role="team-row"]');
  r.view.onEvent(listEvent);
  await settle();
  assert.equal(r.q('[data-role="team-row"]'), before);
});

test('a room message is the same node after a refresh that changes nothing about it', async () => {
  const r = await mountRoom(PROJECT_ROOM);
  const before = r.q('[data-role="msg"]');
  r.view.onEvent(sessionEvent);
  await settle();
  assert.equal(r.q('[data-role="msg"]'), before);
});

test('an approval card and its Allow button are the same nodes after a refresh that changes nothing about them', async () => {
  const r = await mountRoom(PROJECT_ROOM, { handlers: { 'team.project.conversation.snapshot': () => snapshot({ approvals: [APPROVAL] }) } });
  const card = r.q('[data-role="approval"]');
  const allow = r.q('[data-action="allow-once"]');
  r.view.onEvent(sessionEvent);
  await settle();
  assert.equal(r.q('[data-role="approval"]'), card);
  assert.equal(r.q('[data-action="allow-once"]'), allow);
});

// ---- the rest keeps still while something changes ----

const reply = (n, text) => ({ message_id: `msg_${'0'.repeat(25)}${n}`, seq: n, author_name: 'Ana', text, at: '' });
const push = (rows) => ({ type: 'team_messages', session_id: '', data: { team_id: TEAM, channel_id: CHAN_TEAM, messages: rows, reset: false } });
const messagesOf = (r) => [...r.host.querySelectorAll('[data-role="msg"]')];
const readEvent = (r) => { r.view.onEvent(sessionEvent); return settle(); };

// jsdom cannot animate: this stands in, so a test can see what moves and can let it finish.
function withMotion(r) {
  const runs = [];
  r.dom.window.Element.prototype.animate = function play(frames) {
    const run = { node: this, frames, cancel() {} };
    runs.push(run);
    return run;
  };
  runs.finish = () => { for (const run of runs.splice(0)) run.onfinish?.(); };
  return runs;
}

async function mountMoving(params, options) {
  const r = rig(options);
  r.runs = withMotion(r);
  r.view = createTeamRoomView(r.ctx);
  r.view.mount(r.host, params);
  await settle();
  return r;
}

test('a new channel message is added without touching the others, and only it moves in', async () => {
  const r = await mountMoving(CHANNEL_ROOM);
  r.runs.finish();
  const before = messagesOf(r);
  r.view.onEvent(push([reply(9, 'pushed')]));
  const after = messagesOf(r);
  assert.equal(after.length, before.length + 1);
  before.forEach((node, index) => assert.equal(after[index], node));
  assert.deepEqual(r.runs.map((run) => run.node), [after.at(-1)], 'the new one opens, nothing else moves');
  assert.equal(after.at(-1).textContent.includes('pushed'), true);
});

test('the first fill and "Earlier messages" do not move messages in', async () => {
  const older = reply(1, 'older');
  older.message_id = 'msg_older';
  const r = await mountMoving(CHANNEL_ROOM, {
    handlers: { 'team.channel.messages': (params) => (params.before_seq ? { messages: [older], has_more: false } : { ...channelMessages(), has_more: true }) },
  });
  const animated = () => r.runs.filter((run) => run.node.matches('[data-role="msg"]'));
  assert.equal(animated().length, 0, 'the first fill fades as one');
  r.q('[data-action="earlier"]').click();
  assert.equal(r.q('[data-action="earlier"]').getAttribute('aria-busy'), 'true', 'busy while it loads');
  await settle();
  assert.equal(animated().length, 0);
  assert.equal(messagesOf(r)[0].textContent.includes('older'), true);
  assert.equal(r.q('[data-action="earlier"]'), null, 'no more to load');
});

test('a window that replaces every message is a new page: nothing moves in', async () => {
  let rows = [reply(1, 'before')];
  const r = await mountMoving(CHANNEL_ROOM, { handlers: { 'team.channel.messages': () => ({ messages: rows, has_more: false }) } });
  r.runs.finish();
  rows = [reply(7, 'after'), reply(8, 'a long time away')];
  r.view.onEvent({ type: 'resync_required', data: {} });
  await settle();
  assert.equal(messagesOf(r).length, 2);
  assert.equal(r.runs.length, 0);
});

test('a message that is edited is swapped, and the others keep their nodes', async () => {
  const r = await mountRoom(CHANNEL_ROOM);
  r.view.onEvent(push([reply(9, 'first'), reply(10, 'second')]));
  const [, ana, nine, ten] = [null, ...messagesOf(r)];
  r.view.onEvent(push([reply(9, 'first, edited')]));
  const now = messagesOf(r);
  assert.equal(now[0], ana);
  assert.notEqual(now[1], nine);
  assert.match(now[1].textContent, /first, edited/);
  assert.equal(now[2], ten);
});

test('"Jenny is working" keeps its dot through a refresh and leaves when the turn ends', async () => {
  let running = true;
  const r = await mountRoom(PROJECT_ROOM, {
    handlers: { 'team.project.conversation.snapshot': () => snapshot({ active_turn: { running }, queue: [{ queue_id: 'q_1' }] }) },
  });
  const dot = r.q('[data-role="working"] .rp-dot');
  const next = r.q('[data-role="next-up"]');
  await readEvent(r);
  assert.equal(r.q('[data-role="working"] .rp-dot'), dot);
  assert.equal(r.q('[data-role="next-up"]'), next);
  running = false;
  await readEvent(r);
  assert.equal(r.q('[data-role="working"]'), null);
  assert.equal(r.q('[data-role="next-up"]'), next);
});

test('the send button stays the same button and is busy while the message is on its way', async () => {
  const gate = deferred();
  const r = await mountRoom(CHANNEL_ROOM, { handlers: { 'team.channel.post': () => gate.promise } });
  const send = r.q('[data-action="send"]');
  r.type('hello');
  send.click();
  assert.equal(r.q('[data-action="send"]'), send);
  assert.equal(send.getAttribute('aria-busy'), 'true');
  gate.resolve({});
  await settle();
  assert.equal(send.hasAttribute('aria-busy'), false);
});

test('a change of write access cross-fades the field and the reader line, and leaves only one of them', async () => {
  const r = await mountMoving(CHANNEL_ROOM);
  r.runs.finish();
  r.state.set({ teams: [{ ...TEAM_ROW, role: 'reader', can_write: false }] });
  const host = r.q('[data-role="composer-host"]');
  assert.equal(host.children.length, 2, 'both are there while they cross');
  assert.equal(host.querySelector('[data-role="composer"]').hasAttribute('inert'), true);
  r.state.set({ teams: [TEAM_ROW] });
  assert.equal(host.querySelectorAll('[data-role="composer"]').length, 1, 'the field is asked back while it fades');
  r.runs.finish();
  assert.equal(host.children.length, 1);
  assert.equal(host.querySelector('[data-leaving], [inert]'), null);
});

// ---- an approval that was answered here ----

const withApproval = (extra = {}) => {
  let rows = [APPROVAL];
  return {
    drop: () => { rows = []; },
    handlers: { 'team.project.conversation.snapshot': () => snapshot({ approvals: rows }), ...extra },
  };
};

test('an answered approval marks the pressed button busy on the same card, then closes', async () => {
  const gate = deferred();
  const world = withApproval({ 'team.project.approval.resolve': () => gate.promise });
  const r = await mountRoom(PROJECT_ROOM, { handlers: world.handlers });
  const card = r.q('[data-role="approval"]');
  const allow = r.q('[data-action="allow-once"]');
  allow.click();
  assert.equal(r.q('[data-role="approval"]'), card);
  assert.equal(allow.getAttribute('aria-busy'), 'true');
  assert.equal(allow.disabled, true);
  assert.equal(r.q('[data-action="deny"]').disabled, true);
  assert.equal(r.q('[data-action="deny"]').hasAttribute('aria-busy'), false);
  gate.resolve({ resolved: true });
  await settle();
  assert.equal(r.q('[data-role="approval"]'), null);
});

test('a card stays while its answer is on its way, even when a read no longer lists it, and then says what was answered', async () => {
  const gate = deferred();
  const world = withApproval({ 'team.project.approval.resolve': () => gate.promise });
  const r = await mountMoving(PROJECT_ROOM, { handlers: world.handlers });
  const card = r.q('[data-role="approval"]');
  r.q('[data-action="deny"]').click();
  world.drop();
  await readEvent(r);
  assert.equal(r.q('[data-role="approval"]'), card, 'not closed before the host has answered');
  assert.equal(r.q('[data-action="deny"]').getAttribute('aria-busy'), 'true');
  gate.resolve({ resolved: true });
  await settle();
  assert.equal(card.querySelector('[data-role="receipt"]').textContent, 'Denied');
  assert.equal(card.getAttribute('data-leaving'), 'true');
  r.runs.finish();
  assert.equal(card.isConnected, false);
});

test('an answer the host refuses leaves the card, ready to be answered again, and a gone card closes without a receipt', async () => {
  const world = withApproval({ 'team.project.approval.resolve': () => { throw Object.assign(new Error('x'), { reason: 'team_unavailable' }); } });
  const r = await mountMoving(PROJECT_ROOM, { handlers: world.handlers });
  const card = r.q('[data-role="approval"]');
  r.q('[data-action="allow-once"]').click();
  await settle();
  assert.equal(r.q('[data-role="approval"]'), card);
  assert.equal(r.q('[data-action="allow-once"]').disabled, false);
  assert.equal(r.q('[data-action="allow-once"]').hasAttribute('aria-busy'), false);
  assert.match(r.q('[data-role="approval-note"]').textContent, /cannot reach the team/);
  world.drop();
  await readEvent(r);
  assert.equal(card.querySelector('[data-role="receipt"]'), null);
});

// ---- the side thread ----

test('the side thread keeps its replies as they are and adds only the new one', async () => {
  const replies = [{ reply_id: 'thr_1', author_name: 'Bob', text: 'side talk', at: '' }];
  const params = threadParamsOf(await mountRoom(PROJECT_ROOM));
  const thread = await mountThread(params, {
    handlers: { 'team.project.thread.read': () => ({ thread: { root_id: 'm1', replies: [...replies] } }) },
  });
  const before = messagesOf(thread);
  replies.push({ reply_id: 'thr_2', author_name: 'Ana', text: 'agreed', at: '' });
  await readEvent(thread);
  const after = messagesOf(thread);
  assert.equal(after.length, before.length + 1);
  before.forEach((node, index) => assert.equal(after[index], node));
});

test('the first read shows the shape of a conversation with its words kept for screen readers', async () => {
  const gate = deferred();
  const r = await mountRoom(PROJECT_ROOM, { handlers: { 'team.project.conversation.snapshot': () => gate.promise } });
  assert.equal(r.q('[data-role="status"] .rp-sr').textContent, 'Loading…');
  gate.resolve(snapshot());
  await settle();
  assert.equal(r.q('.rp-skel'), null);
});

// ---- the Team list ----

test('the Team list keeps its rows when a channels event changes only an unread number, and pops the number', async () => {
  let unread = 2;
  const r = rig({ handlers: { 'team.channels.list': () => channels(unread), 'team.projects.list': () => projects() } });
  const runs = withMotion(r);
  r.view = createTeamView(r.ctx);
  r.view.mount(r.host, {});
  await settle();
  runs.finish();
  const rows = [...r.host.querySelectorAll('[data-role="team-row"]')];
  const headings = [...r.host.querySelectorAll('[data-role="heading"]')];
  unread = 7;
  r.view.onEvent(listEvent);
  await settle();
  assert.deepEqual([...r.host.querySelectorAll('[data-role="team-row"]')], rows);
  assert.deepEqual([...r.host.querySelectorAll('[data-role="heading"]')], headings);
  assert.equal(rows[0].querySelector('.rp-count').textContent, '7');
  assert.deepEqual(runs.map((run) => run.node), [rows[0].querySelector('.rp-count')], 'only the number moves');
});

test('a heading comes and goes with its list, and a renamed row keeps the focus it had', async () => {
  let list = projects();
  const r = await mountList({ 'team.projects.list': () => list });
  const headings = () => [...r.host.querySelectorAll('.rp-heading')].map((node) => node.textContent);
  assert.deepEqual(headings(), ['Channels', 'Project chats']);
  r.dom.window.document.body.querySelector('[data-kind="project"]').focus();
  list = { ...list, conversations: [{ ...list.conversations[0], title: 'Plan the relaunch' }] };
  r.view.onEvent(listEvent);
  await settle();
  assert.equal(r.dom.window.document.activeElement.querySelector('.rp-row__title').textContent, 'Plan the relaunch');
  list = { projects: [], conversations: [] };
  r.view.onEvent(listEvent);
  await settle();
  assert.deepEqual(headings(), ['Channels']);
});
