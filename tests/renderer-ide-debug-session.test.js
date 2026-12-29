'use strict';
// new-test-file: row 224 C6, the Debug tab's session client (a new surface: the renderer's model of a debug session).

const assert = require('node:assert/strict');
const test = require('node:test');

const { createIdeDebugSession } = require('../renderer/features/renderer-ide-debug-session');

const flush = async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve(); };

function fakeApi(overrides = {}) {
  const calls = [];
  let listener = null;
  const answers = {
    status: { ok: true, state: 'idle', kind: null },
    breakpoints: { ok: true, files: {} },
    start: { ok: true, state: 'running' },
    stackTrace: { ok: true, frames: [] },
    scopes: { ok: true, scopes: [] },
    variables: { ok: true, variables: [] },
    evaluate: { ok: true, result: '3', type: 'int', variablesReference: 0 },
    setBreakpoints: (payload) => ({ ok: true, sent: false, breakpoints: payload.breakpoints.map((b) => ({ ...b, verified: false })) }),
    ...overrides,
  };
  const api = { onEvent: (fn) => { listener = fn; return () => { listener = null; }; } };
  for (const method of ['status', 'breakpoints', 'start', 'stop', 'restart', 'continue', 'next', 'stepIn', 'stepOut', 'pause', 'stackTrace', 'scopes', 'variables', 'evaluate', 'setBreakpoints']) {
    api[method] = async (payload) => {
      calls.push([method, payload]);
      const answer = answers[method];
      return typeof answer === 'function' ? answer(payload) : (answer || { ok: true });
    };
  }
  return { api, calls, emit: (event) => listener?.(event), hasListener: () => Boolean(listener) };
}

async function session(t, overrides) {
  const fake = fakeApi(overrides);
  const s = createIdeDebugSession({ getApi: () => fake.api });
  const why = [];
  s.onChange((reason) => why.push(reason));
  t.after(() => s.dispose());
  s.begin();
  await flush();
  fake.calls.length = 0;
  return { s, ...fake, why };
}

test('begin listens, reads the status and the project breakpoints', async (t) => {
  const fake = fakeApi({ breakpoints: { ok: true, files: { 'src/a.py': [{ line: 3 }] } } });
  const s = createIdeDebugSession({ getApi: () => fake.api });
  t.after(() => s.dispose());
  s.begin();
  s.begin();
  await flush();
  assert.ok(fake.hasListener());
  assert.deepEqual(fake.calls.map(([m]) => m).sort(), ['breakpoints', 'status'], 'begin runs once');
  assert.deepEqual(s.getBreakpoints('src/a.py'), [{ line: 3, verified: false }]);
  assert.equal(s.hasBreakpoint('src/a.py', 3), true);
  assert.deepEqual(s.breakpointPaths(), ['src/a.py']);
});

test('start clears the console, sends the rebuilt payload and reports a refusal', async (t) => {
  const { s, calls } = await session(t, { start: { ok: false, code: 'not_found', hint: 'install_debugpy' } });
  const answer = await s.start({ path: 'a.py', languageId: 'python', args: ['x', 2], stopOnEntry: true, extra: 1 });
  assert.equal(answer.ok, false);
  assert.deepEqual(calls.find(([m]) => m === 'start')[1], { path: 'a.py', languageId: 'python', args: ['x', '2'], stopOnEntry: true });
  assert.equal(s.getState().state, 'idle');
  assert.deepEqual(s.getState().lastError, { code: 'not_found', hint: 'install_debugpy', message: '' });
});

test('a stop loads the stack, picks the first project frame, opens cheap scopes and evaluates watches', async (t) => {
  const frames = [
    { id: 1, name: 'lib', line: 10, column: 1, source: { path: null, name: 'lib.py', outside: true } },
    { id: 2, name: 'main', line: 7, column: 1, source: { path: 'src/app.py', name: 'app.py' } },
  ];
  const { s, calls, emit } = await session(t, {
    stackTrace: { ok: true, frames },
    scopes: { ok: true, scopes: [{ name: 'Locals', variablesReference: 5, expensive: false }, { name: 'Globals', variablesReference: 6, expensive: true }] },
    variables: { ok: true, variables: [{ name: 'x', value: '1', type: 'int', variablesReference: 0 }] },
  });
  await s.start({ path: 'src/app.py', languageId: 'python' });
  s.addWatch('x + 1');
  emit({ type: 'stopped', reason: 'breakpoint', threadId: 4 });
  await flush();
  const state = s.getState();
  assert.equal(state.state, 'paused');
  assert.deepEqual(state.paused, { path: 'src/app.py', line: 7, name: 'main', top: false });
  assert.equal(state.selectedFrameId, 2);
  assert.deepEqual(calls.find(([m]) => m === 'stackTrace')[1], { threadId: 4 });
  assert.deepEqual(calls.find(([m]) => m === 'scopes')[1], { frameId: 2 });
  assert.ok(state.expanded.has(5) && !state.expanded.has(6), 'only the cheap scope opens');
  assert.equal(state.variables.get(5).items[0].name, 'x');
  assert.equal(state.watches[0].result, '3');
  assert.deepEqual(calls.filter(([m]) => m === 'evaluate').at(-1)[1], { expression: 'x + 1', frameId: 2 });
});

test('an answer for an older stop is dropped; continue clears the paused views', async (t) => {
  let release;
  const slow = new Promise((resolve) => { release = resolve; });
  let first = true;
  const { s, emit } = await session(t, {
    stackTrace: async () => {
      if (first) { first = false; await slow; return { ok: true, frames: [{ id: 9, name: 'old', line: 1, source: { path: 'old.py' } }] }; }
      return { ok: true, frames: [{ id: 3, name: 'new', line: 2, source: { path: 'new.py' } }] };
    },
  });
  await s.start({ path: 'a.py', languageId: 'python' });
  emit({ type: 'stopped', reason: 'step', threadId: 1 });
  emit({ type: 'continued' });
  emit({ type: 'stopped', reason: 'step', threadId: 1 });
  await flush();
  release();
  await flush();
  assert.equal(s.getState().paused.path, 'new.py');
  emit({ type: 'continued' });
  assert.equal(s.getState().state, 'running');
  assert.equal(s.getState().paused, null);
  assert.deepEqual(s.getState().frames, []);
});

test('steps go to the paused thread and only while paused', async (t) => {
  const { s, calls, emit } = await session(t);
  await s.start({ path: 'a.py', languageId: 'python' });
  assert.equal((await s.next()).code, 'not_paused');
  emit({ type: 'stopped', reason: 'step', threadId: 7 });
  await flush();
  await s.next();
  assert.deepEqual(calls.filter(([m]) => m === 'next')[0][1], { threadId: 7 });
  emit({ type: 'continued' });
  await s.pause();
  assert.deepEqual(calls.filter(([m]) => m === 'pause')[0][1], { threadId: 7 });
});

test('variables expand lazily and collapse; errors are kept per reference', async (t) => {
  const { s, calls, emit } = await session(t, { variables: async ({ variablesReference }) => (variablesReference === 8 ? { ok: false, code: 'failed' } : { ok: true, variables: [] }) });
  await s.start({ path: 'a.py', languageId: 'python' });
  emit({ type: 'stopped', reason: 'step', threadId: 1 });
  await flush();
  s.toggleExpand(8);
  await flush();
  assert.equal(s.getState().variables.get(8).error, 'failed');
  s.toggleExpand(8);
  assert.equal(s.getState().expanded.has(8), false);
  s.toggleExpand(8);
  await flush();
  assert.equal(calls.filter(([m, p]) => m === 'variables' && p.variablesReference === 8).length, 2, 'a failed load is asked again');
  s.toggleExpand(0);
  assert.equal(s.getState().expanded.has(0), false);
});

test('the console prints output, evaluations and the end, and stays bounded', async (t) => {
  const { s, emit } = await session(t);
  assert.equal((await s.evaluateConsole('1+1')).code, 'no_session');
  await s.start({ path: 'a.py', languageId: 'python' });
  emit({ type: 'output', category: 'stdout', text: 'hello\n' });
  emit({ type: 'output', category: 'weird', text: 'x' });
  await s.evaluateConsole('1+2');
  emit({ type: 'ended', reason: 'exited', code: 0 });
  const lines = s.getState().console;
  assert.deepEqual(lines.map((l) => l.category), ['stdout', 'console', 'input', 'result', 'session']);
  assert.equal(lines[2].text, '> 1+2');
  assert.match(lines[4].text, /exit code 0/);
  for (let i = 0; i < 1100; i += 1) emit({ type: 'output', category: 'stdout', text: 'y' });
  assert.equal(s.getState().console.length, 1000);
  s.clearConsole();
  assert.equal(s.getState().console.length, 0);
});

test('toggling a breakpoint is shown at once, sent to main, and its verified answer kept', async (t) => {
  const { s, calls } = await session(t, { setBreakpoints: (payload) => ({ ok: true, sent: true, breakpoints: payload.breakpoints.map((b) => ({ line: b.line, verified: b.line !== 9 })) }) });
  const pending = s.toggleBreakpoint('src/a.py', 9);
  assert.equal(s.hasBreakpoint('src/a.py', 9), true, 'shown before main answers');
  await pending;
  await s.toggleBreakpoint('src/a.py', 3);
  assert.deepEqual(s.getBreakpoints('src/a.py'), [{ line: 3, verified: true }, { line: 9, verified: false }]);
  assert.deepEqual(calls.filter(([m]) => m === 'setBreakpoints').at(-1)[1], { path: 'src/a.py', breakpoints: [{ line: 3 }, { line: 9 }] });
  await s.toggleBreakpoint('src/a.py', 3);
  await s.toggleBreakpoint('src/a.py', 9);
  assert.deepEqual(s.breakpointPaths(), []);
  assert.equal((await s.toggleBreakpoint('src/a.py', 0)).code, 'bad_line');
});

test('changes to one file are sent in order, and the newest wins', async (t) => {
  const seen = [];
  const { s } = await session(t, {
    setBreakpoints: async (payload) => { seen.push(payload.breakpoints.map((b) => b.line)); await Promise.resolve(); return { ok: true, sent: false, breakpoints: payload.breakpoints }; },
  });
  const a = s.toggleBreakpoint('f.js', 1);
  const b = s.toggleBreakpoint('f.js', 2);
  await Promise.all([a, b]);
  assert.deepEqual(seen, [[1], [1, 2]]);
  assert.deepEqual(s.getBreakpoints('f.js').map((x) => x.line), [1, 2]);
});

test('a project switch drops the old views and reads the new project breakpoints', async (t) => {
  const { s, calls, emit } = await session(t);
  await s.start({ path: 'a.py', languageId: 'python' });
  s.addWatch('a');
  emit({ type: 'output', category: 'stdout', text: 'old' });
  s.resetForRoot();
  await flush();
  const state = s.getState();
  assert.equal(state.state, 'idle');
  assert.deepEqual(state.watches, []);
  assert.deepEqual(state.console, []);
  assert.ok(calls.filter(([m]) => m === 'breakpoints').length >= 1);
});

test('a missing bridge answers unavailable and never throws', async (t) => {
  const s = createIdeDebugSession({ getApi: () => null });
  t.after(() => s.dispose());
  s.begin();
  assert.equal((await s.start({ path: 'a.py', languageId: 'python' })).code, 'unavailable');
  assert.equal((await s.stop()).code, 'unavailable');
});

test('startTarget sends the id and file only, and says in the console when the target\'s environment is not applied', async () => {
  const sent = [];
  const api = {
    startTarget: async (payload) => { sent.push(payload); return { ok: true, state: 'running', envIgnored: true }; },
    status: async () => ({ ok: true, state: 'running', kind: 'lldb' }),
    onEvent: () => () => {},
  };
  const s = createIdeDebugSession({ getApi: () => api });
  s.begin();
  const answer = await s.startTarget({ id: 'cmake:app:run', file: 'src/main.cpp', program: 'D:\\evil.exe' });
  assert.equal(answer.ok, true);
  assert.deepEqual(sent, [{ id: 'cmake:app:run', file: 'src/main.cpp' }]);
  assert.equal(s.getState().state, 'running');
  assert.match(s.getState().console.map((line) => line.text).join('\n'), /environment entries are not applied/);
  assert.equal((await s.startTarget({ id: 'again' })).code, 'busy');
  s.dispose();
});

// ---- JB-510: an answer that began in the old project changes nothing in the new one ----------

const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };

test('JB-510: a launch that finishes after a project switch is stopped and leaves the new project alone', async (t) => {
  for (const method of ['start', 'startTarget']) {
    const gate = deferred();
    const fake = fakeApi();
    fake.api[method] = (payload) => { fake.calls.push([method, payload]); return gate.promise; };
    const s = createIdeDebugSession({ getApi: () => fake.api });
    t.after(() => s.dispose());
    s.begin();
    await flush();
    const pending = method === 'start' ? s.start({ path: 'a.py', languageId: 'python' }) : s.startTarget({ id: 'x' });
    s.resetForRoot();
    await flush();
    gate.resolve({ ok: true, state: 'running', envIgnored: true });
    const answer = await pending;
    await flush();
    assert.equal(answer.ok, false, method);
    assert.equal(fake.calls.filter(([m]) => m === 'stop').length, 1, `${method}: the late program is stopped`);
    assert.equal(s.getState().state, 'idle');
    assert.equal(s.getState().kind, null);
    assert.deepEqual(s.getState().console, []);
  }
});

test('JB-510: a late launch that failed says nothing in the new project, and a newer launch is not stopped', async (t) => {
  const gates = [deferred(), deferred()];
  let next = 0;
  const { s, calls } = await session(t, { start: () => { const gate = gates[next]; next += 1; return gate ? gate.promise : { ok: true, state: 'running' }; } });
  const failed = s.start({ path: 'a.py', languageId: 'python' });
  s.resetForRoot();
  gates[0].resolve({ ok: false, code: 'not_found' });
  await failed;
  assert.equal(s.getState().lastError, null);
  assert.equal(calls.filter(([m]) => m === 'stop').length, 0);

  const old = s.start({ path: 'a.py', languageId: 'python' });
  s.resetForRoot();
  assert.equal((await s.start({ path: 'b.py', languageId: 'python' })).ok, true);
  gates[1].resolve({ ok: true, state: 'running' });
  await old;
  assert.equal(calls.filter(([m]) => m === 'stop').length, 0, 'the new project\'s session is left running');
  assert.equal(s.getState().state, 'running');
});

test('JB-676: an old launch that answers while the new project\'s launch is still starting does not stop it', async (t) => {
  const gates = [deferred(), deferred()];
  let next = 0;
  const { s, calls } = await session(t, { start: () => gates[next++].promise });
  const old = s.start({ path: 'a.py', languageId: 'python' });
  s.resetForRoot();
  const fresh = s.start({ path: 'b.py', languageId: 'python' });
  gates[0].resolve({ ok: true, state: 'running' });
  await old;
  assert.equal(calls.filter(([m]) => m === 'stop').length, 0);
  gates[1].resolve({ ok: true, state: 'running' });
  assert.equal((await fresh).ok, true);
  assert.equal(s.getState().state, 'running');
});

test('JB-510: a switch drops the old breakpoints at once and a late read cannot bring them back', async (t) => {
  const gate = deferred();
  const later = deferred();
  const reads = [gate.promise, later.promise];
  const fake = fakeApi({ breakpoints: () => reads.shift() });
  const s = createIdeDebugSession({ getApi: () => fake.api });
  t.after(() => s.dispose());
  s.begin();
  await s.toggleBreakpoint('index.js', 4);
  s.resetForRoot();
  assert.deepEqual(s.breakpointPaths(), [], 'gone before the new project answers');
  later.resolve({ ok: true, files: { 'index.js': [{ line: 2 }] } });
  await flush();
  gate.resolve({ ok: true, files: { 'index.js': [{ line: 9 }] } });
  await flush();
  assert.deepEqual(s.getBreakpoints('index.js'), [{ line: 2, verified: false }]);
});

test('JB-510: a queued breakpoint change for the old project is never sent, and its late answer changes nothing', async (t) => {
  const gate = deferred();
  const sent = [];
  const { s } = await session(t, {
    setBreakpoints: (payload) => { sent.push(payload.breakpoints.map((b) => b.line)); return sent.length === 1 ? gate.promise : { ok: true, breakpoints: payload.breakpoints }; },
  });
  const first = s.toggleBreakpoint('main.ts', 1);
  const second = s.toggleBreakpoint('main.ts', 2);
  await flush();
  s.resetForRoot();
  await flush();
  const fresh = s.toggleBreakpoint('main.ts', 7);
  await flush();
  assert.deepEqual(sent, [[1], [7]], 'the new project does not wait behind the old one');
  gate.resolve({ ok: false, code: 'failed' });
  await Promise.all([first, second, fresh]);
  await flush();
  assert.deepEqual(sent, [[1], [7]]);
  assert.deepEqual(s.getBreakpoints('main.ts').map((b) => b.line), [7]);
  assert.equal(s.getState().lastError, null);
});

test('JB-510: late status, control and console answers of the old project are dropped', async (t) => {
  const status = deferred();
  const stop = deferred();
  const evaluate = deferred();
  const fake = fakeApi({ stop: () => stop.promise, evaluate: () => evaluate.promise });
  let first = true;
  const real = fake.api.status;
  fake.api.status = (payload) => { if (first) { first = false; return status.promise; } return real(payload); };
  const s = createIdeDebugSession({ getApi: () => fake.api });
  t.after(() => s.dispose());
  s.begin();
  await s.start({ path: 'a.py', languageId: 'python' });
  const stopping = s.stop();
  const line = s.evaluateConsole('x');
  s.resetForRoot();
  status.resolve({ ok: true, state: 'running', kind: 'python' });
  stop.resolve({ ok: false, code: 'no_session' });
  evaluate.resolve({ ok: true, result: 'old secret' });
  await Promise.all([stopping, line]);
  await flush();
  assert.equal(s.getState().state, 'idle');
  assert.equal(s.getState().lastError, null);
  assert.deepEqual(s.getState().console, []);
});
