'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  collectTreePids,
  formatSummary,
  linearSlopePerHour,
  parseLinuxProcStat,
  parseLinuxProcStatus,
  runSoak,
  sampleLinuxProcessTree,
  sampleProfileDisk,
  summarizeFile,
  summarizeSamples,
} = require('../scripts/observe/uptime-soak');

test('parses Linux /proc stat (including spaces/parens in comm) and status files', () => {
  const stat = parseLinuxProcStat('4210 (jenny team (v2)) S 4200 4200 4200 0 -1 4194304 100 0 0 0 150 50 0 0 20 0 4 0 1000 0 0');
  assert.deepEqual(stat, { pid: 4210, ppid: 4200, name: 'jenny team (v2)', cpuMs: 2000 });
  const status = parseLinuxProcStatus('Name:\tnode\nVmSize:\t  819200 kB\nVmRSS:\t   92160 kB\nThreads:\t7\n');
  assert.deepEqual(status, { name: 'node', rssBytes: 92160 * 1024, vmSizeBytes: 819200 * 1024, threads: 7 });
});

test('collectTreePids walks only root and descendants and sampleLinuxProcessTree aggregates /proc fixture', (t) => {
  const fakeProc = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-fake-proc-'));
  t.after(() => fs.rmSync(fakeProc, { recursive: true, force: true }));
  const addProc = (pid, ppid, name, rssKb, fds) => {
    const dir = path.join(fakeProc, String(pid));
    fs.mkdirSync(path.join(dir, 'fd'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'stat'), `${pid} (${name}) S ${ppid} 1 1 0 -1 0 0 0 0 0 10 5 0 0 20 0 2 0 100 0 0`);
    fs.writeFileSync(path.join(dir, 'status'), `Name:\t${name}\nVmRSS:\t${rssKb} kB\nVmSize:\t${rssKb * 2} kB\nThreads:\t2\n`);
    for (let i = 0; i < fds; i += 1) fs.writeFileSync(path.join(dir, 'fd', String(i)), '');
  };
  addProc(100, 1, 'node', 50000, 10);
  addProc(101, 100, 'jenny-team-bridge', 12000, 6);
  addProc(200, 1, 'other', 99999, 50);

  assert.deepEqual(collectTreePids(100, [
    { pid: 100, ppid: 1 }, { pid: 101, ppid: 100 }, { pid: 200, ppid: 1 },
  ]).sort(), [100, 101]);

  const sample = sampleLinuxProcessTree(100, fakeProc);
  assert.equal(sample.proc_count, 2);
  assert.equal(sample.rss_bytes, 62000 * 1024);
  assert.equal(sample.handles, 16);
  assert.equal(sample.threads, 4);
  assert.equal(sample.cpu_ms, 300);
});

test('sampleProfileDisk measures session-runtime, logs, and WAL files without mutating anything', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-soak-profile-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'session-runtime', 'work'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'session-runtime-budgets', 'a'.repeat(64)), { recursive: true });
  fs.mkdirSync(path.join(dir, 'logs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'session-runtime', 'index.json'), 'x'.repeat(2048));
  fs.writeFileSync(path.join(dir, 'session-runtime', 'work', 'w1.json'), '{}');
  fs.writeFileSync(path.join(dir, 'logs', 'host.log'), 'y'.repeat(1024));
  fs.writeFileSync(path.join(dir, 'memory.db-wal'), 'z'.repeat(4096));

  const disk = sampleProfileDisk(dir);
  assert.equal(disk.runtime_index_bytes, 2048);
  assert.equal(disk.runtime_work_files, 1);
  assert.equal(disk.runtime_budget_roots, 1);
  assert.equal(disk.runtime_lineage_roots, 0);
  assert.equal(disk.host_log_bytes, 1024);
  assert.equal(disk.logs_bytes, 1024);
  assert.equal(disk.sqlite_wal_bytes, 4096);
});

test('summarizeSamples detects flat HEALTHY runs and flags rising RSS as LEAK_SUSPECT', () => {
  const t0 = Date.parse('2026-12-10T00:00:00.000Z');
  const flat = Array.from({ length: 6 }, (_, i) => ({
    ts_ms: t0 + i * 600_000,
    cpu_pct: 0.4,
    proc: { alive: true, rss_bytes: 80 * 1024 * 1024, handles: 40 },
    disk: { profile_total_bytes: 100 * 1024, sqlite_wal_bytes: 0, logs_bytes: 4096 },
  }));
  const healthy = summarizeSamples(flat);
  assert.equal(healthy.verdict, 'HEALTHY');
  assert.equal(healthy.rss_slope_mib_per_hr, 0);
  assert.match(formatSummary(healthy), /HEALTHY/);

  const leaking = Array.from({ length: 6 }, (_, i) => ({
    ts_ms: t0 + i * 600_000,
    cpu_pct: 1.0,
    proc: { alive: true, rss_bytes: (80 + i * 4) * 1024 * 1024, handles: 40 + i * 5 },
    disk: { profile_total_bytes: 100 * 1024, sqlite_wal_bytes: 0, logs_bytes: 4096 },
  }));
  const bad = summarizeSamples(leaking);
  assert.equal(bad.verdict, 'LEAK_SUSPECT');
  assert.ok(bad.rss_slope_mib_per_hr > 20);
  assert.ok(bad.handles_slope_per_hr > 20);
  assert.equal(linearSlopePerHour([]), 0);
});

test('runSoak records NDJSON samples and summarizeFile reads them back', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-soak-run-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = path.join(dir, 'soak.ndjson');
  let clock = Date.parse('2026-12-10T10:00:00.000Z');
  let tick = 0;
  const output = [];
  const res = await runSoak(
    { pid: 1234, intervalSec: 1, maxSamples: 3, out, warmupSamples: 0, quiet: false, json: false },
    {
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
      sampleProc: () => {
        tick += 1;
        return { alive: true, proc_count: 2, rss_bytes: 64 * 1024 * 1024, private_bytes: 64 * 1024 * 1024, handles: 32, threads: 6, cpu_ms: tick * 5, members: [] };
      },
      sampleDisk: () => null,
      stdout: { write: (s) => output.push(s) },
    },
  );
  assert.equal(res.samples.length, 3);
  assert.equal(res.summary.verdict, 'HEALTHY');
  assert.equal(fs.readFileSync(out, 'utf8').trim().split('\n').length, 3);
  assert.ok(output.join('').includes('Jenny Uptime Soak Verdict: HEALTHY'));
  const reloaded = summarizeFile(out, { warmupSamples: 0, json: true });
  assert.equal(reloaded.sample_count, 3);
});
