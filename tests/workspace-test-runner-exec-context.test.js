'use strict';
// new-test-file: workspace-test-runner-service.test.js is past 600 lines
// Row 224 slice 0.1b: the test runner asks the exec-context resolver for the project's
// environment overlay and passes it to the runner as userEnv beneath the config's own keys.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createWorkspaceTestRunnerService,
  buildRunUserEnv,
  MAX_RUN_ENV_KEYS,
} = require('../services/workspace-test-runner-service');
const { createTestRunnerHistory } = require('../services/workspace-test-runner-history');

function makeStore() {
  let value;
  return { read: (def) => (value === undefined ? def : value), write: (v) => { value = v; } };
}

function passingRunner() {
  const calls = [];
  return {
    calls,
    runTestCommand: (opts) => {
      calls.push(opts);
      return Promise.resolve({ status: 'passed', exitCode: 0, durationMs: 1, startedAt: 'S', finishedAt: 'F' });
    },
  };
}

function makeService({ runner, execContext, env } = {}) {
  return createWorkspaceTestRunnerService({
    runner,
    history: createTestRunnerHistory({ store: makeStore(), now: () => new Date(9000) }),
    rootProvider: () => '/root',
    configProvider: () => [{ id: 'unit', label: 'Unit', command: 'npm test', cwd: 'api', env }],
    now: () => new Date(1000),
    makeRunId: () => 'run-1',
    execContext,
  });
}

const OVERLAY_CONTEXT = { overlayVars: { DB_URL: 'postgres://x', SHARED: 'overlay' } };

test('buildRunUserEnv: overlay first, config keys win, non-string config values are dropped', () => {
  const merged = buildRunUserEnv(OVERLAY_CONTEXT, { SHARED: 'config', EXTRA: 'e', NUM: 5, NIL: null }, 'linux');
  assert.deepEqual(merged, { DB_URL: 'postgres://x', SHARED: 'config', EXTRA: 'e' });
  assert.deepEqual(Object.keys(merged), ['DB_URL', 'SHARED', 'EXTRA']);
});

test('buildRunUserEnv: no overlay yields only the string-valued config keys; a non-object config is ignored', () => {
  const none = { overlayVars: {} };
  assert.deepEqual(buildRunUserEnv(none, { A: '1', B: 2 }, 'linux'), { A: '1' });
  assert.deepEqual(buildRunUserEnv(none, undefined, 'linux'), {});
  assert.deepEqual(buildRunUserEnv(none, ['x'], 'linux'), {});
  assert.deepEqual(buildRunUserEnv(undefined, { A: '1' }, 'linux'), { A: '1' });
  assert.deepEqual(buildRunUserEnv(OVERLAY_CONTEXT, 'nope', 'linux'), { DB_URL: 'postgres://x', SHARED: 'overlay' });
});

test('buildRunUserEnv: the overlay fills only the room the config keys leave under the 128-key cap', () => {
  const overlayVars = {};
  for (let i = 0; i < 200; i += 1) overlayVars[`OV_${i}`] = 'v';
  const merged = buildRunUserEnv({ overlayVars }, { A: '1', B: '2', C: '3' }, 'linux');
  assert.equal(MAX_RUN_ENV_KEYS, 128);
  assert.equal(Object.keys(merged).length, MAX_RUN_ENV_KEYS);
  assert.equal(merged.A, '1');
  assert.equal(merged.C, '3');
  assert.equal(merged[`OV_${MAX_RUN_ENV_KEYS - 4}`], 'v');
  assert.equal(Object.hasOwn(merged, `OV_${MAX_RUN_ENV_KEYS - 3}`), false);
});

test('buildRunUserEnv: the overlay stops at 256 KiB of names and values', () => {
  const big = 'x'.repeat(100 * 1024);
  const merged = buildRunUserEnv({ overlayVars: { ONE: big, TWO: big, THREE: big } }, {}, 'linux');
  assert.deepEqual(Object.keys(merged), ['ONE', 'TWO']);
});

test('buildRunUserEnv: on Windows a config key replaces the overlay name of any spelling', () => {
  const context = { overlayVars: { Path: 'C:/overlay', DB_URL: 'x' } };
  assert.deepEqual(buildRunUserEnv(context, { PATH: 'C:/config' }, 'win32'), { DB_URL: 'x', PATH: 'C:/config' });
  assert.deepEqual(buildRunUserEnv(context, { PATH: 'C:/config' }, 'linux'),
    { Path: 'C:/overlay', DB_URL: 'x', PATH: 'C:/config' });
});

test('run() resolves for the test-run purpose and the root, and passes the merged env as userEnv', async () => {
  const requests = [];
  const execContext = { resolve: (request) => { requests.push(request); return OVERLAY_CONTEXT; } };
  const runner = passingRunner();
  const result = await makeService({ runner, execContext, env: { SHARED: 'config' } }).run({ configId: 'unit' });
  assert.equal(result.status, 'passed');
  assert.deepEqual(requests, [{ root: '/root', purpose: 'test-run' }]);
  assert.deepEqual(runner.calls[0].userEnv, { DB_URL: 'postgres://x', SHARED: 'config' });
});

test('run() with the default resolver passes exactly the config env', async () => {
  const runner = passingRunner();
  await makeService({ runner, env: { A: '1' } }).run({ configId: 'unit' });
  assert.deepEqual(runner.calls[0].userEnv, { A: '1' });
});

// Row 224 slice D2: a run in the project's open dev container.
test('D2: in a dev container the runner gets the exact wrapper to start, the project folder and no env of its own', async () => {
  const wraps = [];
  const execContext = {
    resolve: () => ({
      location: 'devcontainer', cwd: '/root', overlayVars: { DB_URL: 'postgres://x' },
      wrapSpawn: (file, args, options) => { wraps.push({ file, args, options }); return { file: '/usr/bin/devcontainer', args: ['exec', file, ...args] }; },
    }),
  };
  const runner = passingRunner();
  const service = makeService({ runner, execContext, env: { MODE: 'ci' } });
  await service.run({ configId: 'unit' });
  const [call] = runner.calls;
  assert.deepEqual(call.argv, ['/usr/bin/devcontainer', 'exec', 'sh', '-c', 'npm test']);
  assert.equal(call.command, 'npm test', 'still what the run is called');
  assert.equal(call.cwd, '/root', 'the tool starts in the project on this PC');
  assert.deepEqual(call.userEnv, {});
  // The config's own variables go inside with the command; the project's .env is the wrapper's to add.
  assert.equal(wraps[0].options.remoteEnv.MODE, 'ci');
  assert.equal(Object.hasOwn(wraps[0].options.remoteEnv, 'DB_URL'), false);
  assert.match(String(wraps[0].options.cwd).replace(/\\/g, '/'), /\/root\/api$/);
});

test('D2: on this PC the runner gets no argument list', async () => {
  const runner = passingRunner();
  const service = makeService({ runner, execContext: { resolve: () => ({ location: 'host', ...OVERLAY_CONTEXT }) } });
  await service.run({ configId: 'unit' });
  assert.equal(Object.hasOwn(runner.calls[0], 'argv'), false);
  assert.equal(runner.calls[0].userEnv.DB_URL, 'postgres://x');
});
