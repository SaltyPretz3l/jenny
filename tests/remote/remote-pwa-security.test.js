'use strict';

// What the phone page may keep and what it may render (row 229, phone spec section 5).
// new-test-file: a cross-cutting boundary test over the whole page, not one module.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const { createApp } = require('../../renderer/remote/app');
const {
  PREF_OPEN_ON, PREF_LAST_STOP, PREF_THEME, PREF_TEXT_SIZE,
} = require('../../renderer/remote/remote-state');
const { ICON_NAMES } = require('../../renderer/remote/remote-icons');

const API = '/api/remote/v1';
const REMOTE_DIR = path.resolve(__dirname, '../../renderer/remote');
const HOSTILE = '<img src=x onerror=alert(1)>';
const DIGEST = 'cd'.repeat(32);

class FakeEventSource {
  constructor() { this.readyState = 0; this.listeners = new Map(); }

  addEventListener(type, fn) { this.listeners.set(type, fn); }

  close() {}
}

function reply(status, body) { return { ok: status < 300, status, headers: { get: () => null }, json: async () => body }; }
function settle() { return new Promise((resolve) => { setTimeout(resolve, 5); }); }

function scriptedWorld() {
  const dom = new JSDOM('<!doctype html><html><body><main id="app"></main></body></html>');
  const doc = dom.window.document;
  Object.defineProperty(doc, 'cookie', { get() { throw new Error('cookies are off limits'); }, set() { throw new Error('cookies are off limits'); } });
  const writes = [];
  const storage = {
    getItem: () => null,
    setItem: (key) => { writes.push(key); },
    removeItem: (key) => { writes.push(key); },
  };
  const historyCalls = [];
  const sent = [];
  const item = {
    kind: 'approval', session_id: 's1', session_title: HOSTILE, approval_id: 'ap1', stream_id: 'st1', call_id: 'c1',
    decision_revision: 'dec_abcdefghijklmnopqrst', input_digest: DIGEST, tool_name: 'edit_file', summary: HOSTILE, is_plan: false, can_allow: true,
    diff: { path_label: HOSTILE, unified: `--- ${HOSTILE}\n+++ ${HOSTILE}\n@@ -1 +1 @@\n-${HOSTILE}\n+${HOSTILE}`, added: 1, removed: 1, truncated: false },
  };
  const row = { session_id: 's1', project_id: 'p1', title: HOSTILE, updated_at: '2026-12-08T10:00:00Z', run_mode: 'ask', plan_mode: false, model: HOSTILE, is_running: true, waiting_count: 1, is_primary_jenny: false };
  const handlers = {
    'remote.bootstrap': () => ({ boot_epoch: 'b', cursor: 1, projects: [{ project_id: 'p1', name: HOSTILE }], models: [{ id: 'm', label: HOSTILE, available: true }], teams_summary: [] }),
    'sessions.list': () => ({ sessions: [row], next_cursor: null }),
    'inbox.list': () => ({ items: [item] }),
    'approval.resolve': () => ({ resolved: true }),
  };
  const body = { ok: true, csrf_token: 'csrf', device: { device_id: 'rdev_AAAAAAAAAAAAAAAA', label: HOSTILE }, boot_epoch: 'b', capabilities: { transport: 'loopback_https', secure_context: true, web_push: true } };
  const fetchImpl = async (url, init = {}) => {
    const parsed = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    if (url === `${API}/pair`) return reply(200, body);
    if (url === `${API}/session`) return reply(401, { ok: false, reason: 'unauthorized' });
    if (url === `${API}/command`) {
      sent.push(parsed.operation);
      return reply(200, { ok: true, request_id: parsed.request_id, data: handlers[parsed.operation](parsed.params) });
    }
    return reply(404, { ok: false });
  };
  const app = createApp({
    document: doc,
    location: { hash: '', pathname: '/', search: '', hostname: 'pc.tail1234.ts.net' },
    history: { replaceState: (...args) => historyCalls.push(args) },
    fetchImpl,
    EventSourceImpl: FakeEventSource,
    storage,
    navigator: { userAgent: 'iPhone' },
    env: {},
  });
  return { app, doc, writes, historyCalls, sent };
}

async function withGuardedGlobals(run) {
  const names = ['sessionStorage', 'indexedDB', 'caches'];
  const saved = names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  for (const name of names) {
    Object.defineProperty(globalThis, name, { configurable: true, get() { throw new Error(`${name} is off limits`); } });
  }
  try {
    await run();
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name];
    }
  }
}

test('across a scripted session the page writes only the four preference keys and never touches other stores', async () => {
  await withGuardedGlobals(async () => {
    const w = scriptedWorld();
    await w.app.start();
    const input = w.doc.querySelector('.inv-text-field-control');
    input.value = 'abcd2345';
    w.doc.querySelector('[data-action="connect"]').click();
    await settle();
    assert.ok(w.doc.querySelector('.rp-shell'), 'paired');
    w.doc.querySelector('[data-action="open-settings"]').click();
    await settle();
    w.doc.querySelector('[data-pref="theme"]').click();
    w.doc.querySelector('[data-choice="light"]').click();
    w.doc.querySelector('[data-pref="text-size"]').click();
    w.doc.querySelector('[data-choice="large"]').click();
    w.doc.querySelector('.rp-col--list [data-action="back"]').click();
    await settle();
    w.doc.querySelector('[data-item-key] .rp-row').click();
    await settle();
    w.doc.querySelector('[data-action="allow-once"]').click();
    await settle();
    assert.ok(w.sent.includes('approval.resolve'));
    assert.ok(w.writes.length > 0);
    const allowed = [PREF_OPEN_ON, PREF_LAST_STOP, PREF_THEME, PREF_TEXT_SIZE];
    for (const key of w.writes) assert.ok(allowed.includes(key), key);
    assert.deepEqual(w.historyCalls, [], 'nothing from a chat reaches the address bar');
  });
});

test('hostile titles, commands, file names and diff lines are text, never markup', async () => {
  const w = scriptedWorld();
  await w.app.start();
  w.doc.querySelector('.inv-text-field-control').value = 'abcd2345';
  w.doc.querySelector('[data-action="connect"]').click();
  await settle();
  const everything = () => w.doc.getElementById('app');
  assert.ok(everything().textContent.includes(HOSTILE), 'the list shows it as text');
  w.doc.querySelector('[data-item-key] .rp-row').click();
  await settle();
  assert.ok(w.doc.querySelector('.file-diff-body .diff-line-add'), 'the approval screen is open with its diff');
  assert.equal(w.doc.querySelector('.file-diff-body .diff-line-add .diff-content').textContent, HOSTILE);
  w.doc.querySelector('[data-action="deny-guided"]').click();
  w.doc.querySelector('[data-action="open-settings"]').click();
  // The one picture the page draws is Jenny's own.
  for (const selector of ['img:not([src="/icon-192.png"])', '[onerror]', 'script', 'svg:not([data-rp-icon])', 'iframe']) {
    assert.equal(w.doc.querySelectorAll(selector).length, 0, selector);
  }
  for (const svg of w.doc.querySelectorAll('svg[data-rp-icon]')) {
    const name = svg.getAttribute('data-rp-icon');
    assert.ok(ICON_NAMES.includes(name), `static icon ${name}`);
    assert.equal(svg.querySelectorAll('script, foreignObject, image').length, 0);
    assert.equal(svg.textContent.includes(HOSTILE), false);
  }
  for (const node of w.doc.querySelectorAll('*')) {
    for (const attribute of node.attributes) assert.ok(!/^on/i.test(attribute.name), `${node.tagName} ${attribute.name}`);
  }
  assert.ok(everything().textContent.includes(HOSTILE));
});

function loadServiceWorker() {
  const listeners = new Map();
  const shown = [];
  const scope = {
    addEventListener(type, handler) { listeners.set(type, handler); },
    skipWaiting() {},
    clients: { claim: () => Promise.resolve(), matchAll: () => Promise.resolve([]), openWindow: () => Promise.resolve(null) },
    registration: { showNotification: (title, options) => { shown.push({ title, options }); return Promise.resolve(); } },
  };
  scope.self = scope;
  Object.defineProperty(scope, 'caches', { get() { throw new Error('the cache is off limits'); } });
  Object.defineProperty(scope, 'fetch', { get() { throw new Error('fetch is off limits'); } });
  const requireFromRemote = (request) => require(path.join(REMOTE_DIR, request));
  vm.runInNewContext(fs.readFileSync(path.join(REMOTE_DIR, 'sw.js'), 'utf8'), { ...scope, self: scope, require: requireFromRemote, module: { exports: {} } });
  return { listeners, shown };
}

// What the person reads on a lock screen. The kind, kept for a tap, is not part of it.
const wordsOf = ({ title, options: { data: _kept, ...words } }) => JSON.stringify([title, words]);

test('the service worker has no fetch listener and no cache, and an alert says a count and nothing else', async () => {
  const { listeners, shown } = loadServiceWorker();
  assert.equal(listeners.has('fetch'), false);
  assert.deepEqual([...listeners.keys()].sort(), ['activate', 'install', 'notificationclick', 'push']);
  const waits = [];
  const data = { json: () => ({ event: 'approval_waiting', count: 2, surface: 'personal', timestamp: 1 }) };
  listeners.get('push')({ data, waitUntil: (promise) => waits.push(promise) });
  await Promise.all(waits);
  assert.equal(shown.length, 1);
  assert.match(shown[0].options.body, /2/);
  assert.equal(shown[0].options.tag, 'jenny-waiting');
  assert.doesNotMatch(wordsOf(shown[0]), /approval_waiting|personal/);
  assert.deepEqual({ ...shown[0].options.data }, { event: 'approval_waiting', session_id: '' }, 'kept for a tap: the kind, and no chat');
});

test('a push event without readable data still shows a plain alert and breaks nothing', async () => {
  const { listeners, shown } = loadServiceWorker();
  const waits = [];
  listeners.get('push')({ data: null, waitUntil: (promise) => waits.push(promise) });
  listeners.get('push')({ data: { json: () => { throw new Error('bad'); } }, waitUntil: (promise) => waits.push(promise) });
  await Promise.all(waits);
  assert.equal(shown.length, 2);
});

// H5: one lock-screen tag per kind, so a finished run never replaces an approval that still waits; a mention has words.
test('each alert kind has its own tag and its own plain words, and a Team mention names no one', async () => {
  const { listeners, shown } = loadServiceWorker();
  const waits = [];
  const kinds = ['approval_waiting', 'run_finished', 'team_mention', 'test'];
  for (const event of kinds) listeners.get('push')({ data: { json: () => ({ event, count: 1, surface: event === 'team_mention' ? 'team' : 'personal', timestamp: 1 }) }, waitUntil: (p) => waits.push(p) });
  await Promise.all(waits);
  assert.equal(shown.length, 4);
  assert.equal(new Set(shown.map((one) => one.options.tag)).size, 4, 'four kinds, four tags');
  assert.equal(shown[0].options.tag, 'jenny-waiting');
  const mention = shown[2];
  assert.equal(mention.options.body, 'Someone mentioned you in a team.');
  assert.notEqual(mention.options.body, 'Jenny has something for you.', 'not the generic words');
  assert.doesNotMatch(wordsOf(mention), /team_mention|surface/);
});
