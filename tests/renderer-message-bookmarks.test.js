// new-test-file: a new surface (row 278 bookmarks): the ribbon on a message, one change, and the Chats sidebar's Bookmarks tab.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const bookmarksModule = require('../renderer/shell/renderer-message-bookmarks');
const bindings = require('../renderer/chat/renderer-chat-message-action-bindings');
const { createChatsPanelController } = require('../renderer/shell/renderer-chats-panel');
const { createTranscriptActionRenderer } = require('../renderer/chat/renderer-transcript-actions');
const { buildMessageActionModel } = require('../renderer/chat/chat-bubble-action-utils');
const { startInlineTitleEdit } = require('../renderer/inventory/inline-title-editor');
const actionButton = require('../renderer/inventory/action-button');
const segmentedControl = require('../renderer/inventory/segmented-control');

const settle = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };
const AT = '2026-12-20T10:00:00.000Z';
const mark = (id, day, extra = {}) => ({ message_id: id, name: '', excerpt: `About ${id}`, role: 'assistant', message_at: AT, created_at: `2026-12-${day}T10:00:00.000Z`, ...extra });
const chat = (id, bookmarks, extra = {}) => ({ id, title: `Chat ${id}`, updated_at: AT, created_at: AT, archived_at: null, project_id: 'p1', bookmarks, ...extra });

function setup(t, sessions, { flags = {}, answer } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="project"></div><div id="scope"></div><input id="search"><div id="groups"></div><div id="status"></div><main></main></body>');
  const document = dom.window.document;
  const byId = (id) => document.getElementById(id);
  const state = { sessions, sessionsRevision: 1, currentSessionId: 'a', ui: {}, features: { featureFlags: flags } };
  const calls = [];
  const toasts = [];
  const menus = [];
  const stored = structuredClone(sessions);
  dom.window.rendererChatMessageActionBindings = bindings;
  dom.window.rendererMessageBookmarks = bookmarksModule;
  dom.window.inventoryInlineTitleEditor = { startInlineTitleEdit };
  dom.window.requestAnimationFrame = () => 1;
  dom.window.cancelAnimationFrame = () => {};
  const sessionsBridge = {
    list: async () => stored,
    setBookmark: async (sessionId, messageId, change) => {
      calls.push([sessionId, messageId, change]);
      if (answer) return answer;
      const session = state.sessions.find((entry) => entry.id === sessionId);
      const rest = (session.bookmarks || []).filter((entry) => entry.message_id !== messageId);
      const old = (session.bookmarks || []).find((entry) => entry.message_id === messageId);
      const next = change.on === false ? rest : [...rest, { ...mark(messageId, '24'), ...old, ...(change.name === undefined ? {} : { name: change.name }), ...(change.created_at ? { created_at: change.created_at } : {}) }];
      return { ok: true, session: { id: sessionId, ...(next.length ? { bookmarks: next } : {}) } };
    },
  };
  dom.window.jennyShell = { sessions: sessionsBridge };
  const before = globalThis.jennyShell;
  globalThis.jennyShell = dom.window.jennyShell;
  globalThis.rendererChatMessageActionBindings = bindings;
  const errors = [];
  const { handleMessageActionClick } = bindings.createMessageActionBindings({ state, doc: document, appendClientLog() {}, showComposerActionError: (error) => errors.push(error.message) });
  const opened = [];
  const controller = createChatsPanelController({
    state, documentRef: document, windowRef: dom.window,
    dom: { projectRow: byId('project'), scopeSlot: byId('scope'), searchInput: byId('search'), conversationGroups: byId('groups'), status: byId('status') },
    inventory: { actionButton, segmentedControl, contextMenu: { show: (menu) => menus.push(menu) } },
    callbacks: { openSessionAtMessage: (...args) => opened.push(args), showToastMessage: (text, options) => toasts.push([text, options]), newChat() {} },
  });
  t.after(() => {
    controller.dispose();
    dom.window.close();
    globalThis.jennyShell = before;
    delete globalThis.rendererChatMessageActionBindings;
  });
  return {
    state, stored, calls, toasts, menus, errors, opened, controller, document, byId, handleMessageActionClick,
    rows: () => [...byId('groups').querySelectorAll('.chat-hit--mark')],
    names: () => [...byId('groups').querySelectorAll('.chat-hit--mark .session-row__title-text')].map((el) => el.textContent),
    async render() { controller.renderNow(); await settle(); controller.renderNow(); },
    async openTab() { controller.setScope('bookmarks'); await this.render(); await this.render(); },
    key: (element, key, extra = {}) => element.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra })),
  };
}

function hoverRow(message) {
  return createTranscriptActionRenderer({ buildMessageActionModel, escapeHtml: (text) => String(text) }).renderMessageHoverRow(message, {}, '', '');
}

test('the ribbon is last, says its state, and is on finished messages only', (t) => {
  const h = setup(t, [chat('a', [mark('m1', '10')])]);
  const html = hoverRow({ id: 'm1', role: 'assistant', content: 'Done.', status: 'complete' });
  const row = new JSDOM(html).window.document.querySelector('[data-hover-row]');
  const button = row.querySelector('.chat-hover-actions').lastElementChild;
  assert.deepEqual([button.dataset.messageAction, button.getAttribute('aria-pressed'), button.getAttribute('aria-label')], ['bookmark', 'true', 'Remove bookmark']);
  assert.equal(row.hasAttribute('data-bookmarked'), true);
  assert.match(hoverRow({ id: 'm2', role: 'user', content: 'Hi', status: 'complete' }), /aria-pressed="false"/);
  for (const message of [{ id: 'm3', role: 'assistant', content: 'Now', status: 'streaming' }, { id: 'm4', role: 'user', kind: 'steer', content: 'Go' }]) {
    assert.doesNotMatch(hoverRow(message), /data-message-action="bookmark"/);
  }
  h.state.features.featureFlags.message_bookmarks = false;
  assert.doesNotMatch(hoverRow({ id: 'm1', role: 'assistant', content: 'Done.', status: 'complete' }), /bookmark/);
});

test('a click marks the message at once and stores it; a refusal puts the ribbon back and says why', async (t) => {
  const h = setup(t, [chat('a', undefined)]);
  const main = h.document.querySelector('main');
  main.innerHTML = hoverRow({ id: 'm2', role: 'user', content: 'Hi', status: 'complete' });
  main.addEventListener('click', h.handleMessageActionClick);
  const button = main.querySelector('[data-message-action="bookmark"]');
  button.click();
  await settle();
  assert.deepEqual(h.calls, [['a', 'm2', { on: true }]]);
  assert.deepEqual([button.getAttribute('aria-pressed'), bindings.bookmarkState({ id: 'm2' }), bindings.bookmarksKey(h.state, 'a')], ['true', true, 'm2']);
  button.click();
  await settle();
  assert.deepEqual([button.getAttribute('aria-pressed'), bindings.bookmarkState({ id: 'm2' })], ['false', false]);

  const full = setup(t, [chat('a', undefined)], { answer: { ok: false, reason: 'full' } });
  const host = full.document.querySelector('main');
  host.innerHTML = hoverRow({ id: 'm2', role: 'user', content: 'Hi', status: 'complete' });
  host.addEventListener('click', full.handleMessageActionClick);
  host.querySelector('[data-message-action="bookmark"]').click();
  await settle();
  assert.equal(host.querySelector('[data-message-action="bookmark"]').getAttribute('aria-pressed'), 'false');
  assert.deepEqual(full.errors, ['This chat already has 100 bookmarks. Remove one first.']);
});

test('the tab lists every bookmark, newest first, and opens one at its message', async (t) => {
  const h = setup(t, [
    chat('a', [mark('m1', '10', { excerpt: '<img src=x>' }), mark('m2', '14', { name: 'Rates' })]),
    chat('b', [mark('m3', '12', { excerpt: '' })], { archived_at: AT, project_id: 'p2' }),
    chat('c', undefined),
  ]);
  await h.openTab();
  const [first, second, third] = h.names();
  assert.deepEqual([first, third], ['Rates', '<img src=x>']);
  assert.match(second, /^Message from /);
  assert.equal(h.byId('groups').querySelectorAll('img').length, 0);
  assert.deepEqual(h.rows().map((row) => row.querySelector('.chat-hit__where').textContent), ['Chat a', 'Chat b \u00b7 Archived', 'Chat a']);
  assert.equal(h.byId('status').textContent, '3 bookmarks');
  assert.equal(h.byId('scope').querySelector('[aria-checked="true"]').dataset.value, 'bookmarks');
  assert.deepEqual([...h.byId('scope').querySelectorAll('[data-value]')].map((tab) => tab.dataset.value), ['recent', 'bookmarks', 'archived']);
  h.rows()[0].querySelector('[data-message-open]').click();
  assert.deepEqual(h.opened, [['a', 'm2']]);

  h.controller.setProjectFilter('p2');
  await h.render();
  assert.equal(h.rows().length, 1);
  h.controller.setProjectFilter('p9');
  await h.render();
  assert.match(h.byId('groups').textContent, /No bookmarks in .*Choose All projects to see the rest\./);
});

test('a search from the tab looks through chats, and clearing it returns to the bookmarks', async (t) => {
  const h = setup(t, [chat('a', [mark('m1', '10')])]);
  await h.openTab();
  h.byId('search').value = 'x';
  await h.render();
  assert.equal(h.byId('scope').querySelector('[aria-checked="true"]').dataset.value, 'recent');
  assert.equal(h.rows().length, 0);
  h.byId('search').value = '';
  await h.render();
  assert.equal(h.rows().length, 1);
});

test('the menu and keys rename and remove; an empty name goes back to the automatic one; Undo restores', async (t) => {
  const h = setup(t, [chat('a', [mark('m1', '10', { name: 'Old' }), mark('m2', '11')])]);
  await h.openTab();
  const row = h.rows()[1];
  row.querySelector('[data-bookmark-menu]').click();
  assert.deepEqual(h.menus[0].items.map((item) => item.label), ['Rename', 'Remove bookmark']);
  h.key(row.querySelector('[data-message-open]'), 'F2');
  const input = row.querySelector('input');
  assert.equal(input.value, 'Old');
  input.value = '';
  h.key(input, 'Enter');
  await h.render();
  assert.deepEqual([h.calls[0][2], h.names()], [{ on: true, name: '' }, ['About m2', 'About m1']]);

  h.rows()[1].querySelector('[data-message-open]').focus();
  h.key(h.document.activeElement, 'Delete');
  await h.render();
  assert.deepEqual(h.names(), ['About m2']);
  assert.equal(h.document.activeElement.dataset.messageOpen, 'm2', 'the focus goes to a neighbour');
  assert.equal(h.toasts[0][0], 'Bookmark removed.');
  h.toasts[0][1].actions[0].onClick();
  await h.render();
  assert.deepEqual([h.names(), h.calls[2][2].created_at], [['About m2', 'About m1'], '2026-12-10T10:00:00.000Z']);
});

test('opening the tab picks up what an edit removed; the flag hides the tab', async (t) => {
  const h = setup(t, [chat('a', [mark('m1', '10'), mark('m2', '11')])]);
  delete h.stored[0].bookmarks;
  await h.openTab();
  assert.match(h.byId('groups').textContent, /No bookmarks yet\./);
  h.state.features.featureFlags.message_bookmarks = false;
  await h.render();
  assert.equal(h.byId('scope').querySelector('[data-value="bookmarks"]'), null);
  assert.equal(h.byId('groups').querySelectorAll('[data-session-open]').length, 1);
});

// ---- Team messages: the member's own private bookmarks, listed among the chats' (renderer-team-bookmarks.js)

const TEAM_ID = 'team_BBBBBBBBBBBBBBBBBBBBBB';
const teamMark = (target, day, extra = {}) => ({ team_id: TEAM_ID, target, name: '', excerpt: 'Team words.', place: 'Studio \u00b7 #team', message_at: AT, created_at: `2026-12-${day}T10:00:00.000Z`, ...extra });
const channelAt = { channel_id: 'chan_team', seq: 4, message_id: 'msg_a', root_id: null };
const replyAt = { channel_id: 'chan_team', seq: 6, message_id: 'msg_b', root_id: 'msg_a' };
const chatAt = { session_id: 'sess_1', message_id: 'm9' };

function teamSetup(t, list, { flags = { team: true }, sessions = [chat('a', [mark('m1', '12')])], refuse = false } = {}) {
  const h = setup(t, sessions, { flags });
  const win = h.document.defaultView;
  const stored = structuredClone(list);
  const sent = [];
  const reads = [];
  const intents = [];
  const views = [];
  win.jennyShell.team = {
    bookmarksList: async () => { reads.push(1); if (refuse) throw new Error('nope'); return { ok: true, bookmarks: structuredClone(stored) }; },
    bookmarkSet: async (payload) => {
      sent.push(payload);
      const at = stored.findIndex((entry) => entry.target.message_id === payload.target.message_id);
      if (payload.on === false) stored.splice(at, 1);
      else if (at >= 0) Object.assign(stored[at], payload.name === undefined ? {} : { name: payload.name });
      else stored.push(teamMark(payload.target, '10', { name: payload.name, excerpt: payload.excerpt, place: payload.place, message_at: payload.message_at, created_at: payload.created_at }));
      return { ok: true };
    },
  };
  win.rendererTopNavShellController = { openTeamView: (options) => { views.push(options); return true; } };
  win.rendererTeamNotify = { request: (intent) => { intents.push(intent); return true; } };
  return { ...h, stored, sent, reads, intents, views };
}

test('Team bookmarks sit among the chats\u2019, newest first, their place as the second line, host text as text', async (t) => {
  const h = teamSetup(t, [teamMark(channelAt, '14', { excerpt: '<img src=x>', place: '<b>Studio</b> \u00b7 #team' }), teamMark(chatAt, '11', { name: 'Named' })]);
  await h.openTab();
  assert.deepEqual(h.names(), ['<img src=x>', 'About m1', 'Named']);
  assert.equal(h.byId('groups').querySelectorAll('img, b').length, 0);
  assert.equal(h.rows()[0].querySelector('.chat-hit__where').textContent, '<b>Studio</b> \u00b7 #team');
  assert.equal(h.byId('status').textContent, '3 bookmarks');
  h.controller.setProjectFilter('p1');
  await h.render();
  assert.deepEqual(h.names(), ['About m1'], 'no Team row under a project filter');
});

test('with the Team flag off they are not read, and a failed read leaves them out', async (t) => {
  const off = teamSetup(t, [teamMark(channelAt, '14')], { flags: {} });
  await off.openTab();
  assert.deepEqual([off.names(), off.reads.length], [['About m1'], 0]);
  const failed = teamSetup(t, [teamMark(channelAt, '14')], { refuse: true });
  await failed.openTab();
  assert.deepEqual(failed.names(), ['About m1']);
});

test('a channel message, a thread reply and a Project Chat message each open where they are', async (t) => {
  const h = teamSetup(t, [teamMark(channelAt, '23'), teamMark(replyAt, '22'), teamMark(chatAt, '21')], { sessions: [] });
  await h.openTab();
  for (const row of h.rows()) { row.querySelector('[data-message-open]').click(); await settle(); }
  assert.deepEqual(h.opened, [], 'never the desktop chat opener');
  assert.deepEqual(h.views[0], { wait: true });
  assert.deepEqual(h.intents, [
    { kind: 'open', teamId: TEAM_ID, channelId: 'chan_team', messageId: 'msg_a', seq: 4, threadRootId: '' },
    { kind: 'open', teamId: TEAM_ID, channelId: 'chan_team', messageId: 'msg_b', seq: 6, threadRootId: 'msg_a' },
    { kind: 'conversation', teamId: TEAM_ID, sessionId: 'sess_1', messageId: 'm9' },
  ]);
});

test('a Team row renames, removes and undoes through bookmarkSet, by menu and keys', async (t) => {
  const h = teamSetup(t, [teamMark(channelAt, '14', { name: 'Old' })], { sessions: [] });
  await h.openTab();
  h.key(h.rows()[0].querySelector('[data-message-open]'), 'F2');
  const input = h.rows()[0].querySelector('input');
  input.value = 'New';
  h.key(input, 'Enter');
  await h.render();
  assert.deepEqual([h.sent[0], h.names()], [{ team_id: TEAM_ID, target: channelAt, on: true, name: 'New' }, ['New']]);
  h.key(h.rows()[0].querySelector('[data-message-open]'), 'Delete');
  await h.render();
  assert.deepEqual([h.sent[1], h.names(), h.toasts[0][0]], [{ team_id: TEAM_ID, target: channelAt, on: false }, [], 'Bookmark removed.']);
  h.toasts[0][1].actions[0].onClick();
  await h.render();
  assert.deepEqual(h.sent[2], { team_id: TEAM_ID, target: channelAt, on: true, name: 'New', excerpt: 'Team words.', place: 'Studio \u00b7 #team', message_at: AT, created_at: '2026-12-14T10:00:00.000Z' });
  assert.deepEqual(h.names(), ['New']);
});

test('a change made in this window is read again', async (t) => {
  const h = teamSetup(t, [], { sessions: [] });
  await h.openTab();
  assert.match(h.byId('groups').textContent, /No bookmarks yet\./);
  h.stored.push(teamMark(channelAt, '14'));
  bookmarksModule.teamChanged();
  await h.render();
  assert.deepEqual(h.names(), ['Team words.']);
});

test('JB-677: an older Team read that answers last does not bring the old list back', async (t) => {
  const h = teamSetup(t, [teamMark(channelAt, '14', { name: 'Old' })], { sessions: [] });
  await h.openTab();
  const { team } = h.document.defaultView.jennyShell;
  const answers = [];
  team.bookmarksList = () => new Promise((resolve) => { answers.push(resolve); });
  const listOf = (name) => ({ ok: true, bookmarks: [teamMark(channelAt, '14', { name })] });
  bookmarksModule.teamChanged();
  bookmarksModule.teamChanged();
  await settle();
  assert.equal(answers.length, 2);
  answers[1](listOf('New'));
  await settle();
  answers[0](listOf('Stale'));
  await settle();
  await h.render();
  assert.deepEqual(h.names(), ['New']);
});

test('500 chats with bookmarks page 100 at a time and unchanged rows are kept', async (t) => {
  const h = setup(t, Array.from({ length: 500 }, (_v, index) => chat(`s${index}`, [mark(`m${index}`, '10')])));
  await h.openTab();
  assert.equal(h.rows().length, 100);
  const [node] = h.rows();
  for (let page = 0; page < 5; page += 1) { h.controller.loadMore(); await h.render(); }
  assert.equal(h.rows().length, 500);
  assert.equal(h.rows()[0], node);
});
