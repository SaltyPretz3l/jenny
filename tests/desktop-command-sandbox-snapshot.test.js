'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createWorkspaceSnapshot, verifyWorkspaceSnapshot, removeSnapshot } = require('../services/execution/desktop-workspace-snapshot');
const { posixOnly, fileSymlinkSkip } = require('./helpers/platform-skips');
async function fixture(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'jenny-sandbox-snapshot-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'workspace with spaces ü');
  await fs.mkdir(root);
  return { base, root, stagingRoot: path.join(base, 'staging') };
}
test('snapshot copies Unicode files without modifying the canonical workspace', async (t) => {
  const setup = await fixture(t);
  await fs.writeFile(path.join(setup.root, 'hello ü.txt'), 'original');
  const result = await createWorkspaceSnapshot(setup);
  assert.equal(await fs.readFile(path.join(result.directory, 'hello ü.txt'), 'utf8'), 'original');
  assert.match(result.digest, /^[a-f0-9]{64}$/u);
  await fs.writeFile(path.join(setup.root, 'hello ü.txt'), 'changed later');
  assert.equal(await fs.readFile(path.join(result.directory, 'hello ü.txt'), 'utf8'), 'original');
  await removeSnapshot({ ...result, stagingRoot: setup.stagingRoot });
});
test('git history and .jenny stay out of the copy, whatever a git store is called', async (t) => {
  const setup = await fixture(t);
  const put = async (relative, text) => {
    const file = path.join(setup.root, ...relative.split('/'));
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
  };
  await put('src/a.js', 'a'); await put('.gitignore', 'x'); await put('refs/notes.md', 'kept');
  await put('.git/objects/aa/bb', 'a committed key'); await put('.jenny/backups/.env.1', 'old');
  await put('sub/.GIT', 'gitdir: ../.bare');
  for (const name of ['HEAD', 'objects/cc/dd', 'refs/heads/main']) await put(`.bare/${name}`, 'x');
  const result = await createWorkspaceSnapshot({ ...setup, omitSensitive: true });
  assert.deepEqual((await fs.readdir(result.directory, { recursive: true })).map((item) => item.replaceAll('\\', '/')).sort(),
    ['.gitignore', 'refs', 'refs/notes.md', 'src', 'src/a.js', 'sub']);
  assert.equal(result.omittedCount, 0, 'the list names credential files only');
});
test('snapshot rejects quotas and removes partial stages', async (t) => {
  const setup = await fixture(t);
  await fs.writeFile(path.join(setup.root, 'large'), '1234');
  await assert.rejects(createWorkspaceSnapshot({ ...setup, limits: { entries: 2, bytes: 3, depth: 32, pathBytes: 4096 } }), /snapshot_limit/u);
  assert.deepEqual(await fs.readdir(setup.stagingRoot), []);
});
test('snapshot refuses junction escape and hard links', async (t) => {
  const setup = await fixture(t);
  const outside = path.join(setup.base, 'outside');
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'secret'), 'secret');
  await fs.symlink(outside, path.join(setup.root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(createWorkspaceSnapshot(setup), /snapshot_link_rejected/u);
  await fs.unlink(path.join(setup.root, 'escape'));
  await fs.link(path.join(outside, 'secret'), path.join(setup.root, 'hard'));
  await assert.rejects(createWorkspaceSnapshot(setup), /snapshot_special_file_rejected/u);
});
test('snapshot rejects profile overlap and pre-cancelled admission', async (t) => {
  const setup = await fixture(t);
  await assert.rejects(createWorkspaceSnapshot({ ...setup, forbiddenRoots: [setup.root] }), /snapshot_profile_overlap/u);
  await assert.rejects(createWorkspaceSnapshot({ ...setup, signal: AbortSignal.abort() }), /sandbox_cancelled/u);
});
test('staging content changes invalidate the approval snapshot digest', async t => {
 const fs = require('node:fs/promises'); const path = require('node:path');
 const { createWorkspaceSnapshot, verifyWorkspaceSnapshot } = require('../services/execution/desktop-workspace-snapshot');
 const base = await fs.mkdtemp(path.join(require('node:os').tmpdir(), 'jenny-snapshot-digest-'));
 t.after(() => fs.rm(base, { recursive: true, force: true }));
 const root = path.join(base, 'workspace'); await fs.mkdir(root); await fs.writeFile(path.join(root, 'file'), 'before');
 const snapshot = await createWorkspaceSnapshot({ root, stagingRoot: path.join(base, 'staging') });
 await verifyWorkspaceSnapshot(snapshot);
 const file = path.join(snapshot.directory, 'file'); await fs.chmod(file, 0o600); await fs.writeFile(file, 'after');
 await assert.rejects(verifyWorkspaceSnapshot(snapshot), /snapshot_changed/);
});

test('replacing the workspace root invalidates pending snapshot identity', async t => {
 const fs = require('node:fs/promises'); const path = require('node:path');
 const { createWorkspaceSnapshot, verifyWorkspaceSnapshot } = require('../services/execution/desktop-workspace-snapshot');
 const base = await fs.mkdtemp(path.join(require('node:os').tmpdir(), 'jenny-snapshot-root-'));
 t.after(() => fs.rm(base, { recursive: true, force: true }));
 const root = path.join(base, 'workspace'); await fs.mkdir(root);
 const snapshot = await createWorkspaceSnapshot({ root, stagingRoot: path.join(base, 'staging') });
 await fs.rename(root, path.join(base, 'previous-workspace')); await fs.mkdir(root);
 await assert.rejects(verifyWorkspaceSnapshot(snapshot), /snapshot_changed/);
});

test('desktop snapshot still rejects backslash and colon names by default', { skip: posixOnly('colon and backslash filenames cannot be created on Windows') }, async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { createWorkspaceSnapshot } = require('../services/execution/desktop-workspace-snapshot');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-names-'));
  try {
    const root = path.join(base, 'root');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'log:2026.txt'), 'x');
    await require('node:assert/strict').rejects(
      createWorkspaceSnapshot({ root, stagingRoot: path.join(base, 'stage') }), /snapshot_limit/);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

// Row 214 S4: credential files and folders stay out of the isolated copy, and the copy says how many.
async function put(root, relative, text = 'x') {
  const file = path.join(root, ...relative.split('/'));
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
}
async function listing(directory, prefix = '') {
  const found = [];
  for (const entry of await fs.readdir(path.join(directory, prefix), { withFileTypes: true })) {
    const relative = prefix ? prefix + '/' + entry.name : entry.name;
    if (entry.isDirectory()) found.push(...await listing(directory, relative));
    else found.push(relative);
  }
  return found.sort();
}
test('snapshot leaves out credential files and folders, in any case, and counts them', async (t) => {
  const setup = await fixture(t);
  for (const name of ['.env', '.ENV.local', 'certs/server.pem', 'Keys/ID_RSA', '.aws/credentials', '.ssh/config', 'src/secrets.py', 'src/app.js']) {
    await put(setup.root, name);
  }
  const result = await createWorkspaceSnapshot({ ...setup, omitSensitive: true });
  assert.deepEqual(await listing(result.directory), ['src/app.js', 'src/secrets.py']);
  assert.deepEqual(result.omitted.map((item) => item.path), ['.ENV.local', '.aws', '.env', '.ssh', 'Keys/ID_RSA', 'certs/server.pem']);
  assert.ok(result.omitted.every((item) => item.reason === 'sensitive'));
  assert.equal(result.omittedCount, 6);
  await verifyWorkspaceSnapshot(result);
  await removeSnapshot({ ...result, stagingRoot: setup.stagingRoot });
});
test('a folder named like a credential file is copied, because the file names match files only', async (t) => {
  const setup = await fixture(t);
  await put(setup.root, '.env/pyvenv.cfg', 'home = python');
  await put(setup.root, 'keys.pem/readme.txt', 'a folder is not a key');
  const result = await createWorkspaceSnapshot({ ...setup, omitSensitive: true });
  assert.deepEqual(await listing(result.directory), ['.env/pyvenv.cfg', 'keys.pem/readme.txt']);
  assert.equal(result.omittedCount, 0);
  await removeSnapshot({ ...result, stagingRoot: setup.stagingRoot });
});
test('a hard-linked .env no longer fails the copy, and other hard links still do', async (t) => {
  const setup = await fixture(t);
  const outside = path.join(setup.base, 'outside');
  await put(outside, 'secret');
  try { await fs.link(path.join(outside, 'secret'), path.join(setup.root, '.env')); } catch { t.skip('hard links are unavailable here'); return; }
  const result = await createWorkspaceSnapshot({ ...setup, omitSensitive: true });
  assert.deepEqual(await listing(result.directory), []);
  assert.deepEqual(result.omitted, [{ path: '.env', reason: 'sensitive' }]);
  await removeSnapshot({ ...result, stagingRoot: setup.stagingRoot });
  await fs.link(path.join(outside, 'secret'), path.join(setup.root, 'hard'));
  await assert.rejects(createWorkspaceSnapshot({ ...setup, omitSensitive: true }), /snapshot_special_file_rejected/u);
});
test('a link to a credential file is still refused, not silently left out', { skip: fileSymlinkSkip() }, async (t) => {
  const setup = await fixture(t);
  await put(setup.base, 'real.pem');
  await fs.symlink(path.join(setup.base, 'real.pem'), path.join(setup.root, 'key.pem'), 'file');
  await assert.rejects(createWorkspaceSnapshot({ ...setup, omitSensitive: true }), /snapshot_link_rejected/u);
});
test('the omitted list is bounded to 32 sorted paths and the count stays true; omitted entries still count toward the limit', async (t) => {
  const setup = await fixture(t);
  for (let index = 0; index < 40; index += 1) await put(setup.root, `keys/k${String(index).padStart(2, '0')}.pem`);
  const result = await createWorkspaceSnapshot({ ...setup, omitSensitive: true });
  assert.equal(result.omittedCount, 40);
  assert.equal(result.omitted.length, 32);
  assert.deepEqual(result.omitted.map((item) => item.path), [...result.omitted.map((item) => item.path)].sort());
  assert.equal(result.omitted[0].path, 'keys/k00.pem');
  await removeSnapshot({ ...result, stagingRoot: setup.stagingRoot });
  await assert.rejects(createWorkspaceSnapshot({ ...setup, omitSensitive: true, limits: { entries: 20, bytes: 1024, depth: 32, pathBytes: 4096 } }), /snapshot_limit/u);
});
test('with the flag off nothing is left out and no new fields appear', async (t) => {
  const setup = await fixture(t);
  await put(setup.root, '.env', 'KEY=1');
  await put(setup.root, '.aws/credentials', 'k');
  const result = await createWorkspaceSnapshot({ ...setup, omitSensitive: false });
  assert.deepEqual(await listing(result.directory), ['.aws/credentials', '.env']);
  assert.equal('omitted' in result, false);
  assert.equal('omittedCount' in result, false);
  await removeSnapshot({ ...result, stagingRoot: setup.stagingRoot });
});
test('the default follows JENNY_ENABLE_SANDBOX_OMIT_SENSITIVE', async (t) => {
  const { sandboxOmitSensitive } = require('../services/execution/desktop-workspace-snapshot');
  assert.equal(sandboxOmitSensitive({}), true);
  assert.equal(sandboxOmitSensitive({ JENNY_ENABLE_SANDBOX_OMIT_SENSITIVE: '0' }), false);
  const setup = await fixture(t);
  await put(setup.root, '.env', 'KEY=1');
  const result = await createWorkspaceSnapshot(setup);
  assert.equal(result.omittedCount, 1);
  await removeSnapshot({ ...result, stagingRoot: setup.stagingRoot });
});
test('each listed omitted path is cut to 512 characters while the count stays true', () => {
  const { omittedSummary } = require('../services/execution/desktop-workspace-snapshot');
  const summary = omittedSummary(['k/' + 'a'.repeat(600) + '.pem', '.env']);
  assert.equal(summary.omittedCount, 2);
  assert.equal(summary.omitted[1].path.length, 512);
});
test('a posix file name with a backslash is judged as one name, not split into folders', () => {
  const { isOmittedEntry } = require('../services/execution/desktop-workspace-snapshot');
  assert.equal(isOmittedEntry(false, 'dir/.env\\x'), true);
  assert.equal(isOmittedEntry(false, 'dir/notes.txt'), false);
  assert.equal(isOmittedEntry(false, 'dir/a\\b'), false);
  assert.equal(isOmittedEntry(true, 'dir/.ssh'), true);
});
