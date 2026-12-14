'use strict';

const { after, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  MAX_GIT_META_FILE_BYTES,
  deterministicGitWorktreeId,
  resolveGitCommonDirSync,
  verifyLinkedWorktreeSync,
} = require('../services/worktree-git-link');
const { WorktreeService } = require('../services/worktree-service');
const { WorktreeRegistryService } = require('../services/worktree-registry-service');

const tempDirs = [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGitSync(cwd, args) {
  execFileSync('git', args, { cwd, stdio: 'pipe' });
}

function initRepo(prefix = 'jenny-wt-link-repo-') {
  const root = makeTempDir(prefix);
  runGitSync(root, ['init', '-b', 'main']);
  runGitSync(root, ['config', 'user.email', 'test@jenny.local']);
  runGitSync(root, ['config', 'user.name', 'Jenny Test']);
  fs.writeFileSync(path.join(root, 'README.md'), 'hello\n', 'utf8');
  runGitSync(root, ['add', 'README.md']);
  runGitSync(root, ['commit', '-m', 'init']);
  return root;
}

after(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('worktree-git-link pure-fs verifier', () => {
  test('verifies primary checkout, external git worktree add, and sibling switching', () => {
    const repoRoot = initRepo();
    const externalParent = makeTempDir('jenny-wt-external-');
    const wtOne = path.join(externalParent, 'row236-int');
    const wtTwo = path.join(externalParent, 'row236-other');
    runGitSync(repoRoot, ['worktree', 'add', '-b', 'wt/row236-int', wtOne, 'HEAD']);
    runGitSync(repoRoot, ['worktree', 'add', '-b', 'wt/row236-other', wtTwo, 'HEAD']);

    const primaryCheck = verifyLinkedWorktreeSync(repoRoot, repoRoot);
    assert.equal(primaryCheck.ok, true);
    assert.equal(primaryCheck.isPrimary, true);

    const linkedCheck = verifyLinkedWorktreeSync(repoRoot, wtOne);
    assert.equal(linkedCheck.ok, true);
    assert.equal(linkedCheck.isPrimary, false);
    assert.equal(linkedCheck.worktreeRoot, fs.realpathSync.native(wtOne));

    // Also verifies when anchored at one linked worktree and targeting a sibling or main.
    const siblingCheck = verifyLinkedWorktreeSync(wtOne, wtTwo);
    assert.equal(siblingCheck.ok, true);
    assert.equal(siblingCheck.isPrimary, false);

    const backToMain = verifyLinkedWorktreeSync(wtOne, repoRoot);
    assert.equal(backToMain.ok, true);
    assert.equal(backToMain.isPrimary, false);
  });

  test('rejects forged .git file without a matching backlink inside commonDir/worktrees', () => {
    const repoRoot = initRepo();
    const externalParent = makeTempDir('jenny-wt-forged-');
    const realWt = path.join(externalParent, 'real-wt');
    runGitSync(repoRoot, ['worktree', 'add', '-b', 'wt/real', realWt, 'HEAD']);

    const forgedDir = path.join(externalParent, 'forged-wt');
    fs.mkdirSync(forgedDir, { recursive: true });
    // Point forged .git at the real worktree's gitdir — backlink still points at realWt!
    const realDotGit = fs.readFileSync(path.join(realWt, '.git'), 'utf8');
    fs.writeFileSync(path.join(forgedDir, '.git'), realDotGit, 'utf8');

    const result = verifyLinkedWorktreeSync(repoRoot, forgedDir);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'backlink_mismatch');
  });

  test('rejects unrelated Git repositories, bare repos, oversized .git files, and missing dirs', () => {
    const repoA = initRepo('jenny-wt-repo-a-');
    const repoB = initRepo('jenny-wt-repo-b-');

    const mismatch = verifyLinkedWorktreeSync(repoA, repoB);
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.reason, 'worktree_repository_mismatch');

    const missing = verifyLinkedWorktreeSync(repoA, path.join(repoA, 'does-not-exist'));
    assert.equal(missing.ok, false);
    assert.equal(missing.reason, 'worktree_missing');

    const bareDir = makeTempDir('jenny-wt-bare-');
    runGitSync(bareDir, ['init', '--bare']);
    const bareCheck = verifyLinkedWorktreeSync(repoA, bareDir);
    assert.equal(bareCheck.ok, false);
    assert.equal(bareCheck.reason, 'not_git_repository');

    const bigFileDir = makeTempDir('jenny-wt-oversized-');
    fs.writeFileSync(
      path.join(bigFileDir, '.git'),
      `gitdir: ${'a'.repeat(MAX_GIT_META_FILE_BYTES + 64)}\n`,
      'utf8'
    );
    const oversized = resolveGitCommonDirSync(bigFileDir);
    assert.equal(oversized.ok, false);
    assert.equal(oversized.reason, 'gitfile_invalid_size');
  });

  test('rejects symlinked worktree directory and symlinked .git metadata via fsImpl', () => {
    const repoRoot = initRepo();
    const externalParent = makeTempDir('jenny-wt-sym-');
    const realWt = path.join(externalParent, 'real-wt');
    runGitSync(repoRoot, ['worktree', 'add', '-b', 'wt/sym-check', realWt, 'HEAD']);

    const symlinkWorktreeFs = {
      ...fs,
      lstatSync(target) {
        if (path.resolve(target) === path.resolve(realWt)) {
          return { isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false };
        }
        return fs.lstatSync(target);
      },
    };
    const wtSymResult = verifyLinkedWorktreeSync(repoRoot, realWt, { fsImpl: symlinkWorktreeFs });
    assert.equal(wtSymResult.ok, false);
    assert.equal(wtSymResult.reason, 'worktree_symlink');

    // M2: trailing slash on symlink candidate cannot bypass lstatSync
    const trailingSlashSym = verifyLinkedWorktreeSync(
      repoRoot,
      `${realWt}${path.sep}`,
      { fsImpl: symlinkWorktreeFs }
    );
    assert.equal(trailingSlashSym.ok, false);
    assert.equal(trailingSlashSym.reason, 'worktree_symlink');

    // M2: relative paths and .jenny state directory segments are rejected
    assert.equal(verifyLinkedWorktreeSync(repoRoot, 'relative/wt').reason, 'invalid_root');
    const jennyStateCandidate = path.join(externalParent, '.jenny', 'nested-wt');
    fs.mkdirSync(jennyStateCandidate, { recursive: true });
    assert.equal(
      verifyLinkedWorktreeSync(repoRoot, jennyStateCandidate).reason,
      'worktree_state_dir_forbidden'
    );

    // M2: nested directory under .git/worktrees/<a/b> is rejected (must be direct child)
    const nestedGitDir = path.join(repoRoot, '.git', 'worktrees', 'group', 'nested');
    const nestedWt = path.join(externalParent, 'nested-wt');
    fs.mkdirSync(nestedGitDir, { recursive: true });
    fs.mkdirSync(nestedWt, { recursive: true });
    fs.writeFileSync(path.join(nestedWt, '.git'), `gitdir: ${nestedGitDir}\n`, 'utf8');
    fs.writeFileSync(path.join(nestedGitDir, 'commondir'), '../../..\n', 'utf8');
    fs.writeFileSync(path.join(nestedGitDir, 'gitdir'), `${path.join(nestedWt, '.git')}\n`, 'utf8');
    assert.equal(verifyLinkedWorktreeSync(repoRoot, nestedWt).reason, 'gitdir_outside_worktrees');

    const symlinkDotGitFs = {
      ...fs,
      lstatSync(target) {
        if (path.resolve(target) === path.resolve(path.join(realWt, '.git'))) {
          return { isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false };
        }
        return fs.lstatSync(target);
      },
    };
    const dotGitSymResult = verifyLinkedWorktreeSync(repoRoot, realWt, { fsImpl: symlinkDotGitFs });
    assert.equal(dotGitSymResult.ok, false);
    assert.equal(dotGitSymResult.reason, 'git_metadata_symlink');
  });

  test('WorktreeService lists and selects external Git worktrees and main, while delete refuses external', async () => {
    const repoRoot = initRepo();
    const externalParent = makeTempDir('jenny-wt-svc-ext-');
    const externalWt = path.join(externalParent, 'row236-int');
    runGitSync(repoRoot, ['worktree', 'add', '-b', 'wt/row236-int', externalWt, 'HEAD']);

    const registryDir = makeTempDir('jenny-wt-reg-');
    const registryService = new WorktreeRegistryService(path.join(registryDir, 'worktrees.json'));
    const service = new WorktreeService({ registryService });

    // M2: conflicting branch on direct registry lookup is rejected fail-closed
    const created = await service.createWorktree({
      workspaceRoot: repoRoot,
      branch: 'wt/registry-conflict-check',
    });
    assert.equal(created.success, true);
    const conflict = await service.resolveSelectableWorktree({
      workspaceRoot: repoRoot,
      worktreeId: created.worktree.id,
      branch: 'wt/different-branch',
    });
    assert.equal(conflict.success, false);
    assert.equal(conflict.reason, 'worktree_not_found');

    const listed = await service.listWorktrees({ workspaceRoot: repoRoot, currentRoot: repoRoot });
    assert.equal(listed.success, true);
    const mainRow = listed.worktrees.find((row) => row.kind === 'main');
    const extRow = listed.worktrees.find((row) => row.branch === 'wt/row236-int');
    assert.ok(mainRow);
    assert.equal(mainRow.select_id, 'main');
    assert.equal(mainRow.current, true);
    assert.ok(extRow);
    assert.equal(extRow.select_id, deterministicGitWorktreeId(externalWt));
    assert.equal(extRow.folder_name, 'row236-int');
    assert.equal(extRow.selectable, true);

    // Select external worktree by exact branch name.
    const byBranch = await service.resolveSelectableWorktree({
      workspaceRoot: repoRoot,
      branch: 'wt/row236-int',
    });
    assert.equal(byBranch.success, true);
    assert.equal(byBranch.is_primary, false);
    assert.equal(byBranch.worktree_path, fs.realpathSync.native(externalWt));

    // Select external worktree by deterministic git_* id.
    const byId = await service.resolveSelectableWorktree({
      workspaceRoot: repoRoot,
      worktreeId: extRow.select_id,
    });
    assert.equal(byId.success, true);
    assert.equal(byId.worktree_path, fs.realpathSync.native(externalWt));

    // Return to primary checkout from inside the external worktree.
    const backToMain = await service.resolveSelectableWorktree({
      workspaceRoot: externalWt,
      worktreeId: 'main',
    });
    assert.equal(backToMain.success, true);
    assert.equal(backToMain.is_primary, true);
    assert.equal(backToMain.worktree_path, fs.realpathSync.native(repoRoot));

    // External worktree cannot be deleted via worktree_delete (registry-only fence preserved).
    const deleteExternal = await service.deleteWorktree({
      workspaceRoot: repoRoot,
      worktreeId: extRow.select_id,
    });
    assert.equal(deleteExternal.success, false);
    assert.equal(deleteExternal.reason, 'worktree_not_found');
    assert.equal(fs.existsSync(externalWt), true);
  });
});
