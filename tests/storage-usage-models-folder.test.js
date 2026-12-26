'use strict';

// new-test-file: tests/storage-usage.test.js sits at 599 lines (cap 600); this holds the
// models-folder (storageRoot) cases for the same surface, StorageUsageService.

// Row 216 phase 2: with a separate storage root the "Engines & models" row measures the
// root's models, engines and runtimes folders, and Open folder goes there. A root equal
// to the profile behaves as before.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { StorageUsageService } = require('../services/data-lifecycle/storage-usage');

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-storage-root-usage-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const userDataPath = path.join(root, 'profile');
  const storageRoot = path.join(root, 'llmmodels', 'jenny');
  // Bytes left in the profile (not moved yet) must not be counted once a root is set.
  write(path.join(userDataPath, 'engines', 'ninfer', 'old.bin'), 'o'.repeat(500));
  write(path.join(userDataPath, 'image-models.json'), '{}');
  write(path.join(userDataPath, 'sessions', 'a.json'), 'a'.repeat(40));
  write(path.join(storageRoot, 'models', 'm.gguf'), 'm'.repeat(300));
  write(path.join(storageRoot, 'engines', 'ninfer', 'e.bin'), 'e'.repeat(700));
  write(path.join(storageRoot, 'runtimes', 'r.bin'), 'r'.repeat(100));
  write(path.join(storageRoot, 'other', 'stranger.txt'), 'x'.repeat(9));
  return { root, userDataPath, storageRoot };
}

function make(fx, extra = {}) {
  const opened = [];
  const service = new StorageUsageService({
    userDataPath: fx.userDataPath,
    openPath: async (target) => { opened.push(target); return ''; },
    ...extra,
  });
  return { service, opened };
}

const row = (usage, id) => usage.categories.find((entry) => entry.id === id);

test('a separate storage root: the engines row measures the root folders, not the profile ones', async (t) => {
  const fx = fixture(t);
  const { service } = make(fx, { storageRoot: fx.storageRoot });
  const usage = await service.getStorageUsage();
  assert.equal(usage.ok, true);
  // models 300 + engines 700 + runtimes 100 from the root, image-models.json (2 bytes) from the profile.
  assert.equal(row(usage, 'engines').bytes, 300 + 700 + 100 + 2);
  assert.equal(row(usage, 'engines').locationDisplay, path.join(fx.storageRoot, 'engines'));
  assert.equal(row(usage, 'engines').clearable, false);
  assert.equal(row(usage, 'chats').bytes, 40, 'profile categories are measured as before');
  assert.deepEqual(usage.categories.map((entry) => entry.id), [
    'chats', 'artifacts', 'jenny_other', 'logs', 'caches', 'leftovers', 'engines', 'personal',
  ], 'no row is added');
  // Nothing under the root lands in another category.
  assert.equal(row(usage, 'personal').bytes < 100, true);
});

test('a separate storage root: Open folder for the engines row opens the root engines folder', async (t) => {
  const fx = fixture(t);
  const { service, opened } = make(fx, { storageRoot: fx.storageRoot });
  const result = await service.revealCategory({ categoryId: 'engines' });
  assert.equal(result.ok, true);
  assert.deepEqual(opened, [path.join(fx.storageRoot, 'engines')]);
});

test('a separate storage root that does not exist yet measures zero bytes from it and opens nothing', async (t) => {
  const fx = fixture(t);
  fs.rmSync(fx.storageRoot, { recursive: true, force: true });
  const { service, opened } = make(fx, { storageRoot: fx.storageRoot });
  const usage = await service.getStorageUsage({ categoryIds: ['engines'] });
  assert.equal(row(usage, 'engines').bytes, 2);
  const result = await service.revealCategory({ categoryId: 'engines' });
  assert.equal(result.ok, false);
  assert.deepEqual(opened, []);
});

test('a storage root equal to the profile (any case on Windows) behaves exactly as before', async (t) => {
  const fx = fixture(t);
  const same = process.platform === 'win32' ? fx.userDataPath.toUpperCase() : fx.userDataPath;
  for (const storageRoot of [undefined, fx.userDataPath, same]) {
    const { service, opened } = make(fx, storageRoot === undefined ? {} : { storageRoot });
    const usage = await service.getStorageUsage();
    assert.equal(row(usage, 'engines').bytes, 500 + 2, `storageRoot=${storageRoot}`);
    assert.equal(row(usage, 'engines').locationDisplay, path.join(fx.userDataPath, 'engines'));
    await service.revealCategory({ categoryId: 'engines' });
    assert.equal(opened.at(-1), path.join(fx.userDataPath, 'engines'));
  }
});

test('row 261: a download folder of its own is counted once, and one inside the profile is not counted twice', async (t) => {
  const fx = fixture(t);
  const bytes = async (modelsDir) => row(await make(fx, { storageRoot: fx.storageRoot, getModelsDir: () => modelsDir })
    .service.getStorageUsage({ categoryIds: ['engines'] }), 'engines').bytes;
  const own = path.join(fx.root, 'Jenny Models');
  write(path.join(own, 'big.gguf'), 'b'.repeat(5000));
  const without = await bytes('');
  assert.equal(await bytes(own), without + 5000);
  assert.equal(await bytes(path.join(fx.storageRoot, 'models')), without);
  assert.equal(await bytes(fx.root), without, 'a folder that holds the profile is left out');
});
