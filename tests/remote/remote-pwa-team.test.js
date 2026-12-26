'use strict';

// The phone's Team stop (row 229, R4.2): the three headings, a conversation with the @Jenny rule, the reader state,
// Next up, the approval tray, team items in Needs you, the side thread screen and the switcher count.
// new-test-file: new renderer views (views/team-view.js, team-room-view.js, team-thread-view.js) with no earlier test file.

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const { createApp } = require('../../renderer/remote/app');
const { createRemoteState, PREF_OPEN_ON } = require('../../renderer/remote/remote-state');
const { jt } = require('../../renderer/remote/remote-i18n');
const { createTeamView } = require('../../renderer/remote/views/team-view');
const { createTeamRoomView, rememberScroll, takeScroll } = require('../../renderer/remote/views/team-room-view');
const { createTeamThreadView } = require('../../renderer/remote/views/team-thread-view');
const { createInboxView, describeItem, itemKey } = require('../../renderer/remote/views/inbox-view');

const TEAM = 'team_crew';
const PROJECT = 'project_p1';
const SESSION = 'sess_one';
const CHAN_TEAM = 'chan_team';
const CHAN_DM = `chan_dm_${'a'.repeat(64)}`;
const CHAN_DM2 = `chan_dm_${'b'.repeat(64)}`;
const MSG1 = `msg_${'0'.repeat(25)}1`;
const settle = () => new Promise((resolve) => { setTimeout(resolve, 5); });

const TEAM_ROW = { team_id: TEAM, name: 'Crew', state: 'online', role: 'member', can_write: true, unread_count: 5, waiting_count: 1 };
const CHANNELS = {
  channels: [
    { channel_id: CHAN_TEAM, kind: 'team', name: 'Team', unread: 2, mention: true },
    { channel_id: 'chan_c_aaaaaaaaaaaaaaaa', kind: 'channel', name: 'Design', unread: 0, mention: false },
  ],
  dms: [{ channel_id: CHAN_DM, participants: [{ member_id: 'member_me', display_name: 'Me' }, { member_id: 'member_ana', display_name: 'Ana' }], unread: 0 }],
  members: [{ member_id: 'member_me', display_name: 'Me' }, { member_id: 'member_ana', display_name: 'Ana' }],
};
const PROJECTS = {
  projects: [{ project_id: PROJECT, name: 'Apollo', role: 'writer' }],
  conversations: [
    { session_id: SESSION, project_id: PROJECT, title: 'Plan the launch', running: true, waiting_approvals: 1, waiting_questions: 0 },
    { session_id: 'sess_two', project_id: PROJECT, title: 'Idle talk', running: false, waiting_approvals: 0, waiting_questions: 0 },
  ],
};
const APPROVAL = {
  approval_id: 'appr_1', decision_revision: 'drev_1', stream_id: 'stream_1', call_id: 'call_1', tool_name: 'write_file', summary: 'Write notes.md', asked_by: 'Ana', parked: false, can_answer: true, second_eyes: false,
  exact: { fields: [{ name: 'path', text: 'notes.md' }, { name: 'content', text: 'hello' }], complete: true },
  display_digest: 'c'.repeat(64),
};

const msg = (id, role, text, extra = {}) => ({ message_id: id, role, created_at: '2026-12-09T10:00:00Z', text, ...extra });
function snapshot(extra = {}) {
  return {
    session: { session_id: SESSION, project_id: PROJECT, title: 'Plan the launch' },
    role: 'writer',
    messages: [msg('m1', 'user', 'hello team', { kind: 'team_message', author_name: 'Ana', reply_count: 2 }), msg('m2', 'assistant', 'Done **now**')],
    has_more: false,
    active_turn: { running: false },
    queue: [],
    threads: [{ root_id: 'm1', root_kind: 'message', reply_count: 2 }],
    approvals: [],
    ...extra,
  };
}
const channelMessages = () => ({
  messages: [
    { message_id: MSG1, seq: 1, author_name: 'Ana', text: 'lunch at one?', at: '2026-12-09T10:00:00Z', reply_count: 1 },
    { message_id: `msg_${'0'.repeat(25)}2`, seq: 2, author_name: 'Jenny', text: 'On it.', at: '2026-12-09T10:01:00Z', jenny: { asked_by: 'Ana', served_by: 'Bob' } },
  ],
  has_more: false,
});

function rig({ handlers = {}, teams = [TEAM_ROW], inbox = [] } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="host"></div></body>');
  const doc = dom.window.document;
  const state = createRemoteState({ storage: { getItem: () => null, setItem() {}, removeItem() {} } });
  state.set({
    phase: 'ready', connection: 'open', teams, inbox, bootstrap: { capabilities: { team: true }, teams_summary: teams },
  });
  const calls = [];
  const defaults = {
    'team.channels.list': () => CHANNELS,
    'team.projects.list': () => PROJECTS,
    'team.project.conversation.snapshot': () => snapshot(),
    'team.channel.messages': () => channelMessages(),
    'team.project.thread.read': () => ({ thread: { root_id: 'm1', root_kind: 'message', reply_count: 1, replies: [{ reply_id: 'thr_1', author_name: 'Bob', text: 'side talk', at: '' }] } }),
  };
  const transport = {
    async command(operation, params) {
      calls.push({ operation, params });
      const handler = handlers[operation] || defaults[operation];
      return handler ? handler(params) : {};
    },
  };
  const navCalls = [];
  const headers = [];
  const nav = {
    go: (route, params) => navCalls.push([route, params]), back: () => navCalls.push(['back']), setHeader: (header) => headers.push(header), refresh: async () => {},
  };
  const host = doc.getElementById('host');
  const q = (selector, root = host) => root.querySelector(selector);
  const all = (selector, root = host) => [...root.querySelectorAll(selector)];
  const ops = () => calls.filter((call) => !/(snapshot|channel\.messages|list|thread\.read)$/.test(call.operation));
  return {
    dom, doc, state, host, calls, navCalls, headers, q, all, ops, transport, nav,
    ctx: { state, transport, nav, jt },
    type(text) {
      const control = q('[data-role="field"] .inv-text-field-control');
      control.value = text;
      control.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    },
    async send() { q('[data-action="send"]').click(); await settle(); },
  };
}

async function mountRoom(params, options) {
  const r = rig(options);
  r.view = createTeamRoomView(r.ctx);
  r.view.mount(r.host, params);
  await settle();
  return r;
}
const PROJECT_ROOM = { kind: 'project', team_id: TEAM, project_id: PROJECT, session_id: SESSION, name: 'Plan the launch', can_write: true };
const CHANNEL_ROOM = { kind: 'channel', team_id: TEAM, channel_id: CHAN_TEAM, name: 'Team', can_write: true };
const DM_ROOM = { kind: 'dm', team_id: TEAM, channel_id: CHAN_DM, name: 'Ana', can_write: true };

// ---- the Team stop ----

test('the Team stop lists Channels, Project chats and Direct messages in that order, with one signal per row', async () => {
  const r = rig();
  const view = createTeamView(r.ctx);
  view.mount(r.host, {});
  await settle();
  assert.deepEqual(r.all('.rp-heading').map((node) => node.textContent), ['Channels', 'Project chats', 'Direct messages']);
  const rows = r.all('[data-role="team-row"]');
  assert.deepEqual(rows.map((row) => row.querySelector('.rp-row__title').textContent), ['#Team', '#Design', 'Plan the launch', 'Idle talk', 'Me, Ana']);
  // the unread number, or a dot while Jenny works or waits there, or nothing
  assert.equal(rows[0].querySelector('.rp-count').textContent, '2');
  assert.equal(rows[1].querySelector('.rp-count'), null);
  assert.ok(rows[2].querySelector('.rp-dot'));
  assert.equal(rows[3].querySelector('.rp-dot'), null);
  assert.deepEqual(r.calls.map((call) => [call.operation, call.params]).slice(0, 2), [['team.channels.list', { team_id: TEAM }], ['team.projects.list', { team_id: TEAM }]]);
  rows[2].click();
  assert.deepEqual(r.navCalls.at(-1), ['team-room', {
    kind: 'project', team_id: TEAM, project_id: PROJECT, session_id: SESSION, name: 'Plan the launch', can_write: true,
  }]);
  view.unmount();
});

test('an empty heading is left out, and a direct message is named by the other people', async () => {
  const r = rig({ teams: [{ ...TEAM_ROW, member_id: 'member_me' }], handlers: { 'team.projects.list': () => ({ projects: [], conversations: [] }), 'team.channels.list': () => ({ ...CHANNELS, channels: [] }) } });
  const view = createTeamView(r.ctx);
  view.mount(r.host, {});
  await settle();
  assert.deepEqual(r.all('.rp-heading').map((node) => node.textContent), ['Direct messages']);
  assert.equal(r.q('[data-role="team-row"] .rp-row__title').textContent, 'Ana');
  r.q('[data-role="team-row"]').click();
  assert.equal(r.navCalls.at(-1)[1].name, 'Ana');
  assert.equal(r.navCalls.at(-1)[1].kind, 'dm');
});

test('the Team stop names the team in its header and offers a picker only with more than one team', async () => {
  const other = { ...TEAM_ROW, team_id: 'team_two', name: 'Family' };
  const one = rig();
  createTeamView(one.ctx).mount(one.host, {});
  await settle();
  assert.equal(one.headers.at(-1).title, 'Crew');
  assert.equal(one.headers.at(-1).sub, 'You can write');
  assert.equal(typeof one.headers.at(-1).onTitle, 'undefined');
  const hosted = rig({ teams: [{ ...TEAM_ROW, host_name: 'Ana' }] });
  createTeamView(hosted.ctx).mount(hosted.host, {});
  await settle();
  assert.equal(hosted.headers.at(-1).sub, 'Hosted by Ana · you can write');
  const two = rig({ teams: [TEAM_ROW, other] });
  createTeamView(two.ctx).mount(two.host, {});
  await settle();
  assert.equal(typeof two.headers.at(-1).onTitle, 'function');
  two.headers.at(-1).onTitle();
  const choices = two.all('[data-role="sheet"] [data-team-id]');
  assert.deepEqual(choices.map((node) => node.querySelector('.rp-row__title').textContent), ['Crew', 'Family']);
  choices[1].click();
  await settle();
  assert.equal(two.headers.at(-1).title, 'Family');
  assert.equal(two.calls.at(-2).params.team_id, 'team_two');
});

// ---- a conversation ----

test('in a project chat only a typed @Jenny becomes an ask; anything else is a message to people', async () => {
  const r = await mountRoom(PROJECT_ROOM);
  r.type('please @Jenny summarise');
  await r.send();
  r.type('lunch at one?');
  await r.send();
  r.type('mail@jenny.org');
  await r.send();
  r.type('is @jennyx here');
  await r.send();
  assert.deepEqual(r.ops().map((call) => [call.operation, call.params]), [
    ['team.project.ask_jenny', { team_id: TEAM, project_id: PROJECT, session_id: SESSION, prompt: 'please @Jenny summarise' }],
    ['team.project.message.post', { team_id: TEAM, project_id: PROJECT, session_id: SESSION, text: 'lunch at one?' }],
    ['team.project.message.post', { team_id: TEAM, project_id: PROJECT, session_id: SESSION, text: 'mail@jenny.org' }],
    ['team.project.message.post', { team_id: TEAM, project_id: PROJECT, session_id: SESSION, text: 'is @jennyx here' }],
  ]);
  assert.equal(r.q('[data-role="field"] .inv-text-field-control').value, '');
});

test('in a channel the text goes as typed, and in a direct message @Jenny is plain text', async () => {
  const channel = await mountRoom(CHANNEL_ROOM);
  channel.type('ask @Jenny please');
  await channel.send();
  assert.deepEqual(channel.ops().map((call) => [call.operation, call.params]), [['team.channel.post', { team_id: TEAM, channel_id: CHAN_TEAM, text: 'ask @Jenny please' }]]);
  const dm = await mountRoom(DM_ROOM);
  dm.type('@Jenny hi');
  await dm.send();
  assert.deepEqual(dm.ops().map((call) => [call.operation, call.params]), [['team.channel.post', { team_id: TEAM, channel_id: CHAN_DM, text: '@Jenny hi' }]]);
});

test('the message field says exactly what it is for and nothing else is added beside it', async () => {
  const placeholder = (r) => r.q('[data-role="field"] .inv-text-field-control').placeholder;
  const project = await mountRoom(PROJECT_ROOM);
  assert.equal(placeholder(project), 'Message the project, or @Jenny');
  assert.equal(placeholder(await mountRoom(CHANNEL_ROOM)), 'Message #team, or @Jenny');
  assert.equal(placeholder(await mountRoom(DM_ROOM)), 'Message Ana');
  const composer = project.q('[data-role="composer"]');
  const copy = composer.cloneNode(true);
  for (const node of copy.querySelectorAll('.rp-round')) node.remove();
  assert.equal(copy.textContent.trim(), '');
  assert.equal(composer.querySelectorAll('.inv-text-field-label, .inv-text-field-hint, small, ul, [role="listbox"]').length, 0);
});

test('a reader sees no message field and is told so; the server still decides for a writer', async () => {
  const reader = await mountRoom(PROJECT_ROOM, { handlers: { 'team.project.conversation.snapshot': () => snapshot({ role: 'reader' }) } });
  assert.equal(reader.q('.inv-text-field-control'), null);
  assert.equal(reader.q('[data-role="reader"]').textContent, 'You can read this project.');
  const channel = await mountRoom({ ...CHANNEL_ROOM, can_write: false });
  assert.equal(channel.q('.inv-text-field-control'), null);
  assert.equal(channel.q('[data-role="reader"]').textContent, 'You can read this channel.');
  const refused = await mountRoom(PROJECT_ROOM, { handlers: { 'team.project.message.post': () => { throw Object.assign(new Error('x'), { reason: 'desktop_only', detail: 'team_read_only' }); } } });
  refused.type('hello');
  await refused.send();
  assert.match(refused.q('[data-role="field-error"]').textContent, /\S/);
  assert.equal(refused.q('[data-role="field"] .inv-text-field-control').value, 'hello');
});

test('Jenny replies in a channel say who asked and whose PC served', async () => {
  const r = await mountRoom(CHANNEL_ROOM);
  const rows = r.all('[data-role="msg"]');
  assert.equal(rows[0].querySelector('.rp-tmsg__who').textContent, 'Ana');
  assert.equal(rows[0].textContent.includes('lunch at one?'), true);
  assert.match(rows[1].textContent, /asked by Ana · served by Bob’s PC/);
});

test('R5.2 review: "Jenny is working" in a channel does not outlive a resync, since a missed done frame is never replayed', async () => {
  const r = await mountRoom(CHANNEL_ROOM);
  const working = () => r.all('span').some((node) => node.textContent === 'Jenny is working');
  r.view.onEvent({ type: 'team_jenny', session_id: '', data: { team_id: TEAM, channel_id: CHANNEL_ROOM.channel_id, state: 'writing' } });
  assert.equal(working(), true);
  r.view.onEvent({ type: 'resync_required', session_id: '', data: { reason: 'reconnected' } });
  await new Promise((resolve) => { setTimeout(resolve, 10); });
  assert.equal(working(), false);
});

test('Next up is one quiet line, only while the queue is not empty', async () => {
  const none = await mountRoom(PROJECT_ROOM);
  assert.equal(none.q('[data-role="next-up"]'), null);
  const one = await mountRoom(PROJECT_ROOM, { handlers: { 'team.project.conversation.snapshot': () => snapshot({ queue: [{ queue_id: 'q_1', asked_by: 'Ana', position: 1, mine: false }] }) } });
  assert.equal(one.q('[data-role="next-up"]').textContent, 'Next up: 1 question waiting for Jenny');
  const two = await mountRoom(PROJECT_ROOM, { handlers: { 'team.project.conversation.snapshot': () => snapshot({ queue: [{ queue_id: 'q_1' }, { queue_id: 'q_2' }] }) } });
  assert.equal(two.q('[data-role="next-up"]').textContent, 'Next up: 2 questions waiting for Jenny');
});

test('a closed conversation says so and the page reads again on a hint for this conversation only', async () => {
  const r = await mountRoom(PROJECT_ROOM);
  const reads = () => r.calls.filter((call) => call.operation === 'team.project.conversation.snapshot').length;
  const before = reads();
  r.view.onEvent({ type: 'team_conversation', session_id: 'sess_other', data: { team_id: TEAM, session_id: 'sess_other' } });
  await settle();
  assert.equal(reads(), before);
  r.view.onEvent({ type: 'team_conversation', session_id: SESSION, data: { team_id: TEAM, session_id: SESSION } });
  await settle();
  assert.equal(reads(), before + 1);
  r.view.onEvent({ type: 'team_conversation_closed', session_id: SESSION, data: { team_id: TEAM, session_id: SESSION } });
  assert.match(r.q('[data-role="closed"]').textContent, /closed/);
});

test('a pushed channel message is appended once', async () => {
  const r = await mountRoom(CHANNEL_ROOM);
  const push = { message_id: `msg_${'0'.repeat(25)}9`, seq: 9, author_name: 'Ana', text: 'pushed', at: '' };
  const event = { type: 'team_messages', session_id: '', data: { team_id: TEAM, channel_id: CHAN_TEAM, messages: [push], reset: false } };
  r.view.onEvent(event);
  r.view.onEvent(event);
  assert.equal(r.all('[data-role="msg"]').filter((node) => node.textContent.includes('pushed')).length, 1);
});

// ---- the approval tray ----

const approvalRig = (row) => mountRoom(PROJECT_ROOM, { handlers: { 'team.project.conversation.snapshot': () => snapshot({ approvals: [row] }) } });

test('a team approval shows what Jenny wants and who asked, and Allow once sends exactly the ids the row carried', async () => {
  const r = await approvalRig(APPROVAL);
  const tray = r.q('[data-role="approval"]');
  assert.match(tray.textContent, /Write notes\.md/);
  assert.match(tray.textContent, /Asked by Ana · any writer can answer/);
  assert.deepEqual([...tray.querySelectorAll('pre')].map((node) => node.textContent), ['notes.md', 'hello']);
  tray.querySelector('[data-action="allow-once"]').click();
  await settle();
  assert.deepEqual(r.ops().map((call) => [call.operation, call.params]), [['team.project.approval.resolve', {
    team_id: TEAM, session_id: SESSION, stream_id: 'stream_1', approval_id: 'appr_1', decision_revision: 'drev_1', decision: 'approve_once',
    display_digest: 'c'.repeat(64),
  }]]);
  const deny = await approvalRig(APPROVAL);
  deny.q('[data-action="deny"]').click();
  await settle();
  assert.equal(deny.ops()[0].params.decision, 'deny');
  assert.equal(deny.ops()[0].params.display_digest, 'c'.repeat(64), 'the digest of what was shown goes back with either answer');
  assert.equal('guidance' in deny.ops()[0].params, false);
});

test('Second Eyes replaces both buttons, a row nobody here may answer has none, and an unfinished exact text keeps Deny only', async () => {
  const second = await approvalRig({ ...APPROVAL, second_eyes: true, can_answer: false });
  assert.equal(second.q('[data-action="allow-once"]'), null);
  assert.equal(second.q('[data-action="deny"]'), null);
  assert.equal(second.q('[data-role="second-eyes"]').textContent, 'A second person has to answer this one.');
  assert.equal(second.q('[data-role="asked-by"]').textContent, 'Asked by Ana', 'no claim that any writer can answer');
  const reader = await approvalRig({ ...APPROVAL, can_answer: false });
  assert.equal(reader.q('[data-action="allow-once"]'), null);
  assert.equal(reader.q('[data-action="deny"]'), null);
  const cut = await approvalRig({ ...APPROVAL, exact: { ...APPROVAL.exact, complete: false } });
  assert.equal(cut.q('[data-action="allow-once"]').disabled, true);
  assert.equal(cut.q('[data-action="deny"]').disabled, false);
  const bare = await approvalRig({ ...APPROVAL, tool_name: 'run_command', summary: 'npm test', exact: undefined });
  assert.equal(bare.q('[data-action="allow-once"]').disabled, true);
  assert.equal(bare.q('[data-action="deny"]').disabled, false);
});

test('an answer the host calls stale says it was answered on the PC and reads again', async () => {
  const r = await mountRoom(PROJECT_ROOM, {
    handlers: {
      'team.project.conversation.snapshot': () => snapshot({ approvals: [APPROVAL] }),
      'team.project.approval.resolve': () => { throw Object.assign(new Error('stale'), { reason: 'stale_approval' }); },
    },
  });
  const reads = () => r.calls.filter((call) => call.operation === 'team.project.conversation.snapshot').length;
  const before = reads();
  r.q('[data-action="allow-once"]').click();
  await settle();
  assert.match(r.q('[data-role="approval-note"]').textContent, /Answered on your PC\./);
  assert.equal(reads(), before + 1);
});

// ---- Needs you ----

const TEAM_ITEM = { kind: 'team_approval', team_id: TEAM, team_name: 'Crew', project_id: PROJECT, session_id: SESSION, title: 'Plan the launch', count: 2 };

test('a team approval in Needs you names the team, has no buttons and opens the team room', () => {
  const info = describeItem(TEAM_ITEM, jt);
  assert.equal(info.key, `team:${TEAM}:${SESSION}`);
  assert.equal(itemKey(TEAM_ITEM), info.key);
  assert.equal(info.route, 'team-room');
  assert.equal(info.canAnswerInline, false);
  assert.match(info.fact, /2 waiting · Crew/);
  const r = rig({ inbox: [TEAM_ITEM] });
  const tray = createInboxView(r.ctx);
  tray.mount(r.host, {});
  const card = r.q(`[data-item-key="${info.key}"]`);
  assert.ok(card);
  assert.match(card.textContent, /Plan the launch/);
  assert.match(card.textContent, /Crew/);
  assert.equal(card.querySelector('[data-action="allow-once"]'), null);
  card.querySelector('.rp-row').click();
  assert.deepEqual(r.navCalls.at(-1), ['team-room', {
    kind: 'project', team_id: TEAM, project_id: PROJECT, session_id: SESSION, name: 'Plan the launch',
  }]);
});

// ---- the side thread ----

test('a message with replies opens its side thread as its own screen, and Back returns to the same scroll place', async () => {
  const r = await mountRoom(PROJECT_ROOM);
  const link = r.q('[data-action="open-thread"]');
  assert.equal(link.textContent, '2 replies in a side thread ›');
  r.q('[data-role="messages"]').parentNode.scrollTop = 120;
  link.click();
  const [route, params] = r.navCalls.at(-1);
  assert.equal(route, 'team-thread');
  assert.equal(params.backTo.route, 'team-room');
  r.view.unmount();

  const thread = rig();
  const view = createTeamThreadView(thread.ctx);
  view.mount(thread.host, params);
  await settle();
  assert.deepEqual(thread.headers.at(-1), { title: 'Side thread', sub: 'Plan the launch · not sent to Jenny' });
  assert.equal(thread.q('[data-role="field"] .inv-text-field-control').placeholder, 'Reply in the thread');
  assert.deepEqual(thread.calls[0], { operation: 'team.project.thread.read', params: { team_id: TEAM, project_id: PROJECT, session_id: SESSION, root_id: 'm1' } });
  assert.match(thread.q('[data-role="messages"]').textContent, /side talk/);
  thread.type('on it');
  await thread.send();
  assert.deepEqual(thread.ops().map((call) => [call.operation, call.params]), [['team.project.thread.post', {
    team_id: TEAM, project_id: PROJECT, session_id: SESSION, root_id: 'm1', root_kind: 'message', text: 'on it',
  }]]);
  thread.q('[data-action="back-to-conversation"]').click();
  const [backRoute, backParams] = thread.navCalls.at(-1);
  assert.equal(backRoute, 'team-room');
  assert.deepEqual(backParams, params.backTo.params);
  view.unmount();

  const again = rig();
  const room = createTeamRoomView(again.ctx);
  room.mount(again.host, backParams);
  await settle();
  assert.equal(again.q('[data-role="messages"]').parentNode.scrollTop, 120);
});

test('a channel side thread reads and posts through the channel, and is not called private from Jenny', async () => {
  const r = await mountRoom(CHANNEL_ROOM);
  r.q('[data-action="open-thread"]').click();
  const [, params] = r.navCalls.at(-1);
  const thread = rig({ handlers: { 'team.channel.messages': () => ({ messages: [{ message_id: `msg_${'0'.repeat(25)}3`, seq: 3, author_name: 'Bob', text: 'yes', at: '' }], has_more: false }) } });
  const view = createTeamThreadView(thread.ctx);
  view.mount(thread.host, params);
  await settle();
  assert.deepEqual(thread.calls[0].params, { team_id: TEAM, channel_id: CHAN_TEAM, root_id: MSG1 });
  assert.equal(thread.headers.at(-1).sub, 'Team');
  thread.type('thanks');
  await thread.send();
  assert.deepEqual(thread.ops()[0], { operation: 'team.channel.post', params: { team_id: TEAM, channel_id: CHAN_TEAM, text: 'thanks', thread_root_id: MSG1 } });
});

// ---- the shell: the switcher count and the header ----

function appRig({ teams = [TEAM_ROW], make = createApp } = {}) {
  const dom = new JSDOM('<!doctype html><html><body><main id="app"></main></body></html>');
  const handlers = {
    'remote.bootstrap': () => ({ boot_epoch: 'b1', cursor: 1, capabilities: { team: true }, projects: [], models: [], teams_summary: teams }),
    'sessions.list': () => ({ sessions: [] }),
    'inbox.list': () => ({ items: [] }),
    'team.list': () => ({ teams }),
    'team.channels.list': () => CHANNELS,
    'team.projects.list': () => PROJECTS,
    'team.channel.messages': () => channelMessages(),
  };
  let onEvent = null;
  let signedOut = null;
  const calls = [];
  const transport = {
    session: async () => ({ transport: 'loopback_https', capabilities: {} }),
    pair: async () => ({}),
    async command(operation, params) { calls.push({ operation, params }); return (handlers[operation] || (() => ({})))(params); },
    openEvents: (handlers2) => { onEvent = handlers2.onEvent; return { close() {} }; },
    onSignedOut(callback) { signedOut = callback; },
  };
  const store = new Map([[PREF_OPEN_ON, 'team']]);
  const storage = { getItem: (key) => (store.has(key) ? store.get(key) : null), setItem: (key, value) => store.set(key, value), removeItem() {} };
  const app = make({
    document: dom.window.document,
    location: { hash: '', pathname: '/', search: '', hostname: 'pc.test' },
    history: { replaceState() {} },
    navigator: {},
    storage,
    transport,
    views: { team: createTeamView, 'team-room': createTeamRoomView, 'team-thread': createTeamThreadView },
  });
  const q = (selector) => dom.window.document.querySelector(selector);
  return {
    app, q, calls, signOut: () => signedOut(), emit: (type, data = {}) => onEvent({ type, session_id: data.session_id || '', data: { event_type: type, ...data } }),
  };
}

// The places behind the PC-name pill, read from its sheet, which is closed again.
function places(r) {
  if (r.q('.rp-pcpill').hidden) r.q('.rp-col--list [data-action="back"]').click();
  r.q('[data-action="places"]').click();
  const names = [...r.q('.rp-sheet').querySelectorAll('[data-stop]')].map((node) => node.getAttribute('data-stop'));
  r.q('[data-action="sheet-close"]').click();
  return names;
}

test('the pill carries the unread count and follows team_state; the header names the team', async () => {
  const r = appRig();
  await r.app.start();
  await settle();
  assert.equal(r.q('.rp-pcpill .rp-count').textContent, '5');
  assert.equal(r.q('.rp-col--list [data-role="title"]').textContent.trim().startsWith('Crew'), true);
  assert.equal(r.q('.rp-col--list .rp-sub').textContent, 'You can write');
  r.emit('team_state', { teams: [{ ...TEAM_ROW, unread_count: 0 }] });
  assert.equal(r.q('.rp-pcpill .rp-count'), null);
  r.emit('team_state', { teams: [{ ...TEAM_ROW, unread_count: 120 }] });
  assert.equal(r.q('.rp-pcpill .rp-count').textContent, '99');
});

test('a row opens the room, and the room reads the channel', async () => {
  const r = appRig();
  await r.app.start();
  await settle();
  r.q('[data-role="team-row"]').click();
  await settle();
  assert.equal(r.q('.rp-shell').getAttribute('data-detail'), 'open');
  assert.ok(r.calls.some((call) => call.operation === 'team.channel.messages' && call.params.channel_id === CHAN_TEAM));
  assert.equal(r.q('.rp-col--detail [data-role="title"]').textContent, 'Team');
});

test('Team becomes a place when the first team arrives after the page loaded, and goes when the last one leaves', async () => {
  const r = appRig({ teams: [] });
  await r.app.start();
  await settle();
  assert.deepEqual(places(r), ['chats', 'home', 'project-files', 'boards', 'settings']);
  r.emit('team_state', { teams: [TEAM_ROW] });
  assert.deepEqual(places(r), ['chats', 'team', 'home', 'project-files', 'boards', 'settings']);
  assert.equal(r.q('.rp-pcpill .rp-count').textContent, '5');
  r.app.go('team');
  await settle();
  assert.equal(r.q('.rp-pcpill').hidden, true, 'on Team');
  r.emit('team_state', { teams: [] });
  assert.equal(r.q('.rp-pcpill').hidden, false, 'the page leaves a Team that is no longer there');
  assert.deepEqual(places(r), ['chats', 'home', 'project-files', 'boards', 'settings']);
});

test('signing out clears the team scroll memory and drops the state subscription of the signed-in page', async () => {
  const statePath = require.resolve('../../renderer/remote/remote-state');
  const appPath = require.resolve('../../renderer/remote/app');
  const stateModule = require(statePath);
  const original = stateModule.createRemoteState;
  let listeners = 0;
  // A counting store, built before the app module is loaded fresh, so the test can see a listener that is never released.
  stateModule.createRemoteState = (options) => {
    const real = original(options);
    return Object.freeze({
      ...real,
      subscribe: (listener) => { listeners += 1; const off = real.subscribe(listener); return () => { listeners -= 1; off(); }; },
    });
  };
  delete require.cache[appPath];
  try {
    const r = appRig({ make: require(appPath).createApp });
    await r.app.start();
    await settle();
    assert.ok(listeners > 0, 'the shell listens while signed in');
    rememberScroll(`${TEAM}
${SESSION}`, 120);
    r.signOut();
    assert.equal(takeScroll(`${TEAM}
${SESSION}`), null, 'no conversation id stays in memory');
    assert.equal(listeners, 0, 'no state subscription outlives the signed-in page');
  } finally {
    stateModule.createRemoteState = original;
    delete require.cache[appPath];
  }
});

test('Earlier messages in a project chat never sends an empty cursor: it falls back to the oldest loaded message, or sends nothing', async () => {
  const more = { has_more: true };
  const r = await mountRoom(PROJECT_ROOM, { handlers: { 'team.project.conversation.snapshot': () => snapshot(more) } });
  r.q('[data-action="earlier"]').click();
  await settle();
  assert.deepEqual(r.calls.at(-1).params, { team_id: TEAM, session_id: SESSION, before_message_id: 'm1' });
  const noCursor = await mountRoom(PROJECT_ROOM, { handlers: { 'team.project.conversation.snapshot': () => snapshot({ ...more, messages: [{ role: 'user', text: 'no id' }] }) } });
  const before = noCursor.calls.length;
  noCursor.q('[data-action="earlier"]').click();
  await settle();
  assert.equal(noCursor.calls.length, before, 'no request without a valid cursor');
  const given = await mountRoom(PROJECT_ROOM, { handlers: { 'team.project.conversation.snapshot': () => snapshot({ ...more, next_before_message_id: 'm0' }) } });
  given.q('[data-action="earlier"]').click();
  await settle();
  assert.equal(given.calls.at(-1).params.before_message_id, 'm0', 'the server cursor wins when there is one');
});

test('v1.1: Team rooms disable empty Send, render member and Jenny avatars, and add code Copy on Jenny Markdown', async () => {
  const r = await mountRoom(PROJECT_ROOM, {
    handlers: {
      'team.project.conversation.snapshot': () => snapshot({
        messages: [
          msg('m1', 'user', 'check this', { kind: 'team_message', author_name: 'Ana' }),
          msg('m2', 'assistant', '```ts\nconst ok = true;\n```'),
        ],
      }),
    },
  });
  assert.equal(r.q('[data-action="send"]').disabled, true, 'empty Send starts disabled');
  assert.equal(r.q('.rp-avatar').textContent, 'A');
  assert.equal(r.q('.rp-avatar--jenny').textContent, 'J');
  assert.ok(r.q('[data-action="copy-code"]'), 'Jenny fenced code gets Copy button in Team rooms too');
  r.type('ship it');
  assert.equal(r.q('[data-action="send"]').disabled, false);
});
