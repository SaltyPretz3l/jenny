'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const searchModule = require('../renderer/shell/renderer-chats-panel-search');
const { createChatsPanelController } = require('../renderer/shell/renderer-chats-panel');
const actionButton = require('../renderer/inventory/action-button');
const segmentedControl = require('../renderer/inventory/segmented-control');

const settle = async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve(); };

/** Timers run by hand, and one unanswered promise per request. */
function fakeSearch() {
  const timers = new Map();
  const requests = [];
  let ids = 0;
  return {
    requests,
    timers,
    fire() { const due = [...timers.values()]; timers.clear(); due.forEach((fn) => fn()); },
    deps: {
      search: (payload) => new Promise((resolve, reject) => requests.push({ payload, resolve, reject })),
      setTimer: (fn) => { ids += 1; timers.set(ids, fn); return ids; },
      clearTimer: (id) => timers.delete(id),
    },
  };
}

test('waits after the last key, asks twice inside a project, and drops a late answer', async () => {
  const fake = fakeSearch();
  let answers = 0;
  const search = searchModule.createMessageSearch({ ...fake.deps, onAnswer: () => { answers += 1; } });
  assert.deepEqual(search.ask('re', 'p1'), { status: 'pending' });
  assert.deepEqual(search.ask('red', 'p1'), { status: 'pending' });
  assert.equal(fake.timers.size, 1, 'the earlier key asks for nothing');
  fake.fire();
  await settle();
  assert.deepEqual(fake.requests.map((r) => r.payload), [{ query: 'red', projectId: '' }, { query: 'red', projectId: 'p1' }]);

  search.ask('redo', '');
  fake.requests.forEach((r) => r.resolve({ status: 'ok', hits: [{}], capped: false }));
  await settle();
  assert.equal(answers, 0, 'an answer to an older query is dropped');
  assert.deepEqual(search.ask('redo', ''), { status: 'pending' });

  fake.fire();
  await settle();
  assert.equal(fake.requests.length, 3, 'one request without a project');
  fake.requests[2].reject(new Error('gone'));
  await settle();
  assert.deepEqual([answers, search.ask('redo', '')], [1, { status: 'not_ready' }]);
});

const chat = (id, title, extra = {}) => ({ id, title, updated_at: '2026-12-20T10:00:00.000Z', created_at: '2026-12-20T10:00:00.000Z', archived_at: null, project_id: 'p1', ...extra });

function panel(t, { sessions, bridge }) {
  const dom = new JSDOM('<!doctype html><body><div id="scope"></div><input id="search"><div id="groups"></div><div id="status"></div></body>');
  const fake = fakeSearch();
  const opened = [];
  const byId = (id) => dom.window.document.getElementById(id);
  const windowRef = {
    Event: dom.window.Event,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    setTimeout: (fn) => fake.deps.setTimer(fn),
    clearTimeout: fake.deps.clearTimer,
    rendererChatsPanelSearch: searchModule,
    jennyShell: { sessions: bridge === false ? {} : { searchMessages: fake.deps.search } },
  };
  const controller = createChatsPanelController({
    state: { sessions, currentSessionId: '', ui: {} },
    documentRef: dom.window.document,
    windowRef,
    dom: { scopeSlot: byId('scope'), searchInput: byId('search'), conversationGroups: byId('groups'), status: byId('status') },
    inventory: { actionButton, segmentedControl },
    callbacks: { openSessionAtMessage: (...args) => opened.push(args) },
  });
  t.after(() => { controller.dispose(); dom.window.close(); });
  return {
    controller, fake, opened, byId, dom,
    all: (selector) => [...byId('groups').querySelectorAll(selector)],
    text: () => byId('groups').textContent,
    async type(query) {
      byId('search').value = query;
      controller.renderNow();
      await settle(); // the module arrives
      controller.renderNow();
      fake.fire();
      await settle();
    },
    async answer(hits, capped = false) {
      fake.requests.splice(0).forEach((r) => r.resolve({ status: 'ok', hits, capped }));
      await settle();
      controller.renderNow();
    },
  };
}

const hit = (session_id, snippet) => ({ session_id, message_id: `${session_id}-m`, role: 'user', created_at: '2026-12-20T10:00:00.000Z', snippet });

test('a match inside a message is a row that opens it, with markup in the text shown as text', async (t) => {
  const h = panel(t, { sessions: [chat('one', 'Zoo <img src=x>'), chat('two', 'Résumé notes')] });
  await h.type('résumé pan');
  assert.equal(h.all('[data-chats-empty]').length, 0, 'nothing claims there is no match before messages answer');
  assert.equal(h.byId('status').textContent, '');
  await h.answer([hit('one', '<img src=x onerror=alert(1)> my resume and the pandas')]);
  assert.equal(h.all('img').length, 0);
  const [row] = h.all('.chat-hit');
  assert.match(row.textContent, /Zoo <img src=x>.*<img src=x onerror=alert\(1\)> my resume and the pandas/s);
  assert.deepEqual([...row.querySelectorAll('mark')].map((m) => m.textContent), ['resume', 'pan'], 'accents do not matter; the last word may be unfinished');
  assert.equal(h.byId('status').textContent, '0 chat names, 1 messages');
  row.querySelector('button').click();
  assert.deepEqual(h.opened, [['one', 'one-m']]);
  assert.equal(row.querySelector('button').getAttribute('tabindex'), '0', 'with no chat rows the first match holds the Tab stop');
  const node = row.querySelector('button');
  h.controller.renderNow();
  assert.equal(h.all('.chat-hit button')[0], node, 'an unchanged row is not rebuilt');
});

test('matches outside the view are counted, then added on request with where they are', async (t) => {
  const h = panel(t, { sessions: [chat('one', 'Panda care'), chat('old', 'Panda archive', { archived_at: '2026-12-01T00:00:00.000Z' })] });
  await h.type('panda');
  await h.answer([hit('old', 'a panda')]);
  assert.deepEqual(h.all('.session-row__title-text').map((el) => el.innerHTML), ['<mark>Panda</mark> care']);
  const button = h.all('[data-chats-elsewhere] button')[0];
  assert.equal(button.textContent.trim(), 'Show 2 more in Archived');
  const [open] = h.all('[data-session-open]');
  button.click();
  assert.equal(h.all('[data-chats-elsewhere]').length, 0);
  assert.equal(h.all('.conversation-item').length, 2);
  assert.match(h.all('.chat-hit__where')[0].textContent, /· Archived$/);
  assert.equal(h.dom.window.document.activeElement.dataset.sessionId, 'old', 'focus goes to the first row that brought');
  await h.type('pan');
  assert.equal(h.all('.session-row__title-text')[0].innerHTML, '<mark>Pan</mark>da care');
  assert.equal(h.all('[data-session-open]')[0], open, 'typing re-marks a title without rebuilding its row');
  await h.type('pandas');
  await h.answer([hit('old', 'pandas')], true);
  assert.equal(h.all('[data-chats-elsewhere] button')[0].textContent.trim(), 'Show more matches elsewhere', 'a new query is filtered again');
  await h.type('panda');
  await h.answer([hit('old', 'a panda')]);
  assert.equal(h.all('[data-chats-elsewhere]').length, 1, 'and so is the first one when it comes back');
});

test('says what was not searched, and that nothing was found', async (t) => {
  const off = panel(t, { sessions: [chat('one', 'Panda care')], bridge: false });
  await off.type('panda');
  assert.equal(off.byId('groups').firstElementChild.textContent, 'Only chat names were searched.');
  assert.equal(off.all('[data-chats-group]').length, 1);
  await off.type('zebra');
  assert.match(off.text(), /No chat name matches “zebra”\.Only chat names were searched\./);
  await off.type('');
  assert.equal(off.all('[data-chats-note]').length, 0);

  const on = panel(t, { sessions: [chat('one', 'Panda care')] });
  await on.type('Zebra');
  await on.answer([]);
  assert.match(on.text(), /Nothing found for “Zebra”\.Searched chat names and messages\./);
  assert.ok(on.all('[data-chats-empty-action="search"]').length, 'Clear search stays');
});

test('clearing the search gives the list back where it was', async (t) => {
  const h = panel(t, { sessions: Array.from({ length: 150 }, (_, i) => chat(`s${i}`, `Chat ${i}`)) });
  h.controller.renderNow();
  h.controller.loadMore();
  h.controller.renderNow();
  h.byId('groups').scrollTop = 640;
  h.byId('search').value = 'chat 1';
  h.controller.renderSessions({ resetLimit: true });
  h.controller.renderNow();
  assert.equal(h.byId('groups').scrollTop, 0);
  h.byId('search').value = '';
  h.controller.renderSessions({ resetLimit: true });
  h.controller.renderNow();
  assert.deepEqual([h.byId('groups').scrollTop, h.all('.conversation-item').length], [640, 150]);
});
