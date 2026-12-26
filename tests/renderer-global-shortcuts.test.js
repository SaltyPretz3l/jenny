const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const { loadRendererApp, waitForStartupCurtainRemoval, waitForUi } = require('./helpers/renderer-shell-harness');
const { createOverlayManager } = require('../renderer/shell/renderer-overlay-manager.js');
const { createGlobalShortcutsController } = require('../renderer/shell/renderer-global-shortcuts.js');

async function loadRendererTestApp(t, options) {
  const app = await loadRendererApp(options);
  t.after(async () => {
    await app.dispose();
  });
  // App chords stand down while the startup curtain is mounted.
  await waitForStartupCurtainRemoval(app.window);
  return app;
}

function pressCtrl(window, key, extra = {}) {
  const event = new window.KeyboardEvent('keydown', {
    key,
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
    ...extra,
  });
  window.dispatchEvent(event);
  return event;
}

function loadShellBindingsRoot(overrides = {}) {
  const root = { ...overrides };
  const sourcePath = path.join(
    __dirname,
    '..',
    'renderer',
    'app',
    'renderer-app-shell-bindings-controllers.js'
  );
  vm.runInNewContext(fs.readFileSync(sourcePath, 'utf8'), { window: root }, { filename: sourcePath });
  return root;
}

test('shell binding wires the delegated spellcheck menu to the live document, bridge, and feature flag', () => {
  const bindCalls = [];
  const cleanups = [];
  let disposeCalls = 0;
  const spellcheckBridge = { onContext() {}, replaceMisspelling() {}, addToDictionary() {} };
  const detachedRoot = { detached: true };
  const documentRef = {
    getElementById: () => null,
    createElement: () => detachedRoot,
  };
  const state = { features: { featureFlags: { text_spellcheck: true } } };
  const root = loadShellBindingsRoot({
    rendererChatEventInteractiveBindings: {
      bindTextFieldContextMenu(options) {
        bindCalls.push(options);
        return { dispose() { disposeCalls += 1; } };
      },
    },
  });

  root.rendererAppShellBindingsControllers.bindShellEventControllers({
    state,
    constants: { TOAST_SOURCE: 'test' },
    dom: {},
    controllers: {},
    callbacks: {
      appendClientLog() {},
      registerCleanup(cleanup) { cleanups.push(cleanup); },
      showSessionActionError() {},
    },
    windowRef: { jennyShell: { spellcheck: spellcheckBridge } },
    documentRef,
  });

  assert.equal(bindCalls.length, 1, 'the app shell must install the sole delegated-menu binder');
  assert.equal(bindCalls[0].delegateRoot, documentRef);
  assert.equal(bindCalls[0].spellcheckApi, spellcheckBridge);
  assert.equal(bindCalls[0].isEnabled(), true);
  delete state.features.featureFlags.text_spellcheck;
  assert.equal(bindCalls[0].isEnabled(), true, 'an absent flag preserves the default-on contract');
  state.features.featureFlags.text_spellcheck = false;
  assert.equal(bindCalls[0].isEnabled(), false);
  cleanups.forEach((cleanup) => cleanup()); // other features register theirs here too
  assert.equal(disposeCalls, 1);
});

test('Ctrl+1-5 switch views in rail order', async (t) => {
  const { window } = await loadRendererTestApp(t);
  await waitForUi(window, 60);

  const expectations = [
    ['1', 'home'],
    ['3', 'ide'],
    ['4', 'logs'],
    ['5', 'settings'],
    ['2', 'chat'],
  ];
  for (const [key, viewId] of expectations) {
    const event = pressCtrl(window, key);
    await waitForUi(window, 30);
    assert.equal(window.__rendererState.ui.activeView, viewId, `Ctrl+${key} lands on ${viewId}`);
    assert.equal(event.defaultPrevented, true, `Ctrl+${key} is consumed`);
  }
});

test('Ctrl+N starts a new chat', async (t) => {
  const { window, shell } = await loadRendererTestApp(t);
  await waitForUi(window, 60);

  const counterBefore = shell.__state.sessionCounter;
  pressCtrl(window, 'n');
  await waitForUi(window, 60);

  assert.ok(shell.__state.sessionCounter > counterBefore, 'a session create reached the backend fake');
});

test('a held Ctrl+N (auto-repeat keydown) creates one chat, not one per repeat', async (t) => {
  const { window, shell } = await loadRendererTestApp(t);
  await waitForUi(window, 60);

  const counterBefore = shell.__state.sessionCounter;
  const repeat = pressCtrl(window, 'n', { repeat: true });
  await waitForUi(window, 60);

  assert.equal(repeat.defaultPrevented, true, 'the repeat is still consumed');
  assert.equal(shell.__state.sessionCounter, counterBefore, 'a repeat keydown never fires the chord');
});

test('extra modifiers never consume the keys', async (t) => {
  const { window } = await loadRendererTestApp(t);
  await waitForUi(window, 60);
  const viewBefore = window.__rendererState.ui.activeView;

  const shifted = pressCtrl(window, '1', { shiftKey: true });
  await waitForUi(window, 30);
  assert.equal(window.__rendererState.ui.activeView, viewBefore, 'Ctrl+Shift+1 is ignored');
  assert.equal(shifted.defaultPrevented, false);
});

test('UIUX-020: Ctrl+1-5 moves focus to the destination toprail tab after switching', async (t) => {
  const { window } = await loadRendererTestApp(t);
  const doc = window.document;
  await waitForUi(window, 60);

  pressCtrl(window, '3');
  await waitForUi(window, 60);
  assert.equal(window.__rendererState.ui.activeView, 'ide');
  assert.equal(doc.activeElement && doc.activeElement.id, 'ideTopRailTab',
    'Ctrl+3 must land focus on the Workspace toprail tab, not leave it stranded');

  pressCtrl(window, '5');
  await waitForUi(window, 60);
  assert.equal(window.__rendererState.ui.activeView, 'settings');
  assert.equal(doc.activeElement && doc.activeElement.id, 'settingsTopRailTab',
    'Ctrl+5 must land focus on the Settings gear');
});

test('UIUX-020: global shortcuts stand down while focus is in a text-editing surface', async (t) => {
  const { window, shell } = await loadRendererTestApp(t);
  const doc = window.document;
  await waitForUi(window, 60);

  const chatInput = doc.getElementById('chatInput');
  chatInput.focus();
  assert.equal(doc.activeElement, chatInput, 'precondition: composer holds focus');

  const viewBefore = window.__rendererState.ui.activeView;
  const digitEvent = pressCtrl(window, '3');
  await waitForUi(window, 30);
  assert.equal(window.__rendererState.ui.activeView, viewBefore, 'Ctrl+3 must not steal the view while composing');
  assert.equal(digitEvent.defaultPrevented, false, 'the keystroke is left for the composer');
  assert.equal(doc.activeElement, chatInput, 'focus must stay in the composer');

  const counterBefore = shell.__state.sessionCounter;
  const nEvent = pressCtrl(window, 'n');
  await waitForUi(window, 30);
  assert.equal(shell.__state.sessionCounter, counterBefore, 'Ctrl+N must not fire while composing');
  assert.equal(nEvent.defaultPrevented, false);

  const bEvent = pressCtrl(window, 'b');
  await waitForUi(window, 30);
  assert.equal(bEvent.defaultPrevented, false, 'Ctrl+B must not fire while composing');
});

test('UIUX-020: Ctrl+Shift+Space still fires from a text-editing surface (documented exemption)', async (t) => {
  const { window } = await loadRendererTestApp(t);
  const doc = window.document;
  await waitForUi(window, 60);

  const chatInput = doc.getElementById('chatInput');
  chatInput.focus();

  const event = pressCtrl(window, ' ', { shiftKey: true });
  await waitForUi(window, 30);

  assert.equal(event.defaultPrevented, true, 'the scratchpad chord is exempt from the text-input guard');
  const popover = doc.querySelector('.scratchpad-capture');
  assert.ok(popover, 'the capture popover still opens from inside the composer');
});

test('Ctrl+Shift+Space opens the scratchpad quick-capture popover from any view', async (t) => {
  const { window } = await loadRendererTestApp(t);
  const doc = window.document;
  await waitForUi(window, 60);

  // Start on a non-Home view to prove the chord works without opening Home.
  pressCtrl(window, '2');
  await waitForUi(window, 30);
  assert.equal(doc.querySelector('.scratchpad-capture'), null, 'no popover before the chord');

  const event = pressCtrl(window, ' ', { shiftKey: true });
  await waitForUi(window, 30);

  const popover = doc.querySelector('.scratchpad-capture');
  assert.ok(popover, 'the capture popover mounted');
  assert.equal(popover.hidden, false, 'and is visible');
  assert.equal(event.defaultPrevented, true, 'the chord is consumed');
  assert.ok(doc.querySelector('#scratchpadCaptureInput'), 'with a capture input field');
});

test('managed overlay open: every global chord stands down (unit)', (t) => {
  const dom = new JSDOM('<!DOCTYPE html><html><body><div id="appShell"></div>'
    + '<div id="confirmDialog" role="dialog"><button id="confirmYes">Yes</button></div></body></html>');
  const { window } = dom;
  const doc = window.document;
  const calls = [];
  const manager = createOverlayManager({ documentRef: doc });
  const controller = createGlobalShortcutsController({
    windowRef: window,
    isOverlayOpen: () => manager.getDepth() > 0,
    callbacks: {
      setActiveView: (viewId) => calls.push(['setActiveView', viewId]),
      newChat: () => calls.push(['newChat']),
      togglePanel: () => { calls.push(['togglePanel']); return true; },
      openCapture: () => calls.push(['openCapture']),
    },
  });
  controller.bind();
  t.after(() => {
    controller.dispose();
    manager.dispose();
    window.close();
  });

  const opened = manager.open({
    id: 'confirm-dialog',
    root: doc.getElementById('confirmDialog'),
    onRequestClose() {},
    inertTargets: [doc.getElementById('appShell')],
  });
  assert.equal(opened, true, 'precondition: the managed overlay is on the stack');
  doc.getElementById('confirmYes').focus();

  const events = [
    pressCtrl(window, 'n'),
    pressCtrl(window, '1'),
    pressCtrl(window, 'b'),
    pressCtrl(window, ' ', { shiftKey: true }),
  ];

  assert.deepEqual(calls, [], 'no shortcut callback may run behind a managed overlay');
  events.forEach((event, index) => {
    assert.equal(event.defaultPrevented, false, `chord #${index} must be left for the overlay`);
  });
  assert.equal(manager.isOpen('confirm-dialog'), true, 'the overlay stays open');

  manager.close('confirm-dialog');
  pressCtrl(window, 'n');
  assert.deepEqual(calls, [['newChat']], 'Ctrl+N fires again once the overlay closes');
});

test('managed overlay open: global shortcuts stand down in the live shell', async (t) => {
  const { window, shell } = await loadRendererTestApp(t);
  const doc = window.document;
  await waitForUi(window, 60);

  const manager = window.rendererOverlayManagerController;
  assert.ok(manager, 'precondition: the shared overlay manager is mounted');

  const dialog = doc.createElement('div');
  dialog.setAttribute('role', 'dialog');
  dialog.innerHTML = '<button id="overlayFenceButton">Confirm</button>';
  doc.body.appendChild(dialog);
  const entry = { id: 'overlay-fence-dialog', root: dialog, onRequestClose() {} };
  const appShell = doc.getElementById('appShell');
  if (appShell) {
    entry.inertTargets = [appShell];
  }
  assert.equal(manager.open(entry), true, 'precondition: the overlay opened');
  doc.getElementById('overlayFenceButton').focus();

  const viewBefore = window.__rendererState.ui.activeView;
  const counterBefore = shell.__state.sessionCounter;

  const nEvent = pressCtrl(window, 'n');
  await waitForUi(window, 60);
  const digitEvent = pressCtrl(window, '3');
  await waitForUi(window, 60);

  assert.equal(shell.__state.sessionCounter, counterBefore, 'Ctrl+N must not create a chat behind a modal');
  assert.equal(window.__rendererState.ui.activeView, viewBefore, 'Ctrl+3 must not switch views behind a modal');
  assert.equal(nEvent.defaultPrevented, false, 'the keystroke is left for the overlay');
  assert.equal(digitEvent.defaultPrevented, false, 'the keystroke is left for the overlay');
  assert.equal(manager.isOpen('overlay-fence-dialog'), true, 'the overlay stays open');

  manager.close('overlay-fence-dialog');
  dialog.remove();
  pressCtrl(window, 'n');
  await waitForUi(window, 60);
  assert.ok(shell.__state.sessionCounter > counterBefore, 'Ctrl+N works again once the overlay closes');
});

test('the capture chord dismisses the command palette and fires; other chords still stand down (unit)', (t) => {
  const dom = new JSDOM('<!DOCTYPE html><html><body><div id="appShell"><button id="trigger">k</button></div>'
    + '<div id="palette"><input id="paletteInput"></div></body></html>');
  const { window } = dom;
  const doc = window.document;
  const calls = [];
  const closeReasons = [];
  const manager = createOverlayManager({ documentRef: doc });
  const controller = createGlobalShortcutsController({
    windowRef: window,
    isOverlayOpen: () => manager.getDepth() > 0,
    overlayManager: manager,
    captureYieldingOverlayIds: ['command-palette'],
    callbacks: {
      newChat: () => calls.push(['newChat']),
      openCapture: () => calls.push(['openCapture']),
    },
  });
  controller.bind();
  t.after(() => {
    controller.dispose();
    manager.dispose();
    window.close();
  });
  const openPalette = () => manager.open({
    id: 'command-palette',
    root: doc.getElementById('palette'),
    trapFocus: false,
    onRequestClose(reason) { closeReasons.push(reason); manager.close('command-palette'); },
  });

  assert.equal(openPalette(), true);
  pressCtrl(window, 'n');
  assert.deepEqual(calls, [], 'Ctrl+N still stands down behind the palette');
  const event = pressCtrl(window, ' ', { shiftKey: true });
  assert.equal(event.defaultPrevented, true, 'the capture chord is consumed');
  assert.deepEqual(calls, [['openCapture']], 'and the capture opens');
  assert.deepEqual(closeReasons, ['capture_chord'], 'after the palette was asked to close through its own path');
  assert.equal(manager.isOpen('command-palette'), false);

  // A modal stacked on the palette keeps every chord down, the capture chord too.
  assert.equal(openPalette(), true);
  manager.open({ id: 'confirm', root: doc.getElementById('appShell'), onRequestClose() {} });
  pressCtrl(window, ' ', { shiftKey: true });
  assert.deepEqual(calls, [['openCapture']]);
  assert.equal(manager.getDepth(), 2);
});

test('a leaked overlay entry (root removed without close) no longer blocks the chords (unit)', (t) => {
  const dom = new JSDOM('<!DOCTYPE html><html><body><div id="appShell"></div>'
    + '<div id="confirmDialog" role="dialog"><button id="confirmYes">Yes</button></div></body></html>');
  const { window } = dom;
  const doc = window.document;
  const calls = [];
  const manager = createOverlayManager({ documentRef: doc });
  const controller = createGlobalShortcutsController({
    windowRef: window,
    isOverlayOpen: () => manager.getDepth() > 0,
    callbacks: { newChat: () => calls.push(['newChat']) },
  });
  controller.bind();
  t.after(() => {
    controller.dispose();
    manager.dispose();
    window.close();
  });
  const dialog = doc.getElementById('confirmDialog');
  manager.open({ id: 'leaked', root: dialog, onRequestClose() {}, inertTargets: [doc.getElementById('appShell')] });
  pressCtrl(window, 'n');
  assert.deepEqual(calls, [], 'precondition: the live overlay blocks the chord');

  dialog.remove(); // re-rendered chrome dropped the overlay; nobody called close()
  pressCtrl(window, 'n');
  assert.deepEqual(calls, [['newChat']], 'the stale entry no longer blocks the chord');
});

/* Split view W1-4c: Ctrl+Shift+Backslash toggles the side-by-side pane. */

test('Ctrl+Shift+Backslash toggles the split from the page and from a chat composer, not from other editors or behind an overlay (unit)', (t) => {
  const dom = new JSDOM('<!DOCTYPE html><html><body>'
    + '<textarea class="composer-input" id="composer"></textarea>'
    + '<textarea class="inputarea" id="editor"></textarea></body></html>');
  const { window } = dom;
  const doc = window.document;
  const calls = [];
  let overlayOpen = false;
  const controller = createGlobalShortcutsController({
    windowRef: window,
    isOverlayOpen: () => overlayOpen,
    callbacks: { togglePaneSplit: () => { calls.push('toggle'); return true; } },
  });
  controller.bind();
  t.after(() => { controller.dispose(); window.close(); });
  const chord = { shiftKey: true, code: 'Backslash' };

  const fromPage = pressCtrl(window, '|', chord);
  assert.deepEqual(calls, ['toggle'], 'the chord toggles from the page');
  assert.equal(fromPage.defaultPrevented, true);

  doc.getElementById('composer').focus();
  pressCtrl(window, '|', chord);
  assert.deepEqual(calls, ['toggle', 'toggle'], 'a chat composer does not own the chord');

  doc.getElementById('editor').focus();
  const fromEditor = pressCtrl(window, '|', chord);
  assert.deepEqual(calls, ['toggle', 'toggle'], 'any other text-editing surface keeps its own Ctrl+Shift+Backslash');
  assert.equal(fromEditor.defaultPrevented, false);

  doc.getElementById('editor').blur();
  overlayOpen = true;
  pressCtrl(window, '|', chord);
  assert.deepEqual(calls, ['toggle', 'toggle'], 'a managed overlay stands the chord down');

  overlayOpen = false;
  pressCtrl(window, '\\', { code: 'Backslash' });
  pressCtrl(window, '|', { ...chord, altKey: true });
  assert.deepEqual(calls, ['toggle', 'toggle'], 'Ctrl+Backslash without Shift, or with Alt, is not the chord');
});

/* Row 92: Ctrl+Alt+W turns the Wide transcript on and off. */

test('Ctrl+Alt+W toggles Wide from the page and a chat composer, not from other editors, AltGr or behind an overlay (unit)', (t) => {
  const dom = new JSDOM('<!DOCTYPE html><html><body>'
    + '<textarea class="composer-input" id="composer"></textarea>'
    + '<textarea class="inputarea" id="editor"></textarea></body></html>');
  const { window } = dom;
  const doc = window.document;
  const calls = [];
  let overlayOpen = false;
  const controller = createGlobalShortcutsController({
    windowRef: window,
    isOverlayOpen: () => overlayOpen,
    callbacks: { toggleChatWidth: () => { calls.push('wide'); return 'full'; } },
  });
  controller.bind();
  t.after(() => { controller.dispose(); window.close(); });
  const chord = { altKey: true, code: 'KeyW' };

  const fromPage = pressCtrl(window, 'w', chord);
  assert.deepEqual(calls, ['wide'], 'the chord toggles from the page');
  assert.equal(fromPage.defaultPrevented, true);

  pressCtrl(window, 'w', { ...chord, repeat: true });
  assert.deepEqual(calls, ['wide'], 'a held chord acts once');

  doc.getElementById('composer').focus();
  pressCtrl(window, 'w', chord);
  assert.deepEqual(calls, ['wide', 'wide'], 'a chat composer does not own the chord');

  doc.getElementById('editor').focus();
  const fromEditor = pressCtrl(window, 'w', chord);
  assert.deepEqual(calls, ['wide', 'wide'], 'any other text-editing surface keeps its own Ctrl+Alt+W');
  assert.equal(fromEditor.defaultPrevented, false);

  doc.getElementById('editor').blur();
  overlayOpen = true;
  pressCtrl(window, 'w', chord);
  assert.deepEqual(calls, ['wide', 'wide'], 'a managed overlay stands the chord down');

  overlayOpen = false;
  const altGr = new window.KeyboardEvent('keydown', { key: 'w', code: 'KeyW', ctrlKey: true, altKey: true, bubbles: true, cancelable: true });
  Object.defineProperty(altGr, 'getModifierState', { value: (name) => name === 'AltGraph' });
  window.dispatchEvent(altGr);
  pressCtrl(window, 'w', { code: 'KeyW' });
  pressCtrl(window, 'W', { ...chord, shiftKey: true });
  assert.deepEqual(calls, ['wide', 'wide'], 'AltGr, Ctrl+W and Ctrl+Alt+Shift+W are not the chord');
});

/* Row 115 slice 3: Ctrl+\ closes the open side panel, else hides the focused pane's docked Session rail. */

test('Ctrl+Backslash closes through closeFocusedPanel, claims the key only when something closed, and stands down in editors, the Workspace and behind an overlay (unit)', (t) => {
  const dom = new JSDOM('<!DOCTYPE html><html><body>'
    + '<textarea class="composer-input" id="composer"></textarea>'
    + '<textarea class="inputarea" id="editor"></textarea>'
    + '<div id="ideView"><div class="monaco-editor" id="monaco"></div></div></body></html>');
  const { window } = dom;
  const doc = window.document;
  const calls = [];
  const logs = [];
  let overlayOpen = false;
  let closed = true;
  const controller = createGlobalShortcutsController({
    windowRef: window,
    isOverlayOpen: () => overlayOpen,
    callbacks: {
      closeFocusedPanel: () => { calls.push('close'); return closed; },
      togglePaneSplit: () => { calls.push('split'); return true; },
      appendClientLog: (...args) => logs.push(args),
    },
  });
  controller.bind();
  t.after(() => { controller.dispose(); window.close(); });
  const chord = { code: 'Backslash' };

  const fromPage = pressCtrl(window, '\\', chord);
  assert.deepEqual(calls, ['close'], 'the chord closes from the page');
  assert.equal(fromPage.defaultPrevented, true, 'it claims the key when it closed something');
  assert.equal(logs.at(-1)[1], 'shortcuts.panel_close');

  closed = false;
  const nothing = pressCtrl(window, '\\', chord);
  assert.deepEqual(calls, ['close', 'close'], 'the callback is asked');
  assert.equal(nothing.defaultPrevented, false, 'nothing to close: the key keeps its default');
  closed = true;

  pressCtrl(window, '\\', { ...chord, repeat: true });
  assert.deepEqual(calls, ['close', 'close'], 'a held chord acts once');

  doc.getElementById('composer').focus();
  pressCtrl(window, '\\', chord);
  assert.deepEqual(calls, ['close', 'close', 'close'], 'a chat composer does not own the chord');

  doc.getElementById('editor').focus();
  const fromEditor = pressCtrl(window, '\\', chord);
  assert.deepEqual(calls, ['close', 'close', 'close'], 'any other text-editing surface keeps its own Ctrl+Backslash');
  assert.equal(fromEditor.defaultPrevented, false);
  doc.getElementById('editor').blur();

  const inWorkspace = new window.KeyboardEvent('keydown', { key: '\\', code: 'Backslash', ctrlKey: true, bubbles: true, cancelable: true });
  doc.getElementById('monaco').dispatchEvent(inWorkspace);
  assert.deepEqual(calls, ['close', 'close', 'close'], 'the Workspace view (Monaco) keeps the chord');
  assert.equal(inWorkspace.defaultPrevented, false);

  overlayOpen = true;
  pressCtrl(window, '\\', chord);
  assert.deepEqual(calls, ['close', 'close', 'close'], 'a managed overlay stands the chord down');
  overlayOpen = false;

  pressCtrl(window, '|', { code: 'Backslash', shiftKey: true });
  assert.deepEqual(calls, ['close', 'close', 'close', 'split'], 'Ctrl+Shift+Backslash stays the split chord');
  pressCtrl(window, '\\', { ...chord, altKey: true });
  pressCtrl(window, '\\', { ...chord, metaKey: true });
  assert.deepEqual(calls, ['close', 'close', 'close', 'split'], 'Alt or Meta make it a different chord');
});

test('shell binding routes Ctrl+B and Ctrl+N in Team view to Team rail toggle and Team new chat/DM', (t) => {
  const dom = new JSDOM('<!doctype html><body><button id="newChatButton"></button><section id="teamView"><div class="team-shell"><button data-team-tab-action="list-hide"></button><button data-team-tab-action="dm-new"></button><div class="team-proj" data-current="true"><button data-team-tab-action="conv-new"></button></div></div></section></body>');
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const clicks = [];
  doc.addEventListener('click', (event) => clicks.push(event.target.id || event.target.dataset.teamTabAction));
  let captured = null;
  const state = { ui: { activeView: 'team' } };
  const root = loadShellBindingsRoot({
    rendererGlobalShortcuts: { createGlobalShortcutsController(opts) { captured = opts; return { bind() {}, dispose() {} }; } },
  });
  root.rendererAppShellBindingsControllers.bindShellEventControllers({
    state, constants: { TOAST_SOURCE: 'test' }, dom: { newChatButton: doc.getElementById('newChatButton') },
    controllers: {}, callbacks: { appendClientLog() {}, registerCleanup() {}, showSessionActionError() {} },
    windowRef: dom.window, documentRef: doc,
  });

  // Ctrl+B toggles list-hide when visible, then list-show when hidden.
  assert.equal(captured.callbacks.togglePanel(), true);
  assert.deepEqual(clicks, ['list-hide']);
  const shell = doc.querySelector('#teamView .team-shell');
  shell.dataset.list = 'hidden';
  const showBtn = doc.createElement('button');
  showBtn.dataset.teamTabAction = 'list-show';
  shell.appendChild(showBtn);
  assert.equal(captured.callbacks.togglePanel(), true);
  assert.deepEqual(clicks, ['list-hide', 'list-show']);

  // Ctrl+N clicks active project conv-new, falls back to dm-new, never personal newChatButton.
  captured.callbacks.newChat();
  assert.deepEqual(clicks.slice(-1), ['conv-new']);
  doc.querySelector('.team-proj').remove();
  captured.callbacks.newChat();
  assert.deepEqual(clicks.slice(-1), ['dm-new']);
  doc.querySelector('[data-team-tab-action="dm-new"]').remove();
  captured.callbacks.newChat();
  assert.equal(clicks.includes('newChatButton'), false, 'Personal #newChatButton must never be clicked in Team');
  state.ui.activeView = 'chat';
  captured.callbacks.newChat();
  assert.deepEqual(clicks.slice(-1), ['newChatButton']);
});
