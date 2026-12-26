'use strict';

// new-test-file: Row 236 W0 adds the service-side benchmark scripts under scripts/observe/row236/. This is a new
// surface (measurement scripts, not production code): each script runs once at its small scale and its JSON output
// is checked for shape. The renderer and Python benchmarks have their own test files.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const REPO_ROOT = path.resolve(__dirname, '..');
const BENCH_DIR = path.join(REPO_ROOT, 'scripts', 'observe', 'row236');
const METRIC_KEYS = ['max', 'median', 'metric', 'min', 'runs', 'spread_pct', 'unit'];
const UNITS = new Set(['ms', 'count', 'bytes', 'MiB']);

function runBench(name, expectedMetrics) {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-row236-bench-test-'));
  try {
    const jsonPath = path.join(outDir, 'out.json');
    const result = spawnSync(process.execPath, [path.join(BENCH_DIR, name), '--runs', '1', '--scale', 'small', '--json', jsonPath], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 60_000,
    });
    assert.equal(result.status, 0, `${name} exited ${result.status}: ${result.stderr}`);
    const lines = result.stdout.trim().split('\n').map((line) => JSON.parse(line));
    if (lines.length === 1 && lines[0].skipped) return lines;
    assert.deepEqual(lines.map((line) => line.metric), expectedMetrics);
    for (const line of lines) {
      assert.deepEqual(Object.keys(line).sort(), METRIC_KEYS);
      assert.ok(UNITS.has(line.unit), `${line.metric} unit ${line.unit}`);
      assert.equal(line.runs.length, 1);
      assert.ok(line.runs.every((value) => Number.isFinite(value) && value >= 0), `${line.metric} runs ${line.runs}`);
      assert.ok(line.min <= line.median && line.median <= line.max, `${line.metric} ordering`);
      assert.equal(line.spread_pct, 0);
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(jsonPath, 'utf8')), lines);
    return lines;
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}

const byMetric = (lines) => Object.fromEntries(lines.map((line) => [line.metric, line]));

test('bench-budgets reports the round cost of the first and last rounds and the total', () => {
  const lines = runBench('bench-budgets.js', ['budgets_round_ms_first_100', 'budgets_round_ms_last_100', 'budgets_total_ms']);
  const metrics = byMetric(lines);
  assert.ok(metrics.budgets_total_ms.median > 0);
});

test('bench-team-tickets reports the index, a page, a find and a change of one project', () => {
  runBench('bench-team-tickets.js', ['tickets_open_rebuild_ms', 'tickets_rebuild_longest_hold_ms', 'tickets_checkpoint_ms', 'tickets_open_checkpoint_ms', 'tickets_rows_heap_mib',
    'tickets_first_page_ms', 'tickets_closed_page_ms', 'tickets_find_ms', 'tickets_change_first_ms', 'tickets_change_ms']);
});

test('bench-team-host reports static-asset memory and unified-search latency over a built profile', () => {
  const lines = runBench('bench-team-host.js', [
    'team_host_static_assets_rss_bytes', 'team_host_static_assets_ms', 'team_unified_search_ms', 'team_unified_search_ms_common',
    'team_unified_search_ms_rare', 'team_unified_search_ms_none', 'team_unified_search_partial_count', 'team_unified_search_profile_messages',
  ]);
  const metrics = byMetric(lines);
  assert.equal(metrics.team_unified_search_profile_messages.median, 500);
  assert.equal(metrics.team_unified_search_partial_count.median, 0);
  assert.equal(metrics.team_host_static_assets_rss_bytes.unit, 'bytes');
});

test('bench-git-scope counts the Git subprocesses of repeated reads, or skips when git is absent', () => {
  const lines = runBench('bench-git-scope.js', ['git_reads_subprocess_count', 'git_reads_ms']);
  if (lines[0].skipped) {
    assert.equal(lines[0].skipped, 'git not on PATH');
    return;
  }
  assert.ok(byMetric(lines).git_reads_subprocess_count.median > 0);
});

test('bench-ide-probes reports the first and repeated cost of the setup and language-server probes', () => {
  runBench('bench-ide-probes.js', [
    'ide_setup_probe_ms_first', 'ide_setup_probe_ms_repeat', 'ide_lsp_probe_ms_first', 'ide_lsp_probe_ms_repeat',
  ]);
});
