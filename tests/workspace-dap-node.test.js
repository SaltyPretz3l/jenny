'use strict';

// new-test-file: services/workspace-dap-node.js is a new surface

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createNodeInspectorAdapter } = require('../services/workspace-dap-node');

const FIXTURES = path.join(__dirname, 'fixtures', 'dap-node');
const fixturePath = (name) => path.join(FIXTURES, name);
const UUID = '0123abcd-0123-4abc-8def-0123456789ab';
const sameFile = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

// The test plays the host and the supervised helper: it starts a real Node under the
// inspector, feeds the adapter what the helper would report and records what it sends.
function makeHarness(options = {}) {
  const messages = [];
  const watchers = new Set();
  const cursors = new Map();
  const counters = { start: 0, stop: 0 };
  let child = null;
  let childClosed = Promise.resolve();
  let forwardExit = true;
  let requestSeq = 1;
  let adapter = null;

  const send = (message) => {
    messages.push(message);
    for (const watcher of [...watchers]) watcher();
  };

  function waitFor(find, label, ms = 8000) {
    return new Promise((resolve, reject) => {
      let timer = null;
      const check = () => {
        const hit = find();
        if (hit === undefined) return;
        clearTimeout(timer);
        watchers.delete(check);
        resolve(hit);
      };
      timer = setTimeout(() => {
        watchers.delete(check);
        reject(new Error(`timed out waiting for ${label}`));
      }, ms);
      watchers.add(check);
      check();
    });
  }

  const defaultStart = async ({ program, args, cwd }) => {
    counters.start += 1;
    child = spawn(process.execPath, ['--inspect-brk=127.0.0.1:0', program, ...args], {
      cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    childClosed = new Promise((resolve) => child.once('close', resolve));
    let banner = '';
    let announced = false;
    child.stdout.on('data', (chunk) => adapter.programOutput({ category: 'stdout', text: chunk.toString('utf8') }));
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      adapter.programOutput({ category: 'stderr', text });
      if (announced) return;
      banner += text;
      const match = /ws:\/\/127\.0\.0\.1:(\d+)\/([0-9a-f-]{36})/i.exec(banner);
      if (!match) return;
      announced = true;
      adapter.inspectorReady({ port: Number(match[1]), id: match[2] });
    });
    child.on('close', (code) => { if (forwardExit) adapter.programExited({ code }); });
  };

  const startProgram = async (spec) => {
    if (options.startProgram) return options.startProgram(spec, harness);
    return defaultStart(spec);
  };
  const stopProgram = async () => {
    counters.stop += 1;
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
  };

  adapter = createNodeInspectorAdapter({
    send, startProgram, stopProgram,
    ...(options.WebSocketImpl ? { WebSocketImpl: options.WebSocketImpl } : {}),
    ...(options.platform ? { platform: options.platform } : {}),
    ...(options.timeouts ? { timeouts: options.timeouts } : {}),
  });

  const harness = {
    adapter, messages, counters,
    get child() { return child; },
    setForwardExit(value) { forwardExit = value; },
    waitFor,
    async request(command, args) {
      const seq = requestSeq;
      requestSeq += 1;
      adapter.handle({ seq, type: 'request', command, arguments: args });
      return waitFor(() => messages.find((m) => m.type === 'response' && m.request_seq === seq), `response to ${command}`);
    },
    async ok(command, args) {
      const response = await harness.request(command, args);
      assert.equal(response.success, true, `${command}: ${response.message}`);
      assert.equal(response.command, command);
      return response.body;
    },
    async fails(command, args) {
      const response = await harness.request(command, args);
      assert.equal(response.success, false, `${command} should fail`);
      return response.message;
    },
    // The next not-yet-consumed event of this name (optionally matching a predicate).
    async waitEvent(name, predicate = () => true, ms) {
      return waitFor(() => {
        const from = cursors.get(name) || 0;
        for (let i = from; i < messages.length; i += 1) {
          const m = messages[i];
          if (m.type === 'event' && m.event === name && predicate(m.body)) {
            cursors.set(name, i + 1);
            return m.body === undefined ? {} : m.body;
          }
        }
        return undefined;
      }, `event ${name}`, ms);
    },
    events(name) { return messages.filter((m) => m.type === 'event' && m.event === name).map((m) => m.body); },
    async frames() {
      const body = await harness.ok('stackTrace', { threadId: 1 });
      return body.stackFrames;
    },
    async cleanup() {
      adapter.dispose();
      if (child && child.exitCode === null && child.signalCode === null) child.kill();
      await childClosed;
    },
  };
  return harness;
}

function useHarness(t, options) {
  const h = makeHarness(options);
  t.after(() => h.cleanup());
  return h;
}

async function startSession(h, file, { stopOnEntry = false, setup } = {}) {
  await h.ok('initialize', {});
  const launching = h.request('launch', { program: fixturePath(file), args: [], cwd: FIXTURES, stopOnEntry });
  await h.waitEvent('initialized');
  if (setup) await setup();
  await h.ok('configurationDone');
  const response = await launching;
  assert.equal(response.success, true, response.message);
}

const setBreakpoints = (h, file, breakpoints) => h.ok('setBreakpoints', { source: { path: fixturePath(file) }, breakpoints });
const localVariables = async (h, frameId) => {
  const { scopes } = await h.ok('scopes', { frameId });
  const local = scopes.find((s) => s.name === 'Local');
  assert.ok(local, 'a Local scope');
  const { variables } = await h.ok('variables', { variablesReference: local.variablesReference });
  return Object.fromEntries(variables.map((v) => [v.name, v]));
};
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('initialize answers the capabilities and unknown requests fail', async (t) => {
  const h = useHarness(t);
  const body = await h.ok('initialize', {});
  assert.deepEqual(body, {
    supportsConfigurationDoneRequest: true,
    supportsConditionalBreakpoints: true,
    supportsEvaluateForHovers: true,
    supportsTerminateRequest: true,
  });
  assert.equal(await h.fails('setVariable', {}), 'This request is not supported for Node.js.');
  assert.equal(await h.fails('stackTrace', { threadId: 1 }), 'The program is not paused.');
  const seqs = h.messages.map((m) => m.seq);
  assert.deepEqual(seqs, seqs.map((_, i) => i + 1));
});

test('a breakpoint hit reports the stack with function names, file names and lines', async (t) => {
  const h = useHarness(t);
  await startSession(h, 'basic.js', { setup: async () => {
    const body = await setBreakpoints(h, 'basic.js', [{ line: 4 }]);
    assert.equal(body.breakpoints.length, 1);
    assert.equal(body.breakpoints[0].verified, true);
    assert.equal(body.breakpoints[0].line, 4);
    assert.equal(Number.isInteger(body.breakpoints[0].id), true);
  } });
  const stopped = await h.waitEvent('stopped');
  assert.deepEqual(stopped, { reason: 'breakpoint', threadId: 1, allThreadsStopped: true });
  assert.deepEqual(await h.ok('threads', {}), { threads: [{ id: 1, name: 'main' }] });
  const frames = await h.frames();
  assert.equal(frames[0].name, 'add');
  assert.equal(frames[0].line, 4);
  assert.equal(frames[0].source.name, 'basic.js');
  assert.ok(sameFile(frames[0].source.path, fixturePath('basic.js')));
  assert.equal(frames[1].name, 'run');
  assert.equal(frames[1].line, 13);
  assert.equal(frames[2].line, 18);
  assert.equal(frames[2].source.name, 'basic.js');
  const internal = frames.find((f) => f.source.presentationHint === 'deemphasize');
  assert.ok(internal, 'Node internals are de-emphasised');
  assert.match(internal.source.name, /^node:/);
  assert.equal(new Set(frames.map((f) => f.id)).size, frames.length);
  const page = await h.ok('stackTrace', { threadId: 1, startFrame: 1, levels: 1 });
  assert.equal(page.stackFrames.length, 1);
  assert.equal(page.stackFrames[0].name, 'run');
  assert.equal(page.totalFrames, frames.length);
  await h.ok('continue', { threadId: 1 });
  await h.waitEvent('exited');
});

test('the Local scope shows values and nested objects expand through their references', async (t) => {
  const h = useHarness(t);
  await startSession(h, 'basic.js', { setup: () => setBreakpoints(h, 'basic.js', [{ line: 14 }]) });
  await h.waitEvent('stopped');
  const frames = await h.frames();
  assert.equal(frames[0].name, 'run');
  const locals = await localVariables(h, frames[0].id);
  assert.equal(locals.count.value, '7');
  assert.equal(locals.count.type, 'number');
  assert.equal(locals.count.variablesReference, 0);
  assert.equal(locals.label.value, '"hello"');
  assert.equal(locals.nothing.value, 'undefined');
  assert.equal(locals.total.value, '9');
  assert.equal(locals.config.value, 'Object');
  assert.ok(locals.config.variablesReference > 0);
  const config = await h.ok('variables', { variablesReference: locals.config.variablesReference });
  const inner = config.variables.find((v) => v.name === 'inner');
  const list = config.variables.find((v) => v.name === 'list');
  assert.equal(list.value, 'Array(2)');
  const deep = await h.ok('variables', { variablesReference: inner.variablesReference });
  assert.deepEqual(deep.variables.map((v) => [v.name, v.value]), [['deep', '42']]);
  const items = await h.ok('variables', { variablesReference: list.variablesReference });
  assert.deepEqual(items.variables.filter((v) => v.name !== 'length').map((v) => [v.name, v.value]), [['0', '1'], ['1', '2']]);
  const { scopes } = await h.ok('scopes', { frameId: frames[0].id });
  assert.ok(scopes.some((s) => s.name === 'Global' && s.expensive === true));
  assert.ok(scopes.some((s) => s.name === 'Local' && !s.expensive));
  assert.equal(await h.fails('scopes', { frameId: 123456 }), 'That frame is no longer valid.');
  const staleRef = locals.config.variablesReference;
  await h.ok('next', { threadId: 1 });
  await h.waitEvent('stopped');
  assert.equal(await h.fails('variables', { variablesReference: staleRef }), 'That variable reference is no longer valid.');
});

test('next moves one line; stepIn and stepOut follow a call', async (t) => {
  const h = useHarness(t);
  await startSession(h, 'basic.js', { setup: () => setBreakpoints(h, 'basic.js', [{ line: 13 }]) });
  await h.waitEvent('stopped');
  assert.equal((await h.frames())[0].line, 13);
  await h.ok('next', { threadId: 1 });
  assert.equal((await h.waitEvent('stopped')).reason, 'step');
  let frames = await h.frames();
  assert.equal(frames[0].name, 'run');
  assert.equal(frames[0].line, 14);

  // A second run: stepIn enters add, stepOut returns to run.
  const h2 = useHarness(t);
  await startSession(h2, 'basic.js', { setup: () => setBreakpoints(h2, 'basic.js', [{ line: 13 }]) });
  await h2.waitEvent('stopped');
  await h2.ok('stepIn', { threadId: 1 });
  assert.equal((await h2.waitEvent('stopped')).reason, 'step');
  frames = await h2.frames();
  assert.equal(frames[0].name, 'add');
  assert.equal(frames[0].line, 4);
  await h2.ok('stepOut', { threadId: 1 });
  assert.equal((await h2.waitEvent('stopped')).reason, 'step');
  frames = await h2.frames();
  assert.equal(frames[0].name, 'run');
  assert.equal(frames[0].line, 14); // back in run, past the finished call
});

test('evaluate runs in a frame, falls back to the global scope and reports thrown errors', async (t) => {
  const h = useHarness(t);
  await startSession(h, 'basic.js', { setup: () => setBreakpoints(h, 'basic.js', [{ line: 5 }]) });
  await h.waitEvent('stopped');
  const frames = await h.frames();
  const sum = await h.ok('evaluate', { expression: 'a + b', frameId: frames[0].id, context: 'watch' });
  assert.equal(sum.result, '9');
  assert.equal(sum.type, 'number');
  assert.equal(sum.variablesReference, 0);
  const obj = await h.ok('evaluate', { expression: '({ x: { y: 1 } })', frameId: frames[0].id });
  assert.equal(obj.result, 'Object');
  assert.ok(obj.variablesReference > 0);
  const text = await h.ok('evaluate', { expression: '"a" + "b"' });
  assert.equal(text.result, '"ab"');
  const global = await h.ok('evaluate', { expression: '6 * 7', context: 'repl' });
  assert.equal(global.result, '42');
  const typeError = await h.fails('evaluate', { expression: 'a.x.y', frameId: frames[0].id });
  assert.match(typeError, /^TypeError/);
  assert.ok(typeError.length <= 500);
  assert.match(await h.fails('evaluate', { expression: 'nope + 1', frameId: frames[0].id }), /^ReferenceError: nope is not defined/);
  assert.equal(await h.fails('evaluate', { expression: 'x'.repeat(10001) }), 'The expression is too long.');
});

test('a conditional breakpoint only stops when its condition is true', async (t) => {
  const h = useHarness(t);
  await startSession(h, 'loop.js', { setup: async () => {
    const body = await setBreakpoints(h, 'loop.js', [{ line: 5, condition: 'i === 3' }]);
    assert.equal(body.breakpoints[0].verified, true);
  } });
  await h.waitEvent('stopped');
  const frames = await h.frames();
  assert.equal(frames[0].line, 5);
  assert.equal((await h.ok('evaluate', { expression: 'i', frameId: frames[0].id })).result, '3');
  await h.ok('continue', { threadId: 1 });
  const exited = await h.waitEvent('exited');
  assert.equal(exited.exitCode, 0);
  assert.equal(h.events('stopped').length, 1);
});

test('setting a file\'s breakpoints again replaces the earlier ones', async (t) => {
  const h = useHarness(t);
  await startSession(h, 'loop.js', { setup: async () => {
    await setBreakpoints(h, 'loop.js', [{ line: 5 }]);
    const second = await setBreakpoints(h, 'loop.js', [{ line: 7 }]);
    assert.equal(second.breakpoints[0].line, 7);
  } });
  await h.waitEvent('stopped');
  assert.equal((await h.frames())[0].line, 7);
  await h.ok('continue', { threadId: 1 });
  await h.waitEvent('exited');
  assert.equal(h.events('stopped').length, 1);
  const none = await h.ok('setBreakpoints', { source: { path: fixturePath('loop.js') }, breakpoints: [] });
  assert.deepEqual(none.breakpoints, []);
});

test('stopOnEntry keeps the first-line pause and continue runs the program', async (t) => {
  const h = useHarness(t);
  await startSession(h, 'basic.js', { stopOnEntry: true });
  const stopped = await h.waitEvent('stopped');
  assert.deepEqual(stopped, { reason: 'entry', threadId: 1, allThreadsStopped: true });
  const frames = await h.frames();
  assert.equal(frames[0].source.name, 'basic.js');
  assert.equal(await h.fails('pause', { threadId: 1 }), 'The program is already paused.');
  await h.ok('continue', { threadId: 1 });
  await h.waitEvent('exited');
  assert.equal(h.events('stopped').length, 1);
});

test('program output is delivered with the inspector banner lines hidden; exit is reported once', async (t) => {
  const h = useHarness(t);
  await startSession(h, 'exit-code.js');
  const exited = await h.waitEvent('exited');
  assert.equal(exited.exitCode, 3);
  await h.waitEvent('terminated');
  await delay(100);
  const outputs = h.events('output');
  const stdout = outputs.filter((o) => o.category === 'stdout').map((o) => o.output).join('');
  const stderr = outputs.filter((o) => o.category === 'stderr').map((o) => o.output).join('');
  assert.match(stdout, /out-line/);
  assert.match(stderr, /err-line/);
  assert.doesNotMatch(stderr, /Debugger|inspector|Waiting for the debugger/);
  assert.equal(h.events('exited').length, 1);
  assert.equal(h.events('terminated').length, 1);
});

test('a program that calls process.exit is not reported as a lost connection', async (t) => {
  const h = useHarness(t, { timeouts: { lostGrace: 100 } });
  await startSession(h, 'hard-exit.js');
  assert.equal((await h.waitEvent('exited')).exitCode, 5);
  await h.waitEvent('terminated');
  await delay(300);
  assert.equal(h.events('output').filter((o) => o.category === 'console').length, 0);
  assert.equal(h.events('terminated').length, 1);
});

test('pause stops a running program and the state rules hold', async (t) => {
  const h = useHarness(t);
  await startSession(h, 'spin.js');
  await h.waitEvent('output', (o) => /spinning/.test(o.output));
  assert.equal(await h.fails('next', { threadId: 1 }), 'The program is not paused.');
  await h.ok('pause', { threadId: 1 });
  assert.equal((await h.waitEvent('stopped')).reason, 'pause');
  assert.equal(await h.fails('pause', { threadId: 1 }), 'The program is already paused.');
  assert.deepEqual(await h.ok('continue', { threadId: 1 }), { allThreadsContinued: true });
  assert.equal(await h.fails('continue', { threadId: 1 }), 'The program is not paused.');
});

test('disconnect ends a running program and terminated is emitted once', async (t) => {
  const h = useHarness(t);
  await startSession(h, 'spin.js');
  await h.waitEvent('output', (o) => /spinning/.test(o.output));
  await h.ok('disconnect', {});
  await h.waitEvent('terminated');
  await h.waitEvent('exited');
  await delay(150);
  assert.equal(h.events('terminated').length, 1);
  assert.equal(h.events('exited').length, 1);
  assert.equal(h.counters.stop, 1);
  assert.equal(h.child.exitCode !== null || h.child.signalCode !== null, true);
  const response = h.messages.find((m) => m.type === 'response' && m.command === 'disconnect');
  const terminated = h.messages.find((m) => m.type === 'event' && m.event === 'terminated');
  assert.ok(response.seq < terminated.seq, 'the response comes before terminated');
});

test('a connection that drops while the program runs is reported once', async (t) => {
  const h = useHarness(t, { timeouts: { lostGrace: 50 } });
  h.setForwardExit(false);
  await startSession(h, 'spin.js');
  await h.waitEvent('output', (o) => /spinning/.test(o.output));
  h.child.kill();
  const lost = await h.waitEvent('output', (o) => o.category === 'console');
  assert.equal(lost.output, 'The debugger lost its connection to Node.');
  await h.waitEvent('terminated');
  await delay(100);
  assert.equal(h.events('terminated').length, 1);
});

test('launch fails with plain messages when the program cannot start or never attaches', async (t) => {
  const rejecting = useHarness(t, { startProgram: async () => { throw new Error('C:\\secret\\place\\node.exe: spawn failed'); } });
  await rejecting.ok('initialize', {});
  const message = await rejecting.fails('launch', { program: fixturePath('basic.js'), args: [], cwd: FIXTURES });
  assert.equal(message, 'The program could not be started.');
  assert.equal(await rejecting.fails('launch', { program: fixturePath('basic.js') }), 'The program was already launched.');

  const silent = useHarness(t, { startProgram: async () => {}, timeouts: { inspector: 100, cdp: 1000 } });
  assert.equal(await silent.fails('launch', { program: fixturePath('basic.js') }), 'Node did not start its debugger.');
  assert.equal(silent.counters.stop, 1);

  const exiting = useHarness(t, { startProgram: async (_spec, harness) => { setTimeout(() => harness.adapter.programExited({ code: 1 }), 10); } });
  assert.equal(await exiting.fails('launch', { program: fixturePath('basic.js') }), 'The program ended before the debugger attached.');
  assert.equal(exiting.events('exited').length, 0);

  const noProgram = useHarness(t);
  assert.equal(await noProgram.fails('launch', { args: [] }), 'The program to debug is missing.');
});

test('an inspector address that is not a local debugger address is refused', async (t) => {
  for (const address of [{ port: 9229, id: '../../etc' }, { port: 70000, id: UUID }, { port: 'x', id: UUID }, { port: 9229, id: `${UUID}/x` }]) {
    const h = useHarness(t, { startProgram: async (_spec, harness) => { harness.adapter.inspectorReady(address); } });
    assert.equal(await h.fails('launch', { program: fixturePath('basic.js') }), 'Node reported an invalid debugger address.');
    assert.equal(h.counters.stop, 1);
  }
});

function makeFakeSocket({ silent = false } = {}) {
  return class FakeSocket {
    static instances = [];
    constructor(url) {
      this.url = url;
      this.sent = [];
      this.handlers = {};
      FakeSocket.instances.push(this);
      setTimeout(() => this.fire('open', {}), 0);
    }

    addEventListener(name, fn) { (this.handlers[name] = this.handlers[name] || []).push(fn); }

    fire(name, event) { for (const fn of this.handlers[name] || []) fn(event); }

    send(text) {
      const message = JSON.parse(text);
      this.sent.push(message);
      if (silent) return;
      setTimeout(() => {
        const result = message.method === 'Debugger.setBreakpointByUrl' ? { breakpointId: `bp:${message.id}`, locations: [] } : {};
        this.fire('message', { data: JSON.stringify({ id: message.id, result }) });
        if (message.method === 'Runtime.runIfWaitingForDebugger') {
          this.fire('message', { data: JSON.stringify({ method: 'Debugger.paused', params: { callFrames: [], reason: 'Break on start', hitBreakpoints: [] } }) });
        }
      }, 0);
    }

    close() {}
  };
}

const fakeStart = async (_spec, harness) => {
  queueMicrotask(() => harness.adapter.inspectorReady({ port: 9229, id: UUID }));
};

test('breakpoints address the file by URL on posix and by a case-insensitive pattern on Windows', async (t) => {
  const Socket = makeFakeSocket();
  const posix = useHarness(t, { WebSocketImpl: Socket, platform: 'linux', startProgram: fakeStart });
  await posix.ok('initialize', {});
  await posix.ok('launch', { program: '/srv/app/main.js' });
  assert.equal(Socket.instances[0].url, `ws://127.0.0.1:9229/${UUID}`);
  const body = await posix.ok('setBreakpoints', { source: { path: '/srv/app/main.js' }, breakpoints: [{ line: 3, condition: 'x > 1' }, { line: 0 }] });
  assert.deepEqual(body.breakpoints.map((b) => [b.verified, b.line]), [[false, 3], [false, 0]]);
  const set = Socket.instances[0].sent.filter((m) => m.method === 'Debugger.setBreakpointByUrl');
  assert.equal(set.length, 1);
  assert.deepEqual(set[0].params, { lineNumber: 2, columnNumber: 0, condition: 'x > 1', url: 'file:///srv/app/main.js' });
  await posix.ok('setBreakpoints', { source: { path: '/srv/app/main.js' }, breakpoints: [] });
  assert.ok(Socket.instances[0].sent.some((m) => m.method === 'Debugger.removeBreakpoint'));

  const WinSocket = makeFakeSocket();
  const win = useHarness(t, { WebSocketImpl: WinSocket, platform: 'win32', startProgram: fakeStart });
  await win.ok('initialize', {});
  await win.ok('launch', { program: 'C:\\Proj\\a.js' });
  await win.ok('setBreakpoints', { source: { path: 'C:\\Proj\\a.js' }, breakpoints: [{ line: 10 }] });
  const winSet = WinSocket.instances[0].sent.find((m) => m.method === 'Debugger.setBreakpointByUrl');
  assert.equal(winSet.params.url, undefined);
  const pattern = new RegExp(winSet.params.urlRegex);
  assert.ok(pattern.test('file:///c:/proj/A.js'));
  assert.ok(pattern.test('file:///C:/Proj/a.js'));
  assert.ok(!pattern.test('file:///c:/proj/b.js'));
  assert.ok(!pattern.test('file:///c:/proj/ajs'));
});

test('a debugger that does not answer fails the request instead of hanging', async (t) => {
  const Socket = makeFakeSocket({ silent: true });
  const h = useHarness(t, { WebSocketImpl: Socket, startProgram: fakeStart, timeouts: { inspector: 1000, cdp: 100 } });
  assert.equal(await h.fails('launch', { program: fixturePath('basic.js') }), 'Node did not answer the debugger.');
  assert.equal(h.counters.stop, 1);
});

test('too many breakpoints in one file are refused', async (t) => {
  const Socket = makeFakeSocket();
  const h = useHarness(t, { WebSocketImpl: Socket, startProgram: fakeStart });
  await h.ok('launch', { program: fixturePath('basic.js') });
  const breakpoints = Array.from({ length: 1001 }, (_, i) => ({ line: i + 1 }));
  assert.equal(await h.fails('setBreakpoints', { source: { path: fixturePath('basic.js') }, breakpoints }), 'Too many breakpoints in one file.');
});

test('standard error is filtered by line even when a chunk ends mid-line', async (t) => {
  const h = useHarness(t, { startProgram: async () => {} });
  h.adapter.programOutput({ category: 'stderr', text: 'Debugger listening on ws://127.0.0.1:1/x\nreal ' });
  h.adapter.programOutput({ category: 'stderr', text: 'error\nDebugger att' });
  h.adapter.programOutput({ category: 'stderr', text: 'ached.\nFor help, see: https://nodejs.org/en/docs/inspector\ntail' });
  h.adapter.programOutput({ category: 'stdout', text: 'Debugger attached. (stdout is never filtered)' });
  h.adapter.programExited({ code: 0 });
  const stderr = h.events('output').filter((o) => o.category === 'stderr').map((o) => o.output).join('');
  assert.equal(stderr, 'real error\ntail');
  assert.ok(h.events('output').some((o) => o.category === 'stdout' && /never filtered/.test(o.output)));
  assert.deepEqual(h.events('exited'), [{ exitCode: 0 }]);
  assert.equal(h.events('terminated').length, 1);
  h.adapter.programExited({ code: 1 });
  assert.equal(h.events('exited').length, 1);
});
