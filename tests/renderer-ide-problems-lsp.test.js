'use strict';

// new-test-file: the Problems panel test file is at its line cap; these cases cover the language-server additions (dedupe, empty hint, status subscription) and the pure module behind them.

/* Row 224 C9: language-server (`lsp`) markers next to Run-output (`task`) markers in the Problems panel,
 * the empty-state hint naming the running servers, and the lazy status subscription. The panel is driven
 * the same way as in renderer-ide-problems-panel.test.js; the pure helpers are exercised directly. */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createFakeTimers } = require('./helpers/fake-timers');
const { JSDOM } = require('jsdom');

const { createIdeProblemsPanel } = require('../renderer/features/renderer-ide-problems-panel');
const problemsLsp = require('../renderer/features/renderer-ide-problems-lsp');
const actionButton = require('../renderer/inventory/action-button');
const textField = require('../renderer/inventory/text-field');

const SEVERITY_NAME = { 8: 'error', 4: 'warning', 2: 'info', 1: 'hint' };

function marker(path, severity, line, message, extra) {
  return Object.assign({ path, severity: SEVERITY_NAME[severity] || 'info', message, line, column: 1, source: 'ts', code: '' }, extra || {});
}

function setup(markers) {
  const dom = new JSDOM('<!doctype html><body><div id="wbView-problems"></div></body>');
  const panelEl = dom.window.document.getElementById('wbView-problems');
  const ide = { open: true, activeView: 'problems', activeTabPath: '' };
  const state = { markers: markers || [] };
  const timers = createFakeTimers();
  const panel = createIdeProblemsPanel({
    setTimeoutFn: timers.setTimeout,
    clearTimeoutFn: timers.clearTimeout,
    getDom: () => ({}),
    getIde: () => ide,
    getMountEl: () => panelEl,
    isActivePanel: () => ide.open && ide.activeView === 'problems',
    actionButton,
    textField,
    editorHost: { getMarkers: () => state.markers, onMarkersChanged: () => ({ dispose() {} }) },
    requestRender: () => panel.renderPanel(),
    onReveal: () => {},
  });
  panel.bindEvents();
  panel.renderPanel();
  return { panelEl, panel, flushTimers: timers.runPending };
}

function withLspBridge(bridge, run) {
  const before = globalThis.rendererIdeLsp;
  globalThis.rendererIdeLsp = bridge;
  try {
    return run();
  } finally {
    if (before === undefined) delete globalThis.rendererIdeLsp;
    else globalThis.rendererIdeLsp = before;
  }
}

test('C9: a task marker repeating an lsp marker on the same file, line and message is hidden', () => {
  const { panelEl, panel } = setup([
    marker('src/a.ts', 8, 3, "Cannot find name 'x'.", { owner: 'lsp', source: 'ts', code: '2304' }),
    marker('src/a.ts', 8, 3, "  cannot find name 'X'  ", { owner: 'task' }),
    marker('src/a.ts', 8, 4, "Cannot find name 'x'.", { owner: 'task' }),
    marker('src/a.ts', 8, 3, 'Another problem', { owner: 'task' }),
    marker('src/b.ts', 8, 3, "Cannot find name 'x'.", { owner: 'task' }),
    marker('src/a.ts', 8, 3, "Cannot find name 'x'.", { owner: 'ts-worker' }),
  ]);
  const rows = [...panelEl.querySelectorAll('.ide-prb-row')].map((row) => row.dataset.idePrbPath + ':' + row.dataset.idePrbLine);
  assert.equal(rows.length, 5, 'only the one repeated task marker is gone');
  assert.equal(panel.getMarkerSnapshot().filter((m) => m.owner === 'task').length, 3);
  assert.equal(panel.getCounts().total, 5);
  assert.match(panelEl.querySelector('.ide-prb-row-source').textContent, /ts\(2304\)/, 'the lsp marker stays');
});

test('C9: a task marker with no lsp twin stays, and an lsp marker is never hidden by a task one', () => {
  const { panelEl } = setup([
    marker('src/a.ts', 8, 3, 'Same message', { owner: 'task' }),
    marker('src/a.ts', 8, 3, 'Same message', { owner: 'lsp' }),
    marker('src/c.ts', 8, 3, 'Only task', { owner: 'task' }),
  ]);
  assert.equal(panelEl.querySelectorAll('.ide-prb-row').length, 2);
});

test('C9: the empty hint names the running language servers; with none it keeps today\'s text', () => {
  const today = /Diagnostics from open TypeScript, JavaScript, JSON and CSS files, and problems found in Run output, appear here\./;
  withLspBridge({ readyLanguages: () => [], onStatus: () => () => {} }, () => {
    assert.match(setup([]).panelEl.querySelector('.ide-prb-empty-hint').textContent, today);
  });
  assert.match(setup([]).panelEl.querySelector('.ide-prb-empty-hint').textContent, today, 'no bridge at all');
  const hint = (languages) => withLspBridge({ readyLanguages: () => languages }, () => setup([]).panelEl.querySelector('.ide-prb-empty-hint').textContent);
  assert.equal(hint(['python']), 'Diagnostics from open files appear here: TypeScript, JavaScript, JSON and CSS, plus Python while their language servers run, and problems found in Run output.');
  assert.match(hint(['cpp', 'python']), /plus C and C\+\+ and Python while/);
  assert.match(hint(['cpp', 'python', 'rust']), /plus C and C\+\+, Python and Rust while/);
});

test('C9: the empty hint follows the servers starting and stops listening on dispose', () => {
  const state = { ready: [], listener: null, off: 0 };
  withLspBridge({
    readyLanguages: () => state.ready,
    onStatus: (listener) => { state.listener = listener; return () => { state.off += 1; }; },
  }, () => {
    const { panelEl, panel, flushTimers } = setup([]);
    assert.doesNotMatch(panelEl.textContent, /language servers run/);
    state.ready = ['rust'];
    state.listener({ language: 'rust', state: 'ready', reason: '' });
    flushTimers();
    assert.match(panelEl.querySelector('.ide-prb-empty-hint').textContent, /plus Rust while their language servers run/);
    panel.dispose();
    assert.equal(state.off, 1);
  });
});

test('C9: the pure helpers dedupe, word the language list and tolerate a missing or throwing bridge', () => {
  const markers = [
    { path: 'a.ts', line: 1, message: 'Boom.', owner: 'lsp' },
    { path: 'a.ts', line: 1, message: 'boom', owner: 'task' },
  ];
  assert.deepEqual(problemsLsp.dropRepeatedTaskMarkers(markers), [markers[0]]);
  const noServers = [markers[1]];
  assert.equal(problemsLsp.dropRepeatedTaskMarkers(noServers), noServers, 'no lsp marker returns the same array');
  assert.deepEqual(problemsLsp.readyServerLanguages(null), []);
  assert.deepEqual(problemsLsp.readyServerLanguages({ readyLanguages: () => { throw new Error('x'); } }), []);
  assert.equal(problemsLsp.languageListText(['python', 'nope']), 'Python', 'unknown languages are dropped');
  assert.equal(problemsLsp.languageListText(['rust', 'python']), 'Rust and Python');
  let bridge = null;
  let offs = 0;
  const binding = problemsLsp.createStatusBinding(() => bridge, () => {});
  binding.bind();
  bridge = { onStatus: () => 5 };
  binding.bind();
  binding.dispose();
  assert.equal(offs, 0, 'a non-function result is not an unsubscribe');
  bridge = { onStatus: () => () => { offs += 1; } };
  binding.bind();
  binding.bind();
  binding.dispose();
  binding.dispose();
  assert.equal(offs, 1, 'subscribed once, unsubscribed once');
});
