'use strict';

// new-test-file: a new surface. tests/data-lifecycle-cleanup.test.js sits at 593 lines (cap 600), so the
// storage-root (models folder) cases for cleanup, the service overview and the removal hand-off live here.

// Row 216 phase 2: models, engines and runtimes may live in a storage root of their own.
// Cleanup never touches, moves or lists it as unknown; the uninstall assistant can remove
// its models, engines and runtimes folders (only those) on an explicit choice.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { cleanupJennyData, validateCleanupTarget } = require('../services/data-lifecycle/cleanup-service');
const { DataLifecycleService } = require('../services/data-lifecycle/data-lifecycle-service');
const { createRemovalPreparation } = require('../services/main/data-lifecycle-ipc-registration');
const { normalizeRemovalOptions } = require('../services/main/uninstall-assistant-main');
const { linkDirectory } = require('./helpers/platform-skips');
const {
  STORAGE_ROOT_CHILDREN, isWithinOrEqual, separateStorageRoot,
} = require('../services/data-lifecycle/storage-root-paths');

function write(file, text = 'x') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-storage-root-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const userDataPath = path.join(root, 'profile');
  const storageRoot = path.join(root, 'llmmodels', 'jenny');
  write(path.join(userDataPath, 'sessions', 'a.json'), 'a');
  write(path.join(userDataPath, 'engines', 'left-over.bin'), 'l');
  write(path.join(storageRoot, 'models', 'm.gguf'), 'm'.repeat(300));
  write(path.join(storageRoot, 'engines', 'ninfer', 'e.bin'), 'e'.repeat(700));
  write(path.join(storageRoot, 'runtimes', 'r.bin'), 'r'.repeat(100));
  write(path.join(storageRoot, 'other', 'stranger.txt'), 'keep me');
  return { root, userDataPath, storageRoot };
}

const exists = (...parts) => fs.existsSync(path.join(...parts));

test('path helpers: a separate root is any other absolute folder, compared case-insensitively on win32', () => {
  const profile = path.join(os.tmpdir(), 'Jenny-Case', 'profile');
  const caseVariant = path.join(os.tmpdir(), 'jenny-case', 'PROFILE');
  assert.equal(separateStorageRoot(profile, path.join(os.tmpdir(), 'models')), path.resolve(os.tmpdir(), 'models'));
  assert.equal(separateStorageRoot(profile, `${profile}${path.sep}`), '');
  assert.equal(separateStorageRoot(profile, caseVariant), process.platform !== 'win32' ? path.resolve(caseVariant) : '');
  assert.equal(separateStorageRoot(profile, ''), '');
  assert.equal(separateStorageRoot(profile, 'relative/path'), '');
  assert.equal(separateStorageRoot('', path.join(os.tmpdir(), 'models')), '', 'no profile, no root');
  const root = path.join(os.tmpdir(), 'm');
  assert.equal(isWithinOrEqual(root, path.join(root, 'engines')), true);
  assert.equal(isWithinOrEqual(root, root), true);
  assert.equal(isWithinOrEqual(root, `${root}2`), false);
  assert.equal(isWithinOrEqual(root, path.dirname(root)), false);
  assert.deepEqual([...STORAGE_ROOT_CHILDREN], ['models', 'engines', 'runtimes']);
});

test('cleanup leaves a separate storage root alone and never lists it as unknown', async (t) => {
  const fx = fixture(t);
  const result = await cleanupJennyData({ userDataPath: fx.userDataPath, storageRoot: fx.storageRoot });
  assert.equal(result.ok, true);
  assert.equal(exists(fx.userDataPath, 'sessions'), false, 'profile children are cleaned as before');
  assert.equal(exists(fx.userDataPath, 'engines'), false);
  for (const name of ['models', 'engines', 'runtimes']) assert.equal(exists(fx.storageRoot, name), true, name);
  assert.equal(exists(fx.storageRoot, 'other', 'stranger.txt'), true);
  assert.equal(result.results.some((entry) => entry.kind === 'storage_root_child'), false);
});

test('a storage root inside the profile is not listed as unknown, not removed, and keeps the profile folder', async (t) => {
  const fx = fixture(t);
  const nested = path.join(fx.userDataPath, 'model-store');
  write(path.join(nested, 'models', 'm.gguf'), 'm');
  const result = await cleanupJennyData({ userDataPath: fx.userDataPath, storageRoot: nested });
  assert.equal(result.ok, true);
  assert.deepEqual(result.unknownUserDataChildren, []);
  assert.equal(exists(nested, 'models', 'm.gguf'), true);
  assert.equal(exists(fx.userDataPath), true, 'the profile folder is not removed around the root');
});

test('defense in depth: a cleanup target inside or equal to the storage root is retained, never removed', async (t) => {
  const fx = fixture(t);
  // A storage root that is a known profile child, and one nested in a known child.
  for (const storageRoot of [path.join(fx.userDataPath, 'engines'), path.join(fx.userDataPath, 'sessions', 'deep')]) {
    write(path.join(storageRoot, 'models', 'keep.gguf'), 'k');
    const result = await cleanupJennyData({ userDataPath: fx.userDataPath, storageRoot, includeUserData: true });
    assert.equal(result.ok, false, storageRoot);
    assert.equal(exists(storageRoot, 'models', 'keep.gguf'), true, storageRoot);
    const refused = result.results.find((entry) => entry.status === 'retained' && entry.reason === 'storage_root');
    assert.ok(refused, `a target over ${storageRoot} is refused`);
  }
});

test('removeStorageModels removes only models, engines and runtimes under a separate root', async (t) => {
  const fx = fixture(t);
  const result = await cleanupJennyData({
    userDataPath: fx.userDataPath, storageRoot: fx.storageRoot, includeUserData: false, removeStorageModels: true,
  });
  assert.equal(result.ok, true);
  for (const name of ['models', 'engines', 'runtimes']) assert.equal(exists(fx.storageRoot, name), false, name);
  assert.equal(exists(fx.storageRoot, 'other', 'stranger.txt'), true, 'anything else in the root stays');
  assert.equal(exists(fx.storageRoot), true, 'the root itself stays');
  assert.equal(exists(fx.userDataPath, 'sessions'), true, 'includeUserData:false leaves the profile');
  assert.deepEqual(
    result.results.filter((entry) => entry.kind === 'storage_root_child').map((entry) => [entry.name, entry.status]),
    [['models', 'removed'], ['engines', 'removed'], ['runtimes', 'removed']],
  );
});

test('removeStorageModels does nothing without a separate root or without the exact true', async (t) => {
  const fx = fixture(t);
  for (const options of [
    { removeStorageModels: true },
    { storageRoot: fx.userDataPath, removeStorageModels: true },
    { storageRoot: fx.storageRoot },
    { storageRoot: fx.storageRoot, removeStorageModels: 'true' },
    { storageRoot: 'relative-root', removeStorageModels: true },
  ]) {
    const result = await cleanupJennyData({ userDataPath: fx.userDataPath, includeUserData: false, ...options });
    assert.equal(result.results.some((entry) => entry.kind === 'storage_root_child'), false, JSON.stringify(options));
  }
  for (const name of ['models', 'engines', 'runtimes']) assert.equal(exists(fx.storageRoot, name), true, name);
});

test('a storage child that is a junction or holds one is retained and its target untouched', async (t) => {
  const fx = fixture(t);
  const outside = path.join(fx.root, 'outside');
  write(path.join(outside, 'keep.txt'), 'keep');
  linkDirectory(outside, path.join(fx.storageRoot, 'models', 'linked'));
  const result = await cleanupJennyData({
    userDataPath: fx.userDataPath, storageRoot: fx.storageRoot, includeUserData: false, removeStorageModels: true,
  });
  assert.equal(result.ok, false);
  assert.deepEqual(
    result.results.find((entry) => entry.name === 'models'),
    { kind: 'storage_root_child', name: 'models', status: 'retained', reason: 'reparse_or_symlink' },
  );
  assert.equal(exists(outside, 'keep.txt'), true);
  assert.equal(exists(fx.storageRoot, 'models', 'm.gguf'), true);
});

test('forged storage targets fail validation', (t) => {
  const fx = fixture(t);
  const valid = { kind: 'storage_root_child', root: fx.storageRoot, name: 'models', path: path.join(fx.storageRoot, 'models') };
  const options = { storageRoot: fx.storageRoot };
  assert.equal(validateCleanupTarget(valid, options), true);
  assert.equal(validateCleanupTarget(valid), false, 'no storageRoot given');
  assert.equal(validateCleanupTarget(valid, { storageRoot: path.join(fx.root, 'elsewhere') }), false);
  assert.equal(validateCleanupTarget({ ...valid, name: 'other', path: path.join(fx.storageRoot, 'other') }, options), false);
  assert.equal(validateCleanupTarget({ ...valid, path: fx.storageRoot }, options), false);
  assert.equal(validateCleanupTarget({ ...valid, path: path.join(fx.storageRoot, 'models', 'x') }, options), false);
  assert.equal(validateCleanupTarget({ ...valid, root: path.dirname(fx.storageRoot), path: path.join(path.dirname(fx.storageRoot), 'models'), }, options), false);
});

test('getOverview names the models folder and its size only for a separate root', async (t) => {
  const fx = fixture(t);
  const make = (extra) => new DataLifecycleService({
    userDataPath: fx.userDataPath, documentsPath: path.join(fx.root, 'documents'), ...extra,
  });
  const separate = await make({ storageRoot: fx.storageRoot }).getOverview();
  assert.equal(separate.ok, true);
  assert.deepEqual(separate.storageModels, { path: fx.storageRoot, bytes: 300 + 700 + 100, partial: false });
  for (const extra of [{}, { storageRoot: fx.userDataPath }]) {
    const same = await make(extra).getOverview();
    assert.equal(Object.hasOwn(same, 'storageModels'), false, JSON.stringify(extra));
  }
});

test('prepareRemoval hands removeStorageModels on only for a data removal with a separate root', async (t) => {
  const fx = fixture(t);
  const handed = [];
  const make = (extra) => new DataLifecycleService({
    userDataPath: fx.userDataPath,
    documentsPath: path.join(fx.root, 'documents'),
    prepareForRemoval: async (options) => { handed.push(options); return { ok: true, results: [] }; },
    ...extra,
  });
  const separate = make({ storageRoot: fx.storageRoot });
  for (const [options, expected] of [
    [{ choice: 'permanent', confirmation: 'REMOVE JENNY', removeStorageModels: true }, true],
    [{ choice: 'permanent', confirmation: 'REMOVE JENNY' }, false],
    [{ choice: 'permanent', confirmation: 'REMOVE JENNY', removeStorageModels: 'yes' }, false],
    [{ choice: 'app_only', removeStorageModels: true }, false],
  ]) {
    const result = await separate.prepareRemoval(options);
    assert.equal(result.ok, true, JSON.stringify(options));
    assert.equal(handed.at(-1).removeStorageModels, expected, JSON.stringify(options));
  }
  await make({}).prepareRemoval({ choice: 'permanent', confirmation: 'REMOVE JENNY', removeStorageModels: true });
  assert.equal(handed.at(-1).removeStorageModels, false, 'no separate root, nothing to remove');
});

test('an archive destination inside a folder that will be removed is refused only when it will be', async (t) => {
  const fx = fixture(t);
  const service = new DataLifecycleService({
    userDataPath: fx.userDataPath, documentsPath: path.join(fx.root, 'documents'), storageRoot: fx.storageRoot,
  });
  const destination = path.join(fx.storageRoot, 'models', 'archives');
  assert.throws(() => service._assertArchiveDestinationRetained(destination, false, false, true),
    (error) => error.reason === 'archive_destination_removed_by_cleanup');
  assert.doesNotThrow(() => service._assertArchiveDestinationRetained(destination, false, false, false));
  assert.doesNotThrow(() => service._assertArchiveDestinationRetained(path.join(fx.storageRoot, 'other'), false, false, true));
});

test('removal preparation forwards removeStorageModels and the root to cleanup; app-only never cleans', async () => {
  const received = [];
  const prepare = createRemovalPreparation({
    cleanupOptions: { runtimePath: 'runtime', storageRoot: 'D:\\models' },
    cleanupData: async (options) => { received.push(options); return { ok: true }; },
  });
  await prepare({ choice: 'permanent', removeStorageModels: true, workspaceRoot: '' });
  await prepare({ choice: 'archive_and_remove', workspaceRoot: '' });
  await prepare({ choice: 'app_only', removeStorageModels: true, workspaceRoot: '' });
  assert.deepEqual(received.map((options) => options.removeStorageModels), [true, false]);
  assert.equal(received[0].storageRoot, 'D:\\models');
});

test('the uninstall assistant request accepts removeStorageModels only as the exact true', () => {
  assert.equal(normalizeRemovalOptions({ choice: 'permanent', removeStorageModels: true }).removeStorageModels, true);
  assert.equal(normalizeRemovalOptions({ choice: 'permanent', removeStorageModels: 'true' }).removeStorageModels, false);
  assert.equal(normalizeRemovalOptions({ choice: 'permanent' }).removeStorageModels, false);
});
