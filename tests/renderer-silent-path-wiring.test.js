/**
 * EH-W10 gate: silent-path intake wiring. The route behavior (row 5
 * settings-refresh warning toast, row 6 offline/health-poll error-center
 * only) is table-tested in tests/renderer-error-intake.test.js; these
 * checks pin the catch-site wiring — each silent path reports with the
 * right origin and dedupe key while keeping its appendClientLog WARN.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const { loadRendererApp } = require('./helpers/renderer-shell-harness');

function readSource(relativePath) {
  return fs.readFileSync(path.join(__dirname, '..', relativePath), 'utf8');
}

function bindShellSubscriptions(t, omitReport = false) {
  const { window } = new JSDOM('<!doctype html><body></body>');
  const subscriptions = {}, reports = [], logs = [], refreshes = [], toasts = [];
  const subscribe = (name) => (handler) => { subscriptions[name] = handler; return () => { delete subscriptions[name]; }; };
  window.jennyShell = {
    diagnostics: { logs: { onEntry: subscribe('logs') } },
    backend: { onStatus: subscribe('backend') },
    auth: { getState: async () => ({ authenticated: true }), onState: subscribe('auth') },
  };
  const context = {
    window, document: window.document, AbortController: window.AbortController,
    rendererChatEventTranscriptBindings: { createTranscriptEventBindings: () => ({ bindTranscriptEvents() {}, dispose() {} }) },
    rendererChatEventSettingsBindings: { createSettingsEventBindings: () => ({ bindSettingsEvents() {} }) },
    rendererChatEventInteractiveBindings: { bindInteractiveComposerEvents() {} },
    rendererChatBackendRecoveryUtils: { recoverInflightSendsForUnusableBackend() {} },
    rendererAsyncFence: require('../renderer/shared/async-fence'),
    rendererEnterKeydownUtils: require('../renderer/chat/renderer-enter-keydown-utils'),
    rendererChatCtrlWheelGate: require('../renderer/chat/renderer-chat-ctrl-wheel-gate'),
  };
  context.rendererChatWayfinderUtils = require('../renderer/chat/renderer-chat-wayfinder-utils');
  // renderer-chat-event-utils.js resolves its split siblings from the same browser-shaped context.
  for (const sibling of ['renderer-chat-tool-row-toggles.js', 'renderer-chat-shell-subscriptions.js']) {
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'renderer', 'chat', sibling), 'utf8'), context);
  }
  vm.runInNewContext(readSource('renderer/chat/renderer-chat-event-utils.js'), context);
  const callbacks = new Proxy({
    reportError: omitReport ? null : (...args) => reports.push(args),
    appendClientLog: (...args) => logs.push(args),
    showToastMessage: (...args) => toasts.push(args),
    refreshApprovedMemories: async (options) => { refreshes.push(options); throw new Error('memory refresh rejected'); },
  }, { get: (target, key) => key in target ? target[key] : () => {} });
  const bindings = context.rendererChatEventUtils.createChatEventBindings({
    state: { ui: { activeView: 'chat' } }, constants: { TOAST_SOURCE: { memory: 'memory' }, ACTIVITY_SCOPE: {} },
    callbacks, controllers: {}, dom: {},
  });
  t.after(() => { bindings.dispose(); window.close(); });
  bindings.bind();
  return { subscriptions, reports, logs, refreshes, toasts };
}

async function assertMemoryRefreshReports(t, omitReport = false, eventName = 'backend') {
  const { subscriptions, reports, logs, refreshes } = bindShellSubscriptions(t, omitReport);
  for (const [event, payload, warnEvent] of [
    ['backend', { phase: 'ready' }, 'chat.refresh_memories_failed'],
    ['auth', { authenticated: true }, 'chat.auth_refresh_memories_failed'],
  ]) {
    if (event !== eventName) continue;
    reports.length = 0; logs.length = 0; refreshes.length = 0;
    await subscriptions[event](payload);
    // VM-created objects have a different prototype; compare their wire values.
    assert.deepEqual(JSON.parse(JSON.stringify(refreshes)), [{ force: true }]);
    assert.deepEqual(JSON.parse(JSON.stringify(logs.filter(([level]) => level === 'WARN'))), [
      ['WARN', warnEvent, { message: 'memory refresh rejected' }],
    ]);
    assert.deepEqual(JSON.parse(JSON.stringify(reports)), [[{
      message: 'Approved memories could not be refreshed.',
      options: { source: 'memory', dedupeKey: 'settings-refresh:memories' },
    }, { origin: 'settings-refresh' }]], `${event} refresh failure must reach error intake`);
  }
}

test('settings-refresh failures report with origin settings-refresh and keep their WARN logs', async (t) => {
  for (const event of ['backend', 'auth']) {
    await t.test(event, async (st) => {
      await assertMemoryRefreshReports(st, false, event);
      await assert.rejects(() => assertMemoryRefreshReports(st, true, event), {
        code: 'ERR_ASSERTION', message: new RegExp(`${event} refresh failure must reach error intake`),
      });
    });
  }
});

/**
 * Drives the real lifecycle controller (which composes the home-view hydrator and
 * the bootstrap navigation) with recording callbacks. The catch sites live in
 * renderer-home-view-hydrate.js and renderer-lifecycle-navigation.js; the reportError
 * forward lives in renderer-lifecycle-utils.js, so all three are exercised here.
 */
function createLifecycleHarness(t, callbacks) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  const previous = { window: global.window, document: global.document, jennyShell: global.jennyShell };
  global.window = dom.window;
  global.document = dom.window.document;
  global.jennyShell = {
    backend: { getStatus: async () => ({ phase: 'ready' }) },
    auth: { getState: async () => ({ authenticated: false }) },
    system: { getStats: async () => ({}) },
  };
  dom.window.jennyShell = global.jennyShell;
  const modulePath = require.resolve('../renderer/shell/renderer-lifecycle-utils');
  delete require.cache[modulePath];
  const { createLifecycleController } = require('../renderer/shell/renderer-lifecycle-utils');
  const state = {
    ui: { activeView: 'chat', activeSettingsSection: 'models' }, logs: [], sessions: [], runtimeDraft: {},
    features: { featureFlags: {} }, backend: {}, auth: {},
  };
  const element = () => dom.window.document.createElement('div');
  const controller = createLifecycleController({
    state,
    constants: { APPEARANCE_STORAGE_KEY: 'appearance', TOAST_SOURCE: {}, INTERACTIVE_SEQUENCE_IDLE: 'idle' },
    dom: { chatInput: element(), composerAttachMenu: element(), composerAttachShortcut: element() },
    callbacks,
    controllers: {},
  });
  t.after(() => {
    controller.disposeLifecycleController();
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete global[name];
      else global[name] = value;
    }
    dom.window.close();
  });
  return { controller, state };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 20));
const warnEvents = (state) => state.logs.filter((entry) => entry.level === 'WARN').map((entry) => entry.event);

test('home activation refresh failures report with origin offline-refresh and keep their WARN logs', async (t) => {
  const reports = [];
  const h = createLifecycleHarness(t, {
    reportError: (...args) => reports.push(args),
    refreshCompanionState: async () => { throw new Error('companion down'); },
    refreshOfflineState: async () => { throw new Error('offline down'); },
    refreshAwayDigest: async () => null,
  });
  h.controller.setActiveView('home');
  await flush();

  const byKey = Object.fromEntries(reports.map(([input, context]) => [input.dedupeKey, { context, message: input.message }]));
  assert.deepEqual(Object.keys(byKey).sort(), ['offline-refresh:companion', 'offline-refresh:offline']);
  assert.equal(reports.length, 2, 'one report per failed refresh');
  assert.equal(byKey['offline-refresh:companion'].message, 'Companion state could not be refreshed.');
  assert.equal(byKey['offline-refresh:offline'].message, 'Offline readiness could not be refreshed.');
  for (const { context } of Object.values(byKey)) assert.equal(context.origin, 'offline-refresh');
  const warns = warnEvents(h.state);
  assert.ok(warns.includes('home.refresh_companion_failed'), 'companion WARN kept');
  assert.ok(warns.includes('home.refresh_offline_failed'), 'offline WARN kept');
});

test('bootstrap offline refresh failure reports with origin offline-refresh and keeps its WARN log', async (t) => {
  const reports = [];
  const h = createLifecycleHarness(t, {
    reportError: (...args) => reports.push(args),
    refreshOfflineState: async () => { throw new Error('offline down'); },
  });
  await h.controller.bootstrap();
  await flush();

  assert.equal(reports.length, 1);
  assert.equal(reports[0][0].dedupeKey, 'offline-refresh:offline');
  assert.equal(reports[0][0].message, 'Offline readiness could not be refreshed.');
  assert.equal(reports[0][1].origin, 'offline-refresh');
  assert.ok(warnEvents(h.state).includes('offline.bootstrap_failed'), 'bootstrap WARN kept');
});

test('health pill controller is wired with the flag-gated intake route', async (t) => {
  let pillDeps = null;
  const routed = [];
  const app = await loadRendererApp({
    windowGlobals: {
      rendererHealthPillUtils: {
        createHealthPillController(deps) {
          pillDeps = deps;
          return { dispose() {}, refresh: async () => null };
        },
      },
      rendererErrorIntakeControllerUtils: {
        createErrorIntakeController: () => ({ reportErrorWhenActive: (...args) => { routed.push(args); return null; } }),
      },
    },
  });
  t.after(() => app.dispose());

  assert.equal(typeof pillDeps?.reportError, 'function', 'the health pill is handed a reportError');
  pillDeps.reportError({ message: 'probe' }, { origin: 'health-pill' });
  assert.deepEqual(JSON.parse(JSON.stringify(routed)), [[{ message: 'probe' }, { origin: 'health-pill' }]]);
});

test('a chat that could not be written to disk says so once; other stores stay in the log', (t) => {
  const { subscriptions, toasts } = bindShellSubscriptions(t);
  const fail = (filePath) => subscriptions.logs({ level: 'ERROR', event: 'store.debounced_write_failed', details: { filePath, errorCode: 'EPERM' } });
  fail('[redacted:path]\\usage-history.json');
  assert.equal(toasts.length, 0);
  fail('[redacted:path]\\sessions\\sess_1.json');
  assert.equal(toasts.length, 1);
  assert.match(toasts[0][1].title, /could not save a chat/);
  assert.equal(toasts[0][1].sticky, true);
  assert.equal(toasts[0][1].dedupeKey, 'chat-save-failed', 'the session file and the index failing together are one toast');
});
