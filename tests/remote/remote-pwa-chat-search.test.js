'use strict';

// Opening a phone chat somewhere other than its end (row 229): at the message a search found, and where it was left for
// the project's files. Then the search field over the chat list that finds it (views/chats-search.js).
// new-test-file: views/chat-find-message.js; remote-pwa-chat.test.js would pass 600 lines with it.

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const { createRemoteState } = require('../../renderer/remote/remote-state');
const { jt } = require('../../renderer/remote/remote-i18n');
const { createChatRoomView } = require('../../renderer/remote/views/chat-room-view');
const { createChatsView } = require('../../renderer/remote/views/chats-view');

const SESSION = 'sess_one';
const ROW = { session_id: SESSION, title: 'Tax notes', run_mode: 'ask', model: 'mock-v1', is_running: false, waiting_count: 0 };
const GONE = 'That message is no longer in this chat.';
const BOX = 600;
const TALL = 2000;
const END = TALL - BOX;

const settle = () => new Promise((resolve) => { setTimeout(resolve, 10); });
const msg = (number) => ({ message_id: `m${number}`, role: number % 2 ? 'user' : 'assistant', created_at: '2026-12-09T10:00:00Z', text: `Message ${number}` });

function gate() {
  let resolve;
  const promise = new Promise((yes) => { resolve = yes; });
  return { promise, resolve };
}

// jsdom lays nothing out: the chat's box is 600 high over 2000 of content, and the rows are 100 apart from 500 down.
function layout(win) {
  const tops = new WeakMap();
  const isBox = (node) => node.classList.contains('rp-chat');
  const define = (name, descriptor) => Object.defineProperty(win.HTMLElement.prototype, name, { configurable: true, ...descriptor });
  define('scrollHeight', { get() { return isBox(this) ? TALL : 0; } });
  define('clientHeight', { get() { return isBox(this) ? BOX : 0; } });
  define('scrollTop', {
    get() { return tops.get(this) || 0; },
    set(value) { tops.set(this, Math.min(Math.max(0, value), isBox(this) ? END : 0)); },
  });
  win.HTMLElement.prototype.getBoundingClientRect = function rect() {
    const box = this.closest('.rp-chat');
    if (!box || !this.hasAttribute('data-msg-id')) return { top: 0, bottom: 0, height: 0 };
    const top = 500 + [...box.querySelectorAll('[data-msg-id]')].indexOf(this) * 100 - box.scrollTop;
    return { top, bottom: top + 40, height: 40 };
  };
}

// `pages` answers an earlier read by the message it starts before: a list of numbers, or a promise of one.
function rig({
  first = [9, 10], pages = () => [], more = () => false,
} = {}) {
  const dom = new JSDOM('<!doctype html><body><div class="rp-app"><div id="host"></div></div></body>');
  layout(dom.window);
  const doc = dom.window.document;
  const state = createRemoteState({ storage: { getItem: () => null, setItem() {}, removeItem() {} } });
  state.set({
    phase: 'ready', session: { transport: 'loopback_https' }, sessions: [ROW], bootstrap: { models: [], projects: [], capabilities: { files: true } },
  });
  const world = { earlier: [], headers: [], opened: [] };
  const transport = {
    async command(operation, params) {
      if (operation === 'files.changes') return { files: [], truncated: false };
      if (operation === 'chat.send') return { stream_id: 'st1' };
      if (operation !== 'sessions.snapshot') return {};
      const before = params.before_message_id;
      if (!before) return { session: { ...ROW }, messages: first.map(msg), has_more: more(), active_turn: null };
      world.earlier.push(params);
      const numbers = await pages(before);
      return { session: { ...ROW }, messages: numbers.map(msg), has_more: more(before), active_turn: null };
    },
  };
  const nav = {
    go: (...args) => world.opened.push(args), back() {}, setHeader: (header) => world.headers.push(header), refresh: async () => {},
  };
  const host = doc.getElementById('host');
  let view = null;
  const w = {
    dom, doc, state, world,
    q: (selector) => host.querySelector(selector),
    box: () => host.querySelector('.rp-chat'),
    toasts: () => [...doc.querySelectorAll('[data-role="toast"]')].map((node) => node.textContent),
    event: (kind, data) => view.onEvent({ type: kind, session_id: SESSION, data }),
    async open(at) {
      view = createChatRoomView({ state, transport, nav, jt, env: { deltaRenderMs: 0 } });
      view.mount(host, { session_id: SESSION, ...(at ? { at } : {}) });
      await settle();
    },
    close: () => view.unmount(),
  };
  return w;
}

// The first page holds 9 and 10; each earlier page holds the two before the one it starts from.
const twoBefore = (before) => { const start = Number(before.slice(1)); return [start - 2, start - 1].filter((n) => n > 0); };

test('a message on the fourth page is read for, brought to the middle and lit once, and new text does not pull away', async () => {
  const w = rig({ pages: twoBefore, more: () => true });
  await w.open('m3');
  assert.deepEqual(w.world.earlier.map((params) => [params.before_message_id, params.limit]), [['m9', 50], ['m7', 50], ['m5', 50]]);
  const row = w.q('[data-msg-id="m3"]');
  assert.ok(row.classList.contains('rp-found'));
  assert.equal(row.getBoundingClientRect().top, (BOX - 40) / 2);
  const top = w.box().scrollTop;
  assert.notEqual(top, END);
  w.event('delta', { stream_id: 'st1', channel: 'text', text: 'More words' });
  await settle();
  assert.equal(w.box().scrollTop, top);
  row.dispatchEvent(new w.dom.window.Event('animationend'));
  assert.equal(row.classList.contains('rp-found'), false);
  assert.deepEqual(w.toasts(), []);
});

test('a message that is not there leaves the chat at its end and says so once, after forty pages at most', async () => {
  const short = rig({ pages: () => [7, 8], more: (before) => !before });
  await short.open('m1');
  assert.equal(short.world.earlier.length, 1, 'no more pages');
  assert.deepEqual(short.toasts(), [GONE]);
  assert.equal(short.box().scrollTop, END);
  assert.equal(short.q('.rp-found'), null);
  let next = 1000;
  const endless = rig({ first: [2000], pages: () => { next -= 1; return [next]; }, more: () => true });
  await endless.open('m1');
  assert.equal(endless.world.earlier.length, 40);
  assert.deepEqual(endless.toasts(), ['That message is further back in this chat.']);
});

test('leaving the chat, or sending from it, stops the search', async () => {
  for (const stop of ['leave', 'send']) {
    const page = gate();
    const w = rig({ pages: () => page.promise, more: () => true });
    await w.open('m3');
    assert.equal(w.world.earlier.length, 1);
    if (stop === 'leave') {
      w.close();
    } else {
      const control = w.q('[data-role="field"] .inv-text-field-control');
      control.value = 'And the total?';
      control.dispatchEvent(new w.dom.window.Event('input', { bubbles: true }));
      w.q('[data-action="send"]').click();
      await settle();
    }
    page.resolve([7, 8]);
    await settle();
    assert.equal(w.world.earlier.length, 1, `${stop}: nothing more is read`);
    assert.deepEqual(w.toasts(), []);
    if (stop === 'send') assert.equal(w.q('.rp-found'), null);
  }
});

test('back from the project\'s files the chat is where it was, once, and a sign-out forgets the place', async () => {
  const w = rig({ first: [1, 2, 3, 4, 5, 6, 7, 8] });
  const scrollUp = () => {
    w.box().scrollTop = 250;
    w.box().dispatchEvent(new w.dom.window.Event('scroll'));
  };
  await w.open();
  assert.equal(w.box().scrollTop, END);
  scrollUp();
  w.world.headers.at(-1).trailing.click();
  assert.equal(w.world.opened[0][0], 'files');
  w.close();
  await w.open();
  assert.equal(w.box().scrollTop, 250);
  assert.equal(w.q('.rp-found'), null);
  w.close();
  await w.open();
  assert.equal(w.box().scrollTop, END, 'a later visit opens at the end');
  scrollUp();
  w.world.headers.at(-1).trailing.click();
  w.close();
  w.state.set({ session: { transport: 'lan_http' } });
  await w.open();
  assert.equal(w.box().scrollTop, END);
});

// ---- the search field over the chat list ----

const PROJECTS = [{ project_id: 'p1', name: 'Tax notes' }];

const listChat = (id, patch = {}) => ({
  session_id: id, project_id: 'project_general', title: `Chat ${id}`, updated_at: '2026-12-09T10:00:00Z', is_running: false, waiting_count: 0,
  is_primary_jenny: false, ...patch,
});

// The chat list with search over it. Its timers run only when the test says.
function listMount({ command, projects = [] } = {}) {
  const dom = new JSDOM('<!doctype html><body><div class="rp-app"><div id="host"></div></div></body>');
  const doc = dom.window.document;
  const state = createRemoteState({ storage: { getItem: () => null, setItem() {}, removeItem() {} } });
  state.set({ sessions: [listChat('a')], sessionsLoaded: true, bootstrap: { projects } });
  const transport = { command: async (operation, params) => (command ? command(operation, params) : {}) };
  const waiting = new Map();
  let next = 0;
  const timers = {
    setTimer: (fn, ms) => { next += 1; waiting.set(next, { fn, ms }); return next; },
    clearTimer: (id) => { waiting.delete(id); },
    waits: () => [...waiting.values()].map((timer) => timer.ms),
    run: () => { for (const [id, timer] of [...waiting]) { waiting.delete(id); timer.fn(); } },
  };
  const opened = [];
  const host = doc.getElementById('host');
  const w = {
    dom, doc, state, host, timers, opened,
    q: (selector) => host.querySelector(selector),
    all: (selector) => [...host.querySelectorAll(selector)],
    // Says which control is missing instead of crashing on it.
    tap(selector) {
      const node = host.querySelector(selector);
      assert.ok(node, `missing ${selector}`);
      node.click();
    },
    mountView() {
      const nav = { go: (...args) => opened.push(args), back() {}, refresh: async () => {}, setHeader() {} };
      w.view = createChatsView({ state, transport, nav, jt, ...timers });
      w.view.mount(host);
    },
    remount() {
      w.view.unmount();
      host.textContent = '';
      w.mountView();
    },
  };
  w.mountView();
  return w;
}

const found = (patch = {}) => ({ names: [], hits: [], messages_searched: true, ...patch });
const hit = (id, snippet, patch = {}) => ({ session_id: id, title: `Chat ${id}`, message_id: `m_${id}`, snippet, ...patch });

function searching(command, options = {}) {
  const w = listMount({ command, ...options });
  const control = w.q('.rp-search .inv-text-field-control');
  w.tap('[data-action="open-search"]');
  const type = async (text) => {
    control.focus();
    control.value = text;
    control.dispatchEvent(new w.dom.window.Event('input', { bubbles: true }));
    w.timers.run();
    await settle();
  };
  const results = () => w.q('[data-role="search-results"]');
  const texts = (selector) => w.all(selector).map((node) => node.textContent);
  return { ...w, control, type, results, texts };
}

test('the search button opens the field focused, and Cancel hides it and gives the focus back', () => {
  const w = listMount();
  const bar = w.q('.rp-search');
  assert.equal(bar.hidden, true);
  w.tap('[data-action="open-search"]');
  assert.equal(bar.hidden, false);
  assert.equal(w.doc.activeElement, w.q('.rp-search .inv-text-field-control'));
  assert.ok(w.q('[data-role="search-results"]'));
  assert.ok(w.q('.rp-float').closest('[inert]'), 'the floating buttons are out of the way');
  w.tap('[data-action="search-cancel"]');
  assert.equal(bar.hidden, true);
  assert.equal(w.q('.rp-float').closest('[inert]'), null);
  assert.equal(w.doc.activeElement, w.q('[data-action="open-search"]'));
});

test('search asks after the pause, shows names then messages without repeating a chat, and marks the word as text', async () => {
  const asked = [];
  const w = searching(async (operation, params) => {
    asked.push([operation, params]);
    return found({
      names: [listChat('dep', { title: 'Deposit <img src=x onerror=alert(1)>', project_id: 'p1' })],
      hits: [hit('dep', 'the deposit'), hit('b', 'we paid the <b>Deposit</b> and the deposit again', { title: '<script>alert(1)</script>' })],
    });
  }, { projects: PROJECTS });
  assert.match(w.results().textContent, /Finds chat names and words in messages, in every project\./);
  assert.equal(w.q('[data-action="search-cancel"]').hidden, false);
  w.control.value = 'd';
  w.control.dispatchEvent(new w.dom.window.Event('input', { bubbles: true }));
  assert.deepEqual(w.timers.waits(), [], 'one character asks nothing');
  w.control.value = 'deposit';
  w.control.dispatchEvent(new w.dom.window.Event('input', { bubbles: true }));
  assert.deepEqual(w.timers.waits(), [300]);
  assert.ok(w.results().querySelector('.rp-skel'));
  w.timers.run();
  await settle();
  assert.deepEqual(asked, [['chats.search', { query: 'deposit' }]]);
  assert.deepEqual(w.texts('[data-role="search-results"] h2'), ['Chat names', 'In messages']);
  assert.deepEqual(w.all('[data-result-id]').map((node) => node.getAttribute('data-result-id')), ['dep', 'b']);
  assert.match(w.q('[data-role="hits-names"]').textContent, /Tax notes/);
  assert.deepEqual(w.texts('[data-role="hits-messages"] mark'), ['Deposit', 'deposit']);
  assert.equal(w.results().querySelector('img, b, script'), null);
  assert.equal(w.q('[data-role="search-count"]').textContent, '2 found');
  assert.ok(w.q('.rp-hits > .rp-stage').hasAttribute('inert'));
  w.q('[data-result-id="b"]').click();
  w.q('[data-result-id="dep"]').click();
  assert.deepEqual(w.opened, [['chat', { session_id: 'b', at: 'm_b' }], ['chat', { session_id: 'dep' }]]);
});

test('each typed word is marked when the whole query is not there, the last one as a beginning', async () => {
  const w = searching(async () => found({ hits: [hit('b', 'The bike shop asked for a deposit; bikes later')] }));
  await w.type('bike depos');
  assert.deepEqual(w.texts('[data-role="hits-messages"] mark'), ['bike', 'depos']);
});

test('a late answer to an older search is dropped', async () => {
  const answers = [];
  const w = searching(() => new Promise((resolve) => { answers.push(resolve); }));
  await w.type('tax');
  await w.type('taxes');
  answers[1](found({ names: [listChat('new')] }));
  answers[0](found({ names: [listChat('old')] }));
  await settle();
  assert.deepEqual(w.all('[data-result-id]').map((node) => node.getAttribute('data-result-id')), ['new']);
});

test('nothing found, names only with and without a match, and a failure with Try again', async () => {
  let reply = found();
  const w = searching(async () => { if (reply instanceof Error) throw reply; return reply; });
  await w.type('zzz');
  assert.match(w.results().textContent, /Nothing found for “zzz”\./);
  assert.match(w.results().textContent, /New messages can take a few minutes to show up here\./);
  const namesOnly = 'Only chat names could be searched. Your PC is not ready to search messages yet.';
  reply = found({ messages_searched: false });
  await w.type('yyy');
  assert.deepEqual(w.texts('[data-role="search-results"] p'), [namesOnly, 'No chat name matches “yyy”.']);
  reply = found({ messages_searched: false, names: [listChat('a')] });
  await w.type('chat');
  assert.deepEqual(w.texts('[data-role="search-results"] p'), [namesOnly]);
  assert.equal(w.all('[data-result-id]').length, 1);
  reply = Object.assign(new Error('down'), { reason: 'network' });
  await w.type('www');
  assert.equal(w.q('[data-role="search-problem"]').textContent, 'Could not reach your PC.');
  reply = found({ names: [listChat('a')] });
  w.q('[data-action="retry-search"]').click();
  await settle();
  assert.equal(w.q('[data-role="search-problem"]'), null);
  assert.ok(w.q('[data-result-id="a"]'));
});

test('the results come back with the text, Cancel and Escape go back to the list, and a sign-out forgets them', async () => {
  let names = [listChat('a')];
  const w = searching(async () => found({ names }));
  await w.type('chat');
  w.control.dispatchEvent(new w.dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  assert.notEqual(w.doc.activeElement, w.control);
  const { remount } = w;
  remount();
  assert.equal(w.q('.rp-search .inv-text-field-control').value, 'chat');
  assert.ok(w.q('[data-result-id="a"]'));
  // It was locked on the PC meanwhile: shown until the PC has answered again, and then gone.
  names = [];
  await settle();
  assert.ok(w.q('[data-result-id="a"]'));
  remount();
  assert.ok(w.q('[data-result-id="a"]'));
  await settle();
  assert.equal(w.q('[data-result-id="a"]'), null);
  w.q('[data-action="search-cancel"]').click();
  assert.equal(w.results(), null);
  assert.equal(w.q('.rp-search .inv-text-field-control').value, '');
  assert.equal(w.q('.rp-hits > .rp-stage').hasAttribute('inert'), false);
  assert.equal(w.q('.rp-search').hidden, true);
  const again = w.q('.rp-search .inv-text-field-control');
  w.tap('[data-action="open-search"]');
  again.dispatchEvent(new w.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(w.results(), null);
  w.tap('[data-action="open-search"]');
  again.value = 'chat';
  again.dispatchEvent(new w.dom.window.Event('input', { bubbles: true }));
  w.timers.run();
  await settle();
  w.state.set({ session: { transport: 'loopback_https' } });
  remount();
  assert.equal(w.q('.rp-search .inv-text-field-control').value, '');
  assert.equal(w.results(), null);
});
