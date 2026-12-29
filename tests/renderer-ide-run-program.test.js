// new-test-file: renderer-ide-run-scripts.test.js is at its line ceiling.
const test = require('node:test');
const assert = require('node:assert/strict');

const { createIdeRunScripts } = require('../renderer/features/renderer-ide-run-scripts');

function programHarness(opts = {}) {
  const terminal = { opened: [], sent: [] };
  const toasts = []; const saved = []; const tasks = [];
  const engine = createIdeRunScripts({
    platform: 'win32',
    editorHost: { getActivePath: () => opts.path || '', getActiveLanguageId: () => 'plaintext', isDirty: () => opts.dirty === true, focus() {} },
    getWorkspaceRunTaskApi: () => ({ start: async (task) => { tasks.push(task.command); return { ok: true, taskId: 'run-1' }; }, kill: async () => ({}), onData: () => () => {}, onExit: () => () => {} }),
    saveFile: async (path) => { saved.push(path); return true; },
    showToastMessage: (message) => toasts.push(message),
    openTaskTerminal: async (options) => {
      terminal.opened.push(options);
      return opts.handle !== undefined ? opts.handle : { sendCommand: async (build) => { terminal.sent.push(build(opts.shell || 'powershell.exe')); return opts.sent !== false; } };
    },
    ...(opts.engine || {}),
  });
  return { engine, terminal, toasts, saved, tasks };
}

test('an .exe runs in its own terminal, in its own folder, and not as a run task', async () => {
  for (const [shell, line] of [
    ['powershell.exe', "& '.\\My Tool.exe'; exit $LASTEXITCODE"],
    ['C:\\Windows\\System32\\cmd.exe', 'call ".\\My Tool.exe" & exit'],
    ['C:/Program Files/Git/bin/bash.exe', "'./My Tool.exe'; exit"],
  ]) {
    const h = programHarness({ shell });
    assert.equal(h.engine.canRunFile('build/out/My Tool.exe'), true);
    assert.equal(await h.engine.runFile('build/out/My Tool.exe'), true);
    assert.deepEqual(h.terminal.opened, [{ cwd: 'build/out' }]);
    assert.deepEqual(h.terminal.sent, [line]);
    assert.equal(h.tasks.length, 0);
  }
  const top = programHarness();
  await top.engine.runFile('setup.bat');
  assert.deepEqual(top.terminal.opened, [{ cwd: '' }], 'a program at the top runs in the Workspace folder');
});

test('a program name cannot end its quotes, with straight or curly ones', async () => {
  const h = programHarness();
  await h.engine.runFile("a'b\u2019; calc; \u2018.exe");
  assert.deepEqual(h.terminal.sent, ["& '.\\a''b\u2019\u2019; calc; \u2018\u2018.exe'; exit $LASTEXITCODE"]);
});

test('no free terminal, a failed start and a refused line each say the program did not run', async () => {
  for (const [opts, words] of [[{ handle: null }, /in use/], [{ handle: false }, /could not start/], [{ sent: false }, /could not be run/]]) {
    const h = programHarness(opts);
    assert.equal(await h.engine.runFile('tool.exe'), false);
    assert.match(h.toasts.join(' '), words);
  }
});

test('Run is offered for scripts and Windows programs only, and saves an open script first', async () => {
  const h = programHarness({ dirty: true });
  for (const path of ['', 'README.md', 'outside://1/tool.exe', 'photo.png']) assert.equal(h.engine.canRunFile(path), false, path);
  await h.engine.runFile('tools/job.py');
  assert.deepEqual(h.saved, ['tools/job.py']);
  assert.deepEqual(h.tasks, ["python 'tools/job.py'"]);
  assert.equal(programHarness({ engine: { platform: 'linux' } }).engine.canRunFile('tool.exe'), false);
  assert.equal(programHarness({ engine: { openTaskTerminal: undefined } }).engine.canRunFile('tool.exe'), false, 'no terminal, no Run');
  const open = programHarness({ path: 'scripts/setup.ps1' });
  await open.engine.runActiveFile();
  assert.deepEqual(open.terminal.opened, [{ cwd: 'scripts' }], 'Run this file does the same');
});
