const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createMainWindowWithDeps,
  createMainWindowStartupLifecycle,
  resolveWindowIconPath,
} = require('../services/main/main-window-composition');

// A BrowserWindow-like fake that records every interaction the composition
// function (and its electron-free transitive deps: main-window-startup-lifecycle,
// main-window-navigation-guard, main-lifecycle) performs. No Electron, no jsdom.
function createFakeWebContents() {
  const onHandlers = [];
  const onceHandlers = [];
  let windowOpenHandler = null;
  return {
    onHandlers,
    onceHandlers,
    on(event, fn) {
      onHandlers.push([event, fn]);
    },
    once(event, fn) {
      onceHandlers.push([event, fn]);
    },
    getURL() {
      return 'file:///app/index.html';
    },
    setWindowOpenHandler(fn) {
      windowOpenHandler = fn;
    },
    getWindowOpenHandler() {
      return windowOpenHandler;
    },
    session: { webRequest: { onHeadersReceived() {} } },
    setWebRTCIPHandlingPolicy(policy) { this.webrtcPolicy = policy; },
  };
}

// Every fake window any test builds, so afterEach can emit 'closed' and let the
// startup lifecycle clear its armed reveal timeout (otherwise each lingers ~5 s).
const allCreatedWindows = [];

test.afterEach(() => {
  const windows = allCreatedWindows.splice(0);
  for (const win of windows) {
    for (const [event, fn] of win.onHandlers) {
      if (event === 'closed') fn();
    }
  }
});

function makeFakeBrowserWindowClass() {
  const created = [];
  class FakeBrowserWindow {
    constructor(options) {
      this.options = options;
      this.onHandlers = [];
      this.onceHandlers = [];
      this.onEvents = new Set();
      this.onceEvents = new Set();
      this.maximized = false;
      this.menuBarVisible = undefined;
      this.loadedFile = undefined;
      this.webContents = createFakeWebContents();
      created.push(this);
      allCreatedWindows.push(this);
    }

    on(event, fn) {
      this.onHandlers.push([event, fn]);
      this.onEvents.add(event);
      return this;
    }

    once(event, fn) {
      this.onceHandlers.push([event, fn]);
      this.onceEvents.add(event);
      return this;
    }

    getBounds() {
      return { width: 1600, height: 930 };
    }

    setMenuBarVisibility(value) {
      this.menuBarVisible = value;
    }

    maximize() {
      this.maximized = true;
    }

    loadFile(file, options) {
      this.loadedFile = file;
      this.loadOptions = options;
    }
  }
  FakeBrowserWindow.created = created;
  return FakeBrowserWindow;
}

// Builds a deps object with recording spies. Caller may override windowState.
function makeDeps(overrides = {}) {
  const FakeBrowserWindow = makeFakeBrowserWindowClass();
  const calls = {
    setMainWindow: [],
    emitStartupAuditMark: [],
    log: [],
    attach: [],
    getStartupElapsedMs: 0,
  };
  let currentWindow = null;

  const deps = {
    BrowserWindow: FakeBrowserWindow,
    rootDir: process.cwd(),
    ipcMainRef: { on() {}, removeListener() {}, handle() {} },
    shell: { openExternal: async () => {}, openPath: async () => {} },
    windowStateService: {
      getInitialWindowOptions: () => ({ width: 1600, height: 930, isMaximized: false }),
      attach(w) {
        calls.attach.push(w);
      },
    },
    isPackagedSmokeEnabled: () => false,
    getStartupElapsedMs: () => 4242,
    emitStartupAuditMark: (mark, payload) => {
      calls.emitStartupAuditMark.push([mark, payload]);
    },
    log: (...args) => {
      calls.log.push(args);
    },
    emitMainWindowStateChanged: () => {},
    getMainWindow: () => currentWindow,
    setMainWindow: (w) => {
      currentWindow = w;
      calls.setMainWindow.push(w);
    },
    env: {},
    ...overrides,
  };
  return { deps, calls, FakeBrowserWindow };
}

test('re-exports createMainWindowStartupLifecycle from the startup-lifecycle module', () => {
  assert.equal(
    createMainWindowStartupLifecycle,
    require('../services/main-window-startup-lifecycle').createMainWindowStartupLifecycle,
  );
});

test('resolves development and packaged window icons by platform', () => {
  const rootDir = path.join(process.cwd(), 'fixture-root');
  const resourcesPath = path.join(process.cwd(), 'fixture-resources');

  assert.equal(
    resolveWindowIconPath({ isPackaged: false, platform: 'win32', rootDir, resourcesPath }),
    path.join(rootDir, 'build', 'icon.ico'),
  );
  assert.equal(
    resolveWindowIconPath({ isPackaged: false, platform: 'linux', rootDir, resourcesPath }),
    path.join(rootDir, 'build', 'icon.png'),
  );
  assert.equal(
    resolveWindowIconPath({ isPackaged: true, platform: 'linux', rootDir, resourcesPath }),
    path.join(resourcesPath, 'icon.png'),
  );
  assert.equal(resolveWindowIconPath({ isPackaged: true, platform: 'win32', rootDir, resourcesPath }), null);
  assert.equal(resolveWindowIconPath({ isPackaged: true, platform: 'darwin', rootDir, resourcesPath }), null);
  assert.equal(resolveWindowIconPath({ isPackaged: true, platform: 'linux', rootDir }), null);
});

test('constructs exactly one BrowserWindow with the hardened option shape', () => {
  const { deps, FakeBrowserWindow } = makeDeps();
  createMainWindowWithDeps(deps);

  assert.equal(FakeBrowserWindow.created.length, 1, 'BrowserWindow constructed exactly once');
  const opts = FakeBrowserWindow.created[0].options;
  assert.equal(opts.frame, false);
  assert.equal(opts.show, false);
  assert.equal(opts.width, 1600);
  assert.equal(opts.height, 930);
  // UIUX-004: the supported minimum viewport. Must stay below the CSS
  // narrow-layout ladder (Chat 700 / Logs 760-980 / Quick Settings 560) and
  // fit a 1920px half snap (~960) and a 1024x600 remote-desktop work area.
  // Keep in sync with MIN_WINDOW_WIDTH/HEIGHT in services/window-state-service.js.
  assert.equal(opts.minWidth, 640);
  assert.equal(opts.minHeight, 560);
  assert.equal(opts.icon, undefined, 'window icon remains optional for packaged/default composition');
  // The main window loads the esbuild-bundled, self-contained preload — NOT
  // preload.js source. Under sandbox:true only a bundled single-file preload
  // loads; preload.js source would throw "module not found: ./services/ipc-contract".
  assert.equal(opts.webPreferences.preload, path.join(process.cwd(), 'preload.bundle.js'));
  assert.equal(opts.webPreferences.contextIsolation, true);
  assert.equal(opts.webPreferences.nodeIntegration, false);
  // Renderer runs in the Chromium OS process sandbox (it paints untrusted model
  // output). Safe only because `preload` points at preload.bundle.js above. A
  // real sandboxed-preload gate lives in tests/electron-shell-smoke.test.js.
  assert.equal(opts.webPreferences.sandbox, true);
  assert.equal(opts.webPreferences.nodeIntegrationInSubFrames, true, 'preload.js takes WebRTC from every frame');
  assert.equal(FakeBrowserWindow.created[0].webContents.webrtcPolicy, 'disable_non_proxied_udp');
});

test('the window opens in the saved palette, and a new profile in the fresh default', () => {
  const appearanceUtils = require('../shared/appearance-utils');
  const backgroundFor = (getPortableAppearance) => {
    const { deps, FakeBrowserWindow } = makeDeps({ getPortableAppearance });
    createMainWindowWithDeps(deps);
    return FakeBrowserWindow.created[0].options.backgroundColor;
  };
  assert.equal(backgroundFor(() => ({ paletteId: 'paper' })), appearanceUtils.resolvePaletteBootColors('paper').bg);
  const fresh = appearanceUtils.resolvePaletteBootColors(appearanceUtils.getDefaultAppearancePreferences().paletteId).bg;
  assert.equal(backgroundFor(() => null), fresh);
  assert.equal(backgroundFor(() => { throw new Error('unreadable'); }), fresh);
  assert.equal(backgroundFor(() => ({ paletteId: 'retired-palette' })), '#0b0d14');
});

test('forwards an explicit development icon to BrowserWindow', () => {
  const windowIconPath = path.join(process.cwd(), 'build', 'icon.ico');
  const { deps, FakeBrowserWindow } = makeDeps({ windowIconPath });

  createMainWindowWithDeps(deps);

  assert.equal(FakeBrowserWindow.created[0].options.icon, windowIconPath);
});

test('revealWindowInactive disables backgroundThrottling; default leaves it unset', () => {
  const { deps: defaultDeps, FakeBrowserWindow: defaultBW } = makeDeps();
  createMainWindowWithDeps(defaultDeps);
  assert.equal(
    defaultBW.created[0].options.webPreferences.backgroundThrottling,
    undefined,
    'default launch leaves backgroundThrottling at the Electron default (unset)',
  );

  const { deps: inactiveDeps, FakeBrowserWindow: inactiveBW } = makeDeps({ revealWindowInactive: true });
  createMainWindowWithDeps(inactiveDeps);
  assert.equal(
    inactiveBW.created[0].options.webPreferences.backgroundThrottling,
    false,
    'inactive reveal disables backgroundThrottling so an occluded window keeps running',
  );
});

test('JENNY_WINDOW_OFFSCREEN places an agent window off every display; a normal launch ignores it', () => {
  const { deps: agentDeps, FakeBrowserWindow: agentBW } = makeDeps({ revealWindowInactive: true, env: { JENNY_WINDOW_OFFSCREEN: '1' } });
  createMainWindowWithDeps(agentDeps);
  assert.equal(agentBW.created[0].options.x, -20000);
  assert.equal(agentBW.created[0].options.y, -20000);

  const { deps: normalDeps, FakeBrowserWindow: normalBW } = makeDeps({ env: { JENNY_WINDOW_OFFSCREEN: '1' } });
  createMainWindowWithDeps(normalDeps);
  assert.notEqual(normalBW.created[0].options.x, -20000, 'only the inactive reveal of agent launches honours it');
});

test('an off-screen window stays off-screen when the profile was last maximized', () => {
  const maximizedAfterReveal = (env) => {
    const windowStateService = { getInitialWindowOptions: () => ({ width: 1600, height: 930, isMaximized: true }), attach() {} };
    const { deps, FakeBrowserWindow } = makeDeps({ revealWindowInactive: true, windowStateService, env });
    createMainWindowWithDeps(deps);
    const [win] = FakeBrowserWindow.created;
    for (const [event, fn] of win.onceHandlers) if (event === 'ready-to-show') fn();
    return win.maximized;
  };
  assert.equal(maximizedAfterReveal({ JENNY_WINDOW_OFFSCREEN: '1' }), false);
  assert.equal(maximizedAfterReveal({}), true, 'any other launch restores it');
});

test('registers the window via setMainWindow with the created instance and returns it', () => {
  const { deps, calls } = makeDeps();
  const returned = createMainWindowWithDeps(deps);

  assert.equal(calls.setMainWindow.length, 1, 'setMainWindow called exactly once');
  assert.equal(calls.setMainWindow[0], returned, 'setMainWindow received the created window');
  assert.equal(returned, deps.BrowserWindow.created[0], 'returns the created window instance');
});

test('loads index.html, hides the menu bar, and attaches windowStateService', () => {
  const { deps, calls } = makeDeps();
  const win = createMainWindowWithDeps(deps);

  assert.equal(win.loadedFile, path.join(process.cwd(), 'index.html'));
  assert.equal(win.menuBarVisible, false);
  assert.equal(calls.attach.length, 1, 'windowStateService.attach called once');
  assert.equal(calls.attach[0], win, 'attached with the created window');
});

test('projects a non-English UI language into the renderer query', () => {
  const { deps } = makeDeps({ getUiLanguage: () => 'ja' });
  const win = createMainWindowWithDeps(deps);

  assert.deepEqual(win.loadOptions, { query: { jennyUiLanguage: 'ja' } });
});

test('projects English into the renderer query', () => {
  const { deps } = makeDeps({ getUiLanguage: () => 'en' });
  const win = createMainWindowWithDeps(deps);

  assert.deepEqual(win.loadOptions, { query: { jennyUiLanguage: 'en' } });
});

test('omits the UI language query when the projection dependency throws', () => {
  const { deps } = makeDeps({
    getUiLanguage() {
      throw new Error('unavailable');
    },
  });
  const win = createMainWindowWithDeps(deps);

  assert.equal(win.loadOptions, undefined);
});

test('emits the window-created startup audit mark and registers a dom-ready audit hook', () => {
  const { deps, calls } = makeDeps();
  const win = createMainWindowWithDeps(deps);

  const marks = calls.emitStartupAuditMark.map((c) => c[0]);
  assert.deepEqual(marks, ['window-created'], 'only window-created emitted synchronously');

  // dom-ready is registered as a once-handler on webContents and emits its mark
  // only when fired.
  const domReadyEntry = win.webContents.onceHandlers.find((h) => h[0] === 'dom-ready');
  assert.ok(domReadyEntry, 'a dom-ready once-handler is registered on webContents');
  domReadyEntry[1]();
  assert.deepEqual(
    calls.emitStartupAuditMark.find((c) => c[0] === 'dom-ready'),
    ['dom-ready', { source: 'main' }],
    'firing dom-ready emits the dom-ready audit mark with source main',
  );
});

test('logs window.created with the startup elapsed milliseconds', () => {
  const { deps, calls } = makeDeps();
  createMainWindowWithDeps(deps);

  const createdLog = calls.log.find((args) => args[0] === 'INFO' && args[1] === 'window.created');
  assert.ok(createdLog, 'an INFO window.created log entry exists');
  assert.deepEqual(createdLog[2], { startupMs: 4242 }, 'window.created carries startupMs from getStartupElapsedMs');
});

test('maximizes the window only when initial state reports isMaximized', () => {
  const notMax = makeDeps();
  const winA = createMainWindowWithDeps(notMax.deps);
  assert.equal(winA.maximized, false, 'window not maximized when isMaximized:false');

  const max = makeDeps({
    windowStateService: {
      getInitialWindowOptions: () => ({ width: 1600, height: 930, isMaximized: true }),
      attach() {},
    },
  });
  const winB = createMainWindowWithDeps(max.deps);
  // maximize() shows a hidden window, so it waits for the first-paint reveal.
  assert.equal(winB.maximized, false, 'not maximized before first paint');
  for (const [event, fn] of winB.onceHandlers) {
    if (event === 'ready-to-show') fn();
  }
  assert.equal(winB.maximized, true, 'window maximized at reveal when isMaximized:true');
});

test('smoke vs non-smoke branch register observably different handler sets', () => {
  // Non-smoke: the composition delegates to createMainWindowStartupLifecycle, which
  // registers a 'ready-to-show' once-handler on the window and 'did-finish-load' /
  // 'did-fail-load' handlers on webContents. It also owns the 'closed' handler.
  const nonSmoke = makeDeps({ isPackagedSmokeEnabled: () => false });
  const winNon = createMainWindowWithDeps(nonSmoke.deps);

  // Smoke: the lifecycle is NOT invoked; the composition body registers its own
  // 'closed' handler directly and none of the lifecycle's ready/fail hooks exist.
  const smoke = makeDeps({ isPackagedSmokeEnabled: () => true });
  const winSmoke = createMainWindowWithDeps(smoke.deps);

  // Both branches register exactly one 'closed' handler on the window, but via
  // different code paths, so closed-count alone does not distinguish them.
  assert.equal(winNon.onEvents.has('closed'), true, 'non-smoke window has a closed handler');
  assert.equal(winSmoke.onEvents.has('closed'), true, 'smoke window has a closed handler');

  // The lifecycle-only 'ready-to-show' once-handler is the genuine discriminator:
  // present only when the lifecycle runs (non-smoke), absent in the smoke branch.
  assert.equal(
    winNon.onceEvents.has('ready-to-show'),
    true,
    'non-smoke branch registers the lifecycle ready-to-show once-handler',
  );
  assert.equal(
    winSmoke.onceEvents.has('ready-to-show'),
    false,
    'smoke branch does NOT register the lifecycle ready-to-show handler',
  );

  // Likewise the lifecycle's webContents fail-load hook exists only in non-smoke.
  const nonFail = winNon.webContents.onHandlers.some((h) => h[0] === 'did-fail-load');
  const smokeFail = winSmoke.webContents.onHandlers.some((h) => h[0] === 'did-fail-load');
  assert.equal(nonFail, true, 'non-smoke wires did-fail-load via the lifecycle');
  assert.equal(smokeFail, false, 'smoke branch does not wire did-fail-load');
});

test('non-smoke branch wires the startup lifecycle ready/fail-load hooks on webContents', () => {
  const { deps } = makeDeps({ isPackagedSmokeEnabled: () => false });
  const win = createMainWindowWithDeps(deps);

  // The startup lifecycle (only invoked in the non-smoke branch) registers a
  // did-finish-load once-handler and a did-fail-load on-handler on webContents.
  const onceEvents = win.webContents.onceHandlers.map((h) => h[0]);
  const onEvents = win.webContents.onHandlers.map((h) => h[0]);
  assert.ok(onceEvents.includes('did-finish-load'), 'lifecycle registers did-finish-load once-handler');
  assert.ok(onEvents.includes('did-fail-load'), 'lifecycle registers did-fail-load on-handler');
  // ready-to-show once-handler is on the window itself.
  assert.ok(win.onceEvents.has('ready-to-show'), 'lifecycle registers ready-to-show on the window');
});

test('navigation guard hands http(s) targets to shell.openExternal and denies window.open', () => {
  const openExternalCalls = [];
  const { deps } = makeDeps({
    shell: {
      openExternal: async (url) => {
        openExternalCalls.push(url);
      },
      openPath: async () => {},
    },
  });
  const win = createMainWindowWithDeps(deps);

  // will-navigate handler is registered on webContents by the nav guard.
  const willNav = win.webContents.onHandlers.find((h) => h[0] === 'will-navigate');
  assert.ok(willNav, 'will-navigate handler registered');
  const prevented = { count: 0 };
  willNav[1]({ preventDefault() { prevented.count += 1; } }, 'https://evil.example.com/page');
  assert.equal(prevented.count, 1, 'external navigation was prevented');
  assert.deepEqual(openExternalCalls, ['https://evil.example.com/page'], 'external url handed to shell.openExternal');

  // window.open handler denies and routes external urls to openExternal too.
  const handler = win.webContents.getWindowOpenHandler();
  assert.equal(typeof handler, 'function', 'a window-open handler was installed');
  const result = handler({ url: 'https://other.example.com/' });
  assert.deepEqual(result, { action: 'deny' }, 'window.open is denied');
  assert.deepEqual(
    openExternalCalls,
    ['https://evil.example.com/page', 'https://other.example.com/'],
    'window.open external url also handed to shell.openExternal',
  );
});

// Top chrome (area 1, 2026-09-29): hide / minimize / show / restore report
// whether the window is on screen, so main can pause the stats monitor.
test('window visibility events report on-screen state for the stats monitor pause', () => {
  const seen = [];
  const { deps, FakeBrowserWindow } = makeDeps({ onWindowVisibilityChange: (visible) => seen.push(visible) });
  createMainWindowWithDeps(deps);
  const win = FakeBrowserWindow.created[0];
  let visible = true;
  let minimized = false;
  win.isVisible = () => visible;
  win.isMinimized = () => minimized;
  const fire = (event) => win.onHandlers.filter(([name]) => name === event).forEach(([, fn]) => fn());

  minimized = true; fire('minimize');
  minimized = false; fire('restore');
  visible = false; fire('hide');
  visible = true; fire('show');
  assert.deepEqual(seen, [false, true, false, true]);
});

// A-2: the env-only startup_animation kill switch reaches the page before its
// first paint (theme-bootstrap stamps it), not after the sky is mounted.
test('projects the startup_animation kill switch into the renderer query only when it is off', () => {
  const off = makeDeps({ getUiLanguage: () => 'en', env: { JENNY_ENABLE_STARTUP_ANIMATION: '0' } });
  assert.deepEqual(createMainWindowWithDeps(off.deps).loadOptions, {
    query: { jennyUiLanguage: 'en', jennyStartupAnimation: 'off' },
  });
  const on = makeDeps({ getUiLanguage: () => 'en', env: {} });
  assert.deepEqual(createMainWindowWithDeps(on.deps).loadOptions, { query: { jennyUiLanguage: 'en' } });
});

test('installs an application menu with no reload role before the window is created', () => {
  const order = [];
  const Menu = {
    buildFromTemplate: (template) => ({ template }),
    setApplicationMenu: (menu) => order.push(['menu', menu.template]),
  };
  const { deps } = makeDeps({
    Menu,
    isPackaged: true,
    platform: 'win32',
    setMainWindow: (w) => order.push(['window', w]),
  });
  createMainWindowWithDeps(deps);
  assert.equal(order[0][0], 'menu', 'menu installed before the window exists');
  const roles = JSON.stringify(order[0][1]);
  assert.equal(/reload/i.test(roles), false, `no reload accelerator in ${roles}`);
  assert.match(roles, /editMenu/);
});

// Real-app B4b: a renderer beforeunload that cancels the unload silently
// swallowed window close / reload and tripped the unresponsive shutdown. Main
// overrides any such cancel and logs it.
test('a prevented unload is logged and overridden so close/reload always proceed', () => {
  const { deps, calls } = makeDeps();
  const win = createMainWindowWithDeps(deps);

  const handler = win.webContents.onHandlers.find(([name]) => name === 'will-prevent-unload');
  assert.ok(handler, 'will-prevent-unload is handled');
  let prevented = 0;
  handler[1]({ preventDefault: () => { prevented += 1; } });

  assert.equal(prevented, 1, 'preventDefault here means "ignore beforeunload and unload"');
  assert.ok(calls.log.some(([level, event]) => level === 'WARN' && event === 'window.unload_prevented'));
});
