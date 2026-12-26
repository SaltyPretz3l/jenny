'use strict';

// new-test-file: a new module, and tests/worktree-service.test.js is past the line cap.
const { after, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { WorktreeRegistryService } = require('../services/worktree-registry-service');
const { WorktreeService } = require('../services/worktree-service');
const { buildCommittedRepo, createGitTemplates, runGit } = require('./helpers/git-template-repo');
const { linkDirectory } = require('./helpers/platform-skips');
const { cleanupTrackedResources, createTrackedTempDir, trackDirectory } = require('./helpers/resource-cleanup');

// The PC's own Git settings do not leak in.
const emptyGitConfig = path.join(createTrackedTempDir('jenny-leftovers-config-'), 'empty');
fs.writeFileSync(emptyGitConfig, '');
process.env.GIT_CONFIG_GLOBAL = process.env.GIT_CONFIG_SYSTEM = emptyGitConfig;
const templates = createGitTemplates();
after(() => templates.dispose());
test.afterEach(() => cleanupTrackedResources());

// What a write that only creates files leaves behind in a worktree.
const BOOKKEEPING = {
  '.jenny/.gitignore': '*\n',
  '.jenny/workspace-recovery.json': '{}',
  '.jenny/backups/.retention-active-use.json': '{}',
  '.jenny/backups/.retention-active-use.lock': '',
  '.jenny/backups/953a3743202f7524.lock': '',
};

async function worktreeWith(files) {
  const repo = await templates.copy('leftovers', (dir) => buildCommittedRepo(dir, { 'README.md': '# fixture\n' }), 'jenny-leftovers-');
  trackDirectory(path.join(path.dirname(repo), `${path.basename(repo)}-worktrees`));
  const registry = new WorktreeRegistryService(path.join(createTrackedTempDir('jenny-leftovers-data-'), 'worktrees.json'));
  const service = new WorktreeService({ registryService: registry, gitTimeoutMs: 30000, logger() {} });
  const created = await service.createWorktree({ workspaceRoot: repo, branch: 'jenny/side', baseRef: 'HEAD' });
  const root = created.worktree.worktree_path;
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
  return { repo, root, remove: () => service.deleteWorktree({ workspaceRoot: repo, worktreeId: created.worktree.id }) };
}

test("a worktree holding only Jenny's bookkeeping is deleted", async () => {
  const { root, remove } = await worktreeWith(BOOKKEEPING);
  fs.mkdirSync(path.join(root, '.jenny', 'quarantine'));
  const deleted = await remove();
  assert.equal(deleted.success, true, deleted.message);
  assert.equal(fs.existsSync(root), false);
});

test('anything else in .jenny keeps the worktree, and the message names where it is', async () => {
  const held = {
    trash: '.jenny/trash/20261221T215749_135515/b.txt',
    backups: '.jenny/backups/18b7cb099a9ea3f5@v1.bak',
    quarantine: '.jenny/quarantine/moved-aside.txt',
    'unheard-of': '.jenny/unheard-of/notes.lock',
  };
  for (const [folder, file] of Object.entries(held)) {
    const { root, remove } = await worktreeWith({ ...BOOKKEEPING, [file]: 'the only copy' });
    const refused = await remove();
    assert.deepEqual([refused.success, refused.reason], [false, 'dirty_worktree'], folder);
    assert.ok(refused.message.includes(`.jenny/${folder}`), refused.message);
    assert.equal(fs.readFileSync(path.join(root, file), 'utf8'), 'the only copy');
  }
});

test('a link inside .jenny is never followed and keeps the worktree', async () => {
  const { root, remove } = await worktreeWith(BOOKKEEPING);
  const outside = createTrackedTempDir('jenny-leftovers-outside-');
  linkDirectory(outside, path.join(root, '.jenny', 'scratch'));
  assert.equal((await remove()).reason, 'dirty_worktree');
  assert.equal(fs.existsSync(root), true);
});

test("the user's own files still refuse as local changes, beside the bookkeeping", async () => {
  const { remove } = await worktreeWith({ ...BOOKKEEPING, 'notes.txt': 'mine' });
  const refused = await remove();
  assert.match(refused.message, /has local changes/u);
  assert.deepEqual(refused.dirty_summary, { modified_count: 0, staged_count: 0, untracked_count: 1, ignored_count: 0 });
});

// Repository programs that record that they ran. A clean filter also passes its input through.
function hostile() {
  const dir = createTrackedTempDir('jenny-leftovers-markers-');
  const forward = (value) => value.split(path.sep).join('/');
  return { ran: () => fs.readdirSync(dir).sort(),
    command: (name, passInput = false) => `"${forward(process.execPath)}" -e "require('fs').appendFileSync(process.argv[1],'ran')${passInput ? ';process.stdin.pipe(process.stdout)' : ''}" "${forward(path.join(dir, name))}"` };
}
// Same content, newer time: git has to read the file again, through the clean filter.
function touch(file) {
  fs.writeFileSync(file, fs.readFileSync(file));
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(file, later, later);
}

test('JB-426: deciding whether a worktree may go runs no program the repository configures', async () => {
  const { repo, root, remove } = await worktreeWith({});
  const { command, ran } = hostile();
  fs.writeFileSync(path.join(repo, '.git', 'info', 'attributes'), '*.md filter=evil\n');
  await runGit(repo, ['config', 'filter.evil.clean', command('clean', true)]);
  await runGit(repo, ['config', 'core.fsmonitor', command('fsmonitor')]);
  touch(path.join(root, 'README.md'));
  const deleted = await remove();
  assert.equal(deleted.success, true, deleted.message);
  assert.deepEqual(ran(), []);
});

test('JB-426: a submodule with uncommitted files still keeps its worktree, and nothing it configures runs', async () => {
  const { root, remove } = await worktreeWith({});
  const { command, ran } = hostile();
  const inside = path.join(root, 'mod');
  fs.mkdirSync(inside);
  await runGit(inside, ['init']);
  fs.writeFileSync(path.join(inside, '.gitattributes'), '*.txt filter=sub\n');
  fs.writeFileSync(path.join(inside, 's.txt'), 'one\n');
  const identity = ['-c', 'user.name=Jenny', '-c', 'user.email=jenny@example.invalid', '-c', 'commit.gpgsign=false'];
  await runGit(inside, ['add', '.']);
  await runGit(inside, [...identity, 'commit', '-m', 'sub']);
  await runGit(root, ['add', 'mod']);
  await runGit(root, [...identity, 'commit', '-m', 'link']);
  await runGit(inside, ['config', 'filter.sub.clean', command('submodule-clean', true)]);
  touch(path.join(inside, 's.txt'));
  fs.writeFileSync(path.join(inside, 'notes.txt'), 'the only copy');
  const refused = await remove();
  assert.equal(refused.success, false);
  assert.equal(fs.readFileSync(path.join(inside, 'notes.txt'), 'utf8'), 'the only copy');
  assert.deepEqual(ran(), []);
});
