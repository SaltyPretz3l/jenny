#!/usr/bin/env node
'use strict';

// Agent inner-loop fast test lane.
//
// Maps changed production source files (via mutation-smoke's git discovery and
// stem/coarse test-resolution helpers) to the smallest test set that covers
// them, and runs ONLY those tests -- *.py through `pytest -q`, everything else
// through run-node-tests-safe.js, failing if either lane fails. This is a
// convenience/speed lane, not a correctness gate: any ambiguity (an unmapped
// source, no changed sources, or git being unavailable) falls back to the fast
// lane (`tests/` under --fast-only: the stable lane minus tests/.slow-lane.json)
// plus every test the map did select, named so the fast lane cannot leave it
// out, plus the sidecar fast lane when Python selection is uncertain. The slow
// files nothing mapped to wait for `npm test` or the gate (owner pick D2,
// 2026-11-11, the test lanes plan). Adds no
// dependency; does not modify the working tree.
//
// Usage:
//   node scripts/select-affected-tests.js              # run the affected lane (or fall back)
//   node scripts/select-affected-tests.js --dry-run    # print the plan only, spawn nothing

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  resolveTestsForSource,
  collectChangedSources,
  isProductionSource,
  loadCoarseMap,
  targetSelectorMatches,
} = require('./mutation-smoke');

const ROOT = path.resolve(__dirname, '..');
const RUNNER_PATH = path.join('scripts', 'run-node-tests-safe.js');
const STABLE_TIMEOUT_MS = 600000;
// The map admits required targets beyond mutation-smoke's JS catalog.
const MAPPED_SELECTORS = loadCoarseMap(ROOT)
  .flatMap((rule) => (Array.isArray(rule.target_prefixes) ? rule.target_prefixes : []));
// Same bounded sidecar fast lane as the worktree-agent helper.
const SIDECAR_FAST_TEST = 'tests/sidecar/test_server.py';

// mutation-smoke's isProductionSource is JS-only (it feeds the JS mutation
// catalog). The affected lane additionally covers sidecar Python sources so
// the coarse map's sidecar/** rules can route changes to their pytest files.
function isAffectedSource(relPath) {
  const rel = String(relPath).split('\\').join('/');
  if (isProductionSource(rel)) return true;
  if (MAPPED_SELECTORS.some((selector) => targetSelectorMatches(rel, selector)
    && ((!selector.endsWith('/') && !selector.endsWith('-')) || /\.(js|py)$/.test(rel)))) return true;
  if (rel.startsWith('server/') && rel.endsWith('.js')) return true;
  return rel.startsWith('sidecar/') && rel.endsWith('.py');
}

// JB-266: GitHub Actions runs no cargo for these crates (hosted qualification is owner-run, owner 2026-12-20), so
// the inner loop runs a changed crate's gate itself: cargo fmt --check, clippy -D warnings and cargo test, the gate
// AGENTS.md asks of a Rust component. Workspace members run from native/; an excluded crate (its own Cargo.lock)
// runs from its own folder.
const RUST_ROOT = 'native';
const RUST_EXCLUDED_CRATES = new Set(['jenny-file-access']);
// JB-289: a crate whose Cargo.toml declares [features] also runs under --all-features, since a plain
// `cargo test -p` never compiles the feature-gated code (jenny-ndjson's async, secret-wiping reader).
const RUST_DEFAULT_FEATURE_CRATES = ['jenny-ndjson'];
// Whole workspace plus the excluded crates: what runs when the changed set cannot be trusted.
const RUST_ALL = ['*', ...RUST_EXCLUDED_CRATES];

function isRustSource(relPath) {
  const rel = String(relPath).split('\\').join('/');
  if (!rel.startsWith(`${RUST_ROOT}/`) || rel.split('/').includes('target')) return false;
  return /\.rs$/.test(rel) || /(^|\/)(Cargo\.(toml|lock)|\.cargo\/config\.toml)$/.test(rel);
}

/** The crates the changed Rust sources belong to, sorted; a workspace-level file names every member. */
function rustCratesFor(sources, root = ROOT, exists = fs.existsSync) {
  const crates = new Set();
  for (const source of sources) {
    const parts = String(source).split('\\').join('/').split('/');
    if (parts.length >= 3 && exists(path.join(root, RUST_ROOT, parts[1], 'Cargo.toml'))) crates.add(parts[1]);
    else if (parts.length === 2) crates.add('*');
    // cargo also reads native/.cargo/config.toml for the crates outside the workspace.
    else if (parts[1] === '.cargo') RUST_ALL.forEach((crate) => crates.add(crate));
  }
  return [...crates].sort();
}

function readTextFile(file) {
  return fs.readFileSync(file, 'utf8');
}

/**
 * The path-dependency graph of the Rust crates: { members, deps: Map(crate -> Set(crates it depends on)),
 * featureCrates }. Members come from native/Cargo.toml, edges from each Cargo.toml's `path = "../X"` entries
 * (dependencies, dev-, build- and target-specific tables alike). Returns null when anything cannot be read.
 */
function readRustGraph(root = ROOT, read = readTextFile) {
  try {
    const manifest = read(path.join(root, RUST_ROOT, 'Cargo.toml')).replace(/#.*$/gm, '');
    const list = /members\s*=\s*\[([^\]]*)\]/.exec(manifest);
    if (!list) return null;
    const members = [...list[1].matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    if (members.length === 0) return null;
    const nodes = new Set([...members, ...RUST_EXCLUDED_CRATES]);
    const deps = new Map();
    const featureCrates = new Set();
    for (const crate of nodes) {
      const toml = read(path.join(root, RUST_ROOT, crate, 'Cargo.toml')).replace(/#.*$/gm, '');
      deps.set(crate, new Set([...toml.matchAll(/\bpath\s*=\s*"\.\.\/([^"/]+)\/?"/g)]
        .map((match) => match[1]).filter((name) => nodes.has(name))));
      if (/^\[features\]/m.test(toml) && !RUST_EXCLUDED_CRATES.has(crate)) featureCrates.add(crate);
    }
    return { members, deps, featureCrates };
  } catch {
    return null;
  }
}

/** Pure: `crates` plus every crate that depends on one of them, transitively ('*' keeps the whole workspace). */
function expandRustDependents(crates, graph) {
  if (!graph) return RUST_ALL;
  const selected = new Set(crates.includes('*') ? [...graph.members, '*'] : crates);
  for (let grew = true; grew;) {
    grew = false;
    for (const [crate, deps] of graph.deps) {
      if (!selected.has(crate) && [...deps].some((dep) => selected.has(dep))) {
        selected.add(crate);
        grew = true;
      }
    }
  }
  if (selected.has('*')) for (const member of graph.members) selected.delete(member);
  return [...selected].sort();
}

/** The crates to test (changed ones plus their dependents) and the crates to also run --all-features, or the whole set on a parse failure. */
function resolveRustLane(crates, root = ROOT, read = readTextFile) {
  if (crates.length === 0) return { crates, featureCrates: RUST_DEFAULT_FEATURE_CRATES };
  const graph = readRustGraph(root, read);
  const featureCrates = new Set(RUST_DEFAULT_FEATURE_CRATES);
  if (graph) for (const crate of graph.featureCrates) featureCrates.add(crate);
  return { crates: expandRustDependents(crates, graph), featureCrates: [...featureCrates].sort() };
}

function buildFeatureSteps(crates, featureCrates) {
  const steps = [];
  for (const crate of featureCrates) {
    if (!crates.includes(crate)) continue;
    steps.push({ cwd: RUST_ROOT, args: ['clippy', '-p', crate, '--all-features', '--all-targets', '--locked', '--', '-D', 'warnings'] });
    steps.push({ cwd: RUST_ROOT, args: ['test', '-p', crate, '--all-features', '--locked'] });
  }
  return steps;
}

/** Pure: the cargo invocations for `crates` ('*' is the whole workspace), as { cwd, args } in run order. */
function buildRustLanePlan(crates, featureCrates = RUST_DEFAULT_FEATURE_CRATES) {
  const steps = [];
  const workspace = crates.filter((crate) => crate !== '*' && !RUST_EXCLUDED_CRATES.has(crate));
  const whole = crates.includes('*');
  // The whole workspace runs once with --all-features instead of again per feature crate.
  const selection = whole ? ['--workspace', '--all-features'] : workspace.flatMap((crate) => ['-p', crate]);
  if (whole || workspace.length) {
    steps.push({ cwd: RUST_ROOT, args: ['fmt', ...(whole ? ['--all'] : selection), '--check'] });
    steps.push({ cwd: RUST_ROOT, args: ['clippy', ...selection, '--all-targets', '--locked', '--', '-D', 'warnings'] });
    steps.push({ cwd: RUST_ROOT, args: ['test', ...selection, '--locked'] });
    if (!whole) steps.push(...buildFeatureSteps(crates, featureCrates));
  }
  for (const crate of crates.filter((name) => RUST_EXCLUDED_CRATES.has(name))) {
    const cwd = `${RUST_ROOT}/${crate}`;
    steps.push({ cwd, args: ['fmt', '--check'] });
    steps.push({ cwd, args: ['clippy', '--all-targets', '--locked', '--', '-D', 'warnings'] });
    steps.push({ cwd, args: ['test', '--locked'] });
  }
  return steps;
}

function runRustLane(steps, run = spawnSync) {
  let exit = 0;
  for (const step of steps) {
    console.log(`[affected] rust lane: (${step.cwd}) cargo ${step.args.join(' ')}`);
    const result = run('cargo', step.args, { cwd: path.join(ROOT, step.cwd), stdio: 'inherit', shell: false, windowsHide: true });
    if (result.error) {
      console.log('[affected] rust lane: cargo is not available; a changed Rust crate needs its cargo gate');
      return 1;
    }
    if (result.status !== 0) exit = result.status === null ? 1 : result.status;
  }
  return exit;
}

// One git pass for both lanes: the affected sources and the changed Rust crates.
// Deleted paths are collected too: a commit that only deletes a .rs file still changes its crate, and a deleted
// source still selects the tests that load it. When git collection falls back nothing says what changed under
// native/, so the Rust lane runs everything rather than skipping silently.
function collectChangedOnce(root = ROOT, collect = collectChangedSources, exists = fs.existsSync) {
  const result = collect(root, {
    sourceFilter: (rel) => isAffectedSource(rel) || isRustSource(rel),
    diffFilter: 'ACMRD',
  });
  const sources = result.sources || [];
  return {
    affected: { ...result, sources: sources.filter(isAffectedSource) },
    rustCrates: result.reason ? RUST_ALL : rustCratesFor(sources.filter(isRustSource), root, exists),
    rustFallbackReason: result.reason || null,
  };
}

// Prefer the repo venv (same resolution as scripts/tests/run-dist-tests.js) so
// the pytest lane sees the sidecar's installed dependencies.
function resolvePythonExecutable(root = ROOT, exists = fs.existsSync) {
  const venvPython = process.platform === 'win32'
    ? path.join(root, '.venv', 'Scripts', 'python.exe')
    : path.join(root, '.venv', 'bin', 'python');
  if (exists(venvPython)) return venvPython;
  return process.platform === 'win32' ? 'python' : 'python3';
}

function hasPytest(executable) {
  const result = spawnSync(executable, ['-c', 'import pytest'], {
    stdio: 'ignore',
    shell: false,
    windowsHide: true,
  });
  return result.status === 0;
}

// Decides whether the python lane can run. Without a root venv the fallback
// interpreter is used only when it can import pytest; the main checkout's venv
// is never borrowed (its editable install would test the main checkout's
// sidecar code instead of this tree's).
function resolvePythonLane(root = ROOT, { exists = fs.existsSync, probe = hasPytest } = {}) {
  const python = resolvePythonExecutable(root, exists);
  if (python !== 'python' && python !== 'python3') return { ok: true, python, message: null };
  if (probe(python)) return { ok: true, python, message: null };
  return {
    ok: false,
    python,
    message: `[affected] python lane: no .venv in ${root} and ${python} has no pytest; ` +
      'create the worktree venv with scripts/worktree-agent.ps1 -WithVenv (or run from the main checkout)',
  };
}

// Pure decision logic: maps changed sources -> a test plan. Accepts injectable
// collectChangedSources/resolveTestsForSource so unit tests can stub git and
// mapping behavior without touching the real repo state.
function computeAffectedPlan({ root = ROOT } = {}, overrides = {}) {
  const collect = overrides.collectChangedSources
    || ((collectRoot) => collectChangedSources(collectRoot, { sourceFilter: isAffectedSource }));
  const resolve = overrides.resolveTestsForSource || resolveTestsForSource;

  const { sources, reason } = collect(root);

  if (reason) {
    const bannerLine = '[affected] git unavailable -> falling back to the fast lane';
    return {
      mode: 'fallback',
      pythonFallback: true,
      tests: [],
      mappedCount: 0,
      stemCount: 0,
      coarseCount: 0,
      combinedCount: 0,
      unmappedSources: [],
      bannerLine,
      fallbackReason: `git unavailable (${reason}) -- falling back to the fast lane`,
    };
  }

  if (sources.length === 0) {
    const bannerLine = '[affected] 0 sources -> falling back to the fast lane';
    return {
      mode: 'fallback',
      pythonFallback: true,
      tests: [],
      mappedCount: 0,
      stemCount: 0,
      coarseCount: 0,
      combinedCount: 0,
      unmappedSources: [],
      bannerLine,
      fallbackReason: 'no changed sources detected -- falling back to the fast lane',
    };
  }

  const testsInOrder = [];
  const seenTests = new Set();
  let stemCount = 0;
  let coarseCount = 0;
  let combinedCount = 0;
  const unmappedSources = [];

  for (const relSource of sources) {
    const { tests, source: mapSource } = resolve(relSource, { root });
    if (mapSource === 'stem-match') stemCount += 1;
    else if (mapSource === 'coarse-map') coarseCount += 1;
    else if (mapSource === 'stem+coarse-map') combinedCount += 1;
    else unmappedSources.push(relSource);

    for (const test of tests) {
      if (!seenTests.has(test)) {
        seenTests.add(test);
        testsInOrder.push(test);
      }
    }
  }

  const mappedCount = sources.length - unmappedSources.length;
  const countsSuffix = `(stem:${stemCount} coarse:${coarseCount} combined:${combinedCount})`;

  if (unmappedSources.length > 0) {
    const bannerLine =
      `[affected] ${sources.length} sources -> ${testsInOrder.length} tests ${countsSuffix}; ` +
      `${unmappedSources.length} unmapped -> falling back to the fast lane`;
    return {
      mode: 'fallback',
      pythonFallback: unmappedSources.some((source) => source.startsWith('sidecar/') && source.endsWith('.py')),
      tests: testsInOrder,
      mappedCount,
      stemCount,
      coarseCount,
      combinedCount,
      unmappedSources,
      bannerLine,
      fallbackReason:
        `${unmappedSources.length} changed source${unmappedSources.length === 1 ? '' : 's'} unmapped ` +
        `(${unmappedSources.join(', ')}) -- falling back to the fast lane`,
    };
  }

  const bannerLine = `[affected] ${sources.length} sources -> ${testsInOrder.length} tests ${countsSuffix}`;
  return {
    mode: 'affected',
    tests: testsInOrder,
    mappedCount,
    stemCount,
    coarseCount,
    combinedCount,
    unmappedSources: [],
    bannerLine,
    fallbackReason: null,
  };
}

// The coarse map mixes Node tests (tests/*.test.js) and sidecar pytest files
// (tests/sidecar/**/*.py). node --test cannot execute a .py file, so the run
// must be partitioned per lane rather than handed wholesale to the Node runner.
function partitionTests(tests) {
  const nodeTests = [];
  const pyTests = [];
  for (const test of tests) {
    (test.endsWith('.py') ? pyTests : nodeTests).push(test);
  }
  return { nodeTests, pyTests };
}

// Pure arg construction so tests can assert lane routing without spawning.
// Either lane is null when it has nothing to run.
function buildLanePlan(plan) {
  const { nodeTests, pyTests } = partitionTests(plan.tests);
  if (plan.mode === 'fallback') {
    const fallbackPyTests = [...new Set([...(plan.pythonFallback ? [SIDECAR_FAST_TEST] : []), ...pyTests])];
    return {
      // Named files always run under --fast-only, so the mapped tests keep
      // their coverage even when they are slow-listed or one-at-a-time.
      nodeArgs: ['tests/', ...nodeTests, '--fast-only', `--timeout-ms=${STABLE_TIMEOUT_MS}`],
      pytestArgs: fallbackPyTests.length > 0 ? ['-m', 'pytest', '-q', ...fallbackPyTests] : null,
    };
  }
  return {
    nodeArgs: nodeTests.length > 0 ? [...nodeTests, `--timeout-ms=${STABLE_TIMEOUT_MS}`] : null,
    pytestArgs: pyTests.length > 0 ? ['-m', 'pytest', '-q', ...pyTests] : null,
  };
}

function runLane(executable, args) {
  const result = spawnSync(executable, args, {
    cwd: ROOT,
    stdio: 'inherit',
    shell: false,
    windowsHide: true,
  });
  if (result.status === null) {
    // Killed by signal (or failed to spawn) -- treat as a failure, never a silent pass.
    return 1;
  }
  return result.status;
}

function runChild(plan) {
  const { nodeArgs, pytestArgs } = buildLanePlan(plan);
  const { nodeTests } = partitionTests(plan.tests);
  let nodeExit = 0;
  let pyExit = 0;
  if (nodeArgs) {
    const laneLabel = plan.mode === 'affected'
      ? `${nodeTests.length} test file(s)`
      : `fast lane (tests/ --fast-only) plus ${nodeTests.length} mapped test file(s)`;
    console.log(`[affected] node lane: ${laneLabel} -> run-node-tests-safe.js`);
    nodeExit = runLane(process.execPath, [path.join(ROOT, RUNNER_PATH), ...nodeArgs]);
  }
  if (pytestArgs) {
    const pythonLane = resolvePythonLane(ROOT);
    if (!pythonLane.ok) {
      console.log(pythonLane.message);
      pyExit = 1;
    } else {
      console.log(`[affected] python lane: ${pytestArgs.length - 3} test file(s) -> pytest -q`);
      pyExit = runLane(pythonLane.python, pytestArgs);
    }
  }
  // Both lanes always run; a failure in either fails the whole selection.
  return nodeExit !== 0 ? nodeExit : pyExit;
}

function main() {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes('--dry-run');

  const changed = collectChangedOnce(ROOT);
  const plan = computeAffectedPlan({ root: ROOT }, { collectChangedSources: () => changed.affected });
  console.log(plan.bannerLine);
  if (plan.fallbackReason) {
    console.log(`NOTE: ${plan.fallbackReason}`);
  }

  if (changed.rustFallbackReason) {
    console.log(`[affected] rust lane: change detection fell back (${changed.rustFallbackReason}); running the whole workspace`);
  }
  const rustLane = resolveRustLane(changed.rustCrates, ROOT);
  const rustSteps = buildRustLanePlan(rustLane.crates, rustLane.featureCrates);

  if (dryRun) {
    for (const step of rustSteps) console.log(`[affected] dry-run: rust lane: (${step.cwd}) cargo ${step.args.join(' ')}`);
    const { nodeTests, pyTests } = partitionTests(plan.tests);
    if (plan.mode === 'affected') {
      console.log(
        `[affected] dry-run: would run ${plan.tests.length} test file(s) ` +
        `(node:${nodeTests.length} python:${pyTests.length}):`
      );
      for (const test of nodeTests) console.log(`  [node]   ${test}`);
      for (const test of pyTests) console.log(`  [python] ${test}`);
    } else {
      const { pytestArgs } = buildLanePlan(plan);
      console.log(
        `[affected] dry-run: would run the fast lane (tests/ --fast-only) plus ${nodeTests.length} mapped test file(s)`
      );
      if (pytestArgs) console.log(`[affected] dry-run: python lane: ${pytestArgs.slice(3).join(', ')}`);
    }
    process.exitCode = 0;
    return;
  }

  const childExit = runChild(plan);
  const rustExit = rustSteps.length ? runRustLane(rustSteps) : 0;
  process.exitCode = childExit !== 0 ? childExit : rustExit;
}

if (require.main === module) {
  main();
}

module.exports = {
  computeAffectedPlan,
  partitionTests,
  buildLanePlan,
  isAffectedSource,
  isRustSource,
  rustCratesFor,
  readRustGraph,
  expandRustDependents,
  resolveRustLane,
  collectChangedOnce,
  buildRustLanePlan,
  runRustLane,
  resolvePythonExecutable,
  resolvePythonLane,
};
