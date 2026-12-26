'use strict';

/* WorkspacePtyService: the Workspace IDE's real ConPTY terminal (its
 * workspace_pty_terminal flag was retired in post-1.2.0 sweep S8).
 * Structured-result contracts (never throws across the IPC seam), the
 * never-load-native-code-when-rootless pin (a rootless spawn must not call
 * the pty module loader), spawn shape (cwd,
 * scrubbed env, clamped cols/rows), same-slot reuse (multi-slot lives in
 * workspace-pty-service-slots.test.js), write/resize/kill
 * plumbing to the IPty handle, byte-capped onData / onExit bridge events,
 * MODULE_LOAD_FAILED fail-soft, and the powershell->cmd fixture fallback.
 * Shell profiles and the start folder live in workspace-pty-profiles.test.js.
 * Uses a fake pty module - no native ConPTY is launched. */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { WorkspacePtyService } = require('../services/workspace-pty-service');
const { TERMINAL_ERROR_CODES } = require('../services/backend/error-codes');
const { createExecContextResolver } = require('../services/workspace-exec-context');

function createFakePty() {
  return {
    writes: [],
    resizes: [],
    killed: 0,
    _dataCb: null,
    _exitCb: null,
    onData(cb) { this._dataCb = cb; },
    onExit(cb) { this._exitCb = cb; },
    write(text) { this.writes.push(text); },
    resize(cols, rows) { this.resizes.push({ cols, rows }); },
    kill() { this.killed += 1; this._fireExit({ exitCode: 0, signal: null }); },
    // Test-only trigger helpers.
    _fireData(data) { this._dataCb && this._dataCb(data); },
    _fireExit(payload) { this._exitCb && this._exitCb(payload); },
  };
}

function createFixture({
  root = 'G:/fake-root',
  ptyModuleLoader,
  scheduleOutputFlush,
  setTimeoutImpl,
  clearTimeoutImpl,
  terminationTimeoutMs,
  detectShellProfiles = () => [],
  startFolder,
  execContext,
} = {}) {
  const spawns = [];
  const events = [];
  const logs = [];
  const ptys = [];
  const loader = ptyModuleLoader || (() => ({
    spawn: (shell, args, opts) => {
      spawns.push({ shell, args, opts });
      const pty = createFakePty();
      ptys.push(pty);
      return pty;
    },
  }));
  const service = new WorkspacePtyService({
    configService: { getToolsWorkspaceRoot: () => root },
    sendBridgeEvent: (key, payload) => events.push({ key, payload }),
    ptyModuleLoader: loader,
    env: {
      PATH: 'C:/windows',
      JENNY_ENABLE_FOO: '1',
      MY_API_KEY: 'sk-leakme',
      EDITOR: 'vim',
    },
    logger: (level, event, details) => logs.push({ level, event, details }),
    scheduleOutputFlush,
    setTimeoutImpl,
    clearTimeoutImpl,
    terminationTimeoutMs,
    detectShellProfiles,
    startFolder,
    execContext,
  });
  return {
    service, spawns, events, logs, ptys,
    lastPty: () => ptys[ptys.length - 1],
  };
}

const THROWING_LOADER = () => {
  throw new Error('loader must not be invoked');
};

// 1-2. write/resize/kill with no session are structured no-ops, loader never invoked.
test('write/resize/kill without a session never load native code', async () => {
  const { service } = createFixture({ ptyModuleLoader: THROWING_LOADER });
  assert.deepEqual(await service.write({ sessionId: 'pty-1', data: 'x' }), { ok: false, code: TERMINAL_ERROR_CODES.NO_SESSION });
  assert.deepEqual(await service.resize({ sessionId: 'pty-1', cols: 80, rows: 24 }), { ok: false, code: TERMINAL_ERROR_CODES.NO_SESSION });
  assert.deepEqual(await service.kill({ sessionId: 'pty-1' }), { ok: true, killed: false });
});

// 3. null root -> ok:false ROOT_MISSING, loader never invoked (root before load).
test('spawn with no workspace root returns ROOT_MISSING before loading native code', async () => {
  const { service } = createFixture({ root: '', ptyModuleLoader: THROWING_LOADER });
  const result = await service.spawn({ cols: 80, rows: 24 });
  assert.equal(result.ok, false);
  assert.equal(result.available, true);
  assert.equal(result.code, TERMINAL_ERROR_CODES.ROOT_MISSING);
  assert.match(result.message, /workspace root/i);
});

// 4. spawn shape: cwd, scrubbed env, clamped cols/rows.
test('spawn shape: cwd is root, env scrubbed, cols/rows forwarded and clamped', async () => {
  const { service, spawns } = createFixture();
  const result = await service.spawn({ cols: 99999, rows: 40 });
  assert.equal(result.ok, true);
  assert.equal(result.available, true);
  assert.equal(result.alreadyRunning, false);
  assert.equal(result.cwd, 'G:/fake-root');
  assert.equal(spawns.length, 1);
  const { opts } = spawns[0];
  assert.equal(opts.cwd, 'G:/fake-root');
  assert.equal(opts.env.PATH, 'C:/windows', 'system keys kept');
  assert.equal(opts.env.EDITOR, 'vim', 'benign keys kept');
  assert.equal(opts.env.JENNY_ENABLE_FOO, undefined, 'JENNY_* scrubbed');
  assert.equal(opts.env.MY_API_KEY, undefined, 'credential-shaped keys scrubbed');
  assert.equal(opts.cols, 500, 'cols clamped to max 500');
  assert.equal(opts.rows, 40);
});

// 4b. place 'start_folder' (the Jenny chat's terminal_run): main's resolved folder, no workspace root needed,
// and a caller cwd cannot steer it; an unresolvable folder refuses before native code loads.
test('spawn at the start folder uses the resolved folder, ignores cwd, and needs no workspace root', async () => {
  const { service, spawns } = createFixture({ root: '', startFolder: () => ({ ok: true, folder: 'C:/Users/me/Downloads' }) });
  const result = await service.spawn({ cols: 80, rows: 24, slot: 3, cwd: '..\\..\\Windows', place: 'start_folder' });
  assert.equal(result.ok, true);
  assert.equal(spawns[0].opts.cwd, 'C:/Users/me/Downloads');
  for (const startFolder of [() => ({ ok: false, reason: 'start_folder_unavailable' }), () => { throw new Error('C:/private'); }, undefined]) {
    const refused = await createFixture({ ptyModuleLoader: THROWING_LOADER, startFolder }).service.spawn({ cols: 80, rows: 24, place: 'start_folder' });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, TERMINAL_ERROR_CODES.START_FOLDER_UNAVAILABLE);
    assert.match(refused.message, /Settings > Editor > Terminal/);
    assert.equal(refused.message.includes('private'), false);
  }
  const elsewhere = createFixture({ startFolder: () => ({ ok: true, folder: 'C:/Users/me/Downloads' }) });
  await elsewhere.service.spawn({ cols: 80, rows: 24, place: 'project' });
  assert.equal(elsewhere.spawns[0].opts.cwd, 'G:/fake-root', 'any other place is the workspace root');
});

// 5. single-session: second spawn -> alreadyRunning, same id, no re-spawn.
test('same-slot policy: second spawn on the default slot reuses the live session', async () => {
  const { service, spawns } = createFixture();
  const first = await service.spawn({ cols: 80, rows: 24 });
  const again = await service.spawn({ cols: 80, rows: 24 });
  assert.equal(again.ok, true);
  assert.equal(again.alreadyRunning, true);
  assert.equal(again.sessionId, first.sessionId);
  assert.equal(again.shell, first.shell, 'a reused session still reports its shell (command quoting)');
  assert.equal(again.cwd, first.cwd);
  assert.equal(spawns.length, 1);
});

// 6. write/resize/kill plumbing; wrong id -> NO_SESSION; write cap.
test('write/resize/kill reach the handle; wrong id rejects; write is capped', async () => {
  const { service, lastPty } = createFixture();
  const { sessionId } = await service.spawn({ cols: 80, rows: 24 });
  const pty = lastPty();

  const w = await service.write({ sessionId, data: 'dir\r\n' });
  assert.deepEqual(w, { ok: true, written: 5 });
  assert.deepEqual(pty.writes, ['dir\r\n']);

  const r = await service.resize({ sessionId, cols: 120, rows: 30 });
  assert.deepEqual(r, { ok: true });
  assert.deepEqual(pty.resizes, [{ cols: 120, rows: 30 }]);

  const bad = await service.write({ sessionId: 'pty-999', data: 'x' });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, TERMINAL_ERROR_CODES.NO_SESSION);

  const badResize = await service.resize({ sessionId: 'pty-999', cols: 80, rows: 24 });
  assert.equal(badResize.ok, false);
  assert.equal(badResize.code, TERMINAL_ERROR_CODES.NO_SESSION);

  const big = 'y'.repeat(100 * 1024);
  const capped = await service.write({ sessionId, data: big });
  assert.equal(capped.written, 16 * 1024, 'write capped to 16KiB');
  assert.equal(pty.writes[pty.writes.length - 1].length, 16 * 1024);

  const k = await service.kill({ sessionId });
  assert.deepEqual(k, { ok: true, killed: true, terminationConfirmed: true });
  assert.equal(pty.killed, 1);
  assert.equal(service.hasSession(), false);
});

test('resize to the current size is a no-op; a real change still reaches the handle', async () => {
  const { service, lastPty } = createFixture();
  const { sessionId } = await service.spawn({ cols: 80, rows: 24 });
  const pty = lastPty();

  assert.deepEqual(await service.resize({ sessionId, cols: 80, rows: 24 }), { ok: true, unchanged: true });
  assert.deepEqual(pty.resizes, [], 'the spawn size is not re-applied');

  assert.deepEqual(await service.resize({ sessionId, cols: 100, rows: 30 }), { ok: true });
  assert.deepEqual(await service.resize({ sessionId, cols: 100, rows: 30 }), { ok: true, unchanged: true });
  assert.deepEqual(await service.resize({ sessionId, cols: 100, rows: 31 }), { ok: true });
  assert.deepEqual(pty.resizes, [{ cols: 100, rows: 30 }, { cols: 100, rows: 31 }]);
});

test('multibyte terminal input is capped to 16 KiB of complete UTF-8 code points', async () => {
  const { service, lastPty } = createFixture();
  const { sessionId } = await service.spawn({ cols: 80, rows: 24 });
  const result = await service.write({ sessionId, data: '😀'.repeat(16 * 1024) });
  const written = lastPty().writes[0];

  assert.equal(result.written, 16 * 1024);
  assert.equal(Buffer.byteLength(written, 'utf8'), 16 * 1024);
  assert.equal(written, '😀'.repeat(4096));
});

test('wide-036: wiring failure kills and confirms the spawned PTY before returning a typed failure', async () => {
  const pty = createFakePty();
  pty.onData = () => { throw new Error('listener registration failed'); };
  const { service, logs } = createFixture({
    ptyModuleLoader: () => ({ spawn: () => pty }),
  });
  const result = await service.spawn({ cols: 80, rows: 24 });
  assert.equal(result.ok, false);
  assert.equal(result.code, TERMINAL_ERROR_CODES.SPAWN_FAILED);
  assert.equal(result.terminationConfirmed, true);
  assert.equal(pty.killed, 1);
  assert.equal(service.hasSession(), false);
  assert.ok(logs.some((entry) => entry.event === 'workspace_pty.wire_failed'));
});

test('wide-036: unobservable PTY wiring failure is bounded and retains ownership', async () => {
  let fireDeadline = null;
  const pty = createFakePty();
  pty.onExit = () => { throw new Error('exit registration failed'); };
  pty.kill = function kill() { this.killed += 1; };
  const { service } = createFixture({
    ptyModuleLoader: () => ({ spawn: () => pty }),
    setTimeoutImpl: (callback) => { fireDeadline = callback; return 1; },
    clearTimeoutImpl: () => {},
    terminationTimeoutMs: 50,
  });
  const pending = service.spawn({ cols: 80, rows: 24 });
  await Promise.resolve();
  assert.equal(typeof fireDeadline, 'function');
  fireDeadline();
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.terminationConfirmed, false);
  assert.equal(pty.killed, 1);
  assert.equal(service.hasSession(), true, 'the service retains an unconfirmed native handle');
});

test('JB-371: a shell that Windows never creates frees its terminal instead of waiting for ever', async () => {
  const deadlines = [];
  const pty = createFakePty();
  let closed = 0;
  pty.kill = () => { throw new Error('node-pty queues this until a first output'); };
  pty._agent = { _pendingPtyInfo: {}, _completePtyConnection() {}, kill() { closed += 1; } };
  const { service } = createFixture({
    ptyModuleLoader: () => ({ spawn: () => pty }),
    setTimeoutImpl: (callback, ms) => { deadlines.push({ callback, ms }); return deadlines.length; },
    clearTimeoutImpl: () => {},
  });
  const pending = service.spawn({ cols: 80, rows: 24 });
  await new Promise(setImmediate);
  const start = deadlines.find(({ ms }) => ms === 20_000);
  assert.ok(start, 'the start has a deadline');
  start.callback();
  const result = await pending;
  assert.deepEqual([result.ok, result.code, closed, service.hasSession()], [false, TERMINAL_ERROR_CODES.SPAWN_FAILED, 1, false]);
});

test('JB-371: node-pty still has the two private names that tell a late start', {
  skip: process.platform === 'win32' ? false : 'Windows only: the ConPTY agent',
}, () => {
  // Without them watchLateStart answers null: a folder Windows refuses would end the app again.
  const { WindowsPtyAgent } = require(path.join(path.dirname(require.resolve('@lydell/node-pty-win32-x64')), 'windowsPtyAgent.js'));
  assert.equal(typeof WindowsPtyAgent.prototype._completePtyConnection, 'function');
  assert.match(String(WindowsPtyAgent), /this\._pendingPtyInfo = \{/);
});

test('wide-036: dispose latches shutdown and refuses a later PTY spawn', async () => {
  const { service, spawns } = createFixture();
  assert.deepEqual(await service.dispose(), { disposed: true, terminationConfirmed: true });
  const refused = await service.spawn({ cols: 80, rows: 24 });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, TERMINAL_ERROR_CODES.NO_SESSION);
  assert.equal(refused.reason, 'disposed');
  assert.equal(spawns.length, 0);
});

test('wide-036: a native kill throw retains ownership and reports observable failure', async () => {
  const { service, lastPty, logs } = createFixture();
  const { sessionId } = await service.spawn({ cols: 80, rows: 24 });
  lastPty().kill = () => { throw new Error('native kill failed'); };
  const result = await service.kill({ sessionId });
  assert.equal(result.ok, false);
  assert.equal(result.killed, false);
  assert.equal(result.terminationConfirmed, false);
  assert.equal(result.code, TERMINAL_ERROR_CODES.SPAWN_FAILED);
  assert.equal(service.hasSession(), true, 'ownership remains until exit or confirmed termination');
  assert.ok(logs.some((entry) => entry.event === 'workspace_pty.kill_failed'));
});

// 7. MODULE_LOAD_FAILED: throwing loader -> ok:false 0004, WARN logged, no throw.
test('module load failure fails soft with MODULE_LOAD_FAILED and a WARN log', async () => {
  const { service, logs } = createFixture({
    ptyModuleLoader: () => { throw new Error('electron abi mismatch'); },
  });
  const result = await service.spawn({ cols: 80, rows: 24 });
  assert.equal(result.ok, false);
  assert.equal(result.available, true);
  assert.equal(result.code, TERMINAL_ERROR_CODES.MODULE_LOAD_FAILED);
  assert.equal(result.code, 'CMP-TERMINAL-0004');
  const warn = logs.find((l) => l.level === 'WARN' && /module_load_failed/.test(l.event));
  assert.ok(warn, 'a WARN module_load_failed log was emitted');
});

// 8. data events byte-capped, event name + payload shape.
test('onData is byte-capped to a 64KiB tail and forwarded over the bridge', async () => {
  const { service, events, lastPty } = createFixture();
  const { sessionId } = await service.spawn({ cols: 80, rows: 24 });
  lastPty()._fireData('x'.repeat(100 * 1024));
  await Promise.resolve();
  const dataEvents = events.filter((e) => e.key === 'workspacePty.onData');
  assert.equal(dataEvents.length, 1);
  assert.equal(dataEvents[0].payload.sessionId, sessionId);
  assert.equal(dataEvents[0].payload.data.length, 64 * 1024, 'per-event tail cap');
});

// 9. exit event -> payload shape, registry cleared, next spawn is a new session.
test('onExit forwards payload, clears the registry, and lets a new session start', async () => {
  const { service, events, lastPty } = createFixture();
  const first = await service.spawn({ cols: 80, rows: 24 });
  lastPty()._fireExit({ exitCode: 0, signal: null });
  const exitEvents = events.filter((e) => e.key === 'workspacePty.onExit');
  assert.deepEqual(exitEvents[0].payload, { sessionId: first.sessionId, slot: 1, exitCode: 0, signal: '' });
  assert.equal(service.hasSession(), false);

  const second = await service.spawn({ cols: 80, rows: 24 });
  assert.notEqual(second.sessionId, first.sessionId, 'a fresh session id after exit');
});

// 10. dispose(): kills the handle, clears state, never throws.
test('dispose reports unconfirmed termination and retains ownership when native kill throws', async () => {
  const { service, lastPty } = createFixture();
  const { sessionId } = await service.spawn({ cols: 80, rows: 24 });
  const pty = lastPty();
  pty.kill = () => { throw new Error('kill boom'); };
  const result = await service.dispose();
  assert.deepEqual(result, {
    disposed: false,
    sessionId,
    terminationConfirmed: false,
    code: TERMINAL_ERROR_CODES.SPAWN_FAILED,
  });
  assert.equal(service.hasSession(), true);
});

test('wide-036: PTY output bursts coalesce into one bounded bridge delivery', async () => {
  let flush = null;
  const { service, events, lastPty } = createFixture({
    scheduleOutputFlush: (callback) => { flush = callback; return callback; },
  });
  await service.spawn({ cols: 80, rows: 24 });
  for (let index = 0; index < 200; index += 1) lastPty()._fireData(`row-${index}\n`);
  assert.equal(events.filter((entry) => entry.key === 'workspacePty.onData').length, 0);
  flush();
  const data = events.filter((entry) => entry.key === 'workspacePty.onData');
  assert.equal(data.length, 1);
  assert.match(data[0].payload.data, /row-199/);
  assert.ok(data[0].payload.data.length <= 64 * 1024);
});

// 11. powershell throws -> cmd.exe fallback attempted.
test('spawn falls back to cmd.exe when powershell.exe throws (win32 path)', async () => {
  const spawns = [];
  const service = new WorkspacePtyService({
    configService: { getToolsWorkspaceRoot: () => 'G:/fake-root' },
    sendBridgeEvent: () => {},
    ptyModuleLoader: () => ({
      spawn: (shell, args, opts) => {
        spawns.push({ shell, args });
        if (shell === 'powershell.exe') {
          throw new Error('powershell not found');
        }
        return createFakePty();
      },
    }),
    env: { PATH: 'C:/windows' },
    // node-pty is faked and nothing is detected, so the win32 bare-name chain runs
    // on every OS.
    platform: 'win32',
    detectShellProfiles: () => [],
  });
  const result = await service.spawn({ cols: 80, rows: 24 });
  assert.equal(result.ok, true);
  assert.equal(result.shell, 'cmd.exe');
  assert.equal(result.profileId, 'cmd');
  assert.equal(spawns.length, 2);
  assert.equal(spawns[0].shell, 'powershell.exe');
  // Owner pick O4 (row 82): PowerShell loads the user's profile; -NoLogo stays.
  assert.deepEqual(spawns[0].args, ['-NoLogo']);
  assert.equal(spawns[1].shell, 'cmd.exe');
});

// Bonus: both shells throw -> SPAWN_FAILED, WARN logged, no throw.
test('spawn returns SPAWN_FAILED when every shell candidate throws', async () => {
  const { service, logs } = createFixture({
    ptyModuleLoader: () => ({ spawn: () => { throw new Error('no shell'); } }),
  });
  const result = await service.spawn({ cols: 80, rows: 24 });
  assert.equal(result.ok, false);
  assert.equal(result.available, true);
  assert.equal(result.code, TERMINAL_ERROR_CODES.SPAWN_FAILED);
  const warn = logs.find((l) => l.level === 'WARN');
  assert.ok(warn, 'a WARN spawn-failure log was emitted');
});

// Row 224 Track 0: the terminal takes its environment from the exec-context resolver.
function recordingResolver(inner) {
  const calls = [];
  return {
    calls,
    resolve: (request) => {
      calls.push(request);
      return inner.resolve(request);
    },
  };
}

test('exec context: a root spawn resolves once for the root with purpose terminal, also for a sub-folder cwd', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-pty-ctx-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  fs.mkdirSync(path.join(base, 'src'));
  const execContext = recordingResolver(createExecContextResolver({ baseEnv: { PATH: 'C:/windows' } }));
  const { service, spawns } = createFixture({ root: base, execContext });
  const atRoot = await service.spawn({ cols: 80, rows: 24, slot: 1 });
  assert.equal(atRoot.ok, true);
  assert.deepEqual(execContext.calls, [{ root: base, purpose: 'terminal' }]);
  const inFolder = await service.spawn({ cols: 80, rows: 24, slot: 2, cwd: 'src' });
  assert.equal(inFolder.ok, true);
  assert.equal(execContext.calls.length, 2);
  assert.deepEqual(execContext.calls[1], { root: base, purpose: 'terminal' });
  assert.equal(spawns[1].opts.cwd, path.join(fs.realpathSync(base), 'src'));
});

test('exec context: a start-folder spawn resolves with a null root', async () => {
  const execContext = recordingResolver(createExecContextResolver({ baseEnv: { PATH: 'C:/windows' } }));
  const { service } = createFixture({ root: '', execContext, startFolder: () => ({ ok: true, folder: 'C:/Users/me/Downloads' }) });
  const result = await service.spawn({ cols: 80, rows: 24, place: 'start_folder' });
  assert.equal(result.ok, true);
  assert.deepEqual(execContext.calls, [{ root: null, purpose: 'terminal' }]);
});

test('exec context: the PTY receives the env object the resolver returned', async () => {
  const env = { PATH: 'C:/windows', FROM_RESOLVER: '1' };
  const execContext = { resolve: () => ({ env, wrapSpawn: (file, args) => ({ file, args }) }) };
  const { service, spawns } = createFixture({ execContext });
  assert.equal((await service.spawn({ cols: 80, rows: 24 })).ok, true);
  assert.equal(spawns[0].opts.env, env);
});

test('exec context: a root spawn gets the owner overlay, a start-folder spawn gets none', async () => {
  const overlay = { PROJECT_FLAG: 'on', API_TOKEN: 'owner-secret', JENNY_X: '1' };
  const getOverlay = (root) => (root ? { vars: overlay } : null);
  const execContext = createExecContextResolver({ baseEnv: { PATH: 'C:/windows' }, getOverlay });
  const { service, spawns } = createFixture({ execContext, startFolder: () => ({ ok: true, folder: 'C:/Users/me/Downloads' }) });
  assert.equal((await service.spawn({ cols: 80, rows: 24, slot: 1 })).ok, true);
  const rooted = spawns[0].opts.env;
  assert.equal(rooted.PROJECT_FLAG, 'on');
  assert.equal(rooted.API_TOKEN, 'owner-secret', 'the terminal is an owner purpose');
  assert.equal(rooted.JENNY_X, undefined);
  assert.equal((await service.spawn({ cols: 80, rows: 24, slot: 2, place: 'start_folder' })).ok, true);
  const rootless = spawns[1].opts.env;
  assert.equal(rootless.PROJECT_FLAG, undefined);
  assert.equal(rootless.API_TOKEN, undefined);
  assert.equal(rootless.JENNY_X, undefined);
  assert.equal(rootless.PATH, 'C:/windows');
});

test('exec context: wrapSpawn is applied to the shell while the result reports the candidate', async () => {
  const execContext = { resolve: () => ({ env: {}, wrapSpawn: () => ({ file: 'wrapper.exe', args: ['--inner', 'shell'] }) }) };
  const { service, spawns } = createFixture({ execContext });
  const result = await service.spawn({ cols: 80, rows: 24 });
  assert.equal(result.ok, true);
  assert.equal(spawns[0].shell, 'wrapper.exe');
  assert.deepEqual(spawns[0].args, ['--inner', 'shell']);
  assert.notEqual(result.shell, 'wrapper.exe');
  assert.ok(result.shell);
});

test('exec context: a reattach to an occupied slot does not resolve again', async () => {
  const execContext = recordingResolver(createExecContextResolver({ baseEnv: { PATH: 'C:/windows' } }));
  const { service } = createFixture({ execContext });
  assert.equal((await service.spawn({ cols: 80, rows: 24, slot: 2 })).alreadyRunning, false);
  assert.equal((await service.spawn({ cols: 80, rows: 24, slot: 2 })).alreadyRunning, true);
  assert.equal(execContext.calls.length, 1);
});

// Row 224 slice D2: the terminal in an open dev container.
test('exec context: in a dev container the CLI starts in the project and the shell is the container\'s', async () => {
  const wraps = [];
  const execContext = {
    resolve: () => ({
      location: 'devcontainer', env: { PATH: 'C:/windows' }, cwd: 'C:/project',
      wrapSpawn: (file, args, options) => { wraps.push({ file, args, options }); return { file: 'node.exe', args: ['cli.js', 'exec', file, ...args] }; },
    }),
  };
  const { service, spawns } = createFixture({ execContext });
  const result = await service.spawn({ cols: 80, rows: 24 });
  assert.equal(result.ok, true);
  assert.equal(wraps.length, 1);
  assert.equal(wraps[0].file, 'sh');
  assert.match(wraps[0].args[1], /exec bash -l; else exec sh -l/);
  assert.equal(wraps[0].options.term, true);
  assert.ok(wraps[0].options.cwd, 'the folder on this PC goes to the wrapper, which maps it');
  assert.equal(spawns[0].shell, 'node.exe');
  assert.equal(spawns[0].opts.cwd, 'C:/project');
  assert.equal(result.shell, 'sh');
});

// A shell that cannot start says why in plain words: the tab prints this line.
const failingLoader = (message) => () => ({ spawn: () => { throw new Error(message); } });

test('spawn failure names a missing start folder instead of the system error code', async () => {
  const root = path.join(os.tmpdir(), 'jenny-pty-no-such-folder-7f3a');
  const { service } = createFixture({ root, ptyModuleLoader: failingLoader('Cannot create process, error code: 267') });
  const result = await service.spawn({ cols: 80, rows: 24 });
  assert.equal(result.code, TERMINAL_ERROR_CODES.SPAWN_FAILED);
  assert.equal(result.message, `The start folder is missing: ${root}`);
});

test('spawn failure in a folder that exists: error 267 names the folder, another cause keeps its reason', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-pty-267-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const refused = createFixture({ root, ptyModuleLoader: failingLoader('Cannot create process, error code: 267') });
  assert.equal((await refused.service.spawn({ cols: 80, rows: 24 })).message, `The shell cannot start in this folder: ${root}`);
  const other = createFixture({ root, ptyModuleLoader: failingLoader('no shell') });
  assert.equal((await other.service.spawn({ cols: 80, rows: 24 })).message, 'Could not start the terminal shell: no shell');
});
