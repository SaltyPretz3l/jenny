'use strict';
// new-test-file: the row 236 W1.2 feature script manifests and their loader are a new surface.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM, VirtualConsole } = require('jsdom');
const manifest = require('../renderer/shell/renderer-feature-script-manifest');
const { isFirstRunFlowDue } = require('../renderer/features/renderer-setup-controller');
const { normalizeSetupPayload } = require('../renderer/services/renderer-setup-service');

const ROOT = path.resolve(__dirname, '..');
// The relative order these scripts had as boot <script> tags in index.html before the move (8cc3b5884:index.html for
// Setup and Dashboard, cc7fdf340:index.html for the background effects and the Tune drawer), embedded so the check
// runs in a shallow clone too.
const PRE_MOVE_ORDER = Object.freeze([
  'renderer/features/renderer-dashboard-registry.js',
  'renderer/features/renderer-dashboard-calendar-form.js',
  'renderer/features/renderer-dashboard-calendar-month.js',
  'renderer/features/renderer-dashboard-calendar-toolbar.js',
  'renderer/features/renderer-dashboard-calendar-rail.js',
  'renderer/features/renderer-dashboard-calendar.js',
  'renderer/features/renderer-dashboard-scratchpad-menu.js',
  'renderer/features/renderer-dashboard-widgets-scratchpad.js',
  'renderer/features/renderer-dashboard-loops.js',
  'renderer/features/renderer-dashboard-widget-usage-stats.js',
  'renderer/features/renderer-dashboard-daybook.js',
  'renderer/features/renderer-dashboard-page-menu.js',
  'renderer/features/renderer-dashboard-manager.js',
  'renderer/features/setup-scenes/scene-help.js',
  'renderer/features/setup-scenes/scene-factory-reset.js',
  'renderer/features/setup-scenes/ollama-setup-model.js',
  'renderer/features/setup-scenes/first-run-route-ollama.js',
  'renderer/features/setup-scenes/first-run-route-builtin.js',
  'renderer/features/setup-scenes/first-run-route-server.js',
  'renderer/features/setup-scenes/first-run-sandbox-row.js',
  'renderer/features/setup-scenes/scene-first-run-sheet.js',
  'renderer/shell/renderer-model-tuning-ninfer.js',
  'renderer/shell/renderer-model-tuning-drawer-view.js',
  'renderer/shell/renderer-model-tuning-drawer-apply.js',
  'renderer/shell/renderer-model-tuning-drawer.js',
  'renderer/shell/renderer-surface-effect-runtime.js',
  'renderer/shell/renderer-reactive-grid-core.js',
  'renderer/shell/renderer-reactive-grid-utils.js',
  'renderer/shell/renderer-playlist-scroll-core.js',
  'renderer/shell/renderer-playlist-scroll-utils.js',
  'renderer/shell/renderer-atomic-burst-core.js',
  'renderer/shell/renderer-atomic-burst-utils.js',
  'renderer/shell/renderer-circuit-trace-core.js',
  'renderer/shell/renderer-circuit-trace-layout.js',
  'renderer/shell/renderer-circuit-trace-board.js',
  'renderer/shell/renderer-circuit-trace-gestures.js',
  'renderer/shell/renderer-circuit-trace-utils.js',
  'renderer/shell/renderer-context-weave-core.js',
  'renderer/shell/renderer-context-weave-utils.js',
  'renderer/shell/renderer-aurora-ridge-core.js',
  'renderer/shell/renderer-aurora-ridge-utils.js',
  'renderer/shell/renderer-surface-effect-preview.js',
]);
const GROUPS = ['setup', 'dashboard', 'surfaceEffects', 'modelTuning'];
// Scripts split out of an older boot script after the move (row 236 W2.3), each listed directly before the
// script it was split from, so that script's position in the old index.html still orders the group.
const SPLIT_PARTS = {
  'renderer/features/renderer-dashboard-widgets-scratchpad-markup.js': 'renderer/features/renderer-dashboard-widgets-scratchpad.js',
  'renderer/features/renderer-dashboard-widgets-scratchpad-status.js': 'renderer/features/renderer-dashboard-widgets-scratchpad.js',
  'renderer/features/renderer-dashboard-widgets-scratchpad-menus.js': 'renderer/features/renderer-dashboard-widgets-scratchpad.js',
  'renderer/features/renderer-dashboard-widgets-scratchpad-events.js': 'renderer/features/renderer-dashboard-widgets-scratchpad.js',
  'renderer/features/renderer-dashboard-manager-state.js': 'renderer/features/renderer-dashboard-manager.js',
  'renderer/features/renderer-dashboard-manager-chat.js': 'renderer/features/renderer-dashboard-manager.js',
  'renderer/features/renderer-dashboard-manager-layout.js': 'renderer/features/renderer-dashboard-manager.js',
  'renderer/features/renderer-dashboard-manager-widgets.js': 'renderer/features/renderer-dashboard-manager.js',
  'renderer/features/setup-scenes/first-run-model-ranking.js': 'renderer/features/setup-scenes/ollama-setup-model.js',
  'renderer/features/setup-scenes/first-run-route-builtin-helpers.js': 'renderer/features/setup-scenes/first-run-route-builtin.js',
};

function fakeWindow({ fail = '', hold = false } = {}) {
  const requests = [];
  let failure = fail;
  let release;
  const gate = hold ? new Promise((resolve) => { release = resolve; }) : Promise.resolve();
  const owners = new Map(GROUPS.flatMap((group) => manifest[group]));
  const windowRef = {
    scriptLoaderUtils: {
      ensureScript({ src, isReady }) {
        requests.push(src);
        return gate.then(() => {
          if (src === failure) return false;
          windowRef[owners.get(src)] = { createScene() { return { mounted: true }; } };
          return isReady();
        });
      },
    },
  };
  return { windowRef, requests, release: () => release(), retry() { failure = ''; } };
}

// A window with every boot <script> of index.html run in document order (a script that throws is skipped, as in the
// app), so a manifest script loads against the globals it finds at first use.
function bootedWindow(bootSources) {
  const { window } = new JSDOM('<!doctype html><body></body>', { runScripts: 'outside-only', url: 'http://localhost/', virtualConsole: new VirtualConsole() });
  for (const src of bootSources) {
    const file = path.join(ROOT, src);
    if (!fs.existsSync(file)) continue;
    try { window.eval(fs.readFileSync(file, 'utf8')); } catch (_error) { /* a failing boot script is not what this test is about */ }
  }
  return window;
}

test('every manifest path exists, none is still a boot <script> tag, and each defines the global it names', (t) => {
  const { document } = new JSDOM(fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8')).window;
  const bootSources = [...document.querySelectorAll('script[src]')].map((script) => script.getAttribute('src'));
  const boot = new Set(bootSources);
  const booted = bootedWindow(bootSources);
  t.after(() => booted.close());
  for (const group of GROUPS) {
    assert.ok(manifest[group].length > 0, `${group} lists its scripts`);
    for (const [src, name] of manifest[group]) {
      assert.ok(fs.existsSync(path.join(ROOT, src)), `${src} exists`);
      assert.equal(boot.has(src), false, `${src} loads on first use, not from index.html`);
      assert.match(name, /^[A-Za-z]+$/, `${src} names the global it defines`);
      assert.equal(booted[name], undefined, `${name} is not defined before ${src} loads`);
      booted.eval(fs.readFileSync(path.join(ROOT, src), 'utf8'));
      assert.ok(booted[name] && ['object', 'function'].includes(typeof booted[name]), `${src} defines ${name}`);
    }
  }
  assert.ok(boot.has('renderer/shell/renderer-feature-script-manifest.js'), 'the manifest itself loads at boot');
});

test('each group keeps the relative order its scripts had in index.html before the move', () => {
  const before = PRE_MOVE_ORDER;
  const listed = new Set(GROUPS.flatMap((group) => manifest[group].map(([src]) => src)));
  for (const [part, parent] of Object.entries(SPLIT_PARTS)) {
    assert.ok(listed.has(part), `${part} is still listed (drop it from SPLIT_PARTS when it leaves the manifest)`);
    assert.ok(before.includes(parent), `${parent} was a boot tag before the move`);
  }
  for (const group of GROUPS) {
    const sources = manifest[group].map(([src]) => src);
    sources.forEach((src, index) => {
      const parent = SPLIT_PARTS[src];
      if (!parent) return;
      const parentIndex = sources.indexOf(parent);
      assert.ok(parentIndex > index, `${group}: ${src} is listed before ${parent}`);
      assert.ok(sources.slice(index, parentIndex).every((between) => SPLIT_PARTS[between] === parent),
        `${group}: only parts of ${parent} sit between ${src} and it`);
    });
    const positions = sources.map((src) => before.indexOf(SPLIT_PARTS[src] || src));
    assert.ok(positions.every((index) => index >= 0), `${group}: every script was a boot tag before, or is a part of one`);
    assert.deepEqual([...positions].sort((a, b) => a - b), positions, `${group}: index.html order is preserved`);
  }
});

test('a second caller during a load awaits the same promise and each script is requested once', async () => {
  const { windowRef, requests, release } = fakeWindow({ hold: true });
  const loader = manifest.createFeatureScriptLoader({ windowRef });
  const first = loader.ensureGroup('dashboard');
  const second = loader.ensureGroup('dashboard');
  assert.equal(first, second);
  assert.equal(loader.isGroupLoaded('dashboard'), false);
  release();
  assert.equal(await first, true);
  assert.equal(loader.isGroupLoaded('dashboard'), true);
  assert.deepEqual(requests, manifest.dashboard.map(([src]) => src));
  assert.equal(await loader.ensureGroup('dashboard'), true);
  assert.equal(requests.length, manifest.dashboard.length, 'a loaded group requests nothing more');
});

test('a failed load rejects once, logs, and clears the single flight so a retry loads the group', async () => {
  const failing = manifest.setup[3][0];
  const { windowRef, requests, retry } = fakeWindow({ fail: failing });
  const logs = [];
  const loader = manifest.createFeatureScriptLoader({ windowRef, appendClientLog: (...args) => logs.push(args) });
  await assert.rejects(loader.ensureGroup('setup'), /setup/);
  assert.deepEqual(logs, [['WARN', 'renderer.feature_scripts_load_failed', { group: 'setup', src: failing }]]);
  assert.equal(loader.isGroupLoaded('setup'), false);
  retry();
  requests.length = 0;
  assert.equal(await loader.ensureGroup('setup'), true);
  assert.deepEqual(requests, manifest.setup.map(([src]) => src), 'the retry re-requests the group');
  assert.equal(logs.length, 1);
});

function loadComposition(windowRef, registryApi) {
  const captured = {};
  windowRef.rendererFeatureScriptManifest = manifest;
  windowRef.rendererSetupService = { normalizeSetupPayload };
  windowRef.rendererShellServiceRegistryUtils = {
    createShellServiceRegistry(deps) { captured.deps = deps; return registryApi(deps); },
  };
  const file = path.join(ROOT, 'renderer/app/renderer-app-shell-services-composition.js');
  vm.runInContext(fs.readFileSync(file, 'utf8'), vm.createContext({ window: windowRef }), { filename: file });
  return captured;
}

function setupHarness(backend) {
  const fake = fakeWindow();
  const events = [];
  const state = { backend, setup: { loaded: false }, ui: {} };
  const sceneNames = manifest.setup.map(([, name]) => name);
  fake.windowRef.rendererSetupController = {
    isFirstRunFlowDue,
    createSetupController(deps) {
      const opened = (name) => {
        const scene = deps.modules.scenes[name]?.({});
        events.push(['open', name, Boolean(scene)]);
        return scene || null;
      };
      return {
        async init() {
          events.push(['init', sceneNames.every((name) => Boolean(fake.windowRef[name]))]);
          state.setup = { loaded: true, ...state.nextSetup };
        },
        openTile: opened,
        resumeSetup() { return opened('firstRunSheet'); },
        applyBackendStatus() { events.push(['status']); return state.setup; },
        bind() { fake.windowRef.jennySetupResume = this.resumeSetup; },
        dispose() {},
      };
    },
  };
  let controller = null;
  const ensure = (deps) => {
    controller ??= deps.modules.setupControllerUtils.createSetupController({ modules: { scenes: {} } });
    return controller;
  };
  const captured = loadComposition(fake.windowRef, (deps) => ({
    initSetupControllerSafe: () => ensure(deps).init(),
    openSetupTileSafe: (name) => ensure(deps).openTile(name),
    applySetupBackendStatusSafe: (payload) => ensure(deps).applyBackendStatus(payload),
  }));
  const api = fake.windowRef.rendererAppShellServicesComposition.createShellServicesComposition({
    window: fake.windowRef, state, appendClientLog: (...args) => events.push(['log', ...args]),
  });
  return { ...fake, events, state, api, captured };
}

const setupSources = manifest.setup.map(([src]) => src);

test('a returning launch never requests the Setup group; the first Setup open loads it first', async () => {
  const harness = setupHarness({ setup_complete: true, setup_state: { acknowledged_version: '1', first_run_completed: true } });
  harness.state.nextSetup = { setupComplete: true, firstRunCompleted: true, acknowledgedVersion: '1' };
  await harness.api.initSetupControllerSafe();
  assert.deepEqual(harness.requests.filter((src) => setupSources.includes(src)), [], 'no Setup script at boot');
  assert.deepEqual(harness.events, [['init', false]]);
  const scene = await harness.api.openSetupTileSafe('help');
  assert.deepEqual(harness.requests, setupSources, 'the first open loads the group');
  assert.deepEqual(scene, { mounted: true });
  assert.deepEqual(harness.events.at(-1), ['open', 'help', true]);
});

test('first run loads the Setup group before the controller initializes', async () => {
  const harness = setupHarness({ setup_complete: false, setup_state: { acknowledged_version: '' } });
  harness.state.nextSetup = { setupComplete: false, firstRunCompleted: false, acknowledgedVersion: '' };
  await harness.api.initSetupControllerSafe();
  assert.deepEqual(harness.requests, setupSources);
  assert.deepEqual(harness.events, [['init', true]], 'init ran with every scene present');
});

test('a stale disclosure in the boot status counts as due and loads the group first', async () => {
  const harness = setupHarness({ setup_complete: true, setup_state: { acknowledged_version: '0', first_run_completed: true } });
  harness.state.nextSetup = { setupComplete: true, firstRunCompleted: true, acknowledgedVersion: '1' };
  await harness.api.initSetupControllerSafe();
  assert.deepEqual(harness.requests, setupSources);
  assert.deepEqual(harness.events, [['init', true]]);
});

// A pushed backend status (backend.onStatus) carries no setup_state and replaces state.backend before the first check.
test('a boot status without setup state decides when the fetched state arrives: a returning launch loads nothing', async () => {
  const harness = setupHarness({ phase: 'ready' });
  harness.state.nextSetup = { setupComplete: true, firstRunCompleted: true, acknowledgedVersion: '1' };
  await harness.api.initSetupControllerSafe();
  assert.deepEqual(harness.requests.filter((src) => setupSources.includes(src)), [], 'no Setup script at boot');
  assert.deepEqual(harness.events, [['init', false]]);
});

test('a boot status without setup state still loads the group and opens Setup on a first run', async () => {
  const harness = setupHarness({ phase: 'ready' });
  harness.state.nextSetup = { setupComplete: false, firstRunCompleted: false, acknowledgedVersion: '' };
  await harness.api.initSetupControllerSafe();
  assert.deepEqual(harness.requests, setupSources);
  assert.deepEqual(harness.events.at(-1), ['init', true], 'the init that opens the flow ran with every scene present');
  assert.equal(harness.events.some((event) => event[0] === 'log'), false, 'no missing-scene log');
});

test('a later status without setup state loads nothing; one that says a flow is due loads the group first', async () => {
  const harness = setupHarness({ phase: 'ready' });
  harness.state.nextSetup = { setupComplete: true, firstRunCompleted: true, acknowledgedVersion: '1' };
  await harness.api.initSetupControllerSafe();
  harness.api.applySetupBackendStatusSafe({ phase: 'ready' });
  assert.deepEqual(harness.requests, [], 'a status with no setup state is not a due flow');
  const statusCalls = () => harness.events.filter((event) => event[0] === 'status').length;
  assert.equal(statusCalls(), 1, 'it reaches the controller at once');
  harness.state.setup = { loaded: false };
  harness.api.applySetupBackendStatusSafe({ setup_state: { acknowledged_version: '' } });
  assert.equal(statusCalls(), 1, 'the controller waits for the scenes');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(harness.requests, setupSources);
  assert.equal(statusCalls(), 2);
});

function dashboardHarness({ fail = '' } = {}) {
  const fake = fakeWindow({ fail, hold: true });
  const daybook = { style: { visibility: '' } };
  const renders = [];
  let companionRefreshes = 0;
  loadComposition(fake.windowRef, (deps) => ({
    renderDashboardSafe: () => {
      const manager = deps.modules.dashboardUtils.createDashboardManager?.({}) || null;
      renders.push([Boolean(manager), daybook.style.visibility]);
      return manager;
    },
    refreshCompanionStateSafe: async () => { companionRefreshes += 1; return 'companion'; },
  }));
  fake.windowRef.rendererDashboardUtils = undefined;
  const ownerOfManager = manifest.dashboard.at(-1)[1];
  const logs = [];
  const api = fake.windowRef.rendererAppShellServicesComposition.createShellServicesComposition({
    window: fake.windowRef, state: {}, appendClientLog: (...args) => logs.push(args),
    document: { getElementById: (id) => (id === 'homeDaybook' ? daybook : null) },
  });
  fake.windowRef.scriptLoaderUtils.ensureScript = ((ensure) => (options) => ensure(options).then((ok) => {
    if (options.src === manifest.dashboard.at(-1)[0] && ok) fake.windowRef[ownerOfManager] = { createDashboardManager: () => ({ render() {} }) };
    return ok;
  }))(fake.windowRef.scriptLoaderUtils.ensureScript);
  return { ...fake, api, daybook, renders, logs, get companionRefreshes() { return companionRefreshes; } };
}

test('Home holds its daybook hidden until the Dashboard group loads, and companion refresh waits for it', async () => {
  const harness = dashboardHarness();
  assert.equal(harness.api.renderDashboardSafe(), null);
  assert.equal(harness.daybook.style.visibility, 'hidden');
  const refreshed = harness.api.refreshCompanionStateSafe();
  let settled = false;
  refreshed.then(() => { settled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, 'the companion refresh waits for the in-flight Dashboard load');
  harness.release();
  assert.equal(await refreshed, 'companion');
  assert.deepEqual(harness.renders, [[true, 'hidden']], 'the dashboard renders once loaded, before the reveal');
  assert.equal(harness.daybook.style.visibility, '');
  assert.equal(harness.api.renderDashboardSafe().render instanceof Function, true, 'loaded: renders synchronously');
});

test('a failed Dashboard load logs, still renders and reveals Home, and the next open retries', async () => {
  const harness = dashboardHarness({ fail: manifest.dashboard[2][0] });
  harness.api.renderDashboardSafe();
  harness.release();
  await harness.api.refreshCompanionStateSafe();
  assert.deepEqual(harness.renders, [[false, 'hidden']]);
  assert.equal(harness.daybook.style.visibility, '');
  assert.equal(harness.logs[0][1], 'renderer.feature_scripts_load_failed');
  harness.retry();
  harness.requests.length = 0;
  harness.api.renderDashboardSafe();
  await harness.api.refreshCompanionStateSafe();
  assert.deepEqual(harness.requests, manifest.dashboard.map(([src]) => src));
  assert.deepEqual(harness.renders.at(-1), [true, 'hidden']);
});
