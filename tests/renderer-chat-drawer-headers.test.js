'use strict';

// new-test-file: the nine-panel header contract is a new surface
// Row 204, spec section 5: one 36px header row per drawer panel. The binding in JSDOM with the real workbench, layout
// model, ops, right stack and drawer, the side panel's real chrome markup, and styles/chat-right-rail.css in the page.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const model = require('../shared/workbench-layout-model');
const ops = require('../renderer/shared/workbench-layout-ops');
const workbenchUtils = require('../renderer/features/renderer-ide-workbench');
const { createChatWorkbench } = require('../renderer/chat/renderer-chat-workbench');
const { createChatLayoutStore } = require('../renderer/chat/renderer-chat-layout-store');
const rightStackUtils = require('../renderer/chat/renderer-chat-right-stack');
const chromeRender = require('../renderer/features/renderer-artifact-panel-chrome-render');
const terminalRender = require('../renderer/chat/renderer-chat-terminal-panel-render');
const runsRender = require('../renderer/features/renderer-background-tasks-panel-render');
const { createShellSidePanel } = require('../renderer/shell/renderer-shell-side-panel');

const RAIL_CSS = fs.readFileSync(path.join(__dirname, '..', 'styles', 'chat-right-rail.css'), 'utf8');

function memoryStorage() {
  const map = new Map();
  return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)) };
}

const SHELL = '<!doctype html><html data-active-view="chat"><head><style>' + RAIL_CSS + '</style></head><body>'
  + '<div id="workspace"><aside id="viewPanel"><div id="sidebarHistorySection"></div></aside>'
  + '<main class="main-stage"><div id="workspaceRailShell"></div>'
  + '<section id="chatView" class="chat-view" data-pane-count="1"><div class="chat-pane" id="chatPane0" data-pane-id="0" data-pane-focused="true">'
  + '<textarea data-chat-node="chatInput"></textarea></div>'
  + '<aside id="artifactReviewPanel" class="artifact-review-panel artifact-panel-v3 hidden"></aside>'
  + '<aside id="chatContextPanel" class="chat-context-panel"></aside></section></main></div></body></html>';

const ACTIVITY_FRAME = '<section class="chat-activity-host"><div class="activity-panel-header"><strong>Activity</strong>'
  + '<button type="button" class="activity-action" data-activity-action="close">Close</button></div><div class="activity-panel-body"></div></section>';

function setup() {
  const dom = new JSDOM(SHELL, { pretendToBeVisual: true });
  const win = dom.window;
  const doc = win.document;
  doc.getElementById('artifactReviewPanel').innerHTML = chromeRender.buildPanelHtml();
  win.HTMLElement.prototype.getBoundingClientRect = function rect() {
    const w = this.id === 'chatWorkbench' ? 1600 : (this.classList.contains('chat-right-drawer-controls') ? 84 : 0);
    return { width: w, height: w ? 800 : 0, top: 0, left: 0, right: w, bottom: w ? 800 : 0, x: 0, y: 0 };
  };
  const rail = { visible: false, mode: 'artifact' };
  let bench = null;
  // As renderer-artifact-review-rail.js presents it: the panel rides along, so the stack sets its mode attribute.
  const sync = (extra) => bench && bench.getRightStack()?.present({ visible: rail.visible, mode: rail.mode, panel: doc.getElementById('artifactReviewPanel'), ...extra });
  rail.open = (mode) => { rail.visible = true; rail.mode = mode; sync({ explicit: true, userAsked: true }); return true; };
  rail.state = () => ({ visible: rail.visible, mode: rail.mode, collapse: () => { rail.visible = false; sync({}); } });
  bench = createChatWorkbench({
    doc, win, workbenchUtils, layoutModel: model, layoutOps: ops,
    store: createChatLayoutStore({ storage: memoryStorage(), model }),
    rightStackUtils,
    jt: (k, d, p) => String(d).replace(/\{(\w+)\}/g, (m, n) => (p && n in p ? p[n] : m)),
    newChat: () => {}, focusComposer: () => true, getFontScale: () => 1,
    openMode: (mode) => rail.open(mode), resumeMode: (mode) => rail.open(mode), rail: () => rail.state(),
    isActivityAvailable: () => true,
    closeActivity: () => doc.getElementById('chatContextPanel').classList.remove('activity-mode'),
  });
  bench.mount();
  const q = (s) => doc.querySelector(s);
  const icon = (id) => q(`.chat-right-rail [data-rail-view="${id}"]`);
  const drawer = q('.chat-right-drawer');
  const display = (el) => win.getComputedStyle(el).display;
  const controls = () => Array.from(drawer.querySelectorAll('[data-drawer-action]')).map((b) => b.dataset.drawerAction);
  return { dom, win, doc, bench, rail, q, icon, drawer, display, controls };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));
const labelHidden = (title) => title.hidden === true && title.getAttribute('aria-hidden') === 'true';

test('red run: a panel view owns the one header row; the drawer label leaves the accessibility tree', () => {
  const rig = setup();
  rig.icon('artifacts').click();
  const drawer = rig.q('.chat-right-drawer');
  assert.equal(rig.bench.isViewVisible('artifacts'), true);
  assert.ok(rig.q('.chat-right-drawer #artifactReviewPanel:not(.hidden) > .artifact-panel-header'), 'the panel header is in the drawer');
  assert.equal(drawer.dataset.ownHeader, 'true');
  const title = rig.q('.chat-right-drawer-title');
  assert.ok(title.hidden || title.getAttribute('aria-hidden') === 'true', 'the drawer label is hidden from the accessibility tree');
});

// view -> [the side-panel mode that shows it, the drawer controls after the panel's own actions]
const PANEL_VIEWS = {
  artifacts: ['artifact', ['wide', 'maximize', 'close']],
  changes: ['code_review', ['wide', 'maximize', 'close']],
  project: ['tasks', ['maximize', 'close']],
  runs: ['background_tasks', ['maximize', 'close']],
  terminal: ['terminal', ['wide', 'maximize', 'close']],
  'live-view': ['live', ['wide', 'maximize', 'close']],
  browser: ['browser', ['wide', 'maximize', 'close']],
  preview: ['file_preview', ['wide', 'maximize', 'close']],
};

test('each panel view: one row, the panel\'s; the drawer controls end it in order and follow it in focus order', () => {
  for (const [view, [mode, expected]] of Object.entries(PANEL_VIEWS)) {
    const rig = setup();
    rig.rail.open(mode);
    assert.equal(rig.bench.isViewVisible(view), true, view);
    assert.equal(rig.drawer.dataset.ownHeader, 'true', `${view}: the panel brings the row`);
    assert.ok(labelHidden(rig.q('.chat-right-drawer-title')), `${view}: no label row above the panel header`);
    assert.equal(rig.drawer.style.getPropertyValue('--chat-drawer-controls-inline-size'), '84px', `${view}: the row reserves the controls' width`);
    assert.deepEqual(rig.controls(), expected, `${view}: Wide (wide class), Maximize, then Close`);
    assert.equal(rig.drawer.lastElementChild, rig.q('.chat-right-drawer-header'), `${view}: the controls come after the panel in focus order`);
    const menus = rig.doc.querySelectorAll('#chatRightDrawer [aria-haspopup="menu"]:not(.hidden)');
    assert.ok(menus.length <= 1, `${view}: at most one More in the row (${menus.length})`);
    assert.equal(rig.drawer.querySelector('.chat-right-drawer-header [aria-haspopup]'), null, `${view}: the drawer adds no menu`);
    rig.dom.window.close();
  }
});

test('Session is a column with no header row: no label, no control of the pane, no More', () => {
  const rig = setup();
  rig.icon('session').click();
  const column = rig.q('#chatSessionColumn');
  assert.equal(column.hidden, false);
  assert.equal(rig.drawer.hidden, true, 'the detail pane stays closed');
  assert.equal(column.querySelector('.chat-right-drawer-header, .chat-right-drawer-title, [data-drawer-action]'), null);
  assert.equal(column.querySelector('[aria-haspopup="menu"]'), null);
  assert.equal(column.children.length, 1, 'the column holds the Session host and nothing else');
});

test('an empty panel view (no chat for now) shows the drawer\'s label row until its panel is back', async () => {
  const rig = setup();
  rig.icon('artifacts').click();
  const panel = rig.q('#artifactReviewPanel');
  assert.equal(rig.drawer.dataset.ownHeader, 'true');
  panel.classList.add('hidden'); // the side panel waits for a chat; the drawer stays on Artifacts
  await settle();
  assert.equal(rig.bench.isViewVisible('artifacts'), true);
  assert.equal(rig.drawer.dataset.ownHeader, undefined, 'no panel row: the label row shows');
  assert.equal(rig.q('.chat-right-drawer-title').textContent, 'Artifacts');
  assert.equal(rig.q('.chat-right-drawer-title').hidden, false);
  panel.classList.remove('hidden');
  await settle();
  assert.equal(rig.drawer.dataset.ownHeader, 'true', 'the panel is back: its row again');
});

test('the panel\'s own Close and Live\'s Wide are not shown in the drawer, and still are outside it', () => {
  const rig = setup();
  const panel = rig.q('#artifactReviewPanel');
  const header = panel.querySelector('.artifact-panel-header');
  header.insertAdjacentHTML('beforeend', '<div class="bu-bar lv-bar"><button type="button" class="lv-primary"></button><span class="lv-spacer"></span><button type="button" class="lv-wide-btn"></button></div>');
  const close = panel.querySelector('#artifactReviewCollapseButton');
  const wide = panel.querySelector('.lv-wide-btn');
  rig.rail.open('live');
  assert.ok(rig.drawer.contains(panel));
  assert.equal(rig.display(close), 'none', 'the drawer\'s Close replaces the panel\'s');
  assert.equal(rig.display(wide), 'none', 'the drawer\'s Wide replaces Live\'s');
  assert.equal(rig.display(panel.querySelector('.artifact-panel-header-primary')), 'flex', 'Live names its row');
  rightStackUtils.parkSidePanel(panel); // its home outside the drawer (Workspace and Board host it the same way)
  assert.equal(rig.drawer.contains(panel), false);
  assert.notEqual(rig.display(close), 'none');
  assert.notEqual(rig.display(wide), 'none');
});

test('Live\'s title in the drawer is not capped by the side panel\'s glyph allowance (gate 2026-12-12: it read "L.")', () => {
  const { assertDeclares, loadCascade } = require('./helpers/css-cascade');
  assertDeclares(loadCascade(), '.chat-right-drawer[data-own-header="true"] .artifact-review-panel[data-artifact-review-mode="live"] .artifact-panel-title', { 'max-width': 'none' });
  // Helpers keeps the side panel's row in the page, hidden: "From <chat>" is still the first row on screen.
  assertDeclares(loadCascade(), '.chat-right-drawer[data-own-header="true"] .artifact-review-panel[data-artifact-review-mode="subagents"] > .side-panel-owner-line',
    { 'padding-inline-end': 'calc(var(--chat-drawer-controls-inline-size, 0px) + var(--space-2))' });
});

test('every panel row is 36px and leaves the drawer controls their room', () => {
  const rig = setup();
  const panel = rig.q('#artifactReviewPanel');
  panel.insertAdjacentHTML('beforeend', '<div class="artifact-panel-v2-scroll"><section class="task-rail-surface"><div class="project-tab-head"></div></section>'
    + '<div class="subagent-monitor-shell"><div class="subagent-monitor-header"></div></div></div>');
  rig.rail.open('tasks');
  for (const selector of ['.artifact-panel-header', '.subagent-monitor-header']) {
    const style = rig.win.getComputedStyle(panel.querySelector(selector));
    assert.equal(style.blockSize, 'var(--drawer-header-height)', selector);
    assert.equal(style.minBlockSize, 'var(--drawer-header-height)', selector);
    assert.match(style.paddingInlineEnd, /var\(--chat-drawer-controls-inline-size/, selector);
  }
  const projectHeadStyle = rig.win.getComputedStyle(panel.querySelector('.project-tab-head'));
  assert.equal(projectHeadStyle.blockSize, 'auto', '.project-tab-head grows when wrapped');
  assert.equal(projectHeadStyle.minBlockSize, 'var(--drawer-header-height)', '.project-tab-head');
  assert.match(projectHeadStyle.paddingInlineEnd, /var\(--chat-drawer-controls-inline-size/, '.project-tab-head');
});

test('Activity: its head is the row; its own Close gives way to the drawer\'s Close', async () => {
  const rig = setup();
  const context = rig.q('#chatContextPanel');
  context.innerHTML = ACTIVITY_FRAME;
  context.classList.add('activity-mode');
  await settle();
  assert.equal(rig.bench.isViewVisible('activity'), true);
  assert.equal(rig.drawer.dataset.ownHeader, 'true');
  assert.deepEqual(rig.controls(), ['maximize', 'close']);
  const own = context.querySelector('[data-activity-action="close"]');
  assert.equal(rig.display(own), 'none', 'one Close in the row');
  assert.match(rig.win.getComputedStyle(context.querySelector('.activity-panel-header')).paddingInlineEnd, /controls-inline-size/);
  rig.q('[data-drawer-action="close"]').click();
  assert.equal(context.classList.contains('activity-mode'), false, 'the drawer\'s Close closes Activity');
  assert.notEqual(rig.display(own), 'none', 'home again, its own Close shows');
});

test('the side panel row: Open in Workspace, Copy, Wrap, Full screen, one More, then the panel\'s Close', () => {
  const dom = new JSDOM('<!doctype html><body>' + chromeRender.buildPanelHtml() + '</body>');
  const actions = Array.from(dom.window.document.querySelectorAll('.artifact-panel-header-actions > button'));
  const names = actions.map((b) => ('artifactPanelOpenIde' in b.dataset ? 'open-ide' : 'artifactPanelV2Copy' in b.dataset ? 'copy'
    : 'artifactPanelWrap' in b.dataset ? 'wrap' : 'artifactPanelFullscreen' in b.dataset ? 'fullscreen'
      : 'artifactPanelOverflow' in b.dataset ? 'more' : b.id === 'artifactReviewCollapseButton' ? 'close' : b.className));
  assert.deepEqual(names, ['open-ide', 'copy', 'wrap', 'fullscreen', 'more', 'close']);
  assert.equal(dom.window.document.querySelectorAll('.artifact-panel-header [aria-haspopup="menu"]').length, 1, 'one More');
});

test('Terminal row: its tabs with their closes and + inline, then Show in Workspace and one More', () => {
  const dom = new JSDOM('<!doctype html><body>' + terminalRender.headHtml({
    tabs: [{ slot: 'a', label: 'Terminal 1', selected: true }, { slot: 'b', label: 'Terminal 2' }], canAdd: true, actions: true,
  }) + '</body>');
  const doc = dom.window.document;
  const list = doc.querySelector('[role="tablist"]');
  assert.deepEqual(Array.from(list.children).map((n) => n.getAttribute('role') || n.className), ['tab', 'tab', 'chat-terminal-add']);
  assert.equal(list.querySelectorAll('.chat-terminal-tab-close').length, 2);
  assert.deepEqual(Array.from(doc.querySelectorAll('.chat-terminal-actions > button')).map((b) => ('ctWorkspace' in b.dataset ? 'workspace' : 'more')), ['workspace', 'more']);
  assert.equal(doc.querySelectorAll('[aria-haspopup="menu"]').length, 1);
  assert.equal(doc.querySelectorAll('[role="tablist"]').length, 1, 'no second tab bar');
});

test('Runs row on a run\'s page: the way back, then the run\'s name', () => {
  const doc = new JSDOM('<!doctype html><body>' + runsRender.titleHtml({ text: 'npm run <dev>' }) + '</body>').window.document;
  assert.equal(doc.body.children[0].id, 'backgroundTasksBack');
  assert.equal(doc.body.children[0].textContent, 'Runs');
  assert.equal(doc.body.children[1].className, 'background-tasks-title');
  assert.equal(doc.body.children[1].textContent, 'npm run <dev>');
  assert.equal(doc.body.children[1].getAttribute('dir'), 'auto');
  const bare = new JSDOM('<!doctype html><body>' + runsRender.titleHtml() + '</body>').window.document;
  assert.equal(bare.querySelector('.background-tasks-title'), null, 'no name, no empty span');
});

function ownerRig(panes) {
  const dom = new JSDOM('<!doctype html><body><div id="session"><div class="session-rail"></div></div>'
    + '<aside id="panel"><div class="artifact-panel-header"></div><div class="artifact-panel-controls"></div></aside></body>');
  const state = {
    panes: { panes: Array.from({ length: panes }, (_v, i) => ({ id: i })) },
    sessions: [{ id: 'a', title: 'Alpha chat' }, { id: 'b', title: 'Beta chat' }],
    currentSessionId: 'b',
  };
  const { sidePanel } = createShellSidePanel({
    state, windowRef: dom.window, sidePanelOwner: { resolvePanelSessionId: () => 'a' },
    getActiveSession: () => state.sessions[1], getSubagentRailController: () => null,
  });
  const doc = dom.window.document;
  return { doc, sidePanel, session: doc.getElementById('session'), panel: doc.getElementById('panel') };
}

const lineOf = (el) => el.querySelector('.side-panel-owner-line');

test('"From <chat>": one builder for the side panel and the Session view, under the header row', () => {
  const two = ownerRig(2);
  two.sidePanel.syncOwnerLine(two.panel, 'artifact');
  assert.equal(lineOf(two.panel).textContent, 'FromAlpha chat');
  assert.equal(lineOf(two.panel).previousElementSibling.className, 'artifact-panel-header', 'after the row, never above it');
  two.sidePanel.syncOwnerLine(two.session, 'session', { sessionId: 'b' });
  assert.equal(lineOf(two.session).querySelector('.side-panel-owner-title').textContent, 'Beta chat', 'Session names the focused pane\'s chat');
  assert.equal(two.session.firstElementChild, lineOf(two.session), 'Session has no row of its own: the line is the first thing in its column');
  const before = lineOf(two.panel);
  two.sidePanel.syncOwnerLine(two.panel, 'artifact');
  assert.equal(lineOf(two.panel), before, 'nothing changed: the line is not rebuilt');
  for (const mode of ['tasks', 'notes']) {
    two.sidePanel.syncOwnerLine(two.panel, mode);
    assert.equal(lineOf(two.panel), null, `${mode}: Project never names a chat`);
  }
  const one = ownerRig(1);
  one.sidePanel.syncOwnerLine(one.panel, 'artifact');
  one.sidePanel.syncOwnerLine(one.session, 'session', { sessionId: 'b' });
  assert.equal(one.doc.querySelector('.side-panel-owner-line'), null, 'one pane: no line anywhere');
});

test('"From <chat>" in Activity sits under its head only while Activity shows', () => {
  const rig = ownerRig(2);
  const context = rig.doc.createElement('aside');
  context.innerHTML = '<div class="context-panel-scroll"></div>' + ACTIVITY_FRAME;
  rig.doc.body.appendChild(context);
  rig.sidePanel.syncOwnerLine(context, 'context');
  assert.equal(context.firstElementChild, lineOf(context), 'closed Activity: the context panel\'s line comes first');
  rig.sidePanel.syncOwnerLine(context, 'activity');
  assert.equal(lineOf(context).previousElementSibling.className, 'activity-panel-header', 'open: under its head');
  assert.equal(context.querySelectorAll('.side-panel-owner-line').length, 1);
});

// External review of e52ad957c: a render while another room is on screen measures the controls at 0 wide.
test('controls measured while the room is hidden are measured again on the next layout, not left at 0', async () => {
  const rig = setup();
  const real = rig.win.HTMLElement.prototype.getBoundingClientRect;
  let hidden = true;
  rig.win.HTMLElement.prototype.getBoundingClientRect = function rect() {
    return hidden && this.classList.contains('chat-right-drawer-controls') ? { width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0 } : real.call(this);
  };
  const size = () => rig.drawer.style.getPropertyValue('--chat-drawer-controls-inline-size');
  rig.icon('changes').click();
  assert.equal(rig.drawer.dataset.ownHeader, 'true');
  assert.equal(size(), '0px', 'nothing to measure yet');
  hidden = false;
  rig.bench.render();
  await new Promise((resolve) => rig.win.requestAnimationFrame(() => resolve()));
  await new Promise((resolve) => rig.win.requestAnimationFrame(() => resolve()));
  assert.equal(size(), '84px', 'the room is back: the panel leaves the controls their room');
});

// Row 235 W1.4 (Drift Bug #4): every right-rail mode shares prepareRailPreviewSurface
// so switching modes clears all 6 header/meta fields AND hides surface.jumpButton.
test('prepareRailPreviewSurface clears every header/meta field and hides jumpButton across all 7 rail modes', (t) => {
  const dom = new JSDOM('<!doctype html><body><div id="p"></div></body>');
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const makeEl = (tag = 'div', text = '') => {
    const el = doc.createElement(tag);
    if (text) el.textContent = text;
    return el;
  };
  const makeDirtySurface = () => ({
    detailPanel: makeEl('div'),
    detailEmpty: makeEl('div'),
    metaPane: makeEl('div'),
    saveButton: makeEl('button'),
    revertButton: makeEl('button'),
    revealButton: makeEl('button'),
    openExternalButton: makeEl('button'),
    deleteButton: makeEl('button'),
    jumpButton: makeEl('button'),
    editorShell: makeEl('div'),
    dirtyBadge: makeEl('span'),
    detailKicker: makeEl('span', 'stale kicker'),
    detailTitle: makeEl('span', 'stale title'),
    detailPath: makeEl('span', 'stale/path.js'),
    detailStatus: makeEl('span', 'stale status'),
    detailNote: makeEl('span', 'stale note'),
    detailMeta: Object.assign(makeEl('div'), { innerHTML: '<span>stale meta</span>' }),
    provenanceTimeline: Object.assign(makeEl('div'), { innerHTML: '<span>stale prov</span>' }),
    previewContent: Object.assign(makeEl('div'), { className: 'hidden' }),
  });

  const surface = makeDirtySurface();
  surface.detailPanel.classList.add('hidden');
  const host = rightStackUtils.prepareRailPreviewSurface(surface);
  assert.equal(host, surface.previewContent);
  assert.equal(surface.detailPanel.classList.contains('hidden'), false);
  assert.equal(surface.previewContent.classList.contains('hidden'), false);
  for (const key of ['detailEmpty', 'metaPane', 'saveButton', 'revertButton', 'revealButton',
    'openExternalButton', 'deleteButton', 'jumpButton', 'editorShell', 'dirtyBadge']) {
    assert.equal(surface[key].classList.contains('hidden'), true, `${key} must be hidden`);
  }
  for (const key of ['detailKicker', 'detailTitle', 'detailPath', 'detailStatus', 'detailNote']) {
    assert.equal(surface[key].textContent, '', `${key} must be cleared`);
  }
  assert.equal(surface.detailMeta.innerHTML, '');
  assert.equal(surface.provenanceTimeline.innerHTML, '');

  // Verify none of the 7 right-rail panels keeps a drifting inline prepareSurface implementation.
  const panelFiles = [
    'renderer/chat/renderer-browser-use-panel.js',
    'renderer/chat/renderer-chat-terminal-panel.js',
    'renderer/chat/renderer-live-run-panel.js',
    'renderer/features/renderer-background-tasks-panel.js',
    'renderer/features/renderer-project-notes-rail-render.js',
    'renderer/features/renderer-subagent-rail.js',
    'renderer/features/renderer-task-rail-render.js',
  ];
  for (const rel of panelFiles) {
    // source-text: each panel needs its own full factory harness (session, helpers, jennyShell) to observe the header clear; the helper's behaviour is asserted above
    const src = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    assert.match(src, /prepareRailPreviewSurface/, `${rel} must delegate to prepareRailPreviewSurface`);
  }
});

test('Changes (code_review) pins its header row under the drawer Wide/Maximize/Close controls while inner diff list scrolls', () => {
  const changesCss = fs.readFileSync(path.join(__dirname, '..', 'styles', 'chat-changes-detail.css'), 'utf8');
  const contextCss = fs.readFileSync(path.join(__dirname, '..', 'styles', 'context-panel.css'), 'utf8');
  const artifactCss = fs.readFileSync(path.join(__dirname, '..', 'styles', 'artifact-panel.css'), 'utf8');
  const html = '<!doctype html><html><head><style>' + RAIL_CSS + '\n' + artifactCss + '\n' + changesCss + '\n' + contextCss + '</style></head><body>'
    + '<aside class="chat-right-drawer" id="chatRightDrawer" data-own-header="true">'
    + '<div class="chat-right-drawer-body"><div class="wb-view-host chat-drawer-host" data-wb-view="panel">'
    + '<aside class="artifact-review-panel artifact-panel-v2 artifact-panel-v3 code-review-mode" id="artifactReviewPanel" data-artifact-review-mode="code_review">'
    + '<div class="artifact-panel-header"></div>'
    + '<div class="artifact-review-scroll artifact-panel-v2-scroll">'
    + '<div class="artifact-review-detail-panel" id="artifactReviewDetailPanel">'
    + '<div class="changes-detail-page" data-changes-scope="working_tree">'
    + '<div class="changes-wt"><div class="changes-wt-scope"><div class="changes-scope"></div></div>'
    + '<div class="changes-wt-scroll"></div></div></div></div></div></aside></div></div>'
    + '<div class="chat-right-drawer-header"><div class="chat-right-drawer-controls"></div></div>'
    + '</aside></body></html>';
  const dom = new JSDOM(html, { pretendToBeVisual: true });
  const win = dom.window;
  const doc = win.document;
  const outerScroll = win.getComputedStyle(doc.querySelector('.artifact-panel-v2-scroll'));
  const detailPanel = win.getComputedStyle(doc.querySelector('.artifact-review-detail-panel'));
  const innerScroll = win.getComputedStyle(doc.querySelector('.changes-wt-scroll'));
  const drawerHeader = win.getComputedStyle(doc.querySelector('.chat-right-drawer-header'));
  assert.equal(outerScroll.overflow, 'hidden', 'outer artifact scroller must not scroll .changes-scope away from drawer controls');
  assert.equal(detailPanel.blockSize || detailPanel.height, '100%');
  assert.equal(detailPanel.gap, '0px');
  assert.equal(innerScroll.overflowY, 'auto', 'inner .changes-wt-scroll owns vertical scrolling below the header');
  assert.ok(Number(drawerHeader.zIndex) >= 3, 'drawer controls stay above sticky diff headers and find bar');
});
