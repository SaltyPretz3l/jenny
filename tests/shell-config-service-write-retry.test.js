// new-test-file: shell-config-service.test.js is past the line cap
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');

const { ShellConfigService } = require('../services/shell-config-service');
const { CONFIG_ERROR_CODES } = require('../services/backend/error-codes');
const {
  PERSIST_FAILED_MESSAGE,
  USER_SAVE_RETRY_DELAYS_MS,
  EXIT_FLUSH_RETRY_DELAYS_MS,
} = require('../services/shell-config-persist-retry');
const { cleanupTrackedResources, trackDirectory } = require('./helpers/resource-cleanup');

test.afterEach(async () => {
  await cleanupTrackedResources();
});

function ebusy(to) {
  return Object.assign(new Error(`EBUSY: resource busy or locked, rename 'x.tmp' -> '${to}'`), { code: 'EBUSY' });
}

function openService(t) {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-shell-config-lock-'));
  trackDirectory(userDataPath);
  const logs = [];
  const service = new ShellConfigService({
    userDataPath,
    env: {},
    logger: (level, event, details) => logs.push({ level, event, details }),
  });
  const configPath = path.join(userDataPath, 'shell-config.json');
  service.updateChatUiSettings({ use24HourTime: true }); // a fresh profile has no file until the first save
  // An outside program holding shell-config.json: renames onto it fail with EBUSY while
  // `lock.locked` says so, or until `lock.releaseAtCall` renames have been seen.
  const lock = { locked: false, releaseAtCall: 0, calls: 0 };
  const realRename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.basename(String(to)) === 'shell-config.json') {
      lock.calls += 1;
      if (lock.locked || lock.calls < lock.releaseAtCall) throw ebusy(String(to));
    }
    return realRename.call(fs, from, to);
  });
  const diskState = () => JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const noSleep = async () => {};
  return { service, logs, lock, diskState, noSleep };
}

test('a lasting lock rejects with the coded friendly error and leaves memory and disk unchanged', async (t) => {
  const { service, lock, diskState, noSleep } = openService(t);
  const stateBefore = service.getState();
  const diskBefore = diskState();
  lock.locked = true;

  await assert.rejects(
    () => service.commitWithRetry(
      () => service.updateFeatureSettings({ tools: { worktree: true } }),
      // An old clock, so the fast-fail window it opens has closed for the next tests.
      { delaysMs: [1, 1, 1], sleep: noSleep, now: () => 0 }
    ),
    (error) => {
      assert.equal(error.code, CONFIG_ERROR_CODES.PERSISTENCE);
      assert.equal(error.code, 'CMP-CONFIG-0002');
      assert.equal(error.message, PERSIST_FAILED_MESSAGE);
      assert.doesNotMatch(error.message, /EBUSY|rename|\.tmp/);
      assert.equal(error.transient, true);
      assert.equal(error.cause.code, 'EBUSY');
      return true;
    }
  );

  assert.deepEqual(service.getState(), stateBefore);
  assert.deepEqual(diskState(), diskBefore);
});

test('commitWithRetry persists once the lock clears and reports no error', async (t) => {
  const { service, lock, diskState, logs } = openService(t);
  // One sync attempt sequence is four renames; fail through the second one too.
  lock.releaseAtCall = 6;
  const sleeps = [];

  const result = await service.commitWithRetry(
    () => service.updateFeatureSettings({ tools: { worktree: true } }),
    { sleep: async (ms) => { sleeps.push(ms); } }
  );

  assert.equal(result.tools.worktree, true);
  assert.equal(service.getState().tools.worktree, true);
  assert.equal(diskState().tools.worktree, true);
  assert.deepEqual(sleeps, USER_SAVE_RETRY_DELAYS_MS.slice(0, sleeps.length));
  assert.ok(sleeps.length >= 1 && sleeps.length < USER_SAVE_RETRY_DELAYS_MS.length);
  assert.ok(logs.some((entry) => entry.event === 'shell_config.write_failed'), 'the raw failure is still logged');
});

test('commitWithRetry throws a non-transient error at once', async (t) => {
  const { service, noSleep } = openService(t);
  let calls = 0;
  await assert.rejects(
    () => service.commitWithRetry(() => { calls += 1; throw new Error('boom'); }, { delaysMs: [1, 1], sleep: noSleep }),
    /boom/
  );
  assert.equal(calls, 1);
});

test('a direct sync mutator under a lasting lock throws the coded friendly error, not the raw one', (t) => {
  const { service, lock, diskState } = openService(t);
  const stateBefore = service.getState();
  const diskBefore = diskState();
  lock.locked = true;

  for (const run of [
    () => service.updateFeatureSettings({ tools: { worktree: true } }),
    () => service.updatePrimaryChat({ pausedAt: '2026-12-06T10:00:00.000Z' }),
  ]) {
    assert.throws(run, (error) => {
      assert.equal(error.code, CONFIG_ERROR_CODES.PERSISTENCE);
      assert.equal(error.message, PERSIST_FAILED_MESSAGE);
      assert.doesNotMatch(error.message, /EBUSY|rename|\.tmp/);
      return true;
    });
  }

  assert.deepEqual(service.getState(), stateBefore);
  assert.deepEqual(diskState(), diskBefore);
});

test('the exit flush rides out a lock that clears on its third attempt, even inside the sync cooldown', async (t) => {
  const { service, lock, diskState, logs } = openService(t);
  service.updateWorkspaceState({ activeSessionId: 'sess_a', openSessionIds: ['sess_a'] });
  // An earlier failed write puts the path in its single-try cooldown (4 renames).
  lock.locked = true;
  assert.throws(() => service.updateFeatureSettings({ tools: { worktree: true } }), { code: 'CMP-CONFIG-0002' });
  assert.equal(lock.calls, 4);
  // Attempts 1 and 2 use 4 renames each; attempt 3 gets the 13th and the lock is gone.
  lock.locked = false;
  lock.releaseAtCall = 13;
  const sleeps = [];

  const workspace = await service.flushPendingWorkspaceWriteAsync({ sleep: async (ms) => { sleeps.push(ms); } });

  assert.equal(workspace.activeSessionId, 'sess_a');
  assert.equal(diskState().workspace.activeSessionId, 'sess_a');
  assert.deepEqual(sleeps, EXIT_FLUSH_RETRY_DELAYS_MS.slice(0, 2));
  assert.equal(logs.some((entry) => entry.event === 'shell_config.workspace_flush_failed'), false);
  assert.equal(service._workspaceWriteDirty, false);
});

test('the exit flush resolves, stays dirty and logs once under a lasting lock', async (t) => {
  const { service, lock, diskState, logs, noSleep } = openService(t);
  service.updateWorkspaceState({ activeSessionId: 'sess_b', openSessionIds: ['sess_b'] });
  lock.locked = true;

  const workspace = await service.flushPendingWorkspaceWriteAsync({ delaysMs: [1, 1], sleep: noSleep });

  assert.equal(workspace.activeSessionId, 'sess_b', 'memory keeps the change');
  assert.equal(service._workspaceWriteDirty, true);
  assert.notEqual(diskState().workspace.activeSessionId, 'sess_b');
  const failed = logs.filter((entry) => entry.event === 'shell_config.workspace_flush_failed');
  assert.equal(failed.length, 1);
  assert.deepEqual(failed[0].details, { attempts: 3, errorCode: 'EBUSY' });
  // The next flush after the lock clears still lands the change.
  lock.locked = false;
  await service.flushPendingWorkspaceWriteAsync({ delaysMs: [1], sleep: noSleep });
  assert.equal(diskState().workspace.activeSessionId, 'sess_b');
  assert.equal(service._workspaceWriteDirty, false);
});

test('saves queued right behind one that ran out of retries try once, then retry again after the window', async (t) => {
  const { service, lock, diskState, noSleep } = openService(t);
  lock.locked = true;
  let clock = 1_000_000;
  const now = () => clock;
  const save = (worktree, sleeps = []) => service.commitWithRetry(
    () => service.updateFeatureSettings({ tools: { worktree } }), { delaysMs: [1, 1], sleep: async (ms) => { sleeps.push(ms); await noSleep(); }, now }
  );
  await assert.rejects(() => save(true), { code: 'CMP-CONFIG-0002' });
  const queued = [];
  clock += 2_000;
  await assert.rejects(() => save(true, queued), { code: 'CMP-CONFIG-0002' });
  assert.deepEqual(queued, [], 'a toggle queued behind the exhausted save does not wait again');
  lock.locked = false;
  clock += 11_000;
  const later = [];
  assert.equal((await save(true, later)).tools.worktree, true, 'after the window a save gets its retries back');
  assert.equal(diskState().tools.worktree, true);
});

test('the exit flush stops retrying once the shutdown budget is spent (aborted)', async (t) => {
  const { service, lock, logs } = openService(t);
  service.updateWorkspaceState({ activeSessionId: 'sess_c', openSessionIds: ['sess_c'] });
  lock.locked = true;
  const controller = new AbortController();
  const sleeps = [];
  await service.flushPendingWorkspaceWriteAsync({ signal: controller.signal, sleep: async (ms) => { sleeps.push(ms); controller.abort(); } });
  assert.deepEqual(sleeps, [EXIT_FLUSH_RETRY_DELAYS_MS[0]], 'one wait, then the abort ends it');
  assert.equal(service._workspaceWriteDirty, true);
  assert.equal(logs.filter((entry) => entry.event === 'shell_config.workspace_flush_failed').length, 1);
});

test('the exit flush with nothing pending returns at once without touching the file', async (t) => {
  const { service, lock } = openService(t);
  const callsBefore = lock.calls;
  await service.flushPendingWorkspaceWriteAsync();
  assert.equal(lock.calls, callsBefore);
});
