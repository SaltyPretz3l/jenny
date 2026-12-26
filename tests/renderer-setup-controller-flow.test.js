/**
 * Setup controller tests split from tests/renderer-setup.test.js at the
 * file-size ceiling: Escape routing/fallback in the scene modal and the first-run
 * sheet's resume/start through the controller. Controller lifecycle, tiles, and
 * scene-service tests stay in the sibling file; the sheet's own behaviour lives
 * in tests/renderer-setup-first-run-sheet.test.js.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { normalizeSetupPayload } = require('../renderer/services/renderer-setup-service');
const { createSetupController } = require('../renderer/features/renderer-setup-controller');
const rendererSetupSceneUtils = require('../renderer/features/setup-scenes/scene-utils');
const { renderSetupSettingsRow } = require('../renderer/shell/renderer-settings-core-renderers');
const inventoryActionButton = require('../renderer/inventory/action-button');
const inventoryStepModal = require('../renderer/inventory/step-modal');

function makeBackendPayload(overrides = {}) {
  return {
    setup_complete: false,
    setup_state: {
      acknowledged_version: '1',
      seen: false,
      dismissed: false,
      setup_complete: false,
      completed_at: '',
      updated_at: '2026-05-07T12:00:00.000Z',
      steps: {
        workspace_root: 'pending',
        local_model: 'pending',
        endpoint: 'pending',
        personality: 'pending',
        skills: 'pending',
      },
      readiness: {},
      tools_workspace_root_configured: false,
      mcp_tools_discovered: false,
      assistant_identity: { agentName: 'Jenny', profile: 'balanced', customText: '', updatedAt: '' },
      ...(overrides.setup_state || {}),
    },
    ...overrides,
  };
}

test('Escape routes to the mounted scene modal action, cancel first, and unbinds on close', () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="homeSetupModalRoot"></div></body></html>');
  const { document } = dom.window;
  const modalRoot = document.getElementById('homeSetupModalRoot');
  const clicks = [];
  const sceneFactory = () => ({
    mount(rootEl) {
      rootEl.innerHTML = '<button data-step-modal-action="cancel">Cancel</button>'
        + '<button data-step-modal-action="skip">Skip for now</button>';
      rootEl.querySelector('[data-step-modal-action="cancel"]')
        .addEventListener('click', () => clicks.push('cancel'));
      rootEl.querySelector('[data-step-modal-action="skip"]')
        .addEventListener('click', () => clicks.push('skip'));
    },
    dispose() {},
  });
  const controller = createSetupController({
    state: { setup: { steps: {} } },
    documentRef: document,
    setupService: { async getState() { return null; }, subscribePullProgress() { return () => {}; } },
    dom: { homeSetupModalRoot: modalRoot },
    modules: { stepModal: inventoryStepModal, scenes: { help: sceneFactory } },
    callbacks: {
      appendClientLog: () => {},
      showShellErrorToast: () => {},
      showToastMessage: () => {},
      setActiveView: () => {},
    },
  });

  controller.openScene('help');
  document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.deepEqual(clicks, ['cancel'], 'Escape must click the highest-priority action (cancel over skip)');

  controller.closeModal();
  document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.deepEqual(clicks, ['cancel'], 'Escape is inert once the scene is closed');

  controller.dispose();
  dom.window.close();
});

test('an accepted first run with partial progress opens the sheet\'s model choice', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="homeSetupModalRoot"></div></body></html>');
  const { document } = dom.window;

  const mounted = [];
  const sceneFactory = (name) => () => ({ mount() { mounted.push(name); }, dispose() {} });
  const fakeService = {
    // localModel already done from a previous partial run; first-run incomplete.
    async getState() {
      return normalizeSetupPayload(makeBackendPayload({
        setup_state: { acknowledged_version: '1', steps: { local_model: 'done' } },
      }));
    },
    async updateState() { return null; },
    subscribePullProgress() { return () => {}; },
  };

  const controller = createSetupController({
    state: {},
    documentRef: document,
    setupService: fakeService,
    dom: { homeSetupModalRoot: document.getElementById('homeSetupModalRoot') },
    modules: {
      scenes: { firstRunSheet: sceneFactory('firstRunSheet') },
    },
    callbacks: {
      appendClientLog: () => {},
      showShellErrorToast: () => {},
      showToastMessage: () => {},
      setActiveView: () => {},
    },
  });
  await controller.init();

  assert.deepEqual(mounted, ['firstRunSheet']);

  controller.dispose();
  dom.window.close();
});

test('an accepted first run with no recorded progress also opens the sheet\'s model choice', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="homeSetupModalRoot"></div></body></html>');
  const { document } = dom.window;

  const mounted = [];
  const sceneFactory = (name) => () => ({ mount() { mounted.push(name); }, dispose() {} });
  const fakeService = {
    async getState() { return normalizeSetupPayload(makeBackendPayload()); },
    async updateState() { return null; },
    subscribePullProgress() { return () => {}; },
  };

  const controller = createSetupController({
    state: {},
    documentRef: document,
    setupService: fakeService,
    dom: { homeSetupModalRoot: document.getElementById('homeSetupModalRoot') },
    modules: {
      scenes: { firstRunSheet: sceneFactory('firstRunSheet') },
    },
    callbacks: {
      appendClientLog: () => {},
      showShellErrorToast: () => {},
      showToastMessage: () => {},
      setActiveView: () => {},
    },
  });
  await controller.init();

  assert.deepEqual(mounted, ['firstRunSheet']);

  controller.dispose();
  dom.window.close();
});

// --- UIUX-005: renderSetupSettingsRow renders from health, not the raw boolean ---

test('renderSetupSettingsRow shows "Setup complete" only when health is complete', () => {
  const dom = new JSDOM('<!doctype html><div id="summary"></div><div id="actions"></div>');
  const summary = dom.window.document.getElementById('summary');
  const actions = dom.window.document.getElementById('actions');

  renderSetupSettingsRow({
    setupSnapshot: {
      loaded: true,
      setupComplete: true, // stale/buggy-path true, but steps say otherwise
      steps: { workspaceRoot: 'pending', localModel: 'pending', endpoint: 'pending', personality: 'pending', skills: 'pending' },
    },
    setupSettingsSummary: summary,
    setupSettingsActions: actions,
    sceneUtils: rendererSetupSceneUtils,
    actionButton: inventoryActionButton,
  });

  assert.doesNotMatch(summary.textContent, /Setup complete/, 'must not claim completion when required steps are unresolved');
  assert.equal(summary.textContent, 'No model is set up yet.');
  assert.match(actions.innerHTML, /Resume setup/);
  assert.doesNotMatch(actions.innerHTML, /Open setup/);
});

test('renderSetupSettingsRow says a model is set up and offers Open setup once health truly is complete', () => {
  const dom = new JSDOM('<!doctype html><div id="summary"></div><div id="actions"></div>');
  const summary = dom.window.document.getElementById('summary');
  const actions = dom.window.document.getElementById('actions');

  renderSetupSettingsRow({
    setupSnapshot: {
      loaded: true,
      setupComplete: true,
      steps: { workspaceRoot: 'done', localModel: 'done', endpoint: 'done', personality: 'done', skills: 'skipped' },
    },
    setupSettingsSummary: summary,
    setupSettingsActions: actions,
    sceneUtils: rendererSetupSceneUtils,
    actionButton: inventoryActionButton,
  });

  assert.equal(summary.textContent, 'A model is set up. Open setup to change where replies come from.');
  assert.match(actions.innerHTML, /Open setup/);

  // Gate 2026-12-23: it said "A model is set up" beside "No active model".
  renderSetupSettingsRow({
    setupSnapshot: { loaded: true, setupComplete: true, steps: { localModel: 'done', endpoint: 'done' } }, hasModel: false,
    setupSettingsSummary: summary, setupSettingsActions: actions, sceneUtils: rendererSetupSceneUtils, actionButton: inventoryActionButton,
  });
  assert.equal(summary.textContent, 'No model is chosen yet. Open setup to choose one.');
});

// --- Row 191: controller.resumeSetup() opens the sheet's model choice ---

test('resumeSetup opens the sheet regardless of which step is unresolved', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="homeSetupModalRoot"></div></body></html>');
  const { document } = dom.window;

  const mounted = [];
  const sceneFactory = (name) => () => ({ mount() { mounted.push(name); }, dispose() {} });
  const fakeService = {
    // workspaceRoot + localModel done; personality only 'skipped' (not 'done')
    // -- a Resume click must revisit it, unlike the relaunch-resume heuristic.
    async getState() {
      return normalizeSetupPayload(makeBackendPayload({
        setup_state: {
          acknowledged_version: '1',
          first_run_completed: true,
          steps: { workspace_root: 'done', local_model: 'done', personality: 'skipped' },
        },
      }));
    },
    async updateState() { return null; },
    subscribePullProgress() { return () => {}; },
  };

  const controller = createSetupController({
    state: {},
    documentRef: document,
    setupService: fakeService,
    dom: { homeSetupModalRoot: document.getElementById('homeSetupModalRoot') },
    modules: {
      scenes: { firstRunSheet: sceneFactory('firstRunSheet') },
    },
    callbacks: {
      appendClientLog: () => {},
      showShellErrorToast: () => {},
      showToastMessage: () => {},
      setActiveView: () => {},
    },
  });
  await controller.init(); // firstRunCompleted true -> nothing opens on its own
  assert.deepEqual(mounted, []);

  controller.resumeSetup();

  assert.deepEqual(mounted, ['firstRunSheet']);

  controller.dispose();
  dom.window.close();
});

test('resumeSetup is idempotent: calling it twice in a row keeps a single open sheet', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="homeSetupModalRoot"></div></body></html>');
  const { document } = dom.window;

  let mountCount = 0;
  let disposeCount = 0;
  const sceneFactory = () => () => ({ mount() { mountCount += 1; }, dispose() { disposeCount += 1; } });
  const fakeService = {
    async getState() {
      return normalizeSetupPayload(makeBackendPayload({
        setup_state: {
          acknowledged_version: '1',
          first_run_completed: true,
          steps: { workspace_root: 'done', local_model: 'done' },
        },
      }));
    },
    async updateState() { return null; },
    subscribePullProgress() { return () => {}; },
  };

  const controller = createSetupController({
    state: {},
    documentRef: document,
    setupService: fakeService,
    dom: { homeSetupModalRoot: document.getElementById('homeSetupModalRoot') },
    modules: {
      scenes: { firstRunSheet: sceneFactory() },
    },
    callbacks: {
      appendClientLog: () => {},
      showShellErrorToast: () => {},
      showToastMessage: () => {},
      setActiveView: () => {},
    },
  });
  await controller.init(); // firstRunCompleted true -> does not auto-start

  controller.resumeSetup();
  assert.equal(mountCount, 1, 'first resumeSetup call opens the sheet');

  controller.resumeSetup();
  assert.equal(mountCount, 1, 'a second resumeSetup call while the sheet is open must not remount it');
  assert.equal(disposeCount, 0, 'the open sheet must not be torn down by a redundant resume');

  controller.dispose();
  dom.window.close();
});

// --- LC-12: a failed firstRunCompleted save is reported, not swallowed ---

async function runFinishWith(updateState, { started = false, activeView = 'chat', views = [] } = {}) {
  const dom = new JSDOM('<!doctype html><html><body><div id="homeSetupModalRoot"></div></body></html>');
  const { document } = dom.window;
  let hubDeps = null;
  const errorToasts = [];
  const logs = [];
  const controller = createSetupController({
    state: { ui: { activeView } },
    documentRef: document,
    setupService: {
      async getState() { return normalizeSetupPayload(makeBackendPayload()); },
      updateState,
      subscribePullProgress() { return () => {}; },
    },
    dom: { homeSetupModalRoot: document.getElementById('homeSetupModalRoot') },
    modules: {
      scenes: { firstRunSheet: (deps) => { hubDeps = deps; return { mount() {}, dispose() {} }; } },
    },
    callbacks: {
      appendClientLog: (level, event) => logs.push(event),
      showShellErrorToast: (message, options) => errorToasts.push({ message, options }),
      showToastMessage: () => {},
      setActiveView: (view) => views.push(view),
    },
  });
  await controller.init();
  await hubDeps.finish({ started });
  controller.dispose();
  dom.window.close();
  return { errorToasts, logs };
}

test('Start chatting opens the chat when setup was reopened from Settings, and "later" stays put', async () => {
  const views = [];
  await runFinishWith(async () => null, { started: true, activeView: 'settings', views });
  assert.deepEqual(views, ['chat']);
  await runFinishWith(async () => null, { started: true, activeView: 'chat', views });
  await runFinishWith(async () => null, { started: false, activeView: 'settings', views });
  assert.deepEqual(views, ['chat']);
});

test('finishing setup shows one error toast when the firstRunCompleted save fails', async () => {
  const { errorToasts, logs } = await runFinishWith(async (patch) => {
    if (patch && patch.firstRunCompleted === true) throw new Error('disk full');
    return null;
  });

  assert.equal(errorToasts.length, 1);
  assert.equal(
    errorToasts[0].message,
    "Couldn't save your setup choice. Setup may open again the next time you start Jenny."
  );
  assert.equal(errorToasts[0].options.title, 'Setup Update Failed');
  assert.ok(logs.includes('setup.first_run_persist_failed'));
});

test('finishing setup shows no error toast when the firstRunCompleted save succeeds', async () => {
  const { errorToasts } = await runFinishWith(async () => null);

  assert.deepEqual(errorToasts, []);
});

test('row 261: the sheet\'s Review memory link closes the sheet before Settings opens, without accepting setup', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="homeSetupModalRoot"></div></body></html>');
  const { document } = dom.window;
  const events = [];
  const patches = [];
  let sheetDeps = null;
  const controller = createSetupController({
    state: {},
    documentRef: document,
    setupService: {
      async getState() { return normalizeSetupPayload(makeBackendPayload()); },
      async updateState(patch) { patches.push(patch); return null; },
      subscribePullProgress() { return () => {}; },
    },
    dom: { homeSetupModalRoot: document.getElementById('homeSetupModalRoot') },
    modules: { scenes: { firstRunSheet: (deps) => { sheetDeps = deps; return { mount() {}, dispose() { events.push('closed'); } }; } } },
    callbacks: {
      appendClientLog: () => {}, showShellErrorToast: () => {}, showToastMessage: () => {}, setActiveView: () => {},
      openMemory: () => events.push('memory'),
    },
  });
  dom.window.jennyShell = { commandSandbox: { getState: async () => ({ setupOffer: true }) } };
  await controller.init();
  assert.equal(sheetDeps.commandSandbox, dom.window.jennyShell.commandSandbox, 'the sheet can offer the Docker sandbox');
  sheetDeps.openMemory();
  assert.deepEqual(events, ['closed', 'memory']);
  assert.ok(patches.every((patch) => !patch?.firstRunCompleted), 'setup is not recorded as accepted');
  controller.resumeSetup();
  sheetDeps.openMemory();
  assert.deepEqual(events, ['closed', 'memory', 'closed', 'memory'], 'setup is still reachable afterwards');
  controller.dispose();
  dom.window.close();
});
