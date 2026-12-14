/**
 * Row 191: the first-run sheet through the setup controller. The sheet replaces the accept screen, the hub
 * and its step screens; these tests drive the controller with a stub sheet that records what it was given.
 * The sheet's own rendering is tested in tests/renderer-setup-first-run-sheet.test.js.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createSetupController } = require('../renderer/features/renderer-setup-controller');
const { createScene: createFactoryResetScene } = require('../renderer/features/setup-scenes/scene-factory-reset');
const { normalizeSetupPayload } = require('../renderer/services/renderer-setup-service');
const inventoryStepModal = require('../renderer/inventory/step-modal');

function makeBackendPayload(setupState = {}) {
  return {
    setup_complete: setupState.setup_complete === true,
    setup_state: {
      seen: false,
      dismissed: false,
      setup_complete: false,
      first_run_completed: false,
      completed_at: '',
      updated_at: '2026-09-07T12:00:00.000Z',
      acknowledged_version: '',
      acknowledged_at: '',
      steps: {
        acknowledgement: 'pending',
        workspace_root: 'pending',
        local_model: 'pending',
        endpoint: 'pending',
        personality: 'pending',
        skills: 'pending',
        capabilities: 'pending',
      },
      readiness: {},
      ...setupState,
    },
  };
}

function settle() {
  return new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
}

function stubSheetFactory(record) {
  return (deps) => {
    const entry = { deps, mounted: 0, disposed: 0, refreshed: 0 };
    record.push(entry);
    return {
      mount(root) {
        entry.mounted += 1;
        root.innerHTML = '<div data-step-modal="firstRunSheet" data-variant="' + deps.variant + '"><button data-step-modal-action="'
          + (deps.variant === 'reopened' ? 'close' : 'acceptLater') + '">x</button></div>';
      },
      refresh() { entry.refreshed += 1; },
      dispose() { entry.disposed += 1; },
    };
  };
}

function createHarness({ setupState = {}, updateState, sheet = true, factoryReset, whenScenesReady } = {}) {
  const dom = new JSDOM('<!doctype html><html><body><div id="appShell"><textarea id="chatInput"></textarea></div>'
    + '<div id="homeSetupModalRoot"></div></body></html>');
  const { document } = dom.window;
  const logs = [];
  const patches = [];
  const toasts = [];
  const sheets = [];
  const views = [];
  let currentSetupState = { ...setupState };
  const setupService = {
    async factoryReset() {
      currentSetupState = factoryReset();
      return { ...normalizeSetupPayload(makeBackendPayload(currentSetupState)), factoryResetResult: { completed: true } };
    },
    async getState() { return normalizeSetupPayload(makeBackendPayload(currentSetupState)); },
    async complete() { currentSetupState = { ...currentSetupState, setup_complete: true, completed_at: 'now' }; return normalizeSetupPayload(makeBackendPayload(currentSetupState)); },
    async updateState(patch) {
      patches.push(patch);
      if (updateState) return updateState(patch, patches.length);
      currentSetupState = {
        ...currentSetupState,
        ...(patch.acknowledgedVersion !== undefined ? { acknowledged_version: patch.acknowledgedVersion, acknowledged_at: patch.acknowledgedAt } : {}),
        ...(patch.firstRunCompleted !== undefined ? { first_run_completed: patch.firstRunCompleted } : {}),
        steps: { ...makeBackendPayload(currentSetupState).setup_state.steps, ...(currentSetupState.steps || {}), ...(patch.steps || {}) },
      };
      return normalizeSetupPayload(makeBackendPayload(currentSetupState));
    },
  };
  const scenes = { factoryReset: createFactoryResetScene, help: () => ({ mount(root) { root.innerHTML = '<div data-help></div>'; }, dispose() {} }) };
  if (sheet) scenes.firstRunSheet = stubSheetFactory(sheets);
  const shellState = {};
  const controller = createSetupController({
    state: shellState,
    whenScenesReady,
    documentRef: document,
    setupService,
    dom: { homeSetupModalRoot: document.getElementById('homeSetupModalRoot'), chatInput: document.getElementById('chatInput') },
    modules: { scenes, stepModal: inventoryStepModal },
    callbacks: {
      appendClientLog(level, event, payload) { logs.push({ level, event, payload }); },
      showShellErrorToast() {},
      showToastMessage(message) { toasts.push(message); },
      setActiveView(view) { views.push(view); },
    },
  });
  return {
    controller, document, dom, logs, scenes, patches, toasts, sheets, views, shellState,
    current: () => sheets.at(-1),
    variant: () => document.querySelector('[data-step-modal="firstRunSheet"]')?.dataset.variant || null,
    useSheet() { scenes.firstRunSheet = stubSheetFactory(sheets); },
    close() { controller.dispose(); dom.window.close(); },
  };
}

test('a fresh profile opens the first variant of the sheet, and Escape does not close it', async (t) => {
  const harness = createHarness();
  t.after(() => harness.close());
  await harness.controller.init();
  assert.equal(harness.variant(), 'first');
  assert.equal(harness.current().deps.openRoute, '');
  harness.document.dispatchEvent(new harness.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(harness.variant(), 'first', 'the accept is not saved yet');
  assert.equal(harness.logs.filter((entry) => entry.event === 'setup.first_run_close_ignored').length, 1);
});

test('once the accept is saved, Escape on the first variant sets up later and closes the sheet', async (t) => {
  const harness = createHarness();
  t.after(() => harness.close());
  await harness.controller.init();
  await harness.current().deps.saveAcceptance();
  harness.document.dispatchEvent(new harness.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await settle();
  assert.equal(harness.variant(), null);
  assert.ok(harness.patches.some((patch) => patch.firstRunCompleted === true));
});

test('D7 A: an owner who accepted an older text and finished first run sees the changed variant', async (t) => {
  const harness = createHarness({ setupState: { acknowledged_version: '0', first_run_completed: true, setup_complete: true } });
  t.after(() => harness.close());
  await harness.controller.init();
  assert.equal(harness.variant(), 'changed');
  await harness.current().deps.finish({ started: false });
  assert.equal(harness.variant(), null, 'Accept and continue closes the sheet');
  assert.equal(harness.patches.some((patch) => patch.firstRunCompleted !== undefined), false, 'first run is not rewritten');
});

test('an older accept with first run never finished gets the full first variant', async (t) => {
  const harness = createHarness({ setupState: { acknowledged_version: '0' } });
  t.after(() => harness.close());
  await harness.controller.init();
  assert.equal(harness.variant(), 'first');
});

test('accepted but never finished opens the model choice only; its Close counts as set up later', async (t) => {
  const harness = createHarness({ setupState: { acknowledged_version: '1' } });
  t.after(() => harness.close());
  await harness.controller.init();
  assert.equal(harness.variant(), 'reopened');
  await harness.current().deps.closeModal();
  await settle();
  assert.equal(harness.variant(), null);
  assert.ok(harness.patches.some((patch) => patch.firstRunCompleted === true), 'Close saves firstRunCompleted');
});

test('a current accept with first run done opens nothing', async (t) => {
  const harness = createHarness({ setupState: { acknowledged_version: '1', first_run_completed: true } });
  t.after(() => harness.close());
  await harness.controller.init();
  assert.equal(harness.variant(), null);
  assert.equal(harness.sheets.length, 0);
});

test('saveAcceptance saves the current version, and rejects when the snapshot does not hold it', async (t) => {
  const harness = createHarness();
  t.after(() => harness.close());
  await harness.controller.init();
  await harness.current().deps.saveAcceptance();
  assert.equal(harness.patches[0].acknowledgedVersion, '1');
  assert.equal(harness.patches[0].steps.acknowledgement, 'done');
  assert.equal(harness.variant(), 'first', 'saving the accept alone does not close the sheet');

  const failing = createHarness({ updateState: () => normalizeSetupPayload(makeBackendPayload({})) });
  t.after(() => failing.close());
  await failing.controller.init();
  await assert.rejects(() => failing.current().deps.saveAcceptance(), /not persisted/);
  assert.equal(failing.logs.filter((entry) => entry.event === 'setup.acknowledgement_persist_failed').length, 1);
});

test('finish({ started: true }) saves first run, closes the sheet and puts the cursor in the message box', async (t) => {
  const harness = createHarness();
  t.after(() => harness.close());
  await harness.controller.init();
  await harness.current().deps.saveAcceptance();
  await harness.current().deps.finish({ started: true });
  assert.equal(harness.variant(), null);
  assert.ok(harness.patches.some((patch) => patch.firstRunCompleted === true));
  assert.equal(harness.document.activeElement, harness.document.getElementById('chatInput'));
});

test('resume and the old tile names open the reopened sheet with the asked-for row', async (t) => {
  const harness = createHarness({ setupState: { acknowledged_version: '1', first_run_completed: true } });
  t.after(() => harness.close());
  await harness.controller.init();
  harness.controller.resumeSetup();
  assert.equal(harness.variant(), 'reopened');
  assert.equal(harness.current().deps.openRoute, '');
  assert.equal(harness.controller.resumeSetup(), harness.controller.resumeSetup(), 'a second resume keeps the open sheet');
  harness.controller.openTile('ollamaEngine');
  assert.equal(harness.current().deps.openRoute, 'ollama');
  harness.controller.openTile('endpoint');
  assert.equal(harness.current().deps.openRoute, 'server');
  const count = harness.sheets.length;
  harness.controller.resumeSetup('nonsense');
  assert.equal(harness.sheets.length, count, 'an unknown row name is a plain resume and keeps the open sheet');
  harness.controller.showFromSettings();
  assert.equal(harness.variant(), 'reopened');
});

test('while the accept is due, every other scene and resume route to the first variant', async (t) => {
  const harness = createHarness();
  t.after(() => harness.close());
  await harness.controller.init();
  const first = harness.current();
  assert.equal(harness.controller.openScene('help'), first.deps && harness.controller.resumeSetup());
  assert.equal(harness.document.querySelector('[data-help]'), null);
  assert.equal(harness.sheets.length, 1, 'the open sheet is kept');
});

test('reset onboarding reopens the first variant in place', async (t) => {
  const harness = createHarness({ setupState: { acknowledged_version: '1', first_run_completed: true, setup_complete: true }, factoryReset: () => ({}) });
  t.after(() => harness.close());
  await harness.controller.init();
  harness.controller.openFactoryReset();
  harness.document.querySelector('[data-step-modal-action="confirm"]').click();
  await settle();
  assert.equal(harness.variant(), 'first');
  assert.deepEqual(harness.toasts, ['Onboarding reset. Setup has reopened.']);
});

test('a missing sheet logs one error; a due flow waits for lazily loaded scenes first', async (t) => {
  const missing = createHarness({ sheet: false });
  t.after(() => missing.close());
  await missing.controller.init();
  missing.controller.resumeSetup();
  assert.equal(missing.logs.filter((entry) => entry.level === 'ERROR' && entry.event === 'setup.first_run_sheet_missing').length, 1);

  const waiting = [];
  const lazy = createHarness({ sheet: false, whenScenesReady: (callback) => waiting.push(callback) });
  t.after(() => lazy.close());
  await lazy.controller.init();
  assert.equal(waiting.length, 1);
  assert.equal(lazy.variant(), null);
  lazy.useSheet();
  waiting.splice(0).forEach((callback) => callback());
  assert.equal(lazy.variant(), 'first');
  assert.equal(lazy.logs.filter((entry) => entry.event === 'setup.first_run_sheet_missing').length, 0);
});

test('refresh does not open a second sheet, backend status refreshes the open one, and dispose tears it down', async (t) => {
  const harness = createHarness();
  t.after(() => harness.dom.window.close());
  await harness.controller.init();
  await harness.controller.refresh();
  await harness.controller.init();
  assert.equal(harness.sheets.length, 1);
  assert.equal(harness.current().mounted, 1);
  harness.controller.applyBackendStatus({ phase: 'starting' });
  assert.equal(harness.current().refreshed, 1, 'the sheet re-reads Jenny\'s engine state');
  harness.controller.dispose();
  assert.equal(harness.current().disposed, 1);
});

test('the engine-failed buttons retry the start, copy the status and open Diagnostics', async (t) => {
  const harness = createHarness({ setupState: { acknowledged_version: '1', first_run_completed: true } });
  t.after(() => harness.close());
  await harness.controller.init();
  let retries = 0;
  const copied = [];
  harness.dom.window.jennyShell = { backend: { retryStart() { retries += 1; return true; } } };
  Object.defineProperty(harness.dom.window.navigator, 'clipboard', { value: { async writeText(text) { copied.push(text); } } });
  harness.controller.resumeSetup();
  const deps = harness.current().deps;
  deps.onEngineRetry();
  assert.equal(retries, 1);
  harness.shellState.backend = { phase: 'failed', error: 'sidecar exited', detail: { nested: true } };
  await deps.copyDetails();
  assert.deepEqual(copied, ['phase: failed\nerror: sidecar exited'], 'plain facts only, nothing nested');
  assert.deepEqual(harness.toasts, ['Details copied.']);
  deps.openDiagnostics();
  assert.equal(harness.variant(), null, 'the sheet closes first');
  assert.deepEqual(harness.views, ['logs']);
});

test('normalizeSetupPayload exposes acknowledgement fields from snake input', () => {
  const snapshot = normalizeSetupPayload(makeBackendPayload({
    acknowledged_version: '1',
    acknowledged_at: '2026-09-07T12:34:56.000Z',
    steps: { acknowledgement: 'done' },
  }));

  assert.equal(snapshot.acknowledgedVersion, '1');
  assert.equal(snapshot.acknowledgedAt, '2026-09-07T12:34:56.000Z');
  assert.equal(snapshot.steps.acknowledgement, 'done');
});
