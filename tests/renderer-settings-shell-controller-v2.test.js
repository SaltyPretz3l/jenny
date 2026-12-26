const test = require('node:test');
const assert = require('node:assert/strict');

const { createSettingsShellController } = require('../renderer/shell/renderer-settings-shell-controller.js');

function createLocalStorage(options = {}) {
  const values = new Map();
  const storage = {
    setCalls: [],
    getItem(key) {
      return values.has(key) ? values.get(key) : null;
    },
    setItem(key, value) {
      if (options.throwOnSet) {
        throw new Error('storage blocked');
      }
      const normalizedKey = String(key);
      const normalizedValue = String(value);
      storage.setCalls.push({ key: normalizedKey, value: normalizedValue });
      values.set(normalizedKey, normalizedValue);
    },
  };
  return storage;
}

async function flushAsyncWork() {
  await Promise.resolve();
  await Promise.resolve();
}

test('settings shell controller centralizes programmatic navigation through the nav controller', () => {
  const previousWindow = global.window;
  const previousDocument = global.document;

  const localStorage = createLocalStorage();
  const settingsNav = { nodeName: 'NAV' };
  const settingsContentScroll = { nodeName: 'DIV' };
  const settingsView = {
    querySelector(selector) {
      if (selector === '.settings-nav') {
        return settingsNav;
      }
      if (selector === '.settings-content-scroll') {
        return settingsContentScroll;
      }
      return null;
    },
  };
  const calls = [];
  global.window = { localStorage };
  global.document = { getElementById() { return null; } };

  try {
    const state = {
      ui: {
        activeView: 'chat',
        activeSettingsSection: 'models',
      },
    };
    let navArgs = null;
    const controller = createSettingsShellController({
      state,
      composerLayoutRuntime: {},
      dom: {
        settingsView,
        getSectionDom() { return {}; },
      },
      constants: {
        ACTIVITY_SCOPE: {},
        TOAST_SOURCE: {},
      },
      callbacks: {
        setActiveView(nextView) {
          calls.push(`setActiveView:${nextView}`);
          state.ui.activeView = nextView;
        },
        appendClientLog() {},
        renderAll() {},
        renderSessions() {},
        getCurrentRuntimePreferences() { return {}; },
        getRuntimePreferenceSnapshot() { return {}; },
        runRuntimePreferenceActivity: async () => {},
        listSlashCommands() { return []; },
      },
      factories: {
        settingsRendererUtils: {
          createSettingsRenderer() {
            return {
              renderSettings() { calls.push('renderSettings'); },
            };
          },
        },
        settingsEventUtils: {
          createSettingsEventBindings() {
            return {
              bind() {},
              dispose() {},
              ensureSectionBindings() {},
            };
          },
        },
        settingsNavUtils: {
          createSettingsNavController(args) {
            navArgs = args;
            return {
              bind() {},
              dispose() {},
              restoreActiveSection() {},
              setActiveSection(sectionId) {
                calls.push(`settingsNav.setActiveSection:${sectionId}`);
                localStorage.setItem('jenny.settings.activeSection', sectionId);
                const previous = state.ui.activeSettingsSection;
                state.ui.activeSettingsSection = sectionId;
                args.onSectionChange(sectionId, previous);
              },
            };
          },
        },
      },
    });

    controller.bind();
    assert.ok(navArgs);
    controller.navigateSettingsSection('tools');

    assert.equal(state.ui.activeView, 'settings');
    assert.equal(state.ui.activeSettingsSection, 'tools');
    assert.equal(localStorage.getItem('jenny.settings.activeSection'), 'tools');
    assert.deepEqual(localStorage.setCalls, [
      { key: 'jenny.settings.activeSection', value: 'tools' },
    ]);
    assert.deepEqual(calls, [
      // bind() renders first so per-field reset affordances can resolve the
      // controls renderSettings() mounts (see the shell-controller comment).
      'renderSettings',
      'setActiveView:settings',
      'settingsNav.setActiveSection:tools',
      'renderSettings',
    ]);
  } finally {
    global.window = previousWindow;
    global.document = previousDocument;
  }
});
// A host with a nav controller that runs the shell's leave guard the way the
// real one does (renderer-settings-nav-utils.js setActiveSection).
function createGuardedHost({ state, callbacks = {}, shown = [], resolve = (id) => id, syncFlags }) {
  let navArgs = null;
  const controller = createSettingsShellController({
    state,
    composerLayoutRuntime: {},
    dom: { settingsView: { querySelector() { return null; } }, getSectionDom() { return {}; } },
    constants: { ACTIVITY_SCOPE: {}, TOAST_SOURCE: {} },
    callbacks: {
      setActiveView(nextView) { state.ui.activeView = nextView; },
      appendClientLog() {}, renderAll() {}, renderSessions() {},
      getCurrentRuntimePreferences() { return {}; }, getRuntimePreferenceSnapshot() { return {}; },
      runRuntimePreferenceActivity: async () => {}, listSlashCommands() { return []; },
      ...callbacks,
    },
    factories: {
      settingsRendererUtils: { createSettingsRenderer() { return { renderSettings() {} }; } },
      settingsEventUtils: {
        createSettingsEventBindings() {
          return { bind() {}, dispose() {}, ensureSectionBindings() { return true; }, sectionShown(id) { shown.push(id); } };
        },
      },
      settingsNavUtils: {
        ...(syncFlags ? { syncFeatureFlaggedSettings: syncFlags } : {}),
        createSettingsNavController(args) {
          navArgs = args;
          return {
            bind() {}, dispose() {}, restoreActiveSection() {},
            resolveSectionId: resolve,
            setActiveSection(sectionId) {
              const previous = state.ui.activeSettingsSection;
              const id = resolve(sectionId);
              if (id !== previous && args.beforeSectionChange(id, previous) === false) return false;
              state.ui.activeSettingsSection = id;
              if (id !== previous) args.onSectionChange(id, previous);
              return id;
            },
          };
        },
      },
    },
  });
  controller.bind();
  return { controller, navArgs: () => navArgs };
}

test('leaving Personality with unsaved changes asks in the shared dialog, never window.confirm, and moves on only after "Leave without saving"', async () => {
  const previousWindow = global.window;
  const previousDocument = global.document;
  let answer = false;
  const asked = [];
  let built = 0;
  global.window = { localStorage: createLocalStorage(), confirm() { throw new Error('window.confirm is not used'); },
    rendererIdeConfirmDialog: { createIdeConfirmDialog(config) { built += 1; assert.equal(config.hostId, 'settingsLeaveConfirmOverlay');
      return { confirm: async (payload) => { asked.push(payload); return answer; }, dispose() {} }; } },
    inventoryHelpOverlay: { createHelpOverlay() {} } };
  global.document = { getElementById() { return null; } };
  const state = { ui: { activeView: 'chat', activeSettingsSection: 'personality' } };
  try {
    const { controller } = createGuardedHost({ state, callbacks: { hasPersonalityUnsavedChanges: () => true } });
    // The shared dialog answers later: the switch is vetoed now, and a second pick asks again, not twice.
    assert.equal(controller.navigateSettingsSection('tools'), false);
    await flushAsyncWork();
    assert.equal(asked.length, 1);
    assert.deepEqual([asked[0].title, asked[0].confirmLabel, asked[0].cancelLabel, asked[0].variant],
      ['Unsaved changes', 'Leave without saving', 'Keep editing', 'danger']);
    assert.match(asked[0].message, /unsaved context-file changes/);
    assert.equal(state.ui.activeSettingsSection, 'personality', 'Keep editing stays on the page');
    answer = true;
    assert.equal(controller.navigateSettingsSection('tools'), false, 'the answer comes later');
    await flushAsyncWork();
    assert.equal(asked.length, 2);
    assert.equal(state.ui.activeSettingsSection, 'tools', 'Leave without saving moves on');
    assert.equal(built, 1, 'one dialog is reused');
    controller.dispose();
  } finally {
    global.window = previousWindow;
    global.document = previousDocument;
  }
});

test('showing Tools again tells it it is shown, so subagent routing re-reads (non-lazy refresher)', () => {
  const previousWindow = global.window;
  const previousDocument = global.document;
  global.window = { localStorage: createLocalStorage() };
  global.document = { getElementById() { return null; } };
  const shown = [];
  const state = { ui: { activeView: 'settings', activeSettingsSection: 'models' } };
  try {
    const { controller } = createGuardedHost({ state, shown });
    controller.navigateSettingsSection('tools');
    assert.deepEqual(shown, ['tools'], 'a section pick shows it');
    controller.navigateSettingsSection('models');
    void controller.refreshSettingsSection('tools');
    assert.deepEqual(shown, ['tools', 'tools'], 'the return from another view shows it again');
    controller.dispose();
  } finally {
    global.window = previousWindow;
    global.document = previousDocument;
  }
});

test('a failed companion refresh is logged instead of rejecting unhandled', async () => {
  const previousWindow = global.window;
  const previousDocument = global.document;
  global.window = { localStorage: createLocalStorage() };
  global.document = { getElementById() { return null; } };
  const logs = [];
  const state = { ui: { activeView: 'settings', activeSettingsSection: 'models' } };
  try {
    const { controller } = createGuardedHost({
      state,
      callbacks: {
        appendClientLog(level, event, payload) { logs.push({ level, event, payload }); },
        refreshSkillsState: () => Promise.reject(new Error('mcp discovery failed')),
      },
    });
    controller.navigateSettingsSection('extensions');
    await flushAsyncWork();
    await flushAsyncWork();
    assert.deepEqual(logs, [{
      level: 'WARN',
      event: 'settings.section_refresh_failed',
      payload: { message: 'mcp discovery failed', section: 'skills' },
    }]);
    assert.equal(controller.getSectionRefreshPromise('skills'), null, 'the settled refresh is no longer pending');
    controller.dispose();
  } finally {
    global.window = previousWindow;
    global.document = previousDocument;
  }
});

test('bind-dispose-bind reinitializes lazy section bindings and init hooks', () => {
  const previousWindow = global.window;
  const previousDocument = global.document;
  global.window = { localStorage: createLocalStorage() };
  global.document = { getElementById() { return null; } };
  let ensureCalls = 0;
  let offlineInitCalls = 0;

  try {
    const controller = createSettingsShellController({
      state: { ui: { activeView: 'settings', activeSettingsSection: 'models' } },
      composerLayoutRuntime: {},
      dom: {
        settingsView: { querySelector() { return null; } },
        getSectionDom() { return {}; },
      },
      constants: { ACTIVITY_SCOPE: {}, TOAST_SOURCE: {} },
      callbacks: {
        appendClientLog() {},
        renderAll() {},
        renderSessions() {},
        getCurrentRuntimePreferences() { return {}; },
        getRuntimePreferenceSnapshot() { return {}; },
        runRuntimePreferenceActivity: async () => {},
        listSlashCommands() { return []; },
        bindOfflineShellEvents() { offlineInitCalls += 1; },
      },
      factories: {
        settingsRendererUtils: {
          createSettingsRenderer() { return { renderSettings() {} }; },
        },
        settingsEventUtils: {
          createSettingsEventBindings() {
            return {
              bind() {},
              dispose() {},
              ensureSectionBindings(sectionId) {
                if (sectionId === 'offline') ensureCalls += 1;
              },
            };
          },
        },
        settingsNavUtils: {
          createSettingsNavController() {
            return { bind() {}, dispose() {}, restoreActiveSection() {} };
          },
        },
      },
    });

    controller.bind();
    controller.ensureSettingsSectionReady('offline');
    controller.dispose();
    controller.bind();
    controller.ensureSettingsSectionReady('offline');

    assert.equal(ensureCalls, 2);
    assert.equal(offlineInitCalls, 2);
    assert.equal(controller.isSectionInitialized('offline'), true);
    controller.dispose();
  } finally {
    global.window = previousWindow;
    global.document = previousDocument;
  }
});

test('showing Runtime limits (view switch or section pick) tells the section, and its Limits & budgets host, it is shown; a stored Runs section opens the default', () => {
  const previousWindow = global.window;
  const previousDocument = global.document;
  global.window = { localStorage: createLocalStorage() };
  global.document = { getElementById() { return null; } };
  const shown = [];
  let navArgs = null;
  const state = { ui: { activeView: 'settings', activeSettingsSection: 'advanced' } };
  try {
    const controller = createSettingsShellController({
      state,
      composerLayoutRuntime: {},
      dom: { settingsView: { querySelector() { return null; } }, getSectionDom() { return {}; } },
      constants: { ACTIVITY_SCOPE: {}, TOAST_SOURCE: {} },
      callbacks: {
        appendClientLog() {}, renderAll() {}, renderSessions() {},
        getCurrentRuntimePreferences() { return {}; }, getRuntimePreferenceSnapshot() { return {}; },
        runRuntimePreferenceActivity: async () => {}, listSlashCommands() { return []; },
      },
      factories: {
        settingsRendererUtils: { createSettingsRenderer() { return { renderSettings() {} }; } },
        settingsEventUtils: {
          createSettingsEventBindings() {
            return { bind() {}, dispose() {}, ensureSectionBindings() { return true; }, sectionShown(id) { shown.push(id); } };
          },
        },
        settingsNavUtils: {
          createSettingsNavController(args) {
            navArgs = args;
            return { bind() {}, dispose() {}, restoreActiveSection() {} };
          },
        },
      },
    });
    controller.bind();
    // setActiveView('settings') refreshes the active section: the return from Chat.
    // Runs moved to Diagnostics (2026-10-03): its old id resolves to the
    // default section and tells nobody it is shown.
    void controller.refreshSettingsSection('runs');
    assert.deepEqual(shown, []);
    void controller.refreshSettingsSection('runtimeLimits');
    navArgs.onSectionChange('models', 'runtimeLimits');
    // Runtime limits is merged into Limits & budgets ('advanced'), whose engine
    // lines re-read their state when shown (SW1-2 / F14).
    assert.deepEqual(shown, ['runtimeLimits', 'advanced']);
    controller.dispose();
  } finally {
    global.window = previousWindow;
    global.document = previousDocument;
  }
});

test('navigateSettingsSection refuses a section the nav would resolve to another one, before anything moves', () => {
  const previousWindow = global.window;
  const previousDocument = global.document;
  global.window = { localStorage: createLocalStorage() };
  global.document = { getElementById() { return null; } };
  const state = { ui: { activeView: 'chat', activeSettingsSection: 'usage' } };
  const shown = [];
  try {
    const { controller } = createGuardedHost({ state, shown, resolve: (id) => (id === 'team' ? 'models' : id) });
    assert.equal(controller.navigateSettingsSection('team'), false, 'the hidden Team page is not shown');
    assert.equal(state.ui.activeView, 'chat', 'the view did not move');
    assert.equal(state.ui.activeSettingsSection, 'usage', 'the section did not move');
    assert.deepEqual(shown, [], 'no page was told it is shown');
    assert.equal(controller.navigateSettingsSection('tools'), true, 'a section that resolves to itself is shown');
    assert.equal(state.ui.activeView, 'settings');
    assert.equal(state.ui.activeSettingsSection, 'tools');
    controller.dispose();
  } finally {
    global.window = previousWindow;
    global.document = previousDocument;
  }
});

test('navigateSettingsSection applies the feature flags to the rail first, so Team opens before Settings has rendered', () => {
  const previousWindow = global.window;
  const previousDocument = global.document;
  global.window = { localStorage: createLocalStorage() };
  global.document = { getElementById() { return null; } };
  const state = { ui: { activeView: 'team', activeSettingsSection: 'usage' }, features: { featureFlags: { team: false } } };
  let teamShown = false; // the rail's Team item: hidden until the flags are applied with team on
  const syncFlags = (doc, flags) => { teamShown = Boolean(flags && flags.team === true); };
  try {
    const { controller } = createGuardedHost({ state, syncFlags, resolve: (id) => (id === 'team' && !teamShown ? 'models' : id) });
    assert.equal(controller.navigateSettingsSection('team'), false, 'a flag that is off keeps Team refused');
    assert.equal(state.ui.activeView, 'team');
    state.features.featureFlags.team = true;
    assert.equal(controller.navigateSettingsSection('team'), true, 'Team opens without Settings having been shown');
    assert.equal(state.ui.activeView, 'settings');
    assert.equal(state.ui.activeSettingsSection, 'team');
    controller.dispose();
  } finally {
    global.window = previousWindow;
    global.document = previousDocument;
  }
});

test('a deep link waits for a block that loads on the first visit, then focuses it in the middle on Models', async () => {
  const previousWindow = global.window;
  const previousDocument = global.document;
  const calls = [];
  const row = {
    querySelectorAll: () => [], matches: () => true, disabled: false, getAttribute: () => null, closest: () => null,
    focus: () => calls.push('focus'), scrollIntoView: (options) => calls.push(options.block),
  };
  let loaded = false;
  global.window = { localStorage: createLocalStorage(), requestAnimationFrame: (fn) => fn() };
  global.document = { getElementById: (id) => (id === 'modelRoleCheckSelect' && loaded ? row : null) };
  try {
    const { controller } = createGuardedHost({ state: { ui: { activeView: 'chat', activeSettingsSection: 'usage' } }, resolve: (id) => id });
    assert.equal(controller.navigateSettingsSection('models', { focusId: 'modelRoleCheckSelect' }), true);
    assert.deepEqual(calls, []);
    loaded = true;
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.deepEqual(calls, ['focus', 'center']);
    controller.dispose();
  } finally {
    global.window = previousWindow;
    global.document = previousDocument;
  }
});

test('a deep link keeps the focus on its control through a late enable and a rebuild, until the person acts', async () => {
  const previousWindow = global.window;
  const previousDocument = global.document;
  const listeners = {};
  const body = { tagName: 'BODY' };
  const heading = { tagName: 'H3' };
  const picker = (disabled) => {
    const node = { tagName: 'SELECT', disabled, querySelectorAll: () => [], matches: () => true, getAttribute: () => null,
      closest: () => null, scrollIntoView: () => {}, focus: () => { global.document.activeElement = node; } };
    return node;
  };
  let row = picker(true);
  const pause = () => new Promise((resolve) => setTimeout(resolve, 130));
  global.window = { localStorage: createLocalStorage(), requestAnimationFrame: (fn) => fn() };
  global.document = { body, activeElement: heading, getElementById: () => row,
    addEventListener: (type, fn) => { listeners[type] = fn; }, removeEventListener: () => {} };
  try {
    const { controller } = createGuardedHost({ state: { ui: { activeView: 'chat', activeSettingsSection: 'usage' } }, resolve: (id) => id });
    controller.navigateSettingsSection('models', { focusId: 'modelRoleCheckSelect' });
    await pause();
    assert.equal(global.document.activeElement, heading, 'a disabled picker cannot take the focus yet');
    row.disabled = false;
    await pause();
    assert.equal(global.document.activeElement, row);

    row = picker(false); // the block repainted: the focused node is gone
    global.document.activeElement = body;
    await pause();
    assert.equal(global.document.activeElement, row);

    listeners.keydown();
    global.document.activeElement = body;
    await pause();
    assert.equal(global.document.activeElement, body, 'the person moved on');
    controller.dispose();
  } finally {
    global.window = previousWindow;
    global.document = previousDocument;
  }
});
