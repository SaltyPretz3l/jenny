'use strict';

// The phone's Team rooms and side threads (audit R2, R4-R8): a late success never clears the next draft, an unsent draft
// survives a thread round trip in memory only, an open room follows live write access, a composing keystroke never sends,
// a direct message says the host can read it, and a channel names where the text goes.
// new-test-file: remote-pwa-team.test.js is at 574 lines, and these cases need their own mounted-room rig (helpers/team-room-rig.js).

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  TEAM, TEAM_B, PROJECT, SESSION, CHAN_TEAM, TEAM_ROW, TEAM_ROW_B, READ_ROW, CHANNEL_ROOM, DM_ROOM, PROJECT_ROOM,
  settle, deferred, rig, mountRoom, mountThread, threadParamsOf, snapshot,
} = require('./helpers/team-room-rig');
const { createTeamView } = require('../../renderer/remote/views/team-view');
const { clearScrollMemory } = require('../../renderer/remote/views/team-room-view');

test.beforeEach(() => { clearScrollMemory(); });

const SURFACES = [
  { name: 'channel', params: CHANNEL_ROOM, roomPost: 'team.channel.post', threadPost: 'team.channel.post' },
  { name: 'direct message', params: DM_ROOM, roomPost: 'team.channel.post', threadPost: 'team.channel.post' },
  { name: 'project chat', params: PROJECT_ROOM, roomPost: 'team.project.message.post', threadPost: 'team.project.thread.post' },
];
const LEVELS = ['room', 'thread'];

// A mounted room, or the side thread the same room opens, with the post command answered by `handler`.
async function mountSurface(surface, level, handler) {
  const post = level === 'room' ? surface.roomPost : surface.threadPost;
  const options = { handlers: handler ? { [post]: handler } : {} };
  if (level === 'room') return mountRoom(surface.params, options);
  const params = threadParamsOf(await mountRoom(surface.params));
  return mountThread(params, options);
}
const submit = async (r) => { r.q('[data-action="send"]').click(); await settle(); };

// ---- R4: a late success clears only the draft that was sent ----

for (const level of LEVELS) {
  for (const surface of SURFACES) {
    test(`R4: in a ${surface.name} ${level}, a late success keeps the text typed after Send`, async () => {
      const gate = deferred();
      const r = await mountSurface(surface, level, () => gate.promise);
      r.type('first');
      await submit(r);
      assert.equal(r.ops().length, 1, 'only the first post was requested');
      r.type('next');
      gate.resolve({});
      await settle();
      assert.equal(r.control().value, 'next');
    });

    test(`R4: in a ${surface.name} ${level}, an unchanged draft is cleared, a failed post keeps it, and restored identical text counts as edited`, async () => {
      const ok = await mountSurface(surface, level, () => ({}));
      ok.type('first');
      await submit(ok);
      assert.equal(ok.control().value, '', 'the sent text is cleared');

      const failed = await mountSurface(surface, level, () => { throw Object.assign(new Error('no'), { reason: 'team_unavailable' }); });
      failed.type('first');
      await submit(failed);
      assert.equal(failed.control().value, 'first', 'a failed post keeps the text');
      assert.match(failed.q('[data-role="field-error"]').textContent, /\S/);

      const gate = deferred();
      const same = await mountSurface(surface, level, () => gate.promise);
      same.type('first');
      await submit(same);
      same.type('first and more');
      same.type('first');
      gate.resolve({});
      await settle();
      assert.equal(same.control().value, 'first', 'typing and restoring the same text is a new revision, so it stays');
    });
  }
}

test('R4: a pending Jenny ask in a project chat keeps the next draft too', async () => {
  const gate = deferred();
  const r = await mountRoom(PROJECT_ROOM, { handlers: { 'team.project.ask_jenny': () => gate.promise } });
  r.type('@Jenny summarise');
  await submit(r);
  assert.equal(r.ops()[0].operation, 'team.project.ask_jenny');
  r.type('and one more thing');
  gate.resolve({});
  await settle();
  assert.equal(r.control().value, 'and one more thing');
});

test('R4: a success that arrives after the view moved to another room never clears that room\'s editor', async () => {
  const gate = deferred();
  const r = await mountRoom(CHANNEL_ROOM, { handlers: { 'team.channel.post': () => gate.promise } });
  r.type('first');
  await submit(r);
  r.view.unmount();
  r.view.mount(r.host, { ...CHANNEL_ROOM, channel_id: 'chan_c_aaaaaaaaaaaaaaaa', channel_kind: 'channel', name: 'Design' });
  await settle();
  r.type('other room');
  gate.resolve({});
  await settle();
  assert.equal(r.control().value, 'other room');
  r.view.unmount();
  r.view.mount(r.host, CHANNEL_ROOM);
  await settle();
  assert.equal(r.control().value, '', 'the room that was sent from has no draft left once the post succeeded');
});

// ---- R5: an unsent draft survives navigation, in memory only ----

test('R5: an unsent room draft comes back after a thread round trip in every kind of room', async () => {
  for (const surface of SURFACES) {
    const room = await mountRoom(surface.params);
    room.type('unfinished');
    const params = threadParamsOf(room);
    room.view.unmount();
    const thread = await mountThread(params);
    assert.equal(thread.control().value, '', `${surface.name}: the thread editor starts empty`);
    thread.q('[data-action="back-to-conversation"]').click();
    const [route, backParams] = thread.navCalls.at(-1);
    assert.equal(route, 'team-room');
    thread.view.unmount();
    const again = await mountRoom(backParams);
    assert.equal(again.control().value, 'unfinished', surface.name);
  }
});

test('R5: an unsent thread reply is kept per thread and is gone once it is sent', async () => {
  const params = threadParamsOf(await mountRoom(CHANNEL_ROOM));
  const first = await mountThread(params);
  first.type('half a reply');
  first.view.unmount();
  const second = await mountThread(params);
  assert.equal(second.control().value, 'half a reply');
  await submit(second);
  second.view.unmount();
  const third = await mountThread(params);
  assert.equal(third.control().value, '', 'a sent reply is not restored');
});

test('R5: the same room name in two teams never shares a draft', async () => {
  const teams = [TEAM_ROW, TEAM_ROW_B];
  const a = await mountRoom(CHANNEL_ROOM, { teams });
  a.type('for Crew');
  a.view.unmount();
  const b = await mountRoom({ ...CHANNEL_ROOM, team_id: TEAM_B }, { teams });
  assert.equal(b.control().value, '');
  b.type('for Family');
  b.view.unmount();
  const again = await mountRoom(CHANNEL_ROOM, { teams });
  assert.equal(again.control().value, 'for Crew');
  const family = await mountRoom({ ...CHANNEL_ROOM, team_id: TEAM_B }, { teams });
  assert.equal(family.control().value, 'for Family');
});

test('R5: a failed send keeps the draft across navigation', async () => {
  const r = await mountRoom(DM_ROOM, { handlers: { 'team.channel.post': () => { throw Object.assign(new Error('x'), { reason: 'team_unavailable' }); } } });
  r.type('still mine');
  await submit(r);
  r.view.unmount();
  assert.equal((await mountRoom(DM_ROOM)).control().value, 'still mine');
});

test('R5: signing out empties every draft, even when the open room unmounts after the memory is cleared', async () => {
  const kept = await mountRoom(CHANNEL_ROOM);
  kept.type('before sign-out');
  kept.view.unmount();
  const open = await mountRoom(DM_ROOM);
  open.type('typed when the pairing ended');
  // The page empties its memory and then unmounts the open screen, as its teardown does.
  clearScrollMemory();
  open.view.unmount();
  assert.equal((await mountRoom(CHANNEL_ROOM)).control().value, '');
  assert.equal((await mountRoom(DM_ROOM)).control().value, '');
});

test('R5: drafts of a team the device can no longer reach are dropped, whether or not a room is open', async () => {
  const both = [TEAM_ROW, TEAM_ROW_B];
  const family = await mountRoom({ ...CHANNEL_ROOM, team_id: TEAM_B }, { teams: both });
  family.type('family draft');
  family.view.unmount();
  const closed = await mountRoom(CHANNEL_ROOM, { teams: both });
  closed.type('draft one');
  closed.view.unmount();
  const open = await mountRoom(DM_ROOM, { teams: both });
  open.type('draft two');
  open.state.set({ teams: [TEAM_ROW_B] });
  open.view.unmount();
  const back = await mountRoom(CHANNEL_ROOM, { teams: both });
  assert.equal(back.control().value, '', 'the closed room\'s draft went with the team');
  const dm = await mountRoom(DM_ROOM, { teams: both });
  assert.equal(dm.control().value, '', 'so did the open room\'s');
  const kept = await mountRoom({ ...CHANNEL_ROOM, team_id: TEAM_B }, { teams: both });
  assert.equal(kept.control().value, 'family draft', 'a team that is still joined keeps its draft');
});

test('R5: the Team list drops the drafts of a team that is no longer joined', async () => {
  const room = await mountRoom(CHANNEL_ROOM, { teams: [TEAM_ROW, TEAM_ROW_B] });
  room.type('leaving soon');
  room.view.unmount();
  const list = rig({ teams: [TEAM_ROW, TEAM_ROW_B], handlers: { 'team.channels.list': () => ({ channels: [], dms: [] }), 'team.projects.list': () => ({ projects: [], conversations: [] }) } });
  const view = createTeamView(list.ctx);
  view.mount(list.host, {});
  await settle();
  const family = await mountRoom({ ...CHANNEL_ROOM, team_id: TEAM_B }, { teams: [TEAM_ROW, TEAM_ROW_B] });
  family.type('staying');
  family.view.unmount();
  list.state.set({ teams: [TEAM_ROW_B] });
  view.unmount();
  assert.equal((await mountRoom(CHANNEL_ROOM, { teams: [TEAM_ROW, TEAM_ROW_B] })).control().value, '');
  assert.equal((await mountRoom({ ...CHANNEL_ROOM, team_id: TEAM_B }, { teams: [TEAM_ROW, TEAM_ROW_B] })).control().value, 'staying');
});

test('R5: a closed project conversation drops its draft', async () => {
  const other = await mountRoom(DM_ROOM);
  other.type('another room');
  other.view.unmount();
  const r = await mountRoom(PROJECT_ROOM);
  r.type('too late');
  r.view.onEvent({ type: 'team_conversation_closed', session_id: SESSION, data: { team_id: TEAM, session_id: SESSION } });
  r.view.unmount();
  assert.equal((await mountRoom(PROJECT_ROOM)).control().value, '');
  assert.equal((await mountRoom(DM_ROOM)).control().value, 'another room');
});

test('R5: only the twenty most recently used drafts are kept', async () => {
  for (let index = 0; index < 25; index += 1) {
    const r = await mountRoom({ ...CHANNEL_ROOM, channel_id: `chan_c_${String(index).padStart(16, 'a')}`, channel_kind: 'channel', name: `c${index}` });
    r.type(`draft ${index}`);
    r.view.unmount();
  }
  const value = async (index) => (await mountRoom({ ...CHANNEL_ROOM, channel_id: `chan_c_${String(index).padStart(16, 'a')}`, channel_kind: 'channel', name: `c${index}` })).control().value;
  assert.equal(await value(4), '', 'the oldest five are gone');
  assert.equal(await value(24), 'draft 24');
  assert.equal(await value(5), 'draft 5', 'the twentieth most recent is still there');
});

// ---- R6: an open room follows live write access ----

test('R6: a writable channel or direct message turns into the reader line when the team says can_write false, and back', async () => {
  for (const params of [CHANNEL_ROOM, DM_ROOM]) {
    const r = await mountRoom(params);
    const control = r.control();
    const send = r.q('[data-action="send"]');
    r.type('hello');
    r.state.set({ teams: [READ_ROW] });
    assert.equal(r.control(), null, `${params.kind}: no editor for a reader`);
    assert.match(r.q('[data-role="reader"]').textContent, /You can read this (channel|conversation)\./);
    assert.equal(control.disabled, true);
    assert.equal(send.disabled, true);
    send.click();
    r.key(control, { ctrlKey: true });
    r.key(control, { metaKey: true });
    await settle();
    assert.equal(r.ops().length, 0, 'no click or key dispatches a post');
    r.state.set({ teams: [TEAM_ROW] });
    assert.equal(r.q('[data-role="reader"]'), null);
    assert.equal(r.control().disabled, false);
    await submit(r);
    assert.equal(r.ops().length, 1, 'write access came back');
  }
});

test('R6: a project chat follows the team row and the project role from its next read', async () => {
  let role = 'writer';
  const r = await mountRoom(PROJECT_ROOM, { handlers: { 'team.project.conversation.snapshot': () => snapshot({ role }) } });
  r.state.set({ teams: [READ_ROW] });
  assert.equal(r.control(), null);
  assert.equal(r.q('[data-role="reader"]').textContent, 'You can read this project.');
  r.state.set({ teams: [TEAM_ROW] });
  assert.ok(r.control());
  role = 'reader';
  r.view.onEvent({ type: 'team_conversation', session_id: SESSION, data: { team_id: TEAM, session_id: SESSION } });
  await settle();
  assert.equal(r.control(), null, 'the project role from the next read is a reader too');
});

test('R6: a room opened read-only while the team was read-only becomes writable when the team says so', async () => {
  const r = await mountRoom({ ...CHANNEL_ROOM, can_write: false }, { teams: [READ_ROW] });
  assert.equal(r.control(), null);
  r.state.set({ teams: [TEAM_ROW] });
  assert.ok(r.control());
});

test('R6: an open side thread follows live write access the same way', async () => {
  for (const surface of SURFACES) {
    const params = threadParamsOf(await mountRoom(surface.params));
    const r = await mountThread(params);
    const control = r.control();
    const send = r.q('[data-action="send"]');
    r.type('hello');
    r.state.set({ teams: [READ_ROW] });
    assert.equal(r.control(), null, surface.name);
    assert.ok(r.q('[data-role="reader"]'));
    send.click();
    r.key(control, { ctrlKey: true });
    await settle();
    assert.equal(r.ops().length, 0, `${surface.name}: nothing is dispatched`);
    r.state.set({ teams: [TEAM_ROW] });
    assert.ok(r.control(), 'the reply field is back');
    await submit(r);
    assert.equal(r.ops().length, 1);
  }
});

// ---- R7: a composing keystroke never sends ----

for (const level of LEVELS) {
  for (const surface of SURFACES) {
    test(`R7: in a ${surface.name} ${level}, Ctrl/Cmd+Enter during composition sends nothing and a deliberate one sends once`, async () => {
      const r = await mountSurface(surface, level);
      r.type('unfinished');
      const control = r.control();
      const composing = r.key(control, { ctrlKey: true, isComposing: true });
      r.key(control, { metaKey: true, keyCode: 229 });
      r.key(control, { key: 'Enter', ctrlKey: true, isComposing: true });
      await settle();
      assert.equal(r.ops().length, 0, 'nothing is sent while composing');
      assert.equal(composing.defaultPrevented, false, 'the composition is left to the IME');
      const deliberate = r.key(control, { metaKey: true });
      await settle();
      assert.equal(deliberate.defaultPrevented, true);
      assert.equal(r.ops().length, 1, 'one send after the composition ended');
    });
  }
}

// ---- R2: a direct message says the host can read it ----

const HOST_NOTE = 'The team’s host can read direct messages.';

test('R2: a direct message shows the host-visibility line from a cold open, after typing, in its thread and on return', async () => {
  const cold = await mountRoom(DM_ROOM);
  assert.equal(cold.q('[data-role="dm-host-note"]').textContent, HOST_NOTE);
  cold.type('hello Ana');
  assert.equal(cold.q('[data-role="dm-host-note"]').textContent, HOST_NOTE, 'still there after typing');
  assert.equal(cold.control().placeholder, 'Message Ana', 'the line is not the placeholder');
  const params = threadParamsOf(cold);
  cold.view.unmount();
  const thread = await mountThread(params);
  assert.equal(thread.q('[data-role="dm-host-note"]').textContent, HOST_NOTE);
  thread.q('[data-action="back-to-conversation"]').click();
  thread.view.unmount();
  const back = await mountRoom(thread.navCalls.at(-1)[1]);
  assert.equal(back.q('[data-role="dm-host-note"]').textContent, HOST_NOTE);
});

test('R2: a channel or a project chat carries no direct-message line', async () => {
  assert.equal((await mountRoom(CHANNEL_ROOM)).q('[data-role="dm-host-note"]'), null);
  assert.equal((await mountRoom(PROJECT_ROOM)).q('[data-role="dm-host-note"]'), null);
  assert.equal((await mountThread(threadParamsOf(await mountRoom(CHANNEL_ROOM)))).q('[data-role="dm-host-note"]'), null);
});

// ---- R8: a channel names where the text goes ----

test('R8: the team channel says it is for everyone, and the team stays named in the header after typing', async () => {
  const r = await mountRoom(CHANNEL_ROOM);
  assert.equal(r.control().placeholder, 'Message #team, or @Jenny');
  assert.deepEqual(r.headers.at(-1), { title: 'Team', sub: 'Crew · everyone' });
  r.type('hello');
  assert.equal(r.headers.at(-1).sub, 'Crew · everyone');
});

test('R8: a project channel names the project, a custom channel names itself, and a project chat keeps its words', async () => {
  const project = await mountRoom({ kind: 'channel', channel_kind: 'project', team_id: TEAM, channel_id: `chan_project_${PROJECT}`, name: 'Apollo', can_write: true });
  assert.equal(project.control().placeholder, 'Message Apollo, or @Jenny');
  assert.deepEqual(project.headers.at(-1), { title: 'Apollo', sub: 'Crew · project members' });
  const custom = await mountRoom({ kind: 'channel', channel_kind: 'channel', team_id: TEAM, channel_id: 'chan_c_aaaaaaaaaaaaaaaa', name: 'Design', can_write: true });
  assert.equal(custom.control().placeholder, 'Message #Design, or @Jenny');
  assert.equal(custom.headers.at(-1).sub, 'Crew');
  const chat = await mountRoom(PROJECT_ROOM);
  assert.equal(chat.control().placeholder, 'Message the project, or @Jenny');
  const dm = await mountRoom(DM_ROOM);
  assert.equal(dm.control().placeholder, 'Message Ana');
  assert.equal(dm.headers.at(-1).sub, 'Crew');
});

test('R8: the Team list hands each channel row its kind so the room can name it', async () => {
  const list = rig({
    handlers: {
      'team.channels.list': () => ({
        channels: [
          { channel_id: CHAN_TEAM, kind: 'team', name: 'Team', unread: 0 },
          { channel_id: `chan_project_${PROJECT}`, kind: 'project', name: 'Apollo', unread: 0, project_id: PROJECT },
        ],
        dms: [],
      }),
      'team.projects.list': () => ({ projects: [], conversations: [] }),
    },
  });
  const view = createTeamView(list.ctx);
  view.mount(list.host, {});
  await settle();
  for (const row of list.host.querySelectorAll('[data-role="team-row"]')) row.click();
  assert.deepEqual(list.navCalls.map(([, params]) => params.channel_kind), ['team', 'project']);
});

test('JB-039: leaving a room twice while its send is in flight still keeps the text if that send fails', async () => {
  const gate = deferred();
  const r = await mountRoom(DM_ROOM, { handlers: { 'team.channel.post': () => gate.promise } });
  r.type('keep me');
  await submit(r);
  r.view.unmount();
  r.view.mount(r.host, DM_ROOM);
  await settle();
  assert.equal(r.control().value, '', 'the text is on its way, so the field waits empty');
  r.view.unmount();
  gate.reject(Object.assign(new Error('x'), { reason: 'team_unavailable' }));
  await settle();
  r.view.mount(r.host, DM_ROOM);
  await settle();
  assert.equal(r.control().value, 'keep me');
});
