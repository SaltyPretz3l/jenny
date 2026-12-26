'use strict';

/* Row 190: the Chat room on the workbench; row 204: its right side is a drawer and a rail beside the workbench's
 * split (tests/renderer-chat-right-rail.test.js covers the rail, the drawer and the v2 record in depth). The binding
 * (renderer-chat-workbench.js) in JSDOM with the real model, ops and workbench; its layout store
 * (renderer-chat-layout-store.js) and the side panel's stack (renderer-chat-right-stack.js) against a fake side-panel
 * state machine. */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const model = require('../shared/workbench-layout-model');
const ops = require('../renderer/shared/workbench-layout-ops');
const workbenchUtils = require('../renderer/features/renderer-ide-workbench');
const { createChatWorkbench } = require('../renderer/chat/renderer-chat-workbench');
const { createChatLayoutStore, LAYOUT_KEY, V2_KEY, V1_KEY } = require('../renderer/chat/renderer-chat-layout-store');
const rightStackUtils = require('../renderer/chat/renderer-chat-right-stack');

function memoryStorage(seed = {}) {
  const map = new Map(Object.entries(seed).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), map };
}

const SHELL = '<!doctype html><html data-active-view="chat"><body>'
  + '<div id="workspace"><aside id="viewPanel"><div id="sidebarHistorySection"><h2 class="sidebar-title">Chats</h2>'
  + '<button id="newChatButton" class="new-chat-button">New chat</button></div></aside>'
  + '<main class="main-stage"><div class="main-stage-glow"></div><div id="workspaceRailShell"></div>'
  + '<section id="homeView"></section>'
  + '<section id="chatView" class="chat-view" data-pane-count="1"><div class="chat-pane" id="chatPane0" data-pane-id="0" data-pane-focused="true">'
  + '<textarea data-chat-node="chatInput"></textarea></div>'
  + '<aside id="artifactReviewPanel" class="artifact-review-panel hidden"></aside>'
  + '<aside id="chatContextPanel"></aside></section>'
  + '<section id="ideView"></section></main></div></body></html>';

// A side-panel state machine stand-in: open/close by mode, and present() through the right stack, as the rail does.
// An open made through a view (openMode/resumeMode) is one the person asked for, as the shell bridge marks it.
function fakeRail(getStack) {
  const rail = { visible: false, mode: 'artifact', opened: [], resumed: [], collapses: 0 };
  rail.sync = (extra) => getStack()?.present({ visible: rail.visible, mode: rail.mode, ...extra });
  rail.open = (mode) => { rail.opened.push(mode); rail.visible = true; rail.mode = mode; rail.sync({ explicit: true, userAsked: true }); return true; };
  rail.resume = (mode) => { rail.resumed.push(mode); rail.visible = true; rail.mode = mode; rail.sync({ explicit: true, userAsked: true }); return true; };
  rail.close = () => { rail.visible = false; rail.sync({ explicit: true }); };
  rail.state = () => ({ visible: rail.visible, mode: rail.mode, collapse: () => { rail.collapses += 1; rail.visible = false; rail.sync({}); } });
  return rail;
}

function setup(opts = {}) {
  const dom = new JSDOM(SHELL, { pretendToBeVisual: true });
  const win = dom.window;
  const doc = win.document;
  const storage = memoryStorage(opts.storage);
  let width = opts.width || 0;
  win.HTMLElement.prototype.getBoundingClientRect = function rect() {
    const w = this.id === 'chatWorkbench' ? width : 0;
    return { width: w, height: w ? 800 : 0, top: 0, left: 0, right: w, bottom: w ? 800 : 0, x: 0, y: 0 };
  };
  const calls = { newChat: 0, closeActivity: 0 };
  let bench = null;
  const rail = fakeRail(() => bench && bench.getRightStack());
  bench = createChatWorkbench({
    doc,
    win,
    workbenchUtils,
    layoutModel: model,
    layoutOps: ops,
    store: createChatLayoutStore({ storage, model }),
    rightStackUtils,
    jt: (k, d, p) => String(d).replace(/\{(\w+)\}/g, (m, n) => (p && n in p ? p[n] : m)),
    newChat: () => { calls.newChat += 1; },
    focusComposer: () => true,
    getFontScale: () => 1,
    openMode: (mode) => rail.open(mode),
    resumeMode: (mode) => rail.resume(mode),
    rail: () => rail.state(),
    isActivityAvailable: () => true,
    closeActivity: () => { calls.closeActivity += 1; doc.getElementById('chatContextPanel').classList.remove('activity-mode'); },
    ...(opts.contextMenu ? { contextMenu: opts.contextMenu } : {}),
    ...(opts.panelMenuItems ? { panelMenuItems: opts.panelMenuItems } : {}),
  });
  const q = (s) => doc.querySelector(s);
  return { dom, win, doc, storage, bench, rail, calls, setWidth: (w) => { width = w; }, q, icon: (id) => q(`.chat-right-rail [data-rail-view="${id}"]`) };
}

test('mount adopts the tab row and #chatView as the centre and the Chats content as the left stack; unmount puts all back', () => {
  const rig = setup();
  assert.equal(rig.bench.mount(), true);
  const root = rig.q('#chatWorkbench');
  assert.ok(root && root.classList.contains('chat-workbench'));
  assert.ok(rig.q('#chatWorkbench > .chat-workbench-split.ide-workbench'), 'the workbench lays out its own split host');
  assert.equal(root.parentNode, rig.q('.main-stage'), 'the room sits in the main stage');
  const centre = rig.q('.chat-workbench-centre');
  assert.deepEqual(Array.from(centre.children).map((c) => c.id), ['workspaceRailShell', 'chatView']);
  assert.equal(rig.q('#sidebarHistorySection').parentNode, rig.bench.hostFor('chats'));
  assert.equal(rig.doc.documentElement.dataset.chatWorkbench, 'on');
  const tabs = Array.from(rig.doc.querySelectorAll('[data-wb-tab]')).map((t) => t.getAttribute('data-wb-tab'));
  assert.deepEqual(tabs, ['chats'], 'the right-hand views are not tabs any more');
  assert.ok(rig.q('#chat-wbView-chats'), 'element ids carry the chat- prefix beside the Workspace and the Board');
  assert.ok(rig.bench.hostFor('session').closest('.chat-session-column'), 'Session lives in its own column');

  rig.bench.unmount();
  assert.equal(rig.q('#chatWorkbench'), null);
  assert.equal(rig.q('#sidebarHistorySection').parentNode, rig.q('#viewPanel'));
  const stage = Array.from(rig.q('.main-stage').children).map((c) => c.id || c.className);
  assert.deepEqual(stage, ['main-stage-glow', 'workspaceRailShell', 'homeView', 'chatView', 'ideView']);
  assert.equal(rig.doc.documentElement.dataset.chatWorkbench, undefined);
  assert.equal(rig.bench.toggle('chats'), false, 'an unmounted room answers no');
  assert.equal(rig.bench.mount(), true, 'and mounts again');
});

test('the Chats stack More menu lists the panel actions, then Reset layout (the panel header row is hidden)', () => {
  let shown = null;
  const contextMenu = { show: (o) => { shown = o; }, hide: () => {} };
  const swept = [];
  const rig = setup({ contextMenu, panelMenuItems: () => [{ label: 'Sweep empty chats', action: () => swept.push(1) }] });
  assert.equal(rig.bench.mount(), true);
  rig.q('[data-wb-stack] [data-wb-action="more"]').click();
  assert.ok(shown, 'the More button opens the menu');
  assert.deepEqual(shown.items.map((i) => (i.separator ? '---' : i.label)), ['Sweep empty chats', '---', 'Reset layout']);
  shown.items[0].action();
  assert.equal(swept.length, 1, 'the panel action runs from the stack menu');
  rig.bench.unmount();
});

test('New chat is the Chats stack header action and the folded strip second button', () => {
  const rig = setup();
  rig.bench.mount();
  const header = rig.q('[data-wb-stack] [data-wb-action="view:new-chat"]');
  assert.ok(header, 'header action');
  header.click();
  assert.equal(rig.calls.newChat, 1);
  rig.bench.toggle('chats');
  const strip = rig.q('.wb-strip [data-wb-action="view:new-chat"]') || rig.q('[data-wb-action="view:new-chat"]');
  assert.ok(rig.q('[data-wb-strip="chats"]'), 'the folded stack is a strip with the Chats button');
  strip.click();
  assert.equal(rig.calls.newChat, 2);
  rig.q('[data-wb-strip="chats"]').click();
  assert.equal(rig.bench.isViewVisible('chats'), true, 'the strip button reopens the stack');
});

test('Ctrl+B and Ctrl+Alt+B targets fold and reopen Chats and the drawer, and the layout is saved under one record', () => {
  const rig = setup();
  rig.bench.mount();
  assert.equal(rig.bench.isViewVisible('session'), false, 'a fresh profile starts with the drawer closed');
  rig.bench.toggle('right');
  assert.equal(rig.bench.isViewVisible('session'), true, 'nothing was open before: Session opens');
  assert.equal(JSON.parse(rig.storage.getItem(LAYOUT_KEY)).session.open, true);
  rig.bench.toggle('right');
  assert.equal(rig.bench.isViewVisible('session'), false);
  rig.bench.toggle('chats');
  assert.equal(rig.bench.isViewVisible('chats'), false);
  assert.equal(JSON.parse(rig.storage.getItem(LAYOUT_KEY)).chats.collapsed, true);
  rig.bench.toggle('chats');
  assert.equal(rig.bench.isViewVisible('chats'), true);
});

test('layout store: the workbench tree comes from `chats` and goes back; a Chats stack moved out of the row keeps its width', () => {
  const store = createChatLayoutStore({ storage: memoryStorage(), model });
  const layout = store.layoutFromChats({ width: 280, collapsed: true });
  assert.equal(model.findView(layout, 'chats').collapsed, true);
  assert.deepEqual(store.chatsFromLayout(layout, null), { width: 280, collapsed: true });
  const moved = ops.moveView(layout, 'chats', { edge: 'bottom' });
  assert.deepEqual(store.chatsFromLayout(moved, { width: 300, collapsed: false }).width, 300);
  assert.equal(layout.profile, 'chat');
});

test('right stack: an open side panel moves into the drawer; Session opens beside it; Close collapses the drawer', () => {
  const rig = setup();
  rig.bench.mount();
  const panel = rig.q('#artifactReviewPanel');
  rig.rail.open('tasks');
  assert.equal(panel.parentNode, rig.bench.hostFor('project'), 'one live panel, moved to the drawer slot');
  assert.equal(panel.classList.contains('hidden'), false);
  assert.equal(rig.bench.isViewVisible('project'), true);
  // Row 195: Notes is the same view; it then reopens on the side it last showed.
  rig.rail.open('notes');
  assert.equal(rig.bench.isViewVisible('project'), true);
  rig.icon('artifacts').click();
  rig.icon('project').click();
  assert.equal(rig.rail.mode, 'notes', 'Project reopens on Notes');
  rig.rail.open('background_tasks');
  assert.equal(rig.bench.isViewVisible('runs'), true, 'Runs is a permanent view');
  rig.rail.open('subagents');
  assert.equal(rig.bench.isViewVisible('helpers'), true, 'Helpers has its own dedicated right-rail view');
  rig.icon('helpers').click();
  assert.equal(rig.bench.isViewVisible('helpers'), false, 'clicking Helpers again collapses the drawer');
  rig.icon('helpers').click();
  assert.equal(rig.bench.isViewVisible('helpers'), true, 'clicking Helpers opens subagents mode');
  assert.equal(rig.rail.mode, 'subagents');

  rig.icon('artifacts').click();
  assert.equal(rig.rail.mode, 'artifact', 'an icon opens its mode');
  assert.equal(panel.parentNode, rig.bench.hostFor('artifacts'));

  rig.icon('session').click();
  assert.equal(rig.rail.visible, true, 'Session is a column of its own: the panel stays in the detail pane');
  assert.deepEqual([rig.bench.isViewVisible('session'), rig.bench.isViewVisible('artifacts')], [true, true]);

  rig.icon('changes').click();
  assert.equal(rig.rail.mode, 'code_review');
  rig.rail.close(); // the panel's own Close
  assert.equal(rig.bench.isViewVisible('changes'), false, 'Close collapses the drawer');
  assert.ok(rig.icon('changes'), 'and the icon stays');
});

test('right stack: collapsing closes the panel; a contextual view joins on open and its Close removes it; Terminal stays', () => {
  const rig = setup();
  rig.bench.mount();
  rig.rail.open('notes');
  rig.bench.toggle('right');
  assert.equal(rig.rail.visible, false, 'a collapsed drawer closes the panel');
  assert.ok(rig.rail.collapses >= 1);

  rig.rail.open('file_preview');
  assert.deepEqual(rig.bench.getDrawerState().contextual, ['preview'], 'the file preview joined the rail');
  assert.equal(rig.bench.isViewVisible('preview'), true);
  assert.equal(rig.q('#artifactReviewPanel').parentNode, rig.bench.hostFor('preview'));
  rig.q('[data-drawer-action="close"]').click();
  assert.deepEqual(rig.bench.getDrawerState().contextual, [], 'Close removes the contextual icon');
  assert.equal(rig.rail.visible, false);

  rig.rail.open('terminal');
  rig.rail.close();
  assert.ok(rig.icon('terminal'), 'the panel Close on Terminal keeps its icon');
  assert.equal(rig.bench.isViewVisible('terminal'), false, 'and collapses the drawer');
});

test('row 197: Live is a permanent icon; the drawer lends its wide width to Wide', () => {
  const rig = setup({ width: 1600 });
  rig.bench.mount();
  rig.rail.open('live');
  assert.equal(rig.bench.isViewVisible('live-view'), true);
  assert.equal(rig.icon('live-view').getAttribute('title'), 'Live');
  assert.equal(rig.q('#artifactReviewPanel').parentNode, rig.bench.hostFor('live-view'));
  const size = rig.bench.getRightStack().size;
  assert.equal(size.get().width, 480);
  assert.equal(size.get().room, 1600);
  assert.equal(size.set(700), true);
  assert.equal(JSON.parse(rig.storage.getItem(LAYOUT_KEY)).rightDrawer.wideWidth, 700, 'the wide class takes it');
  rig.rail.close();
  assert.equal(rig.bench.isViewVisible('live-view'), false);
  assert.ok(rig.icon('live-view'));
});

test('Activity is a contextual view: open, its panel moves into the drawer; closed, it goes home and the icon leaves', async () => {
  const rig = setup();
  rig.bench.mount();
  const context = rig.q('#chatContextPanel');
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  context.classList.add('activity-mode');
  await tick();
  assert.ok(rig.icon('activity'), 'Activity joined the rail');
  assert.equal(context.parentNode, rig.bench.hostFor('activity'));
  assert.equal(rig.bench.isViewVisible('activity'), true);
  context.classList.remove('activity-mode');
  await tick();
  assert.equal(rig.icon('activity'), null, 'its own Close takes the icon away');
  assert.equal(context.parentNode, rig.q('#chatView'), 'and the panel goes home');

  context.classList.add('activity-mode');
  await tick();
  rig.q('[data-drawer-action="close"]').click();
  await tick();
  assert.equal(rig.calls.closeActivity, 1, 'the header Close closes Activity');
  assert.equal(rig.icon('activity'), null);
  // The side panel can still park in #chatView while Activity lives elsewhere.
  context.classList.add('activity-mode');
  await tick();
  rig.rail.open('file_preview');
  rig.rail.close();
  assert.equal(rig.q('#artifactReviewPanel').parentNode, rig.q('#chatView'), 'never detached');
  rig.bench.unmount();
  assert.equal(context.parentNode, rig.q('#chatView'), 'unmount puts Activity home');
});

test('a v1 layout migrates once: a shown Project view reopens its panel; Tasks and Notes became Project', () => {
  const saved = model.setActiveView(ops.addView(model.createDefaultLayout('chat'), 'terminal', 'session'), 'project');
  const rig = setup({ storage: { [V1_KEY]: saved } });
  rig.bench.mount();
  assert.equal(rig.bench.isViewVisible('project'), true, 'v1 kept the stack open on Project');
  assert.deepEqual(rig.rail.opened, ['tasks'], 'the shown Project view opened its panel once');
  const old = JSON.parse(JSON.stringify(model.createDefaultLayout('chat')).replace('"views":["session","artifacts","changes","project"],"active":"session"', '"views":["session","tasks","artifacts","notes","changes","background"],"active":"notes"'));
  const renamed = setup({ storage: { [V1_KEY]: old } });
  renamed.bench.mount();
  assert.equal(renamed.bench.getDrawerState().activeView, 'project', 'Notes became Project, still the open one');
});

test('a saved panel view waits while another room is on screen, then reopens its panel when Chat shows', async () => {
  const rig = setup({ storage: { [V2_KEY]: { v: 2, rightDrawer: { open: true, activeView: 'project' } } } });
  const root = rig.win.document.documentElement;
  root.dataset.activeView = 'home';
  rig.bench.mount();
  assert.deepEqual(rig.rail.opened, [], 'nothing opens (and nothing pulls the user into Chat) from Home');
  root.dataset.activeView = 'chat';
  rig.bench.render();
  await new Promise((resolve) => rig.win.requestAnimationFrame(resolve));
  assert.deepEqual(rig.rail.opened, ['tasks'], 'Chat on screen: the Project view opens its panel once');
});

test('two panes keep 360px each, or the second folds once Chats is a strip beside the rail', () => {
  const rig = setup({ width: 1400 });
  rig.bench.mount();
  const view = rig.q('#chatView');
  view.dataset.paneCount = '2';
  rig.bench.render();
  return new Promise((resolve) => rig.win.requestAnimationFrame(resolve)).then(() => {
    assert.equal(view.dataset.splitFolded, undefined, '1400px holds two panes');
    rig.setWidth(780);
    rig.bench.render();
    return new Promise((resolve) => rig.win.requestAnimationFrame(resolve));
  }).then(() => {
    assert.equal(view.dataset.splitFolded, 'true', '780 - 38 - 32 < 720: the second pane folds');
    rig.setWidth(900);
    rig.bench.render();
    return new Promise((resolve) => rig.win.requestAnimationFrame(resolve));
  }).then(() => {
    assert.equal(view.dataset.splitFolded, undefined, 'and returns when the room widens');
    rig.bench.unmount();
    assert.equal(view.dataset.splitFolded, undefined);
  });
});

// The booted app (renderer-shell-harness): the workbench's scripts load at boot, then it mounts by default.
async function bootApp(t) {
  const { loadRendererApp, waitForStartupCurtainRemoval, waitForUi } = require('./helpers/renderer-shell-harness');
  const app = await loadRendererApp();
  t.after(async () => { await app.dispose(); });
  await waitForStartupCurtainRemoval(app.window);
  for (let i = 0; i < 40 && !app.window.rendererChatWorkbenchController?.isMounted?.(); i += 1) await waitForUi(app.window, 5);
  await waitForUi(app.window, 30);
  const pressCtrl = (key, extra = {}) => app.window.dispatchEvent(new app.window.KeyboardEvent('keydown', { key, ctrlKey: true, bubbles: true, cancelable: true, ...extra }));
  return { app, win: app.window, doc: app.window.document, bench: app.window.rendererChatWorkbenchController, wait: (n) => waitForUi(app.window, n), pressCtrl };
}

test('app boot: Ctrl+B folds the Chats stack, Ctrl+Alt+B and Ctrl+Backslash fold and reopen the right stack', async (t) => {
  const { doc, bench, wait, pressCtrl } = await bootApp(t);
  assert.ok(bench && bench.isMounted(), 'the Chat room mounts its workbench by default');
  assert.equal(doc.getElementById('workspace').classList.contains('panel-none'), true, 'the old Chats panel column is gone');
  assert.equal(doc.getElementById('sidebarHistorySection').closest('[data-wb-view]')?.getAttribute('data-wb-view'), 'chats');
  doc.getElementById('chatTopRailTab').focus();
  pressCtrl('b');
  await wait(30);
  assert.equal(bench.isViewVisible('chats'), false, 'Ctrl+B folds Chats');
  pressCtrl('b');
  await wait(30);
  assert.equal(bench.isViewVisible('chats'), true, 'and reopens it');
  const rightOpen = bench.isViewVisible('session');
  pressCtrl('b', { altKey: true });
  await wait(30);
  assert.equal(bench.isViewVisible('session'), !rightOpen, 'Ctrl+Alt+B flips the right stack');
  pressCtrl('\\', { code: 'Backslash' });
  await wait(30);
  assert.equal(bench.isViewVisible('session'), rightOpen, 'Ctrl+Backslash flips it back');
});

// The real side panel in the booted app: a Project or Changes icon must keep its view shown. The rail's stored prefs
// lag behind a non-artifact mode, so the stack reads the live mode (regression, 2026-11-23).
test('app boot: the Project and Changes icons show their panel and keep the drawer open', async (t) => {
  const { doc, bench, wait } = await bootApp(t);
  assert.ok(bench && bench.isMounted());
  const icon = (view) => doc.querySelector(`#chatWorkbench [data-rail-view="${view}"]`);
  assert.ok(doc.querySelector('#chatWorkbench nav.chat-right-rail'), 'the booted room has the rail');
  // No chat yet: the panel cannot open, and the view still shows (no phantom dismissal).
  icon('project').click();
  await wait(30);
  assert.equal(bench.isViewVisible('project'), true, 'a view with no chat to show keeps the drawer open');
  doc.getElementById('newChatButton').click();
  await wait(15);
  for (const view of ['project', 'changes']) {
    bench.collapseDrawer();
    await wait(15);
    icon(view).click();
    await wait(30);
    assert.equal(bench.isViewVisible(view), true, `${view} stays shown after the render`);
    const panel = doc.getElementById('artifactReviewPanel');
    assert.equal(panel.parentNode, bench.hostFor(view), `${view}: the panel is in its host`);
    assert.equal(panel.classList.contains('hidden'), false, `${view}: the panel shows`);
  }
});

// Row 204: Runs is always on the rail, but its panel's scripts load on first use. The icon must load and show it,
// not leave a pressed icon over an empty drawer.
test('app boot: the Runs icon loads its panel on first use and shows it in the drawer', async (t) => {
  const { win, doc, bench, wait } = await bootApp(t);
  // The harness loader refuses scripts outside its manifests; let it run the Runs panel's six, as the app's loader does.
  const refuse = win.scriptLoaderUtils.ensureScript.bind(win.scriptLoaderUtils);
  win.scriptLoaderUtils.ensureScript = async (request) => {
    if (!/renderer-(background-tasks-(panel(-render)?|output)|linked-chat-page|run-timeline-view|subagent-session-detail)\.js$/.test(request.src)) return refuse(request);
    if (!request.isReady()) win.eval(require('node:fs').readFileSync(require('node:path').join(__dirname, '..', request.src), 'utf8'));
    return request.isReady();
  };
  doc.getElementById('newChatButton').click();
  await wait(15);
  assert.equal(win.rendererBackgroundTasksPanelOwner, undefined, 'the panel is not loaded before its first use');
  doc.querySelector('#chatWorkbench [data-rail-view="runs"]').click();
  const panel = doc.getElementById('artifactReviewPanel');
  for (let i = 0; i < 40 && panel.classList.contains('hidden'); i += 1) await wait(10);
  assert.equal(bench.isViewVisible('runs'), true, 'Runs stays shown');
  assert.equal(panel.classList.contains('hidden'), false, 'its panel shows');
  assert.equal(panel.parentNode, bench.hostFor('runs'), 'in the drawer');
  assert.equal(panel.getAttribute('data-artifact-review-mode'), 'background_tasks');
});

test('row 190 Wave 4: a room stack over the Workspace layout: Artifacts joins beside the chat, its Close sends the panel home', () => {
  const dom = new JSDOM('<!doctype html><body><section id="chatView"><aside id="chatContextPanel"></aside></section>'
    + '<aside id="artifactReviewPanel" class="artifact-review-panel hidden"></aside></body>');
  const doc = dom.window.document;
  let layout = model.createDefaultLayout();
  const hosts = new Map();
  const host = (id) => { if (!hosts.has(id)) { const el = doc.createElement('div'); doc.body.appendChild(el); hosts.set(id, el); } return hosts.get(id); };
  const visible = (id) => { const found = model.findView(layout, id); return Boolean(found) && !found.collapsed && found.active; };
  const wb = { hostFor: host, isViewVisible: visible, revealView: (id) => { layout = model.revealView(layout, id); return true; }, collapseStackOf: () => {}, getActiveView: (id) => { const f = model.findView(layout, id); return f && f.active ? id : null; } };
  const rail = { visible: false, mode: 'artifact', collapses: 0, collapse() { this.visible = false; this.collapses += 1; } };
  rightStackUtils.setPanelAccess({ rail: () => rail, openMode: (mode) => { rail.visible = true; rail.mode = mode; return true; } });
  const stack = rightStackUtils.createRoomStack({
    workbench: wb, getLayout: () => layout, commit: (next) => { layout = next; }, model, ops, doc,
    modeViews: { artifact: 'artifacts', tasks: 'tasks', notes: 'notes' }, near: ['notes', 'tasks', 'artifacts', 'changes', 'chat'],
  });
  assert.deepEqual(Object.keys(stack.views()), ['artifacts', 'tasks', 'notes']);
  assert.equal(stack.serves('artifact'), true);
  assert.equal(stack.serves('code_review'), false, 'no Changes mode here: the dock has its own');
  const panel = doc.getElementById('artifactReviewPanel');
  stack.present({ visible: true, mode: 'artifact', panel });
  assert.equal(model.findView(layout, 'artifacts'), null, 'a panel already open when the room came on screen adds no tab');
  stack.present({ visible: true, mode: 'artifact', panel, explicit: true });
  const found = model.findView(layout, 'artifacts');
  assert.ok(found, 'Artifacts joined the tree');
  assert.equal(found.stackId, model.findView(layout, 'chat').stackId, 'in the stack of the chat');
  assert.equal(panel.parentNode, host('artifacts'), 'the one panel moved into its host');
  assert.equal(panel.classList.contains('hidden'), false);
  rail.visible = true;
  stack.releaseViews();
  assert.equal(model.findView(layout, 'artifacts'), null, 'a reset takes the tab out first');
  assert.equal(panel.parentNode, doc.getElementById('chatView'), 'and the live panel went home, still in the document');
  stack.present({ visible: true, mode: 'artifact', panel, explicit: true });
  stack.closeView('artifacts');
  assert.equal(model.findView(layout, 'artifacts'), null, 'its Close takes the tab out');
  assert.equal(panel.parentNode, doc.getElementById('chatView'), 'the panel went home');
  assert.equal(panel.nextSibling, doc.getElementById('chatContextPanel'), 'before Activity');
  assert.equal(rail.collapses, 1, 'and closed without a dismissal');
  const leave = rightStackUtils.registerRoom('ide', () => stack);
  assert.equal(rightStackUtils.roomStack('ide'), stack);
  assert.equal(rightStackUtils.roomStack('board'), null);
  leave();
  assert.equal(rightStackUtils.roomStack('ide'), null);
  rightStackUtils.setPanelAccess({ rail: () => null, openMode: () => false });
});

test('the composition hands the side panel to the Workspace and Board room stacks, and takes it back on teardown', () => {
  const { composeChatWorkbench } = require('../renderer/app/renderer-app-chat-workbench-composition');
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  const given = [];
  const cleanups = [];
  const rail = { visible: true, mode: 'tasks' };
  const opened = [];
  const bridge = { getRailState: () => rail, openRailMode: (mode) => { opened.push(mode); return true; } };
  composeChatWorkbench({
    state: {}, windowRef: { rendererChatRightStack: { setPanelAccess: (access) => given.push(access) }, addEventListener() {}, removeEventListener() {} },
    documentRef: dom.window.document, getArtifactBridge: () => bridge, registerCleanup: (fn) => cleanups.push(fn),
  });
  assert.equal(given.length, 1, 'handed over at compose time, before any room stack presents');
  assert.equal(given[0].rail(), rail);
  assert.equal(given[0].openMode('notes'), true);
  assert.deepEqual(opened, ['notes']);
  cleanups.forEach((fn) => fn());
  assert.equal(given.length, 2);
  assert.equal(given[1].rail(), null, 'teardown leaves no stale state machine behind');
});

test('a room stack drops a side-panel tab its saved layout still holds, so a restart never opens on an empty tab', () => {
  let layout = ops.addView(model.createDefaultLayout(), 'artifacts', 'chat');
  assert.ok(model.findView(layout, 'artifacts'), 'precondition: the saved layout holds the tab');
  const commits = [];
  rightStackUtils.createRoomStack({
    workbench: { hostFor: () => null, isViewVisible: () => false, revealView: () => false, collapseStackOf: () => {}, getActiveView: () => null },
    getLayout: () => layout, commit: (next) => { commits.push(next); layout = next; }, model, ops, doc: new JSDOM('').window.document,
    modeViews: { artifact: 'artifacts' }, near: ['changes', 'chat'],
  });
  assert.equal(commits.length, 1);
  assert.equal(model.findView(layout, 'artifacts'), null);
});

test('a Chat workbench render while another room is on screen leaves the panel that room shows alone', async () => {
  const rig = setup();
  rig.bench.mount();
  rig.bench.toggle('right');
  assert.equal(rig.bench.isViewVisible('session'), true);
  rig.doc.documentElement.dataset.activeView = 'ide';
  // The Workspace opened the panel in its own stack: the rail is open on a mode Chat's drawer is not showing.
  rig.rail.visible = true;
  rig.rail.mode = 'artifact';
  rig.bench.render();
  await new Promise((resolve) => rig.win.requestAnimationFrame(resolve));
  assert.equal(rig.rail.collapses, 0, 'the hidden room never closes it');
  assert.equal(rig.rail.visible, true);
});

test('a panel closed because its drawer collapsed comes back as it was left, not freshly opened', () => {
  const rig = setup();
  rig.bench.mount();
  rig.icon('changes').click();
  assert.deepEqual(rig.rail.opened, ['code_review']);
  rig.bench.toggle('right');
  assert.equal(rig.rail.visible, false, 'the collapsed drawer closed the panel');
  rig.bench.toggle('right');
  assert.equal(rig.rail.visible, true);
  assert.deepEqual(rig.rail.opened, ['code_review'], 'no second open: the review on screen is not replaced');
  assert.deepEqual(rig.rail.resumed, ['code_review']);
  // An icon the person picks still opens its mode fresh.
  rig.icon('artifacts').click();
  rig.icon('changes').click();
  assert.deepEqual(rig.rail.opened, ['code_review', 'artifact', 'code_review']);
});

test('composition badges: Changes counts without the Changes client, Artifacts dots on new artifacts until shown', async () => {
  const { composeChatWorkbench } = require('../renderer/app/renderer-app-chat-workbench-composition');
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  const win = dom.window;
  const lists = [];
  let onChanged = null;
  let given = null;
  const visible = new Set();
  const controller = { mounted: false, renders: 0, isMounted() { return this.mounted; }, mount() { this.mounted = true; return true; }, render() { this.renders += 1; }, isViewVisible: (id) => visible.has(id), hostFor: () => null, dispose() {} };
  Object.assign(win, {
    jennyShell: { suggestedChanges: { list: (req) => { lists.push(req.sessionId); return Promise.resolve({ ok: true, entries: [], pending_count: 3 }); }, onChanged: (fn) => { onChanged = fn; return () => { onChanged = null; }; } } },
    rendererChatWorkbench: { createChatWorkbench: (deps) => { given = deps; return controller; } },
    jennyWorkbenchLayoutModel: {}, rendererChatLayoutStore: { createChatLayoutStore: () => ({}) }, rendererChatRightStack: { setPanelAccess() {} },
  });
  const state = { currentSessionId: 's1', features: { featureFlags: {} } };
  const cleanups = [];
  composeChatWorkbench({ state, windowRef: win, documentRef: win.document, getArtifactBridge: () => null, registerCleanup: (fn) => cleanups.push(fn) });
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(given.badges.changes(), null, 'nothing known yet');
  given.badges.changes();
  await flush();
  assert.deepEqual(lists, ['s1'], 'one list per chat, never a load of the Changes view');
  assert.deepEqual(given.badges.changes(), { count: 3 });
  assert.ok(controller.renders >= 1, 'the rail repaints when the count lands');
  onChanged({ session_id: 's1', pending_count: 5 });
  assert.deepEqual(given.badges.changes(), { count: 5 }, 'the change event carries the count');
  win.dispatchEvent(new win.Event('focus'));
  await flush();
  assert.deepEqual(lists, ['s1', 's1'], 'and once per window focus');
  win.document.documentElement.dataset.activeView = 'ide';
  win.dispatchEvent(new win.Event('focus'));
  await flush();
  assert.deepEqual(lists, ['s1', 's1'], 'not while another room is on screen');
  win.document.documentElement.dataset.activeView = 'chat';
  const renders = controller.renders;
  win.dispatchEvent(new win.CustomEvent('jenny:focused-chat-changed'));
  assert.equal(controller.renders, renders + 1, 'a chat switch repaints the rail: its badges are per chat');
  win.rendererSuggestedChangesClient = { getSharedClient: () => ({ peek: () => ({ pending_count: 7 }), subscribe: () => () => {} }) };
  assert.deepEqual(given.badges.changes(), { count: 7 }, 'a loaded Changes client answers from its cache');
  win.dispatchEvent(new win.Event('focus'));
  await flush();
  assert.deepEqual(lists, ['s1', 's1'], 'and a loaded client makes the focus read unnecessary');
  assert.equal(given.isViewAvailable('terminal'), false, 'Terminal needs the panel and the pty bridge, as the More menu did');

  assert.equal(given.badges.artifacts(), null);
  win.dispatchEvent(new win.CustomEvent('jenny:artifacts-arrived', { detail: { sessionId: 's1' } }));
  assert.deepEqual(given.badges.artifacts(), { dot: { tone: 'accent' } });
  visible.add('artifacts');
  given.onRendered();
  assert.equal(given.badges.artifacts(), null, 'shown: the dot clears');
  win.dispatchEvent(new win.CustomEvent('jenny:artifacts-arrived', { detail: { sessionId: 's1' } }));
  assert.equal(given.badges.artifacts(), null, 'no dot while Artifacts is on screen');
  cleanups.forEach((fn) => fn());
  assert.equal(onChanged, null, 'teardown unsubscribes');
});

// Row 239 F4: a flexed #chatView is laid out twice, and each pass restyles every hidden element under the
// thread stage's size container (35 ms a keystroke at 1,978 rows); out of flow it is laid out once.
test('the chat view fills the centre out of flow while it is the centre\'s only child', () => {
  const { loadCascade, assertDeclares } = require('./helpers/css-cascade');
  const css = loadCascade();
  assertDeclares(css, '.chat-workbench-centre', { position: 'relative' });
  assertDeclares(css, '.chat-workbench-centre > .chat-view:only-child', { position: 'absolute', inset: '0' });
});

test('an open Artifacts pane closes for a chat that has none and comes back with the next chat that has some', () => {
  const { createArtifactsFollow } = require('../renderer/app/renderer-app-chat-workbench-composition');
  const counts = { a: 2, empty: 0, none: 0, late: null, '': 0 };
  let view = 'artifacts';
  let split = false;
  const follow = createArtifactsFollow({ count: (id) => counts[id], isShown: () => view === 'artifacts', isDetailOpen: () => view !== '', isSplit: () => split,
    close: () => { view = ''; }, open: () => { view = 'artifacts'; } });
  const go = (from, to) => { follow.chatChanged(from, to); return view; };
  assert.deepEqual([go('a', 'empty'), go('empty', 'none'), go('none', 'a')], ['', '', 'artifacts']);
  assert.equal(go('a', 'late'), 'artifacts', 'nothing moves before the chat is read');
  counts.late = 0; follow.counted('late');
  assert.equal(view, '');
  view = 'changes'; assert.equal(go('late', 'a'), 'changes', 'the view opened meanwhile stays');
  view = 'artifacts'; assert.equal(go('', 'empty'), 'artifacts', 'opened on purpose in an empty chat, it stays (also when a new chat gets its id)');
  split = true; assert.equal(go('a', 'empty'), 'artifacts', 'two panes: a click between them moves nothing');
});
