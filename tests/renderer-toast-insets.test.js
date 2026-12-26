const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createToastStore } = require('../renderer/shared/toast-utils');
const { createToastController } = require('../renderer/shell/renderer-toast-utils');

const TOAST_SOURCE = {
  sessionAction: 'shell.session',
  composerAction: 'shell.composer',
  shellAction: 'shell.action',
  memory: 'shell.memory',
};

function mount() {
  const dom = new JSDOM('<!doctype html><body><div class="toast-viewport" id="toastViewport"></div></body>');
  const previous = { window: global.window, document: global.document };
  global.window = dom.window;
  global.document = dom.window.document;

  const toastViewport = dom.window.document.getElementById('toastViewport');
  const toastStore = createToastStore({ maxVisible: 4 });
  const toastActionHandlers = new Map();
  const controller = createToastController({
    toastStore,
    toastActionHandlers,
    constants: { TOAST_SOURCE },
    dom: { toastViewport },
  });
  const unbind = controller.installToastViewportListeners();
  const unsubscribe = toastStore.subscribe(() => { controller.renderToastViewport(); });

  return {
    ...controller,
    window: dom.window,
    toastStore,
    toastViewport,
    dispose() {
      unsubscribe();
      unbind();
      toastStore.dismissAll();
      global.window = previous.window;
      global.document = previous.document;
    },
  };
}

// Bottom-right clearance (TOASTS_BOTTOM_RIGHT_SPEC D3 B / F2 / F3): Chat lifts above
// the active composer and shifts left of any open live Browser drawer; IDE lifts above
// .ide-statusbar; other views clear both custom properties.
test('syncToastInsets clears Chat composer (single, split, hero-lift, clamp), live Browser drawer, and IDE status bar', (t) => {
  const ctx = mount();
  t.after(() => ctx.dispose());
  const doc = ctx.window.document;
  Object.defineProperty(ctx.window, 'innerWidth', { value: 1455, configurable: true });
  Object.defineProperty(ctx.window, 'innerHeight', { value: 800, configurable: true });

  doc.documentElement.dataset.activeView = 'chat';
  doc.body.insertAdjacentHTML('afterbegin', '<main id="chatView" data-pane-count="1" data-send-lifecycle="idle">'
    + '<section class="chat-pane" data-pane-id="0" data-pane-focused="true"><div class="composer-wrap"></div></section>'
    + '<section class="chat-pane" data-pane-id="1" data-pane-focused="false"><div class="composer-wrap"></div></section>'
    + '</main>'
    + '<aside id="chatRightDrawer"><div class="artifact-review-panel" data-artifact-review-mode="browser"></div></aside>'
    + '<div class="ide-statusbar"></div>');

  const chatView = doc.getElementById('chatView');
  const pane0Composer = doc.querySelector('.chat-pane[data-pane-id="0"] > .composer-wrap');
  const pane1Composer = doc.querySelector('.chat-pane[data-pane-id="1"] > .composer-wrap');
  const browserDrawer = doc.getElementById('chatRightDrawer');
  const browserPanel = browserDrawer.querySelector('.artifact-review-panel');
  const ideBar = doc.querySelector('.ide-statusbar');

  pane0Composer.getBoundingClientRect = () => ({ top: 660.2, height: 112 });
  pane1Composer.getBoundingClientRect = () => ({ top: 640.4, height: 132 });
  browserPanel.getBoundingClientRect = () => ({ left: 937.3, right: 1417, width: 480 });
  ideBar.getBoundingClientRect = () => ({ top: 774.2, height: 26 });

  ctx.showToastMessage('Saved', { tone: 'danger' });
  assert.equal(ctx.toastViewport.style.getPropertyValue('--toast-inset-bottom'), '152px', 'single-pane composer top -> 800 - 660.2 + 12');
  assert.equal(ctx.toastViewport.style.getPropertyValue('--toast-inset-end'), '530px', 'open Browser panel -> 1455 - 937.3 + 12');

  // Empty-chat hero lift on single pane falls back to CSS default rather than floating mid-screen.
  chatView.classList.add('chat-empty');
  ctx.renderToastViewport();
  assert.equal(ctx.toastViewport.style.getPropertyValue('--toast-inset-bottom'), '', 'hero-lifted empty chat uses CSS docked fallback');

  // Two-pane split measures pane 1 (rightmost) even if chat-empty is set on the view; folded measures focused pane.
  chatView.dataset.paneCount = '2';
  ctx.renderToastViewport();
  assert.equal(ctx.toastViewport.style.getPropertyValue('--toast-inset-bottom'), '172px', 'split view clears pane 1 composer');
  chatView.dataset.splitFolded = 'true';
  ctx.renderToastViewport();
  assert.equal(ctx.toastViewport.style.getPropertyValue('--toast-inset-bottom'), '152px', 'folded split clears focused pane composer');

  // Tall composer clamps at 45% of viewport height so toasts never clip off the top.
  pane0Composer.getBoundingClientRect = () => ({ top: 200, height: 560 });
  ctx.renderToastViewport();
  assert.equal(ctx.toastViewport.style.getPropertyValue('--toast-inset-bottom'), '360px', 'clamped to 45% of 800px');

  // Hidden Browser drawer clears --toast-inset-end.
  browserDrawer.hidden = true;
  ctx.renderToastViewport();
  assert.equal(ctx.toastViewport.style.getPropertyValue('--toast-inset-end'), '', 'hidden drawer clears browser offset');

  // Switching to IDE lifts above .ide-statusbar; switching to Settings clears both.
  doc.documentElement.dataset.activeView = 'ide';
  ctx.renderToastViewport();
  assert.equal(ctx.toastViewport.style.getPropertyValue('--toast-inset-bottom'), '36px', 'IDE clears .ide-statusbar (800 - 774.2 + 10)');
  assert.equal(ctx.toastViewport.style.getPropertyValue('--toast-inset-end'), '');

  doc.documentElement.dataset.activeView = 'settings';
  ctx.renderToastViewport();
  assert.equal(ctx.toastViewport.style.getPropertyValue('--toast-inset-bottom'), '');
  assert.equal(ctx.toastViewport.style.getPropertyValue('--toast-inset-end'), '');
});

test('syncToastInsets tracks RTL browser panels and updates live on resize and active-view changes', async (t) => {
  const ctx = mount();
  t.after(() => ctx.dispose());
  const doc = ctx.window.document;
  Object.defineProperty(ctx.window, 'innerWidth', { value: 1400, configurable: true });
  Object.defineProperty(ctx.window, 'innerHeight', { value: 800, configurable: true });
  doc.documentElement.setAttribute('dir', 'rtl');
  doc.documentElement.dataset.activeView = 'chat';
  doc.body.insertAdjacentHTML('afterbegin',
    '<aside id="chatRightDrawer"><div class="artifact-review-panel" data-artifact-review-mode="browser"></div></aside>'
    + '<div class="ide-statusbar"></div>');
  doc.querySelector('.artifact-review-panel').getBoundingClientRect = () => ({ left: 38, right: 518.2, width: 480.2 });
  doc.querySelector('.ide-statusbar').getBoundingClientRect = () => ({ top: 770, height: 30 });

  ctx.showToastMessage('Pinned error.', { tone: 'danger' });
  assert.equal(ctx.toastViewport.style.getPropertyValue('--toast-inset-end'), '531px', 'RTL measures from inline-end (physical left) edge');

  // View switch updates insets automatically without needing a new toast render.
  doc.documentElement.dataset.activeView = 'ide';
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ctx.toastViewport.style.getPropertyValue('--toast-inset-end'), '');
  assert.equal(ctx.toastViewport.style.getPropertyValue('--toast-inset-bottom'), '40px');

  // Window resize updates insets while a toast is visible.
  Object.defineProperty(ctx.window, 'innerHeight', { value: 900, configurable: true });
  doc.querySelector('.ide-statusbar').getBoundingClientRect = () => ({ top: 862, height: 38 });
  ctx.window.dispatchEvent(new ctx.window.Event('resize'));
  assert.equal(ctx.toastViewport.style.getPropertyValue('--toast-inset-bottom'), '48px');
});

test('syncToastInsets shifts an already-visible sticky toast when the Browser drawer opens, closes, or resizes', async (t) => {
  const ctx = mount();
  t.after(() => ctx.dispose());
  const doc = ctx.window.document;
  Object.defineProperty(ctx.window, 'innerWidth', { value: 1400, configurable: true });
  Object.defineProperty(ctx.window, 'innerHeight', { value: 800, configurable: true });
  doc.documentElement.dataset.activeView = 'chat';
  doc.body.insertAdjacentHTML('afterbegin',
    '<aside id="chatRightDrawer"><div class="artifact-review-panel hidden" data-artifact-review-mode="browser"></div></aside>');
  const panel = doc.querySelector('.artifact-review-panel');
  let panelRect = { left: 882, right: 1362, width: 480 };
  panel.getBoundingClientRect = () => panelRect;

  ctx.showToastMessage('Pinned error.', { tone: 'danger' });
  assert.equal(ctx.toastViewport.style.getPropertyValue('--toast-inset-end'), '', 'no browser offset while hidden');

  // Opening the Browser drawer while the sticky toast is already on screen shifts it clear of WebContentsView.
  panel.classList.remove('hidden');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ctx.toastViewport.style.getPropertyValue('--toast-inset-end'), '530px');

  // Closing the Browser drawer restores the normal right-rail inset.
  panel.classList.add('hidden');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ctx.toastViewport.style.getPropertyValue('--toast-inset-end'), '');
});

test('an empty chat composer under the stack lifts it, and a slide that ends after the first read is read again', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ctx = mount();
  t.after(() => ctx.dispose());
  const doc = ctx.window.document;
  Object.defineProperty(ctx.window, 'innerWidth', { value: 700, configurable: true });
  Object.defineProperty(ctx.window, 'innerHeight', { value: 845, configurable: true });
  doc.documentElement.dataset.activeView = 'chat';
  doc.body.insertAdjacentHTML('afterbegin', '<main id="chatView" class="chat-empty" data-send-lifecycle="idle">'
    + '<section class="chat-pane"><div class="composer-wrap"></div></section></main>');
  let rect = { top: 420, height: 157, left: 52, right: 643 };
  doc.querySelector('.composer-wrap').getBoundingClientRect = () => rect;
  ctx.toastViewport.getBoundingClientRect = () => ({ left: 330, right: 650, top: 600, height: 80 });
  const bottom = () => ctx.toastViewport.style.getPropertyValue('--toast-inset-bottom');

  ctx.showToastMessage('Pinned error.', { tone: 'danger' });
  assert.equal(bottom(), '', 'a composer up mid-screen leaves the stack at the foot');
  rect = { ...rect, top: 603 };
  t.mock.timers.tick(320);
  assert.equal(bottom(), '254px', 'the slide ended over the stack: 845 - 603 + 12');
  rect = { ...rect, right: 300 };
  t.mock.timers.tick(320);
  assert.equal(bottom(), '', 'beside the stack: no lift');
});

test('JB-096/097/101: toasts clear Chat & Team approval docks, Team composer, and re-measure on hero exit, split toggle, and composer growth', async (t) => {
  const resizeCallbacks = [];
  class FakeResizeObserver {
    constructor(cb) {
      this._cb = cb;
      this.targets = new Set();
      resizeCallbacks.push(this);
    }
    observe(el) { this.targets.add(el); }
    unobserve(el) { this.targets.delete(el); }
    disconnect() { this.targets.clear(); }
    trigger() { this._cb(); }
  }
  const dom = new JSDOM('<!doctype html><body><div class="toast-viewport" id="toastViewport"></div></body>');
  const prev = { window: global.window, document: global.document, ResizeObserver: global.ResizeObserver };
  dom.window.ResizeObserver = FakeResizeObserver;
  global.window = dom.window;
  global.document = dom.window.document;
  global.ResizeObserver = FakeResizeObserver;
  const toastViewport = dom.window.document.getElementById('toastViewport');
  const toastStore = createToastStore({ maxVisible: 4 });
  const controller = createToastController({
    toastStore,
    toastActionHandlers: new Map(),
    constants: { TOAST_SOURCE },
    dom: { toastViewport },
  });
  const unbind = controller.installToastViewportListeners();
  const unsubscribe = toastStore.subscribe(() => { controller.renderToastViewport(); });
  t.after(() => {
    unsubscribe();
    unbind();
    toastStore.dismissAll();
    global.window = prev.window;
    global.document = prev.document;
    global.ResizeObserver = prev.ResizeObserver;
  });

  const doc = dom.window.document;
  Object.defineProperty(dom.window, 'innerWidth', { value: 1280, configurable: true });
  Object.defineProperty(dom.window, 'innerHeight', { value: 800, configurable: true });
  doc.documentElement.dataset.activeView = 'chat';
  doc.body.insertAdjacentHTML('afterbegin',
    '<main id="chatView" class="chat-empty" data-pane-count="1" data-send-lifecycle="idle">'
    + '<section class="chat-pane" data-pane-id="0" data-pane-focused="true">'
    + '<div class="approval-dock" data-approval-dock hidden></div>'
    + '<div class="composer-wrap"></div></section>'
    + '<section class="chat-pane" data-pane-id="1" data-pane-focused="false">'
    + '<div class="approval-dock" data-approval-dock hidden></div>'
    + '<div class="composer-wrap"></div></section>'
    + '</main>'
    + '<section id="teamView"><div class="approval-dock" data-approval-dock hidden></div>'
    + '<div class="team-composer-root"></div></section>');

  const chatView = doc.getElementById('chatView');
  const pane0Composer = doc.querySelector('.chat-pane[data-pane-id="0"] > .composer-wrap');
  const pane0Dock = doc.querySelector('.chat-pane[data-pane-id="0"] > [data-approval-dock]');
  const pane1Composer = doc.querySelector('.chat-pane[data-pane-id="1"] > .composer-wrap');
  const teamComposer = doc.querySelector('#teamView .team-composer-root');
  const teamDock = doc.querySelector('#teamView [data-approval-dock]');

  let composerTop = 680;
  pane0Composer.getBoundingClientRect = () => ({ top: composerTop, height: 800 - composerTop });
  pane0Dock.getBoundingClientRect = () => ({ top: 410, height: 260 });
  pane1Composer.getBoundingClientRect = () => ({ top: 640, height: 140 });
  teamComposer.getBoundingClientRect = () => ({ top: 650, height: 130 });
  teamDock.getBoundingClientRect = () => ({ top: 460, height: 180 });

  controller.showToastMessage('Sticky alert', { tone: 'danger' });
  assert.equal(toastViewport.style.getPropertyValue('--toast-inset-bottom'), '', 'empty hero starts on CSS fallback');

  // JB-101: leaving empty hero state on first send immediately re-measures above the composer.
  chatView.classList.remove('chat-empty');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(toastViewport.style.getPropertyValue('--toast-inset-bottom'), '132px');

  // JB-101: composer growth (multi-line text / attachments) triggers ResizeObserver re-measure.
  composerTop = 600;
  resizeCallbacks.forEach((ro) => ro.trigger());
  assert.equal(toastViewport.style.getPropertyValue('--toast-inset-bottom'), '212px');

  // JB-096: showing the Chat approval dock lifts the toast completely above the dock (past 45% clamp if needed).
  pane0Dock.hidden = false;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(toastViewport.style.getPropertyValue('--toast-inset-bottom'), '402px');
  pane0Dock.hidden = true;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(toastViewport.style.getPropertyValue('--toast-inset-bottom'), '212px');

  // JB-101: toggling split view re-measures against pane 1 without needing a new toast render.
  chatView.dataset.paneCount = '2';
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(toastViewport.style.getPropertyValue('--toast-inset-bottom'), '172px');

  // JB-097: Team view lifts above the Team composer and Team approval dock.
  doc.documentElement.dataset.activeView = 'team';
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(toastViewport.style.getPropertyValue('--toast-inset-bottom'), '162px');
  teamDock.hidden = false;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(toastViewport.style.getPropertyValue('--toast-inset-bottom'), '352px');
});

test('syncToastInsets clears Workspace (IDE) and Board composers, approval docks, and live dock toggles', async (t) => {
  const resizeCallbacks = [];
  class FakeResizeObserver {
    constructor(cb) {
      this._cb = cb;
      this.targets = new Set();
      resizeCallbacks.push(this);
    }
    observe(el) { this.targets.add(el); }
    unobserve(el) { this.targets.delete(el); }
    disconnect() { this.targets.clear(); }
    trigger() { this._cb(); }
  }
  const dom = new JSDOM('<!doctype html><body><div class="toast-viewport" id="toastViewport"></div></body>');
  const prev = { window: global.window, document: global.document, ResizeObserver: global.ResizeObserver };
  dom.window.ResizeObserver = FakeResizeObserver;
  global.window = dom.window;
  global.document = dom.window.document;
  global.ResizeObserver = FakeResizeObserver;
  const toastViewport = dom.window.document.getElementById('toastViewport');
  const toastStore = createToastStore({ maxVisible: 4 });
  const controller = createToastController({
    toastStore,
    toastActionHandlers: new Map(),
    constants: { TOAST_SOURCE },
    dom: { toastViewport },
  });
  const unbind = controller.installToastViewportListeners();
  const unsubscribe = toastStore.subscribe(() => { controller.renderToastViewport(); });
  t.after(() => {
    unsubscribe();
    unbind();
    toastStore.dismissAll();
    global.window = prev.window;
    global.document = prev.document;
    global.ResizeObserver = prev.ResizeObserver;
  });

  const doc = dom.window.document;
  Object.defineProperty(dom.window, 'innerWidth', { value: 1400, configurable: true });
  Object.defineProperty(dom.window, 'innerHeight', { value: 800, configurable: true });
  doc.documentElement.dataset.activeView = 'ide';
  doc.body.insertAdjacentHTML('afterbegin',
    '<main id="chatView"><div class="composer-wrap"></div></main>'
    + '<section id="ideView">'
    + '<aside id="ideChatDock" class="ide-chat-dock"><div class="ide-chat-dock-body">'
    + '<div class="approval-dock" data-approval-dock hidden></div>'
    + '<div class="composer-wrap"></div></div></aside>'
    + '<div class="ide-statusbar"></div>'
    + '</section>'
    + '<section id="boardView">'
    + '<div data-board-chat-host>'
    + '<aside class="ide-chat-dock"><div class="ide-chat-dock-body">'
    + '<div class="approval-dock" data-approval-dock hidden></div>'
    + '<div class="composer-wrap"></div></div></aside>'
    + '</div>'
    + '<aside class="ide-chat-dock board-team-conv hidden">'
    + '<div class="approval-dock" data-approval-dock hidden></div>'
    + '<div class="team-composer-root"></div></aside>'
    + '</section>');

  const chatComposer = doc.querySelector('#chatView .composer-wrap');
  const ideChatDock = doc.getElementById('ideChatDock');
  const ideComposer = doc.querySelector('#ideView .composer-wrap');
  const ideApproval = doc.querySelector('#ideView [data-approval-dock]');
  const ideBar = doc.querySelector('#ideView .ide-statusbar');
  const boardPersonalHost = doc.querySelector('#boardView [data-board-chat-host]');
  const boardPersonalComposer = doc.querySelector('#boardView .composer-wrap');
  const boardPersonalApproval = doc.querySelector('#boardView [data-board-chat-host] [data-approval-dock]');
  const boardTeamConv = doc.querySelector('#boardView .board-team-conv');
  const boardTeamComposer = doc.querySelector('#boardView .team-composer-root');
  const boardTeamApproval = doc.querySelector('#boardView .board-team-conv [data-approval-dock]');

  // Chat composer intentionally sits higher so any accidental cross-view bleed would fail assertions.
  chatComposer.getBoundingClientRect = () => ({ top: 500, height: 300 });
  let ideComposerTop = 670;
  ideComposer.getBoundingClientRect = () => ({ top: ideComposerTop, height: 800 - ideComposerTop });
  ideApproval.getBoundingClientRect = () => ({ top: 440, height: 220 });
  ideBar.getBoundingClientRect = () => ({ top: 774, height: 26 });
  boardPersonalComposer.getBoundingClientRect = () => ({ top: 664, height: 120 });
  boardPersonalApproval.getBoundingClientRect = () => ({ top: 470, height: 180 });
  boardTeamComposer.getBoundingClientRect = () => ({ top: 650, height: 130 });
  boardTeamApproval.getBoundingClientRect = () => ({ top: 450, height: 190 });

  // Workspace with open chat dock lifts above composer (800 - 670 + 12 = 142px).
  controller.showToastMessage('Workspace switched', { tone: 'danger' });
  assert.equal(toastViewport.style.getPropertyValue('--toast-inset-bottom'), '142px');
  assert.equal(toastViewport.style.getPropertyValue('--toast-inset-end'), '');

  // Composer multi-line growth inside Workspace re-measures via ResizeObserver.
  ideComposerTop = 610;
  resizeCallbacks.forEach((ro) => ro.trigger());
  assert.equal(toastViewport.style.getPropertyValue('--toast-inset-bottom'), '202px');

  // Approval dock inside Workspace chat lifts above the dock, then restores when hidden.
  ideApproval.hidden = false;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(toastViewport.style.getPropertyValue('--toast-inset-bottom'), '372px');
  ideApproval.hidden = true;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(toastViewport.style.getPropertyValue('--toast-inset-bottom'), '202px');

  // Closing the Workspace chat dock (.hidden on #ideChatDock) falls back to .ide-statusbar (800 - 774 + 10 = 36px).
  ideChatDock.classList.add('hidden');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(toastViewport.style.getPropertyValue('--toast-inset-bottom'), '36px');

  // Switching to Board with personal chat dock open lifts above composer (800 - 664 + 12 = 148px).
  doc.documentElement.dataset.activeView = 'board';
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(toastViewport.style.getPropertyValue('--toast-inset-bottom'), '148px');

  // Approval dock on Board lifts above the dock (800 - 470 + 12 = 342px).
  boardPersonalApproval.hidden = false;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(toastViewport.style.getPropertyValue('--toast-inset-bottom'), '342px');
  boardPersonalApproval.hidden = true;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(toastViewport.style.getPropertyValue('--toast-inset-bottom'), '148px');

  // Switching to a Team board lifts above .team-composer-root and its approval dock.
  boardPersonalHost.classList.add('hidden');
  boardTeamConv.classList.remove('hidden');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(toastViewport.style.getPropertyValue('--toast-inset-bottom'), '162px');
  boardTeamApproval.hidden = false;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(toastViewport.style.getPropertyValue('--toast-inset-bottom'), '362px');

  // Closing Board chat clears --toast-inset-bottom (falls back to CSS corner inset).
  boardTeamConv.classList.add('hidden');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(toastViewport.style.getPropertyValue('--toast-inset-bottom'), '');
});
