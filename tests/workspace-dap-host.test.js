'use strict';

// new-test-file: services/workspace-dap-host.js and workspace-dap-connection.js are a new surface (the debug host).

/* The debug host (row 224 C5) against a stand-in toolchain client and a scripted debug
 * adapter: the start conversation and its refusals, one session at a time, project-relative
 * paths in and out, stepping and inspection while paused, the end of a session however it
 * comes, events the helper sends before its `dap.start` reply, and the DAP connection's
 * own bounds. The real adapter discovery and the real Node adapter have their own tests;
 * the real helper runs in tests/workspace-toolchain-e2e.test.js. */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createDapHost, INSPECTOR_FLAG } = require('../services/workspace-dap-host');
const { createDapConnection } = require('../services/workspace-dap-connection');
const { createContainerPaths } = require('../services/workspace-container-paths');

function project(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-dap-host-'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'app.py'), 'print(1)\n');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** A toolchain client whose `dap.send` goes to `adapter(message, reply)`. */
function fakeClient({ adapter = scriptedAdapter(), early = [] } = {}) {
  const listeners = new Set();
  const calls = [];
  let holds = 0;
  let session = 0;
  const emit = (event, params) => { for (const listener of [...listeners]) listener({ event, params }); };
  const client = {
    calls,
    emit,
    holds: () => holds,
    onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    onExit() { return () => {}; },
    hold() { holds += 1; let held = true; return () => { if (held) { held = false; holds -= 1; } }; },
    async request(method, params) {
      calls.push([method, params]);
      if (method === 'dap.start') {
        session += 1;
        const id = `dap-${session}`;
        for (const [event, extra] of early) emit(event, { session: id, ...extra });
        await tick();
        return { session: id, pid: 100 + session };
      }
      if (method === 'dap.send') {
        setImmediate(() => adapter(params.message, (message) => emit('dap.message', { session: params.session, message })));
        return {};
      }
      if (method === 'dap.stop') {
        setImmediate(() => emit('dap.exit', { session: params.session, reason: 'closed', code: null }));
        return {};
      }
      throw Object.assign(new Error('unexpected'), { code: 'unknown_method' });
    },
  };
  return client;
}

/** A debug adapter that answers what the host asks, recording each command. */
function scriptedAdapter({ frames = [], fail = {} } = {}) {
  const log = [];
  let seq = 0;
  let launchSeq = null;
  const adapter = (message, reply) => {
    if (message.type !== 'request') return;
    log.push([message.command, message.arguments]);
    const respond = (body, success = true, text) => {
      seq += 1;
      reply({ seq, type: 'response', request_seq: message.seq, command: message.command, success, ...(text ? { message: text } : {}), body });
    };
    const event = (name, body) => { seq += 1; reply({ seq, type: 'event', event: name, body }); };
    if (fail[message.command]) { respond(undefined, false, fail[message.command]); return; }
    switch (message.command) {
      case 'initialize': respond({ supportsConfigurationDoneRequest: true }); break;
      case 'launch': launchSeq = message.seq; event('initialized'); break;
      case 'setBreakpoints': respond({ breakpoints: message.arguments.breakpoints.map((b) => ({ verified: true, line: b.line + 1 })) }); break;
      case 'configurationDone':
        respond({});
        seq += 1;
        reply({ seq, type: 'response', request_seq: launchSeq, command: 'launch', success: true });
        break;
      case 'stackTrace': respond({ stackFrames: frames }); break;
      case 'scopes': respond({ scopes: [{ name: 'Locals', variablesReference: 7, expensive: false }] }); break;
      case 'variables': respond({ variables: [{ name: 'total', value: '5', type: 'int', variablesReference: 0 }] }); break;
      case 'evaluate': respond({ result: '10', type: 'int', variablesReference: 0 }); break;
      case 'disconnect': respond({}); event('terminated'); break;
      default: respond({});
    }
  };
  adapter.log = log;
  adapter.event = null;
  return adapter;
}

function host(t, overrides = {}) {
  const adapter = overrides.adapter || scriptedAdapter(overrides.adapterOptions);
  const client = overrides.client || fakeClient({ adapter });
  const events = [];
  const dap = createDapHost({
    client,
    resolveAdapter: overrides.resolveAdapter || (() => ({ ok: true, adapter: { kind: 'python', mode: 'adapter', program: '/py/python', args: ['-m', 'debugpy.adapter'], label: 'debugpy' } })),
    launchArguments: (kind, options) => ({ kind, ...options }),
    createNodeAdapter: overrides.createNodeAdapter || (() => { throw new Error('no node here'); }),
    checkTrust: overrides.checkTrust || (async () => ({ trusted: true })),
    getEnv: () => ({ PATH: '/bin', SECRET_VALUE: 'never-shown' }),
    isEnabled: overrides.isEnabled,
    getContainer: overrides.getContainer,
    timeouts: { request: 2000, initialize: 2000, launch: 2000, stop: 300, ...overrides.timeouts },
  });
  dap.onEvent((event) => events.push(event));
  t.after(() => dap.dispose());
  return { dap, client, adapter, events };
}

test('a session starts with initialize, launch, the breakpoints and configurationDone', async (t) => {
  const root = project(t);
  const { dap, client, adapter, events } = host(t);
  const started = await dap.start({ root, languageId: 'python', program: 'src/app.py', args: ['--fast'], stopOnEntry: false, breakpoints: { 'src/app.py': [{ line: 3 }] } });
  assert.deepEqual(started, { ok: true, state: 'running' });
  const [method, params] = client.calls[0];
  assert.equal(method, 'dap.start');
  assert.deepEqual({ ...params, env: undefined }, { root, program: '/py/python', args: ['-m', 'debugpy.adapter'], env: undefined, cwd: root, mode: 'adapter' });
  assert.deepEqual(adapter.log.map(([command]) => command), ['initialize', 'launch', 'setBreakpoints', 'configurationDone']);
  const launch = adapter.log[1][1];
  assert.equal(launch.kind, 'python');
  assert.equal(launch.program, path.join(root, 'src', 'app.py'));
  assert.deepEqual(launch.args, ['--fast']);
  assert.equal(adapter.log[2][1].source.path, path.join(root, 'src', 'app.py'));
  assert.deepEqual(events.filter((e) => e.type === 'state').map((e) => e.state), ['starting', 'running']);
  assert.equal(client.holds(), 1, 'the helper is held for the session');
  assert.deepEqual(dap.status(), { state: 'running', kind: 'python' });
});

test('a start is refused, with a code, before anything runs', async (t) => {
  const root = project(t);
  const cases = [
    [{ isEnabled: () => false }, {}, 'disabled'],
    [{ checkTrust: async () => ({ trusted: false }) }, {}, 'needs_trust'],
    [{}, { program: '../outside.py' }, 'bad_program'],
    [{}, { program: 'src/missing/deep.py' }, 'bad_program'],
    [{}, { cwd: 'nope' }, 'bad_cwd'],
    [{}, { cwd: 'src/app.py' }, 'bad_cwd'],
    [{}, { program: 'src' }, 'bad_program'],
    [{}, { args: 'x' }, 'bad_args'],
    [{}, { root: 'relative' }, 'bad_root'],
  ];
  for (const [deps, options, code] of cases) {
    const { dap, client } = host(t, deps);
    const answer = await dap.start({ root, languageId: 'python', program: 'src/app.py', ...options });
    assert.equal(answer.ok, false);
    assert.equal(answer.code, code, JSON.stringify(options));
    assert.equal(client.calls.length, 0);
  }
  const { dap } = host(t, { resolveAdapter: () => ({ ok: false, code: 'not_found', hint: 'install_lldb_dap' }) });
  assert.deepEqual(await dap.start({ root, languageId: 'cpp', program: 'src/app.py' }), { ok: false, code: 'not_found', hint: 'install_lldb_dap' });
});

test('one session at a time, and a stop ends it with disconnect and the helper stop', async (t) => {
  const root = project(t);
  const { dap, client, adapter, events } = host(t);
  assert.equal((await dap.start({ root, languageId: 'python', program: 'src/app.py' })).ok, true);
  assert.deepEqual(await dap.start({ root, languageId: 'python', program: 'src/app.py' }), { ok: false, code: 'busy' });
  assert.deepEqual(await dap.stop(), { ok: true });
  assert.equal(adapter.log.at(-1)[0], 'disconnect');
  assert.deepEqual(adapter.log.at(-1)[1], { terminateDebuggee: true });
  assert.ok(client.calls.some(([method]) => method === 'dap.stop'));
  const ended = events.find((e) => e.type === 'ended');
  assert.equal(ended.reason, 'stopped');
  assert.deepEqual(dap.status(), { state: 'idle', kind: null });
  assert.equal(client.holds(), 0, 'the hold is given back');
  assert.equal((await dap.start({ root, languageId: 'python', program: 'src/app.py' })).ok, true, 'a new session can start');
});

test('while paused: the stack names project files by relative path and nothing outside', async (t) => {
  const root = project(t);
  const frames = [
    { id: 1, name: 'add', line: 3, column: 5, source: { path: path.join(root, 'src', 'app.py'), name: 'app.py' } },
    { id: 2, name: 'run', line: 9, column: 1, source: { path: path.join(os.tmpdir(), 'lib', 'runpy.py'), name: 'runpy.py' } },
    { id: 3, name: '<native>', line: 0, column: 0 },
  ];
  const { dap, client, events } = host(t, { adapterOptions: { frames } });
  await dap.start({ root, languageId: 'python', program: 'src/app.py' });
  assert.deepEqual(await dap.stackTrace(), { ok: false, code: 'not_paused', message: '' });
  client.emit('dap.message', { session: 'dap-1', message: { seq: 50, type: 'event', event: 'stopped', body: { reason: 'breakpoint', threadId: 4 } } });
  assert.deepEqual(events.at(-1), { type: 'stopped', reason: 'breakpoint', threadId: 4, description: '' });
  assert.equal(dap.status().state, 'paused');
  const stack = await dap.stackTrace();
  assert.equal(stack.ok, true);
  assert.deepEqual(stack.frames[0], { id: 1, name: 'add', line: 3, column: 5, source: { path: 'src/app.py', name: 'app.py' } });
  assert.deepEqual(stack.frames[1].source, { path: null, name: 'runpy.py', outside: true });
  assert.deepEqual(stack.frames[2].source, { path: null, name: '', outside: true });
  assert.equal(JSON.stringify(stack).includes(os.tmpdir()), false, 'no absolute path leaves the host');
  assert.deepEqual(await dap.scopes(1), { ok: true, scopes: [{ name: 'Locals', variablesReference: 7, expensive: false }] });
  assert.deepEqual(await dap.variables(7), { ok: true, variables: [{ name: 'total', value: '5', type: 'int', variablesReference: 0 }] });
  assert.equal((await dap.variables(0)).code, 'bad_reference');
  assert.deepEqual(await dap.evaluate('total * 2', 1), { ok: true, result: '10', type: 'int', variablesReference: 0 });
  assert.equal((await dap.evaluate('  ')).code, 'bad_expression');
  assert.deepEqual(await dap.next(), { ok: true });
  assert.equal(dap.status().state, 'running');
  assert.deepEqual(events.at(-1), { type: 'continued' });
  assert.equal((await dap.next()).code, 'not_paused');
});

test('breakpoints set during a session go to the adapter by real path; bad ones are refused', async (t) => {
  const root = project(t);
  const { dap, adapter } = host(t);
  assert.equal((await dap.setBreakpoints('src/app.py', [{ line: 1 }])).code, 'no_session');
  await dap.start({ root, languageId: 'python', program: 'src/app.py' });
  const answer = await dap.setBreakpoints('src/app.py', [{ line: 2 }, { line: 5, condition: 'x > 1' }]);
  assert.deepEqual(answer, { ok: true, breakpoints: [{ line: 3, verified: true }, { line: 6, verified: true }] });
  const sent = adapter.log.at(-1)[1];
  assert.equal(sent.source.path, path.join(root, 'src', 'app.py'));
  assert.deepEqual(sent.breakpoints, [{ line: 2 }, { line: 5, condition: 'x > 1' }]);
  for (const bad of [[{ line: 0 }], [{ line: 1.5 }], 'x']) {
    assert.equal((await dap.setBreakpoints('src/app.py', bad)).code, 'bad_breakpoints');
  }
  assert.equal((await dap.setBreakpoints('../x.py', [{ line: 1 }])).code, 'bad_breakpoints');
});

test('output is passed on by category, and an adapter that ends the session ends it', async (t) => {
  const root = project(t);
  const { dap, client, events } = host(t);
  await dap.start({ root, languageId: 'python', program: 'src/app.py' });
  const say = (body) => client.emit('dap.message', { session: 'dap-1', message: { seq: 60, type: 'event', event: 'output', body } });
  say({ category: 'stdout', output: 'result 10\n' });
  say({ category: 'telemetry', output: 'hidden' });
  say({ output: 'no category\n' });
  assert.deepEqual(events.filter((e) => e.type === 'output'), [
    { type: 'output', category: 'stdout', text: 'result 10\n' },
    { type: 'output', category: 'console', text: 'no category\n' },
  ]);
  client.emit('dap.message', { session: 'dap-1', message: { seq: 61, type: 'event', event: 'exited', body: { exitCode: 4 } } });
  client.emit('dap.message', { session: 'dap-1', message: { seq: 62, type: 'event', event: 'terminated' } });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const ended = events.find((e) => e.type === 'ended');
  assert.deepEqual(ended, { type: 'ended', reason: 'terminated', code: 4 });
  assert.equal(dap.status().state, 'idle');
});

test('an adapter that exits before it answers fails the start with a hint, and frees the host', async (t) => {
  const root = project(t);
  const client = fakeClient({ adapter: () => {} });
  const original = client.request;
  client.request = async (method, params) => {
    const answer = await original(method, params);
    if (method === 'dap.start') setTimeout(() => client.emit('dap.exit', { session: answer.session, reason: 'exited', code: 1 }), 20);
    return answer;
  };
  const { dap, events } = host(t, { client });
  const answer = await dap.start({ root, languageId: 'python', program: 'src/app.py' });
  assert.equal(answer.ok, false);
  assert.equal(answer.code, 'adapter_failed');
  assert.equal(answer.hint, 'install_debugpy');
  assert.equal(dap.status().state, 'idle');
  assert.equal(client.holds(), 0);
  assert.equal(events.at(-1).state, 'idle');
});

test('a launch the adapter refuses fails with its message', async (t) => {
  const root = project(t);
  const { dap } = host(t, { adapterOptions: { fail: { launch: 'No module named debugpy\nTraceback...' } } });
  const answer = await dap.start({ root, languageId: 'python', program: 'src/app.py' });
  assert.equal(answer.code, 'launch_failed');
  assert.equal(answer.message, 'No module named debugpy Traceback...');
  assert.equal(dap.status().state, 'idle');
});

test('Node runs under the inspector adapter; events before the start reply are kept', async (t) => {
  const root = project(t);
  fs.writeFileSync(path.join(root, 'src', 'app.js'), 'console.log(1)\n');
  const seen = [];
  const client = fakeClient({ early: [['dap.inspector', { port: 4000, id: 'abc' }], ['dap.output', { category: 'stdout', text: 'early\n' }]] });
  const createNodeAdapter = ({ send, startProgram, stopProgram }) => ({
    async handle(message) {
      seen.push(message.command);
      const respond = (body = {}) => send({ seq: 1, type: 'response', request_seq: message.seq, command: message.command, success: true, body });
      if (message.command === 'initialize') respond({ supportsConfigurationDoneRequest: true });
      else if (message.command === 'launch') {
        await startProgram(message.arguments);
        send({ seq: 2, type: 'event', event: 'initialized' });
        respond();
      } else if (message.command === 'disconnect') { await stopProgram(); respond(); } else respond();
    },
    inspectorReady: (info) => seen.push(['inspector', info.port, info.id]),
    programOutput: (chunk) => seen.push(['output', chunk.text]),
    programExited: (info) => seen.push(['exited', info.code]),
    dispose: () => seen.push('dispose'),
  });
  const { dap } = host(t, {
    client, createNodeAdapter,
    resolveAdapter: () => ({ ok: true, adapter: { kind: 'node', mode: 'inspector', program: '/bin/node', args: [], label: 'Node.js' } }),
  });
  const answer = await dap.start({ root, languageId: 'javascript', program: 'src/app.js', args: ['a'] });
  assert.deepEqual(answer, { ok: true, state: 'running' });
  const [, params] = client.calls.find(([method]) => method === 'dap.start');
  assert.equal(params.mode, 'inspector');
  assert.equal(params.program, '/bin/node');
  assert.deepEqual(params.args, [INSPECTOR_FLAG, path.join(root, 'src', 'app.js'), 'a']);
  assert.deepEqual(seen.filter(Array.isArray), [['inspector', 4000, 'abc'], ['output', 'early\n']]);
  await dap.stop();
  assert.ok(seen.some((entry) => Array.isArray(entry) && entry[0] === 'exited'));
  assert.ok(seen.includes('dispose'));
});

test('the DAP connection: numbering, failures, time limits, refused reverse requests, closing', async () => {
  const sent = [];
  const connection = createDapConnection({ send: (message) => sent.push(message), timeoutMs: 30 });
  const answered = connection.request('threads');
  connection.receive({ seq: 9, type: 'response', request_seq: 1, success: true, body: { threads: [] } });
  assert.deepEqual(await answered, { threads: [] });
  const refused = connection.request('evaluate', { expression: 'x' });
  connection.receive({ seq: 10, type: 'response', request_seq: 2, success: false, message: `bad\n${'y'.repeat(400)}` });
  const failure = await refused.catch((error) => error);
  assert.equal(failure.code, 'request_failed');
  assert.ok(failure.message.length <= 300 && failure.message.startsWith('bad y'));
  assert.equal((await connection.request('slow').catch((error) => error)).code, 'timeout');
  connection.receive({ seq: 11, type: 'request', command: 'runInTerminal', arguments: {} });
  assert.deepEqual(sent.at(-1), { seq: 4, type: 'response', request_seq: 11, command: 'runInTerminal', success: false, message: 'Jenny does not support this request.' });
  for (const junk of [null, 'x', [1], { type: 'response', request_seq: 99, success: true }]) connection.receive(junk);
  const waiting = connection.request('pause');
  connection.close();
  assert.equal((await waiting.catch((error) => error)).code, 'closed');
  assert.equal((await connection.request('again').catch((error) => error)).code, 'closed');
  const broken = createDapConnection({ send: () => Promise.reject(Object.assign(new Error('x'), { code: 'unknown_session' })) });
  assert.equal((await broken.request('threads').catch((error) => error)).code, 'closed');
});

test('C6: keepRoot ends a session of another project and leaves one of the open project', async (t) => {
  const root = project(t);
  const { dap, events } = host(t);
  assert.equal((await dap.start({ root, languageId: 'python', program: 'src/app.py' })).ok, true);
  await dap.keepRoot(root.toUpperCase() === root ? root : (process.platform === 'win32' ? root.toUpperCase() : root));
  assert.notEqual(dap.status().state, 'idle', 'the same folder however spelled keeps its session');
  await dap.keepRoot(path.join(root, 'elsewhere'));
  assert.equal(dap.status().state, 'idle');
  assert.equal(events.find((e) => e.type === 'ended').reason, 'project_closed');
  assert.equal((await dap.start({ root, languageId: 'python', program: 'src/app.py' })).ok, true);
  await dap.keepRoot('');
  assert.equal(dap.status().state, 'idle', 'closing the project ends the session');
});

// ---- D3: the adapter runs inside the open dev container ---------------------------------

const FOLDER = '/workspaces/app';

/** The tools the composition hands over for an open container, with each call recorded. */
function containerTools(root, extra = {}) {
  const calls = [];
  return {
    calls,
    name: 'devcontainer',
    env: { DEVCONTAINER_ENV: 'kept-private' },
    cwd: root,
    wrapSpawn: (file, args) => { calls.push(['wrap', file, args]); return { file: 'devcontainer', args: ['exec', '--workspace-folder', root, file, ...args] }; },
    exec: async (command, options) => {
      calls.push(['exec', command, options]);
      return { ok: true, code: 0, stdout: '/usr/bin/python3\n', stderr: '', truncated: false };
    },
    paths: createContainerPaths({ root, workspaceFolder: FOLDER }),
    ...extra,
  };
}

test('D3: in a container the helper starts the wrapped adapter, and launch and breakpoints carry container paths', async (t) => {
  const root = project(t);
  fs.mkdirSync(path.join(root, 'work'));
  const tools = containerTools(root);
  const { dap, client, adapter } = host(t, { getContainer: (asked) => (asked === root ? tools : null) });
  const started = await dap.start({ root, languageId: 'python', program: 'src/app.py', cwd: 'work', breakpoints: { 'src/app.py': [{ line: 3 }] } });
  assert.deepEqual(started, { ok: true, state: 'running' });
  assert.deepEqual(tools.calls.map(([kind]) => kind), ['exec', 'wrap']);
  assert.equal(tools.calls[0][1][0], 'sh');
  assert.deepEqual(tools.calls[1].slice(1), ['/usr/bin/python3', ['-m', 'debugpy.adapter']]);
  const [method, params] = client.calls[0];
  assert.equal(method, 'dap.start');
  assert.deepEqual(params, {
    root, program: 'devcontainer', args: ['exec', '--workspace-folder', root, '/usr/bin/python3', '-m', 'debugpy.adapter'],
    env: { DEVCONTAINER_ENV: 'kept-private' }, cwd: path.join(root, 'work'), mode: 'adapter',
  });
  assert.equal(JSON.stringify(params).includes('SECRET_VALUE'), false, 'the host environment is not the container CLI environment');
  const launch = adapter.log.find(([command]) => command === 'launch')[1];
  assert.equal(launch.program, `${FOLDER}/src/app.py`);
  assert.equal(launch.cwd, `${FOLDER}/work`);
  assert.equal(adapter.log.find(([command]) => command === 'setBreakpoints')[1].source.path, `${FOLDER}/src/app.py`);
  const later = await dap.setBreakpoints('src/app.py', [{ line: 2 }]);
  assert.equal(later.ok, true);
  assert.equal(adapter.log.at(-1)[1].source.path, `${FOLDER}/src/app.py`);
});

test('D3: frames come back project-relative inside the project and as no file outside it', async (t) => {
  const root = project(t);
  const frames = [
    { id: 1, name: 'add', line: 3, column: 5, source: { path: `${FOLDER}/src/app.py`, name: 'app.py' } },
    { id: 2, name: 'run', line: 9, column: 1, source: { path: '/usr/lib/x.py', name: 'x.py' } },
    { id: 3, name: 'bare', line: 1, column: 1, source: { path: '/usr/lib/y.py' } },
  ];
  const { dap, client } = host(t, { adapterOptions: { frames }, getContainer: () => containerTools(root) });
  assert.equal((await dap.start({ root, languageId: 'python', program: 'src/app.py' })).ok, true);
  client.emit('dap.message', { session: 'dap-1', message: { seq: 50, type: 'event', event: 'stopped', body: { reason: 'breakpoint', threadId: 4 } } });
  const stack = await dap.stackTrace();
  assert.deepEqual(stack.frames[0].source, { path: 'src/app.py', name: 'app.py' });
  assert.deepEqual(stack.frames[1].source, { path: null, name: 'x.py', outside: true });
  assert.deepEqual(stack.frames[2].source, { path: null, name: 'y.py', outside: true });
  assert.equal(JSON.stringify(stack).includes('/usr/lib'), false, 'a container path never leaves the host');
});

test('D3: a request that names a file outside the mapped folder fails with outside_container and is not sent', async (t) => {
  const root = project(t);
  // The container maps only src/: the launch's cwd (the project folder) has no name in it.
  const narrow = containerTools(root, { paths: createContainerPaths({ root: path.join(root, 'src'), workspaceFolder: FOLDER }) });
  const { dap, adapter } = host(t, { getContainer: () => narrow });
  const answer = await dap.start({ root, languageId: 'python', program: 'src/app.py' });
  assert.equal(answer.ok, false);
  assert.equal(answer.code, 'outside_container');
  assert.equal(adapter.log.some(([command]) => command === 'launch'), false, 'the refused request never reaches the adapter');
  assert.equal(dap.status().state, 'idle');
});

test('D3: a Node file is refused in a container, and no inspector adapter is made', async (t) => {
  const root = project(t);
  fs.writeFileSync(path.join(root, 'src', 'app.js'), 'console.log(1)\n');
  const tools = containerTools(root);
  const { dap, client } = host(t, {
    getContainer: () => tools,
    createNodeAdapter: () => { throw new Error('no inspector adapter in a container'); },
    resolveAdapter: () => ({ ok: true, adapter: { kind: 'node', mode: 'inspector', program: '/bin/node', args: [], label: 'Node.js' } }),
  });
  assert.deepEqual(await dap.start({ root, languageId: 'javascript', program: 'src/app.js' }), { ok: false, code: 'not_in_container', hint: null });
  assert.equal(tools.calls.length, 0, 'no lookup for Node');
  assert.equal(client.calls.length, 0);
  assert.equal(dap.status().state, 'idle');
});

test('D3: a container the adapter cannot be found in fails with its code and hint', async (t) => {
  const root = project(t);
  const missing = containerTools(root, { exec: async () => ({ ok: true, code: 1, stdout: '', stderr: '', truncated: false }) });
  const down = containerTools(root, { exec: async () => ({ ok: false, code: 'timeout' }) });
  const broken = containerTools(root, { wrapSpawn: () => { throw new Error('no cli'); } });
  const cases = [[missing, 'not_found', 'install_debugpy'], [down, 'container_unavailable', null], [broken, 'container_unavailable', null]];
  for (const [tools, code, hint] of cases) {
    const { dap, client } = host(t, { getContainer: () => tools });
    const answer = await dap.start({ root, languageId: 'python', program: 'src/app.py' });
    assert.deepEqual({ ok: answer.ok, code: answer.code, hint: answer.hint }, { ok: false, code, hint });
    assert.equal(client.calls.length, 0);
    assert.equal(dap.status().state, 'idle');
  }
});

test('D3: no container (null, or a throw) leaves the host exactly as it was', async (t) => {
  const root = project(t);
  for (const getContainer of [() => null, () => { throw new Error('no devcontainer'); }]) {
    const { dap, client, adapter } = host(t, { getContainer });
    assert.equal((await dap.start({ root, languageId: 'python', program: 'src/app.py' })).ok, true);
    assert.equal(client.calls[0][1].program, '/py/python');
    assert.deepEqual(client.calls[0][1].env, { PATH: '/bin', SECRET_VALUE: 'never-shown' });
    assert.equal(adapter.log.find(([command]) => command === 'launch')[1].program, path.join(root, 'src', 'app.py'));
    await dap.stop();
  }
});
