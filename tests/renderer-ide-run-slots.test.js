// new-test-file: the Run view's two slots (renderer-ide-run-slots.js, row 224 slice B5), a new module.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createIdeRunScripts } = require('../renderer/features/renderer-ide-run-scripts');
const { createRunSlots } = require('../renderer/features/renderer-ide-run-slots');

const flush = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeRunTask() {
  const data = [];
  const exit = [];
  let counter = 0;
  return {
    started: [], killed: [],
    onData(fn) { data.push(fn); return () => data.splice(data.indexOf(fn), 1); },
    onExit(fn) { exit.push(fn); return () => exit.splice(exit.indexOf(fn), 1); },
    async start(payload) { this.started.push(payload); counter += 1; return { ok: true, taskId: `run-${counter}`, cwd: 'C:/ws' }; },
    async kill(payload) { this.killed.push(payload); return { killed: true, terminationConfirmed: true }; },
    emitData(chunk, taskId) { data.slice().forEach((fn) => fn({ taskId, stream: 'stdout', chunk })); },
    emitExit(taskId, extra = {}) { exit.slice().forEach((fn) => fn({ taskId, code: 0, status: 'exited', ...extra })); },
  };
}

// The workspaceTargets bridge: main decides the slot from the kind and answers the task id.
function fakeTargets(runTask) {
  let counter = 0;
  return {
    calls: [],
    answer: null,
    async start(payload) {
      this.calls.push(payload);
      if (this.answer) return this.answer;
      counter += 1;
      const slot = payload.id.startsWith('b') ? 'build' : 'run';
      return { ok: true, taskId: `${slot}-t${counter}`, slot, cwd: 'C:/ws/crates/demo', id: payload.id, label: payload.id, display: `cargo ${payload.id}` };
    },
    runTask,
  };
}

function setup(opts = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="host"></div></body>');
  const host = dom.window.document.getElementById('host');
  const runTask = fakeRunTask();
  const targets = fakeTargets(runTask);
  const asked = [];
  const engine = createIdeRunScripts({
    getMountEl: () => host,
    isActivePanel: () => true,
    editorHost: { getActivePath: () => 'src/app.js', getActiveLanguageId: () => 'javascript', isDirty: () => false, focus() {} },
    getWorkspaceRunTaskApi: () => runTask,
    getWorkspaceTargetsApi: () => targets,
    getWorkspaceFsApi: () => ({ readFile: async () => ({ content: '{"scripts":{"dev":"x"}}' }) }),
    onAskJenny: (payload) => asked.push(payload),
    getRootPath: () => 'C:/ws',
    ...opts,
  });
  engine.bindEvents();
  const click = (selector) => host.querySelector(selector).dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  return { dom, host, runTask, targets, engine, asked, click };
}

const toolbarRows = (host) => host.querySelectorAll('.ide-run-panel .ide-terminal-toolbar');
const footerText = (host) => host.querySelector('.ide-task-footer-status')?.textContent || '';
const buildTarget = { id: 'build-demo', kind: 'build', label: 'demo', display: 'cargo build -p demo' };
const runTarget = { id: 'run-serve', kind: 'run', label: 'serve', display: 'cargo run' };

test('slot state starts empty for both slots', () => {
  const slots = createRunSlots({ getApi: () => null });
  assert.deepEqual(slots.get('build'), { taskId: '', label: '', status: 'idle', startedAt: 0 });
  assert.deepEqual(slots.get('run'), { taskId: '', label: '', status: 'idle', startedAt: 0 });
  assert.equal(slots.isRunning(), false);
});

test("with only a run live the toolbar is today's single row, markup unchanged", async () => {
  const h = setup();
  h.engine.renderRunPanel();
  // Today's toolbar, built the way the Run view built it before the slots existed.
  const actionButton = require('../renderer/inventory/action-button');
  const today = '<div class="ide-terminal-toolbar">'
    + '<span class="ide-terminal-status" data-ide-run-status></span>'
    + '<span class="ide-terminal-toolbar-actions">'
    + actionButton({ plain: true, className: 'ide-terminal-button', title: 'Stop the running task (kills the process tree)', trustedHtml: 'Stop', disabled: true, dataset: { 'ide-run-action': 'kill' } })
    + actionButton({ plain: true, className: 'ide-terminal-button', title: 'Clear run output', trustedHtml: 'Clear', dataset: { 'ide-run-action': 'clear' } })
    + '</span></div>';
  const parsed = h.dom.window.document.createElement('div');
  parsed.innerHTML = today;
  parsed.querySelector('[data-ide-run-status]').textContent = 'idle';
  assert.equal(h.host.querySelector('.ide-terminal-toolbar').outerHTML, parsed.firstChild.outerHTML);
  await h.engine.runActiveFile();
  assert.equal(toolbarRows(h.host).length, 1);
  assert.equal(h.host.querySelector('.ide-run-slots'), null);
  assert.equal(h.host.querySelector('[data-ide-run-status]').textContent, 'running');
  assert.equal(h.host.querySelector('[data-ide-run-action="kill"]').disabled, false);
});

test('a live build shows two rows, each with its own Stop, and each Stop ends only its own task', async () => {
  const h = setup();
  await h.engine.runActiveFile(); // run-1 in the run slot
  const started = await h.engine.runTarget(buildTarget);
  assert.equal(started.started, true);
  const wrapper = h.host.querySelector('.ide-run-slots');
  assert.ok(wrapper, 'two rows share one wrapper');
  assert.equal(wrapper.querySelectorAll('.ide-terminal-toolbar').length, 2);
  const [buildRow, runRow] = wrapper.querySelectorAll('.ide-terminal-toolbar');
  assert.equal(buildRow.querySelector('.ide-terminal-status').textContent, 'Build · demo · running');
  assert.match(runRow.querySelector('.ide-terminal-status').textContent, /^Run · node app\.js · running$/);
  assert.equal(buildRow.querySelectorAll('[data-ide-run-action="kill"]').length, 1);
  assert.equal(buildRow.querySelector('[data-ide-run-action="clear"]'), null, 'Clear sits on the run row only');
  assert.ok(runRow.querySelector('[data-ide-run-action="clear"]'));
  assert.deepEqual(h.targets.calls, [{ id: 'build-demo' }], 'the renderer sends the id only');

  h.click('[data-ide-run-slot="build"][data-ide-run-action="kill"]');
  await flush();
  assert.deepEqual(h.runTask.killed, [{ taskId: 'build-t1' }]);
  assert.equal(h.engine.isRunning(), true, 'the run is still live');
  h.click('.ide-run-slots [data-ide-run-slot="run"][data-ide-run-action="kill"]');
  await flush();
  assert.deepEqual(h.runTask.killed, [{ taskId: 'build-t1' }, { taskId: 'run-1' }]);
});

test('both tasks write into one scrollback in arrival order, each start with its command line', async () => {
  const h = setup();
  await h.engine.runTarget(runTarget);
  await h.engine.runTarget(buildTarget);
  h.runTask.emitData('serving\n', 'run-t1');
  h.runTask.emitData('compiling\n', 'build-t2');
  h.runTask.emitData('request\n', 'run-t1');
  await flush();
  const text = h.host.querySelector('[data-ide-run-scrollback]').textContent;
  assert.match(text, /^> cargo run\n/);
  assert.ok(text.indexOf('> cargo build -p demo') < text.indexOf('compiling'));
  assert.ok(text.indexOf('serving') < text.indexOf('compiling') && text.indexOf('compiling') < text.indexOf('request'));
});

test('a second build is refused in the footer line and nothing else changes', async () => {
  const h = setup();
  await h.engine.runTarget(buildTarget);
  h.runTask.emitData('compiling\n', 'build-t1');
  await flush();
  const before = h.host.querySelector('[data-ide-run-scrollback]').textContent;
  const second = await h.engine.runTarget(buildTarget);
  assert.equal(second.started, false);
  assert.equal(footerText(h.host), 'A build is already running. Stop it, or wait for it to finish.');
  assert.equal(h.targets.calls.length, 1, 'main was not asked again');
  assert.equal(h.host.querySelector('[data-ide-run-scrollback]').textContent, before);
  assert.equal(h.host.querySelector('.ide-run-slots .ide-terminal-status').textContent, 'Build · demo · running');
});

test('a refusal from main shows its message in the footer and starts nothing', async () => {
  const h = setup();
  await h.engine.runActiveFile();
  h.targets.answer = { ok: false, code: 'target_unusable', message: 'This target cannot be run as written.' };
  const result = await h.engine.runTarget(buildTarget);
  assert.equal(result.started, false);
  assert.equal(footerText(h.host), 'This target cannot be run as written.');
  assert.equal(h.host.querySelector('.ide-run-slots'), null, 'still the single row');
  assert.equal(h.engine.isRunning(), true, 'the run is untouched');
});

test('the footer names the task that ended last, and Run again restarts that target by id', async () => {
  const h = setup();
  await h.engine.runTarget(runTarget);
  const build = await h.engine.runTarget(buildTarget);
  h.runTask.emitExit('build-t2', { code: 2 });
  await flush();
  const outcome = await build.outcome;
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, 2);
  assert.match(footerText(h.host), /^Build · demo: Exited with code 2 after /);
  assert.ok(h.host.querySelector('.ide-run-slots'), 'the build just ended beside a live run: two rows stay');
  assert.match(h.host.querySelector('.ide-run-slots .ide-terminal-status').textContent, /^Build · demo · idle$/);
  h.click('[data-ide-task-footer-action="ask"]');
  assert.equal(h.asked.length, 1);
  assert.match(h.asked[0].title, /demo/);
  assert.match(h.asked[0].title, /cargo build -p demo/);
  h.click('[data-ide-task-footer-action="rerun"]');
  await flush();
  assert.deepEqual(h.targets.calls.map((call) => call.id), ['run-serve', 'build-demo', 'build-demo']);

  h.runTask.emitExit('run-t1', { code: 0 });
  h.runTask.emitExit('build-t3', { code: 0 });
  await flush();
  assert.match(footerText(h.host), /^Build · demo: Exited with code 0/);
  assert.equal(h.host.querySelector('.ide-run-slots'), null, 'nothing live: back to one row');
});

test('a target run passes its matcher and folder to the problem parser', async () => {
  const h = setup();
  const begun = [];
  const problems = h.engine.getTaskProblems();
  const original = problems.beginRun;
  problems.beginRun = (key, options) => { begun.push({ key, options }); return original(key, options); };
  await h.engine.runTarget({ ...buildTarget, problemMatcher: 'rustc' });
  assert.equal(begun.length, 1);
  assert.deepEqual(
    { rootPath: begun[0].options.rootPath, cwdPath: begun[0].options.cwdPath, lane: begun[0].options.lane },
    { rootPath: 'C:/ws', cwdPath: 'C:/ws/crates/demo', lane: 'build' },
  );
});

test('Clear and a root switch reset both slots', async () => {
  const h = setup();
  await h.engine.runTarget(runTarget);
  await h.engine.runTarget(buildTarget);
  h.engine.resetForRoot();
  await flush();
  assert.equal(h.engine.isRunning(), false);
  assert.equal(h.host.querySelector('.ide-run-slots'), null);
  h.runTask.emitData('late\n', 'build-t2');
  await flush();
  assert.equal(h.host.querySelector('[data-ide-run-scrollback]').textContent, '');
});
