'use strict';
// new-test-file: row 224 C6, the Debug tab's IPC to the debug host and the per-project
// breakpoint store (a new surface: the renderer-to-main seam of the debugger).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { METHODS, createWorkspaceDebugHandlers } = require('../services/main/ipc-registration/workspace-debug-ipc');
const { createBreakpointStore } = require('../services/workspace-debug-breakpoints');
const descriptors = require('../services/ipc-contract/descriptors-workspace');

function memoryStore() {
  let value;
  return { readWithStatus: (fallback) => ({ value: value === undefined ? fallback : JSON.parse(JSON.stringify(value)) }), write: (next) => { value = JSON.parse(JSON.stringify(next)); }, peek: () => value };
}

function setup(t, { root = 'C:\\proj', platform = 'win32', startAnswer = { ok: true, state: 'running' }, targets = [], during = () => {} } = {}) {
  const calls = [];
  let state = 'idle';
  let listener = null;
  const dap = {
    status: () => ({ state, kind: state === 'idle' ? null : 'python' }),
    start: async (options) => { calls.push(['start', options]); during('start'); if (startAnswer.ok) state = 'running'; return startAnswer; },
    keepRoot: async (kept) => { calls.push(['keepRoot', kept]); state = 'idle'; },
    stop: async () => { calls.push(['stop']); during('stop'); state = 'idle'; return { ok: true }; },
    restart: async () => ({ ok: true }),
    continue: async (threadId) => { calls.push(['continue', threadId]); return { ok: true }; },
    next: async (threadId) => { calls.push(['next', threadId]); return { ok: true }; },
    stepIn: async () => ({ ok: true }),
    stepOut: async () => ({ ok: true }),
    pause: async () => ({ ok: true }),
    threads: async () => ({ ok: true, threads: [] }),
    stackTrace: async (threadId) => { calls.push(['stackTrace', threadId]); return { ok: true, frames: [] }; },
    scopes: async (frameId) => { calls.push(['scopes', frameId]); return { ok: true, scopes: [] }; },
    variables: async (ref) => { calls.push(['variables', ref]); return { ok: true, variables: [] }; },
    evaluate: async (expression, frameId) => { calls.push(['evaluate', expression, frameId]); return { ok: true, result: '2' }; },
    setBreakpoints: async (relative, list) => { calls.push(['setBreakpoints', relative, list]); return { ok: true, breakpoints: list.map((b) => ({ line: b.line, verified: true })) }; },
    onEvent: (fn) => { listener = fn; return () => { listener = null; }; },
  };
  const store = createBreakpointStore({ store: memoryStore(), platform });
  const queries = [];
  const expandCalls = [];
  const toolchain = {
    dap,
    breakpoints: store,
    discoverTargets: async () => ({ ok: true, targets }),
    // As workspace-targets.js `expand`: the variables replaced, the folder made absolute.
    expandTarget: (r, target, file) => {
      expandCalls.push([r, target.id, file]);
      if (target.argv.some((arg) => arg.includes('${file}')) && !file) return null;
      return {
        ...target,
        cwd: target.cwd === '.' ? r : `${r}\\${target.cwd}`,
        argv: target.argv.map((arg) => arg.replace('${workspaceFolder}', r).replace('${file}', `${r}\\${file}`)),
      };
    },
    describeDebugger: async (r, languageId) => (queries.push(languageId), { ok: true, enabled: true, trusted: true, adapter: languageId ? { found: true, kind: 'python', label: 'debugpy', source: 'path', code: '', hint: null } : null }),
  };
  let activeRoot = root;
  const events = [];
  const handlers = createWorkspaceDebugHandlers({ toolchain, getRoot: () => activeRoot, sendEvent: (channel, payload) => events.push([channel, payload]), platform });
  t.after(() => handlers.dispose());
  return { handlers, calls, events, store, queries, expandCalls, emit: (event) => listener?.(event), setRoot: (next) => { activeRoot = next; }, setState: (next) => { state = next; } };
}

test('every method has a descriptor, and nothing else is in the namespace', () => {
  const listed = Object.keys(descriptors).filter((name) => name.startsWith('workspaceDebug.'));
  assert.deepEqual(listed.sort(), [...METHODS.map((method) => `workspaceDebug.${method}`), 'workspaceDebug.onEvent'].sort());
});

test('start sends only rebuilt fields, the active root and the kept breakpoints', async (t) => {
  const { handlers, calls, store } = setup(t);
  store.set('C:\\proj', 'src/app.py', [{ line: 3 }, { line: 9, condition: 'x > 1' }]);
  const answer = await handlers.start({
    path: 'src/app.py', languageId: 'python', args: ['--fast'], stopOnEntry: true,
    root: 'D:\\elsewhere', breakpoints: { '../x.py': [{ line: 1 }] }, env: { SECRET: '1' },
  });
  assert.deepEqual(answer, { ok: true, state: 'running' });
  const [, options] = calls.find(([name]) => name === 'start');
  assert.equal(options.root, 'C:\\proj');
  assert.equal(options.program, 'src/app.py');
  assert.deepEqual(options.args, ['--fast']);
  assert.equal(options.stopOnEntry, true);
  assert.deepEqual(options.breakpoints, { 'src/app.py': [{ line: 3 }, { line: 9, condition: 'x > 1' }] });
  assert.equal('env' in options, false);
});

test('start refuses a path out of the project, a bad language id, bad args or a busy host', async (t) => {
  const { handlers, setState } = setup(t);
  for (const payload of [
    { path: '../outside.py', languageId: 'python' },
    { path: 'C:\\abs.py', languageId: 'python' },
    { path: 'a.py', languageId: 'Python Script' },
    { path: 'a.py', languageId: 'python', args: [1] },
    { path: 'a.py', languageId: 'python', args: ['a\u0000b'] },
    { path: 'a.py', languageId: 'python', cwd: '../up' },
    null,
  ]) {
    assert.equal((await handlers.start(payload)).code, 'bad_request', JSON.stringify(payload));
  }
  setState('running');
  assert.equal((await handlers.start({ path: 'a.py', languageId: 'python' })).code, 'busy');
});

test('controls reach only a session started from the active root', async (t) => {
  const { handlers, calls, setRoot } = setup(t);
  assert.equal((await handlers.continue({})).code, 'no_session');
  await handlers.start({ path: 'a.py', languageId: 'python' });
  assert.equal((await handlers.next({ threadId: 4 })).ok, true);
  assert.deepEqual(calls.at(-1), ['next', 4]);
  assert.equal((await handlers.next({ threadId: '4' })).code, 'bad_request');
  assert.equal((await handlers.evaluate({ expression: '1+1', frameId: 2 })).result, '2');
  assert.equal((await handlers.evaluate({ expression: '   ' })).code, 'bad_request');
  assert.equal((await handlers.variables({ variablesReference: 0 })).code, 'bad_request');
  setRoot('C:\\other');
  assert.equal((await handlers.continue({})).code, 'no_session');
  assert.deepEqual(await handlers.status(), { ok: true, state: 'idle', kind: null });
  setRoot('c:\\PROJ\\');
  assert.equal((await handlers.status()).state, 'running');
});

test('events reach the renderer field by field, only for the active root', async (t) => {
  const { handlers, events, emit, setRoot } = setup(t);
  emit({ type: 'output', category: 'stdout', text: 'early' });
  assert.equal(events.length, 0, 'no session from here yet');
  await handlers.start({ path: 'a.py', languageId: 'python' });
  emit({ type: 'stopped', reason: 'breakpoint', threadId: 1, description: 'hit', root: 'C:\\proj', extra: 'x' });
  assert.deepEqual(events.at(-1), ['workspaceDebug.onEvent', { type: 'stopped', reason: 'breakpoint', threadId: 1, description: 'hit' }]);
  emit({ type: 'unknown' });
  assert.equal(events.length, 1);
  setRoot('C:\\other');
  emit({ type: 'output', category: 'stdout', text: 'hidden' });
  assert.equal(events.length, 1);
  setRoot('C:\\proj');
  emit({ type: 'ended', reason: 'exited', code: 0 });
  assert.deepEqual(events.at(-1)[1], { type: 'ended', reason: 'exited', code: 0 });
  // The host follows `ended` with `state: idle` (workspace-dap-host.js finish); the panel leaves "Stopping..." on it.
  emit({ type: 'state', state: 'idle', reason: 'exited' });
  assert.deepEqual(events.at(-1)[1], { type: 'state', state: 'idle', reason: 'exited' });
  assert.equal((await handlers.continue({})).code, 'no_session', 'an ended session is no longer owned');
  emit({ type: 'output', category: 'stdout', text: 'late' });
  assert.deepEqual(events.at(-1)[1], { type: 'state', state: 'idle', reason: 'exited' }, 'nothing after idle is forwarded');
});

test('setBreakpoints keeps them per project and sends them only to a live owned session', async (t) => {
  const { handlers, calls, setState } = setup(t);
  const kept = await handlers.setBreakpoints({ path: 'src/a.py', breakpoints: [{ line: 5 }, { line: 2 }, { line: 5 }] });
  assert.deepEqual(kept, { ok: true, sent: false, breakpoints: [{ line: 2, verified: false }, { line: 5, verified: false }] });
  assert.deepEqual((await handlers.breakpoints()).files, { 'src/a.py': [{ line: 2 }, { line: 5 }] });
  assert.equal((await handlers.setBreakpoints({ path: '../x', breakpoints: [] })).code, 'bad_request');
  assert.equal((await handlers.setBreakpoints({ path: 'a', breakpoints: [{ line: 0 }] })).code, 'bad_request');
  await handlers.start({ path: 'src/a.py', languageId: 'python' });
  setState('paused');
  const sent = await handlers.setBreakpoints({ path: 'src/a.py', breakpoints: [{ line: 7 }] });
  assert.equal(sent.sent, true);
  assert.deepEqual(calls.at(-1), ['setBreakpoints', 'src/a.py', [{ line: 7 }]]);
  await handlers.setBreakpoints({ path: 'src/a.py', breakpoints: [] });
  assert.deepEqual((await handlers.breakpoints()).files, {});
});

test('restart stops and starts again with the breakpoints kept now', async (t) => {
  const { handlers, calls, store } = setup(t);
  await handlers.start({ path: 'a.py', languageId: 'python' });
  store.set('C:\\proj', 'a.py', [{ line: 4 }]);
  await handlers.restart();
  const starts = calls.filter(([name]) => name === 'start');
  assert.equal(starts.length, 2);
  assert.deepEqual(starts[1][1].breakpoints, { 'a.py': [{ line: 4 }] });
  assert.ok(calls.some(([name]) => name === 'stop'));
});

test('a project switch during a start or a restart leaves no program of the old project running (JB-510)', async (t) => {
  let ctx = null;
  let switchAt = 'start';
  ctx = setup(t, { during: (when) => { if (when === switchAt) ctx.setRoot('C:\\other'); } });
  const request = { path: 'src/app.py', languageId: 'python' };
  assert.deepEqual(await ctx.handlers.start(request), { ok: false, code: 'no_root' });
  assert.deepEqual(ctx.calls.map(([name, value]) => (name === 'start' ? name : [name, value])), ['start', ['keepRoot', 'C:\\other']]);
  switchAt = 'stop';
  ctx.setRoot('C:\\proj');
  assert.equal((await ctx.handlers.start(request)).ok, true);
  ctx.calls.length = 0;
  assert.deepEqual(await ctx.handlers.restart(), { ok: false, code: 'no_root' });
  assert.deepEqual(ctx.calls, [['stop']], 'the old file is not started in the new project');
});

test('describe answers labels and codes for the active root, and refuses a bad language id', async (t) => {
  const { handlers, setRoot } = setup(t);
  const described = await handlers.describe({ languageId: 'python' });
  assert.equal(described.adapter.label, 'debugpy');
  assert.equal(described.state, 'idle');
  assert.equal((await handlers.describe({ languageId: '../x' })).code, 'bad_request');
  setRoot('');
  assert.equal((await handlers.describe({})).code, 'no_root');
});

test('a failed start leaves no owned session', async (t) => {
  const { handlers } = setup(t, { startAnswer: { ok: false, code: 'not_found', hint: 'install_debugpy' } });
  const answer = await handlers.start({ path: 'a.py', languageId: 'python' });
  assert.deepEqual(answer, { ok: false, code: 'not_found', hint: 'install_debugpy', message: '' });
  assert.equal((await handlers.continue({})).code, 'no_session');
});

test('the breakpoint store is bounded, keyed by the folder however spelled, and written to the profile', (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-bp-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'workspace-breakpoints.json');
  const store = createBreakpointStore({ filePath: file, platform: 'win32' });
  const many = Array.from({ length: 1200 }, (_, index) => ({ line: index + 1 }));
  assert.equal(store.set('C:\\Proj', 'big.js', many).length, 1000);
  assert.equal(store.set('C:\\Proj', '../escape.js', [{ line: 1 }]), null);
  assert.equal(store.set('', 'a.js', [{ line: 1 }]), null);
  assert.equal(store.get('c:\\proj\\')['big.js'].length, 1000);
  store.set('C:\\Proj', 'cond.js', [{ line: 2, condition: 'x'.repeat(2000) }]);
  assert.equal(store.get('C:\\Proj')['cond.js'][0].condition.length, 1000);
  store.flush();
  const again = createBreakpointStore({ filePath: file, platform: 'win32' });
  assert.equal(again.get('C:\\PROJ')['big.js'].length, 1000);
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(raw.version, 1);
});

test('an unreadable or foreign store file is an empty store', () => {
  const broken = { readWithStatus: () => { throw new Error('boom'); }, write: () => {} };
  assert.deepEqual(createBreakpointStore({ store: broken }).get('/p'), {});
  const foreign = { readWithStatus: () => ({ value: { version: 9, projects: { '/p': { files: { 'a.js': [{ line: 1 }] } } } } }), write: () => {} };
  assert.deepEqual(createBreakpointStore({ store: foreign, platform: 'linux' }).get('/p'), {});
});

test('describe takes an adapter kind for Settings, and refuses an unknown kind or both at once', async (t) => {
  const { handlers, queries } = setup(t);
  assert.equal((await handlers.describe({ kind: 'lldb' })).ok, true);
  assert.deepEqual(queries.at(-1), { kind: 'lldb' });
  const before = queries.length;
  assert.equal((await handlers.describe({ kind: 'cmd' })).code, 'bad_request');
  assert.equal((await handlers.describe({ kind: 'gdb', languageId: 'cpp' })).code, 'bad_request');
  assert.equal(queries.length, before, 'a refused query never reaches the resolver');
});

const LAUNCH = {
  id: 'vscode-launch:.vscode/launch.json:App', label: 'App', kind: 'run', source: 'vscode-launch', file: '.vscode/launch.json',
  cwd: 'src', argv: ['${workspaceFolder}/src/app.py', '--fast'], debug: { type: 'debugpy', request: 'launch' }, env: { TOKEN: 'x' },
};

test('startTarget finds the target by id in main and starts it as a project-relative launch with the kept breakpoints', async (t) => {
  const { handlers, calls, store } = setup(t, { targets: [LAUNCH] });
  store.set('C:\\proj', 'src/app.py', [{ line: 4 }]);
  const answer = await handlers.startTarget({ id: LAUNCH.id, program: 'D:\\evil.exe', args: ['--x'] });
  assert.deepEqual(answer, { ok: true, state: 'running', envIgnored: true });
  const [, options] = calls.find(([name]) => name === 'start');
  assert.equal(options.root, 'C:\\proj');
  assert.equal(options.languageId, 'python');
  assert.equal(options.program, 'src/app.py');
  assert.deepEqual(options.args, ['--fast'], 'the renderer\'s fields are not read');
  assert.equal(options.cwd, 'src');
  assert.deepEqual(options.breakpoints, { 'src/app.py': [{ line: 4 }] });
  assert.equal('env' in options, false);
});

test('startTarget passes the open file for ${file}, refuses unknown, undebuggable and malformed requests, and restarts the same launch', async (t) => {
  const byFile = { ...LAUNCH, id: 'file', cwd: '.', argv: ['${file}'], env: undefined };
  const npm = { id: 'npm', label: 'dev', kind: 'run', source: 'npm', file: 'package.json', cwd: '.', argv: ['npm', 'run', 'dev'] };
  const { handlers, calls, expandCalls } = setup(t, { targets: [byFile, npm] });
  assert.equal((await handlers.startTarget({ id: 'file' })).code, 'target_unusable');
  assert.equal((await handlers.startTarget({ id: 'file', file: '../x.py' })).code, 'bad_request');
  assert.equal((await handlers.startTarget({ id: 'npm' })).code, 'not_debuggable');
  assert.equal((await handlers.startTarget({ id: 'gone' })).code, 'unknown_target');
  assert.equal((await handlers.startTarget({ id: 7 })).code, 'bad_request');
  assert.equal(calls.some(([name]) => name === 'start'), false);
  assert.equal((await handlers.startTarget({ id: 'file', file: 'tools/run.py' })).ok, true);
  assert.deepEqual(expandCalls.at(-1), ['C:\\proj', 'file', 'tools/run.py']);
  assert.equal(calls.filter(([name]) => name === 'start').at(-1)[1].program, 'tools/run.py');
  await handlers.restart();
  const starts = calls.filter(([name]) => name === 'start');
  assert.equal(starts.length, 2);
  assert.equal(starts[1][1].program, 'tools/run.py', 'restart reuses the mapped launch without the renderer');
});

test('startTarget refuses while a session runs and without a project', async (t) => {
  const { handlers, setState, setRoot } = setup(t, { targets: [LAUNCH] });
  setState('running');
  assert.equal((await handlers.startTarget({ id: LAUNCH.id })).code, 'busy');
  setState('idle');
  setRoot('');
  assert.equal((await handlers.startTarget({ id: LAUNCH.id })).code, 'no_root');
});
