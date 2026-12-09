'use strict';

// Every launch shares one pid record (`llama-server.pid` under userData). A
// launch may clear it only while it still names that launch's child: the
// acceleration fallback relaunches the moment the accelerated attempt is
// killed, and the killed child's 'exit' can land after the retry wrote its own
// record. Deleting the retry's record leaves the running server unreapable if
// Jenny's main process dies (the next boot's reapStalePidFile finds nothing).
// A child that already exited is never killed either: Node reaped it, so its
// pid may already belong to another process.

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const lifecycle = require('../services/llama-server-lifecycle');
const { forceKillProcessTreeSync } = require('../services/backend/sidecar-shutdown');
const { clearOwnedPidFile } = require('../services/llama-server-pidfile');
const { createLlamaServerManager } = require('../services/main/llama-server-manager');
const { cleanupTrackedResources } = require('./helpers/resource-cleanup');
const {
  FakeChildProcess,
  closeServer,
  getClosedPort,
  listen,
  makeUserDataDir,
  startReadyFakeServer,
  writeIdentityPidFile,
} = require('./helpers/llama-server-lifecycle-fixtures');

const { PID_FILENAME, clearPidFile, readPidFile, startLlamaServer } = lifecycle;

test.afterEach(async () => {
  await cleanupTrackedResources();
});

const FOREIGN_RECORD = Object.freeze({
  pid: 46099,
  command: 'llama-server.exe -m other.gguf',
  startedAt: '2026-09-18T00:00:00.000Z',
});
const MTP_ACCELERATION = Object.freeze({
  mode: 'mtp',
  reason: 'verified',
  drafter: 'mtp-model.gguf',
  extraArgs: ['--spec-type', 'draft-mtp'],
  vramHeadroomMb: 0,
});
const TYPE_142 = "E gguf_init_from_reader: tensor 'output.weight' has invalid ggml type 142. should be in [0, 43)";

const recordedPid = (userDataPath) => readPidFile(path.join(userDataPath, PID_FILENAME)).pid;

// Never ready (unless `serving`), so the accelerated attempt times out; the
// model list answers the retry's readiness poll but never the reuse probe's
// alias, so nothing is mistaken for a server to reuse.
async function startScriptedServer() {
  const script = { serving: false };
  const server = http.createServer((_request, response) => {
    if (!script.serving) {
      response.statusCode = 503;
      response.end();
      return;
    }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ object: 'list', data: [{ id: 'served-by-the-retry' }] }));
  });
  const baseUrl = await listen(server);
  return { server, script, port: Number(new URL(baseUrl).port) };
}

function launchOptions(userDataPath, overrides) {
  return {
    modelTag: 'qwen3:0.5b',
    binaryPath: path.join(userDataPath, 'llama-server.exe'),
    modelPath: path.join(userDataPath, 'model.gguf'),
    userDataPath,
    readinessPollIntervalMs: 1,
    platform: 'win32',
    spawnSyncImpl: () => ({ status: 0 }),
    isProcessAliveImpl: () => false,
    ...overrides,
  };
}

// A Linux launch whose kills are recorded, never sent: process.kill throws
// ESRCH, as a kill of a pid Node already reaped does.
async function launchOnLinux({ stderrLines = [], exits = true, readinessTimeoutMs = 5000 } = {}) {
  const userDataPath = makeUserDataDir('jenny-pidfile-linux-kill-');
  const child = new FakeChildProcess(46051);
  const kills = [];
  const realKill = process.kill;
  process.kill = (pid, signal) => {
    kills.push([pid, signal]);
    // The kill ends the child; its exit event follows (stop and launch wait for it).
    if (pid === child.pid) setImmediate(() => child.emit('exit', 1, null));
    throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH', syscall: 'kill' });
  };
  try {
    const error = await startLlamaServer(launchOptions(userDataPath, {
      binaryPath: path.join(userDataPath, 'llama-server'),
      runtimeSource: 'bundled',
      port: await getClosedPort(),
      readinessTimeoutMs,
      platform: 'linux',
      spawnImpl: () => {
        if (exits) {
          setImmediate(() => {
            for (const line of stderrLines) child.stderr.emit('data', `${line}\n`);
            child.emit('exit', 1, null);
            child.stderr.emit('end');
          });
        }
        return child;
      },
    })).then(() => null, (rejection) => rejection);
    return { error, kills, userDataPath };
  } finally {
    process.kill = realKill;
  }
}

test('clearOwnedPidFile removes only a record naming that pid', () => {
  const dir = makeUserDataDir('jenny-pidfile-owned-clear-');
  const pidPath = path.join(dir, PID_FILENAME);

  writeIdentityPidFile(dir, { ...FOREIGN_RECORD, pid: 7002 });
  const foreign = fs.readFileSync(pidPath, 'utf8');
  clearOwnedPidFile(pidPath, 7001);
  assert.equal(fs.readFileSync(pidPath, 'utf8'), foreign, 'another launch\'s record is kept byte for byte');

  for (const pid of [undefined, null, 0, -7002, '7002', 7002.5, { pid: 7002 }]) {
    clearOwnedPidFile(pidPath, pid);
    assert.equal(fs.existsSync(pidPath), true, `no positive integer pid owns nothing: ${JSON.stringify(pid)}`);
  }

  clearOwnedPidFile(pidPath, 7002);
  assert.equal(fs.existsSync(pidPath), false, 'the owner clears its own record');
  clearOwnedPidFile(pidPath, 7002);
  assert.equal(fs.existsSync(pidPath), false, 'a missing record is not an error');

  fs.writeFileSync(pidPath, 'not json', 'utf8');
  clearOwnedPidFile(pidPath, 7002);
  assert.equal(fs.existsSync(pidPath), true, 'an unreadable record is left for the boot reaper');
  clearPidFile(pidPath);
  assert.equal(fs.existsSync(pidPath), false, 'clearPidFile stays unconditional (the reaper and shutdown)');
});

test('a force-killed launch\'s late exit leaves the next launch\'s record', async () => {
  const userDataPath = makeUserDataDir('jenny-pidfile-late-exit-');
  const first = new FakeChildProcess(46001);
  await assert.rejects(startLlamaServer(launchOptions(userDataPath, {
    port: await getClosedPort(),
    readinessTimeoutMs: 50,
    spawnImpl: () => first,
  })), /llama_server_readiness_timeout/);
  assert.equal(recordedPid(userDataPath), 0, 'the timed-out launch cleared its own record');

  const second = new FakeChildProcess(46002);
  const { handle, server } = await startReadyFakeServer({ userDataPath, child: second, logs: [] });
  try {
    assert.equal(recordedPid(userDataPath), 46002);
    first.emit('exit', 1, null);
    assert.equal(recordedPid(userDataPath), 46002, 'the first child\'s exit must not delete the running server\'s record');
    second.emit('exit', 0, null);
    assert.equal(recordedPid(userDataPath), 0, 'the running server\'s own exit still clears it');
    assert.deepEqual(await handle.stop(), { confirmed: true });
  } finally {
    await closeServer(server);
  }
});

test('an accelerated launch that times out and falls back keeps the retry reapable after the first child exits', async () => {
  const userDataPath = makeUserDataDir('jenny-pidfile-mtp-fallback-');
  const binaryPath = path.join(userDataPath, 'llama-server.exe');
  fs.writeFileSync(binaryPath, '');
  const { server, script, port } = await startScriptedServer();
  const children = [];
  const logs = [];
  const manager = createLlamaServerManager({
    userDataPath,
    rootDir: userDataPath,
    processRef: {
      env: { JENNY_LLAMA_SERVER_PORT: String(port), JENNY_LLAMA_SERVER_BINARY: binaryPath },
      resourcesPath: '',
    },
    lifecycle: {
      ...lifecycle,
      startLlamaServer: (options) => lifecycle.startLlamaServer({
        ...options,
        // The drafted attempt must time out; the retry gets room on a busy host.
        readinessTimeoutMs: children.length === 0 ? 150 : 10_000,
        readinessPollIntervalMs: 5,
        platform: 'win32',
        spawnSyncImpl: () => ({ status: 0 }),
        isProcessAliveImpl: () => false,
        spawnImpl: () => {
          const child = new FakeChildProcess(46011 + children.length);
          // The retry ends when stopped; the drafted attempt's exit stays late on purpose.
          if (children.length > 0) child.kill = () => setImmediate(() => child.emit('exit', 0, null));
          children.push(child);
          // The drafted (MTP) attempt never serves; the unaccelerated retry does.
          script.serving = children.length === 2;
          return child;
        },
      }),
    },
    resolveLaunchAccelerationImpl: () => MTP_ACCELERATION,
    log: (level, event, details) => logs.push({ level, event, details }),
  });
  try {
    const status = await manager.ensureRunning({
      modelTag: 'qwen3:0.5b',
      modelPath: path.join(userDataPath, 'model.gguf'),
    });
    assert.equal(status.state, 'ready', JSON.stringify(status));
    assert.equal(status.pid, 46012);
    assert.equal(status.accelerationMode, 'off');
    assert.ok(logs.some((entry) => entry.event === 'llama.server.acceleration_fallback'));
    assert.equal(recordedPid(userDataPath), 46012);

    children[0].emit('exit', 1, null);
    assert.equal(recordedPid(userDataPath), 46012, 'the retry keeps its pid record, so a dead main process leaves it reapable');
    assert.equal(manager.getStatus().state, 'ready');
    assert.equal(manager.getStatus().pid, 46012);
  } finally {
    await manager.stop();
    await closeServer(server);
  }
});

test('the killed attempt\'s late exit does not hide the retry dying before the manager recorded it', async () => {
  const userDataPath = makeUserDataDir('jenny-pidfile-early-exit-');
  const binaryPath = path.join(userDataPath, 'llama-server.exe');
  fs.writeFileSync(binaryPath, '');
  let attempts = 0;
  const manager = createLlamaServerManager({
    userDataPath,
    rootDir: userDataPath,
    processRef: {
      env: { JENNY_LLAMA_SERVER_PORT: String(await getClosedPort()), JENNY_LLAMA_SERVER_BINARY: binaryPath },
      resourcesPath: '',
    },
    lifecycle: {
      ...lifecycle,
      startLlamaServer: async (options) => {
        attempts += 1;
        if (attempts === 1) throw new Error('llama_server_readiness_timeout');
        // The retry answered readiness and then died, and then the killed
        // accelerated attempt's exit landed, all before launch() looked.
        options.onExit({ pid: 46062, code: 1, signal: null });
        options.onExit({ pid: 46061, code: 1, signal: null });
        return {
          pid: 46062,
          baseUrl: 'http://127.0.0.1:1/v1',
          reused: false,
          mmproj: '',
          apiKey: 'test-key',
          stop: async () => ({ confirmed: true }),
          stopSync: () => {},
        };
      },
    },
    resolveLaunchAccelerationImpl: () => MTP_ACCELERATION,
  });
  const status = await manager.ensureRunning({
    modelTag: 'qwen3:0.5b',
    modelPath: path.join(userDataPath, 'model.gguf'),
  });
  assert.equal(status.state, 'stopped', JSON.stringify(status));
  assert.equal(status.lastError, 'llama_server_exited:1');
});

test('every other per-launch clear leaves a record that names another launch', async () => {
  // The readiness timeout's force kill. The timeout is logged right before the
  // kill, so another launch's record lands after this launch wrote its own.
  const timeoutDir = makeUserDataDir('jenny-pidfile-timeout-kill-');
  const timeoutChild = new FakeChildProcess(46021);
  await assert.rejects(startLlamaServer(launchOptions(timeoutDir, {
    port: await getClosedPort(),
    readinessTimeoutMs: 30,
    spawnImpl: () => timeoutChild,
    spawnSyncImpl: () => {
      setImmediate(() => timeoutChild.emit('exit', 1, null));
      return { status: 0 };
    },
    logger: (_level, event) => {
      if (event === 'llama.server.readiness_timeout') {
        assert.equal(recordedPid(timeoutDir), 46021, 'precondition: this launch wrote its record');
        writeIdentityPidFile(timeoutDir, FOREIGN_RECORD);
      }
    },
  })), /llama_server_readiness_timeout/);
  assert.equal(recordedPid(timeoutDir), 46099, 'the timeout kill cleared a record it did not own');

  // stop() and stopSync() on a handle whose child already exited.
  for (const [label, stopCall] of [
    ['stop', (handle) => handle.stop()],
    ['stopSync', (handle) => handle.stopSync()],
  ]) {
    const dir = makeUserDataDir(`jenny-pidfile-${label.toLowerCase()}-`);
    const child = new FakeChildProcess(label === 'stop' ? 46031 : 46041);
    const { handle, server } = await startReadyFakeServer({ userDataPath: dir, child, logs: [] });
    try {
      child.emit('exit', 0, null);
      assert.equal(recordedPid(dir), 0, `${label}: the child's own exit cleared its record`);
      writeIdentityPidFile(dir, FOREIGN_RECORD);
      await stopCall(handle);
      assert.equal(recordedPid(dir), 46099, `${label} cleared a record it did not own`);
    } finally {
      await closeServer(server);
    }
  }
});

test('stop()\'s graceful wait clears only its own record', async () => {
  const userDataPath = makeUserDataDir('jenny-pidfile-stop-wait-');
  let probes = 0;
  const server = http.createServer((_request, response) => {
    probes += 1;
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(probes === 1 ? { ok: true } : { object: 'list', data: [{ id: 'qwen3:0.5b' }] }));
  });
  const baseUrl = await listen(server);
  const child = new FakeChildProcess(46071);
  let killed = false;
  child.kill = () => {
    killed = true;
    setImmediate(() => child.emit('exit', 0, null));
  };
  try {
    const handle = await startLlamaServer(launchOptions(userDataPath, {
      port: Number(new URL(baseUrl).port),
      spawnImpl: () => child,
      // Alive until the graceful kill; the exit event follows the kill.
      isProcessAliveImpl: () => !killed,
    }));
    assert.equal(recordedPid(userDataPath), 46071);
    writeIdentityPidFile(userDataPath, FOREIGN_RECORD);
    assert.deepEqual(await handle.stop({ timeoutMs: 1000 }), { confirmed: true });
    assert.equal(recordedPid(userDataPath), 46099, 'the graceful wait cleared a record it did not own');
  } finally {
    await closeServer(server);
  }
});

test('a child that exits before it is ready is never killed, and its own error stands', async () => {
  const unreadable = await launchOnLinux({ stderrLines: [TYPE_142] });
  assert.equal(unreadable.error?.message, 'llama_server_model_unsupported:bundled');
  assert.deepEqual(unreadable.kills, [], 'a reaped pid may already belong to another process');

  const early = await launchOnLinux();
  assert.equal(early.error?.message, 'child_exited_before_ready');
  assert.deepEqual(early.kills, []);

  // A kill that finds the child gone (it went between the timeout and the
  // kill) never replaces the launch's own error, and the record is cleared.
  const timedOut = await launchOnLinux({ exits: false, readinessTimeoutMs: 30 });
  assert.equal(timedOut.error?.message, 'llama_server_readiness_timeout');
  assert.deepEqual(timedOut.kills, [[46051, 'SIGKILL']]);
  assert.equal(recordedPid(timedOut.userDataPath), 0);
});

test('a POSIX force kill counts a process that is already gone as killed, and nothing else', () => {
  const realKill = process.kill;
  const failWith = (code) => () => { throw Object.assign(new Error(`kill ${code}`), { code }); };
  try {
    process.kill = failWith('ESRCH');
    assert.deepEqual(forceKillProcessTreeSync(46081, { platform: 'linux' }), { status: 0 });
    process.kill = failWith('EPERM');
    assert.throws(() => forceKillProcessTreeSync(46081, { platform: 'linux' }), /kill EPERM/);
  } finally {
    process.kill = realKill;
  }
});

// reconcileRetainedPid settles a record kept after an unconfirmed kill. The
// manager lets another server start only on `confirmed`, so nothing short of a
// dead pid, a readable foreign command line, or a verified kill may confirm.
const RETAINED_RECORD = Object.freeze({
  pid: 47211,
  command: 'llama-server.exe -m model.gguf --port 8033',
  startedAt: '2026-10-01T00:00:00.000Z',
});

test('startup refuses to spawn beside an orphan whose cleanup is unconfirmed', async () => {
  const userDataPath = makeUserDataDir('jenny-pidfile-orphan-start-');
  writeIdentityPidFile(userDataPath, RETAINED_RECORD);
  const pidPath = path.join(userDataPath, PID_FILENAME);
  const before = fs.readFileSync(pidPath);
  const spawnCalls = [];
  const syncCalls = [];
  const writes = [];
  const logs = [];

  await assert.rejects(startLlamaServer(launchOptions(userDataPath, {
    port: await getClosedPort(),
    isProcessAliveImpl: () => true,
    spawnSyncImpl: (command, args) => {
      syncCalls.push({ command, args });
      return { status: 0, stdout: RETAINED_RECORD.command };
    },
    spawnImpl: (...args) => {
      spawnCalls.push(args);
      throw new Error('unexpected_spawn');
    },
    fsImpl: {
      ...fs,
      writeFileSync: (...args) => {
        writes.push(args[0]);
        return fs.writeFileSync(...args);
      },
    },
    logger: (level, event, details) => logs.push({ level, event, details }),
  })), { message: 'llama_server_orphan_cleanup_unconfirmed', cleanupUnconfirmed: true });

  assert.ok(syncCalls.some(({ command }) => command === 'taskkill'), 'the confirmed orphan was force-killed');
  assert.deepEqual(spawnCalls, [], 'no replacement server is spawned');
  assert.deepEqual(writes, [], 'no api-key file was written');
  assert.deepEqual(fs.readdirSync(userDataPath), [PID_FILENAME]);
  assert.deepEqual(fs.readFileSync(pidPath), before, 'the retained record stays byte-identical');
  assert.deepEqual(logs.find(({ event }) => event === 'llama.server.orphan_cleanup_unconfirmed'), {
    level: 'WARN', event: 'llama.server.orphan_cleanup_unconfirmed', details: { pid: RETAINED_RECORD.pid },
  });
});

function reconcileRetained({ record = RETAINED_RECORD, alive, commandLine }) {
  const userDataPath = makeUserDataDir('jenny-llama-reconcile-');
  writeIdentityPidFile(userDataPath, record);
  const kills = [];
  let killed = false;
  const result = lifecycle.reconcileRetainedPid({
    userDataPath,
    platform: 'win32',
    spawnSyncImpl: (command, args) => {
      kills.push([command, ...args].join(' '));
      killed = true;
      return { status: 0 };
    },
    isProcessAliveImpl: () => alive({ killed }),
    getProcessCommandLineSyncImpl: () => {
      if (commandLine instanceof Error) throw commandLine;
      return commandLine;
    },
  });
  return { result, kills, recorded: recordedPid(userDataPath) };
}

test('reconcile keeps the record and stays unconfirmed when the command line cannot be read', () => {
  for (const commandLine of ['', new Error('wmic timed out')]) {
    const { result, kills, recorded } = reconcileRetained({ alive: () => true, commandLine });
    assert.deepEqual(result, { confirmed: false, pid: RETAINED_RECORD.pid });
    assert.equal(recorded, RETAINED_RECORD.pid, 'the record survives for a later reconcile');
    assert.deepEqual(kills, [], 'an unidentified pid is never signalled');
  }
});

test('reconcile stays unconfirmed for a live pid whose record stored no command', () => {
  const { result, kills, recorded } = reconcileRetained({
    record: { ...RETAINED_RECORD, command: '' },
    alive: () => true,
    commandLine: 'llama-server.exe -m model.gguf --port 8033',
  });
  assert.equal(result.confirmed, false);
  assert.equal(recorded, RETAINED_RECORD.pid);
  assert.deepEqual(kills, []);
});

test('reconcile confirms and clears a dead pid or a pid recycled by another program', () => {
  const dead = reconcileRetained({ alive: () => false, commandLine: '' });
  assert.equal(dead.result.confirmed, true);
  assert.equal(dead.recorded, 0);
  assert.deepEqual(dead.kills, []);

  const recycled = reconcileRetained({ alive: () => true, commandLine: 'notepad.exe notes.txt' });
  assert.equal(recycled.result.confirmed, true);
  assert.equal(recycled.recorded, 0);
  assert.deepEqual(recycled.kills, [], 'another program on the recycled pid is left alone');
});

test('reconcile kills a still-running server and confirms only a verified exit', () => {
  const killedCleanly = reconcileRetained({
    alive: ({ killed }) => !killed,
    commandLine: RETAINED_RECORD.command,
  });
  assert.equal(killedCleanly.result.confirmed, true);
  assert.equal(killedCleanly.recorded, 0);
  assert.equal(killedCleanly.kills.length, 1);
  assert.match(killedCleanly.kills[0], /taskkill .*47211/);

  const survives = reconcileRetained({ alive: () => true, commandLine: RETAINED_RECORD.command });
  assert.equal(survives.result.confirmed, false);
  assert.equal(survives.recorded, RETAINED_RECORD.pid, 'an unverified kill keeps the record');
});

test('a named pid file is resolved and reaped beside the chat server\'s, never instead of it', () => {
  const userDataPath = makeUserDataDir('jenny-pidfile-named-');
  assert.equal(lifecycle.getPidFilePath(userDataPath), path.join(userDataPath, PID_FILENAME));
  assert.equal(lifecycle.getPidFilePath(userDataPath, 'embedding-server.pid'), path.join(userDataPath, 'embedding-server.pid'));
  assert.equal(lifecycle.getPidFilePath('', 'embedding-server.pid'), '');

  writeIdentityPidFile(userDataPath, FOREIGN_RECORD);
  const embeddingPid = path.join(userDataPath, 'embedding-server.pid');
  fs.writeFileSync(embeddingPid, JSON.stringify({ ...FOREIGN_RECORD, pid: 46100 }), 'utf8');
  const result = lifecycle.reapStalePidFile({
    userDataPath,
    pidFileName: 'embedding-server.pid',
    isProcessAliveImpl: () => false,
  });
  assert.deepEqual(result, { reaped: false, pid: 46100 });
  assert.equal(fs.existsSync(embeddingPid), false);
  assert.equal(recordedPid(userDataPath), FOREIGN_RECORD.pid, 'the chat record is untouched');

  assert.deepEqual(lifecycle.reapStalePidFile({ userDataPath, isProcessAliveImpl: () => false }), {
    reaped: false,
    pid: FOREIGN_RECORD.pid,
  });
  assert.equal(recordedPid(userDataPath), 0, 'the default still reaps the chat record');
});

test('stop waits for the exit event even when the liveness probe flips false right after kill', async () => {
  const userDataPath = makeUserDataDir('jenny-llama-stop-exit-event-');
  let killed = false;
  const child = new FakeChildProcess(41007);
  child.kill = () => {
    killed = true;
    setTimeout(() => child.emit('exit', 0, null), 50);
  };
  let probeCount = 0;
  const server = http.createServer((_request, response) => {
    response.setHeader('content-type', 'application/json');
    probeCount += 1;
    response.end(JSON.stringify(probeCount === 1 ? { ok: true } : { object: 'list', data: [{ id: 'qwen3:0.5b' }] }));
  });
  const baseUrl = await listen(server);
  try {
    const handle = await lifecycle.startLlamaServer({
      modelTag: 'qwen3:0.5b',
      binaryPath: path.join(userDataPath, 'llama-server.exe'),
      modelPath: path.join(userDataPath, 'model.gguf'),
      userDataPath,
      port: Number(new URL(baseUrl).port),
      readinessTimeoutMs: 1000,
      readinessPollIntervalMs: 1,
      platform: 'win32',
      spawnImpl: () => child,
      spawnSyncImpl: () => ({ status: 0 }),
      // The Windows shape: the pid reads as gone right after TerminateProcess.
      isProcessAliveImpl: () => !killed,
      logger: () => {},
    });
    let resolved = false;
    const stopped = handle.stop({ timeoutMs: 2000 }).then((result) => { resolved = true; return result; });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(killed, true);
    assert.equal(resolved, false, 'stop() must not resolve before the child emits exit');
    assert.deepEqual(await stopped, { confirmed: true });
    assert.equal(fs.existsSync(path.join(userDataPath, lifecycle.PID_FILENAME)), false);
  } finally {
    await closeServer(server);
  }
});
