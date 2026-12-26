'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT_PATH = path.join(ROOT, 'scripts', 'select-affected-tests.js');
const sel = require('../scripts/select-affected-tests');

// --- computeAffectedPlan: pure logic, fully injected fakes ------------------

test('all changed sources map (stem, coarse, or combined) -> affected with separate counts', () => {
  const fakeCollect = () => ({
    sources: ['services/a.js', 'renderer/b.js', 'services/c.js'],
    reason: null,
  });
  const fakeResolve = (relSource) => {
    if (relSource === 'services/a.js') return { tests: ['tests/a.test.js', 'tests/shared.test.js'], source: 'stem+coarse-map' };
    if (relSource === 'renderer/b.js') return { tests: ['tests/shared.test.js'], source: 'coarse-map' };
    if (relSource === 'services/c.js') return { tests: ['tests/c.test.js'], source: 'stem-match' };
    throw new Error(`unexpected source ${relSource}`);
  };

  const plan = sel.computeAffectedPlan(
    { root: ROOT },
    { collectChangedSources: fakeCollect, resolveTestsForSource: fakeResolve }
  );

  assert.equal(plan.mode, 'affected');
  // deduped, first-seen order
  assert.deepEqual(plan.tests, ['tests/a.test.js', 'tests/shared.test.js', 'tests/c.test.js']);
  assert.equal(plan.mappedCount, 3);
  assert.equal(plan.stemCount, 1);
  assert.equal(plan.coarseCount, 1);
  assert.equal(plan.combinedCount, 1);
  assert.deepEqual(plan.unmappedSources, []);
  assert.equal(plan.fallbackReason, null);
  assert.equal(plan.bannerLine, '[affected] 3 sources -> 3 tests (stem:1 coarse:1 combined:1)');
});

test('one changed source unmapped -> mode fallback, reason mentions the unmapped source', () => {
  const fakeCollect = () => ({
    sources: ['services/a.js', 'services/mystery.js'],
    reason: null,
  });
  const fakeResolve = (relSource) => {
    if (relSource === 'services/a.js') return { tests: ['tests/a.test.js'], source: 'stem-match' };
    return { tests: [], source: 'none' };
  };

  const plan = sel.computeAffectedPlan(
    { root: ROOT },
    { collectChangedSources: fakeCollect, resolveTestsForSource: fakeResolve }
  );

  assert.equal(plan.mode, 'fallback');
  assert.deepEqual(plan.unmappedSources, ['services/mystery.js']);
  assert.match(plan.fallbackReason, /services\/mystery\.js/);
  assert.match(plan.bannerLine, /falling back to the fast lane/);
  assert.match(plan.bannerLine, /1 unmapped/);
});

test('zero changed sources -> mode fallback', () => {
  const fakeCollect = () => ({ sources: [], reason: null });
  const fakeResolve = () => {
    throw new Error('should not be called with zero sources');
  };

  const plan = sel.computeAffectedPlan(
    { root: ROOT },
    { collectChangedSources: fakeCollect, resolveTestsForSource: fakeResolve }
  );

  assert.equal(plan.mode, 'fallback');
  assert.equal(plan.tests.length, 0);
  assert.equal(plan.combinedCount, 0);
  assert.match(plan.fallbackReason, /no changed sources/);
  assert.equal(plan.bannerLine, '[affected] 0 sources -> falling back to the fast lane');
});

test('git unavailable (non-null reason) -> mode fallback, reason mentions git', () => {
  const fakeCollect = () => ({ sources: [], reason: 'git unavailable (not a work tree)' });
  const fakeResolve = () => {
    throw new Error('should not be called when git is unavailable');
  };

  const plan = sel.computeAffectedPlan(
    { root: ROOT },
    { collectChangedSources: fakeCollect, resolveTestsForSource: fakeResolve }
  );

  assert.equal(plan.mode, 'fallback');
  assert.equal(plan.combinedCount, 0);
  assert.match(plan.fallbackReason, /git unavailable/);
  assert.equal(plan.bannerLine, '[affected] git unavailable -> falling back to the fast lane');
});

// --- source admission: JS production sources plus sidecar python -------------

test('isAffectedSource admits JS production sources and sidecar/**/*.py, rejects the rest', () => {
  assert.equal(sel.isAffectedSource('services/feature-flags.js'), true);
  assert.equal(sel.isAffectedSource('renderer/chat/chat-thinking-utils.js'), true);
  assert.equal(sel.isAffectedSource('sidecar/runtime/approval.py'), true);
  assert.equal(sel.isAffectedSource('sidecar\\runtime\\approval.py'), true);
  assert.equal(sel.isAffectedSource('sidecar/ai/memory/store.py'), true);
  // non-python sidecar files and non-source trees stay out
  assert.equal(sel.isAffectedSource('sidecar/runtime/README.md'), false);
  assert.equal(sel.isAffectedSource('tests/sidecar/test_server.py'), false);
  assert.equal(sel.isAffectedSource('scripts/select-affected-tests.js'), false);
  // ...but a script the changed-target map names IS affected, end to end.
  const runGit = (args) => {
    if (args[0] === 'rev-parse') return 'true\n';
    if (args[0] === 'merge-base') return 'base\n';
    if (args.includes('--name-only')) return 'scripts/uninstall.js\n';
    if (args[0] === 'diff') return '';
    if (args[0] === 'status') return '';
    return null;
  };
  const found = require('../scripts/mutation-smoke').collectChangedSources(ROOT, {
    runGit,
    mergeBaseRefs: ['main'],
    sourceFilter: sel.isAffectedSource,
  });
  const plan = sel.computeAffectedPlan(
    { root: ROOT },
    { collectChangedSources: () => found }
  );
  assert.deepEqual(found.sources, ['scripts/uninstall.js']);
  assert.equal(plan.mode, 'affected');
  assert.ok(plan.tests.includes('tests/uninstall-script.test.js'));
  assert.equal(sel.isAffectedSource('docs/manifests/README.md'), false);
});

// --- lane partitioning: node vs pytest ---------------------------------------

test('partitionTests splits *.py into the python lane and everything else into the node lane', () => {
  const { nodeTests, pyTests } = sel.partitionTests([
    'tests/a.test.js',
    'tests/sidecar/runtime/test_capabilities.py',
    'tests/b.test.js',
    'tests/sidecar/test_server.py',
  ]);
  assert.deepEqual(nodeTests, ['tests/a.test.js', 'tests/b.test.js']);
  assert.deepEqual(pyTests, [
    'tests/sidecar/runtime/test_capabilities.py',
    'tests/sidecar/test_server.py',
  ]);
});

test('buildLanePlan (affected, mixed) -> node runner args plus pytest -q args', () => {
  const lanes = sel.buildLanePlan({
    mode: 'affected',
    tests: ['tests/a.test.js', 'tests/sidecar/runtime/test_capabilities.py'],
  });
  assert.deepEqual(lanes.nodeArgs, ['tests/a.test.js', '--timeout-ms=600000']);
  assert.deepEqual(lanes.pytestArgs, ['-m', 'pytest', '-q', 'tests/sidecar/runtime/test_capabilities.py']);
});

test('buildLanePlan (affected, python-only) -> node lane is null, pytest lane runs', () => {
  const lanes = sel.buildLanePlan({
    mode: 'affected',
    tests: ['tests/sidecar/test_server.py', 'tests/sidecar/test_approval.py'],
  });
  assert.equal(lanes.nodeArgs, null);
  assert.deepEqual(lanes.pytestArgs, [
    '-m', 'pytest', '-q',
    'tests/sidecar/test_server.py',
    'tests/sidecar/test_approval.py',
  ]);
});

test('buildLanePlan (affected, node-only) -> pytest lane is null', () => {
  const lanes = sel.buildLanePlan({ mode: 'affected', tests: ['tests/a.test.js'] });
  assert.deepEqual(lanes.nodeArgs, ['tests/a.test.js', '--timeout-ms=600000']);
  assert.equal(lanes.pytestArgs, null);
});

test('buildLanePlan (fallback) -> fast node lane only, no pytest lane', () => {
  const lanes = sel.buildLanePlan({ mode: 'fallback', tests: [] });
  assert.deepEqual(lanes.nodeArgs, ['tests/', '--fast-only', '--timeout-ms=600000']);
  assert.equal(lanes.pytestArgs, null);
});

test('buildLanePlan (fallback) names the mapped node tests so the fast lane cannot leave them out', () => {
  const lanes = sel.buildLanePlan({
    mode: 'fallback',
    tests: ['tests/workspace-git-service.test.js', 'tests/sidecar/test_known.py', 'tests/managed-sidecar/managed-sidecar-startup.test.js'],
  });
  assert.deepEqual(lanes.nodeArgs, [
    'tests/',
    'tests/workspace-git-service.test.js',
    'tests/managed-sidecar/managed-sidecar-startup.test.js',
    '--fast-only',
    '--timeout-ms=600000',
  ]);
  assert.deepEqual(lanes.pytestArgs, ['-m', 'pytest', '-q', 'tests/sidecar/test_known.py']);
  // That a named file survives --fast-only is the runner's promise, tested in
  // tests/run-node-tests-safe-slow-lane.test.js.
});

test('CHK-03: unmapped Python fallback runs the existing fast lane and retains mapped tests', () => {
  const plan = sel.computeAffectedPlan({}, {
    collectChangedSources: () => ({ sources: ['sidecar/new.py', 'sidecar/known.py'], reason: null }),
    resolveTestsForSource: (source) => source.endsWith('known.py')
      ? { tests: ['tests/sidecar/test_known.py'], source: 'coarse-map' }
      : { tests: [], source: 'none' },
  });
  assert.deepEqual(sel.buildLanePlan(plan).pytestArgs, [
    '-m', 'pytest', '-q', 'tests/sidecar/test_server.py', 'tests/sidecar/test_known.py',
  ]);
});

test('CHK-03: JS fallback retains mapped Python tests and unknown discovery selects the fast lane', () => {
  const plan = sel.computeAffectedPlan({}, {
    collectChangedSources: () => ({ sources: ['services/new.js', 'sidecar/known.py'], reason: null }),
    resolveTestsForSource: (source) => source.endsWith('.py')
      ? { tests: ['tests/sidecar/test_known.py'], source: 'coarse-map' }
      : { tests: [], source: 'none' },
  });
  assert.deepEqual(sel.buildLanePlan(plan).pytestArgs, ['-m', 'pytest', '-q', 'tests/sidecar/test_known.py']);
  for (const reason of [null, 'git unavailable']) {
    const unknown = sel.computeAffectedPlan({}, {
      collectChangedSources: () => ({ sources: [], reason }),
    });
    assert.deepEqual(sel.buildLanePlan(unknown).pytestArgs, ['-m', 'pytest', '-q', 'tests/sidecar/test_server.py']);
  }
});

test('CHK-07: hosted and other mapped targets survive admission in a mixed change', () => {
  const sources = ['server/command-router.js', 'renderer/chat/chat-message-utils.js']
    .filter(sel.isAffectedSource);
  assert.deepEqual(sources, ['server/command-router.js', 'renderer/chat/chat-message-utils.js']);
  const plan = sel.computeAffectedPlan({}, {
    collectChangedSources: () => ({ sources, reason: null }),
  });
  assert.equal(plan.mode, 'affected');
  assert.ok(plan.tests.includes('tests/server/command-router.test.js'));
  assert.equal(sel.isAffectedSource('styles/chat-composer.css'), true);
  assert.equal(sel.isAffectedSource('server/unmapped-new.js'), true);
});

test('python lane: root venv is used without probing the fallback interpreter', () => {
  let probed = false;
  const lane = sel.resolvePythonLane('/tree', { exists: () => true, probe: () => { probed = true; return false; } });
  assert.equal(lane.ok, true);
  assert.match(lane.python, /\.venv/);
  assert.equal(probed, false);
});

test('python lane: no venv but fallback has pytest -> lane runs with the fallback', () => {
  const probes = [];
  const lane = sel.resolvePythonLane('/tree', { exists: () => false, probe: (py) => { probes.push(py); return true; } });
  assert.equal(lane.ok, true);
  assert.equal(probes.length, 1);
  assert.equal(lane.python, probes[0]);
});

test('python lane: no venv and no pytest -> one clear message, lane fails, main venv never borrowed', () => {
  const lane = sel.resolvePythonLane('/tree', { exists: () => false, probe: () => false });
  assert.equal(lane.ok, false);
  assert.match(lane.message, /^\[affected\] python lane: no \.venv in .*tree and \S+ has no pytest; /);
  assert.match(lane.message, /scripts\/worktree-agent\.ps1 -WithVenv \(or run from the main checkout\)$/);
  assert.doesNotMatch(lane.python, /\.venv/);
});

// --- subprocess-level smoke (real repo git state; loose assertions) ---------

test('CLI --dry-run exits 0 and prints the [affected] banner against the real repo', () => {
  const result = spawnSync(process.execPath, [SCRIPT_PATH, '--dry-run'], {
    cwd: ROOT,
    encoding: 'utf8',
  });

  assert.equal(result.status, 0);
  assert.match(result.stdout, /\[affected\]/);
  assert.ok(
    /sources ->/.test(result.stdout) || /falling back/.test(result.stdout),
    `expected stdout to mention "sources ->" or "falling back", got:\n${result.stdout}`
  );
});

// JB-266: a changed Rust crate runs its cargo gate in the inner loop.
test('the rust lane picks changed crates and builds their fmt, clippy and test steps', () => {
  const affected = require('../scripts/select-affected-tests');
  assert.equal(affected.isRustSource('native/jenny-team-bridge/src/admission.rs'), true);
  assert.equal(affected.isRustSource('native/Cargo.lock'), true);
  assert.equal(affected.isRustSource('native/target/debug/build/x.rs'), false);
  assert.equal(affected.isRustSource('services/foo.js'), false);
  const exists = (file) => /native[\\/](jenny-team-bridge|jenny-file-access)[\\/]Cargo\.toml$/.test(file);
  assert.deepEqual(affected.rustCratesFor([
    'native/jenny-team-bridge/src/admission.rs', 'native/jenny-team-bridge/tests/a.rs', 'native/jenny-file-access/src/lib.rs',
  ], '/repo', exists), ['jenny-file-access', 'jenny-team-bridge']);
  assert.deepEqual(affected.rustCratesFor(['native/Cargo.lock'], '/repo', exists), ['*']);
  // JB-320: the build flags in .cargo/config.toml change what is compiled.
  assert.equal(affected.isRustSource('native/.cargo/config.toml'), true);
  assert.equal(affected.isRustSource('native/jenny-file-access/.cargo/config.toml'), true);
  assert.deepEqual(affected.rustCratesFor(['native/.cargo/config.toml'], '/repo', exists), ['*', 'jenny-file-access']);
  assert.deepEqual(affected.rustCratesFor(['native/jenny-file-access/.cargo/config.toml'], '/repo', exists), ['jenny-file-access']);
  assert.deepEqual(affected.buildRustLanePlan(['jenny-file-access', 'jenny-team-bridge']), [
    { cwd: 'native', args: ['fmt', '-p', 'jenny-team-bridge', '--check'] },
    { cwd: 'native', args: ['clippy', '-p', 'jenny-team-bridge', '--all-targets', '--locked', '--', '-D', 'warnings'] },
    { cwd: 'native', args: ['test', '-p', 'jenny-team-bridge', '--locked'] },
    { cwd: 'native/jenny-file-access', args: ['fmt', '--check'] },
    { cwd: 'native/jenny-file-access', args: ['clippy', '--all-targets', '--locked', '--', '-D', 'warnings'] },
    { cwd: 'native/jenny-file-access', args: ['test', '--locked'] },
  ]);
  assert.deepEqual(affected.buildRustLanePlan(['*'])[0], { cwd: 'native', args: ['fmt', '--all', '--check'] });
  assert.deepEqual(affected.buildRustLanePlan([]), []);
});

test('the rust lane fails closed when cargo is missing or a step fails', () => {
  const affected = require('../scripts/select-affected-tests');
  const steps = affected.buildRustLanePlan(['jenny-team-bridge']);
  const log = console.log;
  console.log = () => {};
  try {
    assert.equal(affected.runRustLane(steps, () => ({ error: new Error('ENOENT'), status: null })), 1);
    assert.equal(affected.runRustLane(steps, () => ({ status: 0 })), 0);
    let calls = 0;
    assert.equal(affected.runRustLane(steps, () => ({ status: (calls += 1) === 2 ? 101 : 0 })), 101);
    assert.equal(calls, 3, 'every step still runs after a failure');
  } finally {
    console.log = log;
  }
});

// JB-289: dependents, crate features, git fallback and deletions in the Rust lane.
const FAKE_CARGO = {
  'native/Cargo.toml': 'members = [\n  "a-ndjson",\n  "b-win",\n  "c-launch",\n  "d-tool",\n  "e-solo",\n]\nexclude = ["jenny-file-access"]\n',
  'native/a-ndjson/Cargo.toml': '[features]\nasync = []\n[dependencies]\n',
  'native/b-win/Cargo.toml': '[lib]\npath = "src/lib.rs"\n[target.\'cfg(windows)\'.dependencies]\n',
  'native/c-launch/Cargo.toml': '[dependencies]\nb-win = { path = "../b-win" }\n',
  'native/d-tool/Cargo.toml': '[dev-dependencies]\nc-launch = { path = "../c-launch" }\n# e-solo = { path = "../e-solo" }\n',
  'native/e-solo/Cargo.toml': '[dependencies]\n',
  'native/jenny-file-access/Cargo.toml': '[features]\ntest-seams = []\n',
};
const fakeRead = (files) => (file) => {
  const key = String(file).split('\\').join('/').replace(/^.*?(native\/.*)$/, '$1');
  if (!(key in files)) throw new Error(`ENOENT ${key}`);
  return files[key];
};

test('the rust lane adds the crates that depend on a changed crate, transitively', () => {
  const read = fakeRead(FAKE_CARGO);
  assert.deepEqual(sel.resolveRustLane(['b-win'], '/repo', read).crates, ['b-win', 'c-launch', 'd-tool']);
  assert.deepEqual(sel.resolveRustLane(['e-solo'], '/repo', read).crates, ['e-solo']);
  assert.deepEqual(sel.resolveRustLane([], '/repo', read).crates, []);
  assert.deepEqual(sel.resolveRustLane(['*'], '/repo', read).crates, ['*']);
});

test('the rust lane runs the whole workspace when the crate graph cannot be read', () => {
  const lane = sel.resolveRustLane(['b-win'], '/repo', () => { throw new Error('boom'); });
  assert.deepEqual(lane.crates, ['*', 'jenny-file-access']);
  const noMembers = sel.resolveRustLane(['b-win'], '/repo', () => '[workspace]\n');
  assert.deepEqual(noMembers.crates, ['*', 'jenny-file-access']);
});

test('the rust lane tests a crate that declares features under --all-features', () => {
  const lane = sel.resolveRustLane(['a-ndjson'], '/repo', fakeRead(FAKE_CARGO));
  assert.deepEqual(lane.featureCrates, ['a-ndjson', 'jenny-ndjson']);
  const steps = sel.buildRustLanePlan(['jenny-ndjson']);
  assert.deepEqual(steps.slice(3), [
    { cwd: 'native', args: ['clippy', '-p', 'jenny-ndjson', '--all-features', '--all-targets', '--locked', '--', '-D', 'warnings'] },
    { cwd: 'native', args: ['test', '-p', 'jenny-ndjson', '--all-features', '--locked'] },
  ]);
  const whole = sel.buildRustLanePlan(['*']).map((step) => step.args.join(' '));
  assert.ok(whole.includes('test --workspace --all-features --locked'), 'the whole workspace runs once with every feature');
  assert.ok(!whole.some((line) => line.includes('-p jenny-ndjson')));
  const other = sel.buildRustLanePlan(['jenny-win-proc']).map((step) => step.args.join(' '));
  assert.ok(!other.some((line) => line.includes('--all-features')));
});

test('a git fallback runs the whole Rust workspace instead of skipping the lane', () => {
  const changed = sel.collectChangedOnce('/repo', () => ({ sources: [], reason: 'git unavailable (not a work tree)' }));
  assert.deepEqual(changed.rustCrates, ['*', 'jenny-file-access']);
  assert.match(changed.rustFallbackReason, /not a work tree/);
  assert.ok(sel.buildRustLanePlan(changed.rustCrates).length > 0);
});

test('a deleted Rust file selects its crate and the collector is asked for deletions', () => {
  let asked = null;
  const exists = (file) => /native[\\/]jenny-win-proc[\\/]Cargo\.toml$/.test(file);
  const changed = sel.collectChangedOnce('/repo', (root, options) => {
    asked = options;
    return { sources: ['native/jenny-win-proc/src/gone.rs', 'services/deleted.js'].filter(options.sourceFilter), reason: null };
  }, exists);
  assert.match(asked.diffFilter, /D/);
  assert.deepEqual(changed.rustCrates, ['jenny-win-proc']);
  assert.deepEqual(changed.affected.sources, ['services/deleted.js'], 'a deleted source still selects the tests that load it');
});
