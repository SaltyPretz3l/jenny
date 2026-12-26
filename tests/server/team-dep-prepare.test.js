'use strict';

// new-test-file: row 145 E1, the host-side Prepare dependencies orchestration (server/team/execution/dep-prepare.js);
// a new surface with no existing test file. Real temp folders, a fake builder; Docker is never run.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { hostFailure } = require('../../server/api-contract');
const { createDepPrepare } = require('../../server/team/execution/dep-prepare');
const { sandboxError } = require('../../services/execution/sandbox-errors');

const P = 'project_alpha';
const ACTOR = 'member_owner';
const DEPS_ID = '0123456789abcdef';
const IMAGE_ID = 'sha256:' + 'b'.repeat(64);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((ok, no) => { resolve = ok; reject = no; });
  return { promise, resolve, reject };
}

function setup(t, overrides = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-dep-prepare-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const profileDir = path.join(base, 'profile');
  const project = path.join(base, 'projects', P);
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  const audits = [];
  const announced = [];
  const builds = [];
  const located = [];
  let announceWaiters = [];
  const launcher = { depsVolumeName: (id) => 'jenny-deps-' + 'a'.repeat(32) + '-' + id };
  const harness = {
    base, profileDir, project, audits, announced, builds, located, launcher,
    stageRoot: path.join(profileDir, 'team-execution', 'manifests'),
    stateFile: path.join(profileDir, 'team-execution', 'deps', P + '.json'),
    auditAnswer: { ok: true },
    // Each call to the fake builder hands out a deferred the test settles.
    builder: async (options) => {
      const job = deferred();
      const listing = fs.readdirSync(options.manifestsDirectory).sort();
      builds.push({ options, job, listing });
      if (harness.onBuild) harness.onBuild(options);
      options.signal?.addEventListener('abort', () => job.reject(Object.assign(sandboxError('team_dep_cancelled'), { depsTouched: true })));
      return job.promise;
    },
    announceCount: (count) => new Promise((resolve) => {
      if (announced.length >= count) resolve();
      else announceWaiters.push([count, resolve]);
    }),
  };
  const dep = createDepPrepare({
    profileDir,
    launcher: () => launcher,
    imageId: () => IMAGE_ID,
    locate: (projectId) => { located.push(projectId); return projectId === P ? project : null; },
    gate: overrides.gate || (() => ({ ok: true })),
    audit: (entry) => { audits.push(entry); return harness.auditAnswer; },
    announce: (projectId) => {
      announced.push(projectId);
      announceWaiters = announceWaiters.filter(([count, resolve]) => (announced.length >= count ? (resolve(), false) : true));
    },
    builder: (options) => harness.builder(options),
    depsIdOf: () => DEPS_ID,
    clock: overrides.clock || (() => 1700000000000),
  });
  harness.dep = dep;
  t.after(() => dep.dispose());
  return harness;
}

const write = (h, name, content) => {
  fs.mkdirSync(path.dirname(path.join(h.project, name)), { recursive: true });
  fs.writeFileSync(path.join(h.project, name), content);
};
const stages = (h) => (fs.existsSync(h.stageRoot) ? fs.readdirSync(h.stageRoot) : []);
const nodeProject = (h) => {
  write(h, 'package.json', '{"name":"x"}');
  write(h, 'package-lock.json', '{"lockfileVersion":3}');
};

async function prepareOk(h) {
  const before = h.announced.length;
  const started = await h.dep.start(P, ACTOR);
  assert.equal(started.ok, true);
  h.builds.at(-1).job.resolve({ status: 'ready', bytes: 10 });
  await h.announceCount(before + 2);
  return started;
}

test('8. only the five names are staged, from the top folder when it qualifies (a child folder never overrides it)', async (t) => {
  const h = setup(t);
  nodeProject(h);
  write(h, 'app/package.json', '{"name":"child"}');
  write(h, 'app/package-lock.json', '{"lockfileVersion":1}');
  write(h, 'requirements.txt', 'requests==2.0\n');
  write(h, 'requirements-dev.txt', 'pytest==8.0\n');
  write(h, 'pyproject.toml', '[project]\nname="x"\n');
  write(h, '.env', 'SECRET=1');
  write(h, 'src/index.js', 'x');
  write(h, 'sub/package.json', '{}');
  write(h, 'README.md', 'x');
  const started = await h.dep.start(P, ACTOR);
  assert.equal(started.ok, true);
  assert.equal(started.deps.state, 'running');
  assert.equal(h.builds.length, 1);
  const { options, listing } = h.builds[0];
  assert.deepEqual(listing, ['package-lock.json', 'package.json', 'pyproject.toml', 'requirements-dev.txt', 'requirements.txt']);
  assert.equal(path.dirname(options.manifestsDirectory), h.stageRoot);
  assert.match(path.basename(options.manifestsDirectory), UUID);
  assert.equal(fs.readFileSync(path.join(options.manifestsDirectory, 'requirements.txt'), 'utf8'), 'requests==2.0\n');
  assert.equal(fs.readFileSync(path.join(options.manifestsDirectory, 'package.json'), 'utf8'), '{"name":"x"}');
  assert.equal(options.depsId, DEPS_ID);
  assert.equal(options.imageId, IMAGE_ID);
  assert.equal(options.launcher, h.launcher);
  assert.equal(options.timeoutMs, 300000);
  assert.throws(() => fs.writeFileSync(path.join(options.manifestsDirectory, 'requirements.txt'), 'x'), 'staged copies are read-only');
  h.builds[0].job.resolve({ status: 'ready', bytes: 1 });
  await h.announceCount(2);
});

test('9. a symlinked or hard-linked requirements.txt is refused before any audit or stage', async (t) => {
  const h = setup(t);
  write(h, 'real.txt', 'requests==2.0\n');
  fs.linkSync(path.join(h.project, 'real.txt'), path.join(h.project, 'requirements.txt'));
  const hard = await h.dep.start(P, ACTOR);
  assert.deepEqual(hard, hostFailure('invalid', 'team_dep_manifest_invalid'));
  assert.deepEqual(stages(h), []);
  assert.equal(h.audits.length, 0);
  assert.equal(h.builds.length, 0);

  fs.unlinkSync(path.join(h.project, 'requirements.txt'));
  try {
    fs.symlinkSync(path.join(h.project, 'real.txt'), path.join(h.project, 'requirements.txt'), 'file');
  } catch (error) {
    if (process.platform === 'win32') {
      // Junctions need no privilege: a junction under a manifest name is refused the same way.
      fs.mkdirSync(path.join(h.base, 'elsewhere'));
      fs.symlinkSync(path.join(h.base, 'elsewhere'), path.join(h.project, 'requirements.txt'), 'junction');
      assert.deepEqual(await h.dep.start(P, ACTOR), hostFailure('invalid', 'team_dep_manifest_invalid'));
      assert.equal(h.audits.length, 0);
      fs.unlinkSync(path.join(h.project, 'requirements.txt'));
    }
    t.skip('this platform cannot create a file symlink here (' + error.code + '); the hard-link and junction cases ran');
    return;
  }
  const soft = await h.dep.start(P, ACTOR);
  assert.deepEqual(soft, hostFailure('invalid', 'team_dep_manifest_invalid'));
  assert.deepEqual(stages(h), []);
  assert.equal(h.audits.length, 0);
  assert.equal(h.builds.length, 0);

  fs.unlinkSync(path.join(h.project, 'requirements.txt'));
  fs.mkdirSync(path.join(h.project, 'requirements.txt'));
  assert.deepEqual(await h.dep.start(P, ACTOR), hostFailure('invalid', 'team_dep_manifest_invalid'));
});

test('10. over 2 MiB is team_dep_manifests_too_large; no lock files is team_dep_no_manifests', async (t) => {
  const h = setup(t);
  write(h, 'package.json', '{}');
  write(h, 'pyproject.toml', '[project]\n');
  assert.deepEqual(await h.dep.start(P, ACTOR), hostFailure('invalid', 'team_dep_no_manifests'));
  write(h, 'requirements.txt', 'a'.repeat(2 * 1024 * 1024));
  assert.deepEqual(await h.dep.start(P, ACTOR), hostFailure('limit', 'team_dep_manifests_too_large'));
  assert.equal(h.audits.length, 0);
  assert.equal(h.builds.length, 0);
  assert.deepEqual(stages(h), []);
  assert.equal(h.dep.busy(), false);
});

test('11. a gate refusal is returned untouched and nothing is read from the project', async (t) => {
  const refusal = hostFailure('forbidden', 'team_dep_prepare_off');
  const h = setup(t, { gate: () => refusal });
  nodeProject(h);
  const answer = await h.dep.start(P, ACTOR);
  assert.equal(answer, refusal);
  assert.deepEqual(h.located, []);
  assert.equal(h.audits.length, 0);
  assert.deepEqual(stages(h), []);
});

test('12. audit first: an audit answering ok:false refuses, the builder is never called, no stage is left', async (t) => {
  const h = setup(t);
  nodeProject(h);
  h.auditAnswer = { ok: false };
  assert.deepEqual(await h.dep.start(P, ACTOR), hostFailure('unavailable', 'team_audit_unavailable'));
  assert.equal(h.builds.length, 0);
  assert.deepEqual(stages(h), []);
  assert.equal(fs.existsSync(h.stateFile), false);
  assert.equal(h.dep.busy(), false);
  assert.deepEqual(h.audits, [{ kind: 'env_prepare_started', project_id: P, actor_member_id: ACTOR }]);
});

test('13. success: running then ready, both audits in order, two announces, stage gone, readyDeps names the volume', async (t) => {
  let now = 1700000000000;
  const h = setup(t, { clock: () => now });
  nodeProject(h);
  const started = await h.dep.start(P, ACTOR);
  assert.deepEqual(started, { ok: true, deps: { state: 'running', prepared_at: null, prepared_by: ACTOR, reason: null } });
  assert.equal(h.dep.busy(), true);
  assert.equal(h.dep.readyDeps(P), null);
  assert.deepEqual(h.announced, [P]);
  assert.equal(stages(h).length, 1);
  now += 4000;
  h.builds[0].job.resolve({ status: 'ready', bytes: 10 });
  await h.announceCount(2);
  assert.deepEqual(h.announced, [P, P]);
  assert.deepEqual(stages(h), []);
  assert.equal(h.dep.busy(), false);
  assert.deepEqual(h.audits, [
    { kind: 'env_prepare_started', project_id: P, actor_member_id: ACTOR },
    { kind: 'env_prepare_finished', project_id: P, actor_member_id: ACTOR, detail: { ok: 1, duration_ms: 4000, manifests: 2 } },
  ]);
  assert.deepEqual(h.dep.stateOf(P), { state: 'ready', prepared_at: now, prepared_by: ACTOR, reason: null });
  assert.deepEqual(h.dep.readyDeps(P), { depsId: DEPS_ID, volume: h.launcher.depsVolumeName(DEPS_ID) });
  const doc = JSON.parse(fs.readFileSync(h.stateFile, 'utf8'));
  assert.equal(doc.schema_version, 1);
  assert.equal(doc.state, 'ready');
  assert.match(doc.digest, /^[a-f0-9]{64}$/u);
});

test('14. a failure after the build started clears the earlier set; one before the container exists keeps it', async (t) => {
  const h = setup(t);
  nodeProject(h);
  await prepareOk(h);
  assert.notEqual(h.dep.readyDeps(P), null);

  // Before the container existed (create refused): the earlier set is still in the volume.
  await h.dep.start(P, ACTOR);
  h.builds.at(-1).job.reject(Object.assign(sandboxError('docker_security_contract_invalid'), { depsTouched: false }));
  await h.announceCount(4);
  const kept = h.dep.stateOf(P);
  assert.equal(kept.state, 'failed');
  assert.equal(kept.reason, 'team_dep_failed');
  assert.equal(kept.prepared_by, ACTOR);
  assert.equal(typeof kept.prepared_at, 'number');
  assert.notEqual(h.dep.readyDeps(P), null, 'the earlier set is still in use');
  assert.notEqual(JSON.parse(fs.readFileSync(h.stateFile, 'utf8')).kept, null);

  // After the build started: the volume was emptied, so nothing is kept.
  await h.dep.start(P, ACTOR);
  h.builds.at(-1).job.reject(Object.assign(sandboxError('team_dep_npm_failed'), { depsTouched: true }));
  await h.announceCount(6);
  assert.deepEqual(h.dep.stateOf(P), { state: 'failed', prepared_at: null, prepared_by: null, reason: 'team_dep_npm_failed' });
  assert.equal(h.dep.readyDeps(P), null);
  assert.equal(JSON.parse(fs.readFileSync(h.stateFile, 'utf8')).kept, null);
  assert.deepEqual(h.audits.at(-1).detail, { ok: 0, duration_ms: 0, manifests: 2 });
  assert.deepEqual(stages(h), []);
});

test('15. stale after a lock file changes; ready again after a new prepare', async (t) => {
  const h = setup(t);
  nodeProject(h);
  await prepareOk(h);
  assert.equal(h.dep.stateOf(P).state, 'ready');
  write(h, 'package-lock.json', '{"lockfileVersion":3,"packages":{}}');
  assert.equal(h.dep.stateOf(P).state, 'stale');
  assert.notEqual(h.dep.readyDeps(P), null, 'a stale set still mounts');
  fs.unlinkSync(path.join(h.project, 'package-lock.json'));
  assert.equal(h.dep.stateOf(P).state, 'stale', 'an unreadable set of manifests reads as stale');
  write(h, 'package-lock.json', '{"lockfileVersion":3,"packages":{}}');
  await prepareOk(h);
  assert.equal(h.dep.stateOf(P).state, 'ready');
});

test('16. two starts at once: the second is team_dep_busy', async (t) => {
  const h = setup(t);
  nodeProject(h);
  const [first, second] = await Promise.all([h.dep.start(P, ACTOR), h.dep.start(P, ACTOR)]);
  assert.equal(first.ok, true);
  assert.deepEqual(second, hostFailure('conflict', 'team_dep_busy'));
  assert.equal(h.builds.length, 1);
  assert.equal(h.audits.length, 1);
  assert.equal(await h.dep.start('project_beta', ACTOR).then((value) => value.error.reason), 'team_dep_busy');
  h.builds[0].job.resolve({ status: 'ready', bytes: 1 });
  await h.announceCount(2);
});

test('17. reconcile turns running into failed/interrupted, removes leftover stages, and builds nothing', async (t) => {
  const h = setup(t);
  nodeProject(h);
  await h.dep.start(P, ACTOR);
  assert.equal(stages(h).length, 1);
  // A crash: a second instance over the same profile sees the running document and the stage.
  const fresh = createDepPrepare({
    profileDir: h.profileDir, launcher: () => h.launcher, imageId: () => IMAGE_ID, locate: () => h.project,
    gate: () => ({ ok: true }), audit: () => ({ ok: true }), announce: () => {},
    builder: () => { throw new Error('must not build'); }, depsIdOf: () => DEPS_ID,
  });
  const result = await fresh.reconcile();
  assert.equal(result.ok, true);
  assert.deepEqual(fresh.stateOf(P), { state: 'failed', prepared_at: null, prepared_by: null, reason: 'team_dep_interrupted' });
  assert.equal(JSON.parse(fs.readFileSync(h.stateFile, 'utf8')).kept, null);
  assert.deepEqual(stages(h), []);
  assert.equal(h.builds.length, 1);
  assert.equal(fresh.readyDeps(P), null);

  fs.mkdirSync(path.join(h.stageRoot, 'not-a-uuid'));
  assert.deepEqual(await fresh.reconcile(), hostFailure('unavailable', 'team_dep_stage_invalid'));
  fs.rmdirSync(path.join(h.stageRoot, 'not-a-uuid'));
  h.builds[0].job.resolve({ status: 'ready', bytes: 1 });
  await h.announceCount(2);
});

test('18. a broken state document reads as none and is set aside; removeProject drops the document', async (t) => {
  const h = setup(t);
  fs.mkdirSync(path.dirname(h.stateFile), { recursive: true });
  fs.writeFileSync(h.stateFile, '{not json');
  assert.deepEqual(h.dep.stateOf(P), { state: 'none', prepared_at: null, prepared_by: null, reason: null });
  assert.equal(h.dep.readyDeps(P), null);
  fs.writeFileSync(h.stateFile, JSON.stringify({ schema_version: 2, state: 'ready' }));
  assert.equal(h.dep.stateOf(P).state, 'none', 'a newer file fails closed');
  assert.equal(h.dep.stateOf('../escape').state, 'none');
  nodeProject(h);
  await prepareOk(h);
  assert.equal(h.dep.removeProject(P), true);
  assert.equal(fs.existsSync(h.stateFile), false);
  assert.equal(h.dep.stateOf(P).state, 'none');
});

test('dispose aborts a running build and waits for its cleanup', async (t) => {
  const h = setup(t);
  nodeProject(h);
  await h.dep.start(P, ACTOR);
  await h.dep.dispose();
  assert.equal(h.dep.busy(), false);
  assert.deepEqual(stages(h), []);
  assert.equal(h.dep.stateOf(P).reason, 'team_dep_cancelled');
  assert.deepEqual(await h.dep.start(P, ACTOR), hostFailure('unavailable', 'team_execution_unavailable'));
});

// ----------------------------------------------------------------------------- JB-007: one folder down (owner D2 = A)

test('19. manifests one folder down are found and staged; the project then reads ready, not stale', async (t) => {
  const h = setup(t);
  write(h, 'app/package.json', '{"name":"child"}');
  write(h, 'app/package-lock.json', '{"lockfileVersion":3}');
  write(h, 'app/src/package.json', '{"deeper":true}');
  write(h, 'app/.env', 'SECRET=1');
  const started = await h.dep.start(P, ACTOR);
  assert.equal(started.ok, true);
  assert.deepEqual(h.builds[0].listing, ['package-lock.json', 'package.json']);
  assert.equal(fs.readFileSync(path.join(h.builds[0].options.manifestsDirectory, 'package.json'), 'utf8'), '{"name":"child"}');
  h.builds[0].job.resolve({ status: 'ready', bytes: 1 });
  await h.announceCount(2);
  assert.equal(h.dep.stateOf(P).state, 'ready');
  write(h, 'app/package-lock.json', '{"lockfileVersion":3,"packages":{}}');
  assert.equal(h.dep.stateOf(P).state, 'stale');
});

test('20. two child folders with package files are team_dep_manifest_ambiguous; one qualifying among plain folders is fine', async (t) => {
  const h = setup(t);
  write(h, 'api/requirements.txt', 'flask==3.0\n');
  write(h, 'web/package.json', '{}');
  write(h, 'web/package-lock.json', '{}');
  write(h, 'docs/readme.md', 'x');
  assert.deepEqual(await h.dep.start(P, ACTOR), hostFailure('invalid', 'team_dep_manifest_ambiguous'));
  assert.equal(h.audits.length, 0);
  assert.equal(h.builds.length, 0);
  assert.deepEqual(stages(h), []);
  fs.rmSync(path.join(h.project, 'api'), { recursive: true });
  const started = await h.dep.start(P, ACTOR);
  assert.equal(started.ok, true);
  assert.deepEqual(h.builds[0].listing, ['package-lock.json', 'package.json']);
  h.builds[0].job.resolve({ status: 'ready', bytes: 1 });
  await h.announceCount(2);
});

test('21. a linked child folder is not followed; a folder with only half a node pair does not count', async (t) => {
  const h = setup(t);
  fs.mkdirSync(path.join(h.base, 'elsewhere'));
  fs.writeFileSync(path.join(h.base, 'elsewhere', 'package.json'), '{}');
  fs.writeFileSync(path.join(h.base, 'elsewhere', 'package-lock.json'), '{}');
  try {
    fs.symlinkSync(path.join(h.base, 'elsewhere'), path.join(h.project, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    t.skip('this platform cannot create a directory link here (' + error.code + ')');
    return;
  }
  assert.deepEqual(await h.dep.start(P, ACTOR), hostFailure('invalid', 'team_dep_no_manifests'));
  assert.equal(h.audits.length, 0);
  assert.equal(h.builds.length, 0);
  write(h, 'half/package.json', '{}');
  assert.deepEqual(await h.dep.start(P, ACTOR), hostFailure('invalid', 'team_dep_no_manifests'));
  // A real qualifying folder beside the link is the one chosen: the link is not counted, so it is not ambiguous.
  write(h, 'real/requirements.txt', 'a==1\n');
  const started = await h.dep.start(P, ACTOR);
  assert.equal(started.ok, true);
  assert.deepEqual(h.builds[0].listing, ['requirements.txt']);
  h.builds[0].job.resolve({ status: 'ready', bytes: 1 });
  await h.announceCount(2);
});

test('22. a listing past 256 entries is refused as team_dep_manifest_invalid', async (t) => {
  const h = setup(t);
  for (let i = 0; i < 260; i += 1) fs.mkdirSync(path.join(h.project, 'd' + String(i).padStart(3, '0')));
  write(h, 'd000/requirements.txt', 'a==1\n');
  assert.deepEqual(await h.dep.start(P, ACTOR), hostFailure('invalid', 'team_dep_manifest_invalid'));
  assert.equal(h.builds.length, 0);
});

// ----------------------------------------------------------------------------- JB-018: the status read is cached

test('23. stateOf with unchanged manifests does not open them again; an edit makes it stale', async (t) => {
  const h = setup(t);
  nodeProject(h);
  await prepareOk(h);
  const opened = [];
  const real = fs.openSync;
  t.mock.method(fs, 'openSync', (file, ...rest) => {
    if (String(file).startsWith(h.project)) opened.push(path.basename(String(file)));
    return real(file, ...rest);
  });
  assert.equal(h.dep.stateOf(P).state, 'ready');
  const first = opened.length;
  assert.equal(h.dep.stateOf(P).state, 'ready');
  assert.equal(h.dep.stateOf(P).state, 'ready');
  assert.equal(opened.length, first, 'the unchanged files were not opened again');
  write(h, 'package-lock.json', '{"lockfileVersion":3,"packages":{"x":1}}');
  assert.equal(h.dep.stateOf(P).state, 'stale');
  assert.ok(opened.length > first, 'a changed file is read again');
  assert.equal(h.dep.stateOf(P).state, 'stale');
});

test('JB-499: each build is tracked, and one whose container was not confirmed gone is reported as unconfirmed', async (t) => {
  const closed = [];
  const h = setup(t, { gate: () => ({ ok: true, track: () => (confirmed) => closed.push(confirmed) }) });
  nodeProject(h);
  await prepareOk(h);
  assert.deepEqual(closed, [true]);
  const before = h.announced.length;
  await h.dep.start(P, ACTOR);
  h.builds.at(-1).job.reject(Object.assign(sandboxError('sandbox_cleanup_unconfirmed'), { cleanupUnconfirmed: true }));
  await h.announceCount(before + 2);
  assert.deepEqual(closed, [true, false]);
  assert.equal(h.dep.stateOf(P).reason, 'team_dep_failed');
});
