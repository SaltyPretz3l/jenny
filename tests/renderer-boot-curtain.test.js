'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const actionButton = require('../renderer/inventory/action-button.js');
const lifecycleUtils = require('../renderer/shell/renderer-lifecycle-progress-utils.js');
const { createShellStatusController } = require('../renderer/shell/renderer-shell-status-controller.js');
const { loadRendererApp, waitForUi } = require('./helpers/renderer-shell-harness');
const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

// The two sheets index.html loads in its head, ahead of the app cascade (the next test pins that list).
const HEAD_SHEETS = ['styles/foundation.css', 'styles/startup-overlay.css'];
// Every selector, declaration and keyframes block of a cascade as text, for "this is gone" checks on parsed rules.
const textsOf = (css) => [
  ...css.rules.flatMap((rule) => [rule.selector, ...rule.declarations.map(([prop, value]) => `${prop}: ${value}`)]),
  ...['@keyframes', '@font-face', '@property'].flatMap((name) => css.atBlocks(name).map((block) => `${block.prelude} { ${block.body} }`)),
];

function lifecycleState(activeView = 'chat') {
  return {
    ui: { activeView },
    backend: { phase: 'starting', detail: '' },
    lifecycleProgress: lifecycleUtils.defaultLifecycleProgress(),
  };
}

function createCurtainDom(extraBody = '', options = {}) {
  return new JSDOM('<!doctype html><html><body>'
    + '<div id="startupOverlay" role="status" aria-live="polite" aria-labelledby="startupOverlaySublabel" aria-describedby="startupOverlaySecondary">'
    + (options.sky ? '<canvas class="startup-overlay-sky" id="startupOverlaySky" aria-hidden="true"></canvas>' : '')
    + '<div class="startup-overlay-content">'
    + '<div class="startup-overlay-wordmark">Jenny</div>'
    + '<div id="startupOverlaySublabel"></div>'
    + '<div id="startupOverlaySecondary"></div>'
    + '<div class="startup-overlay-actions" id="startupOverlayActions"></div></div></div>'
    + extraBody
    + '</body></html>', { pretendToBeVisual: true });
}

function createController(documentRef, callbacks = {}, extra = {}) {
  return lifecycleUtils.createLifecycleProgressController({
    state: extra.state || lifecycleState(),
    now: extra.now,
    fatalActions: extra.fatalActions,
    dom: {
      startupOverlay: documentRef.getElementById('startupOverlay'),
      startupOverlaySublabel: documentRef.getElementById('startupOverlaySublabel'),
      startupOverlaySecondary: documentRef.getElementById('startupOverlaySecondary'),
    },
    callbacks: {
      onStartupReady() {},
      ...callbacks,
    },
  });
}

test('index composes one first-child boot surface and removes the auth overlay seam', () => {
  const markup = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const dom = new JSDOM(markup);
  const documentRef = dom.window.document;

  assert.equal(documentRef.body.firstElementChild?.id, 'startupOverlay');
  assert.equal(documentRef.querySelectorAll('#startupOverlay').length, 1);
  assert.equal(documentRef.querySelector('.startup-overlay-wordmark')?.textContent.trim(), 'Jenny');
  const curtain = documentRef.getElementById('startupOverlay');
  assert.equal(curtain.getAttribute('role'), 'status');
  assert.equal(curtain.getAttribute('aria-labelledby'), 'startupOverlaySublabel', 'the status line is the curtain label');
  assert.equal(documentRef.getElementById('startupOverlaySublabel')?.textContent.trim(), 'Restoring your chats');
  assert.equal(curtain.querySelector('[role="progressbar"]'), null, 'no progress bar on the curtain');
  assert.equal(documentRef.getElementById('startupOverlayProgressBar'), null);
  assert.equal(curtain.querySelector('.startup-mark'), null, 'the mark-and-dot glyph is retired');
  assert.ok(curtain.querySelector('canvas#startupOverlaySky'), 'the starfield canvas sits inside the curtain');
  assert.equal(documentRef.getElementById('authOverlay'), null);
  assert.equal(documentRef.getElementById('backendRetryButton'), null);
  assert.equal(documentRef.getElementById('backendBanner'), null);
  assert.equal(documentRef.getElementById('statusStrip'), null);
  // Nothing sits between the title bar (which now holds the view nav) and the
  // workspace, so the workspace can never be pushed down by a transient
  // status surface.
  assert.equal(documentRef.querySelector('.titlebar')?.nextElementSibling?.id, 'workspace');
  assert.equal(documentRef.getElementById('heroTitle')?.textContent, 'New chat');
  // Row 38 item 5: the hero's words live in renderer-hero-model-state.js (heroCopy);
  // the static title is the words the ready hero renders (direction A, 2026-11-15).
  assert.equal(require('../renderer/chat/renderer-hero-model-state').heroCopy({ kind: 'ready' }).title, 'New chat');
  dom.window.close();
});

test('only the curtain\'s own needs block first paint, and its sky starts from its own tag', () => {
  const markup = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const dom = new JSDOM(markup);
  const documentRef = dom.window.document;
  const headSheets = Array.from(documentRef.head.querySelectorAll('link[rel="stylesheet"]')).map((node) => node.getAttribute('href'));
  assert.deepEqual(headSheets, ['styles/foundation.css', 'styles/startup-overlay.css']);

  const appSheet = documentRef.body.querySelector('link[href="styles.css"]');
  assert.ok(appSheet, 'the app stylesheet still loads');
  const curtain = documentRef.getElementById('startupOverlay');
  assert.ok(curtain.compareDocumentPosition(appSheet) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING, 'app styles come after the curtain');
  assert.ok(appSheet.compareDocumentPosition(documentRef.getElementById('appShell')) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING, 'and before the shell they style');
  // Row 236 W1.6b: the Your data sheet loads with Settings, which stays hidden until its sheets have loaded.
  const sheets = require('../renderer/shared/stylesheet-manifest');
  assert.equal(sheets.entryFor('styles/settings-data-storage.css').group, sheets.VIEW_GROUPS.settings.group);

  const starter = curtain.querySelector('script[src="renderer/shell/renderer-startup-starfield.js"]');
  assert.ok(starter, 'the sky starts inside the curtain');
  assert.equal(starter.hasAttribute('defer'), false, 'the sky cannot wait for every deferred script');
  dom.window.close();
});

test('curtain styling never drives a frame from the page thread', (t) => {
  const css = loadCascade({ sheets: HEAD_SHEETS });
  assertDeclares(css, '.startup-overlay', { 'will-change': 'opacity' });
  assert.ok(css.atBlocks('@keyframes').some((block) => block.prelude === '@keyframes startup-arrive' && /^from\s*\{\s*opacity:\s*0;\s*\}$/.test(block.body)), 'the name arrives on opacity alone');
  const held = css.rules.flatMap((rule) => rule.declarations).filter(([prop, value]) => prop === 'animation' && /\bboth\b/.test(value));
  assert.deepEqual(held, [], 'a held fill would block the exit transition');
  // The page side of the sky, driven through its life, never restyles the name or asks for a frame; the flare is drawn
  // on the worker's canvas (renderer-startup-starfield.test.js, 'the flare is drawn on the canvas during a collapse...').
  const { window: win } = createCurtainDom('', { sky: true });
  t.after(() => win.close());
  const wordmark = win.document.querySelector('.startup-overlay-wordmark');
  const canvas = Object.assign(win.document.getElementById('startupOverlaySky'), { transferControlToOffscreen: () => ({}) });
  let frameRequests = 0;
  win.requestAnimationFrame = () => { frameRequests += 1; return 0; };
  const posts = [], worker = { postMessage: (message) => posts.push(message.type), terminate() {} };
  const sky = require('../renderer/shell/renderer-startup-starfield.js').createStartupStarfield({ canvas, wordmark, window: win, createWorker: () => worker });
  sky.collapse({ durationMs: 750 });
  win.dispatchEvent(new win.Event('resize'));
  [sky.pause, sky.resume, sky.reportFrames, sky.dispose].forEach((step) => step());
  worker.onmessage({ data: { type: 'first-frame' } });
  assert.deepEqual(posts, ['init', 'collapse', 'resize', 'pause', 'resume', 'report'], 'the sky was driven through its messages');
  assert.equal(wordmark.getAttribute('style'), null, 'the page side never animates the name');
  assert.equal(frameRequests, 0, 'the page side never requests a frame');
  assert.ok(css.atBlocks('@font-face').some((block) => /anastasia\.woff2[\s\S]{0,120}font-display:\s*block/.test(block.body)), 'the name does not swap fonts mid-entrance');
});

test('curtain line is renderer-owned: detail never reaches it', (t) => {
  const previousActionButton = global.inventoryActionButton;
  global.inventoryActionButton = actionButton;
  t.after(() => { global.inventoryActionButton = previousActionButton; });
  const dom = createCurtainDom();
  t.after(() => dom.window.close());
  const documentRef = dom.window.document;
  const controller = createController(documentRef);
  t.after(() => controller.dispose());

  assert.equal(documentRef.getElementById('startupOverlaySublabel').textContent, 'Restoring your chats');
  controller.handleLifecycleProgress({
    scenario: 'startup', phase: 'sidecar_spawn', detail: '<b>Spawning sidecar...</b>', percent: 40,
  });
  controller.handleBackendStatus({ phase: 'model_loading', detail: 'Inspecting model capabilities' });
  const line = documentRef.getElementById('startupOverlaySublabel');
  assert.equal(line.textContent, 'Restoring your chats', 'main-process sentences never reach the curtain');
});

test('curtain removal callback runs only after the mounted surface is gone', (t) => {
  const dom = createCurtainDom();
  t.after(() => dom.window.close());
  const overlay = dom.window.document.getElementById('startupOverlay');
  let readyCalls = 0;
  let removedCalls = 0;
  const controller = createController(dom.window.document, {
    onStartupReady() { readyCalls += 1; },
    onStartupRemoved() {
      assert.equal(overlay.parentNode, null);
      removedCalls += 1;
    },
  });
  t.after(() => controller.dispose());

  controller.notifyBootViewReady('chat');
  controller.notifyShellHydrated();
  controller.handleBackendStatus({ phase: 'ready' });
  assert.equal(readyCalls, 1);
  assert.equal(removedCalls, 0);
  assert.ok(overlay.parentNode);

  const childTransition = new dom.window.Event('transitionend', { bubbles: true });
  Object.defineProperty(childTransition, 'propertyName', { value: 'transform' });
  overlay.querySelector('.startup-overlay-wordmark').dispatchEvent(childTransition);
  assert.ok(overlay.parentNode, 'a descendant transition must not remove the curtain early');

  const opacityTransition = new dom.window.Event('transitionend');
  Object.defineProperty(opacityTransition, 'propertyName', { value: 'opacity' });
  overlay.dispatchEvent(opacityTransition);
  assert.equal(removedCalls, 1);
});

test('non-terminal startup errors become fatal and retry progress restores normal semantics', (t) => {
  const previousActionButton = global.inventoryActionButton;
  global.inventoryActionButton = actionButton;
  t.after(() => { global.inventoryActionButton = previousActionButton; });
  const dom = createCurtainDom('<main id="appShell"><section id="workspace"></section></main>');
  t.after(() => dom.window.close());
  const controller = createController(dom.window.document);
  t.after(() => controller.dispose());
  const overlay = dom.window.document.getElementById('startupOverlay');

  controller.handleLifecycleProgress({
    scenario: 'startup', phase: 'sidecar_spawn', error: 'spawn failed', detail: 'Startup failed.', percent: 10,
  });
  assert.equal(overlay.getAttribute('role'), 'alertdialog');
  assert.equal(dom.window.document.getElementById('appShell').inert, true);

  controller.handleLifecycleProgress({
    scenario: 'startup', phase: 'sidecar_spawn', detail: 'Retrying startup.', percent: 12,
  });
  assert.equal(overlay.getAttribute('role'), 'alertdialog', 'unconfirmed progress cannot clear a fatal dialog');
  controller.handleBackendStatus({ phase: 'sidecar_spawned', detail: 'Retrying startup.' });
  assert.equal(overlay.getAttribute('role'), 'status');
  assert.equal(dom.window.document.getElementById('appShell').inert, true, 'fatal recovery retains normal curtain isolation');
  controller.notifyBootViewReady();
  controller.notifyShellHydrated();
  overlay.dispatchEvent(new dom.window.Event('transitionend'));
  assert.equal(dom.window.document.getElementById('appShell').inert, false);
});

test('fatal inerting recurses around the exempt window-control branch and restores prior state', (t) => {
  const dom = createCurtainDom(
    '<main id="appShell"><header><div id="brand"></div>'
    + '<div id="windowControls" data-startup-inert-exempt></div></header>'
    + '<section id="workspace"></section><aside id="alreadyInert"></aside></main>'
  );
  const documentRef = dom.window.document;
  const overlay = documentRef.getElementById('startupOverlay');
  const alreadyInert = documentRef.getElementById('alreadyInert');
  alreadyInert.inert = true;
  const previousActionButton = global.inventoryActionButton;
  global.inventoryActionButton = actionButton;

  let controller = null;
  t.after(() => {
    controller?.dispose();
    global.inventoryActionButton = previousActionButton;
    dom.window.close();
  });

  // Controller-less, as app.js's composition-failure guard calls it.
  lifecycleUtils.presentStartupOverlayFatalError(overlay, { onRetry() {} });
  assert.notEqual(documentRef.getElementById('appShell').inert, true);
  assert.equal(documentRef.getElementById('windowControls').inert, undefined);
  assert.equal(documentRef.getElementById('brand').inert, true);
  assert.equal(documentRef.getElementById('workspace').inert, true);
  assert.equal(alreadyInert.inert, true);

  lifecycleUtils.clearStartupOverlayFatalError(overlay);
  assert.equal(documentRef.getElementById('brand').inert, true, 'clearing the dialog keeps the curtain isolation');
  assert.equal(documentRef.getElementById('workspace').inert, true);

  // The curtain's removal is what restores the prior inert state.
  controller = createController(documentRef);
  controller.notifyBootViewReady();
  controller.notifyShellHydrated();
  overlay.dispatchEvent(new dom.window.Event('transitionend'));
  assert.equal(documentRef.getElementById('brand').inert, false);
  assert.equal(documentRef.getElementById('workspace').inert, false);
  assert.equal(alreadyInert.inert, true);
  assert.equal(documentRef.querySelector('[data-startup-fatal-inert]'), null);
});

test('the first-run dialog cannot take focus or a keypress behind the curtain; it focuses once the curtain lifts', async (t) => {
  const { createSetupController } = require('../renderer/features/renderer-setup-controller');
  const { normalizeSetupPayload } = require('../renderer/services/renderer-setup-service');
  const dom = createCurtainDom('<main id="appShell"><button id="shellButton">Shell</button></main><script id="lateScript"></script>');
  const documentRef = dom.window.document;
  const curtain = createController(documentRef);
  const overlay = documentRef.getElementById('startupOverlay');
  const payload = { setup_complete: false, setup_state: { acknowledged_version: '', steps: {}, readiness: {} } };
  const setup = createSetupController({
    state: {},
    documentRef,
    setupService: { async getState() { return normalizeSetupPayload(payload); }, async updateState() { return null; } },
    modules: {
      // A stand-in sheet with one open row: focus lands on it once the curtain lifts.
      scenes: { firstRunSheet: () => ({ mount(root) { root.innerHTML = '<div role="dialog"><ul class="first-run-routes">'
        + '<li role="radio" tabindex="0" id="openRow">Row</li></ul><button data-step-modal-action="acceptLater">Later</button></div>'; }, dispose() {} }) },
      stepModal: require('../renderer/inventory/step-modal'),
    },
  });
  t.after(() => { setup.dispose(); curtain.dispose(); dom.window.close(); });
  const settle = () => new Promise((resolve) => setImmediate(() => setImmediate(resolve)));

  assert.equal(documentRef.getElementById('lateScript').hasAttribute('data-startup-fatal-inert'), false, 'script tags are not inerted');
  await setup.init();
  await settle();
  const modalRoot = documentRef.getElementById('homeSetupModalRoot');
  const continueButton = modalRoot.querySelector('#openRow');
  assert.ok(continueButton, 'the first-run sheet mounted behind the curtain');
  assert.equal(modalRoot.inert, true, 'the late modal root joins the curtain isolation');
  assert.notEqual(documentRef.activeElement, continueButton, 'the hidden dialog does not hold focus');

  curtain.notifyBootViewReady();
  curtain.notifyShellHydrated();
  overlay.dispatchEvent(new dom.window.Event('transitionend'));
  await settle();
  assert.equal(modalRoot.inert, false);
  assert.equal(documentRef.querySelector('[data-startup-fatal-inert]'), null);
  assert.equal(documentRef.activeElement, continueButton, 'the dialog takes focus once the curtain is gone');
  assert.equal(documentRef.getElementById('appShell').inert, true, 'the open dialog then owns the background');
});

test('backend failure offers Retry and View logs, and logs handoff dismisses the curtain', (t) => {
  const previousActionButton = global.inventoryActionButton;
  global.inventoryActionButton = actionButton;
  t.after(() => { global.inventoryActionButton = previousActionButton; });
  const dom = createCurtainDom('<main id="appShell"><div id="windowControls" data-startup-inert-exempt></div><section></section></main>');
  t.after(() => dom.window.close());
  let logsOpened = 0;
  const controller = createController(dom.window.document, { openLogs() { logsOpened += 1; } });
  t.after(() => controller.dispose());

  controller.handleBackendStatus({ phase: 'failed', detail: 'Backend failed.' });
  assert.equal(dom.window.document.querySelector('[data-action="startup-retry"]')?.textContent, 'Retry');
  const viewLogs = dom.window.document.querySelector('[data-action="startup-view-logs"]');
  assert.equal(viewLogs?.textContent, 'View logs');
  assert.equal(dom.window.document.getElementById('startupOverlay').getAttribute('role'), 'alertdialog');
  viewLogs.click();
  assert.equal(logsOpened, 1);
  assert.equal(dom.window.document.getElementById('startupOverlay').classList.contains('hidden'), true);
  assert.equal(dom.window.document.getElementById('startupOverlay').getAttribute('role'), 'status');
});

test('slow timer offers manual continuation and emits a bounded diagnostic', () => {
  const previous = {
    setTimeout: global.setTimeout,
    clearTimeout: global.clearTimeout,
    slowMs: global.__JENNY_STARTUP_OVERLAY_SLOW_MS,
    maxMs: global.__JENNY_STARTUP_OVERLAY_MAX_VISIBLE_MS,
    actionButton: global.inventoryActionButton,
  };
  const scheduled = [];
  const cleared = [];
  global.setTimeout = (callback, delay) => { scheduled.push({ callback, delay, id: scheduled.length + 1 }); return scheduled.length; };
  global.clearTimeout = (timerId) => { cleared.push(timerId); };
  global.__JENNY_STARTUP_OVERLAY_SLOW_MS = 8;
  global.__JENNY_STARTUP_OVERLAY_MAX_VISIBLE_MS = 20;
  global.inventoryActionButton = actionButton;
  const dom = createCurtainDom();
  const logs = [];
  try {
    const controller = createController(dom.window.document, {
      appendClientLog(level, event, detail) { logs.push({ level, event, detail }); },
    });
    const slow = scheduled.find((entry) => entry.delay === 8);
    const backstop = scheduled.find((entry) => entry.delay === 20);
    assert.ok(slow);
    assert.ok(backstop, 'slow and hard-backstop timers are independent');
    slow.callback();
    const continueButton = dom.window.document.querySelector('[data-action="startup-continue"]');
    assert.equal(continueButton?.textContent, 'Continue anyway');
    continueButton.click();
    assert.equal(dom.window.document.getElementById('startupOverlay').classList.contains('hidden'), true);
    assert.deepEqual(logs[0], {
      level: 'INFO',
      event: 'startup.curtain_continued',
      detail: { reason: 'slow' },
    });
    controller.dispose();
    const removal = scheduled.find((entry) => entry.delay === lifecycleUtils.STARTUP_OVERLAY_REMOVAL_FALLBACK_MS);
    assert.ok(removal);
    assert.ok(cleared.includes(removal.id), 'disposal clears the pending curtain-removal timer');
  } finally {
    global.setTimeout = previous.setTimeout;
    global.clearTimeout = previous.clearTimeout;
    global.__JENNY_STARTUP_OVERLAY_SLOW_MS = previous.slowMs;
    global.__JENNY_STARTUP_OVERLAY_MAX_VISIBLE_MS = previous.maxMs;
    global.inventoryActionButton = previous.actionButton;
    dom.window.close();
  }
});

test('elapsed backstop waits through a fatal dialog then dismisses on recovery progress', () => {
  const previous = {
    setTimeout: global.setTimeout,
    clearTimeout: global.clearTimeout,
    slowMs: global.__JENNY_STARTUP_OVERLAY_SLOW_MS,
    maxMs: global.__JENNY_STARTUP_OVERLAY_MAX_VISIBLE_MS,
    actionButton: global.inventoryActionButton,
  };
  const scheduled = [];
  global.setTimeout = (callback, delay) => { scheduled.push({ callback, delay }); return scheduled.length; };
  global.clearTimeout = () => {};
  global.__JENNY_STARTUP_OVERLAY_SLOW_MS = 8;
  global.__JENNY_STARTUP_OVERLAY_MAX_VISIBLE_MS = 20;
  global.inventoryActionButton = actionButton;
  const dom = createCurtainDom('<main id="appShell"><section></section></main>');
  const logs = [];
  try {
    const controller = createController(dom.window.document, {
      appendClientLog(level, event, detail) { logs.push({ level, event, detail }); },
    });
    const overlay = dom.window.document.getElementById('startupOverlay');
    controller.handleBackendStatus({ phase: 'failed', detail: 'Backend failed.' });
    scheduled.find((entry) => entry.delay === 8).callback();
    assert.equal(overlay.dataset.state, 'error', 'slow state must not replace a fatal dialog');
    scheduled.find((entry) => entry.delay === 20).callback();
    assert.equal(overlay.classList.contains('hidden'), false);
    assert.equal(logs.length, 0);

    controller.handleBackendStatus({ phase: 'sidecar_spawned', detail: 'Retrying.' });
    assert.equal(overlay.getAttribute('role'), 'status');
    assert.equal(overlay.dataset.state, 'slow', 'elapsed slow state resumes after fatal recovery');
    assert.equal(overlay.classList.contains('hidden'), true);
    assert.equal(logs[0]?.event, 'startup.curtain_backstop_dismissed');
    controller.dispose();
  } finally {
    global.setTimeout = previous.setTimeout;
    global.clearTimeout = previous.clearTimeout;
    global.__JENNY_STARTUP_OVERLAY_SLOW_MS = previous.slowMs;
    global.__JENNY_STARTUP_OVERLAY_MAX_VISIBLE_MS = previous.maxMs;
    global.inventoryActionButton = previous.actionButton;
    dom.window.close();
  }
});

test('curtain handoff forwards once and backend Retry stays coalesced', async (t) => {
  const dom = createCurtainDom('');
  const documentRef = dom.window.document;
  const previousGlobals = {
    lifecycleProgressUtils: global.lifecycleProgressUtils,
    rendererActivityPrefsUtils: global.rendererActivityPrefsUtils,
    inventory: global.inventory,
    inventoryActionButton: global.inventoryActionButton,
    jennyShell: global.jennyShell,
  };
  global.lifecycleProgressUtils = lifecycleUtils;
  global.rendererActivityPrefsUtils = {};
  global.inventoryActionButton = actionButton;
  global.inventory = {};
  let rejectRetry;
  let retryCalls = 0;
  const retryLogs = [];
  global.jennyShell = {
    backend: {
      retryStart() {
        retryCalls += 1;
        return new Promise((_resolve, reject) => { rejectRetry = reject; });
      },
    },
  };
  t.after(() => {
    Object.assign(global, previousGlobals);
    dom.window.close();
  });
  const state = lifecycleState();
  state.backend = { phase: 'ready', detail: '' };
  const toasts = [];
  let removalRefreshes = 0;
  let controller;
  controller = createShellStatusController({
    state,
    constants: { ACTIVITY_SCOPE: {} },
    dom: {
      startupOverlay: documentRef.getElementById('startupOverlay'),
      startupOverlayLabel: documentRef.getElementById('startupOverlayLabel'),
      startupOverlaySublabel: documentRef.getElementById('startupOverlaySublabel'),
      startupOverlaySecondary: documentRef.getElementById('startupOverlaySecondary'),
    },
    callbacks: {
      getMostRecentActivity() { return null; },
      applyActivityAttributes() {},
      appendClientLog(level, event, detail) { retryLogs.push({ level, event, detail }); },
      showToastMessage(message, options) { toasts.push({ message, options: options || {} }); return 'toast'; },
      dismissToastsBySource() {},
      toastSource: 'shell.backend',
      onStartupRemoved() {
        removalRefreshes += 1;
        controller.syncBackendNotice();
      },
    },
  });
  t.after(() => controller.dispose());

  /* While the curtain is mounted it owns the screen: nothing else may speak,
   * even for a failure, because the curtain raises its own fatal dialog. */
  state.backend = { phase: 'failed', detail: 'Backend failed.' };
  controller.syncBackendNotice();
  assert.deepEqual(toasts, [], 'suppressed while the curtain is mounted');

  state.backend = { phase: 'ready', detail: '' };
  controller.notifyBootViewReady('chat');
  controller.notifyShellHydrated();
  controller.handleLifecycleBackendStatus({ phase: 'ready' });
  documentRef.getElementById('startupOverlay').dispatchEvent(new dom.window.Event('transitionend'));
  assert.equal(removalRefreshes, 1, 'notice sync is forwarded once the curtain leaves the DOM');
  assert.equal(documentRef.getElementById('startupOverlay'), null, 'curtain node is gone');

  /* Now the curtain is gone, a failure surfaces — as a toast carrying Retry,
   * not as a banner that shoves the workspace down. */
  state.backend = { phase: 'failed', detail: 'Backend failed.' };
  controller.syncBackendNotice();
  assert.equal(toasts.length, 1, 'failure raises exactly one toast');
  assert.equal(toasts[0].options.tone, 'danger');
  const retryAction = toasts[0].options.actions.find((a) => a.id === 'backend-retry');
  assert.ok(retryAction, 'toast carries a Retry action');

  /* Three entry points, one in-flight call: the toast's Retry, a second click
   * on it, and the health pill popover's Retry all share this latch. */
  retryAction.onClick();
  retryAction.onClick();
  controller.retryBackendStart();
  await Promise.resolve();
  assert.equal(retryCalls, 1, 'concurrent retries coalesce into one backend start');

  /* A rejected retry must log a reason code and never the payload itself. */
  rejectRetry(new Error('sensitive backend payload must not be logged'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(retryLogs.find((entry) => entry.event === 'startup.backend_retry_rejected'), {
    level: 'WARN',
    event: 'startup.backend_retry_rejected',
    detail: { reason: 'retry_start_rejected' },
  });
  assert.ok(
    !JSON.stringify(retryLogs).includes('sensitive backend payload'),
    'the rejection reason is logged, never the error payload'
  );

  /* A bridge without retryStart is reported distinctly rather than throwing. */
  global.jennyShell = { backend: {} };
  await controller.retryBackendStart();
  assert.ok(retryLogs.some((entry) => entry.event === 'startup.backend_retry_rejected'
    && entry.detail.reason === 'retry_unavailable'));
});

test('boot styling owns cluster scale, window-control stacking, reduced motion, and Paper-readable text', () => {
  const app = loadCascade();
  const head = loadCascade({ sheets: HEAD_SHEETS });
  // The curtain sheet is the point of the token checks below, so they keep its file scope.
  const curtain = loadCascade({ sheets: ['styles/startup-overlay.css'] });

  assertDeclares(head, ':root', { '--z-boot-curtain': '90', '--z-window-controls': '95' });
  assertDeclares(app, '.window-controls', { 'z-index': 'var(--z-window-controls)' });
  const curtainTexts = textsOf(curtain);
  assert.ok(curtainTexts.length > 10, 'the curtain sheet parsed');
  assert.deepEqual(curtainTexts.filter((text) => /scale\(1\.5\)/.test(text)), [], 'the 1.5x transform is retired');
  assert.deepEqual(curtainTexts.filter((text) => /--font-size-(?:sm|4xl)\b/.test(text)), [], 'role type tokens only');
  assert.deepEqual(curtainTexts.filter((text) => /^font-size:\s*\d/.test(text)), [], 'no literal font sizes');
  const retired = /startup-progress|startup-mark|startup-circuit/;
  assert.deepEqual([...textsOf(head), ...textsOf(app)].filter((text) => retired.test(text)), [], 'bar, mark and circuit trace are gone');
  assertDeclares(curtain, '.startup-overlay-sky', { position: 'absolute' });
  assertDeclares(curtain, '.startup-overlay-wordmark', { 'font-family': 'var(--font-family-brand)' });
  const reducedMotion = curtain.rulesMatching(() => true, { at: 'prefers-reduced-motion: reduce' });
  assert.ok(reducedMotion.length > 0, 'the curtain has a reduced-motion rule');
  assert.ok(reducedMotion.some((rule) => rule.declarations.some(([prop, value]) => prop === 'transition' && /^opacity\b/.test(value))), 'reduced motion keeps a plain opacity fade');
  assert.deepEqual(reducedMotion.filter((rule) => rule.declarations.some(([prop, value]) => /transform/.test(`${prop}: ${value}`))), [], 'nothing moves under reduced motion');
  assertDeclares(curtain, '.startup-overlay.hidden', { display: 'flex', opacity: '0' });
  assert.ok(app.rulesMatching((rule) => rule.declarations.some(([prop]) => prop === '--text-primary'), { sheet: 'palette-paper.css' }).length > 0, 'Paper sets its text colour');
  assert.equal(app.rulesMatching(/\.auth-overlay/).length, 0, 'the retired auth overlay has no rules');
});

for (const restoredView of ['chat', 'logs', 'settings']) {
  test(`restored ${restoredView} waits for its first usable render before curtain dismissal`, async (t) => {
    const app = await loadRendererApp({ persistedActiveView: restoredView });
    t.after(async () => app.dispose());
    await waitForUi(app.window, 50);

    assert.equal(app.window.__rendererState.ui.activeView, restoredView);
    const curtain = app.window.document.getElementById('startupOverlay');
    assert.equal(curtain?.classList.contains('hidden') ?? true, true);
  });
}

test('restored IDE activation failure cannot strand the curtain', async (t) => {
  const app = await loadRendererApp({
    persistedActiveView: 'ide',
    shell: {
      workspaceIde: {
        async getState() { throw new Error('persisted IDE activation failed'); },
      },
    },
  });
  t.after(async () => app.dispose());
  await waitForUi(app.window, 80);

  assert.equal(app.window.__rendererState.ui.activeView, 'ide');
  const curtain = app.window.document.getElementById('startupOverlay');
  assert.equal(curtain?.classList.contains('hidden') ?? true, true);
});

test('a restored Board does not hold the curtain for the backstop: its page loads behind the lifted curtain', async (t) => {
  const shown = [];
  const app = await loadRendererApp({
    persistedActiveView: 'board',
    shell: { features: { state: { featureFlags: { project_boards: true } } } },
    beforeRendererBoot(win) { // the page's files, as if already loaded
      win.rendererBoardScriptManifest = Object.assign([], { styles: [] });
      win.rendererBoardPage = { showBoardPage: () => { shown.push(1); return { started: Promise.resolve() }; }, hideBoardPage() {} };
    },
  });
  t.after(async () => app.dispose());
  await waitForUi(app.window, 80);

  assert.equal(app.window.__rendererState.ui.activeView, 'board');
  const curtain = app.window.document.getElementById('startupOverlay');
  assert.equal(curtain?.classList.contains('hidden') ?? true, true);
});
