'use strict';

// Managing chats from the phone's list (row 277, Wave 2): the chat's sheet, a long press, the line with Undo and the
// archived chats.
// new-test-file: the chat list's test file is near the line cap, and this is a new surface (the chat's sheet).

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const { createRemoteState } = require('../../renderer/remote/remote-state');
const { jt } = require('../../renderer/remote/remote-i18n');
const { createChatsView } = require('../../renderer/remote/views/chats-view');
const { createChatActions } = require('../../renderer/remote/views/chat-actions');
const { showToast } = require('../../renderer/remote/remote-toast');

const PROJECTS = [{ project_id: 'p1', name: 'Tax notes' }, { project_id: 'p2', name: 'Garden' }];

function chat(id, patch = {}) {
  return {
    session_id: id, project_id: 'project_general', title: `Chat ${id}`, updated_at: '2026-12-09T10:00:00Z', run_mode: 'ask', model: '',
    is_running: false, waiting_count: 0, is_primary_jenny: false, pinned: false, ...patch,
  };
}

function manualTimers() {
  const waiting = new Map();
  let next = 0;
  return {
    setTimer: (fn, ms) => { next += 1; waiting.set(next, { fn, ms }); return next; },
    clearTimer: (id) => { waiting.delete(id); },
    waits: () => [...waiting.values()].map((timer) => timer.ms),
    run: (ms) => {
      for (const [id, timer] of [...waiting]) {
        if (ms !== undefined && timer.ms !== ms) continue;
        waiting.delete(id);
        timer.fn();
      }
    },
  };
}

const settle = () => new Promise((resolve) => { setTimeout(resolve, 5); });
const refusal = (reason, detail = '') => Object.assign(new Error(reason), { reason, detail });

function mount({
  rows = [chat('a'), chat('b')], full = true, projects = PROJECTS, answers = {}, cursor = null,
} = {}) {
  const dom = new JSDOM('<!doctype html><body><div class="rp-app"><div id="host"></div></div></body>');
  const doc = dom.window.document;
  const state = createRemoteState({ storage: { getItem: () => null, setItem() {}, removeItem() {} } });
  state.set({
    sessions: rows, sessionsLoaded: true, sessionsNextCursor: cursor, bootstrap: { projects }, full: full ? { state: 'on' } : null,
  });
  const calls = [];
  const transport = {
    command: async (operation, params) => {
      calls.push([operation, params]);
      const answer = answers[operation];
      return answer ? answer(params) : {};
    },
  };
  const timers = manualTimers();
  const opened = [];
  const refreshed = [];
  const backs = [];
  const nav = {
    place: () => 'chats', go: (...args) => opened.push(args), back: () => backs.push(true), refresh: async (what) => { refreshed.push(what); }, setHeader: ({ trailing }) => doc.body.append(trailing),
  };
  const host = doc.getElementById('host');
  const w = {
    dom, doc, state, host, timers, calls, opened, refreshed, backs, nav, transport,
    q: (selector) => doc.querySelector(selector),
    all: (selector) => [...doc.querySelectorAll(selector)],
    row: (id) => doc.querySelector(`[data-session-id="${id}"]`),
    ids: () => [...doc.querySelectorAll('[data-role="chat-list"] [data-session-id]')].map((node) => node.getAttribute('data-session-id')),
    tap(selector) {
      const node = doc.querySelector(selector);
      assert.ok(node, `missing ${selector}`);
      node.click();
    },
    sheetTitle: () => doc.querySelector('[data-role="sheet"] h2')?.textContent ?? null,
    sheets: () => doc.querySelectorAll('[data-role="sheet"]').length,
    rowsOfSheet: () => [...doc.querySelectorAll('[data-role="sheet"] [data-manage]')].map((node) => node.getAttribute('data-manage')),
    toast: () => doc.querySelector('[data-role="toast"]'),
    pointer(node, type, x = 10, y = 10, button = 0) {
      const event = new dom.window.MouseEvent(type, {
        bubbles: true, cancelable: true, clientX: x, clientY: y, button,
      });
      node.dispatchEvent(event);
      return event;
    },
    hold(id) {
      const node = w.row(id);
      assert.ok(node, `missing row ${id}`);
      w.pointer(node, 'pointerdown');
      timers.run(500);
      w.pointer(node, 'pointerup');
    },
  };
  w.view = createChatsView({ state, transport, nav, jt, ...timers });
  w.view.mount(host);
  return w;
}

test('a long press opens the chat\'s sheet, and the tap that ends it opens no chat', () => {
  const w = mount();
  const node = w.row('a');
  w.pointer(node, 'pointerdown');
  assert.ok(w.timers.waits().includes(500));
  w.timers.run(500);
  w.pointer(node, 'pointerup');
  const touchend = new w.dom.window.Event('touchend', { bubbles: true, cancelable: true });
  node.dispatchEvent(touchend);
  assert.equal(touchend.defaultPrevented, true, 'the phone makes no tap of it over the sheet');
  node.click();
  assert.equal(w.sheetTitle(), 'Chat a');
  assert.deepEqual(w.opened, []);
  w.tap('[data-action="sheet-close"]');
  w.pointer(node, 'pointerdown');
  w.pointer(node, 'pointerup');
  node.click();
  assert.deepEqual(w.opened, [['chat', { session_id: 'a' }]], 'a tap still opens the chat');
  assert.equal(w.sheets(), 0);
});

test('movement, a scroll, a cancel or a lift ends the press', () => {
  const w = mount();
  const node = w.row('a');
  const ends = [
    () => w.pointer(node, 'pointermove', 10, 25),
    () => w.pointer(node, 'pointerup'),
    () => w.pointer(node, 'pointercancel'),
    () => w.host.dispatchEvent(new w.dom.window.Event('scroll')),
  ];
  for (const end of ends) {
    w.pointer(node, 'pointerdown');
    end();
    assert.ok(!w.timers.waits().includes(500));
  }
  w.pointer(node, 'pointerdown');
  w.pointer(node, 'pointermove', 14, 14);
  assert.ok(w.timers.waits().includes(500), 'a finger that trembles still holds');
});

test('the context menu opens the sheet once, and a key press afterwards opens the chat again', () => {
  const w = mount();
  const node = w.row('a');
  assert.equal(w.pointer(node, 'contextmenu').defaultPrevented, true);
  assert.equal(w.sheets(), 1);
  w.pointer(node, 'contextmenu');
  assert.equal(w.sheets(), 1);
  w.tap('[data-action="sheet-close"]');
  node.dispatchEvent(new w.dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  node.click();
  assert.equal(w.opened.length, 1);
});

test('without Full control there is no long press, no sheet and no Archived chats', () => {
  const w = mount({ full: false });
  const node = w.row('a');
  w.pointer(node, 'pointerdown');
  assert.ok(!w.timers.waits().includes(500));
  assert.equal(w.pointer(node, 'contextmenu').defaultPrevented, false);
  assert.equal(w.sheets(), 0);
  assert.equal(w.q('[data-action="archived"]'), null);
  w.state.set({ full: { state: 'on' } });
  assert.ok(w.q('[data-action="archived"]'));
  w.state.set({ full: { state: 'off' } });
  assert.equal(w.q('[data-action="archived"]'), null);
});

test('pinned chats come first in their group, with a glyph and a word, and groups keep their order', () => {
  const rows = [
    chat('new', { updated_at: '2026-12-09T11:00:00Z' }),
    chat('old', { updated_at: '2026-12-09T08:00:00Z', pinned: true }),
    chat('t', { project_id: 'p1', updated_at: '2026-12-09T10:00:00Z' }),
  ];
  const w = mount({ rows });
  assert.deepEqual(w.ids(), ['old', 'new', 't']);
  assert.ok(w.row('old').querySelector('[data-rp-icon="pin"]'));
  assert.equal(w.row('old').querySelector('.rp-sr').textContent, 'Pinned');
  assert.equal(w.row('old').querySelector('.rp-row__title').textContent, 'Chat old');
  assert.equal(w.row('new').querySelector('[data-rp-icon="pin"]'), null);
  const kept = w.row('new');
  w.state.set({ sessions: rows.map((row) => ({ ...row })) });
  assert.equal(w.row('new'), kept);
});

test('the sheet offers its rows in order, fewer for Jenny\'s chat, and the chat screen\'s two first', () => {
  const w = mount({ rows: [chat('jenny', { is_primary_jenny: true }), chat('a', { project_id: 'p1' })] });
  w.hold('a');
  assert.deepEqual(w.rowsOfSheet(), ['rename', 'pin', 'move', 'export', 'made', 'edits', 'archive', 'delete']);
  assert.match(w.q('[data-manage="move"]').textContent, /Tax notes/);
  w.hold('jenny');
  assert.equal(w.sheets(), 1);
  assert.equal(w.sheetTitle(), 'Jenny');
  assert.deepEqual(w.rowsOfSheet(), ['rename', 'pin', 'export', 'made', 'edits']);
  const picked = [];
  const actions = createChatActions({ state: w.state, transport: w.transport, nav: w.nav, jt, ...w.timers });
  actions.open(w.doc, w.host, chat('jenny', { is_primary_jenny: true }), { how: () => picked.push('how'), work: () => picked.push('work') });
  assert.deepEqual(w.rowsOfSheet().slice(-7), ['how', 'work', 'rename', 'pin', 'export', 'made', 'edits']);
  w.tap('[data-manage="work"]');
  assert.deepEqual(picked, ['work']);
  actions.close();
});

test('Rename sends the new name, keeps the text on a refusal and shows the answered row', async () => {
  let refuse = true;
  const w = mount({
    answers: {
      'chats.rename': ({ title }) => {
        if (refuse) throw refusal('session_busy');
        return { session: chat('a', { title }) };
      },
    },
  });
  w.hold('a');
  w.tap('[data-manage="rename"]');
  const input = w.q('[data-role="sheet"] .inv-text-field-control');
  const save = w.q('[data-action="save-title"]');
  assert.equal(input.value, 'Chat a');
  assert.equal(save.disabled, true, 'unchanged');
  const type = (value) => { input.value = value; input.dispatchEvent(new w.dom.window.Event('input')); };
  type('   ');
  assert.equal(save.disabled, true, 'empty');
  type('  Taxes ');
  save.click();
  await settle();
  assert.match(w.q('[data-role="sheet"] [data-role="notice"]').textContent, /working in this chat/);
  assert.equal(input.value, '  Taxes ');
  refuse = false;
  save.click();
  await settle();
  assert.deepEqual(w.calls.at(-1), ['chats.rename', { session_id: 'a', title: 'Taxes' }]);
  assert.equal(w.sheets(), 0);
  assert.equal(w.row('a').querySelector('.rp-row__title').textContent, 'Taxes');
  assert.deepEqual(w.state.get().sessions.map((row) => row.session_id), ['a', 'b']);
});

test('Pin and Move send their command and show the answered row', async () => {
  const w = mount({
    answers: {
      'chats.pin': ({ session_id: id, on }) => ({ session: chat(id, { pinned: on }) }),
      'chats.move': ({ session_id: id, project_id: project }) => ({ session: chat(id, { project_id: project }) }),
    },
  });
  w.hold('b');
  w.tap('[data-manage="pin"]');
  await settle();
  assert.deepEqual(w.calls.at(-1), ['chats.pin', { session_id: 'b', on: true }]);
  assert.deepEqual(w.ids(), ['b', 'a']);
  w.hold('b');
  assert.match(w.q('[data-manage="pin"]').textContent, /Unpin/);
  w.tap('[data-manage="move"]');
  assert.equal(w.q('[data-project-id="project_general"]').getAttribute('aria-pressed'), 'true');
  w.tap('[data-project-id="p2"]');
  await settle();
  assert.deepEqual(w.calls.at(-1), ['chats.move', { session_id: 'b', project_id: 'p2' }]);
  assert.equal(w.sheets(), 0);
  assert.equal(w.row('b').closest('.rp-group').querySelector('.rp-group__name').textContent, 'Garden');
});

test('Archive takes the chat out at once, and Undo brings it back where it was', async () => {
  const w = mount({ answers: { 'chats.archive': ({ on }) => ({ archived: on }) } });
  w.hold('a');
  w.tap('[data-manage="archive"]');
  await settle();
  assert.deepEqual(w.calls.at(-1), ['chats.archive', { session_id: 'a', on: true }]);
  assert.equal(w.row('a'), null);
  assert.equal(w.sheets(), 0);
  assert.match(w.toast().textContent, /Archived Chat a\./);
  assert.equal(w.toast().getAttribute('aria-hidden'), null);
  w.tap('[data-action="toast-action"]');
  await settle();
  assert.deepEqual(w.calls.at(-1), ['chats.archive', { session_id: 'a', on: false }]);
  assert.deepEqual(w.ids(), ['a', 'b']);
  assert.deepEqual(w.refreshed, [['sessions']]);
  assert.equal(w.toast(), null);
});

test('Delete asks first, then offers Undo for as long as the PC says', async () => {
  const w = mount({ answers: { 'chats.delete': () => ({ undo_ms: 6000 }), 'chats.delete_undo': () => ({ kept: true }) } });
  w.hold('a');
  w.tap('[data-manage="delete"]');
  assert.equal(w.sheetTitle(), 'Delete Chat a?');
  assert.match(w.q('[data-role="sheet"]').textContent, /cannot be undone after a few seconds/);
  w.tap('[data-action="keep-chat"]');
  assert.equal(w.sheets(), 0);
  assert.equal(w.calls.length, 0);
  w.hold('a');
  w.tap('[data-manage="delete"]');
  w.tap('[data-action="delete-chat"]');
  await settle();
  assert.deepEqual(w.calls.at(-1), ['chats.delete', { session_id: 'a' }]);
  assert.equal(w.row('a'), null);
  assert.match(w.toast().textContent, /Deleted Chat a\./);
  assert.ok(w.timers.waits().includes(6000));
  w.tap('[data-action="toast-action"]');
  await settle();
  assert.deepEqual(w.calls.at(-1), ['chats.delete_undo', { session_id: 'a' }]);
  assert.deepEqual(w.ids(), ['a', 'b']);
  assert.deepEqual(w.refreshed, [['sessions']]);
});

test('an Undo that came too late says so and brings nothing back', async () => {
  const w = mount({ answers: { 'chats.delete': () => ({ undo_ms: 6000 }), 'chats.delete_undo': () => { throw refusal('not_found'); } } });
  w.hold('a');
  w.tap('[data-manage="delete"]');
  w.tap('[data-action="delete-chat"]');
  await settle();
  w.tap('[data-action="toast-action"]');
  await settle();
  assert.equal(w.row('a'), null);
  assert.match(w.toast().textContent, /Too late/);
});

test('Undo puts the chat back also when the PC said it was gone before it answered', async () => {
  let w = null;
  w = mount({
    answers: {
      'chats.delete': () => {
        w.state.set({ sessions: w.state.get().sessions.filter((row) => row.session_id !== 'b') });
        return { undo_ms: 6000 };
      },
      'chats.delete_undo': () => ({ kept: true }),
    },
  });
  w.hold('b');
  w.tap('[data-manage="delete"]');
  w.tap('[data-action="delete-chat"]');
  await settle();
  w.tap('[data-action="toast-action"]');
  await settle();
  assert.deepEqual(w.ids(), ['a', 'b']);
});

test('a late answer does not close a sheet opened since', async () => {
  let answer;
  const w = mount({ answers: { 'chats.pin': () => new Promise((resolve) => { answer = resolve; }) } });
  w.hold('a');
  w.tap('[data-manage="pin"]');
  w.tap('[data-action="sheet-close"]');
  w.hold('b');
  answer({ session: chat('a', { pinned: true }) });
  await settle();
  assert.equal(w.sheetTitle(), 'Chat b');
  assert.ok(w.row('a').querySelector('[data-rp-icon="pin"]'));
});

test('a closed check on Delete changes nothing and shows no error', async () => {
  const w = mount({ answers: { 'chats.delete': () => { throw refusal('check_needed'); } } });
  w.hold('a');
  w.tap('[data-manage="delete"]');
  w.tap('[data-action="delete-chat"]');
  await settle();
  assert.ok(w.row('a'));
  assert.equal(w.sheetTitle(), 'Delete Chat a?');
  assert.equal(w.q('[data-role="sheet"] [data-role="notice"]').textContent, '');
  assert.equal(w.toast(), null);
});

test('an open chat that is archived is left first, only when the chat screen asked', async () => {
  const w = mount({ answers: { 'chats.archive': () => ({ archived: true }) } });
  const actions = createChatActions({ state: w.state, transport: w.transport, nav: w.nav, jt, ...w.timers });
  actions.open(w.doc, w.host, chat('a'), { how() {}, work() {} });
  w.tap('[data-manage="archive"]');
  await settle();
  assert.equal(w.backs.length, 1);
  w.hold('b');
  w.tap('[data-manage="archive"]');
  await settle();
  assert.equal(w.backs.length, 1);
});

test('a chat deleted from a project\'s older chats does not stay in that project', async () => {
  const w = mount({
    rows: [chat('a')],
    answers: { 'sessions.list': () => ({ sessions: [chat('older', { project_id: 'p1' })], next_cursor: null }), 'chats.delete': () => ({ undo_ms: 6000 }) },
  });
  w.tap('[data-action="filter"]');
  w.tap('[data-filter-project="p1"]');
  await settle();
  w.hold('older');
  w.tap('[data-manage="delete"]');
  w.tap('[data-action="delete-chat"]');
  await settle();
  assert.equal(w.row('older'), null);
});

async function saveCopy(w) {
  w.hold('a');
  w.tap('[data-manage="export"]');
  await settle();
  assert.match(w.q('[data-role="sheet"]').textContent, /The file holds the whole chat, pictures included\./);
}

const exported = { 'chats.export': () => ({ file_name: 'Chat a.md', text: '# Chat a' }) };

test('Save a copy shares the file from a second tap where the phone can', async () => {
  const w = mount({ answers: exported });
  const shared = [];
  Object.defineProperty(w.dom.window.navigator, 'canShare', { value: () => true });
  Object.defineProperty(w.dom.window.navigator, 'share', { value: async (data) => { shared.push(data); } });
  await saveCopy(w);
  assert.deepEqual(w.calls.at(-1), ['chats.export', { session_id: 'a' }]);
  assert.equal(shared.length, 0, 'not before the tap');
  w.tap('[data-action="save-file"]');
  await settle();
  assert.equal(shared[0].files[0].name, 'Chat a.md');
  assert.equal(w.sheets(), 0);
});

test('Save a copy downloads the file where the phone cannot share, and lets go of its address', async () => {
  const w = mount({ answers: exported });
  const urls = { made: 0, revoked: [] };
  w.dom.window.URL.createObjectURL = () => { urls.made += 1; return 'blob:copy'; };
  w.dom.window.URL.revokeObjectURL = (url) => { urls.revoked.push(url); };
  const clicked = [];
  w.dom.window.HTMLAnchorElement.prototype.click = function click() { clicked.push([this.getAttribute('href'), this.getAttribute('download')]); };
  await saveCopy(w);
  w.tap('[data-action="save-file"]');
  await settle();
  assert.deepEqual(clicked, [['blob:copy', 'Chat a.md']]);
  w.timers.run();
  assert.deepEqual(urls.revoked, ['blob:copy']);
});

test('the line with Undo is a real button that takes no focus, and a new line replaces it', () => {
  const w = mount();
  const picked = [];
  w.row('a').focus();
  showToast(w.doc, 'Gone.', { action: { label: 'Undo', onPick: () => picked.push(true) }, ms: 1234, ...w.timers });
  const action = w.q('[data-action="toast-action"]');
  assert.equal(action.tagName, 'BUTTON');
  assert.equal(action.textContent, 'Undo');
  assert.equal(w.doc.activeElement, w.row('a'));
  assert.ok(w.timers.waits().includes(1234));
  action.click();
  assert.deepEqual([picked.length, w.toast()], [1, null]);
  showToast(w.doc, 'Gone.', { action: { label: 'Undo', onPick() {} }, ...w.timers });
  showToast(w.doc, 'Said.', w.timers);
  assert.equal(w.all('[data-role="toast"]').length, 1);
  assert.equal(w.toast().getAttribute('aria-hidden'), 'true');
  assert.equal(w.q('[data-action="toast-action"]'), null);
});

test('a hostile title stays text in the sheet, the confirm and the line', async () => {
  const title = '<img src=x onerror=alert(1)>';
  const w = mount({ rows: [chat('a', { title })], answers: { 'chats.delete': () => ({ undo_ms: 6000 }) } });
  w.hold('a');
  assert.equal(w.sheetTitle(), title);
  w.tap('[data-manage="delete"]');
  assert.equal(w.sheetTitle(), `Delete ${title}?`);
  w.tap('[data-action="delete-chat"]');
  await settle();
  assert.match(w.toast().textContent, /<img/);
  assert.equal(w.q('img[src="x"]'), null);
});

// ---- Archived chats ----

const archivedRows = () => [chat('x', { title: '<b>x</b>' }), chat('y')];

test('Archived chats loads, pages, and a row is brought back', async () => {
  const w = mount({
    answers: {
      'chats.archived': ({ cursor }) => (cursor ? { sessions: [chat('z')], next_cursor: null } : { sessions: archivedRows(), next_cursor: 'y' }),
      'chats.archive': () => ({ archived: false }),
    },
  });
  w.tap('[data-action="archived"]');
  assert.equal(w.sheetTitle(), 'Archived chats');
  assert.ok(w.q('[data-role="sheet"] .rp-skel'));
  await settle();
  assert.deepEqual(w.calls.at(-1), ['chats.archived', { limit: 30 }]);
  const ids = () => w.all('[data-role="sheet"] [data-session-id]').map((node) => node.getAttribute('data-session-id'));
  assert.deepEqual(ids(), ['x', 'y']);
  assert.match(w.q('[data-role="sheet"]').textContent, /<b>x<\/b>/);
  w.tap('[data-action="more-archived"]');
  await settle();
  assert.deepEqual(w.calls.at(-1), ['chats.archived', { limit: 30, cursor: 'y' }]);
  assert.deepEqual(ids(), ['x', 'y', 'z']);
  assert.equal(w.q('[data-action="more-archived"]'), null);
  w.tap('[data-role="sheet"] [data-session-id="y"]');
  assert.equal(w.sheets(), 2);
  w.tap('[data-manage="restore"]');
  await settle();
  assert.deepEqual(w.calls.at(-1), ['chats.archive', { session_id: 'y', on: false }]);
  assert.equal(w.sheets(), 1);
  assert.deepEqual(ids(), ['x', 'z']);
  assert.deepEqual(w.refreshed, [['sessions']]);
});

test('an archived chat is deleted with the same confirm and Undo', async () => {
  const w = mount({
    answers: {
      'chats.archived': () => ({ sessions: [chat('x')], next_cursor: null }),
      'chats.delete': () => ({ undo_ms: 6000 }),
      'chats.delete_undo': () => ({ kept: true }),
    },
  });
  w.tap('[data-action="archived"]');
  await settle();
  w.tap('[data-role="sheet"] [data-session-id="x"]');
  w.tap('[data-manage="delete"]');
  w.tap('[data-action="delete-chat"]');
  await settle();
  assert.equal(w.q('[data-role="sheet"] [data-session-id="x"]'), null);
  assert.match(w.q('[data-role="sheet"]').textContent, /No archived chats\./);
  w.tap('[data-action="toast-action"]');
  await settle();
  assert.ok(w.q('[data-role="sheet"] [data-session-id="x"]'));
  assert.equal(w.row('x').closest('[data-role="chat-list"]'), null, 'it stays archived');
});

test('Archived chats says when there are none, and offers Try again after a refusal', async () => {
  let down = true;
  const w = mount({
    answers: {
      'chats.archived': () => {
        if (down) throw refusal('network');
        return { sessions: [], next_cursor: null };
      },
    },
  });
  w.tap('[data-action="archived"]');
  await settle();
  assert.match(w.q('[data-role="sheet"]').textContent, /Could not reach your PC\./);
  down = false;
  w.tap('[data-action="retry-archived"]');
  await settle();
  assert.match(w.q('[data-role="sheet"]').textContent, /No archived chats\./);
  assert.equal(w.q('[data-action="retry-archived"]'), null);
});

test('what a chat made or changed goes back to the chat only when it was opened from inside it (JB-548)', () => {
  const w = mount();
  w.state.set({ bootstrap: { projects: PROJECTS, capabilities: { files: true } } });
  const actions = createChatActions({ state: w.state, transport: w.transport, nav: w.nav, jt, ...w.timers });
  for (const extras of [null, { how() {}, work() {} }]) {
    for (const what of ['made', 'edits']) {
      actions.open(w.doc, w.host, chat('a'), extras);
      w.tap(`[data-manage="${what}"]`);
    }
  }
  const back = { route: 'chat', params: { session_id: 'a' } };
  assert.deepEqual(w.opened.map(([route, params]) => [route, params.backTo]), [['made', undefined], ['edits', undefined], ['made', back], ['edits', back]]);
});
