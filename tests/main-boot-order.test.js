'use strict';

// Row 62 Wave B main-process boot order, observed by running the real main.js
// in a child process against a recording Electron stub (helpers/main-boot-probe.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { createTrackedTempDir, cleanupTrackedResources } = require('./helpers/resource-cleanup');

const ROOT = path.resolve(__dirname, '..');
const PROBE = path.join(__dirname, 'helpers', 'main-boot-probe.js');
const { runAtNavigationCommit } = require('../services/main/navigation-commit-gate');

test.afterEach(cleanupTrackedResources);

function runProbe(mode, { env = {}, tombstone = null, shellConfig = null, nodeArgs = [], userDataDir = createTrackedTempDir(`jenny-main-boot-${mode}-`) } = {}) {
  if (tombstone) fs.writeFileSync(path.join(userDataDir, 'profile-moved.json'), tombstone);
  if (shellConfig) fs.writeFileSync(path.join(userDataDir, 'shell-config.json'), JSON.stringify(shellConfig));
  const result = spawnSync(process.execPath, [...nodeArgs, PROBE, mode, userDataDir], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 90_000,
    windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '', JENNY_USER_DATA_DIR: '', JENNY_PROFILE_DIR: '', JENNY_AGENT_DEV: '', ...env },
  });
  const lines = String(result.stdout || '').trim().split(/\r?\n/).filter((line) => line.startsWith('{"events"'));
  assert.equal(lines.length, 1, `probe printed no report (status ${result.status}): ${String(result.stderr).slice(-800)}`);
  return JSON.parse(lines[0]);
}

// A preload for the probe's child process that records what the real main.js does, in order: each module it requires
// itself, the moment it builds a BrowserWindow, and each compile-cache request (the request is refused with an error,
// as a runtime that cannot write the cache would, so the primary run also proves a failed cache never blocks launch).
const RECORD_PRELOAD = `'use strict';
const Module = require('node:module');
const fs = require('node:fs');
const note = (line) => fs.appendFileSync(process.env.JENNY_BOOT_RECORD, line + '\\n');
const load = Module._load;
Module._load = function recordLoad(request, parent) {
  if (parent && parent.filename === process.env.JENNY_BOOT_MAIN && request !== 'electron') note('require ' + request);
  return load.apply(this, arguments);
};
Module.enableCompileCache = (dir) => { note('compile-cache ' + dir); throw new Error('cache refused'); };
const moduleRequire = Module.prototype.require;
Module.prototype.require = function recordRequire(id) {
  const loaded = moduleRequire.apply(this, arguments);
  if (id !== 'electron') return loaded;
  return new Proxy(loaded, {
    get(target, key) {
      const value = target[key];
      return key === 'BrowserWindow' ? new Proxy(value, { construct(fn, args) { note('window'); return Reflect.construct(fn, args); } }) : value;
    },
  });
};
`;

// One recorded run per mode serves every case below that reads it.
const recordedRuns = new Map();
function recordedRun(mode) {
  if (recordedRuns.has(mode)) return recordedRuns.get(mode);
  const dir = createTrackedTempDir(`jenny-main-boot-record-${mode}-`);
  const preload = path.join(dir, 'record-preload.js');
  const logFile = path.join(dir, 'record.log');
  const userDataDir = path.join(dir, 'userData');
  fs.mkdirSync(userDataDir);
  fs.writeFileSync(preload, RECORD_PRELOAD);
  const report = runProbe(mode, { nodeArgs: ['--require', preload], userDataDir, env: { JENNY_BOOT_RECORD: logFile, JENNY_BOOT_MAIN: path.join(ROOT, 'main.js') } });
  const record = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean) : [];
  const run = { report, record, userDataDir };
  recordedRuns.set(mode, run);
  return run;
}

test('a second launch locks and exits before main.js loads its module graph', () => {
  const { report } = recordedRun('second');
  assert.deepEqual(report.events, ['lock', 'quit']);
  assert.equal(report.exitCode, 0);
  assert.equal(report.fellThrough, undefined);
  assert.ok(report.modulesLoaded < 40, `second launch loaded ${report.modulesLoaded} modules before exiting`);
});

test('the window is created before backend construction and every IPC handler registers in the navigation-commit tick', () => {
  const { report } = recordedRun('primary');
  const { events } = report;
  assert.equal(report.syncEndReached, true);
  assert.deepEqual(events.slice(0, 2), ['lock', 'when-ready']);
  const windowAt = events.indexOf('window');
  assert.ok(windowAt > 0, 'the main window must be created before main-sync-init-end');
  const commitAt = events.indexOf('commit');
  assert.ok(commitAt > windowAt, 'the backend block waits for the page to commit');
  const handlesAtCommit = events.slice(commitAt).filter((event) => event === 'handle').length;
  assert.ok(handlesAtCommit > 100, `main IPC handlers register when the page commits (saw ${handlesAtCommit})`);
  assert.ok(!events.includes('handle-outside-commit'), 'no IPC handler may register outside the commit tick');
  const guardAt = events.indexOf('exit-guard-attached');
  assert.ok(guardAt > events.lastIndexOf('handle'), 'the exit guard attaches once its handlers exist');
});

test('the commit gate runs its block once, inside the first of commit, failed load, destroyed window or the cap', async () => {
  const { EventEmitter } = require('node:events');
  for (const [eventName, reason] of [['did-navigate', 'commit'], ['did-fail-load', 'load-failed'], ['destroyed', 'destroyed']]) {
    const webContents = new EventEmitter();
    const ran = [];
    const pending = runAtNavigationCommit(webContents, (why) => ran.push(why), { capMs: 60_000, setTimer: () => 7, clearTimer: (id) => ran.push(`cleared:${id}`) });
    assert.deepEqual(ran, [], 'nothing runs before the page commits');
    webContents.emit(eventName);
    const ranDuringEmit = ran.includes(reason);
    webContents.emit('did-navigate');
    assert.equal(ranDuringEmit, true, 'the block runs inside the notification, not a turn later');
    assert.deepEqual(ran, ['cleared:7', reason]);
    assert.equal(await pending, reason);
    assert.equal(webContents.eventNames().length, 0, 'no listener is left on the window');
  }
  let capCallback = null;
  const capped = [];
  const pending = runAtNavigationCommit(new EventEmitter(), (why) => capped.push(why), { setTimer: (fn) => { capCallback = fn; return 1; }, clearTimer: () => {} });
  capCallback();
  assert.deepEqual(capped, ['cap']);
  assert.equal(await pending, 'cap');
  assert.equal(await runAtNavigationCommit(null, (why) => capped.push(why)), 'no-window');
  await assert.rejects(runAtNavigationCommit(null, () => { throw new Error('backend build failed'); }), /backend build failed/);
});

test('a failed unpackaged preload check shows why and exits before Electron is ready', () => {
  const report = runProbe('preload-fail');
  assert.equal(report.exitCode, 1);
  assert.ok(!report.events.includes('when-ready'));
  assert.ok(report.events.some((event) => event.startsWith('error-box:') && event.includes('probe build failed')));
});

test('a moved profile or an invalid JENNY_PROFILE_DIR shows why and exits before the lock (row 216)', () => {
  const moved = runProbe('profile', { tombstone: JSON.stringify({ movedTo: 'G:\\Jenny\\profile' }) });
  assert.equal(moved.exitCode, 1);
  assert.ok(!moved.events.includes('lock'), 'a blocked launch never takes the single-instance lock');
  assert.ok(moved.events.some((event) => event.startsWith('error-box:') && event.includes('G:\\Jenny\\profile')));
  assert.ok(moved.modulesLoaded < 40, `blocked launch loaded ${moved.modulesLoaded} modules`);

  const missing = path.join(ROOT, 'no-such-profile-dir-row-216');
  const invalid = runProbe('profile', { env: { JENNY_PROFILE_DIR: missing } });
  assert.equal(invalid.exitCode, 1);
  assert.ok(!invalid.events.includes('lock'));
  assert.ok(invalid.events.some((event) => event.startsWith('error-box:') && event.includes('does not exist')));
  assert.ok(!invalid.events.some((event) => event.startsWith('set-path:')), 'never falls back to another profile');
});

test('a valid JENNY_PROFILE_DIR becomes userData before the lock; JENNY_USER_DATA_DIR still wins (row 216)', () => {
  const profile = createTrackedTempDir('jenny-main-boot-profile-');
  const report = runProbe('profile', { env: { JENNY_PROFILE_DIR: profile } });
  assert.deepEqual(report.events, [`set-path:userData:${path.resolve(profile)}`, 'lock', 'quit']);
  const override = createTrackedTempDir('jenny-main-boot-override-');
  const both = runProbe('profile', { env: { JENNY_PROFILE_DIR: profile, JENNY_USER_DATA_DIR: override } });
  assert.deepEqual(both.events, [`set-path:userData:${path.resolve(override)}`, 'lock', 'quit']);
});

test('an unusable storage.modelsFolder shows why and exits before the lock; a usable or missing one starts (row 216)', () => {
  const file = path.join(createTrackedTempDir('jenny-main-boot-models-file-'), 'not-a-folder.txt');
  fs.writeFileSync(file, 'x');
  const blocked = runProbe('profile', { shellConfig: { storage: { modelsFolder: file } } });
  assert.equal(blocked.exitCode, 1);
  assert.ok(!blocked.events.includes('lock'), 'a blocked launch never takes the single-instance lock');
  assert.ok(blocked.events.some((event) => event.startsWith('error-box:') && event.includes('models folder') && event.includes(file)));
  assert.ok(blocked.modulesLoaded < 40, `blocked launch loaded ${blocked.modulesLoaded} modules`);
  const usable = runProbe('profile', { shellConfig: { storage: { modelsFolder: createTrackedTempDir('jenny-main-boot-models-') } } });
  assert.deepEqual(usable.events, ['lock', 'quit']);
  const missing = path.join(createTrackedTempDir('jenny-main-boot-models-parent-'), 'not-yet');
  assert.deepEqual(runProbe('profile', { shellConfig: { storage: { modelsFolder: missing } } }).events, ['lock', 'quit']);
});

test('a second launch requires only the gate modules, never the module graph, and asks for no compile cache', () => {
  const { record } = recordedRun('second');
  assert.deepEqual(record, [
    'require ./services/main/profile-location',
    'require ./services/main/storage-roots',
    'require ./services/main/main-boot-gate',
    'require ./services/main/packaged-smoke',
  ]);
});

test('main.js loads backend wiring, IPC registration and runtime shutdown only after the window exists', () => {
  const { record } = recordedRun('primary');
  const windowAt = record.indexOf('window');
  assert.ok(windowAt > 0, 'the primary run builds the window');
  for (const name of ['backend-service-wiring', 'ipc-handler-registration', 'runtime-shutdown']) {
    const at = record.indexOf(`require ./services/main/${name}`);
    assert.ok(at === -1 || at > windowAt, `${name} must not be required before the window exists`);
  }
  for (const name of ['backend-service-wiring', 'ipc-handler-registration']) {
    assert.ok(record.indexOf(`require ./services/main/${name}`) > windowAt, `${name} is still required, lazily, once the window exists`);
  }
  // source-text: the probe run ends before shutdown, so only main.js's text shows this module is still loaded at all.
  assert.ok(fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8').includes("require('./services/main/runtime-shutdown')"), 'runtime-shutdown is still required lazily');
});

test('main.js enables the compile cache under userData after the boot gate, before the module graph, and survives a refused request', () => {
  const { record, userDataDir, report } = recordedRun('primary');
  const cacheLines = record.filter((line) => line.startsWith('compile-cache '));
  assert.deepEqual(cacheLines, [`compile-cache ${path.join(userDataDir, 'compile-cache')}`]);
  const cacheAt = record.indexOf(cacheLines[0]);
  const gateAt = record.indexOf('require ./services/main/main-boot-gate');
  const graphAt = record.indexOf('require ./services/apply-single-instance');
  assert.ok(gateAt > 0 && gateAt < cacheAt && cacheAt < graphAt, 'compile cache sits between the gate and the module graph');
  assert.equal(report.syncEndReached, true, 'a refused compile cache never blocks launch');
});

test('main.js times module loading from the boot gate to bootstrap-ready and counts startupMs from its first line', () => {
  // source-text: the probe stops at main-sync-init-end, before the app.bootstrap_ready log and startupMs are computed, so these anchors cannot be observed by running main.js
  const source = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  const order = [
    'const mainBootMode = resolveMainBootMode(',
    "require('./services/main/boot-load-timer').installBootLoadTimer({ enabled: mainBootMode === MAIN_BOOT_MODES.PRIMARY",
    "require('./services/apply-single-instance')",
    "bootLoadTimer.mark('pre_window')",
    "bootLoadTimer.mark('post_window');\n          createWindow();",
    "log('INFO', 'app.bootstrap_ready', { startupMs: getStartupElapsedMs(), moduleLoad: bootLoadTimer.finish(), spans: postWindowSpans })",
  ].map((text) => source.replace(/\r\n/g, '\n').indexOf(text));
  assert.ok(order.every((at) => at > 0), `a timer anchor is missing from main.js: ${order}`);
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'the timer anchors are out of order');
  assert.match(source, /^const mainModuleEntryAt = Date\.now\(\);/);
  assert.match(source, /const getStartupElapsedMs = \(\) => Math\.max\(Date\.now\(\) - mainModuleEntryAt, 0\);/);
});
