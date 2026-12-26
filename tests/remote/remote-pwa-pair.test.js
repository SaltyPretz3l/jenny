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
  authed = true, hash = '', transport = 'loopback_https', commands = {}, pairAnswer = null, storageSeed = {}, userAgent = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)', setTimer,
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
  // The chat room has its own tests; here it only says which chat it was opened on.
  const chat = () => ({
    mount(host, params) { const node = dom.window.document.createElement('p'); node.setAttribute('data-opened', params.session_id); host.appendChild(node); },
    unmount() {},
  });
  const app = createApp({
    views: { chat },
    document: dom.window.document,
    location,
    history,
    fetchImpl,
    EventSourceImpl: FakeEventSource,
    storage,
    navigator: { userAgent },
    env: {},
    setTimer,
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
  assert.ok(w.q('.rp-shell'), 'the shell is shown after pairing');
});

test('no session shows the pairing screen and sends nothing but the session check', async () => {
  const w = world({ authed: false });
  await w.app.start();
  assert.equal(w.q('h1').textContent, 'Connect to your Jenny');
  assert.match(w.text(), /On your PC, open Settings, Remote Control, and press Add a phone\./);
  assert.match(w.text(), /The code works once, for three minutes\./);
  assert.deepEqual(w.calls.map((call) => call.url), [`${API}/session`]);
  assert.equal(w.q('.rp-shell'), null);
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
  assert.ok(w.q('.rp-shell'));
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
  assert.equal(w.q('.rp-shell'), null);
});

test('a wrong code keeps the field focused with what was typed selected', async () => {
  let answer;
  const w = world({ authed: false, pairAnswer: () => new Promise((resolve) => { answer = resolve; }) });
  await w.app.start();
  const input = w.type('AAAAAAAA');
  assert.equal(input.getAttribute('enterkeyhint'), 'go');
  w.q('[data-action="connect"]').focus();
  w.q('[data-action="connect"]').click();
  await settle();
  assert.equal(w.q('[data-action="connect"]').getAttribute('aria-busy'), 'true');
  const moved = [];
  w.window.Element.prototype.animate = function play(frames) { moved.push({ node: this, frames }); return { cancel() {} }; };
  answer(reply(403, { ok: false, reason: 'pairing_closed', detail: 'bad_proof' }));
  await settle();
  assert.equal(w.doc.activeElement, input);
  assert.equal(input.value, 'AAAAAAAA');
  assert.deepEqual([input.selectionStart, input.selectionEnd], [0, 8]);
  assert.deepEqual(moved.map((run) => run.node), [input.closest('label')], 'the field alone shakes');
  assert.ok(moved[0].frames.every((frame) => Object.keys(frame).join() === 'transform'));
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
  const noTeam = ['chats', 'project-files', 'settings'];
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
  assert.equal(w.q('.rp-pcpill').hidden, true, 'on Settings');
  const chosen = world({ storageSeed: { [PREF_LAST_STOP]: 'settings', [PREF_OPEN_ON]: 'chats' } });
  await chosen.app.start();
  assert.equal(chosen.q('.rp-pcpill').hidden, false, 'on the chat list');
});

// The places behind the PC-name pill, and the one the page is on.
const openPlaces = (w) => { w.q('[data-action="places"]').click(); return w.all('.rp-sheet [data-stop]'); };
const placeOf = (node) => node.getAttribute('data-stop');

test('the pill names the PC and opens the other places, without Team when there is no team', async () => {
  const item = { kind: 'approval', session_id: 's1', session_title: 'Tax notes', approval_id: 'a1', stream_id: 'st', call_id: 'c1', decision_revision: 'dec_aaaaaaaaaaaaaaaaaa', input_digest: 'f'.repeat(64), tool_name: 'run_command', summary: 'npm test', can_allow: true, is_plan: false, diff: null };
  const w = world({ commands: { 'inbox.list': () => ({ items: [item, { ...item, approval_id: 'a2', call_id: 'c2' }] }) } });
  await w.app.start();
  assert.equal(w.q('.rp-pcpill__name').textContent, 'pc');
  const places = openPlaces(w);
  assert.deepEqual(places.map(placeOf), ['chats', 'home', 'project-files', 'boards', 'settings']);
  for (const place of places.slice(1, 4)) {
    assert.equal(place.disabled, true, 'without Full control the row stays, grey, with the reason');
    assert.match(place.textContent, /Needs Full control/);
  }
  assert.equal(places[0].getAttribute('aria-current'), 'page');
  assert.equal(places[0].querySelector('.rp-set__v').textContent, '2');
  assert.equal(places[4].querySelector('.rp-set__v').textContent, '');
  const withTeam = world({ commands: { 'remote.bootstrap': () => ({ boot_epoch: 'boot1', cursor: 1, projects: [], models: [], teams_summary: [{ team_id: 't1', name: 'Home team' }] }) } });
  await withTeam.app.start();
  assert.deepEqual(openPlaces(withTeam).map(placeOf), ['chats', 'team', 'home', 'project-files', 'boards', 'settings']);
});

test('a place is one tap past the pill, Settings is also in the header, and Back returns to the chats', async () => {
  const w = world();
  await w.app.start();
  w.q('.rp-pcpill').focus();
  openPlaces(w)[4].click();
  await settle();
  assert.equal(w.q('.rp-sheet'), null, 'the sheet has gone');
  assert.equal(w.q('.rp-head [data-role="title"]').textContent, 'Settings');
  assert.equal(w.q('.rp-pcpill').hidden, true);
  assert.ok(w.storage.writes.includes(PREF_LAST_STOP));
  // The keyboard and a screen reader go along: the control that was used is not on the new screen.
  assert.equal(w.doc.activeElement, w.q('.rp-col--list [data-action="back"]'));
  w.doc.activeElement.click();
  assert.equal(w.q('.rp-pcpill').hidden, false);
  assert.equal(w.doc.activeElement, w.q('.rp-pcpill'));
  w.q('[data-action="open-settings"]').click();
  assert.equal(w.q('.rp-head [data-role="title"]').textContent, 'Settings');
});

test('Back says in words how much waits for the person', async () => {
  const w = world({ commands: { 'inbox.list': () => ({ items: [{ kind: 'plan', session_id: 's1' }, { kind: 'plan', session_id: 's2' }] }) } });
  await w.app.start();
  await settle();
  assert.equal(w.q('.rp-pcpill').getAttribute('aria-label'), 'pc');
  w.q('[data-action="open-settings"]').click();
  assert.equal(w.q('.rp-col--list [data-action="back"]').getAttribute('aria-label'), 'Back, 2 waiting for you');
});

test('the sub-line says Reconnecting while the stream is down and goes back when it is up', async () => {
  const w = world();
  await w.app.start();
  assert.match(w.q('.rp-col--list [data-role="sub"]').textContent, /^Connected to /);
  FakeEventSource.last.open();
  FakeEventSource.last.fail(0);
  assert.equal(w.q('.rp-col--list [data-role="sub"]').textContent, 'Reconnecting…');
  assert.equal(w.q('.rp-pcpill__name').textContent, 'Reconnecting…');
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

test('a chat row opens route chat with the session id and mounts the chat view on it', async () => {
  const row = { session_id: 's1', project_id: 'p1', title: 'Tax notes', updated_at: '2026-12-08T10:00:00Z', run_mode: 'ask', plan_mode: false, model: '', is_running: false, waiting_count: 0, is_primary_jenny: false };
  const w = world({ commands: { 'sessions.list': () => ({ sessions: [row], next_cursor: null }) } });
  await w.app.start();
  w.q('[data-session-id="s1"]').click();
  await settle();
  assert.equal(w.q('.rp-col--detail [data-opened]').getAttribute('data-opened'), 's1');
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
  w.q('[data-action="open-settings"]').click();
  w.q('.rp-col--list [data-action="back"]').click();
  assert.equal(w.q('[data-role="notice"]'), null, 'said once');
});

test('a refresh keeps the earlier chats that were loaded, in their place, and pages on from the last one there', async () => {
  const row = (id) => ({ session_id: id, title: id, updated_at: '2026-12-01T00:00:00Z' });
  let first = [row('a'), row('b')];
  const pages = { b: [row('c'), row('d')], d: [row('e')] };
  const w = world({
    commands: { 'sessions.list': ({ cursor }) => (cursor ? { sessions: pages[cursor], next_cursor: cursor === 'b' ? 'd' : null } : { sessions: first, next_cursor: first.at(-1).session_id }) },
  });
  const ids = () => w.app.state.get().sessions.map((item) => item.session_id);
  await w.app.start();
  w.q('[data-action="load-more-chats"]').click();
  await settle();
  assert.deepEqual(ids(), ['a', 'b', 'c', 'd']);
  // One of the earlier chats moved to the top, which pushes "b" to the second page.
  first = [row('c'), row('a')];
  await w.app.refresh(['sessions']);
  assert.deepEqual(ids(), ['c', 'a', 'b', 'd']);
  assert.equal(w.app.state.get().sessionsNextCursor, 'd');
  FakeEventSource.last.open();
  FakeEventSource.last.frame({ event_type: 'session_gone', session_id: 'd' }, 'boot1:2');
  assert.equal(w.app.state.get().sessionsNextCursor, 'b', 'never pages from a chat that is gone');
  await w.app.refresh(['sessions']);
  assert.deepEqual(ids(), ['c', 'a', 'b']);
  // After a gap a chat may have gone unheard: the list starts over.
  FakeEventSource.last.frame({ event_type: 'resync_required' }, 'boot1:3');
  await settle();
  assert.deepEqual(ids(), ['c', 'a']);
});

test('a next page that starts from a chat that is gone starts the list over', async () => {
  const row = (id) => ({ session_id: id, title: id, updated_at: '2026-12-01T00:00:00Z' });
  let first = [row('a'), row('b')];
  const w = world({
    commands: { 'sessions.list': ({ cursor }) => { if (cursor === 'b') throw { reason: 'invalid_request', status: 400 }; return { sessions: first, next_cursor: first.at(-1).session_id }; } },
  });
  await w.app.start();
  first = [row('a'), row('c')];
  w.q('[data-action="load-more-chats"]').click();
  await settle();
  assert.deepEqual(w.app.state.get().sessions.map((item) => item.session_id), ['a', 'c']);
});

test('a first chat list that does not arrive is asked for again until it does', async () => {
  const timers = [];
  let up = false;
  const w = world({
    setTimer: (fn, ms) => timers.push({ fn, ms }),
    commands: { 'sessions.list': () => { if (!up) throw { reason: 'not_reachable', status: 503 }; return { sessions: [], next_cursor: null }; } },
  });
  await w.app.start();
  assert.ok(w.q('.rp-skel'), 'still the loading shape');
  const retries = () => timers.filter((timer) => timer.ms === 4000);
  assert.equal(retries().length, 1);
  retries()[0].fn();
  await settle();
  assert.equal(retries().length, 2);
  up = true;
  retries()[1].fn();
  await settle();
  assert.equal(retries().length, 2);
  assert.equal(w.q('.rp-skel'), null);
});

test('unsent chat text goes with the sign-out, and with a chat that is gone', async () => {
  const drafts = require('../../renderer/remote/views/chat-drafts');
  const w = world({ commands: { 'device.sign_out': () => ({}) } });
  await w.app.start();
  drafts.keepChatDraft('s1', 'half a thought');
  drafts.keepChatDraft('s2', 'another');
  FakeEventSource.last.open();
  FakeEventSource.last.frame({ event_type: 'session_gone', session_id: 's1' }, 'boot1:2');
  assert.equal(drafts.readChatDraft('s1'), '');
  assert.equal(drafts.readChatDraft('s2'), 'another');
  w.app.go('settings');
  w.q('[data-action="sign-out"]').click();
  await settle();
  assert.equal(drafts.readChatDraft('s2'), '');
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
  assert.equal(w.q('.rp-col--detail [data-opened]').getAttribute('data-opened'), 'snew');
});

test('an unauthorized answer anywhere returns to the pairing screen', async () => {
  const w = world({ commands: { 'sessions.list': () => { const error = new Error('x'); error.status = 401; error.reason = 'unauthorized'; throw error; } } });
  await w.app.start();
  await settle();
  assert.equal(w.q('h1').textContent, 'Connect to your Jenny');
  assert.equal(w.q('.rp-shell'), null);
});

test('v1.1: theme and text size preferences validate values and apply Chalk/Slate palette and text size attributes', () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  const storage = memoryStorage();
  const state = createRemoteState({ storage });
  assert.equal(state.theme(), 'pc');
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

test('v1.1: the chat list groups by Project, shows one Project on request, and loads earlier chats', async () => {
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
  assert.equal(w.q('[data-group-id="p1"] .rp-group__name').textContent, 'Tax notes');
  assert.ok(w.q('[data-session-id="s_run"] [data-activity="tool"]'), 'a running chat carries the sprite');

  // Filter by project p1 (in-memory only, zero extra storage writes).
  const writesBefore = w.storage.writes.length;
  w.q('[data-action="filter"]').click();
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
