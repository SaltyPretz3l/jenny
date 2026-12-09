'use strict';
// new-test-file: row 224 C7, which run targets the debugger offers and the launch each becomes (a new main-side module).

const assert = require('node:assert/strict');
const test = require('node:test');

const { debugKindOf, launchForTarget } = require('../services/workspace-debug-targets');

const ROOT = 'C:\\proj';
const where = { root: ROOT, platform: 'win32' };

function launchTarget(overrides = {}) {
  return {
    id: 'vscode-launch:.vscode/launch.json:App', label: 'App', kind: 'run', source: 'vscode-launch', file: '.vscode/launch.json',
    cwd: '.', argv: ['${workspaceFolder}/src/app.py', '--fast'], debug: { type: 'debugpy', request: 'launch' }, ...overrides,
  };
}

test('launch entries map by their debug type; an unknown or Windows-only type is refused with its own code', () => {
  assert.deepEqual(debugKindOf(launchTarget()), { ok: true, languageId: 'python' });
  assert.deepEqual(debugKindOf(launchTarget({ debug: { type: 'pwa-node', request: 'launch' } })), { ok: true, languageId: 'javascript' });
  assert.deepEqual(debugKindOf(launchTarget({ debug: { type: 'lldb', request: 'launch' } })), { ok: true, languageId: 'cpp' });
  assert.deepEqual(debugKindOf(launchTarget({ debug: { type: 'cppvsdbg', request: 'launch' } })), { ok: false, code: 'unsupported_debugger' });
  assert.deepEqual(debugKindOf(launchTarget({ debug: { type: 'toString', request: 'launch' } })), { ok: false, code: 'unsupported_debugger' });
  assert.equal(debugKindOf(launchTarget({ debug: { type: 'python', request: 'attach' } })).ok, false);
});

test('a launch entry keeps its program and arguments, project-relative, with the folder only when it is not the root', () => {
  const target = launchTarget({ cwd: 'src' });
  const expanded = { ...target, argv: ['C:\\proj/src/app.py', '--fast'], cwd: 'C:\\proj\\src' };
  assert.deepEqual(launchForTarget(target, expanded, where), {
    ok: true, languageId: 'python', program: 'src/app.py', args: ['--fast'], cwd: 'src', envIgnored: false,
  });
  const atRoot = launchForTarget(launchTarget(), { ...launchTarget(), argv: ['main.py'], cwd: ROOT }, where);
  assert.equal(atRoot.program, 'main.py', 'a relative program is read from the root');
  assert.equal('cwd' in atRoot, false);
});

test('a program or folder outside the project is refused; an unexpanded target is unusable', () => {
  const target = launchTarget();
  assert.deepEqual(launchForTarget(target, { ...target, argv: ['D:\\other\\app.py'], cwd: ROOT }, where), { ok: false, code: 'outside_project' });
  assert.deepEqual(launchForTarget(target, { ...target, argv: ['..\\up.py'], cwd: ROOT }, where), { ok: false, code: 'outside_project' });
  assert.deepEqual(launchForTarget(target, { ...target, argv: ['app.py'], cwd: 'C:\\elsewhere' }, where), { ok: false, code: 'outside_project' });
  assert.deepEqual(launchForTarget(target, null, where), { ok: false, code: 'target_unusable' });
});

test('a target with its own environment says it is not applied, without naming it', () => {
  const target = launchTarget({ env: { TOKEN: 'x' } });
  const answer = launchForTarget(target, { ...target, argv: ['app.py'], cwd: ROOT }, where);
  assert.equal(answer.envIgnored, true);
  assert.ok(!JSON.stringify(answer).includes('TOKEN'));
});

test('a CMake executable is debugged as C++ with no arguments', () => {
  const target = { id: 'cmake:app:run', label: 'app', kind: 'run', source: 'cmake-file-api', file: 'build/.cmake/api/v1/reply/index.json', cwd: '.', argv: ['build/app.exe'] };
  assert.deepEqual(launchForTarget(target, { ...target, cwd: ROOT }, where), { ok: true, languageId: 'cpp', program: 'build/app.exe', args: [], envIgnored: false });
});

test('a Cargo run target becomes its built file under target/debug, .exe on Windows only', () => {
  const bin = { id: 'cargo:Cargo.toml:demo:bin/tool', label: 'run tool', kind: 'run', source: 'cargo', file: 'Cargo.toml', cwd: '.', argv: ['cargo', 'run', '-p', 'demo', '--bin', 'tool'] };
  assert.equal(launchForTarget(bin, { ...bin, cwd: ROOT }, where).program, 'target/debug/tool.exe');
  assert.equal(launchForTarget(bin, { ...bin, cwd: '/proj' }, { root: '/proj', platform: 'linux' }).program, 'target/debug/tool');
  const example = { ...bin, argv: ['cargo', 'run', '-p', 'demo', '--example', 'hello'] };
  assert.equal(launchForTarget(example, { ...example, cwd: ROOT }, where).program, 'target/debug/examples/hello.exe');
  assert.equal(launchForTarget(example, { ...example, cwd: ROOT }, where).languageId, 'rust');
  assert.equal(debugKindOf({ ...bin, argv: ['cargo', 'run', '-p', 'demo', '--bin', '../x'] }).ok, false, 'a bin name that is a path is refused');
});

test('builds, tests, scripts and shell lines are not offered', () => {
  assert.equal(debugKindOf({ kind: 'build', source: 'cargo', argv: ['cargo', 'build'] }).ok, false);
  assert.equal(debugKindOf({ kind: 'test', source: 'cargo', argv: ['cargo', 'test'] }).ok, false);
  assert.equal(debugKindOf({ kind: 'run', source: 'npm', argv: ['npm', 'run', 'dev'] }).ok, false);
  assert.equal(debugKindOf({ kind: 'run', source: 'vscode-tasks', command: 'make run' }).ok, false);
  assert.equal(debugKindOf(null).ok, false);
});
