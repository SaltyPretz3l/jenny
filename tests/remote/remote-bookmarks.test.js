'use strict';

// Bookmarks on a paired phone: the list, marking and unmarking from a message, and the ids one chat's snapshot carries.
// new-test-file: a new surface (remote-bookmarks-adapter.js, views/chats-bookmarks.js).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const { ElectronSessionStore } = require('../../services/backend/electron-session-store');
const contracts = require('../../services/remote/remote-contracts');
const { requirementFor } = require('../../services/remote/remote-authority');
const { createSessionAccess } = require('../../services/remote/remote-session-access');
const { createRemoteCommandRouter } = require('../../services/remote/remote-command-router');
const { createRemoteBookmarksAdapter } = require('../../services/remote/remote-bookmarks-adapter');
const { createDeviceActor } = require('../../services/remote/remote-policy');
const { createRemoteState } = require('../../renderer/remote/remote-state');
const { jt } = require('../../renderer/remote/remote-i18n');
const { createChatsView } = require('../../renderer/remote/views/chats-view');
const { createChatRoomView } = require('../../renderer/remote/views/chat-room-view');

const ACTOR = createDeviceActor({ deviceId: 'rdev_0123456789abcdef', label: 'Phone', transport: 'loopback_https', sessionEpoch: 'epoch1' });
const settle = () => new Promise((resolve) => { setTimeout(resolve, 10); });
const refused = (reason, detail) => (error) => error.reason === reason && (detail === undefined || error.detail === detail);
const at = (minute) => new Date(Date.UTC(2026, 11, 9, 0, minute)).toISOString();

const mark = (id, minute, extra = {}) => ({
  message_id: id, name: '', excerpt: `Excerpt ${id}`, role: 'user', message_at: at(minute), created_at: at(minute), ...extra,
});
const chat = (id, extra = {}) => ({ id, title: `Chat ${id}`, session_type: 'chat', lockdown: false, ...extra });

const HELPER_META = { schema_version: 1, helper_id: 'h1', parent_session_id: 'a', root_run_id: 'r1', depth: 1 };
const HIDDEN = [
  chat('locked', { lockdown: true, bookmarks: [mark('m_locked', 1)] }),
  chat('helper', { session_type: 'helper', helper_meta: HELPER_META, bookmarks: [mark('m_helper', 2)] }),
  chat('archived', { archived_at: at(0), bookmarks: [mark('m_archived', 3)] }),
  chat('going', { bookmarks: [mark('m_going', 4)] }),
];

// Summaries only: there is no transcript to open here, so the adapter cannot open one.
function world({ chats, flags = {}, writer } = {}) {
  const rows = new Map(chats.map((row) => [row.id, row]));
  const writes = [];
  const pushes = [];
  const backendService = {
    featureFlags: flags,
    emitSessionsChanged: (payload) => pushes.push(payload),
    sessionStore: { getSessionSummary: (id) => rows.get(id) || null, listSessions: () => [...rows.values()] },
    async setMessageBookmark(...args) {
      writes.push(args);
      return writer ? writer(...args) : { ok: true, session: rows.get(args[0]) };
    },
  };
  const sessionAccess = createSessionAccess({ backendService, lockdownGate: () => false });
  const adapter = createRemoteBookmarksAdapter({ backendService, sessionAccess });
  const run = (operation, params = {}) => adapter.handlers[operation](ACTOR, params);
  return { adapter, backendService, sessionAccess, run, writes, pushes };
}

test('the table: reading is for any phone, writing needs Full control, and a badly shaped payload is refused', () => {
  assert.equal(requirementFor('chats.bookmarks').level, 'standard');
  assert.equal(requirementFor('chats.bookmark').level, 'full');
  assert.doesNotThrow(() => contracts.validateParams('chats.bookmarks', {}));
  assert.doesNotThrow(() => contracts.validateParams('chats.bookmark', { session_id: 's1', message_id: 'm1', on: true }));
  for (const [operation, params] of [
    ['chats.bookmarks', { session_id: 's1' }], ['chats.bookmark', {}], ['chats.bookmark', { session_id: 's1', message_id: 'm1' }],
    ['chats.bookmark', { session_id: 's1', message_id: 'm1', on: 'yes' }], ['chats.bookmark', { session_id: 's1', message_id: 'm1', on: true, name: 'x' }],
  ]) assert.throws(() => contracts.validateParams(operation, params), refused('invalid_request', 'bad_params'), JSON.stringify(params));
});

test('the list is newest first, names fall back to the excerpt, and a chat the phone may not see is not in it', async () => {
  const w = world({ chats: [
    chat('a', { title: 'Tax\u0000notes', bookmarks: [mark('a1', 1, { name: 'My name' }), mark('a3', 30), mark('a2', 20, { excerpt: '' })] }),
    chat('jenny', { title: '', session_role: 'primary', bookmarks: [mark('j1', 10)] }),
    ...HIDDEN,
  ] });
  w.sessionAccess.leave('going');
  const data = await w.run('chats.bookmarks');
  assert.equal(data.enabled, true);
  assert.equal(data.more, false);
  assert.deepEqual(data.bookmarks.map((row) => row.message_id), ['a3', 'a2', 'j1', 'a1']);
  assert.deepEqual(data.bookmarks[3], { session_id: 'a', message_id: 'a1', title: 'Tax notes', name: 'My name', at: at(1) });
  assert.equal(data.bookmarks[0].name, 'Excerpt a3');
  assert.equal(data.bookmarks[1].name, '');
  assert.equal(data.bookmarks[2].title, 'Jenny');
});

test('the 201st is left out and said to be', async () => {
  const chats = [0, 1, 2].map((n) => chat(`c${n}`, { bookmarks: Array.from({ length: 67 }, (_, i) => mark(`m${n}_${i}`, n * 100 + i)) }));
  const data = await world({ chats }).run('chats.bookmarks');
  assert.equal(data.bookmarks.length, 200);
  assert.equal(data.more, true);
  assert.equal(data.bookmarks.some((row) => row.message_id === 'm0_0'), false, 'the oldest');
});

test('with the flag off the list is empty and says so', async () => {
  const w = world({ chats: [chat('a', { bookmarks: [mark('a1', 1)] })], flags: { message_bookmarks: false } });
  assert.deepEqual(await w.run('chats.bookmarks'), { enabled: false, bookmarks: [], more: false });
});

test('marking writes through the backend, answers what was asked and tells Desktop', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-remote-marks-'));
  const store = new ElectronSessionStore(path.join(root, 'sessions.json'), { writeDebounceMs: 0 });
  t.after(() => { store.dispose(); fs.rmSync(root, { recursive: true, force: true }); });
  const { id } = store.createSession({ title: 'A chat' });
  store.appendMessage(id, { id: 'q', role: 'user', content: 'Hello there.' });
  const pushes = [];
  const backendService = {
    featureFlags: {}, sessionStore: store, emitSessionsChanged: (payload) => pushes.push(payload),
    setMessageBookmark: async (...args) => store.setMessageBookmark(...args),
  };
  const adapter = createRemoteBookmarksAdapter({ backendService, sessionAccess: createSessionAccess({ backendService }) });
  const run = (params) => adapter.handlers['chats.bookmark'](ACTOR, { session_id: id, message_id: 'q', ...params });
  assert.deepEqual(await run({ on: true }), { on: true });
  assert.deepEqual(store.getSessionSummary(id).bookmarks.map((entry) => entry.message_id), ['q']);
  assert.deepEqual(adapter.markedIds(id), ['q']);
  assert.deepEqual(await run({ on: false }), { on: false });
  assert.deepEqual(adapter.markedIds(id), []);
  assert.deepEqual(pushes, [{ session_ids: [id] }, { session_ids: [id] }]);
  await assert.rejects(run({ message_id: 'gone', on: true }), refused('invalid_request', 'message_gone'));
  assert.equal(pushes.length, 2);
});

test('a chat the phone may not see is refused before the writer, and the writer\'s refusals are worded or closed', async () => {
  let answer = { ok: false, reason: 'full' };
  const w = world({ chats: [chat('a'), ...HIDDEN], writer: () => answer });
  w.sessionAccess.leave('going');
  for (const session_id of ['locked', 'helper', 'archived', 'going', 'nobody']) {
    await assert.rejects(w.run('chats.bookmark', { session_id, message_id: 'm1', on: true }), refused('not_found'), session_id);
  }
  assert.equal(w.writes.length, 0);
  const ask = () => w.run('chats.bookmark', { session_id: 'a', message_id: 'm1', on: true });
  await assert.rejects(ask(), refused('invalid_request', 'bookmarks_full'));
  for (const reason of ['not_saved', 'disabled', 'chat_not_found']) {
    answer = { ok: false, reason };
    await assert.rejects(ask(), refused('not_reachable'), reason);
  }
  answer = Promise.reject(new Error('C:\\secret'));
  await assert.rejects(ask(), refused('not_reachable'));
  assert.equal(w.pushes.length, 0);
});

test('a phone without Full control is refused the write and may read', async () => {
  const w = world({ chats: [chat('a', { bookmarks: [mark('a1', 1)] })] });
  const router = createRemoteCommandRouter({ handlers: w.adapter.handlers, fullControl: { stateFor: () => 'off', noteUse() {} } });
  const send = (operation, params) => router.dispatch(ACTOR, { v: 1, request_id: `req_${operation.replace('.', '_')}`, operation, params }, {});
  assert.equal((await send('chats.bookmarks', {})).data.bookmarks.length, 1);
  await assert.rejects(send('chats.bookmark', { session_id: 'a', message_id: 'a1', on: false }), refused('desktop_only', 'full_off'));
  assert.equal(w.writes.length, 0);
});

test('one chat\'s snapshot carries the ids of its marked messages and nothing else of them', async () => {
  const many = Array.from({ length: 120 }, (_, i) => mark(`m${i}`, i, { name: 'secret name' }));
  const w = world({ chats: [chat('a', { bookmarks: many }), ...HIDDEN] });
  const snapshot = w.adapter.withMarks(async () => ({ messages: [] }));
  const data = await snapshot(ACTOR, { session_id: 'a' }, {});
  assert.equal(data.bookmarked.length, 100);
  assert.deepEqual(data.messages, []);
  assert.doesNotMatch(JSON.stringify(data), /secret name|Excerpt/);
  w.backendService.featureFlags.message_bookmarks = false;
  assert.deepEqual((await snapshot(ACTOR, { session_id: 'a' }, {})).bookmarked, []);
  w.backendService.featureFlags.message_bookmarks = true;
  await assert.rejects(snapshot(ACTOR, { session_id: 'locked' }, {}), refused('not_found'));
});

// ---- the phone page: the list ----

const entry = (id, patch = {}) => ({ session_id: 'a', message_id: id, title: 'Tax notes', name: `Name ${id}`, at: '2026-12-09T10:00:00Z', ...patch });

function page() {
  const dom = new JSDOM('<!doctype html><body><div class="rp-app"><div id="host"></div></div></body>');
  const doc = dom.window.document;
  const state = createRemoteState({ storage: { getItem: () => null, setItem() {}, removeItem() {} } });
  return { dom, doc, state, host: doc.getElementById('host') };
}

function listRig({ answer, full = true } = {}) {
  const { dom, doc, state, host } = page();
  state.set({ sessions: [{ session_id: 'a', title: 'Chat a' }], sessionsLoaded: true, bootstrap: { projects: [] }, ...(full ? { full: { state: 'on' } } : {}) });
  const opened = [];
  const world = { asked: 0, answer };
  const transport = {
    async command(operation) {
      if (operation !== 'chats.bookmarks') return {};
      world.asked += 1;
      if (world.answer instanceof Error) throw world.answer;
      return world.answer;
    },
  };
  const nav = { go: (...args) => opened.push(args), back() {}, setHeader() {}, refresh: async () => {}, place: () => 0 };
  let view = null;
  const mount = () => {
    view = createChatsView({ state, transport, nav, jt, now: () => Date.parse('2026-12-09T12:00:00Z') });
    view.mount(host);
  };
  mount();
  const q = (selector) => host.querySelector(selector);
  return {
    dom, doc, state, world, opened, q,
    all: (selector) => [...host.querySelectorAll(selector)],
    results: () => q('[data-role="bookmarks-results"]'),
    async show() { q('[data-action="open-bookmarks"]').click(); await settle(); },
    remount: async () => { view.unmount(); mount(); await settle(); },
  };
}

test('the ribbon shows the list over the chats as text, and a bookmark opens its chat at the message', async () => {
  const hostile = '<img src=x onerror=alert(1)>';
  const w = listRig({ answer: { enabled: true, more: false, bookmarks: [entry('m1', { name: hostile }), entry('m2', { name: '' })] } });
  assert.equal(w.q('[data-action="open-bookmarks"]').getAttribute('aria-label'), 'Bookmarks');
  await w.show();
  const rows = w.all('[data-bookmark-id]');
  assert.equal(rows.length, 2);
  assert.ok(rows[0].textContent.includes(hostile));
  assert.equal(w.results().querySelector('img'), null);
  assert.match(rows[0].textContent, /Tax notes/);
  assert.match(rows[1].textContent, /Message from .*\d/);
  assert.equal(w.q('[data-role="bookmarks-count"]').textContent, '2 found');
  assert.ok(w.q('.rp-hits > .rp-stage').hasAttribute('inert'));
  rows[0].click();
  assert.deepEqual(w.opened, [['chat', { session_id: 'a', at: 'm1' }]]);
  await w.remount();
  assert.equal(w.all('[data-bookmark-id]').length, 2, 'Back returns to the list');
  w.q('[data-action="bookmarks-close"]').click();
  assert.equal(w.results(), null);
  assert.equal(w.q('.rp-hits > .rp-stage').hasAttribute('inert'), false);
  assert.equal(w.doc.activeElement, w.q('[data-action="open-bookmarks"]'));
});

test('empty, turned off, refused and tried again', async () => {
  const none = { enabled: true, more: false, bookmarks: [] };
  const w = listRig({ answer: none });
  await w.show();
  assert.match(w.results().textContent, /No bookmarks yet\.Bookmark a message on your PC, or from its menu here, to keep it\./);
  w.q('[data-action="bookmarks-close"]').click();
  w.world.answer = { enabled: false, more: false, bookmarks: [] };
  await w.show();
  assert.equal(w.results().textContent, 'Bookmarks are turned off on your PC.');
  w.q('[data-action="bookmarks-close"]').click();
  w.world.answer = Object.assign(new Error('down'), { reason: 'network' });
  await w.show();
  assert.equal(w.q('[data-role="bookmarks-problem"]').textContent, 'Could not reach your PC.');
  w.world.answer = none;
  w.q('[data-action="retry-bookmarks"]').click();
  await settle();
  assert.equal(w.q('[data-role="bookmarks-problem"]'), null);
  w.results().dispatchEvent(new w.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(w.results(), null);
  const plain = listRig({ answer: none, full: false });
  await plain.show();
  assert.match(plain.results().textContent, /Bookmark a message on your PC to keep it\./);
});

// ---- the phone page: one chat ----

const SESSION = 'sess_one';
const msg = (id, role, text) => ({ message_id: id, role, created_at: '2026-12-09T10:00:00Z', text, plain: true });

async function chatRig({ full = true, bookmarked = [], refusal = null } = {}) {
  const { doc, state, host } = page();
  const row = { session_id: SESSION, title: 'Tax notes', run_mode: 'ask', model: 'mock-v1' };
  state.set({ phase: 'ready', connection: 'open', sessions: [row], bootstrap: { models: [], projects: [], capabilities: {} }, ...(full ? { full: { state: 'on' } } : {}) });
  const sent = [];
  let reads = 0;
  const transport = {
    async command(operation, params) {
      if (operation === 'chats.bookmark') {
        sent.push(params);
        if (refusal) throw Object.assign(new Error('no'), refusal);
        return { on: params.on };
      }
      if (operation !== 'sessions.snapshot') return {};
      reads += 1;
      return {
        session: row, has_more: false, active_turn: null, bookmarked,
        messages: [msg('m1', 'user', 'First ask'), msg('m2', 'assistant', 'First answer'), msg('m3', 'user', 'Second ask'), msg('m4', 'assistant', 'Second answer')],
      };
    },
  };
  const nav = { go() {}, back() {}, setHeader() {}, refresh: async () => {} };
  const view = createChatRoomView({ state, transport, nav, jt, env: { deltaRenderMs: 0 } });
  view.mount(host, { session_id: SESSION });
  await settle();
  const q = (selector) => doc.querySelector(selector);
  return {
    q, sent, view, reads: () => reads,
    marked: () => [...host.querySelectorAll('[data-msg-id]')].filter((node) => node.querySelector('[data-role="bookmarked"]')).map((node) => node.getAttribute('data-msg-id')),
    async menuOf(id) {
      const node = q(`[data-msg-id="${id}"]`);
      const control = node.querySelector('[data-action="msg-options"], [data-action="msg-more"]');
      if (control) control.click();
      else node.querySelector('.rp-msg--you').dispatchEvent(new doc.defaultView.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      await settle();
    },
    choice: () => q('[data-role="sheet"]:not([data-leaving] *) [data-choice="bookmark"]'),
    // The row's own words, without the hidden line that waits for a reply to end.
    words: () => q('[data-role="sheet"]:not([data-leaving] *) [data-choice="bookmark"] .rp-set__t').firstChild.textContent,
    toast: () => q('[data-role="toast"]')?.textContent || '',
  };
}

test('a message and a reply are marked and unmarked from their menus, and the small mark follows without a reload', async () => {
  const w = await chatRig({ bookmarked: ['m1'] });
  assert.deepEqual(w.marked(), ['m1']);
  const reads = w.reads();
  await w.menuOf('m1');
  assert.equal(w.words(), 'Remove bookmark');
  w.choice().click();
  await settle();
  assert.deepEqual(w.marked(), []);
  assert.equal(w.toast(), 'Bookmark removed.');
  for (const id of ['m2', 'm3', 'm4']) {
    await w.menuOf(id);
    assert.equal(w.words(), 'Bookmark', id);
    w.choice().click();
    await settle();
  }
  assert.deepEqual(w.marked(), ['m2', 'm3', 'm4']);
  assert.equal(w.toast(), 'Bookmarked.');
  assert.deepEqual(w.sent.map((params) => [params.message_id, params.on]), [['m1', false], ['m2', true], ['m3', true], ['m4', true]]);
  assert.equal(w.reads(), reads);
  w.view.unmount();
});

test('a full chat and a message that is gone are said in words, and nothing is marked', async () => {
  for (const [detail, words] of [['bookmarks_full', 'This chat already has 100 bookmarks. Remove one first.'], ['message_gone', 'That message is no longer in this chat.']]) {
    const w = await chatRig({ refusal: { reason: 'invalid_request', detail } });
    await w.menuOf('m1');
    w.choice().click();
    await settle();
    assert.ok(w.q('.rp-app').textContent.includes(words), words);
    assert.deepEqual(w.marked(), []);
    w.view.unmount();
  }
});

test('without Full control there is no menu, and the marks still show', async () => {
  const w = await chatRig({ full: false, bookmarked: ['m2'] });
  assert.deepEqual(w.marked(), ['m2']);
  assert.equal(w.q('[data-action="msg-options"]'), null);
  assert.equal(w.q('[data-action="msg-more"]'), null);
  w.view.unmount();
});
