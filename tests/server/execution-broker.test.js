'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ExecutionBroker, validateCommand, readReceipt } = require('../../services/host/execution-broker');
const OLD = '11111111-1111-4111-8111-111111111111';
const NEXT = '22222222-2222-4222-8222-222222222222';
const JOB = '33333333-3333-4333-8333-333333333333';
function fixture(t) {
  const root = fs.mkdtempSync(path.join(process.cwd(), 'tmp-broker-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function terminal(jobId, status = 'completed') {
  return { schema_version: 1, incarnation: OLD, job_id: jobId, status, exit_code: 0,
    stdout: 'verified output', stderr: '', output_truncated: false, reason: null };
}
function ready(incarnation = OLD, previous = null) {
  return { incarnation, phase: 'ready', job_id: null, previous_result: previous };
}
test('command contract rejects escaping cwd, extra fields and unbounded arguments', () => {
  assert.equal(validateCommand({ command: 'python3 -c "print(2+2)"' }).timeoutSeconds, 10);
  for (const changes of [{ command: '' }, { command: 'x\0y' }, { command: 'x'.repeat(16385) },
    { cwd: '../secret' }, { cwd: '/data' }, { cwd: 'C:\\secret' },
    { timeoutSeconds: 121 }, { timeoutSeconds: NaN }, { run_in_background: true },
    { expectedExitCodes: [0, 0] }, { expectedExitCodes: [256] }]) {
    assert.throws(() => validateCommand({ command: 'true', ...changes }), /sandbox_/);
  }
});
test('the hosted broker always reports the disposable copy, even when asked for a synced workspace', (t) => {
  const broker = new ExecutionBroker({ userDataPath: fixture(t), workspace: 'synced', request: async () => ready() });
  assert.equal(broker.status().workspace, 'disposable_copy');
});

test('terminal result and drain wait for a different authenticated incarnation', async (t) => {
  let state = ready();
  let waiting;
  const reachedWait = new Promise((resolve) => { waiting = resolve; });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let jobId;
  const broker = new ExecutionBroker({ userDataPath: fixture(t),
    wait: async () => { waiting(); await gate; },
    request: async (operation, fields) => {
      if (operation === 'status') return state;
      if (operation === 'submit') {
        jobId = fields.job_id;
        state = { ...ready(OLD, terminal(jobId)), phase: 'recycling', job_id: jobId };
        return { accepted: true };
      }
      throw new Error('unexpected request');
    } });
  await broker.prepare();
  let settled = false;
  const execution = broker.execute({ command: 'printf verified' }, { streamId: 'stream-1' }).then((value) => {
    settled = true; return value;
  });
  await reachedWait;
  let drained = false;
  const drain = broker.drainStream('stream-1').then(() => { drained = true; });
  assert.equal(settled, false);
  assert.equal(drained, false);
  assert.equal(readReceipt(broker.filePath).pending.job_id, jobId);
  state = ready(NEXT, terminal(jobId));
  release();
  const result = await execution;
  await drain;
  assert.equal(result.cleanup_confirmed, true);
  assert.equal(result.success, true);
  assert.equal(drained, true);
  assert.equal(readReceipt(broker.filePath).pending, null);
  await broker.close();
});
test('lost submit response is fenced by cancellation, never replayed', async (t) => {
  let state = ready();
  const requests = [];
  const broker = new ExecutionBroker({ userDataPath: fixture(t), request: async (operation, fields) => {
    requests.push(operation);
    if (operation === 'status') return state;
    if (operation === 'submit') throw new Error('reply lost after admission');
    if (operation === 'cancel') {
      state = ready(NEXT, terminal(fields.job_id, 'cancelled'));
      return { accepted: true };
    }
    throw new Error('unexpected');
  } });
  await broker.prepare();
  const result = await broker.execute({ command: 'touch file' });
  assert.equal(requests.filter((value) => value === 'submit').length, 1);
  assert.ok(requests.includes('cancel'));
  assert.equal(result.status, 'cancelled');
  assert.equal(result.success, false);
  assert.equal(readReceipt(broker.filePath).pending, null);
});

test('runtime admission is reasserted after worker readiness and before the durable command claim', async (t) => {
  let state = ready();
  const calls = [];
  const broker = new ExecutionBroker({ userDataPath: fixture(t), request: async (operation, fields) => {
    calls.push(operation);
    if (operation === 'submit') state = ready(NEXT, terminal(fields.job_id));
    return state;
  } });
  await broker.prepare();
  const count = calls.length;
  await assert.rejects(broker.execute({ command: 'true' }, { beforeAdmission: () => {
    assert.equal(calls.at(-1), 'status');
    assert.equal(readReceipt(broker.filePath).pending, null);
    throw new Error('resource_waiting');
  } }), /resource_waiting/);
  assert.ok(calls.length > count);
  assert.equal(calls.includes('submit'), false);
  assert.equal(readReceipt(broker.filePath).pending, null);
  assert.equal(broker.status().available, true);
});
test('recovery consumes an idle old incarnation instead of forgetting ambiguous admission', async (t) => {
  const root = fixture(t);
  fs.writeFileSync(path.join(root, 'sandbox-admission.json'),
    JSON.stringify({ schema_version: 1, pending: { job_id: JOB, incarnation: OLD } }));
  let state = ready();
  const calls = [];
  const broker = new ExecutionBroker({ userDataPath: root, request: async (operation, fields) => {
    calls.push(operation);
    if (operation === 'cancel') { state = ready(NEXT, terminal(fields.job_id, 'cancelled')); return { accepted: true }; }
    return state;
  } });
  await broker.prepare();
  assert.equal(calls[0], 'cancel');
  assert.equal(calls.includes('submit'), false);
  assert.equal(broker.status().available, true);
  assert.equal(readReceipt(broker.filePath).pending, null);
});
test('mismatched cleanup receipt poisons admission and retains durable identity', async (t) => {
  let state = ready();
  const broker = new ExecutionBroker({ userDataPath: fixture(t), request: async (operation) => {
    if (operation === 'submit') { state = ready(NEXT, terminal(JOB)); return { accepted: true }; }
    return state;
  } });
  await broker.prepare();
  await assert.rejects(broker.execute({ command: 'true' }), /sandbox_receipt_mismatch/);
  assert.equal(broker.status().available, false);
  assert.ok(readReceipt(broker.filePath).pending);
  await assert.rejects(broker.execute({ command: 'true' }), /sandbox_unavailable/);
  await assert.rejects(broker.drainStream('any'), /sandbox_cleanup_unconfirmed/);
});
test('uncertain receipt clear cannot report successful command settlement', async (t) => {
  let state = ready();
  let receipt;
  const broker = new ExecutionBroker({ userDataPath: fixture(t),
    readReceiptImpl: () => ({ schema_version: 1, pending: null }),
    writeReceiptImpl: (_file, value) => {
      if (value.pending === null) throw new Error('fsync failed');
      receipt = value;
    },
    request: async (operation, fields) => {
      if (operation === 'submit') { state = ready(NEXT, terminal(fields.job_id)); return { accepted: true }; }
      return state;
    } });
  await broker.prepare();
  await assert.rejects(broker.execute({ command: 'true' }), /fsync failed/);
  assert.ok(receipt.pending);
  assert.equal(broker.status().available, false);
});
test('abort before admission creates no worker job or receipt', async (t) => {
  const broker = new ExecutionBroker({ userDataPath: fixture(t), request: async () => ready() });
  await broker.prepare();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(broker.execute({ command: 'true' }, { signal: controller.signal }), /cancelled_before_admission/);
  assert.equal(fs.existsSync(broker.filePath), false);
});
test('future and malformed durable receipts fail closed', (t) => {
  const file = path.join(fixture(t), 'sandbox-admission.json');
  for (const value of [{ schema_version: 2, pending: null }, { schema_version: 1 },
    { schema_version: 1, pending: { job_id: JOB, incarnation: OLD, command: 'hidden replay' } }]) {
    fs.writeFileSync(file, JSON.stringify(value));
    assert.throws(() => readReceipt(file), /sandbox_receipt_invalid/);
  }
});


test('cancelling during readiness drains without inventing cleanup uncertainty', async (t) => {
  let release;
  let delayStatus = false;
  const paused = new Promise((resolve) => { release = resolve; });
  const broker = new ExecutionBroker({ userDataPath: fixture(t), request: async (operation) => {
    assert.equal(operation, 'status');
    if (delayStatus) await paused;
    return ready();
  } });
  await broker.prepare();
  delayStatus = true;
  const controller = new AbortController();
  const execution = broker.execute({ command: 'true' }, { signal: controller.signal, streamId: 'pre-admission' });
  const expected = assert.rejects(execution, /cancelled_before_admission/);
  controller.abort();
  const drained = broker.drainStream('pre-admission');
  release();
  await expected;
  await drained;
  assert.equal(broker.receipt.pending, null);
  assert.equal(broker.blocked, false);
});

test('project input root is submitted and invalid roots never contact the worker', async (t) => {
  let state = ready();
  const calls = [];
  const broker = new ExecutionBroker({ userDataPath: fixture(t), request: async (operation, fields) => {
    calls.push({ operation, fields });
    if (operation === 'submit') state = ready(state.incarnation === OLD ? NEXT : OLD,
      { ...terminal(fields.job_id), incarnation: state.incarnation });
    return state;
  } });
  await broker.prepare();
  for (const inputRoot of [undefined, 'projects/a']) {
    await broker.execute({ command: 'true', ...(inputRoot === undefined ? {} : { inputRoot }) });
    assert.equal(calls.findLast(call => call.operation === 'submit').fields.input_root, inputRoot ?? '.');
  }
  const count = calls.length;
  for (const inputRoot of ['..', 'a/../b', '/abs', 'a\\b', '', 'c:x', 'a//b', 'a/./b',
    'x'.repeat(1025), Array(33).fill('a').join('/'), 'a\0b', null]) {
    assert.throws(() => broker.execute({ command: 'true', inputRoot }),
      error => error.reason === 'sandbox_input_root_invalid');
  }
  assert.equal(calls.length, count);
});

// A fake worker that keeps the admitted job running for a few status polls, then recycles to a new
// incarnation holding the job's final result. `output` is served from `chunks` like the real pull.
function runningWorker({ chunks = [], outputError = null, runningPolls = 3 } = {}) {
  const seen = [];
  const state = { jobId: null, polls: 0 };
  const request = async (operation, fields) => {
    seen.push({ operation, fields });
    if (operation === 'submit') { state.jobId = fields.job_id; return { accepted: true }; }
    if (operation === 'output') {
      if (outputError) throw outputError;
      const pending = chunks.filter((chunk) => chunk.seq > fields.after_seq);
      return { job_id: fields.job_id, chunks: pending.map((chunk) => ({ seq: chunk.seq, stream: chunk.stream,
        data_b64: Buffer.from(chunk.text).toString('base64') })),
      next_seq: pending.length ? pending.at(-1).seq : fields.after_seq, done: false };
    }
    if (operation !== 'status') throw new Error('unexpected ' + operation);
    if (!state.jobId) return ready();
    state.polls += 1;
    if (state.polls <= runningPolls) return { incarnation: OLD, phase: 'running', job_id: state.jobId, previous_result: null };
    return ready(NEXT, terminal(state.jobId));
  };
  return { seen, request };
}

test('without onOutput the broker sends exactly the requests it always did', async (t) => {
  const worker = runningWorker({ chunks: [{ seq: 1, stream: 'stdout', text: 'ignored' }] });
  const broker = new ExecutionBroker({ userDataPath: fixture(t), request: worker.request, wait: async () => {} });
  await broker.prepare();
  const result = await broker.execute({ command: 'true' });
  assert.equal(result.stdout, 'verified output');
  assert.deepEqual(worker.seen.map((call) => call.operation),
    ['status', 'status', 'submit', 'status', 'status', 'status', 'status']);
});

test('onOutput receives chunks in seq order across polls and settlement still uses the final result', async (t) => {
  const worker = runningWorker({ chunks: [{ seq: 1, stream: 'stdout', text: 'one' },
    { seq: 2, stream: 'stderr', text: 'two' }, { seq: 3, stream: 'stdout', text: 'three' }] });
  const broker = new ExecutionBroker({ userDataPath: fixture(t), request: worker.request, wait: async () => {} });
  await broker.prepare();
  const received = [];
  const result = await broker.execute({ command: 'true' }, {
    onOutput: (chunk) => received.push([chunk.seq, chunk.stream, chunk.bytes.toString('utf8')]) });
  assert.deepEqual(received, [[1, 'stdout', 'one'], [2, 'stderr', 'two'], [3, 'stdout', 'three']]);
  const pulls = worker.seen.filter((call) => call.operation === 'output');
  assert.deepEqual(pulls.map((call) => call.fields.after_seq), [0, 3, 3]);
  assert.equal(pulls.every((call) => call.fields.incarnation === OLD && call.fields.job_id === result.job_id), true);
  assert.equal(result.stdout, 'verified output');
  assert.equal(result.cleanup_confirmed, true);
  assert.equal(readReceipt(broker.filePath).pending, null);
});

test('an older worker or a failing output pull stops streaming quietly and the job still settles', async (t) => {
  const failures = [Object.assign(new Error('unknown_operation'), { reason: 'unknown_operation' }),
    Object.assign(new Error('worker_transport_timeout'), { reason: 'worker_transport_timeout' })];
  for (const outputError of failures) {
    const worker = runningWorker({ outputError });
    const broker = new ExecutionBroker({ userDataPath: fixture(t), request: worker.request, wait: async () => {} });
    await broker.prepare();
    const received = [];
    const result = await broker.execute({ command: 'true' }, { onOutput: (chunk) => received.push(chunk) });
    assert.equal(worker.seen.filter((call) => call.operation === 'output').length, 1);
    assert.deepEqual(received, []);
    assert.equal(result.success, true);
    assert.equal(result.cleanup_confirmed, true);
  }
  const worker = runningWorker({ chunks: [{ seq: 1, stream: 'stdout', text: 'x' }] });
  const broker = new ExecutionBroker({ userDataPath: fixture(t), request: worker.request, wait: async () => {} });
  await broker.prepare();
  const result = await broker.execute({ command: 'true' }, { onOutput: () => { throw new Error('consumer fault'); } });
  assert.equal(result.success, true);
  assert.equal(worker.seen.filter((call) => call.operation === 'output').length, 1);
});

test('a job env rides the one submit and is in no receipt; a bad one never contacts the worker', async (t) => {
  let state = ready();
  const calls = [];
  const directory = fixture(t);
  // The shared broker as the desktop sandbox builds it; the hosted adapter refuses an env (below).
  const { ExecutionBroker: SharedBroker } = require('../../services/execution/execution-broker');
  const { writeJson } = require('../../services/host/durable-json');
  const broker = new SharedBroker({ userDataPath: directory, readReceiptImpl: readReceipt, writeReceiptImpl: writeJson, request: async (operation, fields) => {
    calls.push({ operation, fields });
    if (operation === 'submit') state = ready(state.incarnation === OLD ? NEXT : OLD,
      { ...terminal(fields.job_id), incarnation: state.incarnation });
    return state;
  } });
  await broker.prepare();
  await broker.execute({ command: 'true' }, { env: { APP_ENV: 'value-that-must-not-be-stored' } });
  const submits = calls.filter((call) => call.operation === 'submit');
  assert.deepEqual(submits[0].fields.env, { APP_ENV: 'value-that-must-not-be-stored' });
  assert.equal(calls.filter((call) => call.operation !== 'submit').some((call) => 'env' in (call.fields || {})), false);
  await broker.execute({ command: 'true' });
  assert.equal('env' in calls.findLast((call) => call.operation === 'submit').fields, false);
  const stored = fs.readdirSync(directory, { recursive: true })
    .map((name) => path.join(directory, String(name))).filter((file) => fs.statSync(file).isFile())
    .map((file) => fs.readFileSync(file, 'utf8')).join('\n');
  assert.equal(stored.includes('value-that-must-not-be-stored'), false);
  const count = calls.length;
  for (const env of [{}, { 'BAD NAME': '1' }, { A: 1 }, 'A=1']) {
    await assert.rejects(broker.execute({ command: 'true' }, { env }), /sandbox_env_invalid/);
  }
  const hosted = new ExecutionBroker({ userDataPath: fixture(t), request: async (operation, fields) => { calls.push({ operation, fields }); return ready(); } });
  await hosted.prepare();
  const before = calls.length;
  await assert.rejects(hosted.execute({ command: 'true' }, { env: { APP_ENV: 'dev' } }), /sandbox_env_invalid/);
  assert.equal(calls.length, before);
  assert.equal(calls.length > count, true);
});
