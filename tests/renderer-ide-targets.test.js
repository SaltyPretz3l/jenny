// new-test-file: the status-bar target item and its picker (renderer-ide-targets.js, row 224 slice B5), a new module.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createIdeTargets, statusView, footerLine } = require('../renderer/features/renderer-ide-targets');

const flush = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

const TARGETS = [
  { id: 'npm:dev', label: 'dev', kind: 'run', source: 'npm', file: 'package.json', display: 'npm run dev', dependsOn: [], runnable: true },
  { id: 'cargo:build', label: 'demo', kind: 'build', source: 'cargo', file: 'Cargo.toml', display: 'cargo build -p demo', dependsOn: [], runnable: true },
  { id: 'cmake:conf', label: 'windows-debug', kind: 'configure', source: 'cmake-presets', file: 'CMakePresets.json', display: 'cmake --preset windows-debug', dependsOn: [], runnable: true },
  { id: 'cargo:test', label: 'demo', kind: 'test', source: 'cargo', file: 'Cargo.toml', display: 'cargo test -p demo', dependsOn: [], runnable: true },
  { id: 'tasks:serve', label: 'serve', kind: 'run', source: 'vscode-tasks', file: '.vscode/tasks.json', display: 'node server.js', dependsOn: ['compile', 'lint'], runnable: true },
  { id: 'tasks:compile', label: 'compile', kind: 'build', source: 'vscode-tasks', file: '.vscode/tasks.json', display: 'tsc -b', dependsOn: [], runnable: true },
  { id: 'tasks:lint', label: 'lint', kind: 'test', source: 'vscode-tasks', file: '.vscode/tasks.json', display: 'eslint .', dependsOn: [], runnable: true },
  { id: 'tasks:odd', label: 'odd', kind: 'build', source: 'vscode-tasks', file: '.vscode/tasks.json', display: 'echo "x"', dependsOn: [], runnable: false },
];

// A Run view stand-in: each start is held until the test settles it with an exit code.
function fakeRunScripts() {
  const runs = [];
  return {
    runs,
    notices: [],
    runTarget(target) {
      let settle;
      const outcome = new Promise((resolve) => { settle = (code) => resolve({ ok: code === 0, code, stopped: false, startFailed: false }); });
      runs.push({ id: target.id, settle });
      return Promise.resolve({ started: true, outcome });
    },
    showNotice(text) { this.notices.push(text); },
  };
}

function setup({ reply, enabled = true, root = 'C:/ws', debug = null } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="stage"></div></body>');
  const doc = dom.window.document;
  const stage = doc.getElementById('stage');
  const api = {
    lists: 0,
    reply: reply || { ok: true, targets: TARGETS, skipped: [], skippedCount: 0, truncated: false },
    async list() { this.lists += 1; return this.reply; },
  };
  const runScripts = fakeRunScripts();
  let renders = 0;
  let rootKey = root;
  const targets = createIdeTargets({
    getDom: () => ({ ideEditorStage: stage }),
    getApi: () => api,
    getRunScripts: () => runScripts,
    getRootKey: () => rootKey,
    isEnabled: () => enabled,
    requestStatusRender: () => { renders += 1; },
    getDebug: () => debug,
  });
  const input = () => stage.querySelector('[data-ide-target-picker-input]');
  const key = (name, extra = {}) => input().dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...extra }));
  return {
    dom, doc, stage, api, runScripts, targets, input, key,
    renders: () => renders,
    setRoot: (next) => { rootKey = next; },
    results: () => stage.querySelector('.ide-picker-results'),
  };
}

test('statusView: none, active, running and switched off', () => {
  assert.equal(statusView({ hasRoot: false }), null);
  assert.deepEqual(
    (({ text, tone, disabled }) => ({ text, tone, disabled }))(statusView({ hasRoot: true, enabled: true, label: '' })),
    { text: 'Target: none', tone: 'muted', disabled: false },
  );
  const active = statusView({ hasRoot: true, enabled: true, label: 'demo' });
  assert.equal(active.text, 'Target: demo');
  assert.equal(active.tone, 'muted');
  assert.ok(active.title);
  assert.equal(statusView({ hasRoot: true, enabled: true, label: 'demo', running: true }).tone, 'active');
  const off = statusView({ hasRoot: true, enabled: false, label: 'demo' });
  assert.equal(off.disabled, true);
  assert.equal(off.title, 'Project targets are switched off.');
  assert.equal(off.text, 'Target: none');
});

test('footerLine: the keys, and the skipped count with at most three reasons', () => {
  assert.equal(footerLine({ skipped: [], skippedCount: 0 }), 'Enter: make active · Ctrl+Enter: start now');
  const skipped = [
    { reason: 'parse_error' }, { reason: 'parse_error' }, { reason: 'unsupported_form' },
  ];
  assert.equal(footerLine({ skipped, skippedCount: 3 }), 'Enter: make active · Ctrl+Enter: start now · 3 entries skipped (2 parse errors, 1 unsupported)');
  const many = [
    { reason: 'parse_error' }, { reason: 'unsupported_glob' }, { reason: 'needs_arguments' }, { reason: 'needs_arguments' },
    { reason: 'outside_root' }, { reason: 'unreadable' },
  ];
  const line = footerLine({ skipped: many, skippedCount: 30 });
  assert.match(line, /· 30 entries skipped \(/);
  assert.equal(line.slice(line.indexOf('(') + 1, -1).split(', ').length, 3, 'three reasons at most');
  assert.match(line, /\(2 need arguments, /);
  assert.equal(footerLine({ skipped: [{ reason: 'parse_error' }], skippedCount: 1 }), 'Enter: make active · Ctrl+Enter: start now · 1 entry skipped (1 parse error)');
});

test('the picker groups Configure, Build, Run, Test in that order, with the command and source on each row', async () => {
  const h = setup();
  await h.targets.openPicker();
  await flush();
  const overlay = h.stage.querySelector('.ide-picker-overlay');
  assert.ok(overlay.querySelector('.ide-quick-open-panel.ide-target-panel'));
  const headings = [...h.results().querySelectorAll('.ide-target-group')].map((el) => el.textContent);
  assert.deepEqual(headings, ['Configure', 'Build', 'Run', 'Test']);
  const rows = [...h.results().querySelectorAll('[data-ide-target-index]')];
  assert.deepEqual(rows.map((row) => row.querySelector('.ide-picker-name').textContent), ['windows-debug', 'demo', 'compile', 'odd', 'dev', 'serve', 'demo', 'lint']);
  assert.equal(rows[1].querySelector('.ide-picker-path').textContent, 'cargo build -p demo');
  assert.equal(rows[1].querySelector('.ide-target-source').textContent, 'Cargo');
  assert.equal(rows[0].querySelector('.ide-target-source').textContent, 'CMake presets');
  assert.equal(rows[2].querySelector('.ide-target-source').textContent, 'VS Code tasks');
  const odd = rows[3];
  assert.ok(odd.classList.contains('ide-target-row--off'), 'a target that cannot run is greyed');
  assert.match(odd.getAttribute('title'), /cannot be run as written/);
  assert.equal(h.results().lastElementChild.textContent, 'Enter: make active · Ctrl+Enter: start now');
});

test('a group with no entries is left out, and typing filters by label and command', async () => {
  const h = setup({ reply: { ok: true, targets: TARGETS.filter((t) => t.kind === 'build' || t.kind === 'test'), skipped: [{ reason: 'parse_error' }], skippedCount: 1 } });
  await h.targets.openPicker();
  await flush();
  assert.deepEqual([...h.results().querySelectorAll('.ide-target-group')].map((el) => el.textContent), ['Build', 'Test']);
  assert.match(h.results().lastElementChild.textContent, /1 entry skipped \(1 parse error\)$/);
  h.input().value = 'eslint';
  h.input().dispatchEvent(new h.dom.window.Event('input', { bubbles: true }));
  const rows = [...h.results().querySelectorAll('[data-ide-target-index]')];
  assert.deepEqual(rows.map((row) => row.querySelector('.ide-picker-name').textContent), ['lint']);
  assert.deepEqual([...h.results().querySelectorAll('.ide-target-group')].map((el) => el.textContent), ['Test']);
});

test('arrow keys move the selection without repeating a heading', async () => {
  const h = setup();
  await h.targets.openPicker();
  await flush();
  h.key('ArrowDown');
  h.key('ArrowDown');
  assert.equal(h.results().querySelectorAll('.ide-target-group').length, 4);
  assert.equal(h.results().querySelector('.ide-picker-row--selected .ide-picker-name').textContent, 'compile');
});

test('Enter makes the selected target active; Ctrl+Enter also starts it', async () => {
  const h = setup();
  await h.targets.openPicker();
  await flush();
  h.key('ArrowDown'); // demo (build)
  h.key('Enter');
  await flush();
  assert.equal(h.targets.getStatus().text, 'Target: demo');
  assert.equal(h.runScripts.runs.length, 0, 'Enter alone starts nothing');
  assert.ok(h.stage.querySelector('.ide-picker-overlay').classList.contains('hidden'));

  await h.targets.openPicker();
  await flush();
  h.key('Enter', { ctrlKey: true }); // windows-debug (configure)
  await flush();
  assert.equal(h.targets.getStatus().text, 'Target: windows-debug');
  assert.deepEqual(h.runScripts.runs.map((run) => run.id), ['cmake:conf']);
  assert.equal(h.targets.getStatus().tone, 'active', 'running while its task runs');
  h.runScripts.runs[0].settle(0);
  await flush();
  assert.equal(h.targets.getStatus().tone, 'muted');
});

test('the active target is kept per project root; an id no longer listed reads none', async () => {
  const h = setup();
  await h.targets.setActive('cargo:build');
  assert.equal(h.targets.getStatus().text, 'Target: demo');
  h.setRoot('C:/other');
  assert.equal(h.targets.getStatus().text, 'Target: none');
  h.setRoot('C:/ws');
  assert.equal(h.targets.getStatus().text, 'Target: demo');
  h.api.reply = { ok: true, targets: TARGETS.filter((t) => t.id !== 'cargo:build'), skipped: [], skippedCount: 0 };
  await h.targets.refresh();
  assert.equal(h.targets.getStatus().text, 'Target: none');
  h.setRoot('');
  assert.equal(h.targets.getStatus(), null, 'no project, no item');
});

test('buildActive: no active target answers false so Ctrl+Shift+B falls back', async () => {
  const h = setup();
  assert.equal(await h.targets.buildActive(), false);
  assert.equal(h.runScripts.runs.length, 0);
});

test('buildActive starts a build target; for a run target only its build dependencies, one after another', async () => {
  const h = setup();
  await h.targets.setActive('cargo:build');
  assert.equal(await h.targets.buildActive(), true);
  assert.deepEqual(h.runScripts.runs.map((run) => run.id), ['cargo:build']);
  h.runScripts.runs[0].settle(0);

  await h.targets.setActive('tasks:serve');
  const pending = h.targets.buildActive();
  await flush();
  assert.deepEqual(h.runScripts.runs.map((run) => run.id), ['cargo:build', 'tasks:compile'], 'lint is a test, not a build');
  h.runScripts.runs[1].settle(0);
  assert.equal(await pending, true);
  assert.equal(h.runScripts.runs.length, 2, 'the run target itself is not started');
});

test('buildActive on a run target with nothing to build says so in the Run view', async () => {
  const h = setup();
  await h.targets.setActive('npm:dev');
  assert.equal(await h.targets.buildActive(), true);
  assert.deepEqual(h.runScripts.notices, ['This target has nothing to build.']);
  assert.equal(h.runScripts.runs.length, 0);
});

test('startActive builds first, then runs; a failed build stops the run from starting', async () => {
  const h = setup();
  await h.targets.setActive('tasks:serve');
  let pending = h.targets.startActive();
  await flush();
  assert.deepEqual(h.runScripts.runs.map((run) => run.id), ['tasks:compile']);
  assert.equal(h.targets.getStatus().tone, 'active', 'a build it started counts as running');
  h.runScripts.runs[0].settle(0);
  await pending;
  await flush();
  assert.deepEqual(h.runScripts.runs.map((run) => run.id), ['tasks:compile', 'tasks:serve']);

  pending = h.targets.startActive();
  await flush();
  assert.equal(h.runScripts.runs[2].id, 'tasks:compile');
  h.runScripts.runs[2].settle(2);
  await pending;
  await flush();
  assert.equal(h.runScripts.runs.length, 3, 'the failed build kept the run from starting');
});

test('startActive on a build target is the same as buildActive', async () => {
  const h = setup();
  await h.targets.setActive('cargo:build');
  await h.targets.startActive();
  assert.deepEqual(h.runScripts.runs.map((run) => run.id), ['cargo:build']);
});

test('empty and failure states are one plain line', async () => {
  const cases = [
    [{ ok: true, targets: [], skipped: [], skippedCount: 0 }, 'No targets found in this project.'],
    [{ ok: false, code: 'helper_unavailable' }, 'The helper that reads targets is not available.'],
    [{ ok: false, code: 'disabled' }, 'Project targets are switched off.'],
  ];
  for (const [reply, line] of cases) {
    const h = setup({ reply });
    await h.targets.openPicker();
    await flush();
    assert.equal(h.results().textContent, line);
    assert.equal(h.results().children.length, 1);
  }
  const off = setup({ reply: { ok: false, code: 'disabled' } });
  await off.targets.openPicker();
  await flush();
  assert.equal(off.targets.getStatus().disabled, true, 'main said off: the item greys');
});

test('a hostile label is escaped in the list', async () => {
  const h = setup({ reply: { ok: true, targets: [{ ...TARGETS[1], label: '<img src=x onerror=1>' }], skipped: [], skippedCount: 0 } });
  await h.targets.openPicker();
  await flush();
  assert.equal(h.results().querySelector('img'), null);
  assert.equal(h.results().querySelector('.ide-picker-name').textContent, '<img src=x onerror=1>');
});

// Row 224 C7: Debug beside Run.
const DEBUG_TARGETS = [
  { id: 'cargo:build', label: 'demo', kind: 'build', source: 'cargo', file: 'Cargo.toml', display: 'cargo build -p demo', dependsOn: [], runnable: true },
  { id: 'cargo:bin/tool', label: 'run tool', kind: 'run', source: 'cargo', file: 'Cargo.toml', display: 'cargo run -p demo --bin tool', dependsOn: [], runnable: true, debuggable: true },
  { id: 'npm:dev', label: 'dev', kind: 'run', source: 'npm', file: 'package.json', display: 'npm run dev', dependsOn: [], runnable: true, debuggable: false },
];

function fakeDebug() {
  return { started: [], startTarget(target) { this.started.push(target.id); return Promise.resolve({ ok: true }); } };
}

test('debugActive builds a Cargo binary\'s package first, then debugs it; a failed build does not debug', async () => {
  const debug = fakeDebug();
  const h = setup({ reply: { ok: true, targets: DEBUG_TARGETS, skipped: [], skippedCount: 0 }, debug });
  assert.equal(await h.targets.debugActive(), false, 'no active target: the caller offers the list');
  await h.targets.setActive('cargo:bin/tool');
  let pending = h.targets.debugActive();
  await flush();
  assert.deepEqual(h.runScripts.runs.map((run) => run.id), ['cargo:build']);
  h.runScripts.runs[0].settle(0);
  assert.deepEqual(await pending, { ok: true });
  assert.deepEqual(debug.started, ['cargo:bin/tool']);
  pending = h.targets.debugActive();
  await flush();
  h.runScripts.runs[1].settle(101);
  assert.deepEqual(await pending, { ok: false, code: 'build_failed' });
  assert.equal(debug.started.length, 1);
});

test('a project switch while the builds run starts nothing more in the new project (JB-510)', async () => {
  const debug = fakeDebug();
  const h = setup({ reply: { ok: true, targets: DEBUG_TARGETS, skipped: [], skippedCount: 0 }, debug });
  await h.targets.setActive('cargo:bin/tool');
  const pending = h.targets.debugActive();
  await flush();
  h.setRoot('C:/other');
  h.runScripts.runs[0].settle(0);
  assert.deepEqual(await pending, { ok: false, code: 'build_failed' });
  assert.deepEqual(debug.started, []);
  assert.equal(h.runScripts.runs.length, 1);
});

test('debugActive on a target the debugger cannot start says so and starts nothing', async () => {
  const debug = fakeDebug();
  const h = setup({ reply: { ok: true, targets: DEBUG_TARGETS, skipped: [], skippedCount: 0 }, debug });
  await h.targets.setActive('npm:dev');
  assert.deepEqual(await h.targets.debugActive(), { ok: false, code: 'not_debuggable' });
  assert.equal(h.runScripts.notices.length, 1);
  assert.equal(h.runScripts.runs.length + debug.started.length, 0);
});

test('Shift+Enter in the list makes a debuggable target active and debugs it; the last line names the key', async () => {
  const debug = fakeDebug();
  const h = setup({ reply: { ok: true, targets: DEBUG_TARGETS, skipped: [], skippedCount: 0 }, debug });
  await h.targets.openPicker();
  await flush();
  assert.match(h.results().textContent, /Shift\+Enter: debug/);
  h.key('ArrowDown'); // run tool
  h.key('Enter', { shiftKey: true });
  await flush();
  assert.equal(h.targets.getStatus().text, 'Target: run tool');
  h.runScripts.runs[0].settle(0);
  await flush();
  assert.deepEqual(debug.started, ['cargo:bin/tool']);
  assert.equal(footerLine({ targets: TARGETS, skippedCount: 0 }), 'Enter: make active · Ctrl+Enter: start now', 'no debug key without a debuggable target');
});
