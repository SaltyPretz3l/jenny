'use strict';

// Tests for services/shared/durable-fs.js (Row 235 W2.3):
// transient-error tiers, injected Windows EBUSY/EPERM rename recovery across
// sync/async/store-io writers, junction/symlink directory escape refusal,
// and bounded setAsideFile retention.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  RETRYABLE_FS_ERROR_CODES,
  SHARING_LOCK_ERROR_CODES,
  TRANSIENT_FS_ERROR_CODES,
  isRetryableFsError,
  isSharingLockError,
  isTransientFsError,
  readDurableJson,
  renameWithRetryAsync,
  renameWithRetrySync,
  setAsideFile,
  writeAtomicAsync,
  writeAtomicSync,
  writeDurableJson,
} = require('../services/shared/durable-fs');
const { createRuntimeStoreIO } = require('../services/session-runtime/store-io');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fsError(code) {
  return Object.assign(new Error(`${code}: simulated`), { code });
}

test('transient error code tiers nest cleanly (sharing <= retryable <= transient)', () => {
  for (const code of SHARING_LOCK_ERROR_CODES) {
    assert.equal(isSharingLockError(fsError(code)), true);
    assert.equal(isRetryableFsError(fsError(code)), true);
    assert.equal(isTransientFsError(fsError(code)), true);
  }
  for (const code of RETRYABLE_FS_ERROR_CODES) {
    assert.equal(TRANSIENT_FS_ERROR_CODES.has(code), true);
  }
  assert.equal(isRetryableFsError(fsError('EIO')), false);
  assert.equal(isTransientFsError(fsError('EIO')), true);
  assert.equal(isTransientFsError(fsError('ENOENT')), false);
});

test('renameWithRetrySync and renameWithRetryAsync recover from injected EBUSY/EPERM', async (t) => {
  const dir = makeTempDir(t, 'jenny-durable-fs-retry-');
  const fromSync = path.join(dir, 'a.tmp');
  const toSync = path.join(dir, 'a.json');
  fs.writeFileSync(fromSync, '{"sync":true}', 'utf8');

  let syncAttempts = 0;
  const fakeSyncFs = {
    renameSync(src, dst) {
      syncAttempts += 1;
      if (syncAttempts === 1) throw fsError('EBUSY');
      if (syncAttempts === 2) throw fsError('EPERM');
      fs.renameSync(src, dst);
    },
  };
  const syncSleeps = [];
  renameWithRetrySync(fromSync, toSync, {
    fsImpl: fakeSyncFs,
    delaysMs: [10, 20, 30],
    sleep: (ms) => syncSleeps.push(ms),
  });
  assert.equal(syncAttempts, 3);
  assert.deepEqual(syncSleeps, [10, 20]);
  assert.equal(fs.readFileSync(toSync, 'utf8'), '{"sync":true}');

  const fromAsync = path.join(dir, 'b.tmp');
  const toAsync = path.join(dir, 'b.json');
  fs.writeFileSync(fromAsync, '{"async":true}', 'utf8');
  let asyncAttempts = 0;
  const fakeAsyncFs = {
    promises: {
      async rename(src, dst) {
        asyncAttempts += 1;
        if (asyncAttempts === 1) throw fsError('EBUSY');
        await fs.promises.rename(src, dst);
      },
      unlink: fs.promises.unlink,
    },
  };
  const asyncSleeps = [];
  const renamed = await renameWithRetryAsync(fromAsync, toAsync, {
    fsImpl: fakeAsyncFs,
    delaysMs: [5, 10],
    sleep: async (ms) => { asyncSleeps.push(ms); },
  });
  assert.equal(renamed, true);
  assert.equal(asyncAttempts, 2);
  assert.deepEqual(asyncSleeps, [5]);
  assert.equal(fs.readFileSync(toAsync, 'utf8'), '{"async":true}');
});

test('createRuntimeStoreIO.writeJsonAtomic survives transient Windows EBUSY on rename', (t) => {
  const dir = makeTempDir(t, 'jenny-store-io-ebusy-');
  const target = path.join(dir, 'index.json');
  let renameCalls = 0;
  const flakyFs = {
    ...fs,
    renameSync(src, dst) {
      renameCalls += 1;
      if (renameCalls === 1) throw fsError('EBUSY');
      fs.renameSync(src, dst);
    },
  };
  const io = createRuntimeStoreIO({ fsImpl: flakyFs });
  io.writeJsonAtomic(target, { schema_version: 1, ok: true });
  assert.equal(renameCalls, 2);
  assert.deepEqual(io.readJson(target), { status: 'ok', value: { schema_version: 1, ok: true } });
});

test('writeAtomicSync refuses symlink/junction directory escape without writing outside root', (t) => {
  const root = makeTempDir(t, 'jenny-durable-fs-junction-');
  const outside = makeTempDir(t, 'jenny-durable-fs-outside-');
  const linkDir = path.join(root, 'escape-dir');
  fs.symlinkSync(outside, linkDir, process.platform === 'win32' ? 'junction' : 'dir');

  const escapedTarget = path.join(linkDir, 'secret.json');
  assert.throws(
    () => writeDurableJson(escapedTarget, { leaked: true }),
    /invalid_metadata_directory/,
  );
  assert.deepEqual(fs.readdirSync(outside), [], 'nothing written through junction/symlink');
  assert.equal(readDurableJson(path.join(outside, 'secret.json')), null);

  const safeDir = path.join(root, 'safe');
  const safeFile = path.join(safeDir, 'data.json');
  assert.throws(
    () => writeAtomicSync(safeFile, '{"blocked":true}', {
      assertSafePath: () => { throw new Error('unsafe_path'); },
    }),
    /unsafe_path/,
  );
  assert.equal(fs.existsSync(safeFile), false);
});

test('writeAtomicAsync cleans up temp file when superseded and writes cleanly otherwise', async (t) => {
  const dir = makeTempDir(t, 'jenny-durable-fs-async-');
  const target = path.join(dir, 'state.json');
  const skipped = await writeAtomicAsync(target, '{"stale":true}', { isSuperseded: () => true });
  assert.equal(skipped, false);
  assert.deepEqual(fs.readdirSync(dir), []);

  const written = await writeAtomicAsync(target, '{"fresh":true}');
  assert.equal(written, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { fresh: true });
});

test('setAsideFile moves corrupt file, bounds kept copies, and flags passing errors', (t) => {
  const dir = makeTempDir(t, 'jenny-durable-fs-aside-');
  const target = path.join(dir, 'audit.json');
  fs.writeFileSync(target, 'not-json', 'utf8');
  for (const stamp of ['20260101000000001', '20260101000000002', '20260101000000003']) {
    fs.writeFileSync(path.join(dir, `audit.json.unreadable-${stamp}`), 'old', 'utf8');
  }
  const moved = setAsideFile(target, { now: Date.UTC(2026, 0, 2, 0, 0, 0, 0), maxKeep: 3 });
  assert.equal(moved.ok, true);
  assert.equal(moved.kept, 3);
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.existsSync(path.join(dir, 'audit.json.unreadable-20260101000000001')), false);

  fs.writeFileSync(target, 'locked', 'utf8');
  const locked = setAsideFile(target, {
    now: Date.UTC(2026, 0, 3, 0, 0, 0, 0),
    renameFile: () => { throw fsError('EBUSY'); },
  });
  assert.equal(locked.ok, false);
  assert.equal(locked.passing, true);
});

test('store-io readJson distinguishes JSON literal null from missing ENOENT', (t) => {
  const dir = makeTempDir(t, 'jenny-store-io-null-');
  const io = createRuntimeStoreIO();
  const missing = io.readJson(path.join(dir, 'absent.json'));
  assert.deepEqual(missing, { status: 'missing' });

  const nullFile = path.join(dir, 'null.json');
  fs.writeFileSync(nullFile, 'null', 'utf8');
  const read = io.readJson(nullFile);
  assert.deepEqual(read, { status: 'ok', value: null });
});
