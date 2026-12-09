const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  READ_RETRY_DELAYS_MS,
  RENAME_ASYNC_RETRY_DELAYS_MS,
  isTransientReadError,
  readFileWithRetry,
  renameWithRetryAsync,
  renameWithRetrySync,
} = require('../services/backend/file-read-retry');
const { FileJsonStore } = require('../services/backend/file-json-store');
const {
  cleanupTrackedResources,
  trackDirectory,
} = require('./helpers/resource-cleanup');

test.afterEach(async () => {
  await cleanupTrackedResources();
});

function fsError(code) {
  return Object.assign(new Error(`${code}: simulated read failure`), { code });
}

function makeFile(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-read-retry-'));
  trackDirectory(dir);
  const filePath = path.join(dir, 'state.json');
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

// Fails reads of `filePath` with `code` for the first `failures` attempts
// (Infinity = always); every other path reads normally.
function failReads(t, filePath, code, failures = Infinity) {
  const realRead = fs.readFileSync;
  let calls = 0;
  const mocked = t.mock.method(fs, 'readFileSync', (target, ...rest) => {
    if (String(target) === filePath) {
      calls += 1;
      if (calls <= failures) throw fsError(code);
    }
    return realRead(target, ...rest);
  });
  return { calls: () => calls, restore: () => mocked.mock.restore() };
}

test('transient read error codes are a small explicit list', () => {
  for (const code of ['EBUSY', 'EPERM', 'EACCES', 'EMFILE', 'ENFILE', 'EAGAIN']) {
    assert.equal(isTransientReadError(fsError(code)), true, code);
  }
  for (const code of ['ENOENT', 'EISDIR', 'EIO', undefined]) {
    assert.equal(isTransientReadError(fsError(code)), false, String(code));
  }
  assert.equal(isTransientReadError(null), false);
  const worstCaseMs = READ_RETRY_DELAYS_MS.reduce((sum, ms) => sum + ms, 0);
  assert.ok(worstCaseMs > 0 && worstCaseMs < 250, `worst-case backoff ${worstCaseMs} ms`);
});

test('readFileWithRetry retries a transient error and returns the bytes once it clears', (t) => {
  const filePath = makeFile('{"ok":1}');
  const reads = failReads(t, filePath, 'EBUSY', 1);
  const sleeps = [];
  assert.equal(readFileWithRetry(filePath, { sleep: (ms) => sleeps.push(ms) }), '{"ok":1}');
  assert.equal(reads.calls(), 2);
  assert.deepEqual(sleeps, [READ_RETRY_DELAYS_MS[0]]);
});

test('readFileWithRetry gives up after the backoff and does not retry other codes', (t) => {
  const busyPath = makeFile('{}');
  const busy = failReads(t, busyPath, 'EPERM');
  const sleeps = [];
  assert.throws(() => readFileWithRetry(busyPath, { sleep: (ms) => sleeps.push(ms) }), { code: 'EPERM' });
  assert.equal(busy.calls(), READ_RETRY_DELAYS_MS.length + 1);
  assert.deepEqual(sleeps, [...READ_RETRY_DELAYS_MS]);
  busy.restore();

  const ioPath = makeFile('{}');
  const io = failReads(t, ioPath, 'EIO');
  assert.throws(() => readFileWithRetry(ioPath, { sleep: () => assert.fail('EIO is not retried') }), { code: 'EIO' });
  assert.equal(io.calls(), 1);
  assert.throws(() => readFileWithRetry(path.join(path.dirname(ioPath), 'absent.json')), { code: 'ENOENT' });
});

test('readWithStatus loads the value normally when a transient lock clears on the second attempt', (t) => {
  const filePath = makeFile(JSON.stringify({ kept: 'value' }));
  const reads = failReads(t, filePath, 'EBUSY', 1);
  const logged = [];
  const status = new FileJsonStore(filePath, { logger: (level, event) => logged.push(event) })
    .readWithStatus(null);
  assert.deepEqual(status.value, { kept: 'value' });
  assert.equal(status.corrupted, false);
  assert.equal(status.missing, false);
  assert.equal(status.unreadable, undefined);
  assert.equal(reads.calls(), 2);
  assert.deepEqual(logged, []);
});

test('readWithStatus reports a persistently locked file as unreadable, never corrupted', (t) => {
  const filePath = makeFile(JSON.stringify({ kept: 'value' }));
  const reads = failReads(t, filePath, 'EBUSY');
  const logged = [];
  const store = new FileJsonStore(filePath, { logger: (level, event, data) => logged.push({ level, event, data }) });
  const status = store.readWithStatus({ fallback: true });
  assert.deepEqual(status.value, { fallback: true });
  assert.equal(status.corrupted, false);
  assert.equal(status.unreadable, true);
  assert.equal(status.missing, false);
  assert.equal(status.errorCode, 'EBUSY');
  assert.match(status.errorMessage, /EBUSY/);
  assert.equal(reads.calls(), READ_RETRY_DELAYS_MS.length + 1);
  assert.deepEqual(logged.map((entry) => [entry.level, entry.event]), [['WARN', 'store.unreadable']]);
  assert.deepEqual(logged[0].data, { filePath, errorCode: 'EBUSY', errorMessage: status.errorMessage });
  reads.restore();
  assert.deepEqual(store.readWithStatus(null).value, { kept: 'value' }, 'the failure is not cached');
});

test('readWithStatus reports any other read error code as unreadable without retrying it', (t) => {
  const filePath = makeFile('{}');
  const reads = failReads(t, filePath, 'EIO');
  const status = new FileJsonStore(filePath).readWithStatus(null);
  assert.equal(status.corrupted, false);
  assert.equal(status.unreadable, true);
  assert.equal(status.errorCode, 'EIO');
  assert.equal(reads.calls(), 1);
});

test('readWithStatus still reports bytes that do not parse as corrupted', () => {
  const filePath = makeFile('{bad json');
  const logged = [];
  const status = new FileJsonStore(filePath, { logger: (level, event) => logged.push(event) })
    .readWithStatus(null);
  assert.equal(status.value, null);
  assert.equal(status.corrupted, true);
  assert.equal(status.unreadable, undefined);
  assert.equal(status.missing, false);
  assert.equal(status.errorCode, null);
  assert.deepEqual(logged, ['store.corrupted']);
});

test('a redacting store keeps the unparsable bytes out of every log line', () => {
  const filePath = makeFile('PRIVATE-SENTINEL is not json');
  const logged = [];
  const consoleLines = [];
  const originalError = console.error;
  console.error = (line) => consoleLines.push(String(line));
  let status;
  try {
    status = new FileJsonStore(filePath, {
      logger: (level, event, details) => logged.push({ event, details }),
      redactReadErrors: true,
    }).readWithStatus(null);
  } finally {
    console.error = originalError;
  }
  assert.equal(status.corrupted, true);
  assert.equal(logged[0].event, 'store.corrupted');
  assert.equal(JSON.stringify(logged).includes('PRIVATE-SENTINEL'), false);
  assert.equal(consoleLines.join('\n').includes('PRIVATE-SENTINEL'), false);
  assert.match(logged[0].details.errorMessage, /^\[redacted: SyntaxError\]$/);
});

// Fails renames onto `to` with `code` for the first `failures` attempts (Infinity =
// always), then lets them through as a no-op; counts every attempt.
function failRenames(t, api, to, code, failures = Infinity) {
  let calls = 0;
  const impl = (_from, target) => {
    if (String(target) !== to) return undefined;
    calls += 1;
    if (calls <= failures) throw fsError(code);
    return undefined;
  };
  if (api === 'async') t.mock.method(fs.promises, 'rename', async (...args) => impl(...args));
  else t.mock.method(fs, 'renameSync', impl);
  return { calls: () => calls };
}

test('renameWithRetryAsync rides out four EBUSY failures and sleeps the delay schedule', async (t) => {
  const renames = failRenames(t, 'async', 'ride-out.json', 'EBUSY', 4);
  const sleeps = [];
  await renameWithRetryAsync('from.tmp', 'ride-out.json', { sleep: async (ms) => { sleeps.push(ms); } });
  assert.equal(renames.calls(), 5);
  assert.deepEqual(sleeps, [50, 100, 250, 500]);
});

test('renameWithRetryAsync gives up with the EBUSY error once the delays run out', async (t) => {
  const renames = failRenames(t, 'async', 'locked-for-good.json', 'EBUSY');
  const sleeps = [];
  await assert.rejects(
    () => renameWithRetryAsync('from.tmp', 'locked-for-good.json', { sleep: async (ms) => { sleeps.push(ms); } }),
    { code: 'EBUSY' }
  );
  assert.equal(renames.calls(), RENAME_ASYNC_RETRY_DELAYS_MS.length + 1);
  assert.equal(renames.calls(), 8);
  assert.deepEqual(sleeps, [...RENAME_ASYNC_RETRY_DELAYS_MS]);
  assert.equal(Object.isFrozen(RENAME_ASYNC_RETRY_DELAYS_MS), true);
});

test('renameWithRetryAsync throws a non-transient error at once', async (t) => {
  const renames = failRenames(t, 'async', 'gone.json', 'ENOENT');
  const sleeps = [];
  await assert.rejects(
    () => renameWithRetryAsync('from.tmp', 'gone.json', { sleep: async (ms) => { sleeps.push(ms); } }),
    { code: 'ENOENT' }
  );
  assert.equal(renames.calls(), 1);
  assert.deepEqual(sleeps, []);
});

test('renameWithRetryAsync ignores the sync cooldown and a success clears it', async (t) => {
  const to = 'cooldown-async.json';
  const syncRenames = failRenames(t, 'sync', to, 'EBUSY');
  const syncSleeps = [];
  assert.throws(() => renameWithRetrySync('from.tmp', to, { sleep: (ms) => syncSleeps.push(ms) }), { code: 'EBUSY' });
  // The path now cools down: a plain sync call makes a single try.
  assert.throws(() => renameWithRetrySync('from.tmp', to, { sleep: (ms) => syncSleeps.push(ms) }), { code: 'EBUSY' });
  assert.equal(syncRenames.calls(), 4 + 1);
  t.mock.restoreAll();
  const asyncRenames = failRenames(t, 'async', to, 'EBUSY', 2);
  await renameWithRetryAsync('from.tmp', to, { sleep: async () => {} });
  assert.equal(asyncRenames.calls(), 3);
  // Cooldown cleared: the next sync failure gets its full retries again.
  failRenames(t, 'sync', to, 'EBUSY');
  const sleeps = [];
  assert.throws(() => renameWithRetrySync('from.tmp', to, { sleep: (ms) => sleeps.push(ms) }), { code: 'EBUSY' });
  assert.deepEqual(sleeps, [20, 60, 150]);
});

test('renameWithRetrySync makes one try inside the cooldown unless ignoreCooldown is set', (t) => {
  const to = 'cooldown-sync.json';
  const renames = failRenames(t, 'sync', to, 'EBUSY');
  const exhausted = [];
  assert.throws(() => renameWithRetrySync('from.tmp', to, { sleep: (ms) => exhausted.push(ms) }), { code: 'EBUSY' });
  assert.deepEqual(exhausted, [20, 60, 150]);
  const afterFirst = renames.calls();

  const plain = [];
  assert.throws(() => renameWithRetrySync('from.tmp', to, { sleep: (ms) => plain.push(ms) }), { code: 'EBUSY' });
  assert.deepEqual(plain, []);
  assert.equal(renames.calls(), afterFirst + 1);

  const bypass = [];
  assert.throws(
    () => renameWithRetrySync('from.tmp', to, { ignoreCooldown: true, sleep: (ms) => bypass.push(ms) }),
    { code: 'EBUSY' }
  );
  assert.deepEqual(bypass, [20, 60, 150]);
  assert.equal(renames.calls(), afterFirst + 1 + 4);
});

test('renameWithRetrySync never sleeps more than 250 ms in total on the main thread', (t) => {
  failRenames(t, 'sync', 'main-thread-cap.json', 'EBUSY');
  const sleeps = [];
  assert.throws(() => renameWithRetrySync('from.tmp', 'main-thread-cap.json', {
    ignoreCooldown: true,
    sleep: (ms) => sleeps.push(ms),
  }), { code: 'EBUSY' });
  assert.ok(sleeps.reduce((sum, ms) => sum + ms, 0) <= 250);
});
