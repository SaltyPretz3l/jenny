'use strict';

// A mounted Team room or side thread on the phone page for the draft, write-state and IME tests: fixtures, a transport
// whose handlers may hold a promise open, and small helpers that type, press keys and swap the team row.
const { JSDOM } = require('jsdom');

const { createRemoteState } = require('../../../renderer/remote/remote-state');
const { jt } = require('../../../renderer/remote/remote-i18n');
const { createTeamRoomView } = require('../../../renderer/remote/views/team-room-view');
const { createTeamThreadView } = require('../../../renderer/remote/views/team-thread-view');

const TEAM = 'team_crew';
const TEAM_B = 'team_two';
const PROJECT = 'project_p1';
const SESSION = 'sess_one';
const CHAN_TEAM = 'chan_team';
const CHAN_DM = `chan_dm_${'a'.repeat(64)}`;
const MSG1 = `msg_${'0'.repeat(25)}1`;
const settle = () => new Promise((resolve) => { setTimeout(resolve, 5); });

const TEAM_ROW = { team_id: TEAM, name: 'Crew', state: 'online', role: 'member', can_write: true };
const TEAM_ROW_B = { team_id: TEAM_B, name: 'Family', state: 'online', role: 'member', can_write: true };
const READ_ROW = { ...TEAM_ROW, role: 'reader', can_write: false };

const CHANNEL_ROOM = { kind: 'channel', channel_kind: 'team', team_id: TEAM, channel_id: CHAN_TEAM, name: 'Team', can_write: true };
const DM_ROOM = { kind: 'dm', team_id: TEAM, channel_id: CHAN_DM, name: 'Ana', can_write: true };
const PROJECT_ROOM = { kind: 'project', team_id: TEAM, project_id: PROJECT, session_id: SESSION, name: 'Plan the launch', can_write: true };

const msg = (id, role, text, extra = {}) => ({ message_id: id, role, created_at: '2026-12-09T10:00:00Z', text, ...extra });
function snapshot(extra = {}) {
  return {
    session: { session_id: SESSION, project_id: PROJECT, title: 'Plan the launch' },
    role: 'writer',
    messages: [msg('m1', 'user', 'hello team', { kind: 'team_message', author_name: 'Ana', reply_count: 2 })],
    has_more: false,
    active_turn: { running: false },
    queue: [],
    threads: [{ root_id: 'm1', root_kind: 'message', reply_count: 2 }],
    approvals: [],
    ...extra,
  };
}
const channelMessages = () => ({
  messages: [{ message_id: MSG1, seq: 1, author_name: 'Ana', text: 'lunch at one?', at: '2026-12-09T10:00:00Z', reply_count: 1 }],
  has_more: false,
});

// A promise a test resolves or rejects by hand. `gate()` hands out one per call, in order.
function deferred() {
  const out = {};
  out.promise = new Promise((resolve, reject) => { out.resolve = resolve; out.reject = reject; });
  return out;
}

function rig({ handlers = {}, teams = [TEAM_ROW] } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="host"></div></body>');
  const state = createRemoteState({ storage: { getItem: () => null, setItem() {}, removeItem() {} } });
  state.set({ phase: 'ready', connection: 'open', teams, bootstrap: { capabilities: { team: true }, teams_summary: teams } });
  const calls = [];
  const defaults = {
    'team.project.conversation.snapshot': () => snapshot(),
    'team.channel.messages': () => channelMessages(),
    'team.project.thread.read': () => ({ thread: { root_id: 'm1', root_kind: 'message', reply_count: 1, replies: [] } }),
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
  const host = dom.window.document.getElementById('host');
  const q = (selector) => host.querySelector(selector);
  const ops = () => calls.filter((call) => !/(snapshot|channel\.messages|list|thread\.read)$/.test(call.operation));
  return {
    dom, state, host, calls, navCalls, headers, q, ops, ctx: { state, transport, nav, jt },
    control: () => q('[data-role="field"] .inv-text-field-control'),
    type(text) {
      const control = q('[data-role="field"] .inv-text-field-control');
      control.value = text;
      control.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    },
    key(control, init) {
      const event = new dom.window.KeyboardEvent('keydown', {
        key: 'Enter', bubbles: true, cancelable: true, ...init,
      });
      control.dispatchEvent(event);
      return event;
    },
  };
}

async function mountRoom(params, options, view) {
  const r = rig(options);
  r.view = view || createTeamRoomView(r.ctx);
  r.view.mount(r.host, params);
  await settle();
  return r;
}

async function mountThread(params, options) {
  const r = rig(options);
  r.view = createTeamThreadView(r.ctx);
  r.view.mount(r.host, params);
  await settle();
  return r;
}

// The params the room hands to its thread view, as the navigation would carry them.
function threadParamsOf(room) {
  room.q('[data-action="open-thread"]').click();
  return room.navCalls.at(-1)[1];
}

module.exports = {
  TEAM, TEAM_B, PROJECT, SESSION, CHAN_TEAM, CHAN_DM, MSG1, TEAM_ROW, TEAM_ROW_B, READ_ROW, CHANNEL_ROOM, DM_ROOM, PROJECT_ROOM,
  settle, deferred, rig, mountRoom, mountThread, threadParamsOf, snapshot, channelMessages, createTeamRoomView, createTeamThreadView,
};
