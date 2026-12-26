'use strict';

// new-test-file: services/hf-download-retry.js is a new module shared by two callers; these cases pin its contract directly.

const test = require('node:test');
const assert = require('node:assert/strict');

const { downloadWithRetry, CHEAP_REHASH_BYTES, DEFAULT_RETRY_DELAYS_MS } = require('../services/hf-download-retry');

const OK = { ok: true, partialPath: 'p', resumed: true };

function scripted(...results) {
  const calls = [];
  const download = async (options) => {
    calls.push(options);
    return results[Math.min(calls.length - 1, results.length - 1)];
  };
  return { download, calls };
}

test('the default backoff is 2 s then 5 s, so a file gets three attempts', () => {
  assert.deepEqual([...DEFAULT_RETRY_DELAYS_MS], [2000, 5000]);
});

test('a transient failure is retried with the same options until it succeeds', async () => {
  const { download, calls } = scripted({ ok: false, reason: 'download_inactivity' }, { ok: false, reason: 'response_timeout' }, OK);
  const seen = [];
  const options = { url: 'u' };
  assert.deepEqual(await downloadWithRetry(download, options, { delaysMs: [0, 0], onRetry: (fields) => seen.push(fields) }), OK);
  assert.equal(calls.length, 3);
  assert.ok(calls.every((call) => call === options));
  assert.deepEqual(seen, [{ reason: 'download_inactivity', attempt: 1 }, { reason: 'response_timeout', attempt: 2 }]);
});

test('the last failure is returned unchanged after the attempts run out', async () => {
  const failure = { ok: false, reason: 'download_inactivity' };
  const { download, calls } = scripted(failure);
  assert.equal(await downloadWithRetry(download, {}, { delaysMs: [0, 0] }), failure);
  assert.equal(calls.length, 3);
  assert.equal((await downloadWithRetry(scripted(failure).download, {}, { delaysMs: [] })).reason, 'download_inactivity');
});

test('only transient reasons are retried', async () => {
  for (const reason of ['hf_gated', 'not_found', 'sha256_mismatch', 'insufficient_space', 'size_mismatch', 'content_range_mismatch',
    'byte_overflow', 'url_rejected', 'invalid_pin', 'partial_rejected', 'redirect_host_rejected', 'cancelled']) {
    const { download, calls } = scripted({ ok: false, reason });
    assert.equal((await downloadWithRetry(download, {}, { delaysMs: [0, 0] })).reason, reason);
    assert.equal(calls.length, 1, reason);
  }
});

test('an aborted signal ends the job as cancelled, before and during the wait', async () => {
  const before = new AbortController();
  const stalled = { ok: false, reason: 'download_inactivity' };
  const first = scripted(stalled);
  const wasAborted = async (options) => { before.abort(); return first.download(options); };
  assert.deepEqual(await downloadWithRetry(wasAborted, {}, { delaysMs: [0], signal: before.signal }), { ok: false, reason: 'cancelled' });
  assert.equal(first.calls.length, 1);

  const during = new AbortController();
  const second = scripted(stalled);
  const running = downloadWithRetry(second.download, {}, { delaysMs: [600_000], signal: during.signal });
  while (second.calls.length < 1) await new Promise((resolve) => setImmediate(resolve));
  during.abort();
  assert.deepEqual(await running, { ok: false, reason: 'cancelled' });
  assert.equal(second.calls.length, 1);
});

test('a hook that aborts before the retry stops it; a throwing hook does not', async () => {
  const stalled = { ok: false, reason: 'response_timeout' };
  const controller = new AbortController();
  const stopped = scripted(stalled);
  assert.deepEqual(await downloadWithRetry(stopped.download, {}, {
    delaysMs: [0], signal: controller.signal, beforeRetry: () => controller.abort(),
  }), { ok: false, reason: 'cancelled' });
  assert.equal(stopped.calls.length, 1);

  const throwing = scripted(stalled, OK);
  const boom = () => { throw new Error('hook'); };
  assert.deepEqual(await downloadWithRetry(throwing.download, {}, { delaysMs: [0], beforeRetry: boom, onRetry: boom }), OK);
  assert.equal(throwing.calls.length, 2);
});

test('a result with no reason counts as a dropped connection', async () => {
  const { download, calls } = scripted({ ok: false }, OK);
  assert.deepEqual(await downloadWithRetry(download, {}, { delaysMs: [0] }), OK);
  assert.equal(calls.length, 2);
});

test('an attempt that added nothing to a large partial is not retried; one that made progress is', async () => {
  const fsWith = (sizes) => ({ promises: { lstat: async () => ({ isFile: () => true, size: sizes.shift() }) } });
  const stalled = { ok: false, reason: 'download_failed' };
  const big = CHEAP_REHASH_BYTES;
  const idle = scripted(stalled, OK);
  assert.equal(await downloadWithRetry(idle.download, { fsImpl: fsWith([big, big]) }, { delaysMs: [0, 0] }), stalled);
  assert.equal(idle.calls.length, 1, 'no re-hash of a large partial for an attempt that made no progress');
  const moving = scripted(stalled, OK);
  assert.deepEqual(await downloadWithRetry(moving.download, { fsImpl: fsWith([big, big + 1, big + 1]) }, { delaysMs: [0, 0] }), OK);
  assert.equal(moving.calls.length, 2);
  const small = scripted(stalled, OK);
  assert.deepEqual(await downloadWithRetry(small.download, { fsImpl: fsWith([10, 10, 10]) }, { delaysMs: [0, 0] }), OK);
  assert.equal(small.calls.length, 2, 'a small partial is cheap to re-hash, so it is retried');
});
