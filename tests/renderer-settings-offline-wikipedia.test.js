'use strict';

// Settings > Tools > Offline Wikipedia (renderer/shell/renderer-settings-offline-wikipedia.js)
// Approved PO review picks: D1 A (own group), D2 B (three always-visible flat rows).

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
globalThis.DOMPurify = require('dompurify');

const { createOfflineWikipediaController } = require('../renderer/shell/renderer-settings-offline-wikipedia.js');
const toggleSwitch = require('../renderer/inventory/toggle-switch');

function inventoryFixture() {
  const toggleSwitchFn = Object.assign((...args) => toggleSwitch.toggleSwitch(...args), toggleSwitch);
  return {
    settingsField: require('../renderer/inventory/settings-field'),
    toggleSwitch: toggleSwitchFn,
    statusRow(options = {}) {
      const progress = options.progress ? ` data-progress="${options.progress.value}/${options.progress.max}"` : '';
      return `<div class="inv-status-row" data-status-tone="${options.tone || ''}"${progress} role="status">${options.message || ''}</div>`;
    },
    actionButton(options = {}) {
      return `<button type="button" data-action="${options.id || ''}" data-variant="${options.variant || ''}"${options.disabled ? ' disabled' : ''}>${options.label || ''}</button>`;
    },
  };
}

function makeState(overrides = {}) {
  return {
    ok: true,
    available: true,
    enabled: false,
    zimPath: '',
    state: 'stopped',
    problem: '',
    edition: '',
    wikiHost: '',
    localOnly: false,
    lastInstallCode: '',
    plan: {
      supported: true,
      installed: false,
      version: '4.0.0',
      archiveBytes: 18350233,
      extractedBytes: 45210952,
      source: 'download.kiwix.org',
      license: 'GPL-3.0-or-later',
      active: null,
      ...(overrides.plan || {}),
    },
    ...overrides,
    ...(overrides.plan ? {
      plan: {
        supported: true,
        installed: false,
        version: '4.0.0',
        archiveBytes: 18350233,
        extractedBytes: 45210952,
        source: 'download.kiwix.org',
        license: 'GPL-3.0-or-later',
        active: null,
        ...overrides.plan,
      },
    } : {}),
  };
}

function harness(t, initial, bridgeOverrides = {}) {
  const dom = new JSDOM(
    '<!doctype html><div id="toolsWikipediaGroup"><div id="toolsWikipediaHost"></div></div>',
    { pretendToBeVisual: true, url: 'http://localhost/' },
  );
  const calls = [];
  let listener = null;
  const bridge = {
    async getState() { return initial; },
    onChanged(cb) { listener = cb; return () => { listener = null; }; },
    async setEnabled(payload) { calls.push(['setEnabled', payload]); return makeState({ ...initial, enabled: payload.enabled }); },
    async chooseFile() { calls.push(['chooseFile']); return makeState({ ...initial, zimPath: 'G:\\Wikipedia\\wikipedia_en_all_nopic_2026-06.zim' }); },
    async retry() { calls.push(['retry']); return makeState({ ...initial, state: 'ready', problem: '', edition: 'Wikipedia, June 2026' }); },
    async install(payload) { calls.push(['install', payload]); return makeState({ ...initial, plan: { installed: true } }); },
    async cancel() { calls.push(['cancel']); return makeState({ ...initial, plan: { active: null } }); },
    ...bridgeOverrides,
  };
  const doc = dom.window.document;
  const host = doc.getElementById('toolsWikipediaHost');
  const group = doc.getElementById('toolsWikipediaGroup');
  const controller = createOfflineWikipediaController({
    windowRef: dom.window,
    documentRef: doc,
    host,
    group,
    inventory: inventoryFixture(),
    getBridge: () => bridge,
  });
  t.after(() => controller.dispose());
  return {
    dom,
    doc,
    host,
    group,
    controller,
    calls,
    emit: (next) => listener?.(next),
    click: (action) => doc.querySelector(`[data-action="${action}"]`).click(),
  };
}

async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
}

test('Off state (D2 B): renders all three flat rows with sub-rows greyed and disabled', async (t) => {
  const h = harness(t, makeState({ enabled: false, zimPath: '' }));
  h.controller.bind();
  await settle();

  assert.equal(h.host.dataset.wikipediaState, 'off');
  const fileRow = h.host.querySelector('[data-settings-field="offlineWikipediaFileRow"]');
  const progRow = h.host.querySelector('[data-settings-field="offlineWikipediaProgramRow"]');
  assert.ok(fileRow && progRow, 'both sub-rows stay visible while off');
  assert.equal(fileRow.getAttribute('data-setting-parent-off'), 'true');
  assert.equal(progRow.getAttribute('data-setting-parent-off'), 'true');
  assert.equal(h.doc.querySelector('[data-action="offlineWikipediaChooseFile"]').disabled, true);
  assert.equal(h.doc.querySelector('[data-action="offlineWikipediaSetUp"]').disabled, true);

  // Clicking the switch invokes setEnabled({ enabled: true }) once
  h.doc.querySelector('[data-inv-toggle="offlineWikipediaEnabled"]').click();
  await settle();
  assert.deepEqual(h.calls, [['setEnabled', { enabled: true }]]);
});

test('Setup flow: Set up… opens GPL-3.0 / SHA-256 disclosure, Accept installs, progress bar streams, Ready shows edition', async (t) => {
  const initial = makeState({
    enabled: true,
    zimPath: 'G:\\Wikipedia\\wikipedia_en_all_nopic_2026-06.zim',
    problem: 'not_installed',
    plan: { installed: false },
  });
  const h = harness(t, initial, {
    async install(payload) {
      h.calls.push(['install', payload]);
      return makeState({
        ...initial,
        plan: { installed: false, active: { phase: 'downloading', downloadedBytes: 11_400_000, totalBytes: 18_350_233 } },
      });
    },
  });
  h.controller.bind();
  await settle();

  assert.equal(h.host.querySelector('.pdf-addon-disclosure'), null);
  h.click('offlineWikipediaSetUp');
  const disclosure = h.host.querySelector('.pdf-addon-disclosure');
  assert.ok(disclosure);
  assert.match(disclosure.textContent, /GNU GPL-3\.0-or-later/);
  assert.match(disclosure.textContent, /SHA-256/);
  assert.match(disclosure.textContent, /kiwix-serve 4\.0\.0/);
  assert.equal(h.doc.querySelector('[data-action="offlineWikipediaAcceptInstall"]').dataset.variant, 'primary');

  h.click('offlineWikipediaAcceptInstall');
  await settle();
  assert.deepEqual(h.calls, [['install', { confirmed: true }]]);
  const statusRow = h.host.querySelector('.inv-status-row');
  assert.ok(statusRow);
  assert.match(statusRow.textContent, /Downloading · 11\.4 of 18\.4 MB/);
  assert.equal(statusRow.getAttribute('data-progress'), '11400000/18350233');

  // Cancel button is enabled while downloading and invokes bridge.cancel()
  const cancelBtn = h.doc.querySelector('[data-action="offlineWikipediaCancelInstall"]');
  assert.ok(cancelBtn && !cancelBtn.disabled, 'Cancel remains enabled during download');
  cancelBtn.click();
  await settle();
  assert.deepEqual(h.calls.at(-1), ['cancel']);

  // Push Ready state with edition
  h.emit(makeState({
    enabled: true,
    zimPath: 'G:\\Wikipedia\\wikipedia_en_all_nopic_2026-06.zim',
    state: 'ready',
    problem: '',
    edition: '2026-06-17',
    wikiHost: 'en.wikipedia.org',
    plan: { installed: true, active: null },
  }));
  assert.equal(h.host.dataset.wikipediaState, 'ready');
  assert.match(h.host.textContent, /Ready · June 2026/);
  assert.match(h.host.textContent, /Installed/);
  assert.ok(h.host.querySelector('.settings-page-status[data-state="ready"] .settings-page-status-dot'));
});

test('Missing file preserves saved path and offers Retry + Change; Local only blocks downloads; non-Windows stays visible disabled', async (t) => {
  const missing = makeState({
    enabled: true,
    zimPath: 'G:\\Wikipedia\\wikipedia_en_all_nopic_2026-06.zim',
    state: 'stopped',
    problem: 'file_not_found',
    plan: { installed: true },
  });
  const h = harness(t, missing);
  h.controller.bind();
  await settle();

  assert.match(h.host.textContent, /File not found/);
  assert.match(h.host.textContent, /wikipedia_en_all_nopic_2026-06\.zim/);
  const retryBtn = h.doc.querySelector('[data-action="offlineWikipediaRetry"]');
  assert.ok(retryBtn && !retryBtn.disabled);
  retryBtn.click();
  await settle();
  assert.deepEqual(h.calls, [['retry']]);

  // Local only disables Set up… with explanation
  h.emit(makeState({
    enabled: true,
    zimPath: 'G:\\Wikipedia\\en.zim',
    localOnly: true,
    problem: 'not_installed',
    plan: { installed: false },
  }));
  assert.match(h.host.textContent, /Local only is on, so Jenny downloads nothing/);
  assert.equal(h.doc.querySelector('[data-action="offlineWikipediaSetUp"]').disabled, true);

  // Non-Windows: disabled, not hidden, with reason
  h.emit(makeState({
    enabled: false,
    plan: { supported: false, installed: false },
  }));
  assert.equal(h.group.hidden, false);
  assert.match(h.host.textContent, /Windows only for now/);
  assert.equal(h.doc.querySelector('[data-inv-toggle="offlineWikipediaEnabled"]').disabled, true);
});

test('Unchanged state pushes keep existing DOM nodes and focus intact', async (t) => {
  const initial = makeState({
    enabled: true,
    zimPath: 'G:\\Wikipedia\\en.zim',
    state: 'ready',
    edition: 'Wikipedia, June 2026',
    plan: { installed: true },
  });
  const h = harness(t, initial);
  h.controller.bind();
  await settle();

  const btnBefore = h.doc.querySelector('[data-action="offlineWikipediaChooseFile"]');
  btnBefore.focus();
  h.emit(makeState(initial));
  assert.equal(h.doc.querySelector('[data-action="offlineWikipediaChooseFile"]'), btnBefore);
  assert.equal(h.doc.activeElement, btnBefore);
});

test('Dynamically mounts #toolsWikipediaGroup below Web when not present in index.html, and hides when unavailable', async (t) => {
  const dom = new JSDOM(
    '<!doctype html><div id="toolsConfigFieldList"><div class="settings-group" id="webGroup"><div id="toolsWebList"></div></div></div>',
    { pretendToBeVisual: true, url: 'http://localhost/' },
  );
  const doc = dom.window.document;
  let available = true;
  const controller = createOfflineWikipediaController({
    windowRef: dom.window,
    documentRef: doc,
    inventory: inventoryFixture(),
    getBridge: () => ({
      getState: async () => (available ? makeState({ available: true }) : { ok: true, available: false }),
      onChanged: () => () => {},
    }),
  });
  t.after(() => controller.dispose());
  controller.bind();
  await settle();

  const group = doc.getElementById('toolsWikipediaGroup');
  assert.ok(group);
  assert.equal(group.previousElementSibling.id, 'webGroup');
  assert.equal(group.hidden, false);

  available = false;
  await controller.refresh();
  assert.equal(group.hidden, true);
});

test('Exact backend problem codes map cleanly, focus moves to neighbour, and off state clears install errors', async (t) => {
  const initial = makeState({
    enabled: true,
    zimPath: 'G:\\Wikipedia\\en.zim',
    problem: 'kiwix_port_busy',
    plan: { installed: true },
  });
  let resolveChoose;
  const h = harness(t, initial, {
    chooseFile: () => new Promise((resolve) => { resolveChoose = resolve; }),
  });
  h.controller.bind();
  await settle();

  // Exact backend kiwix_port_busy shows Port 8036 busy + Retry
  assert.match(h.host.textContent, /Port 8036 busy/);
  assert.ok(h.doc.querySelector('[data-action="offlineWikipediaRetry"]'));

  // A missing Windows part names it, and Retry looks again (JB-643)
  h.emit(makeState({ ...initial, problem: 'kiwix_runtime_missing' }));
  assert.match(h.host.textContent, /Visual C\+\+ Redistributable/);
  assert.ok(h.doc.querySelector('[data-action="offlineWikipediaRetry"]'));

  // Non-recoverable kiwix_file_not_wikipedia & kiwix_file_no_index show specific copy and no Retry
  h.emit(makeState({ ...initial, problem: 'kiwix_file_not_wikipedia' }));
  assert.match(h.host.textContent, /Not a Wikipedia file/);
  assert.equal(h.doc.querySelector('[data-action="offlineWikipediaRetry"]'), null);

  h.emit(makeState({ ...initial, problem: 'kiwix_file_no_index' }));
  assert.match(h.host.textContent, /No search index/);
  assert.equal(h.doc.querySelector('[data-action="offlineWikipediaRetry"]'), null);

  // Mid-call onChanged does not swallow chooseFile rejection (file_link_in_path)
  h.click('offlineWikipediaChooseFile');
  h.emit(makeState({ ...initial, problem: 'kiwix_port_busy' }));
  resolveChoose({ ...initial, ok: false, available: true, reason: 'file_link_in_path' });
  await settle();
  assert.match(h.host.textContent, /ordinary local \.zim file/);

  // Focus moves from Set up… to Accept and install when opening disclosure, and back on Cancel
  h.emit(makeState({ ...initial, problem: 'not_installed', lastInstallCode: 'download_failed', plan: { installed: false } }));
  const setUpBtn = h.doc.querySelector('[data-action="offlineWikipediaSetUp"]');
  setUpBtn.focus();
  setUpBtn.click();
  assert.equal(h.doc.activeElement, h.doc.querySelector('[data-action="offlineWikipediaAcceptInstall"]'));
  h.doc.activeElement.focus();
  h.doc.querySelector('[data-action="offlineWikipediaCloseDisclosure"]').focus();
  h.doc.querySelector('[data-action="offlineWikipediaCloseDisclosure"]').click();
  assert.equal(h.doc.activeElement, h.doc.querySelector('[data-action="offlineWikipediaSetUp"]'));

  // Switching off hides stale installError alert
  h.emit(makeState({ ...initial, enabled: false, lastInstallCode: 'download_failed', plan: { installed: false } }));
  assert.equal(h.host.querySelector('[data-wikipedia-block]'), null);
  assert.equal(h.host.querySelector('[role="alert"]:not([hidden])'), null);
});
