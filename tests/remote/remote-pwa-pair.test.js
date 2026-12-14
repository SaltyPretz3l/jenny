'use strict';

// The phone page's boot, pairing screen and shell (row 229, phone C2 to C4, C9/C10 header badge).
// new-test-file: the phone page is a new renderer surface with no earlier test file.

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const { createApp } = require('../../renderer/remote/app');
const { deviceLabelFor, pairErrorMessage } = require('../../renderer/remote/views/pair-view');
const {
  createRemoteState, openingStop, applyAppearance, PREF_OPEN_ON, PREF_LAST_STOP, PREF_THEME, PREF_TEXT_SIZE,
} = require('../../renderer/remote/remote-state');
const { jt } = require('../../renderer/remote/remote-i18n');

const API = '/api/remote/v1';
const TOKEN = 'a'.repeat(43);

class FakeEventSource {
  constructor(url) { this.url = url; this.readyState = 0; this.listeners = new Map(); FakeEventSource.last = this; }

  addEventListener(type, fn) { this.listeners.set(type, fn); }

  close() { this.readyState = 2; }

  open() { this.readyState = 1; this.onopen?.({}); }

  frame(data, id = 'boot1:1') { this.listeners.get('jenny')({ data: JSON.stringify(data), lastEventId: id }); }

  fail(readyState) { this.readyState = readyState; this.onerror?.({}); }
}

function reply(status, body) { return { ok: status < 300, status, headers: { get: () => null }, json: async () => body }; }

function memoryStorage(seed = {}) {
  const data = new Map(Object.entries(seed));
  const writes = [];
  return {
    writes,
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => { writes.push(key); data.set(key, String(value)); },
    removeItem: (key) => { writes.push(key); data.delete(key); },
  };
}

function settle() { return new Promise((resolve) => { setTimeout(resolve, 5); }); }

function world({
  authed = true, hash = '', transport = 'loopback_https', commands = {}, pairAnswer = null, storageSeed = {}, userAgent = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)',
} = {}) {
  const dom = new JSDOM('<!doctype html><html><body><main id="app"></main></body></html>');
  const order = [];
  const calls = [];
  const location = { hash, pathname: '/', search: '', hostname: 'pc.tail1234.ts.net' };
  const history = { replaceState(...args) { order.push('replaceState'); calls.push({ replaceState: args }); location.hash = ''; } };
  const sessionBody = {
    ok: true,
    csrf_token: 'csrf',
    device: { device_id: 'rdev_AAAAAAAAAAAAAAAA', label: 'iPhone' },
    boot_epoch: 'boot1',
    capabilities: { transport, secure_context: transport !== 'lan_http', service_worker: true, web_push: transport !== 'lan_http', live_mic: true },
  };
  const handlers = {
    'remote.bootstrap': () => ({ boot_epoch: 'boot1', cursor: 1, projects: [{ project_id: 'p1', name: 'Tax notes' }], models: [], active_runs: [], inbox_counts: {}, teams_summary: [] }),
    'sessions.list': () => ({ sessions: [], next_cursor: null }),
    'inbox.list': () => ({ items: [] }),
    ...commands,
  };
  const fetchImpl = async (url, init = {}) => {
    order.push('fetch');
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    calls.push({ url, method: init.method || 'GET', body });
    if (url === `${API}/pair`) return pairAnswer ? pairAnswer(body) : reply(200, sessionBody);
    if (url === `${API}/session`) return authed ? reply(200, sessionBody) : reply(401, { ok: false, reason: 'unauthorized' });
    if (url === `${API}/command`) {
      const handler = handlers[body.operation];
      if (!handler) return reply(400, { ok: false, reason: 'invalid_request' });
      try { return reply(200, { ok: true, request_id: body.request_id, data: await handler(body.params) }); } catch (error) { return reply(error.status || 409, { ok: false, reason: error.reason }); }
    }
    return reply(404, { ok: false, reason: 'not_found' });
  };
  const storage = memoryStorage(storageSeed);
  FakeEventSource.last = null;
  const app = createApp({
    document: dom.window.document,
    location,
    history,
    fetchImpl,
    EventSourceImpl: FakeEventSource,
    storage,
    navigator: { userAgent },
    env: {},
  });
  const doc = dom.window.document;
  return {
    app, doc, order, calls, storage, location, window: dom.window,
    text: () => doc.getElementById('app').textContent,
    q: (selector) => doc.querySelector(selector),
    all: (selector) => [...doc.querySelectorAll(selector)],
    type(value) {
      const input = doc.querySelector('.inv-text-field-control');
      input.value = value;
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      return input;
    },
  };
}

test('a #pair= fragment leaves the address bar before the first request and is exchanged as a token', async () => {
  const w = world({ hash: `#pair=${TOKEN}` });
  await w.app.start();
  assert.deepEqual(w.order.slice(0, 2), ['replaceState', 'fetch']);
  assert.deepEqual(w.calls[0].replaceState, [null, '', '/']);
  assert.equal(w.location.hash, '');
  const pairCall = w.calls.find((call) => call.url === `${API}/pair`);
  assert.deepEqual(pairCall.body, { token: TOKEN, device_label: 'iPhone' });
  assert.equal(w.calls.some((call) => call.url === `${API}/session`), false);
  assert.ok(w.q('.rp-tabs'), 'the shell is shown after pairing');
});

test('no session shows the pairing screen and sends nothing but the session check', async () => {
  const w = world({ authed: false });
  await w.app.start();
  assert.equal(w.q('h1').textContent, 'Connect to your Jenny');
  assert.match(w.text(), /On your PC, open Settings, Remote Control, and press Add a phone\./);
  assert.match(w.text(), /The code works once, for three minutes\./);
  assert.deepEqual(w.calls.map((call) => call.url), [`${API}/session`]);
  assert.equal(w.q('.rp-tabs'), null);
});

test('a typed code is upper-cased as typed and sent as the code proof', async () => {
  const w = world({ authed: false });
  await w.app.start();
  const input = w.type('abcd2345');
  assert.equal(input.value, 'ABCD2345');
  w.q('[data-action="connect"]').click();
  await settle();
  const pairCall = w.calls.find((call) => call.url === `${API}/pair`);
  assert.deepEqual(pairCall.body, { code: 'ABCD2345', device_label: 'iPhone' });
  assert.ok(w.q('.rp-tabs'));
});

test('a wrong code and a closed window each get their own wording', async () => {
  const answers = [
    reply(403, { ok: false, reason: 'pairing_closed', detail: 'bad_proof' }),
    reply(403, { ok: false, reason: 'pairing_closed' }),
  ];
  const w = world({ authed: false, pairAnswer: () => answers.shift() });
  await w.app.start();
  w.type('AAAAAAAA');
  w.q('[data-action="connect"]').click();
  await settle();
  assert.equal(w.q('[data-role="pair-error"]').textContent, 'That code did not work. Check it and try again.');
  w.q('[data-action="connect"]').click();
  await settle();
  assert.equal(w.q('[data-role="pair-error"]').textContent, 'That code has expired. Press Add a phone again on your PC.');
  assert.equal(w.q('.rp-tabs'), null);
});

test('a refused fragment token lands on the pairing screen with the expired wording', async () => {
  const w = world({ hash: `#pair=${TOKEN}`, pairAnswer: () => reply(403, { ok: false, reason: 'pairing_closed' }) });
  await w.app.start();
  assert.equal(w.q('h1').textContent, 'Connect to your Jenny');
  assert.match(w.q('[data-role="pair-error"]').textContent, /That code has expired\./);
});

test('pair error wording is mapped from the server reason', () => {
  const wrong = 'That code did not work. Check it and try again.';
  const expired = 'That code has expired. Press Add a phone again on your PC.';
  assert.equal(pairErrorMessage({ reason: 'pairing_closed', detail: 'bad_proof' }, jt), wrong);
  assert.equal(pairErrorMessage({ reason: 'invalid_request', detail: 'bad_pair_request' }, jt), wrong);
  assert.equal(pairErrorMessage({ reason: 'pairing_closed', detail: '' }, jt), expired);
  assert.match(pairErrorMessage({ reason: 'rate_limited' }, jt), /Too many tries/);
  assert.match(pairErrorMessage({ reason: 'network' }, jt), /Could not reach your PC/);
});

test('the device label is short and comes from the user agent', () => {
  assert.equal(deviceLabelFor('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)', jt), 'iPhone');
  assert.equal(deviceLabelFor('Mozilla/5.0 (iPad; CPU OS 17_0)', jt), 'iPad');
  assert.equal(deviceLabelFor('Mozilla/5.0 (Linux; Android 14; Pixel 8) Mobile', jt), 'Android phone');
  assert.equal(deviceLabelFor('Mozilla/5.0 (X11; Linux x86_64)', jt), 'Phone');
  assert.equal(deviceLabelFor(undefined, jt), 'Phone');
});

test('the opening stop follows the setting and falls back to Chats when a stop is missing', () => {
  const both = ['chats', 'team', 'settings'];
  const noTeam = ['chats', 'settings'];
  assert.equal(openingStop({ openOn: 'last', lastStop: 'settings', available: noTeam }), 'settings');
  assert.equal(openingStop({ openOn: 'last', lastStop: 'team', available: both }), 'team');
  assert.equal(openingStop({ openOn: 'last', lastStop: 'team', available: noTeam }), 'chats');
  assert.equal(openingStop({ openOn: 'last', lastStop: '', available: both }), 'chats');
  assert.equal(openingStop({ openOn: 'chats', lastStop: 'settings', available: both }), 'chats');
  assert.equal(openingStop({ openOn: 'settings', lastStop: 'chats', available: both }), 'settings');
  assert.equal(openingStop({ openOn: 'team', lastStop: 'chats', available: noTeam }), 'chats');
  assert.equal(openingStop({ openOn: 'bogus', lastStop: 'bogus', available: both }), 'chats');
});

test('the state stores exactly the two preferences and refuses anything else', () => {
  const storage = memoryStorage();
  const state = createRemoteState({ storage });
  assert.equal(state.openOn(), 'last');
  state.setOpenOn('settings');
  state.setLastStop('chats');
  state.setOpenOn('nonsense');
  state.set({ sessions: [{ title: 'secret chat' }] });
  assert.deepEqual([...new Set(storage.writes)].sort(), [PREF_LAST_STOP, PREF_OPEN_ON].sort());
  assert.equal(state.openOn(), 'settings');
  let calls = 0;
  const off = state.subscribe(() => { calls += 1; });
  state.set({ connection: 'reconnecting' });
  off();
  state.set({ connection: 'open' });
  assert.equal(calls, 1);
});

test('where the person left off is the default opening stop, and Settings is remembered', async () => {
  const w = world({ storageSeed: { [PREF_LAST_STOP]: 'settings' } });
  await w.app.start();
  assert.equal(w.q('.rp-tabs [aria-current="page"]').getAttribute('data-stop'), 'settings');
  const chosen = world({ storageSeed: { [PREF_LAST_STOP]: 'settings', [PREF_OPEN_ON]: 'chats' } });
  await chosen.app.start();
  assert.equal(chosen.q('.rp-tabs [aria-current="page"]').getAttribute('data-stop'), 'chats');
});

test('the switcher has Chats and Settings, hides Team without a team, and counts what waits on Chats', async () => {
  const item = { kind: 'approval', session_id: 's1', session_title: 'Tax notes', approval_id: 'a1', stream_id: 'st', call_id: 'c1', decision_revision: 'dec_aaaaaaaaaaaaaaaaaa', input_digest: 'f'.repeat(64), tool_name: 'run_command', summary: 'npm test', can_allow: true, is_plan: false, diff: null };
  const w = world({ commands: { 'inbox.list': () => ({ items: [item, { ...item, approval_id: 'a2', call_id: 'c2' }] }) } });
  await w.app.start();
  assert.deepEqual(w.all('.rp-tabs [data-stop]').map((node) => node.getAttribute('data-stop')), ['chats', 'settings']);
  assert.equal(w.q('.rp-tabs [data-stop="chats"] .rp-count').textContent, '2');
  assert.equal(w.q('.rp-tabs [data-stop="settings"] .rp-count'), null);
  const withTeam = world({ commands: { 'remote.bootstrap': () => ({ boot_epoch: 'boot1', cursor: 1, projects: [], models: [], teams_summary: [{ team_id: 't1', name: 'Home team' }] }) } });
  await withTeam.app.start();
  assert.deepEqual(withTeam.all('.rp-tabs [data-stop]').map((node) => node.getAttribute('data-stop')), ['chats', 'team', 'settings']);
});

test('the switcher moves between stops and remembers the last one', async () => {
  const w = world();
  await w.app.start();
  w.q('.rp-tabs [data-stop="settings"]').click();
  await settle();
  assert.equal(w.q('.rp-tabs [aria-current="page"]').getAttribute('data-stop'), 'settings');
  assert.equal(w.q('.rp-head [data-role="title"]').textContent, 'Settings');
  assert.ok(w.storage.writes.includes(PREF_LAST_STOP));
});

test('the sub-line says Reconnecting while the stream is down and goes back when it is up', async () => {
  const w = world();
  await w.app.start();
  assert.match(w.q('.rp-col--list [data-role="sub"]').textContent, /^Connected to /);
  FakeEventSource.last.open();
  FakeEventSource.last.fail(0);
  assert.equal(w.q('.rp-col--list [data-role="sub"]').textContent, 'Reconnecting…');
  FakeEventSource.last.open();
  assert.match(w.q('.rp-col--list [data-role="sub"]').textContent, /^Connected to /);
});

test('on home Wi-Fi every screen carries the Not encrypted badge; over Tailscale none does', async () => {
  const lan = world({ transport: 'lan_http' });
  await lan.app.start();
  assert.ok(lan.all('[data-role="open-badge"]').length >= 1);
  assert.ok(lan.all('[data-role="open-badge"]').every((node) => node.textContent === 'Not encrypted'));
  const secure = world();
  await secure.app.start();
  assert.equal(secure.all('[data-role="open-badge"]').length, 0);
});

test('a chat row opens route chat with the session id and shows the placeholder, with no chat view registered', async () => {
  const row = { session_id: 's1', project_id: 'p1', title: 'Tax notes', updated_at: '2026-12-08T10:00:00Z', run_mode: 'ask', plan_mode: false, model: '', is_running: false, waiting_count: 0, is_primary_jenny: false };
  const w = world({ commands: { 'sessions.list': () => ({ sessions: [row], next_cursor: null }) } });
  await w.app.start();
  w.q('[data-session-id="s1"]').click();
  await settle();
  assert.match(w.text(), /Opening chats on the phone comes next\./);
});

test('session_gone drops the chat from the list, closes it, and says so once on the list', async () => {
  const rows = [
    { session_id: 's1', project_id: 'p1', title: 'Tax notes', updated_at: '2026-12-08T10:00:00Z', run_mode: 'ask', plan_mode: false, model: '', is_running: false, waiting_count: 0, is_primary_jenny: false },
    { session_id: 's2', project_id: 'p1', title: 'House move', updated_at: '2026-12-07T10:00:00Z', run_mode: 'ask', plan_mode: false, model: '', is_running: false, waiting_count: 0, is_primary_jenny: false },
  ];
  const w = world({ commands: { 'sessions.list': () => ({ sessions: rows, next_cursor: null }) } });
  await w.app.start();
  w.q('[data-session-id="s1"]').click();
  await settle();
  FakeEventSource.last.open();
  FakeEventSource.last.frame({ event_type: 'session_gone', session_id: 's1' }, 'boot1:2');
  await settle();
  assert.equal(w.q('[data-session-id="s1"]'), null);
  assert.ok(w.q('[data-session-id="s2"]'));
  assert.equal(w.q('[data-role="notice"]').textContent, 'That chat is no longer available on this phone.');
  assert.doesNotMatch(w.q('.rp-col--detail').textContent, /Opening chats/);
});

test('an empty chat list says so and offers New chat with General and the projects', async () => {
  const w = world();
  await w.app.start();
  assert.match(w.text(), /No chats yet\. Start one below\./);
  w.q('[data-action="new-chat"]').click();
  await settle();
  const choices = w.all('[data-project-id]').map((node) => node.getAttribute('data-project-id'));
  assert.deepEqual(choices, ['project_general', 'p1']);
});

test('creating a chat sends sessions.create with the project and opens the chat route', async () => {
  const created = { session_id: 'snew', project_id: 'p1', title: '', updated_at: '2026-12-09T10:00:00Z', run_mode: 'ask', plan_mode: false, model: '', is_running: false, waiting_count: 0, is_primary_jenny: false };
  const w = world({ commands: { 'sessions.create': () => ({ session: created }) } });
  await w.app.start();
  w.q('[data-action="new-chat"]').click();
  await settle();
  w.q('[data-project-id="p1"]').click();
  await settle();
  const call = w.calls.find((entry) => entry.body && entry.body.operation === 'sessions.create');
  assert.deepEqual(call.body.params, { project_id: 'p1' });
  assert.match(w.text(), /Opening chats on the phone comes next\./);
});

test('an unauthorized answer anywhere returns to the pairing screen', async () => {
  const w = world({ commands: { 'sessions.list': () => { const error = new Error('x'); error.status = 401; error.reason = 'unauthorized'; throw error; } } });
  await w.app.start();
  await settle();
  assert.equal(w.q('h1').textContent, 'Connect to your Jenny');
  assert.equal(w.q('.rp-tabs'), null);
});

test('v1.1: theme and text size preferences validate values and apply Chalk/Slate palette and text size attributes', () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  const storage = memoryStorage();
  const state = createRemoteState({ storage });
  assert.equal(state.theme(), 'system');
  assert.equal(state.textSize(), 'default');
  state.setTheme('light');
  state.setTextSize('large');
  state.setTheme('bogus');
  state.setTextSize('huge');
  assert.equal(state.theme(), 'light');
  assert.equal(state.textSize(), 'large');
  assert.deepEqual([...new Set(storage.writes)].sort(), [PREF_TEXT_SIZE, PREF_THEME].sort());
  applyAppearance(dom.window.document, { theme: 'light', textSize: 'large' });
  assert.equal(dom.window.document.documentElement.getAttribute('data-palette'), 'chalk');
  assert.equal(dom.window.document.documentElement.getAttribute('data-rp-size'), 'large');
  applyAppearance(dom.window.document, { theme: 'dark', textSize: 'default' });
  assert.equal(dom.window.document.documentElement.getAttribute('data-palette'), 'slate');
  assert.equal(dom.window.document.documentElement.getAttribute('data-rp-size'), null);
});

test('v1.1: Chats hub shows Project filters, Active now group, previews, and Load earlier chats pagination', async () => {
  const page1 = [
    { session_id: 's_run', project_id: 'p1', title: 'Live deploy', updated_at: '2026-12-09T10:00:00Z', run_mode: 'ask', model: '', is_running: true, waiting_count: 0, is_primary_jenny: false, last_message_preview: 'Running checks' },
    { session_id: 's_gen', project_id: 'project_general', title: 'Quick chat', updated_at: '2026-12-09T09:00:00Z', run_mode: 'ask', model: '', is_running: false, waiting_count: 0, is_primary_jenny: false, last_message_preview: 'Here is the recipe' },
  ];
  const page2 = [
    { session_id: 's_old', project_id: 'p1', title: 'Old taxes', updated_at: '2026-12-01T09:00:00Z', run_mode: 'ask', model: '', is_running: false, waiting_count: 0, is_primary_jenny: false, last_message_preview: 'Filed!' },
  ];
  const w = world({
    commands: {
      'sessions.list': (params) => (params && params.cursor === 'cur_2'
        ? { sessions: page2, next_cursor: null }
        : { sessions: page1, next_cursor: 'cur_2' }),
    },
  });
  await w.app.start();
  await settle();
  assert.ok(w.q('[data-role="active-chats"] [data-session-id="s_run"]'), 'running chat grouped under Active now');
  assert.match(w.q('[data-session-id="s_gen"]').textContent, /Here is the recipe/);
  assert.match(w.q('[data-session-id="s_run"]').textContent, /Tax notes/);

  // Filter by project p1 (in-memory only, zero extra storage writes).
  const writesBefore = w.storage.writes.length;
  w.q('[data-filter-project="p1"]').click();
  assert.equal(w.q('[data-session-id="s_gen"]'), null);
  assert.ok(w.q('[data-session-id="s_run"]'));
  assert.equal(w.storage.writes.length, writesBefore);

  // Load earlier chats uses cursor and appends page 2.
  w.q('[data-action="load-more-chats"]').click();
  await settle();
  assert.ok(w.q('[data-session-id="s_old"]'));
  assert.equal(w.q('[data-action="load-more-chats"]'), null, 'button hides when next_cursor is null');
});

test('v1.1: visualViewport tracks height, offsetTop, and open-keyboard state to pin the app shell on iOS', async () => {
  const listeners = new Map();
  const vv = {
    height: 852,
    offsetTop: 0,
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
  };
  const w = world();
  Object.defineProperty(w.window, 'innerHeight', { value: 852, configurable: true });
  Object.defineProperty(w.window, 'visualViewport', { value: vv, configurable: true });
  await w.app.start();
  const shell = w.q('.rp-app');
  assert.equal(shell.style.getPropertyValue('--rp-vh'), '852px');
  assert.equal(shell.style.getPropertyValue('--rp-vtop'), '0px');
  assert.equal(shell.getAttribute('data-rp-kb'), null);

  // Simulate iOS keyboard sliding up and nudging offsetTop.
  vv.height = 492;
  vv.offsetTop = 128;
  listeners.get('resize')();
  assert.equal(shell.style.getPropertyValue('--rp-vh'), '492px');
  assert.equal(shell.style.getPropertyValue('--rp-vtop'), '128px');
  assert.equal(shell.getAttribute('data-rp-kb'), 'open');

  // Dismiss keyboard: shell restores full height and clears keyboard attribute.
  vv.height = 852;
  vv.offsetTop = 0;
  listeners.get('scroll')();
  assert.equal(shell.style.getPropertyValue('--rp-vh'), '852px');
  assert.equal(shell.style.getPropertyValue('--rp-vtop'), '0px');
  assert.equal(shell.getAttribute('data-rp-kb'), null);
});
