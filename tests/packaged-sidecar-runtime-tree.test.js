'use strict';

// The one-dir packaged sidecar (row 203, S2): the manifest's runtime folder
// digest, and the launch checks that refuse a folder that does not match it.
// Real temp folders: the digest must equal what build_sidecar_artifact.py and
// build/afterPack.js compute over the same files.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  hashRuntimeTree,
  hashRuntimeTreeSync,
  listRuntimeFiles,
  readRuntimeManifest,
  runtimeMismatch,
} = require('../services/backend/packaged-sidecar-runtime-tree');
const {
  resolvePackagedSidecarLaunch,
  resolvePackagedSidecarLaunchAsync,
} = require('../services/backend/packaged-sidecar-launch');
const { API_VERSION } = require('../services/backend/sidecar-client');
const { cleanupTrackedResources, createTrackedTempDir } = require('./helpers/resource-cleanup');

test.afterEach(async () => {
  await cleanupTrackedResources();
});

const sha256Hex = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const RUNTIME_FILES = { 'python312.dll': 'interpreter', 'base_library.zip': 'stdlib', 'pkg/_ext.pyd': 'extension' };

// The digest as the build script defines it, written out independently.
function expectedTreeDigest(files) {
  const tree = crypto.createHash('sha256');
  for (const relative of Object.keys(files).sort()) {
    tree.update(`${relative}\t${Buffer.byteLength(files[relative])}\t${sha256Hex(files[relative])}\n`);
  }
  return tree.digest('hex');
}

function writeTree(rootDir, files) {
  for (const [relative, content] of Object.entries(files)) {
    const filePath = path.join(rootDir, relative);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content);
  }
}

function buildResources({ manifestPatch = {}, files = RUNTIME_FILES } = {}) {
  const resourcesPath = path.join(createTrackedTempDir('jenny-onedir-sidecar-'), 'resources');
  const sidecarDir = path.join(resourcesPath, 'sidecar');
  const runtimeDir = path.join(sidecarDir, 'sidecar-runtime');
  fs.mkdirSync(sidecarDir, { recursive: true });
  fs.writeFileSync(path.join(sidecarDir, 'sidecar.exe'), 'launcher');
  if (files) writeTree(runtimeDir, files);
  const manifest = {
    api_version: API_VERSION,
    artifact_name: 'sidecar.exe',
    build_platform: process.platform,
    sha256: sha256Hex('launcher'),
    layout: 'onedir',
    runtime_dir: 'sidecar-runtime',
    runtime_files: Object.keys(RUNTIME_FILES).length,
    runtime_sha256: expectedTreeDigest(RUNTIME_FILES),
    ...manifestPatch,
  };
  fs.writeFileSync(path.join(sidecarDir, 'manifest.json'), JSON.stringify(manifest));
  return { resourcesPath, sidecarDir, runtimeDir };
}

test('the tree digest is one path, size and hash line per file, sorted, and both readers agree', async () => {
  const rootDir = createTrackedTempDir('jenny-runtime-tree-');
  writeTree(rootDir, RUNTIME_FILES);
  assert.deepEqual(listRuntimeFiles(rootDir).map((entry) => entry.relative), ['base_library.zip', 'pkg/_ext.pyd', 'python312.dll']);
  const sync = hashRuntimeTreeSync(rootDir);
  assert.deepEqual(sync, { files: 3, sha256: expectedTreeDigest(RUNTIME_FILES) });
  assert.deepEqual(await hashRuntimeTree(rootDir), sync);
});

test('a changed, renamed, added or removed file changes the digest or the count', () => {
  const rootDir = createTrackedTempDir('jenny-runtime-tree-');
  writeTree(rootDir, RUNTIME_FILES);
  const runtime = { files: 3, sha256: expectedTreeDigest(RUNTIME_FILES) };
  assert.equal(runtimeMismatch(runtime, hashRuntimeTreeSync(rootDir)), '');
  fs.writeFileSync(path.join(rootDir, 'pkg', '_ext.pyd'), 'EXTENSION');
  assert.match(runtimeMismatch(runtime, hashRuntimeTreeSync(rootDir)), /does not match the manifest/);
  fs.writeFileSync(path.join(rootDir, 'pkg', '_ext.pyd'), 'extension');
  fs.renameSync(path.join(rootDir, 'pkg', '_ext.pyd'), path.join(rootDir, 'pkg', '_other.pyd'));
  assert.match(runtimeMismatch(runtime, hashRuntimeTreeSync(rootDir)), /does not match the manifest/);
  fs.writeFileSync(path.join(rootDir, 'planted.dll'), 'planted');
  assert.match(runtimeMismatch(runtime, hashRuntimeTreeSync(rootDir)), /holds 4 files, the manifest lists 3/);
});

test('a manifest without a layout is a one-file sidecar; a one-dir manifest must name its folder and digest', () => {
  assert.deepEqual(readRuntimeManifest({}), { ok: true, runtime: null });
  assert.deepEqual(readRuntimeManifest({ layout: 'onefile' }), { ok: true, runtime: null });
  const good = { layout: 'onedir', runtime_dir: 'sidecar-runtime', runtime_files: 3, runtime_sha256: 'a'.repeat(64) };
  assert.deepEqual(readRuntimeManifest(good).runtime, { dirName: 'sidecar-runtime', files: 3, sha256: 'a'.repeat(64) });
  for (const patch of [
    { layout: 'zip' },
    { runtime_dir: '' }, { runtime_dir: '..' }, { runtime_dir: '../elsewhere' }, { runtime_dir: 'a/b' }, { runtime_dir: 'a\\b' },
    { runtime_sha256: 'short' }, { runtime_files: 0 }, { runtime_files: '3' },
  ]) {
    assert.equal(readRuntimeManifest({ ...good, ...patch }).ok, false, JSON.stringify(patch));
  }
});

test('a one-dir sidecar whose launcher and runtime folder match the manifest is accepted by both resolvers', async () => {
  const fixture = buildResources();
  const sync = resolvePackagedSidecarLaunch({ resourcesPath: fixture.resourcesPath, probeVersion: false });
  assert.equal(sync.ok, true, sync.failureReason);
  assert.equal(sync.launchCommand, path.join(fixture.sidecarDir, 'sidecar.exe'));
  const asyncSpec = await resolvePackagedSidecarLaunchAsync({ resourcesPath: fixture.resourcesPath, probeVersion: false });
  assert.equal(asyncSpec.ok, true, asyncSpec.failureReason);
});

test('a tampered, incomplete or missing runtime folder is refused before anything is started', async () => {
  const spawned = [];
  const refuse = async (fixture, pattern) => {
    const options = {
      resourcesPath: fixture.resourcesPath,
      spawnSyncImpl: () => { spawned.push('sync'); return { status: 0, stdout: API_VERSION }; },
      spawnImpl: () => { spawned.push('async'); throw new Error('must not spawn'); },
    };
    const sync = resolvePackagedSidecarLaunch(options);
    assert.equal(sync.ok, false);
    assert.match(sync.failureReason, pattern);
    const asyncSpec = await resolvePackagedSidecarLaunchAsync(options);
    assert.equal(asyncSpec.ok, false);
    assert.match(asyncSpec.failureReason, pattern);
  };

  const tampered = buildResources();
  fs.writeFileSync(path.join(tampered.runtimeDir, 'python312.dll'), 'INTERPRETER');
  await refuse(tampered, /runtime folder does not match the manifest/);

  const planted = buildResources();
  fs.writeFileSync(path.join(planted.runtimeDir, 'planted.dll'), 'planted');
  await refuse(planted, /holds 4 files, the manifest lists 3/);

  await refuse(buildResources({ files: null }), /runtime folder is missing/);
  await refuse(buildResources({ manifestPatch: { runtime_dir: '..' } }), /runtime_dir must be a folder name/);
  await refuse(buildResources({ manifestPatch: { runtime_sha256: '' } }), /runtime_sha256 is invalid/);
  assert.deepEqual(spawned, []);
});

test('a cached version probe does not excuse a runtime folder that changed since', async () => {
  const fixture = buildResources();
  const probeCachePath = path.join(path.dirname(fixture.resourcesPath), 'probe-cache.json');
  const { EventEmitter } = require('node:events');
  let probes = 0;
  const spawnImpl = () => {
    probes += 1;
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    setImmediate(() => { child.stdout.emit('data', `${API_VERSION}\n`); child.emit('close', 0); });
    return child;
  };
  const options = { resourcesPath: fixture.resourcesPath, spawnImpl, probeCachePath, appVersion: '1.0.0-test' };
  const first = await resolvePackagedSidecarLaunchAsync(options);
  assert.equal(first.ok, true, first.failureReason);
  const second = await resolvePackagedSidecarLaunchAsync(options);
  assert.equal(second.validationTimings.probeCached, true);
  assert.equal(probes, 1);

  fs.writeFileSync(path.join(fixture.runtimeDir, 'base_library.zip'), 'STDLIB');
  const third = await resolvePackagedSidecarLaunchAsync(options);
  assert.equal(third.ok, false);
  assert.match(third.failureReason, /runtime folder does not match the manifest/);
  assert.equal(fs.existsSync(probeCachePath), false, 'the cached probe is dropped with the refusal');
  assert.equal(probes, 1);
});
