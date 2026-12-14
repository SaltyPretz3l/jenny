const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { RUN_RECORD_FILE, createRunExitHooks, createRunRecord } = require('../services/main/run-record');

// 2026-12-14 review F1: Jenny died mid test suite and nothing said whether it was
// killed, signalled or crashed. Each run stamps how it ended; the next start says.

function makeProfile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-run-record-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function recorder(dir, { pid = 100, clock = { now: 1_000 } } = {}) {
  const logs = [];
  const record = createRunRecord({
    getUserDataPath: () => dir,
    pid,
    ppid: 7,
    now: () => clock.now,
    log: (level, event, details) => logs.push({ level, event, details }),
  });
  return { record, logs, clock };
}

const stored = (dir) => JSON.parse(fs.readFileSync(path.join(dir, RUN_RECORD_FILE), 'utf8'));

test('a first start logs nothing about a previous run and writes an open record', (t) => {
  const dir = makeProfile(t);
  const { record, logs } = recorder(dir);

  record.begin();

  assert.deepEqual(logs, []);
  assert.deepEqual(stored(dir), { schemaVersion: 1, pid: 100, ppid: 7, startedAt: 1_000, end: null });
});

test('a run that never reached an exit path is reported as unrecorded, with its pid', (t) => {
  const dir = makeProfile(t);
  recorder(dir, { pid: 4242 }).record.begin(); // killed: no end stamp

  const next = recorder(dir, { pid: 5000, clock: { now: 61_000 } });
  next.record.begin();

  assert.equal(next.logs.length, 1);
  const [entry] = next.logs;
  assert.equal(entry.level, 'WARN');
  assert.equal(entry.event, 'app.previous_run_ended');
  assert.equal(entry.details.ended, 'unrecorded');
  assert.equal(entry.details.previousPid, 4242);
  assert.equal(entry.details.previousParentPid, 7);
  assert.equal(entry.details.uptimeMs, 60_000);
  assert.equal(stored(dir).pid, 5000);
});

test('a normal exit is INFO; a signal, an emergency or a failing exit code is WARN', (t) => {
  const cases = [
    [(r) => r.end('exited', { exitCode: 0 }), 'INFO', { ended: 'exited', exitCode: 0 }],
    [(r) => r.end('exited', { exitCode: 1 }), 'WARN', { ended: 'exited', exitCode: 1 }],
    [(r) => r.end('signal', { signal: 'SIGINT' }), 'WARN', { ended: 'signal', signal: 'SIGINT' }],
    [(r) => r.end('emergency', { reason: 'deadline_exceeded' }), 'WARN', { ended: 'emergency', reason: 'deadline_exceeded' }],
  ];
  for (const [finish, level, expected] of cases) {
    const dir = makeProfile(t);
    const first = recorder(dir);
    first.record.begin();
    first.clock.now = 9_000;
    assert.equal(finish(first.record), true);

    const next = recorder(dir);
    next.record.begin();
    const [entry] = next.logs;
    assert.equal(entry.level, level, JSON.stringify(expected));
    assert.deepEqual({ ...entry.details, ...expected }, entry.details);
    assert.equal(entry.details.uptimeMs, 8_000);
  }
});

test('the first end stamp wins: the exit after a signal does not overwrite it', (t) => {
  const dir = makeProfile(t);
  const { record } = recorder(dir);
  record.begin();

  assert.equal(record.end('signal', { signal: 'SIGINT' }), true);
  assert.equal(record.end('exited', { exitCode: 0 }), false);
  assert.equal(record.end('bogus'), false);

  assert.equal(stored(dir).end.kind, 'signal');
});

test('an unreadable record is reported once and replaced; a write failure never throws', (t) => {
  const dir = makeProfile(t);
  fs.writeFileSync(path.join(dir, RUN_RECORD_FILE), '{not json');
  const { record, logs } = recorder(dir);
  record.begin();
  assert.deepEqual(logs.map((entry) => [entry.level, entry.details.ended]), [['WARN', 'unknown']]);
  assert.equal(stored(dir).end, null);

  const failing = createRunRecord({
    getUserDataPath: () => dir,
    fs: { ...fs, statSync: () => { const e = new Error('gone'); e.code = 'ENOENT'; throw e; }, writeFileSync: () => { throw new Error('disk full'); } },
    log: () => {},
  });
  assert.doesNotThrow(() => failing.begin());
  assert.equal(failing.end('exited', { exitCode: 0 }), false);
});

test('exit hooks: a signal stamps, runs the emergency stop, flushes the log, then exits', (t) => {
  const dir = makeProfile(t);
  const calls = [];
  const hooks = createRunExitHooks({
    getUserDataPath: () => dir,
    runEmergencyShutdown: () => calls.push('emergency'),
    getProcessLogWriter: () => ({ flushSync: () => calls.push('flush') }),
    log: (_level, event) => calls.push(event),
    exitProcess: (code) => calls.push(`exit:${code}`),
  });
  hooks.begin();

  hooks.onSignal('SIGINT');
  hooks.onExit(130); // process 'exit' follows process.exit

  assert.deepEqual(calls, ['app.signal_received', 'emergency', 'flush', 'exit:130', 'emergency', 'flush']);
  assert.equal(stored(dir).end.kind, 'signal');
});

test('exit hooks stamp first and still flush and exit when the emergency stop throws', (t) => {
  const dir = makeProfile(t);
  const calls = [];
  const hooks = createRunExitHooks({
    getUserDataPath: () => dir,
    runEmergencyShutdown: () => { calls.push(stored(dir).end?.kind); throw new Error('stop failed'); },
    getProcessLogWriter: () => ({ flushSync: () => calls.push('flush') }),
    exitProcess: (code) => calls.push(`exit:${code}`),
  });
  hooks.begin();

  assert.throws(() => hooks.onSignal('SIGINT'), /stop failed/);
  assert.deepEqual(calls, ['signal', 'flush', 'exit:130']);
});

test('a stamp that failed to write leaves room for a later one', (t) => {
  const dir = makeProfile(t);
  let failRename = false;
  const record = createRunRecord({
    getUserDataPath: () => dir,
    fs: { ...fs, renameSync: (from, to) => { if (failRename) throw new Error('locked'); return fs.renameSync(from, to); } },
  });
  record.begin();
  failRename = true;
  assert.equal(record.end('signal', { signal: 'SIGINT' }), false);
  failRename = false;
  assert.equal(record.end('exited', { exitCode: 130 }), true);
  assert.equal(stored(dir).end.kind, 'exited');
});

test('exit hooks: the lifecycle emergency callback stamps its reason before stopping', (t) => {
  const dir = makeProfile(t);
  const order = [];
  const hooks = createRunExitHooks({
    getUserDataPath: () => dir,
    runEmergencyShutdown: () => order.push(stored(dir).end?.kind),
  });
  hooks.begin();

  hooks.onEmergencyShutdown({ reason: 'runtime_failed' });

  assert.deepEqual(order, ['emergency']);
  assert.equal(stored(dir).end.reason, 'runtime_failed');
});
