// new-test-file: tests/skills-service.test.js is already past 600 lines; this file owns the lazy first scan and the debounced fs.watch change detection.
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');

const { ShellConfigService } = require('../services/shell-config-service');
const { SkillsService } = require('../services/skills-service');
const { cleanupTrackedResources, trackDirectory } = require('./helpers/resource-cleanup');

test.afterEach(async () => {
  await cleanupTrackedResources();
});

function writeSkill(rootPath, skillDirName, content) {
  const skillDir = path.join(rootPath, skillDirName);
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), content, 'utf8');
}

// An fs stand-in that counts every directory read the scanner makes.
function createCountingFs() {
  const counts = { exists: 0, stat: 0, opendir: 0 };
  const walked = [];
  const impl = {
    existsSync: (targetPath) => { counts.exists += 1; return fs.existsSync(targetPath); },
    statSync: (targetPath) => { counts.stat += 1; return fs.statSync(targetPath); },
    opendirSync: (targetPath) => { counts.opendir += 1; walked.push(targetPath); return fs.opendirSync(targetPath); },
    readdirSync: (...args) => { counts.opendir += 1; return fs.readdirSync(...args); },
    readFileSync: (...args) => fs.readFileSync(...args),
    watch: (...args) => fs.watch(...args),
  };
  return { counts, impl, walked };
}

function makeFixture(prefix) {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  trackDirectory(userDataPath);
  const userRoot = path.join(userDataPath, '.companion', 'skills');
  const bundledRoot = path.join(userDataPath, 'bundled-skills');
  fs.mkdirSync(userRoot, { recursive: true });
  writeSkill(bundledRoot, 'shipped', '---\nname: Shipped\n---\nBody');
  writeSkill(userRoot, 'mine', '---\nname: Mine\n---\nBody');
  const configService = new ShellConfigService({ userDataPath });
  configService.updateSkillsSettings({ bundledEnabled: true, userEnabled: true });
  return { userDataPath, userRoot, bundledRoot, configService };
}

test('the constructor performs no disk scan and getSidecarConfig stays scan-free', () => {
  const { userDataPath, bundledRoot, configService } = makeFixture('jenny-skills-lazy-ctor-');
  const { counts, impl } = createCountingFs();

  const service = new SkillsService({
    configService,
    bundledRoot,
    homedir: () => userDataPath,
    featureEnabled: true,
    watchIntervalMs: 60_000,
    fsImpl: impl,
  });
  try {
    assert.deepEqual(counts, { exists: 0, stat: 0, opendir: 0 }, 'construction touches no skill folder');
    const config = service.getSidecarConfig();
    assert.equal(config.skills_user_enabled, true);
    assert.deepEqual(counts, { exists: 0, stat: 0, opendir: 0 }, 'getSidecarConfig reads settings only');
  } finally {
    service.dispose();
  }
});

test('the first getState scans once and later reads reuse the walk results', () => {
  const { userDataPath, bundledRoot, configService } = makeFixture('jenny-skills-lazy-first-');
  const { impl, walked } = createCountingFs();
  const service = new SkillsService({
    configService,
    bundledRoot,
    homedir: () => userDataPath,
    featureEnabled: true,
    watchIntervalMs: 0,
    fsImpl: impl,
  });

  const first = service.getState();
  assert.deepEqual(first.entries.map((entry) => entry.name).sort(), ['Mine', 'Shipped']);
  assert.equal(walked.filter((target) => target.startsWith(bundledRoot)).length, 2, 'the first getState walked the bundle once');
  assert.ok(walked.some((target) => target.startsWith(path.join(userDataPath, '.companion'))));

  // A second read re-walks only the live (user) folder; the bundled tree stays memoized.
  walked.length = 0;
  service.getState();
  assert.deepEqual(walked.filter((target) => target.startsWith(bundledRoot)), []);
  service.dispose();
});

function createFakeWatch({ throwFor = () => false } = {}) {
  const handles = [];
  const watch = (root, options, listener) => {
    if (throwFor(root)) throw Object.assign(new Error('watch unavailable'), { code: 'ENOENT' });
    const handle = Object.assign(new EventEmitter(), { root, options, listener, closed: false });
    handle.close = () => { handle.closed = true; };
    handles.push(handle);
    return handle;
  };
  return { watch, handles };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeWatchedService(fixture, extra = {}) {
  const service = new SkillsService({
    configService: fixture.configService,
    bundledRoot: fixture.bundledRoot,
    homedir: () => fixture.userDataPath,
    featureEnabled: true,
    watchIntervalMs: 60_000,
    watchDebounceMs: 15,
    ...extra,
  });
  const changes = [];
  service.on('changed', (state, context) => changes.push({ state, reason: context?.reason }));
  return { service, changes };
}

test('a burst of file events under a watched root produces one debounced refresh', async () => {
  const fixture = makeFixture('jenny-skills-watch-debounce-');
  const fake = createFakeWatch();
  const { service, changes } = makeWatchedService(fixture, { watchImpl: fake.watch });
  try {
    service.getState();
    assert.deepEqual(fake.handles.map((handle) => handle.root), [fixture.userRoot], 'only the user root is watched, never the bundle');
    assert.equal(fake.handles[0].options.recursive, true);
    assert.equal(fake.handles[0].options.persistent, false);

    writeSkill(fixture.userRoot, 'added', '---\nname: Added\n---\nBody');
    for (let i = 0; i < 5; i += 1) fake.handles[0].listener('change', 'added/SKILL.md');
    await wait(80);

    assert.deepEqual(changes.map((change) => change.reason), ['skills_files_changed']);
    assert.deepEqual(changes[0].state.entries.map((entry) => entry.name).sort(), ['Added', 'Mine', 'Shipped']);

    fake.handles[0].listener('change', 'mine/SKILL.md');
    await wait(80);
    assert.equal(changes.length, 1, 'an event that changed nothing emits no refresh');
  } finally {
    service.dispose();
  }
});

test('dispose closes every watcher, the debounce and the fallback timer', async () => {
  const fixture = makeFixture('jenny-skills-watch-dispose-');
  fixture.configService.updateSkillsSettings({ projectEnabled: true });
  const workspaceRoot = path.join(fixture.userDataPath, 'workspace');
  fs.mkdirSync(path.join(workspaceRoot, '.jenny', 'skills'), { recursive: true });
  fixture.configService.setToolsWorkspaceRoot(workspaceRoot);
  const fake = createFakeWatch();
  const { service, changes } = makeWatchedService(fixture, { watchImpl: fake.watch });

  service.getState();
  assert.equal(fake.handles.length, 2, 'user and project roots');
  fake.handles[0].listener('change', 'x');
  assert.equal(service._watcher.snapshot().debouncing, true);

  service.dispose();
  assert.ok(fake.handles.every((handle) => handle.closed), 'every watcher is closed');
  assert.deepEqual(service._watcher.snapshot(), { watched: [], unwatched: [], debouncing: false, fallbackActive: false });
  await wait(60);
  assert.deepEqual(changes, [], 'the cancelled debounce never fires');
  service.getState();
  assert.equal(fake.handles.length, 2, 'a disposed service never rebinds');
});

test('the project watcher follows the workspace root', () => {
  const fixture = makeFixture('jenny-skills-watch-rebind-');
  fixture.configService.updateSkillsSettings({ projectEnabled: true, userEnabled: false });
  const first = path.join(fixture.userDataPath, 'first');
  const second = path.join(fixture.userDataPath, 'second');
  for (const root of [first, second]) fs.mkdirSync(path.join(root, '.jenny', 'skills'), { recursive: true });
  fixture.configService.setToolsWorkspaceRoot(first);
  const fake = createFakeWatch();
  const { service } = makeWatchedService(fixture, { watchImpl: fake.watch });
  try {
    service.getState();
    assert.deepEqual(service._watcher.snapshot().watched, [path.join(first, '.jenny', 'skills')]);

    fixture.configService.setToolsWorkspaceRoot(second);
    service._handleConfigChanged({}, { reason: 'workspace_root_transaction_applied' });
    assert.deepEqual(service._watcher.snapshot().watched, [path.join(second, '.jenny', 'skills')]);
    assert.equal(fake.handles[0].closed, true, 'the old root watcher is closed');
  } finally {
    service.dispose();
  }
});

test('a throwing fs.watch falls back to the slow timer, which still finds changes', async () => {
  const fixture = makeFixture('jenny-skills-watch-throws-');
  const fake = createFakeWatch({ throwFor: () => true });
  const { service, changes } = makeWatchedService(fixture, { watchImpl: fake.watch, watchIntervalMs: 25 });
  try {
    service.getState();
    const snapshot = service._watcher.snapshot();
    assert.deepEqual(snapshot.watched, []);
    assert.deepEqual(snapshot.unwatched, [fixture.userRoot]);
    assert.equal(snapshot.fallbackActive, true);

    writeSkill(fixture.userRoot, 'late', '---\nname: Late\n---\nBody');
    await wait(120);
    assert.deepEqual(changes.map((change) => change.reason), ['skills_files_changed']);
    assert.ok(changes[0].state.entries.some((entry) => entry.name === 'Late'));
  } finally {
    service.dispose();
  }
});

test('a watcher error moves the root to the fallback timer and a later retry rebinds it', async () => {
  const fixture = makeFixture('jenny-skills-watch-error-');
  const fake = createFakeWatch();
  const { service } = makeWatchedService(fixture, { watchImpl: fake.watch, watchIntervalMs: 25 });
  try {
    service.getState();
    assert.equal(fake.handles.length, 1);
    fake.handles[0].emit('error', Object.assign(new Error('EPERM'), { code: 'EPERM' }));
    assert.equal(fake.handles[0].closed, true);
    assert.deepEqual(service._watcher.snapshot().unwatched, [fixture.userRoot]);
    assert.equal(service._watcher.snapshot().fallbackActive, true);

    await wait(120);
    assert.equal(fake.handles.length, 2, 'the fallback tick bound a fresh watcher');
    assert.deepEqual(service._watcher.snapshot().watched, [fixture.userRoot]);
    assert.equal(service._watcher.snapshot().fallbackActive, false, 'no timer once every root is watched');
  } finally {
    service.dispose();
  }
});

test('a missing skill folder waits on the fallback timer and is watched once it exists', async () => {
  const fixture = makeFixture('jenny-skills-watch-missing-');
  fs.rmSync(fixture.userRoot, { recursive: true, force: true });
  const fake = createFakeWatch();
  const { service, changes } = makeWatchedService(fixture, { watchImpl: fake.watch, watchIntervalMs: 25 });
  try {
    service.getState();
    assert.equal(fake.handles.length, 0, 'no watch is attempted on a folder the scan did not find');
    assert.equal(service._watcher.snapshot().fallbackActive, true);

    writeSkill(fixture.userRoot, 'fresh', '---\nname: Fresh\n---\nBody');
    await wait(120);
    assert.equal(changes.length >= 1, true, 'the new folder is noticed');
    assert.deepEqual(service._watcher.snapshot().watched, [fixture.userRoot]);
  } finally {
    service.dispose();
  }
});

test('a watchIntervalMs of 0 turns every watcher off', () => {
  const fixture = makeFixture('jenny-skills-watch-off-');
  const fake = createFakeWatch();
  const { service } = makeWatchedService(fixture, { watchImpl: fake.watch, watchIntervalMs: 0 });
  service.getState();
  assert.equal(fake.handles.length, 0);
  service.dispose();
});

test('setFeatureEnabled with an unchanged flag does not trigger the first scan', () => {
  const fixture = makeFixture('jenny-skills-watch-boot-flag-');
  const { counts, impl } = createCountingFs();
  const { service } = makeWatchedService(fixture, { fsImpl: impl, watchImpl: createFakeWatch().watch });
  try {
    assert.equal(service.setFeatureEnabled(true), null);
    assert.deepEqual(counts, { exists: 0, stat: 0, opendir: 0 });
    service.getState();
    assert.ok(service.setFeatureEnabled(true).entries.length > 0, 'once scanned it returns the state as before');
  } finally {
    service.dispose();
  }
});
