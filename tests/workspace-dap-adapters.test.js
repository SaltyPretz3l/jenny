'use strict';
// new-test-file: services/workspace-dap-adapters.js is a new surface

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  KINDS, PREFERENCE_KEYS, kindsForLanguage, launchArguments, overridesFromPreferences, resolveAdapterForLanguage, resolveDebugAdapter,
} = require('../services/workspace-dap-adapters');

const WIN = process.platform === 'win32';
const exe = (name) => (WIN ? `${name}.exe` : name);

function tempDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-dap-adapters-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFile(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  fs.chmodSync(file, 0o755);
  return file;
}

// A tools folder that is the whole PATH.
function layout(t) {
  const tools = path.join(tempDir(t), 'tools');
  fs.mkdirSync(tools);
  const find = (kind, extra = {}) => resolveDebugAdapter({ kind, env: { PATH: tools }, ...extra });
  const forLanguage = (languageId, extra = {}) => resolveAdapterForLanguage({ languageId, env: { PATH: tools }, ...extra });
  return { tools, find, forLanguage };
}

test('a language maps to its adapter kinds in preference order', () => {
  assert.deepEqual([...KINDS], ['python', 'node', 'lldb', 'gdb']);
  assert.deepEqual(kindsForLanguage('python'), ['python']);
  for (const id of ['javascript', 'typescript', 'javascriptreact', 'typescriptreact']) assert.deepEqual(kindsForLanguage(id), ['node'], id);
  for (const id of ['c', 'cpp', 'rust']) assert.deepEqual(kindsForLanguage(id), ['lldb', 'gdb'], id);
  for (const id of ['go', '', undefined, null, 'toString', '__proto__']) assert.deepEqual(kindsForLanguage(id), [], String(id));
  const first = kindsForLanguage('cpp');
  first.push('x');
  assert.deepEqual(kindsForLanguage('cpp'), ['lldb', 'gdb'], 'a fresh array every time');
});

test('each adapter is a program on the PATH of the environment it runs in', (t) => {
  const { tools, find } = layout(t);
  assert.deepEqual(find('python'), { ok: false, code: 'not_found', hint: 'install_debugpy' });
  assert.deepEqual(find('node'), { ok: false, code: 'not_found', hint: 'install_node' });
  assert.deepEqual(find('lldb'), { ok: false, code: 'not_found', hint: 'install_lldb_dap' });
  assert.deepEqual(find('gdb'), { ok: false, code: 'not_found', hint: 'install_gdb' });

  const python = writeFile(path.join(tools, exe('python')));
  const node = writeFile(path.join(tools, exe('node')));
  const lldb = writeFile(path.join(tools, exe('lldb-dap')));
  const gdb = writeFile(path.join(tools, exe('gdb')));
  assert.deepEqual(find('python'), {
    ok: true, adapter: { kind: 'python', mode: 'adapter', program: python, args: ['-m', 'debugpy.adapter'], label: 'debugpy', source: 'path' },
  });
  assert.deepEqual(find('node'), {
    ok: true, adapter: { kind: 'node', mode: 'inspector', program: node, args: [], label: 'Node.js', source: 'path' },
  });
  assert.deepEqual(find('lldb'), {
    ok: true, adapter: { kind: 'lldb', mode: 'adapter', program: lldb, args: [], label: 'lldb-dap', source: 'path' },
  });
  assert.deepEqual(find('gdb'), {
    ok: true, adapter: { kind: 'gdb', mode: 'adapter', program: gdb, args: ['--interpreter=dap', '--quiet'], label: 'gdb', source: 'path' },
  });
  assert.deepEqual(find('codelldb'), { ok: false, code: 'unsupported_kind', hint: null });
  assert.deepEqual(resolveDebugAdapter({ kind: 'gdb', env: { PATH: '' } }), { ok: false, code: 'not_found', hint: 'install_gdb' });
  assert.notEqual(find('gdb').adapter.args, find('gdb').adapter.args, 'a fresh args array every time');
});

test('lldb-vscode is the older name of lldb-dap and is found when lldb-dap is not', (t) => {
  const { tools, find } = layout(t);
  const old = writeFile(path.join(tools, exe('lldb-vscode')));
  assert.deepEqual(find('lldb').adapter, { kind: 'lldb', mode: 'adapter', program: old, args: [], label: 'lldb-vscode', source: 'path' });
  const current = writeFile(path.join(tools, exe('lldb-dap')));
  assert.equal(find('lldb').adapter.program, current);
});

test('python3 is the interpreter on a system that has no python', { skip: WIN }, (t) => {
  const { tools, find } = layout(t);
  const python3 = writeFile(path.join(tools, 'python3'));
  assert.equal(find('python').adapter.program, python3);
  const python = writeFile(path.join(tools, 'python'));
  assert.equal(find('python').adapter.program, python);
});

test('the Microsoft Store python stub is never an interpreter', { skip: !WIN }, (t) => {
  const base = tempDir(t);
  const stub = writeFile(path.join(base, 'Microsoft', 'WindowsApps', 'python.exe'));
  const real = writeFile(path.join(base, 'real', 'python.exe'));
  const stubDir = path.dirname(stub);
  const env = (...dirs) => ({ PATH: dirs.join(';') });
  assert.equal(resolveDebugAdapter({ kind: 'python', env: env(stubDir, path.dirname(real)) }).adapter.program, real);
  assert.deepEqual(resolveDebugAdapter({ kind: 'python', env: env(stubDir) }), { ok: false, code: 'not_found', hint: 'install_debugpy' });
  const upper = path.join(base, 'WINDOWSAPPS');
  writeFile(path.join(upper, 'python.exe'));
  assert.equal(resolveDebugAdapter({ kind: 'python', env: env(upper) }).ok, false, 'the folder name is matched without regard to case');
  // A folder that only has the name inside a longer one is a normal folder.
  const near = writeFile(path.join(base, 'MyWindowsApps', 'python.exe'));
  assert.equal(resolveDebugAdapter({ kind: 'python', env: env(path.dirname(near)) }).adapter.program, near);
});

test('PATH entries that are not absolute are ignored', (t) => {
  const { tools, find } = layout(t);
  writeFile(path.join(tools, exe('gdb')));
  assert.deepEqual(resolveDebugAdapter({ kind: 'gdb', env: { PATH: 'tools' } }), { ok: false, code: 'not_found', hint: 'install_gdb' });
  assert.equal(find('gdb').ok, true);
});

test('a program the owner set is used as given, and only if it is an absolute, existing, shell-free file', (t) => {
  const { tools, find } = layout(t);
  const custom = writeFile(path.join(tools, exe('my-lldb')));
  const set = (kind, program, extra = {}) => find(kind, { overrides: { [kind]: { program, ...extra } } });
  assert.deepEqual(set('lldb', custom, { args: ['--evil'] }).adapter, {
    kind: 'lldb', mode: 'adapter', program: custom, args: [], label: exe('my-lldb'), source: 'custom',
  });
  const python = set('python', custom);
  assert.deepEqual([python.adapter.program, python.adapter.args, python.adapter.label, python.adapter.source], [custom, ['-m', 'debugpy.adapter'], 'debugpy', 'custom']);
  const gdb = set('gdb', custom);
  assert.deepEqual([gdb.adapter.args, gdb.adapter.label, gdb.adapter.source], [['--interpreter=dap', '--quiet'], 'gdb', 'custom']);

  assert.deepEqual(set('lldb', 'lldb-dap'), { ok: false, code: 'bad_override', hint: null });
  assert.deepEqual(set('lldb', ''), { ok: false, code: 'bad_override', hint: null });
  assert.deepEqual(find('lldb', { overrides: { lldb: {} } }), { ok: false, code: 'bad_override', hint: null });
  assert.deepEqual(set('lldb', path.join(tools, exe('gone'))), { ok: false, code: 'not_found', hint: 'install_lldb_dap' });
  assert.deepEqual(set('python', tools), { ok: false, code: 'not_found', hint: 'install_debugpy' }, 'a folder is not a program');
  // An override for another kind changes nothing here.
  assert.deepEqual(find('gdb', { overrides: { lldb: { program: custom } } }), { ok: false, code: 'not_found', hint: 'install_gdb' });
});

test('node ignores an override: it is the project\'s own node', (t) => {
  const { tools, find } = layout(t);
  const custom = writeFile(path.join(tools, exe('other-node')));
  assert.deepEqual(find('node', { overrides: { node: { program: custom } } }), { ok: false, code: 'not_found', hint: 'install_node' });
  const node = writeFile(path.join(tools, exe('node')));
  assert.equal(find('node', { overrides: { node: { program: custom } } }).adapter.program, node);
});

test('a shell launcher is refused as an override on Windows only', (t) => {
  const { tools, find } = layout(t);
  const launcher = writeFile(path.join(tools, 'gdb.CMD'));
  if (WIN) {
    assert.deepEqual(find('gdb', { overrides: { gdb: { program: launcher } } }), { ok: false, code: 'unsupported_program', hint: null });
    assert.deepEqual(find('gdb', { overrides: { gdb: { program: writeFile(path.join(tools, 'gdb.bat')) } } }), { ok: false, code: 'unsupported_program', hint: null });
  } else {
    assert.equal(find('gdb', { overrides: { gdb: { program: launcher } } }).adapter.program, launcher);
  }
});

test('a language takes the first adapter that is found: lldb before gdb', (t) => {
  const { tools, forLanguage } = layout(t);
  assert.deepEqual(forLanguage('cpp'), { ok: false, code: 'not_found', hint: 'install_lldb_dap' }, 'the first kind\'s failure');
  const gdb = writeFile(path.join(tools, exe('gdb')));
  assert.equal(forLanguage('rust').adapter.program, gdb, 'gdb is the fallback');
  const lldb = writeFile(path.join(tools, exe('lldb-dap')));
  assert.equal(forLanguage('c').adapter.program, lldb);
  assert.deepEqual(forLanguage('cobol'), { ok: false, code: 'unsupported_language', hint: null });
  assert.deepEqual(forLanguage('typescript'), { ok: false, code: 'not_found', hint: 'install_node' });
  assert.equal(forLanguage('typescriptreact', { overrides: null }).ok, false);
  // A bad override of the first kind is its failure, unless the next kind can be found.
  assert.equal(forLanguage('c', { overrides: { lldb: { program: 'relative' } } }).adapter.program, gdb);
  fs.rmSync(gdb);
  assert.equal(forLanguage('c', { overrides: { lldb: { program: 'relative' } } }).code, 'bad_override');
});

test('the owner\'s programs come from the preferences', () => {
  assert.deepEqual({ ...PREFERENCE_KEYS }, { python: 'debugAdapterPython', lldb: 'debugAdapterLldb', gdb: 'debugAdapterGdb' });
  assert.deepEqual(overridesFromPreferences({ debugAdapterPython: '/usr/bin/python3', debugAdapterGdb: '', debugAdapterLldb: 7, debugAdapterNode: '/x' }), {
    python: { program: '/usr/bin/python3' },
  });
  for (const none of [null, undefined, {}, 'x', 7]) assert.deepEqual(overridesFromPreferences(none), {}, String(none));
});

test('the launch arguments of each adapter are exactly its own', () => {
  const given = { program: '/p/app', args: ['a', 'b'], cwd: '/p', env: { ZED: '1', ALPHA: '2' }, stopOnEntry: true };
  assert.deepEqual(launchArguments('python', given), {
    program: '/p/app', args: ['a', 'b'], cwd: '/p', env: { ZED: '1', ALPHA: '2' },
    console: 'internalConsole', redirectOutput: true, justMyCode: true, stopOnEntry: true, showReturnValue: true,
  });
  assert.deepEqual(launchArguments('node', given), { program: '/p/app', args: ['a', 'b'], cwd: '/p', env: { ZED: '1', ALPHA: '2' }, stopOnEntry: true });
  assert.deepEqual(launchArguments('lldb', given), { program: '/p/app', args: ['a', 'b'], cwd: '/p', env: ['ALPHA=2', 'ZED=1'], stopOnEntry: true });
  assert.deepEqual(launchArguments('gdb', given), {
    program: '/p/app', args: ['a', 'b'], cwd: '/p', env: { ZED: '1', ALPHA: '2' }, stopAtBeginningOfMainSubprogram: true,
  });
  // Defaults, and a fresh object that shares nothing with the input.
  const plain = { program: '/p/app', cwd: '/p' };
  assert.deepEqual(launchArguments('node', plain), { program: '/p/app', args: [], cwd: '/p', env: {}, stopOnEntry: false });
  assert.deepEqual(launchArguments('lldb', plain).env, []);
  assert.equal(launchArguments('gdb', plain).stopAtBeginningOfMainSubprogram, false);
  const out = launchArguments('python', given);
  out.args.push('c');
  out.env.NEW = '1';
  assert.deepEqual(given.args, ['a', 'b']);
  assert.deepEqual(given.env, { ZED: '1', ALPHA: '2' });
});

test('launch arguments that are not plain strings are refused', () => {
  const base = { program: '/p/app', cwd: '/p' };
  const code = (kind, extra) => {
    try {
      launchArguments(kind, { ...base, ...extra });
    } catch (error) {
      assert.ok(error instanceof TypeError);
      return error.code;
    }
    return null;
  };
  assert.equal(code('node', { args: 'x' }), 'bad_launch');
  assert.equal(code('node', { args: [1] }), 'bad_launch');
  assert.equal(code('node', { args: ['a\u0000b'] }), 'bad_launch');
  assert.equal(code('node', { args: ['x'.repeat(4097)] }), 'bad_launch');
  assert.equal(code('node', { args: Array(257).fill('x') }), 'bad_launch');
  assert.equal(code('node', { env: { A: 'x\u0000y' } }), 'bad_launch');
  assert.equal(code('node', { args: ['x'.repeat(4096), ...Array(255).fill('x')] }), null, 'the limits themselves are allowed');
  assert.equal(code('node', { env: null }), 'bad_launch');
  assert.equal(code('node', { env: ['A=1'] }), 'bad_launch');
  assert.equal(code('node', { env: new Map() }), 'bad_launch');
  assert.equal(code('node', { env: { A: 1 } }), 'bad_launch');
  assert.equal(code('node', { env: { '': 'x' } }), 'bad_launch');
  assert.equal(code('node', { env: { 'A=B': 'x' } }), 'bad_launch');
  assert.equal(code('node', { env: { 'A\u0000': 'x' } }), 'bad_launch');
  assert.equal(code('lldb', { env: { A: undefined } }), 'bad_launch');
  assert.equal(code('codelldb', {}), 'unsupported_kind');
  assert.equal(code('', {}), 'unsupported_kind');
  assert.equal(code(undefined, {}), 'unsupported_kind');
});
