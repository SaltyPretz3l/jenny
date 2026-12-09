'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { encodeEnvelope, decodeEnvelope, validateResponse } = require('../../services/host/worker-transport');
const key = randomBytes(32);
const ID = '11111111-1111-4111-8111-111111111111';
test('signed envelopes round-trip UTF-8 commands without shell interpolation', () => {
  const request = { schema_version: 1, request_id: ID, operation: 'submit',
    command: 'printf "$HOME é›ª\\n"; echo $(literal)' };
  assert.deepEqual(decodeEnvelope(encodeEnvelope(request, key).trimEnd(), key), request);
});
test('changed payload, wrong key and malformed envelopes are rejected', () => {
  const wire = encodeEnvelope({ operation: 'status' }, key);
  assert.throws(() => decodeEnvelope(wire, randomBytes(32)), /authentication_failed/);
  const modified = JSON.parse(wire);
  modified.payload = Buffer.from('{"operation":"submit"}').toString('base64');
  assert.throws(() => decodeEnvelope(JSON.stringify(modified), key), /authentication_failed/);
  for (const invalid of ['{}', '{"payload":{},"mac":"x"}', 'not-json',
    JSON.stringify({ ...JSON.parse(wire), extra: true })]) {
    assert.throws(() => decodeEnvelope(invalid, key), /response_invalid/);
  }
});
test('responses are bound to request identity and closed versioned schemas', () => {
  const request = { request_id: ID, operation: 'status' };
  const value = { schema_version: 1, request_id: ID, ok: true, incarnation: ID,
    phase: 'ready', job_id: null, previous_result: null };
  assert.equal(validateResponse(value, request), value);
  for (const changes of [{ schema_version: 2 }, { request_id: 'other' }, { phase: 'unknown' },
    { previous_result: {} }, { unknown: true }, { job_id: ID }, { phase: 'running' }]) {
    assert.throws(() => validateResponse({ ...value, ...changes }, request), /worker_/);
  }
  assert.throws(() => validateResponse({ schema_version: 1, request_id: ID, ok: true,
    accepted: false }, { ...request, operation: 'submit' }), /acknowledgement_invalid/);
});


test('worker output budget counts final UTF-8 bytes and forbids a current-incarnation receipt', () => {
  const { validateResult, MAX_OUTPUT_BYTES } = require('../../services/host/worker-transport');
  const other = '22222222-2222-4222-8222-222222222222';
  const result = { schema_version: 1, incarnation: ID, job_id: other, status: 'completed',
    exit_code: 0, stdout: 'x'.repeat(MAX_OUTPUT_BYTES), stderr: '', output_truncated: false, reason: null };
  assert.equal(validateResult(result), result);
  assert.throws(() => validateResult({ ...result, stderr: 'x' }), /worker_result_invalid/);
  assert.throws(() => validateResponse({ schema_version: 1, request_id: ID, ok: true,
    incarnation: ID, phase: 'ready', job_id: null, previous_result: result },
  { operation: 'status', request_id: ID }), /worker_status_invalid/);
  const wire = encodeEnvelope(result, key, { response: true });
  assert.deepEqual(decodeEnvelope(wire, key, { response: true }), result);
});

test('output request keys are exact and its cursor is a safe non-negative integer', () => {
  const { validateRequest } = require('../../services/host/worker-transport');
  const request = { schema_version: 1, request_id: ID, operation: 'output', incarnation: ID,
    job_id: ID, after_seq: 0 };
  assert.equal(validateRequest(request), request);
  assert.equal(validateRequest({ ...request, after_seq: 9 }).after_seq, 9);
  const { after_seq: _omitted, ...missing } = request;
  for (const changed of [missing, { ...request, extra: true }]) {
    assert.throws(() => validateRequest(changed), /worker_request_keys_invalid/);
  }
  for (const afterSeq of [-1, 1.5, '1', null, Number.MAX_SAFE_INTEGER + 1, NaN]) {
    assert.throws(() => validateRequest({ ...request, after_seq: afterSeq }), /worker_request_after_seq_invalid/);
  }
  assert.throws(() => validateRequest({ ...request, job_id: 'x' }), /worker_request_identity_invalid/);
});

test('output responses are closed, ordered, canonical and bounded', () => {
  const { decodeOutputChunks } = require('../../services/host/worker-transport');
  const request = { request_id: ID, operation: 'output', incarnation: ID, job_id: ID, after_seq: 2 };
  const b64 = (text) => Buffer.from(text).toString('base64');
  const value = { schema_version: 1, request_id: ID, ok: true, job_id: ID, next_seq: 4, done: false,
    chunks: [{ seq: 3, stream: 'stdout', data_b64: b64('hi') }, { seq: 4, stream: 'stderr', data_b64: b64('\u00e9') }] };
  assert.equal(validateResponse(value, request), value);
  assert.deepEqual(decodeOutputChunks(value).map((c) => [c.seq, c.stream, c.bytes.toString('utf8')]),
    [[3, 'stdout', 'hi'], [4, 'stderr', '\u00e9']]);
  const empty = { ...value, chunks: [], next_seq: 2, done: true };
  assert.equal(validateResponse(empty, request), empty);
  const big = Buffer.alloc(64 * 1024, 97).toString('base64');
  const full = { ...value, next_seq: 3, chunks: [{ seq: 3, stream: 'stdout', data_b64: big }] };
  assert.equal(validateResponse(full, request), full);
  const chunk = (seq, data = 'a') => ({ seq, stream: 'stdout', data_b64: b64(data) });
  for (const changes of [
    { unknown: true }, { done: 'yes' }, { job_id: '22222222-2222-4222-8222-222222222222' },
    { next_seq: 5 }, { next_seq: 3 }, { chunks: [] }, { chunks: 'x' },
    { chunks: [chunk(4), chunk(3)], next_seq: 3 }, { chunks: [chunk(3), chunk(3)], next_seq: 3 },
    { chunks: [chunk(2)], next_seq: 2 }, { chunks: [{ ...chunk(3), stream: 'stdin' }], next_seq: 3 },
    { chunks: [{ ...chunk(3), extra: 1 }], next_seq: 3 }, { chunks: [{ seq: 3, stream: 'stdout' }], next_seq: 3 },
    { chunks: [chunk(3, '')], next_seq: 3 },
    { chunks: [{ ...chunk(3), data_b64: 'aGk' }], next_seq: 3 },
    { chunks: [{ ...chunk(3), data_b64: 'aGl=' }], next_seq: 3 },
    { chunks: [{ ...chunk(3), data_b64: 'a G k =' }], next_seq: 3 },
    { chunks: [{ seq: 3, stream: 'stdout', data_b64: Buffer.alloc(64 * 1024 + 1, 97).toString('base64') }], next_seq: 3 },
    { chunks: [chunk(3, 'x'.repeat(40000)), chunk(4, 'x'.repeat(40000))], next_seq: 4 },
  ]) {
    assert.throws(() => validateResponse({ ...value, ...changes }, request), /worker_output_invalid/);
  }
  assert.throws(() => validateResponse({ schema_version: 1, request_id: ID, ok: false, error: 'unknown_operation' },
    request), (error) => error.reason === 'unknown_operation');
});

test('a submit may carry a bounded env; no other request may', () => {
  const { validateRequest, validateEnv, fitEnv, MAX_ENV_VARS, MAX_ENV_VALUE_BYTES, MAX_ENV_BYTES } = require('../../services/execution/worker-protocol');
  const submit = { schema_version: 1, request_id: ID, operation: 'submit', incarnation: ID, job_id: ID,
    command: 'true', cwd: '.', input_root: '.', timeout_seconds: 1 };
  assert.equal(validateRequest(submit), submit);
  assert.deepEqual(validateRequest({ ...submit, env: { APP_ENV: 'dev', _x1: '' } }).env, { APP_ENV: 'dev', _x1: '' });
  const big = Object.fromEntries(Array.from({ length: MAX_ENV_VARS + 1 }, (_, index) => [`V${index}`, '1']));
  const heavy = Object.fromEntries(Array.from({ length: 9 }, (_, index) => [`H${index}`, 'x'.repeat(MAX_ENV_VALUE_BYTES)]));
  for (const env of [{}, [], 'A=1', null, { A: 1 }, { 'BAD NAME': '1' }, { '1A': '1' }, { A: 'x\0y' },
    { A: 'x'.repeat(MAX_ENV_VALUE_BYTES + 1) }, big, heavy]) {
    assert.throws(() => validateRequest({ ...submit, env }), /sandbox_env_invalid/);
    assert.throws(() => validateEnv(env), /sandbox_env_invalid/);
  }
  assert.throws(() => validateRequest({ ...submit, extra: true }), /worker_request_keys_invalid/);
  for (const operation of ['status', 'cancel']) {
    const request = operation === 'status' ? { schema_version: 1, request_id: ID, operation }
      : { schema_version: 1, request_id: ID, operation, incarnation: ID, job_id: ID };
    assert.throws(() => validateRequest({ ...request, env: { A: '1' } }), /worker_request_keys_invalid/);
  }
  // What fits is kept whole; what does not is left out, never cut.
  assert.equal(fitEnv(null), null);
  assert.equal(fitEnv({ 'BAD NAME': '1', NUMBER: 7 }), null);
  assert.deepEqual(fitEnv({ GOOD: 'yes', HUGE: 'x'.repeat(MAX_ENV_VALUE_BYTES + 1), 'BAD NAME': 'x' }), { GOOD: 'yes' });
  assert.equal(Object.keys(fitEnv(big)).length, MAX_ENV_VARS);
  const kept = fitEnv(heavy);
  assert.ok(Object.entries(kept).reduce((sum, [name, value]) => sum + name.length + value.length, 0) <= MAX_ENV_BYTES);
  assert.doesNotThrow(() => validateEnv(kept));
});
