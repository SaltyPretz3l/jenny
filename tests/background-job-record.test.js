// new-test-file: background-job-record.js is a new store; its tracker cases need a real profile folder
'use strict';

/* What was running when Jenny closed: the file (background-job-record.js) and what the tracker makes of it at the
   next start. */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const { createBackgroundJobRecord, BACKGROUND_JOB_RECORD_FILENAME } = require('../services/main/background-job-record');
const { createBackgroundJobTracker } = require('../services/main/background-job-tracker');

const A = 'aaaaaaaaaaaa';
const B = 'bbbbbbbbbbbb';
const settle = () => new Promise((resolve) => setImmediate(resolve));

function profile(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-job-record-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, BACKGROUND_JOB_RECORD_FILENAME);
  let clock = 1_000_000;
  // One run of Jenny. `alive` holds the pids that are up, `startTimes` what Windows says they started at.
  function start({ alive = new Set([41, 42]), startTimes = {}, statuses = {} } = {}) {
    const settled = [];
    const tracker = createBackgroundJobTracker({
      record: createBackgroundJobRecord({ userDataPath: root }),
      readStatusFileImpl: (statusPath) => {
        const status = statuses[path.basename(path.dirname(statusPath))] || { state: 'running' };
        return { ok: true, text: JSON.stringify(status) };
      },
      readProgressFileImpl: () => null,
      readLiveOutputImpl: () => null,
      isPidAliveImpl: (pid) => alive.has(pid),
      getProcessStartTimeImpl: (pid) => startTimes[pid] ?? `boot-${pid}`,
      nowImpl: () => clock,
      pollIntervalMs: 3_600_000,
    });
    tracker.onJobSettled((job) => settled.push(job.jobId));
    t.after(() => tracker.dispose());
    return { tracker, settled, statuses, alive, jobs: (id = 's1') => tracker.getSessionJobs(id).map((job) => [job.jobId, job.state, job.interrupted === true]) };
  }
  return {
    root, start, file, tick: (ms) => { clock += ms; },
    rows: () => JSON.parse(fs.readFileSync(file, 'utf8')).jobs,
    register: (run, jobId, extra = {}) => run.tracker.registerJob({ jobId, sessionId: 's1', command: `serve ${jobId}`, pid: jobId === A ? 41 : 42, workspaceRoot: root, ...extra }),
  };
}

test('a server that ran when Jenny closed is listed at the next start, stopped and without a settle', async (t) => {
  const p = profile(t);
  const first = p.start();
  p.register(first, A);
  p.register(first, B);
  await settle();
  first.statuses[B] = { state: 'completed', exit_code: 0 };
  first.tracker.pollNow();
  assert.deepEqual(p.rows().map((row) => row.job_id), [A], 'a finished job is not kept');
  // Quitting ends the server; the record keeps it.
  first.tracker.holdRecord();
  first.statuses[A] = { state: 'failed', exit_code: 1 };
  first.tracker.pollNow();
  first.tracker.dispose();

  const second = p.start({ alive: new Set(), statuses: { [A]: { state: 'failed' } } });
  assert.deepEqual(second.jobs(), [[A, 'failed', true]]);
  const [job] = second.tracker.getState().jobs;
  assert.equal(job.stopRequested, true, 'so no list counts it as a failure');
  assert.equal(job.command, `serve ${A}`);
  assert.equal(job.commandCut, false);
  second.tracker.pollNow();
  assert.deepEqual(second.settled, [], 'it wakes no chat');
  second.tracker.dispose();
  assert.deepEqual(p.start({ alive: new Set() }).jobs(), [[A, 'failed', true]], 'it stays until the person clears it');
});

test('Clear takes it out of the record, Undo puts it back, and deleting the chat forgets running ones too', async (t) => {
  const p = profile(t);
  const first = p.start();
  p.register(first, A);
  await settle();
  first.tracker.dispose();
  const second = p.start({ alive: new Set() });
  second.tracker.clearFinished('s1');
  assert.deepEqual(p.rows(), []);
  second.tracker.restoreFinished('s1', [A]);
  assert.deepEqual(p.rows().map((row) => row.job_id), [A]);
  p.register(second, B);
  p.register(second, 'cccccccccccc', { sessionId: 's2' });
  second.tracker.forgetSession('s1');
  assert.deepEqual(p.rows().map((row) => row.session_id), ['s2']);
  await settle();
  assert.deepEqual(p.rows().map((row) => row.session_id), ['s2']);
});

test('the same command started again takes the row of the one that stopped', async (t) => {
  const p = profile(t);
  const first = p.start();
  p.register(first, A);
  await settle();
  first.tracker.dispose();
  const second = p.start({ alive: new Set([42]) });
  p.register(second, B, { command: 'something else' });
  assert.equal(second.jobs().length, 2);
  p.register(second, 'cccccccccccc', { command: `serve ${A}` });
  assert.deepEqual(second.jobs().map(([id]) => id).sort(), [B, 'cccccccccccc']);
});

test('a command cut for its length says so, and is never taken for the same command', async (t) => {
  const p = profile(t);
  const long = `run ${'x'.repeat(600)}`;
  const first = p.start();
  p.register(first, A, { command: long });
  first.tracker.dispose();
  const second = p.start({ alive: new Set() });
  assert.equal(second.tracker.getState().jobs[0].commandCut, true);
  p.register(second, B, { command: long });
  assert.equal(second.jobs().length, 2);
});

test('a process that outlived Jenny goes back to running; a stranger with its pid does not', async (t) => {
  const p = profile(t);
  const first = p.start();
  p.register(first, A);
  p.register(first, B);
  await settle();
  first.tracker.dispose();
  const second = p.start({ startTimes: { 42: 'someone-else' } });
  await settle();
  assert.deepEqual(second.jobs().sort(), [[A, 'running', false], [B, 'failed', true]]);
  second.tracker.dispose();
  const third = p.start({ alive: new Set([41, 42]) });
  await settle();
  assert.deepEqual(third.jobs().sort(), [[A, 'running', false], [B, 'failed', true]], 'B stays stopped once it was found stopped');
});

test('a process whose start time cannot be read stays listed, and the next start asks again', async (t) => {
  const p = profile(t);
  const first = p.start();
  p.register(first, A);
  await settle();
  first.tracker.dispose();
  const second = p.start({ startTimes: { 41: '' } });
  await settle();
  assert.deepEqual(second.jobs(), [[A, 'failed', true]]);
  second.tracker.dispose();
  const third = p.start();
  await settle();
  assert.deepEqual(third.jobs(), [[A, 'running', false]]);
});

test('a job that ended by itself just before the close is not listed', async (t) => {
  const p = profile(t);
  const first = p.start();
  p.register(first, A);
  await settle();
  first.tracker.dispose();
  assert.deepEqual(p.start({ alive: new Set(), statuses: { [A]: { state: 'completed', exit_code: 0 } } }).jobs(), []);
  assert.deepEqual(p.rows(), []);
});

test('the file: damaged rows are dropped, a newer Jenny\'s file is left alone, no temp file stays', (t) => {
  const p = profile(t);
  const good = { job_id: A, session_id: 's1', command: 'serve', workspace_root: p.root, started_at_ms: 5 };
  fs.writeFileSync(p.file, JSON.stringify({ schema_version: 1, jobs: [good, null, { ...good, job_id: '../../evil' }, { ...good, job_id: B, workspace_root: 'relative' }, { ...good, job_id: B, session_id: 7 }] }));
  assert.deepEqual(createBackgroundJobRecord({ userDataPath: p.root }).load().map((row) => row.jobId), [A]);
  fs.writeFileSync(p.file, 'not json {{');
  const damaged = createBackgroundJobRecord({ userDataPath: p.root });
  assert.deepEqual(damaged.load(), []);
  assert.equal(damaged.save([{ jobId: A, sessionId: 's1', command: 'serve', toolCallId: '', workspaceRoot: p.root, pid: null, processStartTime: '', startedAtMs: 5, endedAtMs: 0 }]), true);
  assert.equal(p.rows().length, 1);
  const newer = JSON.stringify({ schema_version: 2, jobs: [good] });
  fs.writeFileSync(p.file, newer);
  const older = createBackgroundJobRecord({ userDataPath: p.root });
  assert.deepEqual(older.load(), []);
  assert.equal(older.save([]), false);
  assert.equal(fs.readFileSync(p.file, 'utf8'), newer);
  assert.deepEqual(fs.readdirSync(p.root), [BACKGROUND_JOB_RECORD_FILENAME]);
});
