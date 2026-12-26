'use strict';

// Row 216 phase 2: the storage root for models, engines and runtimes (storage.modelsFolder).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  applyStorageRoot,
  getStorageRoot,
  hasSeparateStorageRoot,
  readConfiguredModelsFolder,
  resetStorageRootForTests,
  resolveStorageRoot,
} = require('../services/main/storage-roots');
const { cleanupTrackedResources, createTrackedTempDir } = require('./helpers/resource-cleanup');

test.afterEach(async () => {
  resetStorageRootForTests();
  await cleanupTrackedResources();
});

function writeConfig(userDataPath, value) {
  fs.writeFileSync(path.join(userDataPath, 'shell-config.json'), typeof value === 'string' ? value : JSON.stringify(value));
}

function fakeApp(userDataPath) {
  const events = [];
  return { events, getPath: () => userDataPath, exit: (code) => events.push(`exit:${code}`) };
}

test('an empty setting keeps the profile folder; a usable folder becomes the root', () => {
  const userDataPath = createTrackedTempDir('jenny-storage-profile-');
  assert.deepEqual(resolveStorageRoot({ userDataPath }), {
    source: 'profile', root: userDataPath, configured: '', missing: false, problem: null,
  });
  const folder = createTrackedTempDir('jenny-storage-root-');
  const resolved = resolveStorageRoot({ userDataPath, configured: folder });
  assert.equal(resolved.source, 'setting');
  assert.equal(resolved.root, path.resolve(folder));
  assert.equal(resolved.problem, null);
  assert.equal(resolved.missing, false);
});

test('a missing folder under a plain parent is allowed and created at first use', () => {
  const parent = createTrackedTempDir('jenny-storage-parent-');
  const missing = path.join(parent, 'not', 'yet');
  const resolved = resolveStorageRoot({ userDataPath: parent, configured: missing });
  assert.equal(resolved.problem, null);
  assert.equal(resolved.missing, true);
  assert.equal(resolved.root, path.resolve(missing));
});

test('a file, a relative path or a network path is refused with a reason and no root', () => {
  const parent = createTrackedTempDir('jenny-storage-bad-');
  const file = path.join(parent, 'file.txt');
  fs.writeFileSync(file, 'x');
  for (const [configured, reason] of [[file, /not a folder/], ['relative\\models', /local drive/]]) {
    const resolved = resolveStorageRoot({ userDataPath: parent, configured });
    assert.match(resolved.problem, reason);
    assert.equal(resolved.root, '');
  }
  const unc = resolveStorageRoot({ userDataPath: parent, configured: '\\\\server\\share\\models', platform: 'win32' });
  assert.match(unc.problem, /local drive/);
});

test('a junction, or a missing folder behind one, is refused (win32)', { skip: process.platform !== 'win32' }, () => {
  const parent = createTrackedTempDir('jenny-storage-link-');
  const target = path.join(parent, 'target');
  fs.mkdirSync(target);
  const junction = path.join(parent, 'junction');
  fs.symlinkSync(target, junction, 'junction');
  assert.match(resolveStorageRoot({ userDataPath: parent, configured: junction }).problem, /link/);
  assert.match(resolveStorageRoot({ userDataPath: parent, configured: path.join(junction, 'models') }).problem, /link/);
  assert.match(resolveStorageRoot({ userDataPath: parent, configured: path.join(junction, 'a', 'b') }).problem, /link/);
});

test('the setting is read from shell-config.json, tolerating a BOM and refusing junk', () => {
  const userDataPath = createTrackedTempDir('jenny-storage-config-');
  assert.equal(readConfiguredModelsFolder(userDataPath), '');
  writeConfig(userDataPath, `${String.fromCharCode(0xfeff)}${JSON.stringify({ storage: { modelsFolder: '  G:\\llmmodels\\jenny  ' } })}`);
  assert.equal(readConfiguredModelsFolder(userDataPath), 'G:\\llmmodels\\jenny');
  writeConfig(userDataPath, '{ not json');
  assert.equal(readConfiguredModelsFolder(userDataPath), '');
  writeConfig(userDataPath, { storage: { modelsFolder: 7 } });
  assert.equal(readConfiguredModelsFolder(userDataPath), '');
  assert.equal(readConfiguredModelsFolder(''), '');
});

// A locked settings file (antivirus, backup) must not read as "no setting": that would put models in the profile.
test('a settings file that cannot be read is retried, then blocks; only a missing file means no setting', () => {
  const userDataPath = createTrackedTempDir('jenny-storage-locked-');
  writeConfig(userDataPath, { storage: { modelsFolder: 'G:\\llmmodels\\jenny' } });
  const busy = () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); };
  let failures = 1;
  const flaky = { ...fs, statSync: (...args) => (failures-- > 0 ? busy() : fs.statSync(...args)) };
  assert.equal(readConfiguredModelsFolder(userDataPath, { fsApi: flaky }), 'G:\\llmmodels\\jenny', 'a passing lock is waited out');
  assert.equal(readConfiguredModelsFolder(userDataPath, { fsApi: { ...fs, statSync: busy } }), null);

  const boxes = [];
  const app = fakeApp(userDataPath);
  const blocked = applyStorageRoot({ app, dialog: { showErrorBox: (title, message) => boxes.push(message) }, fsApi: { ...fs, statSync: busy }, autoStart: () => true });
  assert.equal(blocked.blocked, true);
  assert.match(blocked.problem, /could not be read/);
  assert.ok(boxes[0].includes('shell-config.json'));
  assert.deepEqual(app.events, ['exit:1']);
});

test('a path longer than the settings keep is refused at launch, not dropped at the next write', () => {
  const parent = createTrackedTempDir('jenny-storage-long-');
  const long = path.join(parent, 'x'.repeat(520));
  assert.match(resolveStorageRoot({ userDataPath: parent, configured: long }).problem, /longer than 512/);
});

test('a missing folder is created when the launch applies it, so every owner finds it there', () => {
  const userDataPath = createTrackedTempDir('jenny-storage-create-');
  const missing = path.join(userDataPath, '..', `${path.basename(userDataPath)}-models`, 'jenny');
  writeConfig(userDataPath, { storage: { modelsFolder: missing } });
  const app = fakeApp(userDataPath);
  try {
    const applied = applyStorageRoot({ app, dialog: {}, autoStart: () => true });
    assert.equal(applied.blocked, false);
    assert.equal(fs.statSync(missing).isDirectory(), true);
    assert.equal(getStorageRoot(app), path.resolve(missing));
  } finally {
    fs.rmSync(path.dirname(path.resolve(missing)), { recursive: true, force: true });
  }
});

test('applying a usable setting makes it the root for this launch; the profile is the default', () => {
  const userDataPath = createTrackedTempDir('jenny-storage-apply-');
  const app = fakeApp(userDataPath);
  assert.equal(getStorageRoot(app), userDataPath, 'before apply: the profile folder');
  assert.equal(applyStorageRoot({ app, dialog: {}, autoStart: () => true }).blocked, false);
  assert.equal(getStorageRoot(app), userDataPath);
  assert.equal(hasSeparateStorageRoot(), false);

  const folder = createTrackedTempDir('jenny-storage-apply-root-');
  writeConfig(userDataPath, { storage: { modelsFolder: folder } });
  const applied = applyStorageRoot({ app, dialog: {}, autoStart: () => true });
  assert.equal(applied.blocked, false);
  assert.equal(getStorageRoot(app), path.resolve(folder));
  assert.equal(hasSeparateStorageRoot(), true);
  assert.deepEqual(app.events, []);
});

test('an unusable setting blocks a real launch with a dialog naming the folder, never a fallback', () => {
  const userDataPath = createTrackedTempDir('jenny-storage-blocked-');
  const file = path.join(userDataPath, 'models.txt');
  fs.writeFileSync(file, 'x');
  writeConfig(userDataPath, { storage: { modelsFolder: file } });
  const boxes = [];
  const dialog = { showErrorBox: (title, message) => boxes.push(`${title}|${message}`) };

  const tooling = fakeApp(userDataPath);
  assert.equal(applyStorageRoot({ app: tooling, dialog, autoStart: () => false }).blocked, true);
  assert.deepEqual(boxes, [], 'a plain require is told, not stopped');
  assert.deepEqual(tooling.events, []);

  const launch = fakeApp(userDataPath);
  const blocked = applyStorageRoot({ app: launch, dialog, autoStart: () => true });
  assert.equal(blocked.blocked, true);
  assert.equal(boxes.length, 1);
  assert.ok(boxes[0].includes('models folder') && boxes[0].includes(file) && boxes[0].includes('storage.modelsFolder'));
  assert.deepEqual(launch.events, ['exit:1']);
  assert.equal(hasSeparateStorageRoot(), false);
});


test('resolveModelsDirectory uses modelsDownloadDir directly without a duplicate models child', (t) => {
  const os = require('os');
  const { resolveModelsDirectory } = require('../services/main/storage-roots');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-models-dir-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const profile = path.join(tmp, 'profile');
  const custom = path.join(tmp, 'Jenny Models');
  const fallback = resolveModelsDirectory({ userDataPath: profile, storageRoot: profile, modelsDownloadDir: '' });
  assert.equal(fallback.source, 'storage_root');
  assert.equal(fallback.dir, path.join(profile, 'models'));

  const direct = resolveModelsDirectory({ userDataPath: profile, storageRoot: profile, modelsDownloadDir: custom });
  assert.equal(direct.source, 'download_dir');
  assert.equal(direct.problem, null);
  assert.equal(direct.dir, path.resolve(custom));
  assert.equal(path.basename(direct.dir), 'Jenny Models');
});

test('scanExternalModelLocations bounds, deduplicates, skips helpers/partials, and enforces containment', async (t) => {
  const os = require('os');
  const { scanExternalModelLocations } = require('../services/main/external-model-scan');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-ext-scan-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const lms = path.join(tmp, 'lm-studio');
  const outside = path.join(tmp, 'outside');
  fs.mkdirSync(path.join(lms, 'vendor', 'qwen'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  // Write minimal GGUF magic header ('GGUF' + version 3)
  const ggufHeader = Buffer.alloc(64);
  ggufHeader.write('GGUF', 0, 'ascii');
  ggufHeader.writeUInt32LE(3, 4);
  const model1 = path.join(lms, 'vendor', 'qwen', 'Qwen3.8-8B-Q4_K_M.gguf');
  const helper1 = path.join(lms, 'vendor', 'qwen', 'mmproj-model-f16.gguf');
  const partial1 = path.join(lms, 'vendor', 'qwen', 'Qwen3.8-8B.gguf.part');
  fs.writeFileSync(model1, ggufHeader);
  fs.writeFileSync(helper1, ggufHeader);
  fs.writeFileSync(partial1, ggufHeader);
  const outsideFile = path.join(outside, 'secret.gguf');
  fs.writeFileSync(outsideFile, ggufHeader);
  try {
    fs.symlinkSync(outsideFile, path.join(lms, 'vendor', 'qwen', 'escape.gguf'));
  } catch (_error) { /* non-admin Windows without symlink privilege: skip symlink case */ }

  const res = await scanExternalModelLocations({
    locations: [{ source: 'lm-studio', label: 'LM Studio', dir: lms }],
  });
  assert.equal(res.ok, true);
  assert.equal(res.candidates.length, 1);
  assert.equal(res.candidates[0].fileName, 'Qwen3.8-8B-Q4_K_M.gguf');
  assert.ok(res.skipped.some((s) => s.reason === 'helper_or_non_chat'));
  assert.ok(res.skipped.some((s) => s.reason === 'partial_download'));
});
