'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { createModel } = require('../renderer/features/setup-scenes/ollama-setup-model');
const { createLogRenderer } = require('../renderer/shell/renderer-diagnostics-render-utils');
const { createLogsEventBindings } = require('../renderer/shell/renderer-diagnostics-event-bindings');
const { normalizeDetectPayload } = require('../renderer/services/renderer-setup-service');

const settle = () => new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
const daemon = { kind: 'process', confidence: 'confirmed', sameUser: true, pid: 123, startTime: '987',
  version: '0.12.3', program: '<script>bad</script>', remedy: {} };
const outdated = { installed: true, running: true, upgradeRequired: true, version: '0.12.3',
  minimumVersion: '0.30.10', daemon, port: { state: 'occupied', port: 11434 } };

test('detection preserves optional daemon and independent occupancy fields', () => {
  const result = normalizeDetectPayload(outdated);
  assert.equal(result.port.state, 'occupied');
  assert.equal(result.daemon.startTime, '987');
});

test('external upgrade keeps the daemon facts and the fallback requires a proven free port plus opt-in', async (t) => {
  let detection = outdated;
  let installed = 0;
  const stopped = [];
  const model = createModel({
    windowRef: { jennyShell: { ollamaDaemon: { stopUserProcess: async (payload) => { stopped.push(payload); return { stopped: false }; } } } },
    setupService: {
      detectOllama: async () => detection,
      getOllamaInstallPlan: async () => ({ available: true, sizeBytes: 1433825108, url: 'https://example.test/archive' }),
      installOllama: async () => { installed++; return { status: 'running' }; },
    },
  });
  model.start();
  t.after(() => model.dispose());
  const { view } = model;

  await model.detect();
  assert.equal(view.phase, 'upgradeRequired');
  assert.equal(view.ollama.daemon.program, daemon.program, 'the raw program text is kept; the view escapes it');
  assert.equal(view.managedFallback, false);

  model.useManagedFallback();
  assert.equal(view.managedFallback, true);
  assert.equal(view.externalDaemon, view.ollama.daemon);
  assert.equal(view.optInInstall, false);
  model.setOptIn(true);
  await model.install();
  assert.equal(installed, 0, 'an occupied port blocks the managed install even with the opt-in');

  await model.stopUserDaemon();
  assert.deepEqual(stopped, [{ pid: 123, startTime: '987', program: daemon.program }]);
  assert.equal(view.stopFailed, true, 'an unconfirmed stop is recorded');
  assert.equal(view.stopping, false);

  detection = { installed: true, running: false, port: { state: 'unknown' } };
  await model.detect();
  assert.equal(view.externalDaemon, null);
  model.setOptIn(true);
  await model.install();
  assert.equal(installed, 0, 'an unproven port blocks the install');

  detection = { installed: true, running: false, port: { state: 'free' } };
  await model.detect();
  assert.equal(view.optInInstall, false, 'a re-check clears the opt-in');
  await model.install();
  assert.equal(installed, 0, 'a free port alone is not enough');
  model.setOptIn(true);
  await model.install();
  assert.equal(installed, 1);
});

test('Diagnostics shows the outdated daemon and navigates through its callback', async (t) => {
  const dom = new JSDOM('<section id="logsView"><div id="diagnosticsRuntimeInventory"></div><div id="logList"></div></section>');
  const oldWindow = global.window, oldDocument = global.document;
  dom.window.requestAnimationFrame = (callback) => { queueMicrotask(callback); return 1; };
  global.window = dom.window; global.document = dom.window.document;
  const state = { ui: { activeView: 'logs', logs: { activeTab: 'overview' } },
    harness: { snapshot: {} }, ollamaDaemonDetection: outdated };
  const logList = dom.window.document.getElementById('logList');
  let opened = 0;
  const renderer = createLogRenderer({ state, dom: { logList } });
  const bindings = createLogsEventBindings({ state, dom: { logList }, callbacks: {
    renderLogs: renderer.renderLogs, openLocalEngine: () => opened++,
  } });
  t.after(() => { bindings.dispose(); renderer.dispose(); global.window = oldWindow; global.document = oldDocument; dom.window.close(); });
  bindings.bind(); renderer.renderLogs(); await settle();
  const action = dom.window.document.querySelector('[data-action="diagnostics-open-local-engine"]');
  assert.ok(action);
  action.click(); assert.equal(opened, 1);
  state.ollamaDaemonDetection = { ...outdated, upgradeRequired: false };
  renderer.renderLogs(); await settle();
  assert.equal(dom.window.document.querySelector('[data-issue="ollama_outdated_external"]'), null);
});

test('re-check in the fallback refreshes a restarted daemon before Stop', async (t) => {
  let detection = outdated;
  const sent = [];
  const model = createModel({
    windowRef: { jennyShell: { ollamaDaemon: { stopUserProcess: async (payload) => { sent.push(payload); return { stopped: false }; } } } },
    setupService: {
      detectOllama: async () => detection,
      getOllamaInstallPlan: async () => ({ available: true, sizeBytes: 1, url: 'https://example.test/archive' }),
    },
  });
  model.start();
  t.after(() => model.dispose());

  await model.detect();
  model.useManagedFallback();
  detection = { ...outdated, daemon: { ...daemon, pid: 456, startTime: '111' } };
  await model.detect();
  await model.stopUserDaemon();
  assert.deepEqual(sent, [{ pid: 456, startTime: '111', program: daemon.program }]);
});
