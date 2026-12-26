'use strict';

// A tapped alert opens what it is about, decided from what the PC says now, and the icon count follows Needs you.
// new-test-file: a new surface (alert routing and the icon count); no existing phone test covers it.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const { createApp } = require('../../renderer/remote/app');
const { readAlert, alertFragment, readFragment } = require('../../renderer/remote/remote-alert-target');

const REMOTE_DIR = path.join(__dirname, '../../renderer/remote');
const settle = () => new Promise((resolve) => { setTimeout(resolve, 15); });

function approval(id) {
  return {
    kind: 'approval', approval_id: id, session_id: 'sess_1', stream_id: 'st', call_id: id, tool_name: 'run_command', session_title: 'Taxes', summary: 'ls',
  };
}

function stubView(name) {
  return () => ({
    mount(host, params) {
      const node = host.ownerDocument.createElement('p');
      node.setAttribute('data-screen', name);
      node.setAttribute('data-params', JSON.stringify(params || {}));
      host.appendChild(node);
    },
    unmount() {},
  });
}

function world({ hash = '', inbox = [], signedIn = true, teams = [], badge = true, snapshot = async () => ({}) } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="app"></div></body>', { url: 'http://localhost/' });
  const doc = dom.window.document;
  const location = { hash, pathname: '/', search: '', hostname: 'pc' };
  const replaced = [];
  const history = { state: null, replaceState: (state, _title, url) => { replaced.push(url); location.hash = ''; } };
  const w = { inbox, badges: [], calls: [], closed: [], failInbox: false };
  const messages = new Set();
  const notifications = [{ tag: 'jenny-waiting' }, { tag: 'jenny-waiting-team' }, { tag: 'jenny-finished' }]
    .map((item) => ({ ...item, close: () => w.closed.push(item.tag) }));
  const serviceWorker = {
    addEventListener: (_type, listener) => messages.add(listener),
    removeEventListener: (_type, listener) => messages.delete(listener),
    getRegistration: async () => ({ getNotifications: async () => notifications }),
  };
  const transport = {
    session: async () => { if (!signedIn) throw Object.assign(new Error('x'), { reason: 'unauthorized' }); return { transport: 'loopback_https' }; },
    pair: async () => ({}),
    command: async (operation, params) => {
      w.calls.push(operation);
      if (operation === 'remote.bootstrap') return { projects: [], teams_summary: teams, capabilities: {} };
      if (operation === 'sessions.list') return { sessions: [], next_cursor: null };
      if (operation === 'inbox.list') { if (w.failInbox) throw new Error('down'); return { items: w.inbox }; }
      if (operation === 'sessions.snapshot') return snapshot(params);
      return {};
    },
    openEvents: ({ onEvent }) => { w.event = onEvent; return { close() {}, wake() {} }; },
    onSignedOut: (listener) => { w.signOut = listener; },
  };
  const names = ['chats', 'settings', 'approval', 'question', 'plan', 'chat', 'team', 'team-room'];
  const app = createApp({
    document: doc,
    location,
    history,
    transport,
    storage: { getItem: () => null, setItem() {}, removeItem() {} },
    navigator: {
      userAgent: 'test',
      serviceWorker,
      ...(badge ? { setAppBadge: async (count) => { w.badges.push(count); }, clearAppBadge: async () => { w.badges.push(0); } } : {}),
    },
    views: Object.fromEntries(names.map((name) => [name, stubView(name)])),
  });
  return Object.assign(w, {
    app, doc, replaced, messages, location,
    screen: () => [...doc.querySelectorAll('[data-screen]')].map((node) => node.getAttribute('data-screen')),
    params: (name) => JSON.parse(doc.querySelector(`[data-screen="${name}"]`).getAttribute('data-params')),
    toast: () => doc.querySelector('[data-role="toast"]')?.textContent || '',
    tap: async (data) => { for (const listener of messages) listener({ data: { type: 'jenny_alert', ...data } }); await settle(); },
  });
}

async function opened(options) {
  const w = world(options);
  await w.app.start();
  await settle();
  return w;
}

test('one waiting item opens that item over Chats', async () => {
  const w = await opened({ inbox: [approval('a1')] });
  w.app.go('settings');
  await w.tap({ event: 'approval_waiting' });
  assert.deepEqual(w.screen(), ['chats', 'approval']);
  assert.deepEqual(w.params('approval'), { key: 'approval:a1' });
});

test('several waiting open Chats, where Needs you is, and none says it was answered', async () => {
  const w = await opened({ inbox: [approval('a1'), approval('a2')] });
  w.app.go('settings');
  await w.tap({ event: 'approval_waiting' });
  assert.deepEqual(w.screen(), ['chats']);
  assert.equal(w.toast(), '');
  w.inbox = [];
  w.app.go('settings');
  await w.tap({ event: 'approval_waiting' });
  assert.deepEqual(w.screen(), ['chats']);
  assert.equal(w.toast(), 'Already answered.');
});

test('the place comes from what the PC says now, not from what the page still shows', async () => {
  const w = await opened({ inbox: [approval('a1')] });
  w.inbox = [];
  await w.tap({ event: 'approval_waiting' });
  assert.deepEqual(w.screen(), ['chats']);
  assert.equal(w.toast(), 'Already answered.');
});

test('a PC that does not answer opens Chats and claims nothing', async () => {
  const w = await opened();
  w.failInbox = true;
  w.app.go('settings');
  await w.tap({ event: 'approval_waiting' });
  assert.deepEqual(w.screen(), ['chats']);
  assert.equal(w.toast(), '');
});

test('a finished run opens its chat; one the phone may not see says so; an unreachable PC still opens it', async () => {
  const w = await opened({
    snapshot: async ({ session_id: id }) => {
      if (id === 'sess_locked') throw Object.assign(new Error('x'), { reason: 'not_found' });
      if (id === 'sess_down') throw Object.assign(new Error('x'), { reason: 'network' });
      return {};
    },
  });
  await w.tap({ event: 'run_finished', session_id: 'sess_1' });
  assert.deepEqual(w.params('chat'), { session_id: 'sess_1' });
  await w.tap({ event: 'run_finished', session_id: 'sess_locked' });
  assert.deepEqual(w.screen(), ['chats']);
  assert.equal(w.toast(), 'That chat is not available on this phone.');
  await w.tap({ event: 'run_finished', session_id: 'sess_down' });
  assert.deepEqual(w.params('chat'), { session_id: 'sess_down' });
});

test('an alert for the chat that is open leaves it as it is', async () => {
  const w = await opened();
  await w.tap({ event: 'run_finished', session_id: 'sess_1' });
  const node = w.doc.querySelector('[data-screen="chat"]');
  await w.tap({ event: 'run_finished', session_id: 'sess_1' });
  assert.equal(w.doc.querySelector('[data-screen="chat"]'), node);
});

test('of two quick taps the later one decides', async () => {
  let release;
  const w = await opened({ snapshot: ({ session_id: id }) => (id === 'sess_slow' ? new Promise((resolve) => { release = resolve; }) : {}) });
  await w.tap({ event: 'run_finished', session_id: 'sess_slow' });
  await w.tap({ event: 'run_finished', session_id: 'sess_2' });
  release({});
  await settle();
  assert.deepEqual(w.params('chat'), { session_id: 'sess_2' });
});

test('a mention opens Team, or Chats on a PC with no team', async () => {
  const w = await opened({ teams: [{ team_id: 't', name: 'T', unread_count: 1 }] });
  await w.tap({ event: 'team_mention' });
  assert.deepEqual(w.screen(), ['team']);
  const alone = await opened();
  await alone.tap({ event: 'team_mention' });
  assert.deepEqual(alone.screen(), ['chats']);
});

test('a forged, unknown or test message changes nothing', async () => {
  const w = await opened({ inbox: [approval('a1')] });
  w.app.go('settings');
  await w.tap({ event: 'test' });
  await w.tap({ event: 'delete_everything', session_id: 'sess_1' });
  await w.tap({ event: ['approval_waiting'] });
  for (const listener of w.messages) { listener({ data: null }); listener({ data: 'x' }); listener({ data: { type: 'other', event: 'approval_waiting' } }); }
  await settle();
  assert.deepEqual(w.screen(), ['settings']);
});

test('an alert that opened the page is followed after sign-in, and its address is cleared first', async () => {
  const w = await opened({ hash: '#alert=run_finished:sess_1' });
  assert.deepEqual(w.replaced, ['/']);
  assert.deepEqual(w.params('chat'), { session_id: 'sess_1' });
  const broken = await opened({ hash: '#alert=%%%:x' });
  assert.deepEqual(broken.replaced, ['/']);
  assert.deepEqual(broken.screen(), ['chats']);
});

test('a phone that is not signed in shows pairing and forgets the alert', async () => {
  const w = await opened({ hash: '#alert=run_finished:sess_1', signedIn: false });
  assert.deepEqual(w.replaced, ['/']);
  assert.deepEqual(w.screen(), []);
  assert.equal(w.calls.includes('sessions.snapshot'), false);
  assert.equal(w.badges.at(-1), 0);
});

test('the icon count follows Needs you, and at zero the waiting alerts are taken away', async () => {
  const w = await opened({ inbox: [approval('a1'), approval('a2')] });
  assert.equal(w.badges.at(-1), 2);
  assert.deepEqual(w.closed, []);
  w.app.state.set({ inbox: [] });
  await settle();
  assert.equal(w.badges.at(-1), 0);
  assert.deepEqual(w.closed, ['jenny-waiting', 'jenny-waiting-team']);
  const told = w.badges.length;
  w.app.state.set({ notice: '' });
  assert.equal(w.badges.length, told, 'the same number is not set again');
  w.app.state.set({ inbox: [approval('a1')] });
  w.signOut();
  assert.equal(w.badges.at(-1), 0);
});

test('a browser without an icon count works the same', async () => {
  const w = await opened({ inbox: [approval('a1')], badge: false });
  await w.tap({ event: 'approval_waiting' });
  assert.deepEqual(w.screen(), ['chats', 'approval']);
  assert.deepEqual(w.badges, []);
});

test('only a finished run names a chat, and only by an id', () => {
  assert.deepEqual(readAlert({ event: 'run_finished', session_id: 'sess_1' }), { event: 'run_finished', session_id: 'sess_1' });
  assert.deepEqual(readAlert({ event: 'approval_waiting', session_id: 'sess_1' }), { event: 'approval_waiting', session_id: '' });
  for (const bad of ['', '../x', '<img>', 'a'.repeat(200), 5, null, 'a b']) assert.equal(readAlert({ event: 'run_finished', session_id: bad }).session_id, '');
  for (const bad of [null, 'x', {}, { event: 'toString' }, { event: 1 }]) assert.equal(readAlert(bad), null);
  for (const id of ['sess_1', 'a:b/c@d.e']) {
    const alert = { event: 'run_finished', session_id: id };
    assert.deepEqual(readFragment(alertFragment(alert)), alert);
  }
  assert.equal(readFragment('#pair=x'), null);
});

function worker(windows = []) {
  const listeners = new Map();
  const seen = { shown: [], badges: [], opened: [] };
  const scope = {
    addEventListener: (type, handler) => listeners.set(type, handler),
    skipWaiting() {},
    navigator: { setAppBadge: async (count) => { seen.badges.push(count); } },
    clients: { claim: async () => {}, matchAll: async () => windows, openWindow: async (url) => { seen.opened.push(url); } },
    registration: { showNotification: async (title, options) => { seen.shown.push({ title, ...options }); } },
  };
  const load = (request) => require(path.join(REMOTE_DIR, request));
  vm.runInNewContext(fs.readFileSync(path.join(REMOTE_DIR, 'sw.js'), 'utf8'), { ...scope, self: scope, require: load, module: { exports: {} } });
  const fire = async (type, event) => {
    const waits = [];
    listeners.get(type)({ ...event, waitUntil: (promise) => waits.push(promise) });
    await Promise.all(waits);
  };
  return { ...seen, fire, push: (payload) => fire('push', { data: { json: () => payload } }) };
}

test('the worker keeps the kind and the chat with the alert, and hands them to the open page or a new one', async () => {
  const posted = [];
  const focused = [];
  const page = { focus: async () => { focused.push(1); }, postMessage: (message) => posted.push(message) };
  const closed = worker();
  await closed.push({ event: 'run_finished', count: 1, surface: 'personal', session_id: 'sess_1' });
  const { data } = closed.shown[0];
  assert.deepEqual({ ...data }, { event: 'run_finished', session_id: 'sess_1' });
  assert.doesNotMatch(`${closed.shown[0].title} ${closed.shown[0].body}`, /sess_1/, 'the words name no chat');
  await closed.fire('notificationclick', { notification: { data, close() {} } });
  assert.deepEqual(closed.opened, ['/#alert=run_finished:sess_1']);
  const open = worker([page]);
  await open.fire('notificationclick', { notification: { data, close() {} } });
  assert.deepEqual(posted.map((message) => ({ ...message })), [{ type: 'jenny_alert', event: 'run_finished', session_id: 'sess_1' }]);
  assert.equal(focused.length, 1);
  assert.deepEqual(open.opened, []);
  await open.fire('notificationclick', { notification: { close() {} } });
  assert.equal(posted.length, 1, 'an alert with nothing to say only brings the page forward');
  assert.equal(focused.length, 2);
});

test('an arriving waiting alert sets the icon count, and nothing else does', async () => {
  const w = worker();
  await w.push({ event: 'approval_waiting', count: 1, waiting: 3, surface: 'team' });
  await w.push({ event: 'approval_waiting', count: 1 });
  await w.push({ event: 'approval_waiting', count: 1, waiting: '9' });
  await w.push({ event: 'run_finished', count: 1, waiting: 7 });
  assert.deepEqual(w.badges, [3]);
  assert.equal(w.shown.length, 4);
});
