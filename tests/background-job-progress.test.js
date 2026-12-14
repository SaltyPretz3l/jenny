'use strict';

// Row 96: progress.json reader for background test jobs
// (services/main/background-job-progress.js). The file is workspace-writable,
// so every field is untrusted.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  MAX_PROGRESS_FILE_BYTES,
  readBoundedTextFile,
  readJobProgress,
} = require('../services/main/background-job-progress');

const JOB_ID = 'abc123def456';

function read(payload, jobId = JOB_ID) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return readJobProgress('p/progress.json', { jobId, readFileImpl: () => ({ ok: true, text }) });
}

function valid(overrides = {}) {
  return {
    schema_version: 1, job_id: JOB_ID, runner: 'pytest', total_unit: 'tests', percent: 54.5, done: 8677,
    total: 16068, failed: 3, skipped: 65, failure_marks: [0.1, 0.9], failures: ['t1'], updated_at_ms: 1,
    ...overrides,
  };
}

test('reads a valid file and drops unknown keys', () => {
  assert.deepEqual(read(valid({ secret: 'x' })), {
    percent: 54.5, done: 8677, total: 16068, totalUnit: 'tests', failed: 3, failureMarks: [0.1, 0.9], view: null,
  });
});

test('null total and percent stay null', () => {
  const out = read(valid({ total: null, percent: null, total_unit: 'files' }));
  assert.equal(out.total, null);
  assert.equal(out.percent, null);
  assert.equal(out.totalUnit, 'files');
});

test('wrong schema_version or mismatched job_id is rejected', () => {
  assert.equal(read(valid({ schema_version: 2 })), null);
  assert.equal(read(valid({ schema_version: '1' })), null);
  assert.equal(read(valid({ job_id: 'ffffffffffff' })), null);
  assert.equal(read(valid({ job_id: undefined })), null);
  assert.equal(read(valid(), 'ffffffffffff'), null);
});

test('malformed, non-object and unreadable files give null', () => {
  assert.equal(read('{nope'), null);
  assert.equal(read('[]'), null);
  assert.equal(read('"x"'), null);
  assert.equal(read('null'), null);
  assert.equal(readJobProgress('p', { jobId: JOB_ID, readFileImpl: () => ({ ok: false, reason: 'not_found' }) }), null);
  assert.equal(readJobProgress('p', { jobId: JOB_ID, readFileImpl: () => { throw new Error('boom'); } }), null);
});

test('hostile values are clamped', () => {
  const out = read(valid({
    percent: 900, done: -4, total: 1e300, failed: 'many', total_unit: '<b>',
    failure_marks: [-1, 0.5, 5, 'x', null, NaN, ...Array.from({ length: 100 }, () => 0.25)],
  }));
  assert.equal(out.percent, 100);
  assert.equal(out.done, 0);
  assert.equal(out.total, Number.MAX_SAFE_INTEGER);
  assert.equal(out.failed, 0);
  assert.equal(out.totalUnit, 'tests');
  assert.equal(out.failureMarks.length, 50);
  assert.deepEqual(out.failureMarks.slice(0, 3), [0, 0.5, 1]);
  assert.equal(read(valid({ percent: -3 })).percent, 0);
  assert.equal(read(valid({ percent: 'half' })).percent, null);
  assert.deepEqual(read(valid({ failure_marks: 'nope' })).failureMarks, []);
});

test('the default reader refuses a file over the 64 KB cap and a missing file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-progress-'));
  try {
    const file = path.join(dir, 'progress.json');
    fs.writeFileSync(file, JSON.stringify(valid()));
    assert.equal(readJobProgress(file, { jobId: JOB_ID }).done, 8677);
    fs.writeFileSync(file, JSON.stringify(valid({ pad: 'x'.repeat(MAX_PROGRESS_FILE_BYTES) })));
    assert.equal(readJobProgress(file, { jobId: JOB_ID }), null);
    assert.deepEqual(readBoundedTextFile(file, MAX_PROGRESS_FILE_BYTES), { ok: false, reason: 'too_large' });
    assert.deepEqual(readBoundedTextFile(path.join(dir, 'missing.json'), 16), { ok: false, reason: 'not_found' });
    assert.equal(readJobProgress(path.join(dir, 'missing.json'), { jobId: JOB_ID }), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('MAX_PROGRESS_FILE_BYTES is 64 KB, the sidecar writer\'s cap', () => {
  assert.equal(MAX_PROGRESS_FILE_BYTES, 65536);
});

// 2026-12-14 review F3: the timeline test viewer paints background jobs from
// `view`, re-bounded by the foreground path's own trust boundary.
const VIEW = {
  runner: 'pytest', unit: 'order', total: 100, total_unit: 'tests', done: 2, tests: 2, passed: 1, failed: 1,
  skipped: 0, percent: 2, elapsed_ms: 1500, eta_ms: 60000, stage: 0,
  failures: [{ file: 'tests/a.py', name: 't2', at: 0.02 }], grid: { count: 100, group: 1, px: 6, states: 'pf' },
};

test('the view is normalized like a foreground test_progress event', () => {
  const out = read(valid({ view: { ...VIEW, labels: ['tests/a.py'], labels_from: 0, secret: 'x' } }));
  assert.equal(out.done, 8677, 'the top-level progress is unchanged');
  assert.equal(out.view.runner, 'pytest');
  assert.deepEqual([out.view.tests, out.view.passed, out.view.failed, out.view.elapsedMs, out.view.etaMs],
    [2, 1, 1, 1500, 60000]);
  assert.deepEqual(out.view.failures, [{ file: 'tests/a.py', name: 't2', at: 0.02 }]);
  assert.deepEqual(out.view.grid, { count: 100, group: 1, px: 6, states: `pf${'-'.repeat(98)}` });
  assert.deepEqual(out.view.labels, [], 'no labels ride on a background view');
  assert.equal(Object.hasOwn(out.view, 'secret'), false);
});

test('a malformed or absent view reads as null while the top-level progress still reads', () => {
  for (const view of [undefined, null, 'x', [], { ...VIEW, runner: 'jest' }, { ...VIEW, unit: '<b>' }]) {
    const out = read(valid({ view }));
    assert.equal(out.view, null, JSON.stringify(view));
    assert.equal(out.percent, 54.5);
  }
  const hostile = read(valid({ view: { ...VIEW, grid: { count: 1e9, states: 'z'.repeat(10) }, failures: Array(80).fill({ name: 'n'.repeat(500) }) } }));
  assert.equal(hostile.view.grid.count, 2500);
  assert.equal(hostile.view.failures.length, 50);
  assert.equal(hostile.view.failures[0].name.length, 160);
});

test('an oversized file with a view is refused whole, never half-read', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-progress-view-'));
  try {
    const file = path.join(dir, 'progress.json');
    fs.writeFileSync(file, JSON.stringify(valid({ view: VIEW })));
    assert.equal(readJobProgress(file, { jobId: JOB_ID }).view.total, 100);
    fs.writeFileSync(file, JSON.stringify(valid({ view: { ...VIEW, grid: { ...VIEW.grid, states: 'p'.repeat(MAX_PROGRESS_FILE_BYTES) } } })));
    assert.equal(readJobProgress(file, { jobId: JOB_ID }), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a view whose clock alone moved is not progress moving (no push per poll)', () => {
  const { progressChangeKey } = require('../services/main/background-job-progress');
  const base = { percent: 2, done: 2, view: { done: 2, elapsedMs: 1000, etaMs: 9000 } };
  assert.equal(progressChangeKey({ ...base, view: { ...base.view, elapsedMs: 2500, etaMs: 7000 } }), progressChangeKey(base));
  assert.notEqual(progressChangeKey({ ...base, view: { ...base.view, done: 3 } }), progressChangeKey(base));
  assert.equal(progressChangeKey(null), 'null');
});
