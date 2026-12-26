'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const {
  VLLMProcessManager,
  buildVllmLaunchArgs,
} = require('../services/backend/vllm-process-manager');

function makeStateStore(initialValue = null) {
  let stored = initialValue;
  const deletes = [];
  return {
    deletes,
    read(defaultValue) { return stored === null ? defaultValue : stored; },
    write(value) { stored = value; },
    delete() { deletes.push(true); stored = null; },
    stored() { return stored; },
  };
}

function makeFakeProcess(pid = 4242) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stderr = new EventEmitter();
  child.kill = () => {};
  return child;
}

async function expectBounded(promise) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('operation did not settle promptly')), 250);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function makeStaleManager({ killProcessTreeImpl, waitForProcessExitImpl }) {
  const pid = 5151;
  const logs = [];
  const store = makeStateStore({
    pid,
    app_owned: true,
    command: '/usr/bin/vllm',
    port: 8000,
    model: 'OldM',
    startedAt: '2026-01-01T00:00:00Z',
  });
  const manager = new VLLMProcessManager({
    logger: (level, event, details) => logs.push({ level, event, details }),
    model: 'NewM',
    stateStore: store,
    isProcessAliveImpl: () => true,
    pidMatchesVllmImpl: () => true,
    killProcessTreeImpl,
    waitForProcessExitImpl,
  });
  manager._isRunning = async () => { throw new Error('replacement startup must be aborted'); };
  return { logs, manager, pid, store };
}

function makeLaunchManager(scheduleFailure) {
  const logs = [];
  const store = makeStateStore();
  const child = makeFakeProcess();
  const manager = new VLLMProcessManager({
    logger: (level, event, details) => logs.push({ level, event, details }),
    model: 'Qwen/Qwen3.5-9B',
    stateStore: store,
    spawnImpl: () => {
      process.nextTick(() => scheduleFailure(child));
      return child;
    },
    isProcessAliveImpl: () => false,
    pidMatchesVllmImpl: () => false,
  });
  manager._isRunning = async () => false;
  manager._resolveCommand = async () => '/usr/bin/vllm';
  manager._waitForReady = () => new Promise(() => {});
  return { logs, manager, store };
}

test('buildVllmLaunchArgs rejects separate --port extra arguments', () => {
  assert.throws(() => buildVllmLaunchArgs({
    model: 'Qwen/Qwen3.5-9B',
    port: 8000,
    extraArgs: ['--port', '9001'],
  }), /--port is managed/);
});

test('buildVllmLaunchArgs rejects --port=<value> extra arguments', () => {
  assert.throws(() => buildVllmLaunchArgs({
    model: 'Qwen/Qwen3.5-9B',
    port: 8000,
    extraArgs: ['--port=9001'],
  }), /--port is managed/);
});

test('start retains stale ownership and aborts when the tree kill fails', async () => {
  const { logs, manager, pid, store } = makeStaleManager({
    killProcessTreeImpl: async () => { throw new Error('kill failed'); },
    waitForProcessExitImpl: async () => false,
  });

  assert.deepEqual(await manager.start(), { started: false, external: false });
  assert.equal(store.stored().pid, pid);
  assert.equal(store.deletes.length, 0);
  assert.ok(logs.some((entry) => entry.level === 'WARN'
    && entry.event === 'vllm.stale_owned_process_exit_unconfirmed'
    && entry.details.killTerminated === false));
});

test('start retains stale ownership and aborts when exit confirmation is false', async () => {
  const { logs, manager, pid, store } = makeStaleManager({
    killProcessTreeImpl: async () => ({ terminated: true }),
    waitForProcessExitImpl: async () => false,
  });

  assert.deepEqual(await manager.start(), { started: false, external: false });
  assert.equal(store.stored().pid, pid);
  assert.equal(store.deletes.length, 0);
  assert.ok(logs.some((entry) => entry.level === 'WARN'
    && entry.event === 'vllm.stale_owned_process_exit_unconfirmed'
    && entry.details.killTerminated === true));
});

test('start reports an early child error without waiting for readiness timeout', async () => {
  const { logs, manager, store } = makeLaunchManager((child) => {
    child.emit('error', new Error('spawn failed'));
  });

  assert.deepEqual(await expectBounded(manager.start()), { started: false, external: false });
  assert.equal(store.deletes.length, 1);
  assert.ok(logs.some((entry) => entry.event === 'vllm.spawn_error'));
  assert.ok(logs.some((entry) => entry.event === 'vllm.launch_failed'
    && entry.details.reason === 'spawn_error'));
  assert.equal(logs.some((entry) => entry.event === 'vllm.startup_timeout'), false);
});

test('start reports an early child exit without waiting for readiness timeout', async () => {
  const { logs, manager, store } = makeLaunchManager((child) => {
    child.emit('exit', 7, null);
  });

  assert.deepEqual(await expectBounded(manager.start()), { started: false, external: false });
  assert.equal(store.deletes.length, 1);
  assert.ok(logs.some((entry) => entry.event === 'vllm.exited'
    && entry.details.code === 7));
  assert.ok(logs.some((entry) => entry.event === 'vllm.launch_failed'
    && entry.details.reason === 'early_exit'));
  assert.equal(logs.some((entry) => entry.event === 'vllm.startup_timeout'), false);
});

// JB-538: a server that never gets ready must not keep the GPU after start() reported that nothing runs.
function makeSlowManager({ ready = false, exits = true } = {}) {
  const made = makeLaunchManager(() => {});
  const kills = [];
  const spawn = made.manager._spawn;
  made.manager._spawn = (...args) => {
    const child = spawn(...args);
    child.kill = (signal) => { kills.push([child.pid, signal]); if (exits) process.nextTick(() => child.emit('exit', null, signal)); };
    return child;
  };
  made.manager._waitForReady = async () => ready;
  return { ...made, kills };
}

test('JB-538: a readiness timeout stops the process this start launched', async () => {
  const { logs, manager, store, kills } = makeSlowManager();
  assert.deepEqual(await expectBounded(manager.start()), { started: false, external: false });
  assert.deepEqual(kills, [[4242, 'SIGTERM']]);
  assert.equal(store.stored(), null, 'its record goes with it');
  assert.ok(logs.some((entry) => entry.event === 'vllm.startup_timeout'));
  await manager.stop();
  assert.equal(kills.length, 1);
});

test('JB-538: a timed-out server whose exit is not confirmed keeps its record for the next launch', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { manager, store, kills } = makeSlowManager({ exits: false });
  const trees = [];
  manager._killProcessTree = async (pid) => { trees.push(pid); };
  manager._waitForProcessExit = async () => false;
  const started = manager.start();
  await new Promise((resolve) => { setImmediate(resolve); });
  t.mock.timers.tick(5000); // the grace period
  assert.deepEqual(await started, { started: false, external: false });
  assert.deepEqual([kills, trees], [[[4242, 'SIGTERM']], [4242]]);
  assert.equal(store.stored().pid, 4242);
});

test('JB-538: a ready server is left running, and so is one a later start launched', async () => {
  const running = makeSlowManager({ ready: true });
  assert.deepEqual(await running.manager.start(), { started: true, external: false });
  assert.deepEqual(running.kills, []);
  assert.equal(running.store.stored().pid, 4242);
  const replaced = makeSlowManager();
  const later = makeFakeProcess(777);
  let older;
  replaced.manager._waitForReady = async () => { older = replaced.manager._process; replaced.manager._process = later; return false; };
  assert.deepEqual(await replaced.manager.start(), { started: false, external: false });
  assert.deepEqual(replaced.kills, []);
  assert.equal(replaced.manager._process, later);
  replaced.manager._ownedPid = 777;
  older.emit('exit', 0, null);
  assert.deepEqual([replaced.manager._process, replaced.manager._ownedPid], [later, 777], 'a late exit of the older one');
});
