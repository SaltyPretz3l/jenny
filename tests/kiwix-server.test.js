'use strict';

// kiwix-serve launch and state (row 288 S1): loopback only and tied to Jenny's process, a busy port refused,
// only a Wikipedia with a search index accepted, the child ended on every failure, one restart after a crash.

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const { KIWIX_PID_FILENAME, buildKiwixArgs, reconcileRecordedKiwixServer, startKiwixServer } = require('../services/kiwix-lifecycle');
const { STABLE_RUN_MS, createKiwixManager } = require('../services/main/kiwix-manager');
const { cleanupTrackedResources } = require('./helpers/resource-cleanup');
const { FakeChildProcess, closeServer, getClosedPort, listen, makeUserDataDir } = require('./helpers/llama-server-lifecycle-fixtures');

test.afterEach(cleanupTrackedResources);

const BOOK = 'wikipedia_en_all_nopic_2026-06';
const FACTS = { book: BOOK, edition: '2026-06-17', wikiHost: 'en.wikipedia.org' };
const entry = ({ tags = 'wikipedia;_ftindex:yes', book = BOOK } = {}) => `<entry><name>wikipedia_en_all</name><tags>${tags}</tags>
  <link type="text/html" href="/content/${book}" /><dc:issued>2026-06-17T00:00:00Z</dc:issued></entry>`;

async function launch({ catalog = `<feed>${entry()}</feed>`, source = 'en.wikipedia.org', exitOnKill = true, ...overrides } = {}) {
  const userDataPath = makeUserDataDir('kiwix-life-');
  const run = { userDataPath, spawned: [], logs: [], urls: [], port: await getClosedPort(), pidPath: path.join(userDataPath, KIWIX_PID_FILENAME) };
  const child = new FakeChildProcess(4100);
  child.kill = () => { child.killed = true; if (exitOnKill) setImmediate(() => child.emit('exit', 0, null)); };
  run.child = child;
  run.start = () => startKiwixServer({
    binaryPath: path.join(userDataPath, 'kiwix', 'kiwix-serve.exe'), zimPath: path.join(userDataPath, 'Wiki', 'w.zim'),
    userDataPath, port: run.port, ownerPid: 77, readinessTimeoutMs: 300, readinessPollIntervalMs: 2, portReleaseTimeoutMs: 0,
    platform: 'win32', env: { PATH: 'p', JENNY_SECRET: 'x', OPENAI_API_KEY: 'x' },
    spawnImpl: async (command, args, options) => { run.spawned.push({ command, args, options }); return child; },
    spawnSyncImpl: () => ({ status: 0 }), isProcessAliveImpl: () => false,
    fetchImpl: async (url) => {
      run.urls.push(url);
      const text = url.endsWith('/meta/Source') ? source : catalog;
      return text === null ? new Response('', { status: 404 }) : new Response(text);
    },
    listenersOfImpl: async () => [4100],
    logger: (level, event, details) => run.logs.push({ level, event, details }), ...overrides,
  });
  return run;
}

test('the command line names loopback, the port, Jenny\'s process and the file, and nothing else', () => {
  const zimPath = path.resolve('wïki', 'w.zim');
  assert.deepEqual(buildKiwixArgs({ zimPath, ownerPid: 77 }), ['--address=127.0.0.1', '--port=8036', '--attachToProcess=77', 'w.zim']);
  for (const bad of ['w.zim', path.resolve('--library.zim'), path.resolve('a b.zim')]) {
    assert.throws(() => buildKiwixArgs({ zimPath: bad }), { reason: 'kiwix_file_path_invalid' });
  }
  assert.throws(() => buildKiwixArgs({ zimPath, port: 0 }), { reason: 'kiwix_port_invalid' });
});

test('a ready launch answers the file\'s own facts, keeps a record while it runs and removes it after a stop', async () => {
  const run = await launch();
  const handle = await run.start();
  assert.deepEqual(handle.facts, FACTS);
  assert.equal(handle.baseUrl, `http://127.0.0.1:${run.port}`);
  assert.ok(run.urls.every((url) => url.startsWith(handle.baseUrl)));
  assert.equal(JSON.parse(fs.readFileSync(run.pidPath, 'utf8')).pid, 4100);
  const { cwd, env } = run.spawned[0].options;
  assert.equal(cwd, path.join(run.userDataPath, 'Wiki'), 'the file is opened from its own folder');
  assert.deepEqual([env.PATH, env.JENNY_SECRET, env.OPENAI_API_KEY], ['p', undefined, undefined]);
  run.child.stdout.emit('data', `opening ${path.join(run.userDataPath, 'Wiki', 'w.zim')}\n`);
  assert.equal(JSON.stringify(run.logs).includes(path.basename(run.userDataPath)), false, 'no folder of the owner is logged');
  assert.deepEqual(await handle.stop(), { confirmed: true });
  assert.equal(fs.existsSync(run.pidPath), false);
});

for (const [name, setup, reason] of [
  ['a file without a search index', { catalog: `<feed>${entry({ tags: 'wikipedia;_ftindex:no' })}</feed>` }, 'kiwix_file_no_index'],
  ['a file that is not a Wikipedia', { source: 'en.wiktionary.org' }, 'kiwix_file_not_wikipedia'],
  ['a host that only looks like Wikipedia', { source: 'en.wikipedia.org.evil.example' }, 'kiwix_file_not_wikipedia'],
  ['a file that names no source', { source: null }, 'kiwix_file_not_wikipedia'],
  ['two books', { catalog: `<feed>${entry()}${entry()}</feed>` }, 'kiwix_catalog_invalid'],
  ['a book name with a path in it', { catalog: `<feed>${entry({ book: '..%2Fx' })}</feed>` }, 'kiwix_catalog_invalid'],
  ['a server that never answers', { catalog: null }, 'kiwix_readiness_timeout'],
]) {
  test(`${name} is refused and the process is ended`, async () => {
    const run = await launch(setup);
    await assert.rejects(run.start(), { reason });
    assert.equal(run.child.killed, true);
    assert.equal(fs.existsSync(run.pidPath), false);
  });
}

test('a busy port is refused before anything is spawned', async () => {
  const server = http.createServer();
  const run = await launch({ port: Number(new URL(await listen(server)).port) });
  try {
    await assert.rejects(run.start(), { reason: 'kiwix_port_busy' });
  } finally {
    await closeServer(server);
  }
  assert.equal(run.spawned.length, 0);
});

test('JB-647: another program that holds the port too, or an unknown holder, refuses the start', async () => {
  for (const [holders, reason] of [[[9], 'kiwix_port_busy'], [[4100, 9], 'kiwix_port_busy'], [null, 'kiwix_start_failed']]) {
    const run = await launch({ listenersOfImpl: async () => holders });
    await assert.rejects(run.start(), { reason });
    assert.equal(run.child.killed, true);
  }
  const answers = [null, [4100]];
  assert.ok(await (await launch({ listenersOfImpl: async () => answers.shift() })).start(), 'Windows is asked once more');
});

test('a process that survives the kill is reported and keeps its record', async () => {
  const run = await launch({ source: 'example.org', exitOnKill: false, isProcessAliveImpl: () => true });
  await assert.rejects(run.start(), { reason: 'kiwix_file_not_wikipedia', cleanupUnconfirmed: true });
  assert.equal(fs.existsSync(run.pidPath), true);
});

test('a quit ends the program directly and keeps the record only when it survives', async () => {
  const gone = await launch();
  (await gone.start()).stopSync();
  assert.deepEqual([gone.child.killed, fs.existsSync(gone.pidPath)], [true, false]);
  const kills = [];
  const stuck = await launch({ exitOnKill: false, isProcessAliveImpl: () => true, spawnSyncImpl: (...args) => { kills.push(args[0]); return { status: 1 }; } });
  (await stuck.start()).stopSync();
  assert.deepEqual([kills, fs.existsSync(stuck.pidPath)], [['taskkill'], true]);
});

test('a stop asked during startup ends the launch', async () => {
  const controller = new AbortController();
  // The first readiness request, so the program is running by then.
  const fetchImpl = async () => { controller.abort(); return new Response('', { status: 404 }); };
  const run = await launch({ readinessTimeoutMs: 60_000, abortSignal: controller.signal, fetchImpl });
  await assert.rejects(run.start(), { reason: 'readiness_aborted' });
  assert.equal(run.child.killed, true);
});

test('a recorded server that cannot be identified stays unconfirmed and keeps its record', () => {
  const userDataPath = makeUserDataDir('kiwix-rec-');
  const pidPath = path.join(userDataPath, KIWIX_PID_FILENAME);
  fs.writeFileSync(pidPath, JSON.stringify({ pid: 4100, command: 'C:/k/kiwix-serve.exe' }));
  const ask = (alive) => reconcileRecordedKiwixServer({
    userDataPath, isProcessAliveImpl: () => alive, getProcessCommandLineSyncImpl: () => '',
  }).confirmed;
  assert.deepEqual([ask(true), fs.existsSync(pidPath)], [false, true]);
  assert.deepEqual([ask(false), fs.existsSync(pidPath)], [true, false]);
});

// ---- the manager ----

const SPEC = { binaryPath: 'C:\\k\\kiwix-serve.exe', zimPath: 'C:\\w\\a.zim' };

function managed({ startServer = null } = {}) {
  const run = { launches: [], states: [], time: 1_000 };
  run.manager = createKiwixManager({
    userDataPath: 'C:\\u', now: () => run.time, reconcileRecorded: () => ({ confirmed: run.retained !== true }),
    onStateChange: (status) => { run.states.push(status.state); },
    inspectFile: async () => ({ ok: run.fileGone !== true }),
    inspectProgram: async () => ({ ok: run.programChanged !== true }),
    startServer: async (options) => {
      const server = { options, pid: 100 + run.launches.length, baseUrl: 'http://127.0.0.1:8036', facts: FACTS, stops: 0, killed: 0 };
      server.stop = async () => { server.stops += 1; return { confirmed: run.retained !== true }; };
      server.stopSync = () => { server.killed += 1; };
      server.crash = () => options.onExit({ pid: server.pid, code: 3, signal: '' });
      run.launches.push(server);
      return startServer ? startServer(server) : server;
    },
  });
  run.settle = () => new Promise((resolve) => { setTimeout(resolve, 5); });
  return run;
}

test('the same file is started once; another file replaces the server', async () => {
  const run = managed();
  await Promise.all([run.manager.ensureRunning(SPEC), run.manager.ensureRunning(SPEC)]);
  assert.equal(run.launches.length, 1);
  const status = await run.manager.ensureRunning({ ...SPEC, zimPath: 'C:\\w\\b.zim' });
  assert.deepEqual([run.launches.length, run.launches[0].stops, status.state, status.pid], [2, 1, 'ready', 101]);
  assert.equal((await run.manager.stop()).state, 'stopped');
  assert.deepEqual(run.manager.getStatus().facts, null);
});

test('a crash gets one restart, a second crash stays down, and a new request starts it again', async () => {
  const run = managed();
  await run.manager.ensureRunning(SPEC);
  run.launches[0].crash();
  await run.settle();
  assert.deepEqual([run.launches.length, run.manager.getStatus().state], [2, 'ready']);
  run.launches[1].crash();
  await run.settle();
  assert.deepEqual([run.launches.length, run.manager.getStatus().state, run.manager.getStatus().lastError], [2, 'crashed', 'kiwix_exited:3']);
  assert.equal((await run.manager.ensureRunning(SPEC)).state, 'ready');
});

test('a crash is not restarted over a file, or a program, that no longer passes the check', async () => {
  for (const changed of ['fileGone', 'programChanged']) {
    const run = managed();
    await run.manager.ensureRunning(SPEC);
    run[changed] = true;
    run.launches[0].crash();
    await run.settle();
    assert.deepEqual([run.launches.length, run.manager.getStatus().state], [1, 'crashed'], changed);
  }
});

test('a long healthy run earns the restart back', async () => {
  const run = managed();
  await run.manager.ensureRunning(SPEC);
  run.launches[0].crash();
  await run.settle();
  run.time += STABLE_RUN_MS;
  run.launches[1].crash();
  await run.settle();
  assert.deepEqual([run.launches.length, run.manager.getStatus().state], [3, 'ready']);
});

test('an exit after a requested stop is not a crash', async () => {
  const run = managed();
  await run.manager.ensureRunning(SPEC);
  await run.manager.stop();
  run.launches[0].crash();
  await run.settle();
  assert.deepEqual([run.launches.length, run.manager.getStatus().state], [1, 'stopped']);
});

test('a failed start shows its code; text that is not a code is not shown', async () => {
  const errors = [Object.assign(new Error('x'), { reason: 'kiwix_file_no_index' }), new Error('spawn C:\\Users\\me\\x ENOENT')];
  const run = managed({ startServer: () => { throw errors.shift(); } });
  assert.equal((await run.manager.ensureRunning(SPEC)).lastError, 'kiwix_file_no_index');
  assert.equal((await run.manager.ensureRunning(SPEC)).lastError, 'kiwix_start_failed');
});

test('a stop that cannot be confirmed blocks the next start and the swap of the program', async () => {
  const run = managed();
  await run.manager.ensureRunning(SPEC);
  run.retained = true;
  assert.equal((await run.manager.stop()).lastError, 'stop_unconfirmed');
  assert.equal((await run.manager.ensureRunning(SPEC)).state, 'stopped');
  let swapped = false;
  await assert.rejects(run.manager.whileStopped(() => { swapped = true; }), { reason: 'kiwix_stop_unconfirmed' });
  assert.deepEqual([run.launches.length, swapped], [1, false]);
  run.retained = false;
  assert.equal((await run.manager.ensureRunning(SPEC)).state, 'ready');
});

test('nothing starts while the program is being replaced', async () => {
  const run = managed();
  await run.manager.ensureRunning(SPEC);
  let state;
  const swap = run.manager.whileStopped(async () => { await run.settle(); state = run.manager.getStatus().state; });
  const next = run.manager.ensureRunning(SPEC);
  await swap;
  assert.deepEqual([state, run.launches[0].stops], ['stopped', 1]);
  assert.equal((await next).state, 'ready');
});

test('quitting ends a running server and one that is still starting', async () => {
  const ready = managed();
  await ready.manager.ensureRunning(SPEC);
  ready.manager.stopSync();
  assert.equal(ready.launches[0].killed, 1);
  assert.equal((await ready.manager.ensureRunning(SPEC)).state, 'stopped');

  let release;
  const starting = managed({ startServer: (server) => new Promise((resolve) => { release = () => resolve(server); }) });
  const started = starting.manager.ensureRunning(SPEC);
  await starting.settle();
  starting.manager.stopSync();
  release();
  await started;
  assert.deepEqual([starting.launches[0].killed, starting.manager.getStatus().state], [1, 'stopped']);
});
