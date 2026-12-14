'use strict';
// new-test-file: new module renderer-settings-changed-page.js (the Changed settings wiring, row 202 S1)

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const binding = require('../renderer/shell/renderer-settings-field-binding.js');
const { buildSettingsNavMarkup } = require('../renderer/shell/renderer-settings-nav-utils.js');
const { getSettingsGroups } = require('../renderer/shell/renderer-settings-section-registry.js');
const { createChangedSettingsController } = require('../renderer/shell/renderer-settings-changed-page.js');

const flush = async () => { for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

// One store in the shared registry (Permissions' default run mode), as the Settings binding registers it.
function registerChatUi(store) {
  const registry = binding.createSettingsAdapterRegistry();
  registry.register({
    id: 'chatUi', mode: 'patch', optimistic: false,
    read: () => ({ defaultRunMode: store.defaultRunMode }),
    normalize: (source) => ({ ...source }),
    write: (patch) => Promise.resolve({ ...patch }),
    ack: (echo, _patch, composed) => ({ ...composed, ...echo }),
    apply: (next, keys) => { keys.forEach((key) => { store[key] = next[key]; }); },
  });
}

function harness(options = {}) {
  const dom = new JSDOM(`<!doctype html><body><nav class="settings-nav">${buildSettingsNavMarkup(getSettingsGroups(), 'models')}</nav>`
    + '<section class="settings-card" data-settings-section="changes" id="changesSettingsSection"></section></body>');
  const calls = { update: [], updateLimits: [], copied: [], revealed: [], opened: [] };
  const engine = { maxToolsPerTurn: 800, ollamaRequestTimeoutSeconds: 900 };
  const configured = { local: { runnable_turns: 2 }, cloud: { runnable_turns: 4 }, resources: { tests: 2 } };
  const shell = {
    engineTuning: {
      getState: () => Promise.resolve({ values: { ...engine }, fields: [{ key: 'maxToolsPerTurn', default: 500 }, { key: 'ollamaRequestTimeoutSeconds', default: 600 }] }),
      update: (payload) => { calls.update.push(payload); delete engine[payload.key]; return Promise.resolve({ status: 'applied' }); },
    },
    sessionRuntime: {
      // As the main process answers: the defaults come with the runs view only.
      getSnapshot: (request) => { calls.snapshots = (calls.snapshots || 0) + 1; return Promise.resolve(options.limitsFail ? { ok: false } : {
        ok: true,
        lanes: { configured_limits: { local: { ...configured.local }, cloud: { ...configured.cloud } } },
        resources: { configured_limits: { ...configured.resources } },
        ...(request && request.view === 'runs' ? { limit_defaults: { defaults: { local: { runnable_turns: 1 }, cloud: { runnable_turns: 4 }, resources: { tests: 2 } } } } : {}),
      }); },
      updateLimits: (payload) => {
        calls.updateLimits.push(JSON.parse(JSON.stringify(payload)));
        Object.assign(configured.local, payload.patch.local);
        return Promise.resolve({ ok: true, configured_limits: configured });
      },
    },
    updates: { getState: () => Promise.resolve({ currentVersion: '1.11.3' }) },
    clipboard: { writeText: (text) => { calls.copied.push(text); return Promise.resolve(); } },
  };
  const win = { jennyShell: shell, inventoryActionButton: require('../renderer/inventory/action-button.js'), inventoryStatusRow: require('../renderer/inventory/status-row.js') };
  const store = { defaultRunMode: 'auto' };
  registerChatUi(store);
  const controller = createChangedSettingsController({
    state: { features: { featureFlags: {} }, ui: { activeView: 'settings', activeSettingsSection: 'changes' }, status: { engine: options.engine || 'llama-server' } },
    documentRef: dom.window.document,
    windowRef: win,
    revealSetting: (id) => { calls.revealed.push(id); return options.revealFails !== true; },
    openSection: (id) => calls.opened.push(id),
  });
  const doc = dom.window.document;
  const badge = () => doc.querySelector('.settings-nav-item[data-settings-section="changes"] .settings-nav-item-badge');
  const names = () => [...doc.querySelectorAll('[data-changed-jump]')].map((el) => el.getAttribute('data-changed-jump'));
  return { controller, doc, calls, store, badge, names };
}

test('lists a changed setting from its store and the two Limits bridges, with the count in the rail once Limits is checked', async () => {
  const h = harness();
  const loading = h.controller.refreshLimits();
  assert.equal(h.badge().textContent, '', 'no number while the Limits page is being checked');
  assert.match(h.doc.body.textContent, /Checking the Limits page/);
  await loading;
  assert.deepEqual(h.names(), ['defaultRunModeSelect', 'advancedTuningField-maxToolsPerTurn', 'runtime_limit_local_runnable_turns']);
  assert.equal(h.badge().textContent, '3');
  assert.equal(h.badge().getAttribute('data-tone'), 'count');
  const row = h.doc.querySelector('[data-changed-id="defaultRunModeSelect"]');
  assert.equal(row.querySelector('.settings-changed-default').textContent, 'Ask');
  assert.equal(row.querySelector('.settings-changed-now').textContent, 'Auto');
});

test('putting a limit back writes through its own bridge and re-reads Limits', async () => {
  const h = harness();
  await h.controller.refreshLimits();
  h.doc.querySelector('[data-setting-revert="advancedTuningField-maxToolsPerTurn"]').click();
  await flush();
  assert.deepEqual(h.calls.update, [{ key: 'maxToolsPerTurn', value: null }]);
  h.doc.querySelector('[data-setting-revert="runtime_limit_local_runnable_turns"]').click();
  await flush();
  assert.equal(h.calls.updateLimits.length, 1);
  assert.deepEqual(h.calls.updateLimits[0].patch, { local: { runnable_turns: 1 } });
  assert.deepEqual(h.calls.updateLimits[0].expected_limits, { local: { runnable_turns: 2 }, cloud: { runnable_turns: 4 }, resources: { tests: 2 } });
  h.controller.render();
  assert.deepEqual(h.names(), ['defaultRunModeSelect']);
  assert.equal(h.badge().textContent, '1');
});

test('putting a setting back writes its default through the registry that owns its store', async () => {
  const h = harness();
  await h.controller.refreshLimits();
  h.doc.querySelector('[data-setting-revert="defaultRunModeSelect"]').click();
  await flush();
  assert.equal(h.store.defaultRunMode, 'ask');
  assert.equal(binding.settingsRegistryFor('chatUi').read({ adapterId: 'chatUi', key: 'defaultRunMode', kind: 'enum', options: [{ value: 'ask' }, { value: 'auto' }], default: 'ask' }), 'ask');
});

test('a Limits page that cannot be read says so and leaves only the other pages in the list', async () => {
  const h = harness({ limitsFail: true });
  await h.controller.refreshLimits();
  assert.deepEqual(h.names(), ['defaultRunModeSelect']);
  assert.match(h.doc.body.textContent, /Couldn't check the Limits page/);
  assert.equal(h.badge().textContent, '1');
});

test('Copy as text puts the version, the count and one line per setting on the clipboard', async () => {
  const h = harness();
  await h.controller.refreshLimits();
  await flush();
  h.doc.querySelector('[data-action="changed-copy"]').click();
  await flush();
  const lines = h.calls.copied[0].split('\n');
  assert.match(lines[0], /^Jenny 1\.11\.3: 3 changed settings, /);
  assert.equal(lines[1], 'Permissions > Default run mode: Ask → Auto');
  assert.equal(lines.length, 4);
});

test('a name goes to its setting, and to its page when search cannot find it', async () => {
  const h = harness();
  await h.controller.refreshLimits();
  h.doc.querySelector('[data-changed-jump="defaultRunModeSelect"]').click();
  assert.deepEqual(h.calls.revealed, ['defaultRunModeSelect']);
  const lost = harness({ revealFails: true });
  await lost.controller.refreshLimits();
  lost.doc.querySelector('[data-changed-jump="defaultRunModeSelect"]').click();
  assert.deepEqual(lost.calls.opened, ['permissions']);
});

test('the Ollama timeout is listed only on Ollama, as the Limits page shows it only there', async () => {
  const h = harness({ engine: 'ollama' });
  await h.controller.refreshLimits();
  assert.ok(h.names().includes('advancedTuningField-ollamaRequestTimeoutSeconds'));
  assert.equal(h.badge().textContent, '4');
});

test('a re-read keeps the list and the number on screen, and reads already running are shared', async () => {
  const h = harness();
  await h.controller.refreshLimits();
  const shown = h.calls.snapshots;
  const first = h.controller.refreshLimits();
  const second = h.controller.refreshLimits();
  assert.equal(h.badge().textContent, '3', 'the number stays while Limits is re-read');
  assert.equal(h.names().length, 3);
  await Promise.all([first, second]);
  assert.equal(h.calls.snapshots, shown + 1, 'one read for two asks');
});
