'use strict';

// Row 216 step 1.1: where the main process keeps its profile.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTrackedTempDir, cleanupTrackedResources } = require('./helpers/resource-cleanup');
const {
  TOMBSTONE_NAME,
  applyProfileLocation,
  isAgentMode,
  profileDirProblem,
  resolveProfileLocation,
} = require('../services/main/profile-location');

test.afterEach(cleanupTrackedResources);

function writeTombstone(dir, body) {
  fs.writeFileSync(path.join(dir, TOMBSTONE_NAME), body);
}

test('JENNY_USER_DATA_DIR wins over agent mode, the profile variable and a tombstone', () => {
  const defaults = createTrackedTempDir('jenny-profile-default-');
  const profile = createTrackedTempDir('jenny-profile-real-');
  writeTombstone(defaults, JSON.stringify({ movedTo: profile }));
  const location = resolveProfileLocation({
    env: { JENNY_USER_DATA_DIR: ' C:\\agent\\profile ', JENNY_AGENT_DEV: '1', JENNY_PROFILE_DIR: profile },
    defaultUserDataDir: defaults,
  });
  assert.equal(location.kind, 'user-data-override');
  assert.equal(location.dir, path.resolve('C:\\agent\\profile'));
});

test('agent mode ignores the profile variable and the tombstone, for every launcher truthy value', () => {
  const defaults = createTrackedTempDir('jenny-profile-default-');
  writeTombstone(defaults, JSON.stringify({ movedTo: 'G:\\Jenny\\profile' }));
  for (const value of ['1', 'true', 'TRUE', 'yes', 'on', ' On ']) {
    assert.equal(isAgentMode({ JENNY_AGENT_DEV: value }), true, value);
    const location = resolveProfileLocation({
      env: { JENNY_AGENT_DEV: value, JENNY_PROFILE_DIR: 'Z:\\missing' },
      defaultUserDataDir: defaults,
    });
    assert.equal(location.kind, 'agent-default', value);
  }
  for (const value of ['', '0', 'false', 'off', 'no']) {
    assert.equal(isAgentMode({ JENNY_AGENT_DEV: value }), false, value);
  }
});

test('a valid JENNY_PROFILE_DIR is used and wins over a tombstone', () => {
  const defaults = createTrackedTempDir('jenny-profile-default-');
  const profile = createTrackedTempDir('jenny-profile-real-');
  writeTombstone(defaults, JSON.stringify({ movedTo: 'elsewhere' }));
  const location = resolveProfileLocation({ env: { JENNY_PROFILE_DIR: profile }, defaultUserDataDir: defaults });
  assert.deepEqual(location, { kind: 'profile', dir: path.resolve(profile) });
});

test('each invalid JENNY_PROFILE_DIR is refused with its reason, never falling back', (t) => {
  const base = createTrackedTempDir('jenny-profile-invalid-');
  const file = path.join(base, 'a-file');
  fs.writeFileSync(file, 'x');
  const target = path.join(base, 'target');
  fs.mkdirSync(target);
  const cases = [
    ['relative\\profile', /not a folder on a local drive/],
    ['\\\\server\\share\\profile', /not a folder on a local drive/],
    [path.join(base, 'missing'), /does not exist/],
    [file, /is not a folder/],
  ];
  if (process.platform === 'win32') {
    const junction = path.join(base, 'junction');
    fs.symlinkSync(target, junction, 'junction');
    cases.push([junction, /is a link/]);
    const parentJunction = path.join(base, 'parent-link');
    fs.symlinkSync(base, parentJunction, 'junction');
    cases.push([path.join(parentJunction, 'target'), /points elsewhere/]);
  } else {
    t.diagnostic('junction cases run on Windows only');
  }
  for (const [dir, reason] of cases) {
    const location = resolveProfileLocation({ env: { JENNY_PROFILE_DIR: dir }, platform: process.platform, defaultUserDataDir: '' });
    assert.equal(location.kind, 'profile-invalid', dir);
    assert.match(location.reason, reason, dir);
    assert.match(profileDirProblem(dir), reason, dir);
  }
});

test('a tombstone without the variable blocks; a malformed or oversized one still names no location', () => {
  const defaults = createTrackedTempDir('jenny-profile-default-');
  assert.deepEqual(resolveProfileLocation({ env: {}, defaultUserDataDir: defaults }), { kind: 'default' });
  writeTombstone(defaults, JSON.stringify({ movedTo: 'G:\\Jenny\\profile', movedAt: '2026-12-06T00:00:00Z' }));
  assert.deepEqual(resolveProfileLocation({ env: {}, defaultUserDataDir: defaults }), { kind: 'profile-moved', movedTo: 'G:\\Jenny\\profile' });
  for (const body of ['{not json', JSON.stringify({ movedTo: 42 }), JSON.stringify({ movedTo: 'x', pad: 'y'.repeat(5000) })]) {
    writeTombstone(defaults, body);
    assert.deepEqual(resolveProfileLocation({ env: {}, defaultUserDataDir: defaults }), { kind: 'profile-moved', movedTo: null });
  }
});

function fakeElectron(defaultUserDataDir) {
  const calls = [];
  return {
    calls,
    app: {
      getPath: () => defaultUserDataDir,
      setPath: (name, value) => calls.push(['setPath', name, value]),
      exit: (code) => calls.push(['exit', code]),
    },
    dialog: { showErrorBox: (title, message) => calls.push(['error-box', title, message]) },
  };
}

test('applyProfileLocation sets userData for a valid profile and leaves the default alone', () => {
  const defaults = createTrackedTempDir('jenny-profile-default-');
  const profile = createTrackedTempDir('jenny-profile-real-');
  const valid = fakeElectron(defaults);
  const applied = applyProfileLocation({ ...valid, env: { JENNY_PROFILE_DIR: profile }, autoStart: () => true });
  assert.equal(applied.blocked, false);
  assert.deepEqual(valid.calls, [['setPath', 'userData', path.resolve(profile)]]);
  const plain = fakeElectron(defaults);
  assert.equal(applyProfileLocation({ ...plain, env: {}, autoStart: () => true }).blocked, false);
  assert.deepEqual(plain.calls, []);
});

test('a blocked real launch shows why and exits 1; a plain require is only told', () => {
  const defaults = createTrackedTempDir('jenny-profile-default-');
  writeTombstone(defaults, JSON.stringify({ movedTo: 'G:\\Jenny\\profile' }));
  const launch = fakeElectron(defaults);
  assert.equal(applyProfileLocation({ ...launch, env: {}, autoStart: () => true }).blocked, true);
  assert.equal(launch.calls.length, 2);
  assert.equal(launch.calls[0][0], 'error-box');
  assert.match(launch.calls[0][2], /G:\\Jenny\\profile/);
  assert.deepEqual(launch.calls[1], ['exit', 1]);

  const invalid = fakeElectron(defaults);
  applyProfileLocation({ ...invalid, env: { JENNY_PROFILE_DIR: path.join(defaults, 'gone') }, autoStart: () => true });
  assert.match(invalid.calls[0][2], /does not exist/);
  assert.ok(!invalid.calls.some((call) => call[0] === 'setPath'), 'never falls back to another profile');

  const inert = fakeElectron(defaults);
  assert.equal(applyProfileLocation({ ...inert, env: {}, autoStart: () => false }).blocked, true);
  assert.deepEqual(inert.calls, []);
});

// Here rather than in tests/run-node-tests-safe.test.js, which sits at the 600-line cap.
test('safe-runner test children never inherit JENNY_PROFILE_DIR', () => {
  const { buildChildEnv } = require('../scripts/run-node-tests-safe');
  const saved = process.env.JENNY_PROFILE_DIR;
  process.env.JENNY_PROFILE_DIR = 'G:/Jenny/profile';
  try {
    assert.equal('JENNY_PROFILE_DIR' in buildChildEnv(), false);
  } finally {
    if (saved === undefined) delete process.env.JENNY_PROFILE_DIR;
    else process.env.JENNY_PROFILE_DIR = saved;
  }
});

test('resolveOwnerProfileDir: user-data override, profile variable, tombstone, then the default', () => {
  const { resolveOwnerProfileDir } = require('../services/main/profile-location');
  const appData = createTrackedTempDir('jenny-profile-appdata-');
  const legacy = path.join(appData, 'jenny');
  const env = { APPDATA: appData };
  assert.equal(resolveOwnerProfileDir({ env, platform: 'win32' }), legacy);
  fs.mkdirSync(legacy);
  writeTombstone(legacy, JSON.stringify({ movedTo: path.join(appData, 'moved') }));
  assert.equal(resolveOwnerProfileDir({ env, platform: 'win32' }), path.join(appData, 'moved'));
  writeTombstone(legacy, '{broken');
  assert.equal(resolveOwnerProfileDir({ env, platform: 'win32' }), legacy, 'a malformed tombstone names no folder');
  assert.equal(resolveOwnerProfileDir({ env: { ...env, JENNY_PROFILE_DIR: path.join(appData, 'p') }, platform: 'win32' }), path.join(appData, 'p'));
  assert.equal(resolveOwnerProfileDir({ env: { ...env, JENNY_PROFILE_DIR: path.join(appData, 'p'), JENNY_USER_DATA_DIR: path.join(appData, 'u') }, platform: 'win32' }), path.join(appData, 'u'));
});
