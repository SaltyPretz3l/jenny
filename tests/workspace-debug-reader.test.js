'use strict';

// new-test-file: services/workspace-debug-reader.js (row 282) is a new surface.

/* What the agent's `debug_read` may see of a debug session: the real debug host and the real reader over a
 * scripted adapter, then over a real Node program. The host's own conversation is covered in
 * tests/workspace-dap-host.test.js; the tool, its gate and the bridge in tests/debug-read-tool.test.js. */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createDapHost } = require('../services/workspace-dap-host');
const { createNodeInspectorAdapter } = require('../services/workspace-dap-node');
const { launchArguments } = require('../services/workspace-dap-adapters');
const { HIDDEN, MAX_LISTS, MAX_RESULT_BYTES, createDebugReader, createPauseRecord } = require('../services/workspace-debug-reader');

const tick = () => new Promise((resolve) => setImmediate(resolve));

function project(t, files = { 'src/app.py': 'print(1)\n' }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-debug-reader-')));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return root;
}

const variable = (name, value, variablesReference = 0, type = 'str') => ({ name, value, type, variablesReference });

/** A running debug session over a scripted adapter; `say(event, body)` speaks for the adapter. */
async function session(t, { variables = {}, scopes = [{ name: 'Locals', variablesReference: 7 }], frames, enabled = () => true } = {}) {
  const root = project(t);
  const asked = [];
  const listeners = new Set();
  let seq = 0;
  let launchSeq = null;
  let hold = null;
  const say = (message) => { seq += 1; for (const l of [...listeners]) l({ event: 'dap.message', params: { session: 'dap-1', message: { seq, ...message } } }); };
  const answers = {
    initialize: () => ({ supportsConfigurationDoneRequest: true }),
    stackTrace: () => ({ stackFrames: frames || [
      { id: 40, name: 'lib_call', line: 9, column: 1, source: { path: path.join(os.tmpdir(), 'elsewhere', 'lib.py') } },
      { id: 41, name: 'total_of', line: 3, column: 5, source: { path: path.join(root, 'src', 'app.py') } },
    ] }),
    scopes: () => ({ scopes }),
    variables: ({ variablesReference }) => ({ variables: variables[variablesReference] || [] }),
    evaluate: () => ({ result: '1', type: 'int', variablesReference: 0 }),
  };
  const client = {
    onEvent(l) { listeners.add(l); return () => listeners.delete(l); },
    onExit: () => () => {},
    hold: () => () => {},
    async request(method, params) {
      if (method === 'dap.start') { await tick(); return { session: 'dap-1' }; }
      if (method === 'dap.stop') { setImmediate(() => { for (const l of [...listeners]) l({ event: 'dap.exit', params: { session: 'dap-1', reason: 'closed', code: null } }); }); return {}; }
      const { message } = params;
      asked.push(message.command);
      const reply = () => say({ type: 'response', request_seq: message.seq, command: message.command, success: true, body: answers[message.command]?.(message.arguments || {}) || {} });
      if (message.command === 'launch') { launchSeq = message.seq; setImmediate(() => say({ type: 'event', event: 'initialized' })); return {}; }
      setImmediate(() => {
        if (hold === message.command) return;
        reply();
        if (message.command === 'configurationDone') say({ type: 'response', request_seq: launchSeq, command: 'launch', success: true });
      });
      return {};
    },
  };
  const dap = createDapHost({
    client, launchArguments: () => ({}), createNodeAdapter: () => { throw new Error('no node here'); },
    resolveAdapter: () => ({ ok: true, adapter: { kind: 'python', mode: 'adapter', program: '/py', args: [] } }),
    checkTrust: async () => ({ trusted: true }), getEnv: () => ({}), timeouts: { stop: 200 },
  });
  t.after(() => dap.dispose());
  const reader = createDebugReader({ dap, isEnabled: enabled });
  const start = () => dap.start({ root, languageId: 'python', program: 'src/app.py' });
  const stop = (body = {}) => say({ type: 'event', event: 'stopped', body: { reason: 'breakpoint', threadId: 1, ...body } });
  // What the Debug tab asks for at each pause (renderer-ide-debug-session.js onStopped).
  const tab = async (...refs) => {
    const stack = await dap.stackTrace();
    const frame = stack.frames.find((item) => item.source.path) || stack.frames[0];
    await dap.scopes(frame.id);
    for (const ref of refs) await dap.variables(ref);
  };
  return { root, dap, reader, asked, start, stop, tab, say, read: (args) => reader.read(root, args), holdBack: (command) => { hold = command; } };
}

test('the stack and the variables of a paused session, without one message to the debugger', async (t) => {
  const s = await session(t, { variables: { 7: [variable('n', '3', 0, 'int'), variable('user', "<User 'Ann'>", 12)], 12: [variable('name', "'Ann'")] } });
  await s.start();
  s.stop({ description: 'Paused on breakpoint' });
  s.say({ type: 'event', event: 'thread', body: { reason: 'started', threadId: 2 } });
  await s.tab(7);
  const before = s.asked.length;

  const status = s.read({ action: 'status' });
  assert.deepEqual(status, { status: 'paused', debugger: 'python', pause: 1, reason: 'breakpoint', description: 'Paused on breakpoint', thread_id: 1, threads: [1, 2] });

  const stack = s.read({ action: 'stack' });
  assert.deepEqual(stack, { status: 'paused', pause: 1, thread_id: 1, total: 2, frames: [
    { frame_id: '1.40', function: 'lib_call', file: 'lib.py', line: 9, column: 1, outside_project: true },
    { frame_id: '1.41', function: 'total_of', file: 'src/app.py', line: 3, column: 5, variables_loaded: true },
  ] });

  const locals = s.read({ action: 'variables' });
  assert.deepEqual(locals, { status: 'paused', pause: 1, frame_id: '1.41', scopes: [{ name: 'Locals', total: 2, variables: [
    { name: 'n', value: '3', type: 'int' },
    { name: 'user', value: "<User 'Ann'>", type: 'str', id: '1.12' },
  ] }] });
  assert.deepEqual(s.read({ action: 'variables', frameId: '1.41' }), locals);
  assert.equal(s.read({ action: 'variables', id: '1.12' }).status, 'not_loaded', 'the user has not opened it');
  assert.equal(s.asked.length, before, 'nothing was sent to the debugger');

  await s.dap.variables(12); // the user opens it in the Debug tab
  assert.equal(s.read({ action: 'variables' }).scopes[0].variables[1].loaded, true);
  assert.deepEqual(s.read({ action: 'variables', id: '1.12' }), { status: 'paused', pause: 1, id: '1.12', total: 1, variables: [{ name: 'name', value: "'Ann'", type: 'str' }] });
  assert.equal(s.asked.length, before + 1, 'only the Debug tab asked');
  assert.equal(JSON.stringify([status, stack, locals]).includes(path.basename(s.root)), false, 'no absolute path');
});

test('no session, a running program, another project and a switched-off reader each say so', async (t) => {
  let on = true;
  const s = await session(t, { enabled: () => on });
  assert.deepEqual(s.read({ action: 'status' }), { status: 'no_session' });
  const none = s.read({ action: 'stack' });
  assert.equal(none.status, 'no_session');
  assert.match(none.message, /Nothing is being debugged/);
  assert.equal(s.reader.offered(s.root), false);

  await s.start();
  assert.deepEqual(s.read({ action: 'status' }), { status: 'running', debugger: 'python' });
  for (const action of ['stack', 'variables']) {
    const running = s.read({ action });
    assert.equal(running.status, 'not_paused');
    assert.match(running.message, /running/);
  }
  assert.equal(s.reader.offered(s.root), true);

  s.stop();
  await s.tab(7);
  const other = path.join(os.tmpdir(), 'another-project');
  assert.equal(s.reader.offered(other), false);
  assert.equal(s.reader.offered(''), false);
  for (const action of ['status', 'stack', 'variables']) {
    const refused = s.reader.read(other, { action });
    assert.deepEqual(Object.keys(refused), ['status', 'message'], action);
    assert.equal(refused.status, 'other_project');
    assert.equal(refused.message.includes(path.basename(s.root)), false);
  }
  on = false;
  assert.equal(s.reader.offered(s.root), false);
  assert.equal(s.read({ action: 'status' }).status, 'unavailable');
  on = true;

  await s.dap.stop();
  assert.equal(s.read({ action: 'variables' }).status, 'no_session');
});

test('a pause belongs to itself: moving on drops it, ids of an earlier stop are refused, a late answer changes nothing', async (t) => {
  const s = await session(t, { variables: { 7: [variable('user', 'x', 12)], 12: [variable('a', '1')] } });
  await s.start();
  s.stop();
  assert.equal(s.read({ action: 'stack' }).status, 'not_loaded', 'the Debug tab has not answered yet');
  assert.equal(s.read({ action: 'variables' }).status, 'not_loaded');
  await s.tab(7, 12);
  assert.equal(s.read({ action: 'variables' }).status, 'paused');

  s.holdBack('variables');
  const late = s.dap.variables(12);
  await s.dap.next(1);
  assert.equal(s.read({ action: 'variables' }).status, 'not_paused');
  s.stop({ reason: 'step' });
  assert.equal(s.read({ action: 'status' }).pause, 2);
  assert.equal(s.read({ action: 'stack' }).status, 'not_loaded', 'the last pause is gone');
  s.say({ type: 'response', request_seq: s.asked.length - 1, command: 'variables', success: true, body: { variables: [variable('late', '1')] } });
  await tick();
  s.holdBack(null);
  await s.tab(7);
  assert.equal(s.read({ action: 'variables', id: '1.12' }).status, 'stale_id');
  assert.equal(s.read({ action: 'variables', frameId: '1.41' }).status, 'stale_id');
  assert.equal(s.read({ action: 'variables', id: '2.12' }).status, 'unknown_id', 'an id is good only once this tool gave it');
  s.read({ action: 'variables' });
  assert.equal(s.read({ action: 'variables', id: '2.12' }).status, 'not_loaded');
  assert.equal(s.read({ action: 'variables', frameId: '2.999' }).status, 'unknown_id');
  assert.equal(s.read({ action: 'variables', frameId: '2.40' }).status, 'not_loaded', 'a frame the user has not selected');
  assert.deepEqual((await late).variables.map((item) => item.name), ['late'], 'the late answer did arrive, for the Debug tab only');
});

test('secrets are masked by name and by shape, and a masked value cannot be opened', async (t) => {
  const s = await session(t, { variables: {
    7: [
      variable('dbPassword', "'hunter2'"), variable("'API_KEY'", "'k'"), variable('session_id', "'abc'"), variable('auth_token', "{'value': 'zzz'}", 31),
      variable('token_count', '42', 0, 'int'), variable('password', 'None'), variable('tokenizer', '<Tok>'), variable('monkey', "'m'"),
      variable('env', "{'password': 'swordfish', 'mode': 'dev'}", 32),
      variable('body', String.raw`"{\"client_secret\":\"s3cr3t-value\",\"n\":1}"`),
      variable('header', "'Authorization: Bearer abcdefghijklmnop'"),
      variable('url', "'postgres://ann:pa55word@db/main'"),
    ],
    31: [variable('value', "'zzz'")],
  } });
  await s.start();
  s.stop({ reason: 'exception', description: 'KeyError: password=swordfish' });
  await s.tab(7, 31);
  const { variables } = s.read({ action: 'variables' }).scopes[0];
  const shown = Object.fromEntries(variables.map((item) => [item.name, item.value]));
  for (const name of ['dbPassword', "'API_KEY'", 'session_id', 'auth_token']) assert.equal(shown[name], HIDDEN, name);
  assert.deepEqual([shown.token_count, shown.password, shown.tokenizer, shown.monkey], ['42', 'None', '<Tok>', "'m'"]);
  const text = JSON.stringify([variables, s.read({ action: 'status' })]);
  for (const secret of ['swordfish', 's3cr3t-value', 'abcdefghijklmnop', 'pa55word', 'hunter2', 'zzz']) assert.equal(text.includes(secret), false, secret);
  assert.match(shown.env, /'mode': 'dev'/);
  assert.equal(variables.find((item) => item.name === 'auth_token').id, undefined);
  assert.equal(s.read({ action: 'variables', id: '1.31' }).status, 'unknown_id', 'guessing its id does not open it');
});

test('a credential inside an innocent value is masked too: containers, pairs, maps and URLs', async (t) => {
  const pem = ['PRIVATE', 'KEY'].join(' '); // in pieces: the secret scan reads this file too
  const leaks = [
    "{'DB_PASS': 'hunter2'}", "{'SECRET_KEY': 'hunter2-insecure', 'n': 1}", "{'AWS_SECRET_ACCESS_KEY': 'hunter2/K7'}", "{'sessionid': 'hunter2'}",
    "{ PWD: 'hunter2' }", "Settings(db_password='a', secret_key='hunter2')", "[['password', 'hunter2']]", "('password', 'hunter2')",
    "Map(1) {'password' => 'hunter2'}", "{'passwords': ['a', 'hunter2'], 'n': 1}", "{'credentials': {'user': 'ann', 'key': 'hunter2'}}",
    "{'password': 'it\\'s hunter2'}", "{'password': 'cut off hunter2", "{'Authorization': 'Bearer hunter2hunter2'}", 'Authorization: Bearer hunter2hunter2',
    String.raw`"{\"apiKey\":\"hunter2\"}"`, "'https://hunter2token@github.com/x'", "'redis://:hunter2@db'", "'postgres://ann:p@hunter2@db/x'", "'https://h/x?access_token=hunter2'",
    `-----BEGIN ${pem}-----\nhunter2\n-----END ${pem}-----`, "'eyJhbGciOiJIUzI1NiJ9.eyJodW50ZXIyIjoxfQ.hunter2hunter2'",
  ];
  const kept = ["{'mode': 'dev', 'port': 80}", "{'max_tokens': 4096}", "'https://host/x?page=2'", "User(name='ann', author='bo')"];
  const s = await session(t, { variables: { 7: [...leaks, ...kept].map((value, i) => variable(`v${i}`, value)).concat(['creds', 'db_creds', 'pw', 'auth', 'jwt', 'dbpass'].map((name) => variable(name, "'hunter2'"))) } });
  await s.start();
  s.stop();
  await s.tab(7);
  const { variables } = s.read({ action: 'variables' }).scopes[0];
  for (const item of variables) assert.equal(item.value.includes('hunter2'), false, `${item.name}: ${item.value}`);
  assert.deepEqual(variables.slice(leaks.length, leaks.length + kept.length).map((item) => item.value), kept);
  assert.match(variables[1].value, /'n': 1/, 'the rest of the value stays');
  assert.match(variables[9].value, /'n': 1/);
});

test('the frame read by default is the stopped thread\'s, also after the Debug tab looked at another thread\'s', async (t) => {
  const s = await session(t);
  await s.start();
  s.stop();
  await s.tab(7);
  const before = s.read({ action: 'variables' });
  await s.dap.scopes(999);
  assert.deepEqual(s.read({ action: 'variables' }), before);
});

test('hostile values are cheap to read', async (t) => {
  const hostile = ['a.'.repeat(2000), 'a://'.repeat(1000), "password:'".repeat(400), '\\"'.repeat(2000), '{'.repeat(4000), 'password={'.repeat(400)];
  const s = await session(t, { variables: { 7: Array.from({ length: 100 }, (_, i) => variable(`v${i}`, hostile[i % hostile.length])) } });
  await s.start();
  s.stop();
  await s.tab(7);
  const began = process.cpuUsage();
  s.read({ action: 'variables', limit: 100 });
  const { user } = process.cpuUsage(began);
  assert.ok(user < 1_000_000, `${user / 1000} ms`);
});

test('every list, name, value and the whole answer is bounded, and each cut is stated', async (t) => {
  const many = Array.from({ length: 400 }, (_, i) => variable(`v${i}`, 'é'.repeat(3000)));
  const s = await session(t, {
    variables: { 7: many, 8: [variable('n'.repeat(900), 'a\u202eb\u0000c\nd')] },
    scopes: [{ name: 'Locals', variablesReference: 7 }, { name: 'Globals', variablesReference: 8, expensive: true }, ...Array.from({ length: 20 }, (_, i) => ({ name: `S${i}`, variablesReference: 100 + i }))],
    frames: Array.from({ length: 150 }, (_, i) => ({ id: i + 1, name: `f${i}`, line: i, column: 0, source: { name: 'x' } })),
  });
  await s.start();
  s.stop();
  await s.tab(7, 8);
  const stack = s.read({ action: 'stack', limit: 100 });
  assert.deepEqual([stack.frames.length, stack.total, stack.truncated], [100, 150, true]);
  assert.equal(s.read({ action: 'stack' }).frames.length, 30);

  const first = s.read({ action: 'variables', limit: 3 });
  assert.equal(first.scopes.length, 8);
  assert.equal(first.scopes_omitted, 14);
  assert.deepEqual([first.scopes[0].variables.length, first.scopes[0].total, first.scopes[0].truncated], [3, 400, true]);
  assert.equal(first.scopes[0].variables[0].value.length, 500);
  assert.equal(first.scopes[0].variables[0].value_truncated, true);
  assert.equal(first.scopes[1].variables[0].name.length, 200);
  assert.equal(first.scopes[1].variables[0].value, 'a b c d');
  assert.deepEqual(first.scopes[2], { name: 'S0', loaded: false });

  const wide = s.read({ action: 'variables', limit: 100 });
  assert.ok(Buffer.byteLength(JSON.stringify(wide)) <= MAX_RESULT_BYTES);
  assert.ok(wide.scopes[0].variables.length < 100 && wide.scopes[0].variables.length > 3);
  assert.equal(wide.scopes[0].truncated, true);

  const record = createPauseRecord({ pause: 1, reason: 'step', description: '', threadId: 1 });
  for (let ref = 1; ref <= MAX_LISTS + 5; ref += 1) record.noteVariables(ref, many);
  assert.equal(record.variables(5), null, 'the oldest go first');
  assert.equal(record.variables(6).items.length, 100);
});

test('a real Node program: its paused frame is read while its getters stay asleep', async (t) => {
  // First of the hooks: the program is gone before its folder is removed.
  let child = null;
  let dap = null;
  t.after(async () => {
    const gone = child && child.exitCode === null ? new Promise((resolve) => child.once('exit', resolve)) : null;
    await dap?.stop();
    dap?.dispose();
    child?.kill();
    await gone;
  });
  const root = project(t, { 'app.js': [
    "const fs = require('node:fs');",
    "const mark = (name) => fs.appendFileSync(__dirname + '/ran.txt', name + '\\n');",
    'function add(a, b) {',
    "  const failure = new Error('x'); Object.defineProperty(failure, 'stack', { get() { mark('stack'); return 'S'; } });",
    '  const sum = a + b;',
    '  return [sum, failure];',
    '}',
    'add(2, 7);',
  ].join('\n') });
  const listeners = new Set();
  const emit = (event, params) => { for (const l of [...listeners]) l({ event, params: { session: 'n', ...params } }); };
  const client = {
    onEvent(l) { listeners.add(l); return () => listeners.delete(l); }, onExit: () => () => {}, hold: () => () => {},
    async request(method, params) {
      if (method === 'dap.start') {
        child = spawn(params.program, params.args, { cwd: params.cwd, env: params.env, windowsHide: true });
        child.stderr.on('data', (chunk) => { const m = /ws:\/\/127\.0\.0\.1:(\d+)\/([\w-]+)/.exec(String(chunk)); if (m) emit('dap.inspector', { port: Number(m[1]), id: m[2] }); });
        child.on('exit', (code) => emit('dap.exit', { reason: 'exited', code }));
        return { session: 'n' };
      }
      if (method === 'dap.stop') child?.kill();
      return {};
    },
  };
  dap = createDapHost({
    client, launchArguments, createNodeAdapter: createNodeInspectorAdapter, checkTrust: async () => ({ trusted: true }), getEnv: () => ({ ...process.env }),
    resolveAdapter: () => ({ ok: true, adapter: { kind: 'node', mode: 'inspector', program: process.execPath, args: [], label: 'Node.js' } }),
  });
  const reader = createDebugReader({ dap });
  const paused = new Promise((resolve) => dap.onEvent((event) => { if (event.type === 'stopped') resolve(); }));
  assert.equal((await dap.start({ root, languageId: 'javascript', program: 'app.js', breakpoints: { 'app.js': [{ line: 6 }] } })).ok, true);
  await paused;
  const { frames } = await dap.stackTrace();
  const { scopes } = await dap.scopes(frames[0].id);
  await dap.variables(scopes[0].variablesReference);
  const ran = () => fs.readFileSync(path.join(root, 'ran.txt'), 'utf8');
  const after = ran();
  assert.match(after, /stack/, 'the Debug tab\'s own read runs the getter: why this reader asks nothing');

  assert.equal(reader.read(root, { action: 'stack' }).frames[0].function, 'add');
  const { variables } = reader.read(root, { action: 'variables' }).scopes[0];
  assert.equal(variables.find((item) => item.name === 'sum').value, '9');
  reader.read(root, { action: 'variables', id: variables.find((item) => item.name === 'failure').id });
  assert.equal(ran(), after, 'reading ran nothing in the program');
});
