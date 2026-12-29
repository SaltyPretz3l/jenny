'use strict';

// new-test-file: a new surface. wireManagedServer (the one construction path of
// the three GPU server managers) and the emergency sweep of every managed pid
// file (services/main/managed-server-wiring.js), plus the controller's quit path.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { shutdownLlamaServerSync } = require('../services/llama-server-pidfile');
const { createRuntimeShutdownController } = require('../services/main/runtime-shutdown');
const {
  MANAGED_PID_FILES,
  sweepManagedPidFilesSync,
  wireManagedServer,
} = require('../services/main/managed-server-wiring');
const { cleanupTrackedResources, trackDirectory } = require('./helpers/resource-cleanup');

test.afterEach(async () => {
  await cleanupTrackedResources();
});

const PID_FILES = ['llama-server.pid', 'ninfer-serve.pid', 'strata-serve.pid', 'embedding-server.pid', 'kiwix-serve.pid'];
// The emergency exit also sweeps the record of a vLLM server Jenny started (JB-538).
const EMERGENCY_FILES = [...PID_FILES, 'vllm-process.json'];

function quietController(overrides = {}) {
  const logs = [];
  const controller = createRuntimeShutdownController({
    app: { getPath: () => 'C:/jenny-user-data' },
    processRef: { env: {}, platform: 'win32', resourcesPath: '' },
    rootDir: 'C:/jenny-repo',
    getBackendService: () => ({}),
    llamaServerManager: { stopSync() {}, async stop() {} },
    ninferManager: { stopSync() {}, async stop() {} },
    strataManager: { stopSync() {}, async stop() {} },
    shutdownManagedSidecarSyncImpl: () => ({ hadState: false }),
    shutdownAnyLocalOllamaSyncImpl: () => ({ skipped: 'no_owned_state' }),
    shutdownLlamaServerSyncImpl: () => ({ hadState: false, killed: false, pid: 0 }),
    log: (level, event, fields) => logs.push({ level, event, fields }),
    ...overrides,
  });
  return { controller, logs };
}

test('the emergency exit sweeps every managed pid file, with or without a live handle', () => {
  const swept = [];
  const { controller } = quietController({
    shutdownLlamaServerSyncImpl: ({ pidFileName }) => {
      swept.push(pidFileName);
      return { hadState: false };
    },
  });
  controller.runEmergencyRuntimeShutdownSync();
  assert.deepEqual([...swept].sort(), [...EMERGENCY_FILES].sort());
});

test('one throwing pid-file entry never stops the others, and the exit reads unconfirmed', () => {
  const swept = [];
  const { controller, logs } = quietController({
    shutdownLlamaServerSyncImpl: ({ pidFileName }) => {
      swept.push(pidFileName);
      if (pidFileName === 'ninfer-serve.pid') throw new Error('C:\\secret\\ninfer-serve.pid exploded');
      return { hadState: true, killed: true, pid: 5 };
    },
  });
  controller.runEmergencyRuntimeShutdownSync();
  assert.deepEqual(swept, EMERGENCY_FILES);
  const sweeps = logs.filter(({ event }) => event === 'runtime.pid_file_sweep');
  assert.equal(sweeps.length, 6, 'one line per file');
  assert.deepEqual(sweeps.find(({ fields }) => fields.kind === 'ninfer').fields, { kind: 'ninfer', code: 'error' });
  assert.equal(JSON.stringify(sweeps).includes('secret'), false, 'no path, no error text');
  const final = logs.find(({ fields }) => fields.stage === 'emergency_fallback');
  assert.equal(final.fields.confirmed, false);
});

test('the registry names exactly the managed pid files', () => {
  assert.deepEqual(MANAGED_PID_FILES.map((entry) => entry.fileName), PID_FILES);
});

test('wireManagedServer builds the manager with a preflight-wrapped lifecycle and observes before it re-brokers', () => {
  const calls = [];
  let options;
  const lifecycleImpl = { startThing: async () => 'started', other: 1 };
  const manager = wireManagedServer({
    kind: 'ninfer',
    lifecycleImpl,
    startKey: 'startThing',
    estimate: () => 1,
    pidFileName: 'ninfer-serve.pid',
    modelOf: () => 'm',
    getBackendService: () => null,
    managerOptions: { keep: 'me' },
    createManager: (built) => { options = built; return { built }; },
    observe: (kind, status) => calls.push(`observe:${kind}:${status.state}`),
    onStatus: (status) => calls.push(`status:${status.state}`),
    onReady: () => calls.push('ready'),
    rebroker: (status) => { calls.push('rebroker'); return Promise.resolve(status.state); },
  });
  assert.equal(manager.built, options);
  assert.equal(options.keep, 'me');
  assert.equal(options.lifecycle.other, 1);
  assert.notEqual(options.lifecycle.startThing, lifecycleImpl.startThing, 'start is wrapped by the VRAM preflight');
  options.onStateChange({ state: 'ready' });
  assert.deepEqual(calls, ['observe:ninfer:ready', 'status:ready', 'ready', 'rebroker']);
});

// A coordinated switch's no-re-broker rule lives in the brokering's rebroker (ninfer / strata runtime-wiring tests).
test('wireManagedServer runs the release hook off ready and the re-broker on ready', async () => {
  const calls = [];
  let options;
  wireManagedServer({
    kind: 'strata',
    lifecycleImpl: {},
    startKey: 'startStrata',
    estimate: () => 1,
    pidFileName: 'strata-serve.pid',
    modelOf: () => '',
    getBackendService: () => null,
    createManager: (built) => { options = built; return {}; },
    observe: (kind, status) => calls.push(`observe:${status.state}`),
    onReady: () => calls.push('ready'),
    onNotReady: (status) => { calls.push(`release:${status.state}`); return Promise.resolve('released'); },
    rebroker: () => { calls.push('rebroker'); },
  });
  assert.equal(await options.onStateChange({ state: 'stopped' }), 'released');
  assert.deepEqual(calls, ['observe:stopped', 'release:stopped']);
  calls.length = 0;
  options.onStateChange({ state: 'ready' });
  assert.deepEqual(calls, ['observe:ready', 'ready', 'rebroker']);
});

function pidDir(fileName, record) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-pid-sweep-'));
  trackDirectory(dir);
  if (record) fs.writeFileSync(path.join(dir, fileName), JSON.stringify(record), 'utf8');
  return dir;
}

function killProbe({ command, exitsAfterKill = true, alive = true }) {
  const kills = [];
  return {
    kills,
    userDepsFor: (userDataPath, pidFileName) => ({
      userDataPath,
      pidFileName,
      platform: 'win32',
      isProcessAliveImpl: (pid) => alive && !(exitsAfterKill && kills.includes(pid)),
      getProcessCommandLineSyncImpl: () => command,
      spawnSyncImpl: (_command, args) => { kills.push(Number(args[1])); return { status: 0 }; },
    }),
  };
}

for (const fileName of EMERGENCY_FILES.slice(1)) {
  test(`${fileName}: a record whose live command line matches is killed and cleared`, () => {
    const dir = pidDir(fileName, { pid: 4242, command: 'C:/engine/server.exe --port 9' });
    const probe = killProbe({ command: '"C:/engine/server.exe" --port 9 --extra' });
    const result = shutdownLlamaServerSync(probe.userDepsFor(dir, fileName));
    assert.deepEqual(probe.kills, [4242]);
    assert.deepEqual(result, { hadState: true, killed: true, pid: 4242 });
    assert.equal(fs.existsSync(path.join(dir, fileName)), false);
  });

  test(`${fileName}: a pid whose command line is not the recorded one is never killed`, () => {
    const dir = pidDir(fileName, { pid: 4242, command: 'C:/engine/server.exe --port 9' });
    const probe = killProbe({ command: 'C:/windows/notepad.exe' });
    const result = shutdownLlamaServerSync(probe.userDepsFor(dir, fileName));
    assert.deepEqual(probe.kills, []);
    assert.equal(result.skipped, 'identity_unconfirmed');
    assert.equal(fs.existsSync(path.join(dir, fileName)), false, 'the stale record is dropped');
  });
}

test('a legacy record without a command, or an unreadable command line, is never killed', () => {
  for (const [record, command] of [
    [{ pid: 4242 }, 'C:/engine/server.exe'],
    [{ pid: 4242, command: 'C:/engine/server.exe' }, ''],
  ]) {
    const dir = pidDir('strata-serve.pid', record);
    const probe = killProbe({ command });
    assert.equal(shutdownLlamaServerSync(probe.userDepsFor(dir, 'strata-serve.pid')).skipped, 'identity_unconfirmed');
    assert.deepEqual(probe.kills, []);
  }
});

test('a kill that cannot be verified keeps the record and reads unconfirmed; a missing file or dead pid is clean', () => {
  const dir = pidDir('embedding-server.pid', { pid: 4242, command: 'C:/engine/server.exe' });
  const stuck = killProbe({ command: 'C:/engine/server.exe', exitsAfterKill: false });
  const result = shutdownLlamaServerSync({ ...stuck.userDepsFor(dir, 'embedding-server.pid') });
  assert.deepEqual(result, { hadState: true, killed: false, pid: 4242, retained: true });
  assert.equal(fs.existsSync(path.join(dir, 'embedding-server.pid')), true, 'retained for the next launch to retry');

  const dead = killProbe({ command: '', alive: false });
  assert.deepEqual(shutdownLlamaServerSync(dead.userDepsFor(dir, 'embedding-server.pid')), { hadState: true, killed: false, pid: 4242 });
  assert.equal(shutdownLlamaServerSync(dead.userDepsFor(pidDir('x.pid'), 'x.pid')).hadState, false);
});

test('a named record logs under neutral event names; the chat server record keeps its own', () => {
  const run = (fileName) => {
    const logs = [];
    const dir = pidDir(fileName, { pid: 4242, command: 'C:/engine/server.exe' });
    const probe = killProbe({ command: 'C:/engine/server.exe' });
    shutdownLlamaServerSync({ ...probe.userDepsFor(dir, fileName), logger: (level, event) => logs.push(event) });
    return logs;
  };
  assert.deepEqual(run('strata-serve.pid'), ['managed.server.force_kill']);
  assert.deepEqual(run('llama-server.pid'), ['llama.server.force_kill']);
});

test('sweepManagedPidFilesSync logs one code per file, never a path, and reports an unverified kill', () => {
  const logs = [];
  const asked = [];
  const results = {
    'llama-server.pid': { hadState: true, killed: true, pid: 5 },
    'ninfer-serve.pid': { hadState: false, killed: false, pid: 0 },
    'strata-serve.pid': { hadState: true, killed: false, pid: 6, retained: true },
    'embedding-server.pid': { hadState: true, killed: false, pid: 7, skipped: 'identity_unconfirmed' },
    'kiwix-serve.pid': { hadState: false, killed: false, pid: 0 },
  };
  const outcome = sweepManagedPidFilesSync({
    userDataPath: 'C:/secret-user-data',
    logger: (level, event, fields) => logs.push({ level, event, fields }),
    shutdownLlamaServerSyncImpl: ({ pidFileName }) => { asked.push(pidFileName); return results[pidFileName]; },
  });
  assert.equal(outcome.confirmed, false);
  assert.deepEqual(asked, PID_FILES);
  assert.deepEqual(logs.map(({ level, fields }) => [level, fields]), [
    ['INFO', { kind: 'llama-server', code: 'killed' }],
    ['INFO', { kind: 'ninfer', code: 'no_record' }],
    ['WARN', { kind: 'strata', code: 'kill_unconfirmed' }],
    ['WARN', { kind: 'embedding', code: 'identity_unconfirmed' }],
    ['INFO', { kind: 'kiwix', code: 'no_record' }],
  ]);
  assert.equal(JSON.stringify(logs).includes('secret'), false);

  const gone = sweepManagedPidFilesSync({
    userDataPath: 'C:/u',
    logger: (level, event, fields) => logs.push({ fields }),
    entries: [{ kind: 'ninfer', fileName: 'ninfer-serve.pid' }],
    shutdownLlamaServerSyncImpl: () => ({ hadState: true, killed: false, pid: 8 }),
  });
  assert.equal(gone.confirmed, true, 'a record whose process is already gone is a clean sweep');
  assert.deepEqual(logs.at(-1).fields, { kind: 'ninfer', code: 'not_running' });

  const unidentified = sweepManagedPidFilesSync({
    userDataPath: 'C:/u',
    logger: () => {},
    entries: [{ kind: 'strata', fileName: 'strata-serve.pid' }],
    shutdownLlamaServerSyncImpl: () => ({ hadState: true, killed: false, pid: 9, skipped: 'identity_unconfirmed' }),
  });
  assert.equal(unidentified.confirmed, false, 'a process that could not be identified is not a confirmed exit');
});
