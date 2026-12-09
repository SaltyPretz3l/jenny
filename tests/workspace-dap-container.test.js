'use strict';

// new-test-file: services/workspace-dap-container.js (the debug adapter's lookup and path mapping inside a dev container) is a new surface.

/* Row 224 D3: the container adapter resolver against a stand-in `exec`, and the path
 * mapper that rewrites file paths in the debug protocol between this PC and the container.
 * The host that uses them is covered in tests/workspace-dap-host.test.js. */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');

const { createPathMapper, resolveContainerAdapter } = require('../services/workspace-dap-container');
const { createContainerPaths } = require('../services/workspace-container-paths');

const PYTHON_LOOKUP = ['sh', '-c', 'for p in python3 python; do if command -v "$p" >/dev/null 2>&1 && "$p" -c "import debugpy" >/dev/null 2>&1; then command -v "$p"; exit 0; fi; done; exit 1'];
const LLDB_LOOKUP = ['sh', '-c', 'command -v lldb-dap || command -v lldb-vscode'];
const GDB_LOOKUP = ['sh', '-c', 'command -v gdb'];
const answer = (stdout, code = 0) => ({ ok: true, code, stdout, stderr: '', truncated: false });

/** An `exec` that answers each command from `answers` (by its last array item) and records the calls. */
function fakeExec(answers) {
  const calls = [];
  const exec = async (command, options) => {
    calls.push([command, options]);
    const key = command[2];
    return typeof answers === 'function' ? answers(command) : (answers[key] ?? answer('', 1));
  };
  exec.calls = calls;
  return exec;
}

test('python: python3 is found first, then python, and only a python with debugpy counts', async () => {
  const exec = fakeExec({ [PYTHON_LOOKUP[2]]: answer('/usr/local/bin/python3\n') });
  const found = await resolveContainerAdapter({ languageId: 'python', exec });
  assert.deepEqual(found, {
    ok: true, adapter: { kind: 'python', mode: 'adapter', program: '/usr/local/bin/python3', args: ['-m', 'debugpy.adapter'], label: 'debugpy', source: 'container' },
  });
  assert.deepEqual(exec.calls, [[PYTHON_LOOKUP, { timeoutMs: 15000 }]]);
  const second = await resolveContainerAdapter({ languageId: 'python', exec: fakeExec({ [PYTHON_LOOKUP[2]]: answer('/usr/bin/python\n/usr/bin/other\n') }) });
  assert.equal(second.adapter.program, '/usr/bin/python', 'the first line only');
});

test('c, c++ and rust: lldb-dap, then lldb-vscode through the same lookup, then gdb', async () => {
  const lldb = await resolveContainerAdapter({ languageId: 'cpp', exec: fakeExec({ [LLDB_LOOKUP[2]]: answer('/usr/bin/lldb-dap\n') }) });
  assert.deepEqual(lldb.adapter, { kind: 'lldb', mode: 'adapter', program: '/usr/bin/lldb-dap', args: [], label: 'lldb-dap', source: 'container' });
  const vscode = await resolveContainerAdapter({ languageId: 'rust', exec: fakeExec({ [LLDB_LOOKUP[2]]: answer('/opt/llvm/bin/lldb-vscode\n') }) });
  assert.equal(vscode.adapter.label, 'lldb-vscode');
  const exec = fakeExec({ [GDB_LOOKUP[2]]: answer('/usr/bin/gdb\n') });
  const gdb = await resolveContainerAdapter({ languageId: 'c', exec });
  assert.deepEqual(gdb.adapter, { kind: 'gdb', mode: 'adapter', program: '/usr/bin/gdb', args: ['--interpreter=dap', '--quiet'], label: 'gdb', source: 'container' });
  assert.deepEqual(exec.calls, [[LLDB_LOOKUP, { timeoutMs: 15000 }], [GDB_LOOKUP, { timeoutMs: 15000 }]]);
});

test('node is refused without asking the container, and an unknown language is unsupported', async () => {
  for (const languageId of ['javascript', 'typescript', 'javascriptreact', 'typescriptreact']) {
    const exec = fakeExec({});
    assert.deepEqual(await resolveContainerAdapter({ languageId, exec }), { ok: false, code: 'not_in_container', hint: null });
    assert.equal(exec.calls.length, 0);
  }
  assert.deepEqual(await resolveContainerAdapter({ languageId: 'cobol', exec: fakeExec({}) }), { ok: false, code: 'unsupported_language', hint: null });
});

test('nothing found gives the first kind\'s code and hint; an exec that failed is container_unavailable', async () => {
  assert.deepEqual(await resolveContainerAdapter({ languageId: 'python', exec: fakeExec({}) }), { ok: false, code: 'not_found', hint: 'install_debugpy' });
  const none = fakeExec({});
  assert.deepEqual(await resolveContainerAdapter({ languageId: 'cpp', exec: none }), { ok: false, code: 'not_found', hint: 'install_lldb_dap' });
  assert.equal(none.calls.length, 2, 'both kinds were tried');
  const down = { ok: false, code: 'timeout' };
  assert.deepEqual(await resolveContainerAdapter({ languageId: 'python', exec: async () => down }), { ok: false, code: 'container_unavailable', hint: null });
  assert.deepEqual(await resolveContainerAdapter({ languageId: 'python', exec: async () => { throw new Error('x'); } }), { ok: false, code: 'container_unavailable', hint: null });
  assert.deepEqual(await resolveContainerAdapter({ languageId: 'python' }), { ok: false, code: 'container_unavailable', hint: null });
  // The first kind's exec failure stops the lookup: the container is not there to ask again.
  let asked = 0;
  await resolveContainerAdapter({ languageId: 'cpp', exec: async () => { asked += 1; return down; } });
  assert.equal(asked, 1);
});

test('an answer that is not an absolute path of sane size is not an adapter', async () => {
  const bad = ['python3\n', './python3\n', '\n', `/${'a'.repeat(1024)}\n`, '/usr/bin/py\u0007thon\n', '/usr/bin/py\tthon\n', '/usr/bin/python3\r\n', 42, undefined];
  for (const stdout of bad) {
    const found = await resolveContainerAdapter({ languageId: 'python', exec: async () => ({ ok: true, code: 0, stdout }) });
    assert.deepEqual(found, { ok: false, code: 'not_found', hint: 'install_debugpy' }, JSON.stringify(stdout));
  }
  const nonzero = await resolveContainerAdapter({ languageId: 'python', exec: async () => answer('/usr/bin/python3\n', 1) });
  assert.equal(nonzero.ok, false, 'a non-zero exit is not found, whatever it printed');
  const longest = `/${'a'.repeat(1023)}`;
  assert.equal((await resolveContainerAdapter({ languageId: 'python', exec: async () => answer(`${longest}\n`) })).ok, true);
});

const ROOT = path.join(os.tmpdir(), 'jenny-dap-container-project');
const FOLDER = '/workspaces/app';
const mapper = () => createPathMapper(createContainerPaths({ root: ROOT, workspaceFolder: FOLDER }));
const inRoot = (...parts) => path.join(ROOT, ...parts);

test('outgoing: setBreakpoints and launch carry the container\'s paths, and only those fields change', () => {
  const asked = {
    seq: 4, type: 'request', command: 'setBreakpoints',
    arguments: { source: { path: inRoot('src', 'app.py'), name: 'app.py' }, breakpoints: [{ line: 3, condition: inRoot('src', 'app.py') }] },
  };
  const frozen = JSON.parse(JSON.stringify(asked));
  const out = mapper().outgoing(asked);
  assert.deepEqual(out, {
    ok: true,
    message: {
      seq: 4, type: 'request', command: 'setBreakpoints',
      arguments: { source: { path: `${FOLDER}/src/app.py`, name: 'app.py' }, breakpoints: [{ line: 3, condition: inRoot('src', 'app.py') }] },
    },
  });
  assert.deepEqual(asked, frozen, 'the message that was passed in is not changed');
  const launch = mapper().outgoing({
    seq: 5, type: 'request', command: 'launch',
    arguments: { program: inRoot('src', 'app.py'), cwd: ROOT, args: [inRoot('src', 'x')], env: { P: inRoot('a') }, MIMode: 'gdb', stopOnEntry: false },
  });
  assert.deepEqual(launch.message.arguments, {
    program: `${FOLDER}/src/app.py`, cwd: FOLDER, args: [inRoot('src', 'x')], env: { P: inRoot('a') }, MIMode: 'gdb', stopOnEntry: false,
  });
  const attach = mapper().outgoing({ seq: 6, type: 'request', command: 'attach', arguments: { program: inRoot('b.py'), processId: 7 } });
  assert.deepEqual(attach.message.arguments, { program: `${FOLDER}/b.py`, processId: 7 });
  const evaluate = mapper().outgoing({ seq: 7, type: 'request', command: 'evaluate', arguments: { expression: inRoot('src'), program: inRoot('src') } });
  assert.deepEqual(evaluate.message.arguments, { expression: inRoot('src'), program: inRoot('src') }, 'program is a path only in launch and attach');
});

test('outgoing: a path with no name in the container refuses the whole message', () => {
  const outside = path.join(os.tmpdir(), 'elsewhere', 'x.py');
  const cases = [
    { seq: 1, type: 'request', command: 'setBreakpoints', arguments: { source: { path: outside } } },
    { seq: 2, type: 'request', command: 'launch', arguments: { program: inRoot('a.py'), cwd: path.dirname(ROOT) } },
    { seq: 3, type: 'request', command: 'launch', arguments: { program: 'relative.py' } },
    { seq: 4, type: 'request', command: 'x', arguments: { sources: [{ path: inRoot('a.py') }, { path: outside }] } },
  ];
  for (const message of cases) assert.deepEqual(mapper().outgoing(message), { ok: false, code: 'outside_container' });
  let deep = { source: { path: outside } };
  for (let index = 0; index < 40; index += 1) deep = { next: deep };
  assert.deepEqual(mapper().outgoing({ type: 'request', command: 'x', arguments: deep }), { ok: false, code: 'outside_container' }, 'too deep to check is refused');
  assert.deepEqual(mapper().outgoing({ type: 'response', request_seq: 1, success: false, message: outside }), { ok: true, message: { type: 'response', request_seq: 1, success: false, message: outside } });
});

test('incoming: a stackTrace and a loadedSources answer name project files on this PC and the rest under jenny-container:', () => {
  const stack = {
    seq: 9, type: 'response', request_seq: 4, command: 'stackTrace', success: true,
    body: {
      stackFrames: [
        { id: 1, name: 'main', line: 3, column: 1, source: { path: `${FOLDER}/src/app.py`, name: 'app.py' } },
        { id: 2, name: 'run', line: 9, column: 1, source: { path: '/usr/lib/python3/runpy.py', name: 'runpy.py', sourceReference: 0 } },
        { id: 3, name: 'native', line: 0, column: 0 },
        { id: 4, name: 'up', line: 1, column: 1, source: { path: `${FOLDER}/../etc/passwd` } },
      ],
      totalFrames: 4,
    },
  };
  const frozen = JSON.parse(JSON.stringify(stack));
  const out = mapper().incoming(stack);
  assert.deepEqual(stack, frozen, 'the message that was passed in is not changed');
  assert.equal(out.body.stackFrames[0].source.path, inRoot('src', 'app.py'));
  assert.deepEqual(out.body.stackFrames[1].source, { path: 'jenny-container:/usr/lib/python3/runpy.py', name: 'runpy.py', sourceReference: 0 });
  assert.equal('source' in out.body.stackFrames[2], false);
  assert.equal(out.body.stackFrames[3].source.path.startsWith('jenny-container:'), true, 'a path that climbs out of the folder is not a project file');
  assert.equal(out.body.totalFrames, 4);
  const loaded = mapper().incoming({
    seq: 10, type: 'response', request_seq: 5, command: 'loadedSources', success: true,
    body: { sources: [{ path: `${FOLDER}/a.py` }, { path: '/usr/include/stdio.h', name: 'stdio.h' }, { name: 'generated', sourceReference: 3 }] },
  });
  assert.deepEqual(loaded.body.sources, [{ path: inRoot('a.py') }, { path: 'jenny-container:/usr/include/stdio.h', name: 'stdio.h' }, { name: 'generated', sourceReference: 3 }]);
  const event = mapper().incoming({ seq: 11, type: 'event', event: 'loadedSource', body: { reason: 'new', source: { path: `${FOLDER}/b.py` } } });
  assert.equal(event.body.source.path, inRoot('b.py'));
  const long = mapper().incoming({ type: 'event', event: 'x', body: { source: { path: `/${'z'.repeat(3000)}` } } });
  assert.ok(long.body.source.path.startsWith('jenny-container:/zzz'));
  assert.ok(long.body.source.path.length <= 'jenny-container:'.length + 1024);
});

test('output text that looks like a path, names and expressions pass unchanged both ways', () => {
  const text = `/usr/lib/python3/x.py:3 in ${FOLDER}/src/app.py`;
  const output = { seq: 12, type: 'event', event: 'output', body: { category: 'stdout', output: text } };
  assert.deepEqual(mapper().incoming(output), output);
  const evaluated = { seq: 13, type: 'response', request_seq: 6, command: 'evaluate', success: true, body: { result: `'${FOLDER}/a.py'`, type: 'str', variablesReference: 0 } };
  assert.deepEqual(mapper().incoming(evaluated), evaluated);
  const sent = { seq: 14, type: 'request', command: 'evaluate', arguments: { expression: `open('${inRoot('a.txt')}')`, context: 'repl' } };
  assert.deepEqual(mapper().outgoing(sent), { ok: true, message: sent });
  for (const junk of [null, 'text', 7, [1, 2]]) assert.deepEqual(mapper().incoming(junk), junk);
  const proto = mapper().incoming(JSON.parse('{"type":"event","event":"x","body":{"__proto__":{"polluted":true},"ok":1}}'));
  assert.equal(Object.getPrototypeOf(proto.body), Object.prototype);
  assert.equal(proto.body.polluted, undefined);
  assert.equal(proto.body.ok, 1);
  let deep = { type: 'event', event: 'x' };
  for (let index = 0; index < 40; index += 1) deep = { next: deep };
  assert.equal(mapper().incoming(deep), null, 'an answer nested too deep is dropped');
});
