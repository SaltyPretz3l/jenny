'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const path = require('node:path');
const test = require('node:test');

const {
  ALLOWED_METHODS, BINARY_NAME, MAX_FRAME_BYTES, PROTOCOL, createToolchainClient, resolveToolchainBinary,
} = require('../services/workspace-toolchain-client');

const FIXTURE = path.join(__dirname, 'fixtures', 'fake-toolchain-helper.js');

/** A client whose helper is the fixture; `state.mode` may change between starts. */
function makeClient(t, initialMode, overrides = {}) {
  const state = { mode: initialMode, spawns: 0 };
  const spawnImpl = (_file, _args, options) => {
    state.spawns += 1;
    return childProcess.spawn(process.execPath, [FIXTURE, state.mode], options);
  };
  const client = createToolchainClient({
    binaryPath: 'fake-helper', spawnImpl, startTimeoutMs: 3000, requestTimeoutMs: 3000, stopTimeoutMs: 1000, ...overrides,
  });
  t.after(() => client.stop());
  return { client, state };
}

function rejection(promise) {
  return promise.then(() => assert.fail('expected a rejection'), (error) => error);
}

test('the contract constants are stable', () => {
  assert.equal(PROTOCOL, 1);
  assert.equal(MAX_FRAME_BYTES, 1048576);
  assert.equal(BINARY_NAME, process.platform === 'win32' ? 'jenny-toolchain.exe' : 'jenny-toolchain');
  assert.ok(Object.isFrozen(ALLOWED_METHODS));
  assert.equal(ALLOWED_METHODS.length, 15);
  assert.ok(ALLOWED_METHODS.includes('fs.read'));
  assert.ok(ALLOWED_METHODS.includes('devcontainer.read'));
  assert.equal(ALLOWED_METHODS.includes('shutdown'), false, 'only stop() sends shutdown');
});

test('a caller cannot send shutdown: it is refused as unknown_method and nothing starts', async (t) => {
  const { client, state } = makeClient(t, 'normal');
  assert.equal((await rejection(client.request('shutdown'))).code, 'unknown_method');
  assert.equal(state.spawns, 0);
});

test('a request that races stop() rejects with helper_stopped instead of waiting', async (t) => {
  const { client } = makeClient(t, 'normal');
  await client.start();
  const pending = rejection(client.request('ping'));
  const stopping = client.stop();
  assert.equal((await pending).code, 'helper_stopped');
  await stopping;
});

test('a refusal code longer than 64 characters is cut to 64', async (t) => {
  const spawnImpl = (_file, _args, options) => childProcess.spawn(process.execPath, ['-e', `
    process.stdout.write(JSON.stringify({ v: 1, event: 'ready', params: { protocol: 1 } }) + '\\n');
    process.stdin.on('data', (chunk) => {
      const frame = JSON.parse(String(chunk).split('\\n')[0]);
      const code = 'x'.repeat(200);
      process.stdout.write(JSON.stringify({ v: 1, id: frame.id, ok: false, error: { code, message: 'm' } }) + '\\n');
    });
    process.stdin.on('end', () => process.exit(0));
  `], options);
  const client = createToolchainClient({ binaryPath: 'fake-helper', spawnImpl, startTimeoutMs: 3000 });
  t.after(() => client.stop());
  const error = await rejection(client.request('ping'));
  assert.equal(error.code, 'x'.repeat(64));
});

test('start resolves the ready params and a second start reuses them', async (t) => {
  const { client, state } = makeClient(t, 'normal');
  assert.equal(client.isRunning(), false);
  const [first, second] = await Promise.all([client.start(), client.start()]);
  assert.deepEqual(first, { protocol: 1, version: '0.0.0-fake', contained: false });
  assert.deepEqual(second, first);
  assert.equal(client.isRunning(), true);
  assert.deepEqual(await client.start(), first);
  assert.equal(state.spawns, 1);
});

test('ping round trip, echo, and a helper refusal keeps its code and message', async (t) => {
  const { client } = makeClient(t, 'normal');
  assert.deepEqual(await client.request('ping'), { protocol: 1, received: 1 });
  assert.deepEqual(await client.request('env.capture', { root: 'x' }), { echoed: { root: 'x' } });
  const error = await rejection(client.request('dap.start', {}));
  assert.ok(error instanceof Error);
  assert.equal(error.code, 'not_implemented');
  assert.equal(error.message, 'fake: not implemented');
  assert.deepEqual(await client.request('ping'), { protocol: 1, received: 4 });
});

test('an unlisted method and non-object params are refused without sending', async (t) => {
  const { client } = makeClient(t, 'normal');
  assert.equal((await rejection(client.request('rm.rf', {}))).code, 'unknown_method');
  for (const bad of [null, [], 'text', 7]) {
    assert.equal((await rejection(client.request('ping', bad))).code, 'bad_params');
  }
  const circular = {};
  circular.self = circular;
  assert.equal((await rejection(client.request('ping', circular))).code, 'bad_params');
  assert.deepEqual(await client.request('ping'), { protocol: 1, received: 1 });
});

test('a frame over 1 MiB is refused without sending', async (t) => {
  const { client } = makeClient(t, 'normal');
  const error = await rejection(client.request('env.capture', { blob: 'x'.repeat(MAX_FRAME_BYTES) }));
  assert.equal(error.code, 'frame_too_large');
  assert.deepEqual(await client.request('ping'), { protocol: 1, received: 1 });
});

test('a falsy binaryPath rejects every call with helper_unavailable', async () => {
  const client = createToolchainClient({ binaryPath: '' });
  assert.equal((await rejection(client.start())).code, 'helper_unavailable');
  assert.equal((await rejection(client.request('ping'))).code, 'helper_unavailable');
  assert.equal(client.isRunning(), false);
  await client.stop();
});

test('start_timeout when no ready line arrives, and the child is killed', async (t) => {
  const { client } = makeClient(t, 'no-ready', { startTimeoutMs: 150 });
  let exit = null;
  client.onExit((info) => { exit = info; });
  assert.equal((await rejection(client.start())).code, 'start_timeout');
  assert.equal(client.isRunning(), false);
  for (let i = 0; i < 100 && !exit; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(exit, 'the child exited after being killed');
  assert.equal(exit.expected, false);
});

test('protocol_mismatch when ready names another protocol', async (t) => {
  const { client } = makeClient(t, 'bad-protocol');
  assert.equal((await rejection(client.start())).code, 'protocol_mismatch');
  assert.equal(client.isRunning(), false);
});

test('spawn_failed when spawn throws or the child errors, helper_exited when it exits before ready', async (t) => {
  const throwing = createToolchainClient({ binaryPath: 'x', spawnImpl: () => { throw new Error('boom'); } });
  assert.equal((await rejection(throwing.start())).code, 'spawn_failed');
  const missing = createToolchainClient({
    binaryPath: path.join(__dirname, 'fixtures', 'no-such-helper-binary'),
    spawnImpl: (file, _args, options) => childProcess.spawn(file, [], options),
  });
  assert.equal((await rejection(missing.start())).code, 'spawn_failed');
  const { client } = makeClient(t, 'exit-before-ready');
  assert.equal((await rejection(client.start())).code, 'helper_exited');
});

test('a request timeout rejects, drops the late reply, and the helper keeps answering', async (t) => {
  const { client, state } = makeClient(t, 'slow');
  const error = await rejection(client.request('ping', {}, { timeoutMs: 100 }));
  assert.equal(error.code, 'timeout');
  assert.equal(client.isRunning(), true);
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(client.isRunning(), true, 'the late reply was dropped, not a violation');
  assert.deepEqual(await client.request('ping', {}, { timeoutMs: 2000 }), { protocol: 1, received: 2 });
  assert.equal(state.spawns, 1);
});

test('a crash rejects pending with helper_exited and the next request restarts the helper', async (t) => {
  const { client, state } = makeClient(t, 'crash-on-request');
  const exits = [];
  const unsubscribe = client.onExit((info) => exits.push(info));
  assert.equal((await rejection(client.request('ping'))).code, 'helper_exited');
  assert.equal(client.isRunning(), false);
  assert.equal(exits.length, 1);
  assert.equal(exits[0].code, 1);
  assert.equal(exits[0].expected, false);
  state.mode = 'normal';
  assert.deepEqual(await client.request('ping'), { protocol: 1, received: 1 });
  assert.equal(state.spawns, 2);
  unsubscribe();
});

test('maxCrashes inside the window gives helper_unavailable until reset', async (t) => {
  const { client, state } = makeClient(t, 'crash-on-request', { maxCrashes: 2 });
  assert.equal((await rejection(client.request('ping'))).code, 'helper_exited');
  assert.equal((await rejection(client.request('ping'))).code, 'helper_exited');
  assert.equal((await rejection(client.request('ping'))).code, 'helper_unavailable');
  assert.equal((await rejection(client.start())).code, 'helper_unavailable');
  assert.equal(state.spawns, 2);
  client.reset();
  state.mode = 'normal';
  assert.deepEqual(await client.request('ping'), { protocol: 1, received: 1 });
});

test('crashes older than the window do not count', async (t) => {
  let clock = 1000;
  const { client, state } = makeClient(t, 'crash-on-request', { maxCrashes: 1, crashWindowMs: 500, now: () => clock });
  assert.equal((await rejection(client.request('ping'))).code, 'helper_exited');
  assert.equal((await rejection(client.request('ping'))).code, 'helper_unavailable');
  clock += 501;
  state.mode = 'normal';
  assert.deepEqual(await client.request('ping'), { protocol: 1, received: 1 });
});

for (const mode of ['oversized', 'garbage', 'unknown-id']) {
  test(`${mode} output is a protocol violation`, async (t) => {
    const { client } = makeClient(t, mode);
    assert.equal((await rejection(client.request('ping'))).code, 'helper_protocol_error');
    assert.equal(client.isRunning(), false);
  });
}

test('stop rejects pending with helper_stopped, reports expected, and a later request starts a new child', async (t) => {
  const { client, state } = makeClient(t, 'slow');
  const exits = [];
  client.onExit((info) => exits.push(info));
  const pending = rejection(client.request('ping'));
  await client.start();
  await new Promise((resolve) => setTimeout(resolve, 50));
  await client.stop();
  assert.equal((await pending).code, 'helper_stopped');
  assert.equal(client.isRunning(), false);
  assert.equal(exits.length, 1);
  assert.equal(exits[0].expected, true);
  state.mode = 'normal';
  assert.deepEqual(await client.request('ping'), { protocol: 1, received: 1 });
  assert.equal(state.spawns, 2);
  await client.stop();
  assert.equal(exits.length, 2);
  await client.stop();
});

test('a deliberate stop is not a crash', async (t) => {
  const { client } = makeClient(t, 'normal', { maxCrashes: 1 });
  for (let i = 0; i < 3; i += 1) {
    assert.deepEqual(await client.request('ping'), { protocol: 1, received: 1 });
    await client.stop();
  }
});

test('stop kills a helper that ignores shutdown', async (t) => {
  const { client } = makeClient(t, 'ignore-shutdown', { stopTimeoutMs: 150 });
  const exits = [];
  client.onExit((info) => exits.push(info));
  await client.start();
  await client.stop();
  assert.equal(client.isRunning(), false);
  assert.equal(exits.length, 1);
  assert.equal(exits[0].expected, true);
});

test('an unsubscribed listener is not called', async (t) => {
  const { client } = makeClient(t, 'normal');
  let calls = 0;
  const unsubscribe = client.onExit(() => { calls += 1; });
  unsubscribe();
  await client.start();
  await client.stop();
  assert.equal(calls, 0);
});

test('the spawn gets no arguments, hidden windows, piped stdio and a sanitized env', async (t) => {
  const seen = [];
  const spawnImpl = (file, args, options) => {
    seen.push({ file, args, options });
    return childProcess.spawn(process.execPath, [FIXTURE, 'normal'], options);
  };
  const client = createToolchainClient({
    binaryPath: 'helper-bin',
    spawnImpl,
    baseEnv: { PATH: process.env.PATH, JENNY_PROFILE_DIR: '/secret', OPENAI_API_KEY: 'sk-x', EDITOR: 'vim' },
  });
  t.after(() => client.stop());
  await client.start();
  assert.equal(seen[0].file, 'helper-bin');
  assert.deepEqual(seen[0].args, []);
  assert.equal(seen[0].options.windowsHide, true);
  assert.deepEqual(seen[0].options.stdio, ['pipe', 'pipe', 'pipe']);
  assert.equal(seen[0].options.env.JENNY_PROFILE_DIR, undefined);
  assert.equal(seen[0].options.env.OPENAI_API_KEY, undefined);
  assert.equal(seen[0].options.env.PATH, process.env.PATH);
});

test('the logger sees method names and codes, never params', async (t) => {
  const records = [];
  const { client } = makeClient(t, 'normal', { logger: (level, event, fields) => records.push({ level, event, fields }) });
  await client.request('env.capture', { secret: 'hunter2' });
  await rejection(client.request('dap.start', { secret: 'hunter2' }));
  assert.ok(records.length > 0);
  assert.equal(JSON.stringify(records).includes('hunter2'), false);
});

test('resolveToolchainBinary prefers the packaged resources, then the checkout build', () => {
  const packaged = path.join('/res', 'sidecar', BINARY_NAME);
  const built = path.join('/repo', 'build', 'sidecar', BINARY_NAME);
  const both = (candidate) => candidate === packaged || candidate === built;
  assert.equal(resolveToolchainBinary({ resourcesPath: '/res', root: '/repo', exists: both }), packaged);
  assert.equal(resolveToolchainBinary({ resourcesPath: '/res', root: '/repo', exists: (c) => c === built }), built);
  assert.equal(resolveToolchainBinary({ resourcesPath: '', root: '/repo', exists: both }), built);
  assert.equal(resolveToolchainBinary({ resourcesPath: undefined, root: '/repo', exists: (c) => c === packaged }), null);
  assert.equal(resolveToolchainBinary({ resourcesPath: '/res', root: '/repo', exists: () => false }), null);
});

async function until(check, label) {
  const deadline = Date.now() + 4000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await new Promise((done) => setTimeout(done, 10));
  }
}

test('helper events reach onEvent listeners, and a listener that throws stays alone', async (t) => {
  const { client } = makeClient(t, 'normal');
  const events = [];
  client.onEvent(() => { throw new Error('listener bug'); });
  const off = client.onEvent((event) => events.push(event));
  const { session } = await client.request('lsp.open', { root: '/r', language: 'cpp', program: '/p' });
  await client.request('lsp.send', { session, message: { jsonrpc: '2.0', id: 1, method: 'test/echo', params: { a: 1 } } });
  await until(() => events.length === 1, 'the event');
  assert.deepEqual(events[0], { event: 'lsp.message', params: { session, message: { jsonrpc: '2.0', id: 1, result: { a: 1 } } } });
  off();
  await client.request('lsp.close', { session });
  assert.deepEqual(await client.request('ping'), { protocol: 1, received: 4 });
  assert.equal(events.length, 1, 'nothing after the listener left');
});

test('an idle helper is stopped without counting as a crash, starts again on the next request, and a hold keeps it up', async (t) => {
  const { client, state } = makeClient(t, 'normal', { idleStopMs: 50, maxCrashes: 1 });
  const exits = [];
  client.onExit((exit) => exits.push(exit.expected));
  await client.request('ping');
  await until(() => !client.isRunning() && exits.length === 1, 'the idle stop');
  assert.deepEqual(exits, [true]);
  const release = client.hold();
  await client.request('ping');
  assert.equal(state.spawns, 2);
  await new Promise((done) => setTimeout(done, 200));
  assert.equal(client.isRunning(), true, 'held');
  release();
  release();
  await until(() => !client.isRunning(), 'the idle stop after the hold');
  const second = client.hold();
  await client.request('ping');
  second();
  await until(() => !client.isRunning(), 'one release ends one hold');
  assert.equal(state.spawns, 3);
});
