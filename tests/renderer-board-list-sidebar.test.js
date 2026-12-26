'use strict';

// new-test-file: regressions for BOARD_SIDEBAR_PANEL_SPEC_2026-12-16 (F1-F12, D1 A-D4 A);
// renderer-board-page.test.js is already at its 600-line cap.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const model = require('../services/boards/board-model');
const layoutModel = require('../shared/workbench-layout-model');
const actionButton = require('../renderer/inventory/action-button');
const wbChrome = require('../renderer/features/renderer-ide-workbench-chrome');
const { createBoardPage } = require('../renderer/features/board/board-page');
const { createMemoryBoardSource } = require('./helpers/board-source-memory');
const K = require('./helpers/board-team-page-kit');

const PROJECT = 'project_alpha';
const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const flush = async () => { for (let i = 0; i < 12; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const defer = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };

function harness(t, opts = {}) {
  const dom = new JSDOM('<!doctype html><body><section id="boardView"></section></body>', { url: 'https://jenny.invalid/', pretendToBeVisual: true });
  const { window } = dom;
  const doc = window.document;
  let tick = Date.parse('2026-12-16T10:00:00.000Z');
  let seq = 0;
  const source = createMemoryBoardSource({ model, now: () => new Date((tick += 60000)).toISOString(), makeId: () => uid(++seq) });
  const counts = { list: 0, create: 0 };
  const hooks = { list: null, create: null };
  const bridge = new Proxy({}, {
    get: (_target, name) => (...args) => {
      if (Object.prototype.hasOwnProperty.call(counts, name)) counts[name] += 1;
      if (typeof hooks[name] === 'function') return hooks[name](...args);
      return source[name](...args);
    },
  });
  const saved = [];
  window.jennyShell = {
    boards: bridge,
    dialog: { saveFile: async (payload) => { saved.push(payload); return { canceled: false, path: `C:\\tmp\\${payload.defaultName}` }; } },
  };
  if (opts.formatTime) window.rendererChatsPanelTree = { formatSessionTime: opts.formatTime };
  const openedSwitcher = [];
  const switcher = opts.withSwitcher !== false
    ? { currentProject: () => ({ id: PROJECT, name: 'Alpha' }), refresh: async () => [], onProjectsChanged: () => () => {}, openSwitcher: (anchor) => { openedSwitcher.push(anchor); } }
    : null;
  const toasts = [];
  let page = null;
  t.after(() => { if (page) page.dispose(); });
  return {
    window, doc, source, counts, hooks, saved, openedSwitcher, toasts,
    q: (sel) => doc.querySelector(sel),
    qa: (sel) => [...doc.querySelectorAll(sel)],
    names: () => [...doc.querySelectorAll('[data-board-id] .session-row__title-text')].map((el) => el.textContent),
    async start({ wait = true } = {}) {
      page = createBoardPage({
        container: doc.getElementById('boardView'), windowRef: window, storage: window.localStorage,
        getProjectSwitcher: async () => switcher,
        showToast: (message, extra) => toasts.push({ message, ...extra }),
      });
      if (wait) { await page.started; await flush(); }
      return page;
    },
  };
}

test('D4 A & C2: default board sidebar width is 280 px (min 200 px) and chrome forwards disabled/title', () => {
  const layout = layoutModel.createDefaultLayout('board');
  const boardsEntry = layout.root.children.find((c) => c.node.t === 'stack' && c.node.views.includes('boards'));
  assert.equal(boardsEntry.size, 280);
  assert.equal(layoutModel.minExtent(boardsEntry.node, 'row', 1), 200);

  const views = { boards: { actions: () => [{ name: 'new-board', label: 'New board', title: 'At limit', icon: '<svg/>', disabled: true }] } };
  const acts = wbChrome.viewActions(views, 'boards');
  assert.deepEqual(acts, [{ name: 'new-board', label: 'New board', title: 'At limit', icon: '<svg/>', disabled: true }]);
  const headHtml = wbChrome.headerMarkup({ actionButton, jt: (_k, d) => d, tabs: [{ id: 'boards', label: 'Boards', active: true }], tablistLabel: 'Boards views', showCollapse: true, viewActions: acts });
  assert.match(headHtml, /disabled/);
  assert.match(headHtml, /title="At limit"/);
  assert.match(headHtml, /aria-label="New board"/);
  const stripHtml = wbChrome.stripMarkup({ actionButton, jt: (_k, d) => d, views: [{ id: 'boards', label: 'Boards', icon: '<svg/>' }], actions: acts });
  assert.match(stripHtml, /disabled/);
  assert.match(stripHtml, /title="At limit"/);
});

test('F8 & F12: loading state avoids false empty flash and unavailable omits duplicate footer line', async (t) => {
  const h = harness(t);
  const gate = defer();
  h.hooks.list = () => gate.promise;
  await h.start({ wait: false });
  await flush();
  assert.equal(h.q('[data-board-list-loading]').hidden, false);
  assert.equal(h.q('[data-board-list-loading]').textContent, 'Loading boards…');
  assert.equal(h.q('[data-board-list-empty]').hidden, true);
  assert.equal(h.q('[data-board-count]'), null);
  gate.resolve({ ok: true, boards: [] });
  await flush();
  assert.equal(h.q('[data-board-list-loading]').hidden, true);
  assert.equal(h.q('[data-board-list-empty]').hidden, false);
  assert.equal(h.q('[data-board-count]').textContent, '0 of 20 boards');

  const off = harness(t);
  delete off.window.jennyShell.boards;
  await off.start();
  assert.equal(off.q('[data-board-count]'), null);
  assert.equal(off.q('.board-list__footer').childElementCount, 0);
  assert.equal(off.q('[data-board-list-empty]').hidden, true);
});

test('F2: failed list read preserves existing rows, shows alert + Try again, and recovers on retry', async (t) => {
  const h = harness(t);
  const made = (await h.source.create({ projectId: PROJECT, name: 'Kept' })).board;
  await h.start();
  assert.deepEqual(h.names(), ['Kept']);
  h.hooks.list = async () => ({ ok: false, reason: 'io' });
  await h.source.rename({ boardId: made.id, name: 'Trigger' });
  await flush();
  assert.deepEqual(h.names(), ['Kept']);
  assert.equal(h.q('[data-board-list-error]').hidden, false);
  assert.equal(h.q('[data-board-list-error] [role="alert"]').textContent, 'Boards could not be loaded.');
  assert.equal(h.q('[data-board-list-empty]').hidden, true);
  h.hooks.list = null;
  h.q('[data-board-action="retry"]').click();
  await flush();
  assert.equal(h.q('[data-board-list-error]').hidden, true);
  assert.deepEqual(h.names(), ['Trigger']);
});

test('F7: solo user gets a clickable project switcher button (click and ArrowDown) without Team', async (t) => {
  const h = harness(t);
  await h.start();
  const btn = h.q('[data-board-project] [data-board-action="project"]');
  assert.ok(btn, 'project switcher button rendered');
  assert.equal(btn.getAttribute('aria-haspopup'), 'menu');
  btn.click();
  btn.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
  assert.equal(h.openedSwitcher.length, 2);
});

test('D3 A & F11: timestamps render via formatSessionTime and double-clicking New board creates only one board', async (t) => {
  const h = harness(t, { formatTime: (iso) => `at:${iso.slice(11, 16)}` });
  await h.source.create({ projectId: PROJECT, name: 'Older' });
  await h.source.create({ projectId: PROJECT, name: 'Newer' });
  await h.start();
  assert.deepEqual(h.names(), ['Newer', 'Older']);
  assert.equal(h.qa('.board-row__time').length, 2);
  assert.match(h.qa('.board-row__time')[0].textContent, /^at:/);

  const gate = defer();
  h.hooks.create = (req) => gate.promise.then(() => h.source.create(req));
  const plus = h.q('[data-wb-action="view:new-board"]');
  plus.click();
  plus.click();
  assert.equal(h.counts.create, 1);
  assert.equal(h.q('[data-wb-action="view:new-board"]').disabled, true);
  gate.resolve();
  await flush();
  assert.equal(h.counts.create, 1);
  assert.equal(h.names().length, 3);
});

test('D2 A & F5: Import board sits only in Boards More menu, strip has +, and toggleBoardsList opens folded stack on first press', async (t) => {
  const h = harness(t);
  await h.source.create({ projectId: PROJECT, name: 'Alpha' });
  const page = await h.start();
  const boardsStack = h.q('[data-wb-view="boards"]').closest('[data-wb-stack]');
  const chatStack = h.q('[data-wb-view="chat"]').closest('[data-wb-stack]');
  boardsStack.querySelector('[data-wb-action="more"]').click();
  assert.equal(h.q('.inv-context-menu [role="menuitem"]').getAttribute('data-value'), 'import');
  h.doc.body.click();
  chatStack.querySelector('[data-wb-action="more"]').click();
  assert.equal(h.q('.inv-context-menu [data-value="import"]'), null);
  h.doc.body.click();

  // Collapsed strip holds New board action.
  page.toggleBoardsList();
  await flush();
  assert.ok(h.q('.wb-strip [data-wb-action="view:new-board"]'));
  page.toggleBoardsList();
  await flush();

  // Narrow viewport forces solver-folded boards stack (collapsed stays false); first toggle must open it.
  const root = h.q('[data-board-workbench]');
  root.getBoundingClientRect = () => ({ width: 700, height: 600, top: 0, left: 0, right: 700, bottom: 600 });
  h.window.dispatchEvent(new h.window.Event('resize'));
  // Trigger a layout render via chat collapse/open or reload.
  page.toggleChat();
  page.toggleChat();
  await flush();
  assert.equal(h.q('[data-wb-view="boards"]').closest('[data-wb-stack]').getAttribute('data-state'), 'folded');
  page.toggleBoardsList();
  await flush();
  assert.equal(h.q('[data-wb-view="boards"]').closest('[data-wb-stack]').getAttribute('data-state'), 'open');
});

test('F9: arrow keys move between rows, menu keeps aria-expanded across redraws, and delete hands focus forward', async (t) => {
  const h = harness(t);
  await h.source.create({ projectId: PROJECT, name: 'One' });
  await h.source.create({ projectId: PROJECT, name: 'Two' });
  await h.source.create({ projectId: PROJECT, name: 'Three' });
  await h.start();
  const opens = () => h.qa('[data-board-action="open"]');
  opens()[0].focus();
  opens()[0].dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
  assert.equal(h.doc.activeElement, opens()[1]);
  opens()[1].dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }));
  assert.equal(h.doc.activeElement, opens()[2]);
  opens()[2].dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
  assert.equal(h.doc.activeElement, opens()[0]);

  // Open row menu on Three, redraw list while open, confirm aria-expanded stays true and Escape restores focus.
  h.qa('[data-board-action="menu"]')[0].click();
  assert.equal(h.qa('[data-board-action="menu"]')[0].getAttribute('aria-expanded'), 'true');
  await h.source.create({ projectId: PROJECT, name: 'Four' });
  await flush();
  const threeMenu = h.qa('[data-board-id]').find((el) => el.getAttribute('data-board-name') === 'Three').querySelector('[data-board-action="menu"]');
  assert.equal(threeMenu.getAttribute('aria-expanded'), 'true');
  h.q('.inv-context-menu').dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(threeMenu.getAttribute('aria-expanded'), 'false');
  assert.equal(h.doc.activeElement, threeMenu);

  // Right-click opens menu and deleting Three hands focus to Two (next row).
  const threeRow = h.qa('[data-board-id]').find((el) => el.getAttribute('data-board-name') === 'Three');
  threeRow.dispatchEvent(new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 50, clientY: 80 }));
  h.q('.inv-context-menu [data-value="delete"]').click();
  await flush();
  assert.equal(h.doc.activeElement.closest('[data-board-id]').getAttribute('data-board-name'), 'Two');
});

test('F3: team board enables local exports for the open board without re-opening, disables non-open and .jennyboard', async (t) => {
  const b1 = K.teamBoard(1, 'First', K.note(1, 'hello'));
  const b2 = K.teamBoard(2, 'Second');
  const saved = [];
  const m = await K.mount(t, { boards: [b1, b2] });
  m.window.jennyShell.dialog = { saveFile: async (payload) => { saved.push(payload); return { canceled: false, path: `C:\\tmp\\${payload.defaultName}` }; } };
  await K.pickTeam(m);
  await m.flush();
  const opensBefore = m.bridge.of('boardOpen').length;

  const openSub = (name) => {
    const r = m.qa('[data-board-id]').find((el) => el.getAttribute('data-board-name') === name);
    r.querySelector('[data-board-action="menu"]').click();
    m.q('.inv-context-menu [data-value="export"]').click();
    return [...m.qa('.inv-context-menu').at(-1).querySelectorAll('[role="menuitem"]')];
  };
  const openName = m.q('[data-board-id].active').getAttribute('data-board-name');
  const otherName = openName === 'First' ? 'Second' : 'First';

  const openItems = openSub(openName);
  assert.equal(openItems[3].disabled, false, 'Markdown export enabled on open team board');
  assert.equal(openItems[5].disabled, true, '.jennyboard stays disabled on team board');
  openItems[3].click();
  await m.flush();
  assert.equal(saved.length, 1);
  assert.equal(m.bridge.of('boardOpen').length, opensBefore, 'exported open board without calling boardOpen');

  const otherItems = openSub(otherName);
  assert.equal(otherItems[3].disabled, true);
  assert.equal(m.doc.getElementById(otherItems[3].getAttribute('aria-describedby')).textContent, 'Open this board to export it.');
});

test('the + on a collapsed or folded Boards strip opens the list and starts the rename', async (t) => {
  const h = harness(t);
  await h.source.create({ projectId: PROJECT, name: 'One' });
  const page = await h.start();
  const stripPlus = () => h.q('.wb-strip [data-wb-action="view:new-board"]');
  const createFromStrip = async (count) => {
    assert.ok(stripPlus(), 'the strip shows +');
    stripPlus().click();
    await flush();
    assert.equal(h.qa('[data-board-id]').length, count);
    assert.equal(stripPlus(), null, 'the list opened');
    const field = h.q('[data-board-id] .inv-inline-title-editor');
    assert.ok(field, 'the new board is ready to be named');
    field.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await flush();
  };
  page.toggleBoardsList();
  await flush();
  await createFromStrip(2);

  // A narrow window: the solver folds the stack although nobody collapsed it.
  const root = h.q('[data-board-workbench]');
  root.getBoundingClientRect = () => ({ width: 700, height: 600, top: 0, left: 0, right: 700, bottom: 600 });
  page.toggleChat();
  page.toggleChat();
  await flush();
  await createFromStrip(3);
});

test('a board row shows its tooltip only while its title is cut', async (t) => {
  const h = harness(t);
  await h.source.create({ projectId: PROJECT, name: 'One' });
  await h.start();
  const row = h.q('[data-board-id]');
  const open = row.querySelector('[data-board-action="open"]');
  const text = row.querySelector('.session-row__title-text');
  let width = 100;
  Object.defineProperty(text, 'clientWidth', { get: () => 100 });
  Object.defineProperty(text, 'scrollWidth', { get: () => width });
  const tip = () => open.getAttribute('title') || open.getAttribute('data-tooltip');
  const hover = () => row.dispatchEvent(new h.window.Event('pointerover', { bubbles: true }));
  hover();
  assert.equal(tip(), null, 'a whole title is not said twice');
  width = 180;
  hover();
  assert.equal(tip(), 'One');
  width = 100;
  open.focus();
  assert.equal(tip(), null, 'keyboard focus answers the same way');
});
