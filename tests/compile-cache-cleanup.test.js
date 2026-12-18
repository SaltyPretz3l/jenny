'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  CACHE_DIR_NAME,
  cleanupObsoleteCompileCache,
  isCurrentVersionFolder,
} = require('../services/main/compile-cache-cleanup');

test('isCurrentVersionFolder matches exact and arch-hashed current version folders only', () => {
  assert.equal(isCurrentVersionFolder('v24.19.0', 'v24.19.0'), true);
  assert.equal(isCurrentVersionFolder('v24.19.0-x64-9ac5647c', 'v24.19.0'), true);
  assert.equal(isCurrentVersionFolder('v24.18.0', 'v24.19.0'), false);
  assert.equal(isCurrentVersionFolder('v24.19.10-x64-abcd1234', 'v24.19.1'), false);
});

test('cleanupObsoleteCompileCache removes obsolete version directories while preserving current and unknown entries', async (t) => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-cc-clean-'));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  const cacheRoot = path.join(userData, CACHE_DIR_NAME);
  fs.mkdirSync(path.join(cacheRoot, 'v24.18.0'), { recursive: true });
  fs.writeFileSync(path.join(cacheRoot, 'v24.18.0', 'entry.bin'), 'old');
  fs.mkdirSync(path.join(cacheRoot, 'v22.23.1-x64-deadbeef'), { recursive: true });
  fs.writeFileSync(path.join(cacheRoot, 'v22.23.1-x64-deadbeef', 'entry.bin'), 'old2');
  fs.mkdirSync(path.join(cacheRoot, 'v24.19.0-x64-1234abcd'), { recursive: true });
  fs.writeFileSync(path.join(cacheRoot, 'v24.19.0-x64-1234abcd', 'keep.bin'), 'cur');
  fs.mkdirSync(path.join(cacheRoot, 'custom-user-dir'), { recursive: true });
  fs.writeFileSync(path.join(cacheRoot, 'readme.txt'), 'keep');

  const logs = [];
  const res = await cleanupObsoleteCompileCache({
    userDataPath: userData,
    currentVersion: 'v24.19.0',
    log: (level, event, data) => logs.push({ level, event, data }),
  });

  assert.equal(res.reason, 'ok');
  assert.equal(res.removedDirs, 2);
  assert.equal(res.skipped, 3);
  assert.equal(fs.existsSync(path.join(cacheRoot, 'v24.18.0')), false);
  assert.equal(fs.existsSync(path.join(cacheRoot, 'v22.23.1-x64-deadbeef')), false);
  assert.equal(fs.existsSync(path.join(cacheRoot, 'v24.19.0-x64-1234abcd', 'keep.bin')), true);
  assert.equal(fs.existsSync(path.join(cacheRoot, 'custom-user-dir')), true);
  assert.equal(fs.existsSync(path.join(cacheRoot, 'readme.txt')), true);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].event, 'compile_cache.obsolete_cleaned');
});

test('cleanupObsoleteCompileCache refuses uncertain owner, missing cache, and link/escape paths', async (t) => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-cc-guard-'));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));

  assert.equal((await cleanupObsoleteCompileCache({ userDataPath: '', currentVersion: 'v24.19.0' })).reason, 'uncertain_owner');
  assert.equal((await cleanupObsoleteCompileCache({ userDataPath: userData, currentVersion: 'unknown' })).reason, 'uncertain_owner');
  assert.equal((await cleanupObsoleteCompileCache({ userDataPath: userData, currentVersion: 'v24.19.0' })).reason, 'missing');

  // Simulated link/junction on compile-cache root refuses to delete anything.
  const cacheRoot = path.join(userData, CACHE_DIR_NAME);
  fs.mkdirSync(path.join(cacheRoot, 'v24.18.0'), { recursive: true });
  const fakeLinkFs = {
    ...fs,
    lstatSync(p) {
      const stat = fs.lstatSync(p);
      if (path.resolve(p) === path.resolve(cacheRoot)) {
        return { isDirectory: () => true, isSymbolicLink: () => true };
      }
      return stat;
    },
  };
  const refused = await cleanupObsoleteCompileCache({
    userDataPath: userData,
    currentVersion: 'v24.19.0',
    fsImpl: fakeLinkFs,
  });
  assert.equal(refused.reason, 'refused_cache_link');
  assert.equal(refused.removedDirs, 0);
  assert.equal(fs.existsSync(path.join(cacheRoot, 'v24.18.0')), true);
});
