'use strict';

// new-test-file: row 204 slice 2, the Chat room's right rail and drawer are a new surface (renderer-chat-right-rail.js,
// renderer-chat-right-drawer.js); tests/renderer-chat-workbench.test.js is near its line cap.
// The binding in JSDOM with the real workbench, layout model, ops, right stack and inventory menu
// (tests/helpers/chat-workbench-rig.js). Row 206: Session is a column of its own; its cases, the fit rule, Back,
// Close and Maximize are in tests/renderer-chat-room-columns.test.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createChatWorkbench } = require('../renderer/chat/renderer-chat-workbench');
const { createChatLayoutStore, LAYOUT_KEY, V2_KEY, V1_KEY } = require('../renderer/chat/renderer-chat-layout-store');
const { solveRoom, VIEWS } = require('../renderer/chat/renderer-chat-right-drawer');
const { memoryStorage, SHELL, setup, frame, model, ops, workbenchUtils, rightStackUtils } = require('./helpers/chat-workbench-rig');

test('red run: the Chat workbench mounts a right rail and no Session tab', () => {
  const rig = setup();
  assert.equal(rig.bench.mount(), true);
  assert.ok(rig.q('nav.chat-right-rail'), 'the rail is mounted');
  assert.equal(rig.q('[data-wb-tab="session"]'), null, 'no Session tab in the workbench');
});

test('a fresh profile starts closed: Session and the detail pane are hidden, no strip sits beside the rail, the tree is Chats | centre', () => {
  const rig = setup({ width: 1400 });
  rig.bench.mount();
  const root = rig.q('#chatWorkbench');
  assert.deepEqual(Array.from(root.children).map((c) => c.className.split(' ').pop()), ['chat-workbench-split', 'chat-session-column', 'chat-right-drawer', 'chat-right-rail']);
  assert.equal(rig.q('.chat-right-drawer').hidden, true);
  assert.equal(rig.q('.chat-session-column').hidden, true);
  assert.equal(rig.q('.chat-right-sash'), null, 'no sash while closed');
  assert.equal(root.querySelectorAll('.wb-strip').length, 0, 'no folded strip anywhere');
  assert.deepEqual(Array.from(rig.doc.querySelectorAll('[data-wb-tab]')).map((t) => t.getAttribute('data-wb-tab')), ['chats']);
  assert.equal(rig.q('.chat-right-rail').getAttribute('aria-label'), 'Chat panels');
  assert.deepEqual([rig.saved().session.open, rig.saved().rightDrawer.open], [false, false]);
  assert.equal(rig.bench.hostFor('chats'), rig.q('#sidebarHistorySection').parentNode);
});

test('the roster: chat group, a hairline, tools, then contextual icons behind a second hairline while open', () => {
  const rig = setup({ width: 1600 });
  rig.bench.mount();
  assert.deepEqual(rig.icons(), ['session', 'artifacts', 'changes', 'project', 'runs', 'helpers', 'terminal', 'live-view']);
  assert.equal(rig.doc.querySelectorAll('.chat-right-rail-divider').length, 1);
  assert.ok(rig.q('.chat-right-rail > .chat-right-rail-customize:last-child'), 'Customize is last');
  rig.rail.open('file_preview');
  assert.deepEqual(rig.icons().slice(-1), ['preview'], 'File joins as a contextual icon');
  assert.equal(rig.doc.querySelectorAll('.chat-right-rail-divider').length, 2);
  assert.equal(rig.bench.isViewVisible('preview'), true, 'a user-asked open opens the drawer on it');
  assert.equal(rig.q('#artifactReviewPanel').parentNode, rig.bench.hostFor('preview'));
  rig.q('[data-drawer-action="close"]').click();
  assert.equal(rig.icon('preview'), null, 'Close removes the icon');
  assert.equal(rig.doc.querySelectorAll('.chat-right-rail-divider').length, 1);
  assert.equal(rig.bench.getDrawerState().open, false, 'the drawer was closed before File opened, so it closes');
  assert.equal(rig.doc.activeElement, rig.icon('session'), 'focus goes to the rail when the opener is gone');
});

test('rail clicks open, switch and collapse; aria-pressed follows; roving focus has one tab stop', () => {
  const rig = setup({ width: 1600 });
  rig.bench.mount();
  rig.icon('changes').click();
  assert.equal(rig.bench.isViewVisible('changes'), true);
  assert.deepEqual(rig.rail.opened, ['code_review'], 'the view opens its mode');
  assert.equal(rig.icon('changes').getAttribute('aria-pressed'), 'true');
  assert.equal(rig.icon('session').getAttribute('aria-pressed'), 'false');
  rig.icon('session').click();
  assert.equal(rig.bench.isViewVisible('session'), true);
  assert.equal(rig.bench.isViewVisible('changes'), true, 'Session opens beside the detail pane');
  assert.equal(rig.rail.visible, true, 'and the panel stays');
  assert.deepEqual([rig.icon('session').getAttribute('aria-pressed'), rig.icon('changes').getAttribute('aria-pressed')], ['true', 'true']);
  rig.icon('session').click();
  assert.equal(rig.bench.isViewVisible('session'), false, 'its icon closes it');
  assert.equal(rig.q('.chat-session-column').hidden, true);
  assert.equal(rig.bench.isViewVisible('changes'), true, 'the detail pane is its own column');
  rig.icon('changes').click();
  assert.equal(rig.q('.chat-right-drawer').hidden, true, 'the active icon closes the pane');
  assert.equal(rig.rail.visible, false, 'and its panel');
  const stops = () => Array.from(rig.doc.querySelectorAll('.chat-right-rail button')).filter((b) => b.getAttribute('tabindex') === '0');
  assert.equal(stops().length, 1, 'one tab stop');
  rig.icon('session').focus();
  const key = (k) => rig.doc.activeElement.dispatchEvent(new rig.win.KeyboardEvent('keydown', { key: k, bubbles: true }));
  key('ArrowDown');
  assert.equal(rig.doc.activeElement.getAttribute('data-rail-view'), 'artifacts');
  key('End');
  assert.equal(rig.doc.activeElement.getAttribute('data-rail-action'), 'customize');
  key('ArrowDown');
  assert.equal(rig.doc.activeElement.getAttribute('data-rail-view'), 'session', 'wraps');
  key('Home');
  key('ArrowUp');
  assert.equal(rig.doc.activeElement.getAttribute('data-rail-action'), 'customize');
  assert.equal(stops().length, 1);
});

test('compact and wide classes: a same-class switch keeps the width, the sash saves only the active class', () => {
  const storage = memoryStorage();
  const rig = setup({ width: 1600, storageRef: storage });
  rig.bench.mount();
  const drawer = rig.q('.chat-right-drawer');
  const basis = () => Number.parseFloat(drawer.style.flex.split(' ')[2]);
  rig.icon('project').click();
  assert.equal(basis(), 340);
  assert.equal(drawer.dataset.widthClass, 'compact');
  rig.icon('runs').click();
  assert.equal(basis(), 340, 'same class, same width');
  rig.icon('changes').click();
  assert.equal(basis(), 480, 'wide class');
  const sash = rig.q('.chat-right-sash');
  assert.ok(sash && sash.nextSibling === drawer, 'the sash sits before the drawer while it is inline');
  assert.equal(sash.getAttribute('role'), 'separator');
  assert.equal(sash.getAttribute('aria-valuenow'), '480');
  sash.dispatchEvent(new rig.win.MouseEvent('pointerdown', { bubbles: true, clientX: 1000, button: 0 }));
  rig.win.dispatchEvent(new rig.win.MouseEvent('pointermove', { clientX: 940 }));
  rig.win.dispatchEvent(new rig.win.MouseEvent('pointerup', { clientX: 940 }));
  assert.equal(rig.saved().rightDrawer.wideWidth, 540, 'dragging toward the chat widens the wide class');
  assert.equal(rig.saved().rightDrawer.compactWidth, 340, 'the compact class is untouched');
  rig.icon('project').click();
  assert.equal(basis(), 340);
  sash.focus();
  rig.q('.chat-right-sash').dispatchEvent(new rig.win.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
  assert.equal(rig.saved().rightDrawer.compactWidth, 356, 'ArrowLeft widens by one step');
  rig.bench.unmount();
  const again = setup({ width: 1600, storageRef: storage });
  again.bench.mount();
  assert.equal(again.bench.isViewVisible('project'), true, 'open and the view survive a remount');
  assert.equal(Number.parseFloat(again.q('.chat-right-drawer').style.flex.split(' ')[2]), 356);
  again.icon('terminal').click();
  assert.equal(Number.parseFloat(again.q('.chat-right-drawer').style.flex.split(' ')[2]), 540);
  again.q('[data-drawer-action="wide"]').click();
  assert.equal(Number.parseFloat(again.q('.chat-right-drawer').style.flex.split(' ')[2]), 680, 'Wide: min(680, 55% of the room, max)');
  assert.equal(again.saved().rightDrawer.wideWidth, 540, 'Wide is not stored');
  const wide = again.q('[data-drawer-action="wide"]');
  wide.focus();
  wide.click();
  assert.equal(again.doc.activeElement.getAttribute('data-drawer-action'), 'wide', 'Wide keeps the keyboard focus across its repaint');
  assert.equal(again.doc.activeElement.getAttribute('aria-pressed'), 'false');
});

test('Customize hides and restores a tool across a remount; a hidden tool shows while it has a count', async () => {
  const storage = memoryStorage();
  let running = 0;
  const badges = { runs: () => (running ? { count: running } : null), changes: () => ({ count: 120 }) };
  const rig = setup({ width: 1600, storageRef: storage, badges });
  rig.bench.mount();
  assert.equal(rig.icon('changes').querySelector('.chat-right-rail-badge').textContent, '99+');
  assert.equal(rig.icon('changes').getAttribute('aria-label'), 'Changes, 120 waiting');
  rig.icon('runs').click();
  rig.q('[data-rail-action="customize"]').click();
  const items = () => Array.from(rig.doc.querySelectorAll('.inv-context-menu-item'));
  assert.deepEqual(items().map((b) => b.textContent), ['Runs', 'Helpers', 'Terminal', 'Live', 'Reset drawer widths']);
  items()[0].click();
  assert.equal(rig.icon('runs'), null, 'Runs leaves the rail');
  assert.equal(rig.bench.getDrawerState().open, false, 'hiding the tool on screen closes the detail pane');
  assert.equal(rig.bench.getDrawerState().activeView, 'artifacts');
  assert.deepEqual(rig.saved().rightDrawer.hiddenTools, ['runs']);
  rig.bench.unmount();
  const again = setup({ width: 1600, storageRef: storage, badges });
  again.bench.mount();
  assert.equal(again.icon('runs'), null, 'still hidden after a remount');
  running = 2;
  again.bench.render();
  await frame(again);
  assert.ok(again.icon('runs'), 'a hidden tool shows while its count is above 0');
  running = 0;
  again.bench.render();
  await frame(again);
  assert.equal(again.icon('runs'), null, 'and leaves when idle');
  again.q('[data-rail-action="customize"]').click();
  Array.from(again.doc.querySelectorAll('.inv-context-menu-item'))[0].click();
  assert.ok(again.icon('runs'), 'restored');
});

test('solveRoom, the pane alone: Chats folds first, then the pane shrinks to its minimum, then folds; two panes fold last', () => {
  const alone = (room, centreMin, wanted, min) => solveRoom({ room, rail: 38, centreMin, chatsStrip: 32, sessionWidth: 280, sessionOpen: false, detailOpen: true, wanted, min }).detail;
  const at = (room) => alone(room, 360, 340, 280);
  assert.deepEqual(at(1600), { mode: 'inline', width: 340, max: 1170 });
  assert.deepEqual(at(770), { mode: 'inline', width: 340, max: 340 }, 'the most it can take is exactly its width');
  assert.deepEqual(at(720), { mode: 'inline', width: 290, max: 290 }, 'shrinks toward its minimum');
  assert.deepEqual(at(710), { mode: 'inline', width: 280, max: 280 }, 'at the minimum');
  assert.deepEqual(at(709), { mode: 'folded', width: 0, max: 279 }, 'then folds');
  const two = (room) => alone(room, 720, 480, 320);
  assert.equal(two(1110).mode, 'inline');
  assert.equal(two(1109).mode, 'folded');
});

test('narrow rooms: the detail pane folds and stays open; two panes fold only after it; a rail click opens an overlay', async () => {
  const rig = setup({ width: 1600 });
  rig.bench.mount();
  const view = rig.q('#chatView');
  rig.icon('project').click();
  rig.setWidth(700);
  rig.bench.render();
  await frame(rig);
  assert.equal(rig.q('.chat-right-drawer').hidden, true, 'folded to 0px');
  assert.equal(rig.bench.getDrawerState().open, true, 'still open');
  assert.equal(rig.bench.getDrawerState().mode, 'folded');
  view.dataset.paneCount = '2';
  rig.setWidth(800);
  rig.bench.render();
  await frame(rig);
  assert.equal(view.dataset.splitFolded, undefined, '800 - 38 - 32 >= 720: two panes hold');
  rig.setWidth(780);
  rig.bench.render();
  await frame(rig);
  assert.equal(view.dataset.splitFolded, 'true', 'the second pane folds after Chats and the drawer');
  view.dataset.paneCount = '1';
  rig.setWidth(1600);
  rig.bench.render();
  await frame(rig);
  assert.equal(rig.bench.getDrawerState().mode, 'inline', 'room again: it comes back');
  rig.icon('project').click();
  rig.setWidth(600);
  rig.bench.render();
  await frame(rig);
  rig.icon('changes').focus();
  rig.icon('changes').click();
  const drawer = rig.q('.chat-right-drawer');
  assert.equal(drawer.dataset.overlay, 'true', 'a rail click while it would fold opens an overlay');
  assert.equal(drawer.hidden, false);
  assert.equal(rig.q('.chat-right-sash'), null, 'no sash over the chat');
  assert.deepEqual(rig.controls(), ['wide', 'close'], 'over the chat there is nothing to maximize');
  drawer.querySelector('[data-drawer-action="close"]').focus();
  rig.doc.activeElement.dispatchEvent(new rig.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(rig.bench.getDrawerState().open, false, 'Escape closes it');
  assert.equal(rig.doc.activeElement, rig.icon('changes'), 'focus goes back to the icon that opened it');
  rig.icon('changes').click();
  assert.equal(drawer.dataset.overlay, 'true');
  rig.q('#chatPane0').dispatchEvent(new rig.win.MouseEvent('pointerdown', { bubbles: true }));
  assert.equal(rig.bench.getDrawerState().open, false, 'a pointer down outside closes it');
  rig.icon('changes').click();
  rig.setWidth(1600);
  rig.bench.render();
  await frame(rig);
  assert.equal(drawer.dataset.overlay, undefined, 'a wider room turns the overlay into the inline drawer');
  assert.equal(rig.bench.getDrawerState().mode, 'inline');
});

test('open policy: a panel nobody asked for leaves the drawer closed and badges its icon; a user-asked one opens it', () => {
  const rig = setup({ width: 1600 });
  rig.bench.mount();
  rig.rail.openQuiet('browser');
  assert.equal(rig.bench.getDrawerState().open, false, 'the drawer stays closed');
  assert.ok(rig.icon('browser'), 'Browser joins the rail');
  assert.ok(rig.icon('browser').querySelector('.chat-right-rail-dot'), 'with a dot');
  assert.equal(rig.icon('browser').getAttribute('aria-label'), 'Browser, something new');
  assert.equal(rig.rail.visible, false, 'the panel closed without a dismissal');
  assert.equal(rig.q('#artifactReviewPanel').classList.contains('hidden'), true);
  rig.rail.openQuiet('background_tasks');
  assert.ok(rig.icon('runs').querySelector('.chat-right-rail-dot'), 'a permanent icon is badged too');
  rig.icon('browser').click();
  assert.equal(rig.bench.isViewVisible('browser'), true);
  assert.equal(rig.icon('browser').querySelector('.chat-right-rail-dot'), null, 'shown: the dot clears');
  assert.equal(rig.rail.mode, 'browser');
  rig.icon('browser').click();
  rig.rail.open('code_review');
  assert.equal(rig.bench.isViewVisible('changes'), true, 'a user-asked open (the diff pill) opens the drawer');
});

test('Activity is contextual: open, its panel moves into the drawer; its Close leaves; unmount restores the DOM', async () => {
  const rig = setup({ width: 1600 });
  rig.bench.mount();
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  const context = rig.q('#chatContextPanel');
  context.classList.add('activity-mode');
  await tick();
  assert.ok(rig.icon('activity'));
  assert.equal(context.parentNode, rig.bench.hostFor('activity'));
  assert.equal(rig.bench.isViewVisible('activity'), true);
  assert.ok(rig.q('[data-drawer-action="close"]').getAttribute('aria-label').startsWith('Close Activity'));
  rig.q('[data-drawer-action="close"]').click();
  await tick();
  assert.equal(rig.icon('activity'), null);
  assert.equal(context.parentNode, rig.q('#chatView'));
  rig.rail.open('artifact');
  rig.bench.unmount();
  assert.equal(rig.q('#chatWorkbench'), null);
  assert.equal(rig.q('#sidebarHistorySection').parentNode, rig.q('#viewPanel'));
  assert.deepEqual(Array.from(rig.q('.main-stage').children).map((c) => c.id), ['workspaceRailShell', 'chatView']);
  assert.equal(rig.q('#artifactReviewPanel').parentNode, rig.q('#chatView'), 'the side panel goes home');
  assert.equal(rig.doc.documentElement.dataset.chatWorkbench, undefined);
});

test('the Chat room has no docking: the Chats menu offers no Move below or beside editor', () => {
  const rig = setup({ width: 1600 });
  rig.bench.mount();
  rig.q('[data-wb-stack] [data-wb-action="more"]').click();
  const labels = Array.from(rig.doc.querySelectorAll('.inv-context-menu-item')).map((b) => b.textContent);
  assert.ok(labels.length > 0, 'the menu opens');
  assert.equal(labels.some((l) => /Move (below|beside)/.test(l)), false, labels.join(', '));
  assert.equal(labels.some((l) => /^Move/.test(l)), false);
});

test('ownHeader: the detail pane hides its label and tells the panel how much room its controls take', () => {
  const views = Object.assign({}, VIEWS, { project: Object.assign({}, VIEWS.project, { ownHeader: false }) });
  const rig = setup({ width: 1600, drawerViews: views });
  rig.bench.mount();
  const drawer = rig.q('.chat-right-drawer');
  rig.icon('project').click();
  assert.equal(drawer.dataset.ownHeader, undefined, 'a view without a header of its own keeps the label row');
  assert.equal(drawer.querySelector('.chat-right-drawer-title').textContent, 'Project');
  rig.icon('changes').click();
  assert.equal(drawer.dataset.ownHeader, 'true');
  assert.match(drawer.style.getPropertyValue('--chat-drawer-controls-inline-size'), /^\d+px$/);
  assert.deepEqual(rig.controls(), ['wide', 'maximize', 'close']);
  rig.icon('project').click();
  assert.equal(drawer.dataset.ownHeader, undefined);
  assert.equal(drawer.style.getPropertyValue('--chat-drawer-controls-inline-size'), '');
  assert.deepEqual(rig.controls(), ['maximize', 'close'], 'a compact view has no Wide');
  assert.equal(drawer.querySelector('[data-drawer-action="close"]').getAttribute('title'), 'Close Project');
});

test('layout store v3: fresh default, a v1 record carried over once, renamed and contextual views, damaged records', () => {
  const load = (seed) => createChatLayoutStore({ storage: memoryStorage(seed), model }).loadState();
  const fresh = load();
  assert.deepEqual(fresh, {
    v: 3, profile: 'chat', chats: { width: 320, collapsed: false }, session: { open: false },
    rightDrawer: { open: false, activeView: 'artifacts', compactWidth: 340, wideWidth: 480, hiddenTools: [] },
  });
  const v1 = (rightViews, active, collapsed, size) => {
    const layout = model.createDefaultLayout('chat');
    const right = layout.root.children[2];
    right.size = size;
    Object.assign(right.node, { views: rightViews, active, collapsed });
    Object.assign(layout.root.children[0], { size: 300 });
    layout.root.children[0].node.collapsed = true;
    return layout;
  };
  const all = ['session', 'artifacts', 'changes', 'project'];
  const collapsedStore = memoryStorage({ [V1_KEY]: v1(all, 'session', true, 400) });
  const a = createChatLayoutStore({ storage: collapsedStore, model }).loadState();
  assert.deepEqual(a.chats, { width: 300, collapsed: true });
  assert.deepEqual([a.session.open, a.rightDrawer.open], [false, false], 'a collapsed stack: both closed');
  assert.equal(a.rightDrawer.compactWidth, 400, 'the stack size seeds the class of the view it showed');
  assert.equal(a.rightDrawer.wideWidth, 480);
  assert.ok(collapsedStore.getItem(LAYOUT_KEY), 'v3 is written at once');
  collapsedStore.setItem(V1_KEY, '{"changed":true}');
  assert.deepEqual(createChatLayoutStore({ storage: collapsedStore, model }).loadState(), a, 'v1 is never read again');
  assert.ok(collapsedStore.getItem(V1_KEY), 'the old key stays');
  assert.deepEqual([load({ [V1_KEY]: v1(all, 'session', false, 400) }).session.open, load({ [V1_KEY]: v1(all, 'session', false, 400) }).rightDrawer.open], [true, false], 'a stack on Session: Session is open');
  const onChanges = load({ [V1_KEY]: v1(all, 'changes', false, 3000) });
  assert.deepEqual([onChanges.session.open, onChanges.rightDrawer.open, onChanges.rightDrawer.activeView], [false, true, 'changes']);
  assert.equal(onChanges.rightDrawer.wideWidth, 2400, 'clamped to 2400');
  assert.equal(load({ [V1_KEY]: v1(all, 'changes', false, 200) }).rightDrawer.wideWidth, 320, 'clamped to the class minimum');
  const renamed = load({ [V1_KEY]: v1(['session', 'notes', 'artifacts', 'changes', 'helpers'], 'helpers', false, 360) });
  assert.equal(renamed.rightDrawer.activeView, 'helpers', 'Helpers stays its own right-rail view');
  assert.equal(renamed.rightDrawer.compactWidth, 360);
  const renamedBg = load({ [V1_KEY]: v1(['session', 'notes', 'artifacts', 'changes', 'background'], 'background', false, 360) });
  assert.equal(renamedBg.rightDrawer.activeView, 'runs', 'Background became Runs');
  const contextual = load({ [V1_KEY]: v1([...all, 'browser'], 'browser', false, 500) });
  assert.deepEqual([contextual.session.open, contextual.rightDrawer.open, contextual.rightDrawer.activeView], [true, false, 'artifacts'], 'a contextual view was read as Session');
  for (const damaged of [
    { [V1_KEY]: '{not json' }, { [LAYOUT_KEY]: '{not json', [V1_KEY]: v1(['session'], 'session', false, 500) }, { [LAYOUT_KEY]: { v: 9 } },
    { [V2_KEY]: '{not json', [V1_KEY]: v1(all, 'changes', false, 500) }, { [LAYOUT_KEY]: { v: 2, rightDrawer: { open: true, activeView: 'changes' } } },
  ]) {
    assert.deepEqual(load(damaged), fresh, 'a damaged record gives the default');
  }
  const blocked = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
  assert.deepEqual(createChatLayoutStore({ storage: blocked, model }).loadState(), fresh);
  const legacy = load({ 'jenny.panels.v2': { byView: { chat: { width: 280, collapsed: true } } } });
  assert.deepEqual(legacy.chats, { width: 280, collapsed: true }, 'no older record: the old shell seeds Chats');
  assert.deepEqual([legacy.session, legacy.rightDrawer], [fresh.session, fresh.rightDrawer]);
  const odd = load({ [LAYOUT_KEY]: { v: 3, session: { open: 'yes' }, rightDrawer: { hiddenTools: ['runs', 'session', 'runs', 'live-view'], activeView: 'session' } } });
  assert.deepEqual(odd.rightDrawer.hiddenTools, ['runs', 'live-view']);
  assert.deepEqual([odd.rightDrawer.activeView, odd.session.open], ['artifacts', false], 'Session is never the detail pane\'s view');
  // A record a newer build wrote is read for what this one knows and left as it is; a null width keeps the default.
  const newerRecord = { v: 4, chats: { width: 300 }, session: { open: true, later: 1 }, rightDrawer: { open: true, activeView: 'changes', compactWidth: null, wideWidth: 600, later: true } };
  const newerStore = memoryStorage({ [LAYOUT_KEY]: newerRecord });
  const newer = createChatLayoutStore({ storage: newerStore, model }).loadState();
  assert.deepEqual([newer.chats.width, newer.session.open, newer.rightDrawer.activeView, newer.rightDrawer.compactWidth, newer.rightDrawer.wideWidth], [300, true, 'changes', 340, 600]);
  assert.deepEqual(JSON.parse(newerStore.getItem(LAYOUT_KEY)), newerRecord, 'reading does not overwrite it');
});

test('a saved v2 layout is read once into v3 for each of its cases, keeps its widths and hidden tools, and is left in place', () => {
  const v2 = (drawer) => ({ v: 2, profile: 'chat', chats: { width: 300, collapsed: true }, rightDrawer: Object.assign({ compactWidth: 360, wideWidth: 620, hiddenTools: ['terminal'] }, drawer) });
  for (const [drawer, session, detail, view] of [
    [{ open: true, activeView: 'session' }, true, false, 'artifacts'], // open on Session: Session is open
    [{ open: true, activeView: 'changes' }, false, true, 'changes'], // open on another view: the detail pane, Session closed
    [{ open: false, activeView: 'changes' }, false, false, 'changes'], // closed: both closed, the view remembered
    [{ open: false, activeView: 'session' }, false, false, 'artifacts'],
  ]) {
    const storage = memoryStorage({ [V2_KEY]: v2(drawer), [V1_KEY]: '{"never":"read"}' });
    const before = storage.getItem(V2_KEY);
    const state = createChatLayoutStore({ storage, model }).loadState();
    assert.deepEqual(state, {
      v: 3, profile: 'chat', chats: { width: 300, collapsed: true }, session: { open: session },
      rightDrawer: { open: detail, activeView: view, compactWidth: 360, wideWidth: 620, hiddenTools: ['terminal'] },
    }, JSON.stringify(drawer));
    assert.equal(storage.getItem(V2_KEY), before, 'the v2 record is left in place');
    assert.deepEqual(JSON.parse(storage.getItem(LAYOUT_KEY)), state, 'v3 is written at once');
    storage.setItem(V2_KEY, JSON.stringify(v2({ open: true, activeView: 'project' })));
    assert.deepEqual(createChatLayoutStore({ storage, model }).loadState(), state, 'v2 is never read again');
  }
});

test('mount: a saved view that is unavailable opens Session in its place; the session host is the Session column\'s', () => {
  const storage = memoryStorage({ [LAYOUT_KEY]: { v: 3, rightDrawer: { open: true, activeView: 'live-view' } } });
  const dom = new JSDOM(SHELL, { pretendToBeVisual: true });
  const bench = createChatWorkbench({
    doc: dom.window.document, win: dom.window, workbenchUtils, layoutModel: model, layoutOps: ops,
    store: createChatLayoutStore({ storage, model }), rightStackUtils, jt: (k, d) => d, focusComposer: () => true,
    getFontScale: () => 1, openMode: () => true, rail: () => null, isLiveViewAvailable: () => false,
  });
  bench.mount();
  assert.deepEqual([bench.getDrawerState().activeView, bench.getDrawerState().open], ['artifacts', false]);
  assert.equal(bench.isViewVisible('session'), true);
  assert.equal(dom.window.document.querySelector('[data-rail-view="live-view"]'), null, 'Live is off: no icon');
  assert.equal(bench.hostFor('session').parentNode, dom.window.document.getElementById('chatSessionColumn'));
});

test('Ctrl+` with Terminal open in the drawer but focus in the chat brings focus to the terminal; from inside it closes', (t) => {
  const shortcuts = require('../renderer/shell/renderer-global-shortcuts');
  const dom = new JSDOM('<!doctype html><html data-active-view="chat"><body><textarea id="composer" class="composer-input"></textarea>'
    + '<div class="chat-terminal-panel"><div class="xterm"><textarea class="xterm-helper-textarea"></textarea></div></div></body></html>');
  const api = { toggled: 0, open: true, toggle() { api.toggled += 1; return Promise.resolve(true); }, isAvailable: () => true, isOpen: () => api.open };
  const saved = globalThis.rendererChatTerminalPanel;
  globalThis.rendererChatTerminalPanel = api;
  t.after(() => { globalThis.rendererChatTerminalPanel = saved; });
  const controller = shortcuts.createGlobalShortcutsController({ windowRef: dom.window, documentRef: dom.window.document, callbacks: {} });
  controller.bind();
  t.after(() => controller.dispose());
  const doc = dom.window.document;
  const press = (target) => { target.focus(); target.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: '`', code: 'Backquote', ctrlKey: true, bubbles: true, cancelable: true })); };
  const xterm = doc.querySelector('.xterm-helper-textarea');
  press(doc.getElementById('composer'));
  assert.equal(doc.activeElement, xterm, 'focus moves into the open terminal');
  assert.equal(api.toggled, 0, 'nothing closed');
  press(xterm);
  assert.equal(api.toggled, 1, 'from inside the terminal the chord closes it');
  api.open = false;
  press(doc.getElementById('composer'));
  assert.equal(api.toggled, 2, 'closed: the chord opens it');
});

// External review of e52ad957c: the side panel's own "closed" for Changes and File is "back to Artifacts, still open".
// In Chat nobody asked for Artifacts, so that is a close of the view on screen, never a reopen of it.
test('Escape in Changes: the panel hands the column back, the drawer closes and nothing reopens it', () => {
  const rig = setup({ width: 1600 });
  rig.bench.mount();
  rig.rail.open('code_review');
  assert.equal(rig.bench.isViewVisible('changes'), true);
  const opened = rig.rail.opened.length;
  rig.rail.mode = 'artifact'; // closeCodeReview: artifact mode, still enabled, nobody asked
  rig.rail.sync({});
  assert.equal(rig.bench.getDrawerState().open, false, 'the drawer closed');
  assert.equal(rig.rail.visible, false, 'the rail closed with it');
  assert.equal(rig.rail.opened.length, opened, 'Changes was not opened again');
  assert.equal(rig.icon('artifacts').querySelector('.chat-right-rail-dot'), null, 'Artifacts gets no dot: nothing arrived');
});

test('a file preview that lost its chat closes: its icon leaves and the view open before it gets its panel back', () => {
  const rig = setup({ width: 1600 });
  rig.bench.mount();
  rig.icon('artifacts').click();
  rig.rail.open('file_preview');
  assert.equal(rig.bench.isViewVisible('preview'), true);
  rig.rail.mode = 'artifact'; // a chat switch: the preview is reset and the rail is left open on Artifacts
  rig.rail.sync({});
  assert.equal(rig.icon('preview'), null, 'File left the rail');
  assert.equal(rig.bench.isViewVisible('artifacts'), true, 'the drawer is back on Artifacts');
  assert.equal(rig.rail.visible, true, 'with its panel');
  assert.equal(rig.rail.mode, 'artifact');
  assert.equal(rig.rail.opened.at(-1), 'artifact', 'the empty preview was not opened again');
});

test('a quiet ask while another panel shows: that panel comes back as it was left, not opened afresh', () => {
  const rig = setup({ width: 1600 });
  rig.bench.mount();
  rig.rail.open('code_review');
  rig.rail.openQuiet('browser');
  assert.equal(rig.bench.isViewVisible('changes'), true, 'Changes stays on screen');
  assert.equal(rig.rail.mode, 'code_review');
  assert.equal(rig.rail.visible, true);
  assert.deepEqual(rig.rail.resumed, ['code_review'], 'resumed: its scope and page are kept');
  assert.ok(rig.icon('browser').querySelector('.chat-right-rail-dot'), 'Browser is badged');
});

test('boot with the drawer saved open on Runs asks for its panel once, also while the panel is still loading', () => {
  const rig = setup({ width: 1600, storage: { [V2_KEY]: { v: 2, rightDrawer: { open: true, activeView: 'runs' } } } });
  rig.rail.open = (mode) => { rig.rail.opened.push(mode); return true; }; // its scripts load first: not on screen yet
  rig.bench.mount();
  assert.equal(rig.bench.isViewVisible('runs'), true);
  assert.deepEqual(rig.rail.opened, ['background_tasks']);
});

test('the drawer Close on Browser tells the panel first; focus lands on an icon that is still there', () => {
  const rig = setup({ width: 1600 });
  rig.bench.mount();
  const heard = [];
  rig.q('#artifactReviewPanel').addEventListener('jenny:drawer-view-closed', (event) => heard.push([event.detail.view, rig.rail.visible]));
  rig.rail.open('browser');
  rig.q('[data-drawer-action="close"]').click();
  assert.deepEqual(heard, [['browser', true]], 'heard while the panel is still open');
  assert.equal(rig.icon('browser'), null);
  assert.equal(rig.doc.activeElement.getAttribute('data-rail-view'), 'session');
});
