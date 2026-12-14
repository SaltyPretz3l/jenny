'use strict';

// Opt-in pure-unit batching for scripts/run-node-tests-safe.js (row 235 W4.6).
// Strictly fail-closed static eligibility check: any file that touches
// Electron, JSDOM/DOM globals, child processes, network sockets, filesystem
// writes, env/cwd/global/module-cache mutations, global timers, or ESM syntax
// stays 1-process-per-file.

const fs = require('fs');
const path = require('path');

const {
  isSequentialTestPath,
  normalizeChildArgPath,
} = require('./run-node-tests-safe-support');

const DEFAULT_PURE_BATCH_SIZE = 16;
const PURE_WORKER_PATH = path.join(__dirname, 'run-node-tests-safe-pure-worker.js');

// Any match disqualifies a test file from shared-process pure-unit batching.
const DISQUALIFYING_PATTERNS = [
  // ESM / non-CJS syntax (cannot be loaded via require() in the worker)
  /^\s*import\s+/m,
  /^\s*export\s+/m,
  // Electron, JSDOM, renderer VM/DOM harnesses
  /require\s*\(\s*['"]electron['"]\s*\)/,
  /\b_electron\b/,
  /require\s*\(\s*['"]jsdom['"]\s*\)/,
  /\bJSDOM\b/,
  /renderer-shell-harness/,
  /\bwindow\./,
  /\bdocument\./,
  /\bvm\.runIn/,
  /require\s*\(\s*['"]node:vm['"]\s*\)|require\s*\(\s*['"]vm['"]\s*\)/,
  // Subprocesses, workers, clusters
  /require\s*\(\s*['"](?:node:)?child_process['"]\s*\)/,
  /require\s*\(\s*['"](?:node:)?worker_threads['"]\s*\)/,
  /require\s*\(\s*['"](?:node:)?cluster['"]\s*\)/,
  // Network / sockets / servers
  /require\s*\(\s*['"](?:node:)?(?:http|https|http2|net|tls|dgram|dns)['"]\s*\)/,
  /\.listen\s*\(/,
  // Filesystem writes, temp dirs, symlinks
  /\bmkdtemp(?:Sync)?\b/,
  /\bwriteFile(?:Sync)?\b/,
  /\bappendFile(?:Sync)?\b/,
  /\bmkdir(?:Sync)?\b/,
  /\brm(?:Sync)?\s*\(/,
  /\bunlink(?:Sync)?\s*\(/,
  /\brename(?:Sync)?\s*\(/,
  /\bsymlink(?:Sync)?\s*\(/,
  /\bcreateWriteStream\b/,
  /helpers\/temp-dir/,
  // Test helper harnesses (except pure deferred.js) may create JSDOM/temp dirs/stubs
  /helpers\/(?!deferred\b)/,
  // Monkeypatching / timer / clock overrides
  /\bmock\.(?:method|timers|fn)\b/,
  /\bDate\.now\s*=/,
  // Process, module-cache, global, and timer mutations
  /\bprocess\.env\b/,
  /\bprocess\.chdir\b/,
  /\bprocess\.exit\b/,
  /\bprocess\.(?:on|once|off|removeListener)\b/,
  /\bglobal\./,
  /\bglobalThis\./,
  /\brequire\.cache\b/,
  /\bModule\._/,
  /\bmock\.timers\b/,
  /\bsetInterval\s*\(/,
  /\bsetTimeout\s*\(/,
  // Top-level lifecycle hooks or explicit module-level state hooks
  /^\s*(?:test\.)?(?:before|after|beforeEach|afterEach)\s*\(/m,
  // Dynamic test runner / self-tests / fixtures
  /run-node-tests-safe/,
];

function isPureUnitTestSource(source) {
  const text = String(source || '');
  if (!text.trim()) return false;
  if (!/\brequire\s*\(\s*['"]node:test['"]\s*\)/.test(text)) return false;
  return !DISQUALIFYING_PATTERNS.some((pattern) => pattern.test(text));
}

function isPureUnitTestFile(filePath, options = {}) {
  const cwd = options.cwd || process.cwd();
  const normalized = normalizeChildArgPath(filePath, cwd);
  if (!normalized.endsWith('.test.js')) return false;
  if (isSequentialTestPath(filePath, { cwd })) return false;
  const resolved = path.isAbsolute(filePath) ? filePath : path.join(cwd, filePath);
  try {
    const source = fs.readFileSync(resolved, 'utf8');
    return isPureUnitTestSource(source);
  } catch {
    return false;
  }
}

function chunkFiles(files, batchSize) {
  const size = Math.max(2, Math.floor(Number(batchSize) || DEFAULT_PURE_BATCH_SIZE));
  const chunks = [];
  for (let index = 0; index < files.length; index += size) {
    chunks.push(files.slice(index, index + size));
  }
  return chunks;
}

function partitionPureBatches(parallelArgs, options = {}) {
  const cwd = options.cwd || process.cwd();
  const batchSize = Math.max(2, Math.floor(Number(options.batchSize) || DEFAULT_PURE_BATCH_SIZE));
  const verifyOrder = options.verifyOrder === true;
  const pureFiles = [];
  const remainingArgs = [];

  for (const file of parallelArgs) {
    if (isPureUnitTestFile(file, { cwd })) {
      pureFiles.push(file);
    } else {
      remainingArgs.push(file);
    }
  }

  // Need at least 2 pure files to form a batch; a lone pure file rides solo.
  if (pureFiles.length < 2 && !verifyOrder) {
    return { pureFiles: [], batches: [], remainingArgs: [...parallelArgs] };
  }

  const forwardChunks = chunkFiles(pureFiles, batchSize);
  const batches = forwardChunks.map((files, idx) => ({
    kind: 'pure-batch',
    order: 'fwd',
    label: verifyOrder
      ? `pure-batch#${idx + 1}[fwd] (${files.length} files)`
      : `pure-batch#${idx + 1} (${files.length} files)`,
    files,
  }));

  if (verifyOrder && pureFiles.length >= 2) {
    const reversedChunks = chunkFiles([...pureFiles].reverse(), batchSize);
    for (let idx = 0; idx < reversedChunks.length; idx += 1) {
      const files = reversedChunks[idx];
      batches.push({
        kind: 'pure-batch',
        order: 'rev',
        label: `pure-batch#${idx + 1}[rev] (${files.length} files)`,
        files,
      });
    }
  }

  return { pureFiles, batches, remainingArgs };
}

async function runManagedPureBatch(batch, parsed, state, helpers) {
  const { runCapturedChild, reportFileResult, isInfrastructureFailure } = helpers;
  const timeoutMs = Math.max(
    Number(parsed.perFileTimeoutMs) || 120_000,
    batch.files.length * 10_000
  );
  const display = batch.label;
  const startedAt = Date.now();
  state.inFlight.add(display);
  state.monitor.fileStarted(display, timeoutMs, startedAt);
  const result = await runCapturedChild(['--test', PURE_WORKER_PATH], {
    activeChildren: state.activeChildren,
    timeoutMs,
    extraEnv: {
      JENNY_PURE_BATCH_FILES: JSON.stringify(batch.files.map((file) => path.resolve(file))),
    },
  });
  state.inFlight.delete(display);
  state.monitor.fileFinished(display);
  const record = {
    file: display,
    batchFiles: batch.files.map((file) => normalizeChildArgPath(file)),
    code: result.code,
    timedOut: result.timedOut,
    terminationFailed: result.terminationFailed === true,
    collateralKilled: result.collateralKilled === true,
    durationMs: Date.now() - startedAt,
    perFileTimeoutMs: timeoutMs,
    output: result.output,
    attempts: 1,
    recovered: false,
    infrastructureFailure: isInfrastructureFailure(display, result),
  };
  state.results.push(record);
  reportFileResult(record, parsed.verbose);
  if (!record.infrastructureFailure) state.progress?.settle(record);
  if (record.code === 0 && !record.timedOut) {
    record.output = null;
  }
  return record;
}

module.exports = {
  DEFAULT_PURE_BATCH_SIZE,
  PURE_WORKER_PATH,
  isPureUnitTestSource,
  isPureUnitTestFile,
  partitionPureBatches,
  runManagedPureBatch,
};
