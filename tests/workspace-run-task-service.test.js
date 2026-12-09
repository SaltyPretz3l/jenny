'use strict';
// UIUX-014: WorkspaceRunTaskService orchestration - single-task lock, root
// precondition, taskId-stamped bridge events, kill-by-taskId, and awaited
// dispose (never orphans a running task's process tree).

const test = require('node:test');
const assert = require('node:assert/strict');

const { WorkspaceRunTaskService, mergeExtraEnv } = require('../services/workspace-run-task-service');
const { RUN_TASK_ERROR_CODES } = require('../services/backend/error-codes');
const { sanitizeSpawnEnv } = require('../services/backend/sanitize-spawn-env');

// A controllable fake runner: startRunTask-shaped ({done, kill}), driven by
// the test via resolve()/settle() rather than a real child process.
function fakeRunner() {
  const calls = [];
  const controllers = [];
  function runnerImpl(opts) {
    let resolveDone;
    const done = new Promise((resolve) => { resolveDone = resolve; });
    const record = {
      opts, kills: 0,
      settle: (result) => resolveDone(result),
      kill: async () => {
        record.kills += 1;
        record.settle({ status: 'killed', exitCode: null, signal: 'SIGTERM' });
        return { terminated: true };
      },
    };
    calls.push(opts);
    controllers.push(record);
    return { done, kill: record.kill };
  }
  return { runnerImpl, calls, controllers };
}

function fixture({ root = 'C:/ws', runner = fakeRunner() } = {}) {
  const events = [];
  const service = new WorkspaceRunTaskService({
    configService: { getToolsWorkspaceRoot: () => root },
    sendBridgeEvent: (key, payload) => events.push({ key, payload }),
    runnerImpl: runner.runnerImpl,
    scheduleOutputFlush: (cb) => { cb(); return null; }, // synchronous flush for deterministic assertions
  });
  return { service, events, runner };
}

test('start() assigns a main-owned taskId and spawns cwd-pinned to the workspace root', async () => {
  const { service, runner } = fixture();
  const result = await service.start({ command: "node 'src/app.js'", label: 'node app.js' });
  assert.equal(result.ok, true);
  assert.match(result.taskId, /^run-\d+$/);
  assert.equal(result.cwd, 'C:/ws');
  assert.equal(runner.calls[0].command, "node 'src/app.js'");
  assert.equal(runner.calls[0].cwd, 'C:/ws');
});

test('a second start() while a task is active is refused with ALREADY_RUNNING, never queued or reused', async () => {
  const { service, runner } = fixture();
  await service.start({ command: 'node a.js' });
  const second = await service.start({ command: 'node b.js' });
  assert.equal(second.ok, false);
  assert.equal(second.code, RUN_TASK_ERROR_CODES.ALREADY_RUNNING);
  assert.equal(runner.calls.length, 1, 'no second process was spawned');
});

test('start() without a configured root fails with ROOT_MISSING and never spawns', async () => {
  const { service, runner } = fixture({ root: '' });
  const result = await service.start({ command: 'node a.js' });
  assert.equal(result.ok, false);
  assert.equal(result.code, RUN_TASK_ERROR_CODES.ROOT_MISSING);
  assert.equal(runner.calls.length, 0);
});

test('onData bridge events are stamped with the taskId (never require content sniffing to attribute)', async () => {
  const { service, events, runner } = fixture();
  const result = await service.start({ command: 'node a.js' });
  runner.controllers[0].opts.onData('stdout', 'compiling…\n');
  const dataEvent = events.find((e) => e.key === 'workspaceRunTask.onData');
  assert.ok(dataEvent);
  assert.equal(dataEvent.payload.taskId, result.taskId);
  assert.equal(dataEvent.payload.stream, 'stdout');
  assert.equal(dataEvent.payload.chunk, 'compiling…\n');
});

test('JCA-009: interleaved stdout/stderr run output delivers in arrival order', async () => {
  // The run-task lane shares the terminal output queue; whole-batch stream
  // grouping used to deliver stdout A+C before stderr B, misstating
  // compiler/test output order in the panel.
  const runner = fakeRunner();
  const flushes = [];
  const events = [];
  const service = new WorkspaceRunTaskService({
    configService: { getToolsWorkspaceRoot: () => 'C:/ws' },
    sendBridgeEvent: (key, payload) => events.push({ key, payload }),
    runnerImpl: runner.runnerImpl,
    // Defer the flush so all three chunks land in ONE batch.
    scheduleOutputFlush: (cb) => { flushes.push(cb); return null; },
  });
  await service.start({ command: 'node a.js' });
  runner.controllers[0].opts.onData('stdout', 'A');
  runner.controllers[0].opts.onData('stderr', 'B');
  runner.controllers[0].opts.onData('stdout', 'C');
  for (const cb of flushes.splice(0)) cb();

  const dataEvents = events.filter((e) => e.key === 'workspaceRunTask.onData');
  assert.deepEqual(
    dataEvents.map((e) => [e.payload.stream, e.payload.chunk]),
    [['stdout', 'A'], ['stderr', 'B'], ['stdout', 'C']],
    'run order survives batching across the stdout/stderr boundary'
  );
});

test('the real exit settles onExit with the true exit code, and a new start() is now allowed', async () => {
  const { service, events, runner } = fixture();
  const result = await service.start({ command: 'node a.js' });
  runner.controllers[0].settle({ status: 'exited', exitCode: 2, signal: null });
  await new Promise((resolve) => setImmediate(resolve));
  const exitEvent = events.find((e) => e.key === 'workspaceRunTask.onExit');
  assert.equal(exitEvent.payload.taskId, result.taskId);
  assert.equal(exitEvent.payload.code, 2);
  assert.equal(service.hasActiveTask(), false);
  const again = await service.start({ command: 'node b.js' });
  assert.equal(again.ok, true, 'settlement released the single-task lock');
});

test('kill({taskId}) targets the RIGHT task by id and is a structured no-op for a stale/unknown id', async () => {
  const { service, runner } = fixture();
  const result = await service.start({ command: 'node a.js' });
  const staleKill = await service.kill({ taskId: 'run-999' });
  assert.equal(staleKill.killed, false, 'a stale/unknown id never touches the live task');
  assert.equal(runner.controllers[0].kills, 0);
  const realKill = await service.kill({ taskId: result.taskId });
  assert.equal(realKill.killed, true);
  assert.equal(runner.controllers[0].kills, 1);
});

// A runner whose termination is unconfirmed until the test flips `confirming`:
// the first attempt settles `done` as killed + terminationConfirmed:false (as
// the real runner does), later attempts return their real outcome.
function unconfirmedRunner() {
  const state = { confirming: false, kills: 0, calls: [] };
  function runnerImpl(opts) {
    let resolveDone;
    const done = new Promise((resolve) => { resolveDone = resolve; });
    let resolved = false;
    state.calls.push(opts);
    return {
      done,
      kill: async () => {
        state.kills += 1;
        if (!resolved) {
          resolved = true;
          resolveDone({ status: 'killed', exitCode: null, signal: 'SIGTERM', terminationConfirmed: state.confirming });
        }
        return { terminated: state.confirming };
      },
    };
  }
  return { runnerImpl, state };
}

test('P03: an unconfirmed kill keeps ownership, refuses start(), and a later confirmed kill releases it', async () => {
  const runner = unconfirmedRunner();
  const logs = [];
  const events = [];
  const service = new WorkspaceRunTaskService({
    configService: { getToolsWorkspaceRoot: () => 'C:/ws' },
    sendBridgeEvent: (key, payload) => events.push({ key, payload }),
    runnerImpl: runner.runnerImpl,
    logger: (level, event) => logs.push([level, event]),
    scheduleOutputFlush: (cb) => { cb(); return null; },
  });
  const started = await service.start({ command: 'node a.js' });
  const first = await service.kill({ taskId: started.taskId });
  assert.deepEqual(first, { killed: false, terminationConfirmed: false });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(service.hasActiveTask(), true, 'an unconfirmed tree keeps the root-change blocker alive');
  assert.deepEqual(logs.filter(([, event]) => event === 'workspace_run_task.termination_unconfirmed'),
    [['WARN', 'workspace_run_task.termination_unconfirmed']]);
  assert.equal(events.filter((e) => e.key === 'workspaceRunTask.onExit').length, 1, 'onExit is still emitted once');

  const refused = await service.start({ command: 'node b.js' });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, RUN_TASK_ERROR_CODES.ALREADY_RUNNING);
  assert.equal(refused.message, 'The previous task could not be confirmed stopped, so a new one was not started. Try again once it has ended.');
  assert.equal(runner.state.calls.length, 1, 'no second process was spawned');
  assert.equal(runner.state.kills, 2, 'start() retried the kill once');

  runner.state.confirming = true;
  const retried = await service.kill({ taskId: started.taskId });
  assert.deepEqual(retried, { killed: true, terminationConfirmed: true });
  assert.equal(service.hasActiveTask(), false);
  const again = await service.start({ command: 'node c.js' });
  assert.equal(again.ok, true);
});

test('P03: start() over an unconfirmed task proceeds when its retried kill now confirms', async () => {
  const runner = unconfirmedRunner();
  const service = new WorkspaceRunTaskService({
    configService: { getToolsWorkspaceRoot: () => 'C:/ws' },
    runnerImpl: runner.runnerImpl,
    scheduleOutputFlush: (cb) => { cb(); return null; },
  });
  const started = await service.start({ command: 'node a.js' });
  await service.kill({ taskId: started.taskId });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(service.hasActiveTask(), true);

  runner.state.confirming = true;
  const next = await service.start({ command: 'node b.js' });
  assert.equal(next.ok, true);
  assert.notEqual(next.taskId, started.taskId);
  assert.equal(runner.state.calls.length, 2);
});

test('P03: dispose() reports unconfirmed while the tree is unconfirmed and stays retryable', async () => {
  const runner = unconfirmedRunner();
  const service = new WorkspaceRunTaskService({
    configService: { getToolsWorkspaceRoot: () => 'C:/ws' },
    runnerImpl: runner.runnerImpl,
    scheduleOutputFlush: (cb) => { cb(); return null; },
  });
  await service.start({ command: 'node a.js' });
  const first = await service.dispose();
  assert.deepEqual(first, { disposed: false, terminationConfirmed: false });
  await new Promise((resolve) => setImmediate(resolve));
  runner.state.confirming = true;
  const second = await service.dispose();
  assert.deepEqual(second, { disposed: true, terminationConfirmed: true });
  assert.equal(service.hasActiveTask(), false);
});

test('dispose() awaits killing an active task so shutdown never orphans its process tree', async () => {
  const { service, runner } = fixture();
  await service.start({ command: 'node a.js' });
  const outcome = await service.dispose();
  assert.equal(outcome.disposed, true);
  assert.equal(runner.controllers[0].kills, 1);
});

test('dispose() with no active task resolves immediately (no-op)', async () => {
  const { service } = fixture();
  const outcome = await service.dispose();
  assert.equal(outcome.disposed, true);
  assert.equal(outcome.terminationConfirmed, true);
});

test('start() after dispose() is refused (service does not resurrect after shutdown began)', async () => {
  const { service } = fixture();
  await service.dispose();
  await assert.rejects(() => service.start({ command: 'node a.js' }), /disposed/i);
});

// Row 224 slice 0.1b: Run tasks ask the exec-context resolver for their environment.
function execFixture(execContext, extra = {}) {
  const runner = fakeRunner();
  const service = new WorkspaceRunTaskService({
    configService: { getToolsWorkspaceRoot: () => 'C:/ws' },
    sendBridgeEvent: () => {},
    runnerImpl: runner.runnerImpl,
    scheduleOutputFlush: (cb) => { cb(); return null; },
    execContext,
    ...extra,
  });
  return { service, runner };
}

test('start() resolves the environment once for the root and hands it to the runner as already resolved', async () => {
  const resolved = [];
  const execContext = {
    resolve: (request) => {
      resolved.push(request);
      return { env: { PATH: '/bin', DATABASE_PASSWORD: 'from-project-env' }, envResolved: true };
    },
  };
  const { service, runner } = execFixture(execContext);
  const result = await service.start({ command: 'node a.js' });
  assert.equal(result.ok, true);
  assert.deepEqual(resolved, [{ root: 'C:/ws', purpose: 'run-task' }]);
  assert.equal(runner.calls[0].envResolved, true);
  assert.deepEqual(runner.calls[0].env, { PATH: '/bin', DATABASE_PASSWORD: 'from-project-env' });
});

test('without an injected resolver the runner gets the same scrubbed env the runner scrubbed for itself before', async () => {
  const env = { PATH: '/bin', HOME: '/home/a', DATABASE_PASSWORD: 'x', JENNY_TEST: '1', OPENAI_API_KEY: 'sk-1' };
  const { service, runner } = execFixture(undefined, { env });
  await service.start({ command: 'node a.js' });
  assert.deepEqual(runner.calls[0].env, sanitizeSpawnEnv(env, { extraDeny: [/^JENNY_/i] }));
  assert.equal(runner.calls[0].envResolved, true);
  assert.equal(Object.hasOwn(runner.calls[0].env, 'JENNY_TEST'), false);
});

// Row 224 slice B7 (D8): one build plus one run.
test('B7: a build and a run are active together; a second task in a used slot is refused', async () => {
  const { service, runner, events } = fixture();
  const build = await service.start({ command: 'cargo build', slot: 'build' });
  const run = await service.start({ command: 'node app.js' });
  assert.equal(build.ok, true);
  assert.equal(build.slot, 'build');
  assert.match(build.taskId, /^build-\d+$/);
  assert.equal(run.ok, true);
  assert.equal(run.slot, 'run');
  assert.notEqual(build.taskId, run.taskId);
  assert.equal(runner.calls.length, 2);

  const secondBuild = await service.start({ command: 'cargo build', slot: 'build' });
  assert.equal(secondBuild.code, RUN_TASK_ERROR_CODES.ALREADY_RUNNING);
  assert.equal((await service.start({ command: 'node b.js', slot: 'run' })).code, RUN_TASK_ERROR_CODES.ALREADY_RUNNING);
  assert.equal(runner.calls.length, 2, 'a refused start spawns nothing');

  // The build ending frees its slot only; its exit event names the slot.
  runner.controllers[0].settle({ status: 'exited', exitCode: 0 });
  await new Promise((resolve) => setImmediate(resolve));
  const exit = events.find((event) => event.key === 'workspaceRunTask.onExit');
  assert.deepEqual(
    { taskId: exit.payload.taskId, slot: exit.payload.slot, code: exit.payload.code },
    { taskId: build.taskId, slot: 'build', code: 0 },
  );
  assert.equal(service.hasActiveTask(), true, 'the run is still active');
  assert.equal((await service.start({ command: 'cargo build', slot: 'build' })).ok, true);
});

test('B7: an unknown slot spawns nothing', async () => {
  const { service, runner } = fixture();
  for (const slot of ['test', '', null, '__proto__', 'constructor']) {
    const result = await service.start({ command: 'node a.js', slot });
    assert.equal(result.ok, false, String(slot));
    assert.equal(result.code, RUN_TASK_ERROR_CODES.SPAWN_FAILED, String(slot));
  }
  assert.equal(runner.calls.length, 0);
  assert.equal(service.hasActiveTask(), false);
});

test('B7: kill by id ends that task only; kill with no id and dispose end both', async () => {
  const { service, runner } = fixture();
  const build = await service.start({ command: 'cargo build', slot: 'build' });
  const run = await service.start({ command: 'node app.js', slot: 'run' });
  assert.deepEqual(await service.kill({ taskId: run.taskId }), { killed: true, terminationConfirmed: true });
  assert.equal(runner.controllers[0].kills, 0, 'the build was not touched');
  assert.equal(runner.controllers[1].kills, 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(service.hasActiveTask(), true);

  await service.start({ command: 'node app.js', slot: 'run' });
  assert.deepEqual(await service.dispose(), { disposed: true, terminationConfirmed: true });
  assert.equal(runner.controllers[0].kills, 1);
  assert.equal(runner.controllers[2].kills, 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(service.hasActiveTask(), false);
  assert.equal(build.slot, 'build');
});

test('B7: an unconfirmed stop holds its own slot and leaves the other free', async () => {
  const runner = fakeRunner();
  const { service } = fixture({ runner });
  await service.start({ command: 'cargo build', slot: 'build' });
  // The build's tree cannot be confirmed ended.
  runner.controllers[0].settle({ status: 'killed', exitCode: null, terminationConfirmed: false });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(service.hasActiveTask(), true);
  assert.equal((await service.start({ command: 'node app.js', slot: 'run' })).ok, true);
  // A new build retries the stop first; the fake confirms it, so the build starts.
  assert.equal((await service.start({ command: 'cargo build', slot: 'build' })).ok, true);
  assert.equal(runner.controllers[0].kills, 1);
});

// Row 224 slice B5: startResolved, the main-process entry that runs a target in its own folder.
function resolvedFixture(t, extra = {}) {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-run-resolved-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'proj');
  fs.mkdirSync(path.join(root, 'crates', 'demo'), { recursive: true });
  fs.mkdirSync(path.join(base, 'outside'));
  const runner = fakeRunner();
  const resolved = [];
  const service = new WorkspaceRunTaskService({
    configService: { getToolsWorkspaceRoot: () => root },
    runnerImpl: runner.runnerImpl,
    scheduleOutputFlush: (cb) => { cb(); return null; },
    execContext: { resolve: (request) => { resolved.push(request); return { env: { PATH: '/bin', KEEP: 'base' } }; } },
    ...extra,
  });
  return { fs, path, base, root, runner, service, resolved };
}

test('B5: startResolved runs in a subfolder of the root, with the environment still resolved for the root', async (t) => {
  const { fs, path, root, runner, service, resolved } = resolvedFixture(t);
  const folder = path.join(root, 'crates', 'demo');
  const result = await service.startResolved({ command: 'cargo build', label: 'demo', slot: 'build', cwd: folder });
  assert.equal(result.ok, true);
  assert.equal(result.slot, 'build');
  assert.equal(result.cwd, fs.realpathSync(folder));
  assert.equal(runner.calls[0].cwd, fs.realpathSync(folder));
  assert.deepEqual(resolved, [{ root, purpose: 'run-task' }]);
  const plain = await service.startResolved({ command: 'node a.js', label: 'a', slot: 'run' });
  assert.equal(plain.cwd, root, 'no cwd: the root as today');
});

test('B5: startResolved refuses a folder outside the root, a file and a missing folder, and starts nothing', async (t) => {
  const { fs, path, base, root, runner, service } = resolvedFixture(t);
  fs.writeFileSync(path.join(root, 'file.txt'), 'x');
  for (const cwd of [path.join(base, 'outside'), path.join(root, '..'), path.join(root, 'file.txt'), path.join(root, 'missing'), 'relative/dir']) {
    const result = await service.startResolved({ command: 'cargo build', label: 'demo', slot: 'build', cwd });
    assert.equal(result.ok, false, cwd);
    assert.equal(result.code, RUN_TASK_ERROR_CODES.ROOT_MISSING, cwd);
    assert.match(result.message, /not inside the project/i);
  }
  assert.equal(runner.calls.length, 0);
  assert.equal(service.hasActiveTask(), false);
});

test('B5: startResolved does not follow a link out of the root', async (t) => {
  const { fs, path, base, root, runner, service } = resolvedFixture(t);
  const link = path.join(root, 'escape');
  try {
    fs.symlinkSync(path.join(base, 'outside'), link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (_error) {
    t.skip('this platform does not let the test make a link');
    return;
  }
  const result = await service.startResolved({ command: 'cargo build', label: 'demo', slot: 'build', cwd: link });
  assert.equal(result.ok, false);
  assert.equal(runner.calls.length, 0);
});

test('B5: extraEnv reaches the runner over the resolved env; JENNY_ names and bad entries are dropped', async (t) => {
  const { runner, service } = resolvedFixture(t);
  const extraEnv = {
    CMAKE_EXPORT_COMPILE_COMMANDS: 'ON', KEEP: 'target', JENNY_X: '1', jenny_lower: '1',
    'BAD-NAME': 'x', '1BAD': 'x', NUMBER: 5, BIG: 'x'.repeat(8 * 1024 + 1),
  };
  await service.startResolved({ command: 'cmake --preset dev', label: 'conf', slot: 'build', extraEnv });
  assert.deepEqual({ ...runner.calls[0].env }, { PATH: '/bin', KEEP: 'target', CMAKE_EXPORT_COMPILE_COMMANDS: 'ON' });
});

test('B5: extraEnv past 64 names keeps only the first 64', async (t) => {
  const { runner, service } = resolvedFixture(t);
  const extraEnv = Object.fromEntries(Array.from({ length: 70 }, (_, index) => [`V${index}`, 'x']));
  await service.startResolved({ command: 'x', label: 'x', slot: 'run', extraEnv });
  const added = Object.keys(runner.calls[0].env).filter((name) => /^V\d+$/.test(name));
  assert.equal(added.length, 64);
});

test('B5: an added name replaces the same name in another case on Windows only', () => {
  const base = { Path: 'C:\\bin', HOME: 'h' };
  assert.deepEqual(mergeExtraEnv(base, { PATH: 'X' }, 'win32'), { HOME: 'h', PATH: 'X' });
  assert.deepEqual(mergeExtraEnv(base, { PATH: 'X' }, 'linux'), { Path: 'C:\\bin', HOME: 'h', PATH: 'X' });
  assert.equal(mergeExtraEnv(base, {}, 'win32'), base);
  assert.deepEqual(base, { Path: 'C:\\bin', HOME: 'h' });
});

test('B5: start() (the IPC entry) ignores a cwd and extraEnv in its payload', async (t) => {
  const { path, base, root, runner, service } = resolvedFixture(t);
  const result = await service.start({ command: 'node a.js', label: 'a', cwd: path.join(base, 'outside'), extraEnv: { INJECTED: '1' } });
  assert.equal(result.ok, true);
  assert.equal(result.cwd, root);
  assert.equal(runner.calls[0].cwd, root);
  assert.equal(Object.hasOwn(runner.calls[0].env, 'INJECTED'), false);
});

// Row 224 slice D2: Run tasks in an open dev container.
test('D2: in a dev container the runner gets the CLI\'s folder and base env, and the wrapper gets the target\'s', async () => {
  const wraps = [];
  const execContext = {
    resolve: () => ({
      location: 'devcontainer', env: { PATH: '/bin' }, envResolved: true, cwd: 'C:/ws',
      wrapSpawn: (file, args, options) => { wraps.push({ file, args, options }); return { file: 'cli', args: [file, ...args] }; },
    }),
  };
  const { service, runner } = execFixture(execContext);
  const result = await service.start({ command: 'make all' });
  assert.equal(result.ok, true);
  const call = runner.calls[0];
  assert.equal(call.cwd, 'C:/ws');
  assert.deepEqual(call.env, { PATH: '/bin' });
  assert.deepEqual(call.wrapSpawn('sh', ['-c', 'make all']), { file: 'cli', args: ['sh', '-c', 'make all'] });
  assert.deepEqual(wraps[0].options, { cwd: result.cwd, remoteEnv: {} });
});

test('D2: on this PC the runner gets no wrapper', async () => {
  const execContext = { resolve: () => ({ location: 'host', env: { PATH: '/bin' }, envResolved: true }) };
  const { service, runner } = execFixture(execContext);
  await service.start({ command: 'make all' });
  assert.equal(runner.calls[0].wrapSpawn, null);
});
