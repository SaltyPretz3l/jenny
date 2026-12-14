'use strict';

// new-test-file: a new surface, the Row 236 W0 renderer benchmark scripts under scripts/observe/row236/
// (no existing test file covers them). Each case runs one script with `--runs 1 --scale small` in a child
// process and checks the metric lines it prints and the file it writes with --json.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT_DIR = path.join(ROOT, 'scripts', 'observe', 'row236');
const UNITS = new Set(['ms', 'count', 'bytes']);
const SCRIPT_TIMEOUT_MS = 18000;

function runBench(t, name) {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'row236-bench-test-'));
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));
  const jsonPath = path.join(outDir, `${name}.json`);
  const result = spawnSync(process.execPath, [
    path.join(SCRIPT_DIR, `${name}.js`), '--runs', '1', '--scale', 'small', '--json', jsonPath,
  ], { cwd: ROOT, encoding: 'utf8', timeout: SCRIPT_TIMEOUT_MS });
  assert.equal(result.status, 0, `${name} exited ${result.status}: ${result.stderr || result.error}`);
  const lines = result.stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const written = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  assert.deepEqual(written, lines, `${name}: --json holds the same metrics that were printed`);
  return new Map(lines.map((line) => [line.metric, line]));
}

function assertMetricShape(metrics) {
  for (const [name, line] of metrics) {
    assert.ok(UNITS.has(line.unit), `${name}: unit ${line.unit}`);
    assert.ok(Array.isArray(line.runs) && line.runs.length >= 1, `${name}: runs`);
    for (const key of ['median', 'min', 'max', 'spread_pct']) {
      assert.equal(typeof line[key], 'number', `${name}: ${key} is a number`);
      assert.ok(Number.isFinite(line[key]), `${name}: ${key} is finite`);
    }
    assert.ok(line.min <= line.median && line.median <= line.max, `${name}: min <= median <= max`);
  }
}

function assertHas(metrics, names) {
  for (const name of names) assert.ok(metrics.has(name), `missing metric ${name}; got ${[...metrics.keys()].join(', ')}`);
}

test('bench-boot-assets reports static boot counts and the harness boot time', (t) => {
  const metrics = runBench(t, 'bench-boot-assets');
  assertMetricShape(metrics);
  assertHas(metrics, ['boot_css_files', 'boot_css_bytes', 'boot_script_count', 'boot_script_bytes', 'boot_feature_script_count', 'harness_boot_ms']);
  assert.ok(metrics.get('boot_css_files').median > 18, 'the @import chain adds files beyond the index.html links');
  assert.ok(metrics.get('boot_script_count').median > 0);
  assert.ok(metrics.get('boot_feature_script_count').median <= metrics.get('boot_script_count').median);
  assert.equal(metrics.get('boot_css_bytes').unit, 'bytes');
});

test('bench-file-preview-ticks reports the 100-tick cost and the body build counts', (t) => {
  const metrics = runBench(t, 'bench-file-preview-ticks');
  assertMetricShape(metrics);
  assertHas(metrics, ['file_preview_100_ticks_ms', 'file_preview_body_builds']);
  assert.ok(metrics.get('file_preview_body_builds').median >= 0);
});

test('bench-chat-reopen reopens a persisted chat through the real renderer', (t) => {
  const metrics = runBench(t, 'bench-chat-reopen');
  assertMetricShape(metrics);
  assertHas(metrics, ['chat_reopen_40_ms', 'chat_reopen_40_articles']);
  assert.ok(metrics.get('chat_reopen_40_articles').median > 0, 'the thread mounted articles');
});

test('bench-session-messages times the same and append lanes', (t) => {
  const metrics = runBench(t, 'bench-session-messages');
  assertMetricShape(metrics);
  assertHas(metrics, ['set_session_messages_same_ms', 'set_session_messages_append_ms']);
});

test('bench-chats-sidebar renders date and project mode and counts the project rows', (t) => {
  const metrics = runBench(t, 'bench-chats-sidebar');
  assertMetricShape(metrics);
  assertHas(metrics, ['chats_sidebar_date_ms', 'chats_sidebar_project_ms', 'chats_sidebar_project_rows']);
  assert.ok(metrics.get('chats_sidebar_project_rows').median > 0, 'project mode rendered rows');
});

test('bench-outline-cursor moves the cursor across a mounted outline', (t) => {
  const metrics = runBench(t, 'bench-outline-cursor');
  assertMetricShape(metrics);
  assertHas(metrics, ['outline_cursor_move_ms']);
});

// Row 239 F0: the long-turn row bench lives beside the row 236 folder and prints one JSON object, not metric lines.
test('bench-long-turn-rows builds a turn of K tool rows and keeps every row in the markup', () => {
  const result = spawnSync(process.execPath, [
    path.join(ROOT, 'scripts/observe/bench-long-turn-rows.js'), '--scale', 'small', '--json',
  ], { cwd: ROOT, encoding: 'utf8', timeout: SCRIPT_TIMEOUT_MS });
  assert.equal(result.status, 0, `bench-long-turn-rows exited ${result.status}: ${result.stderr || result.error}`);
  const { results } = JSON.parse(result.stdout);
  assert.deepEqual(results.map((entry) => entry.rows), [10, 30]);
  for (const entry of results) {
    assert.ok(entry.row_wrappers >= entry.rows, `K=${entry.rows} kept ${entry.row_wrappers} rows`);
    assert.ok(Number.isFinite(entry.median_ms) && entry.median_ms >= 0);
  }
  assert.ok(results[1].output_chars > results[0].output_chars, 'more rows produce more markup');
});
