'use strict';

// Worktree list enrichment and target selection matching for WorktreeService.
// Supports selecting the primary checkout ("main"/"primary"), Jenny registry
// entries (wt_*), external Git worktrees (git_*), or exact local branch names.

const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const { TOOL_ERROR_CODES } = require('./backend/error-codes');
const { normalizeString } = require('./shared/normalize');
const { normalizeComparablePath } = require('./worktree-path-policy');
const { parsePorcelainWorktreeList } = require('./worktree-service-git');
const { deterministicGitWorktreeId, verifyLinkedWorktreeSync } = require('./worktree-git-link');

const PRIMARY_SELECTOR_ALIASES = new Set(['main', 'primary']);

function folderNameFor(targetPath) {
  const resolved = path.resolve(String(targetPath || ''));
  return path.basename(resolved) || resolved;
}

function comparableRealPath(targetPath) {
  const text = normalizeString(targetPath);
  if (!text) return '';
  try {
    const resolved = typeof fsSync.realpathSync?.native === 'function'
      ? fsSync.realpathSync.native(text)
      : fsSync.realpathSync(text);
    return normalizeComparablePath(resolved);
  } catch (_error) {
    return normalizeComparablePath(path.resolve(text));
  }
}

function decorateGitWorktreeRow(row, {
  repositoryRoot,
  currentRoot = '',
  registry = null,
  now = new Date().toISOString(),
} = {}) {
  const resolvedPath = path.resolve(row.path);
  const comparablePath = comparableRealPath(resolvedPath);
  const isPrimary = comparablePath === comparableRealPath(repositoryRoot);
  const isCurrent = Boolean(currentRoot) && comparablePath === comparableRealPath(currentRoot);
  const prunable = row.prunable === true;
  const status = prunable ? 'missing' : 'available';
  const selectId = isPrimary
    ? 'main'
    : (registry?.id || deterministicGitWorktreeId(resolvedPath));
  return {
    path: resolvedPath,
    branch: row.branch,
    head: row.head,
    detached: row.detached,
    bare: row.bare,
    prunable,
    kind: isPrimary ? 'main' : 'linked',
    folder_name: folderNameFor(resolvedPath),
    current: isCurrent,
    selectable: !row.bare && !prunable && status === 'available',
    select_id: selectId,
    status,
    source: 'git',
    registry_id: registry?.id || null,
    registry_status: registry?.status || null,
    last_checked_at: now,
  };
}

function decorateRegistryOnlyEntry(entry, { exists, now = new Date().toISOString() } = {}) {
  const resolvedPath = path.resolve(entry.worktree_path);
  return {
    path: resolvedPath,
    branch: entry.branch,
    head: '',
    detached: false,
    bare: false,
    prunable: false,
    kind: 'linked',
    folder_name: folderNameFor(resolvedPath),
    current: false,
    selectable: false,
    select_id: entry.id,
    status: exists ? 'stale' : 'missing',
    source: 'registry',
    registry_id: entry.id,
    registry_status: entry.status,
    last_checked_at: now,
  };
}

function buildSelectedWorktreePayload(row, { registry = null, worktreePath } = {}) {
  const resolvedPath = path.resolve(worktreePath || row.path);
  if (registry) {
    return {
      ...registry,
      worktree_path: resolvedPath,
      kind: row.kind || 'linked',
      select_id: registry.id,
      folder_name: folderNameFor(resolvedPath),
    };
  }
  return {
    id: row.select_id,
    select_id: row.select_id,
    branch: row.branch || '',
    head: row.head || '',
    detached: row.detached === true,
    kind: row.kind || 'linked',
    source: 'git',
    folder_name: row.folder_name || folderNameFor(resolvedPath),
    worktree_path: resolvedPath,
  };
}

const SELECTION_FAILURE_TEXT = Object.freeze({
  worktree_id_missing: 'A worktree id or branch is required.',
  worktree_not_found: 'Matching Git worktree was not found.',
  ambiguous_worktree: 'Multiple worktrees matched that selector; pass the exact select id from worktree_list.',
  worktree_bare: 'Bare Git repositories cannot be selected as a worktree.',
  worktree_missing: 'Worktree path is missing.',
});

function matchSelectableGitWorktree(decoratedRows, { worktreeId = '', branch = '' } = {}) {
  const normalizedId = normalizeString(worktreeId);
  const normalizedBranch = normalizeString(branch);
  if (!normalizedId && !normalizedBranch) {
    return { ok: false, reason: 'worktree_id_missing' };
  }

  let matches;
  if (normalizedId) {
    const lowered = normalizedId.toLowerCase();
    if (PRIMARY_SELECTOR_ALIASES.has(lowered)) {
      matches = decoratedRows.filter((row) => row.kind === 'main');
    } else {
      matches = decoratedRows.filter(
        (row) => row.select_id === normalizedId || row.registry_id === normalizedId
      );
      if (!matches.length && !normalizedBranch) {
        // Allow callers passing a branch name in worktree_id only if exact & unambiguous.
        matches = decoratedRows.filter((row) => row.branch && row.branch === normalizedId);
      }
    }
  } else {
    matches = decoratedRows.filter((row) => row.branch && row.branch === normalizedBranch);
  }

  if (normalizedId && normalizedBranch && matches.length > 0) {
    matches = matches.filter((row) => row.branch === normalizedBranch);
  }
  if (matches.length === 0) {
    return { ok: false, reason: 'worktree_not_found' };
  }
  if (matches.length > 1) {
    return { ok: false, reason: 'ambiguous_worktree' };
  }
  const target = matches[0];
  if (target.bare) {
    return { ok: false, reason: 'worktree_bare' };
  }
  if (target.prunable) {
    return { ok: false, reason: 'worktree_missing' };
  }
  return { ok: true, row: target };
}

async function statOrNull(targetPath) {
  try {
    return await fs.lstat(targetPath);
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
}

async function validateRegistrySelection(service, repo, entry, {
  projectRoot = '',
  signal = null,
  gitListStdout = '',
} = {}) {
  const stat = await statOrNull(entry.worktree_path);
  if (!stat) {
    return service._failure('Worktree path is missing.', {
      reason: 'worktree_missing',
      errorCode: TOOL_ERROR_CODES.DISABLED,
    });
  }
  try {
    await service._pathPolicy.validateExistingWorktreePath({
      repositoryRoot: repo.repository_root,
      worktreePath: entry.worktree_path,
      worktreeStat: stat,
    });
  } catch (error) {
    service._logger('WARN', 'worktree.select_path_policy_rejected', {
      reason: error?.code || 'WORKTREE_PATH_POLICY',
      message: error?.message || String(error),
    });
    return service._failure(error?.message || 'Worktree path was rejected.', {
      reason: 'path_policy_rejected',
      errorCode: TOOL_ERROR_CODES.DISABLED,
    });
  }
  const gitList = gitListStdout
    ? { success: true, stdout: gitListStdout }
    : await service._worktreeListFor(repo, { signal });
  if (!gitList.success) {
    return service._failure('git worktree list failed.', {
      reason: gitList?.reason === 'aborted' ? 'aborted' : 'git_list_failed',
      details: gitList.message,
    });
  }
  const selectedPath = await fs.realpath(entry.worktree_path);
  const liveRows = parsePorcelainWorktreeList(gitList.stdout).filter((row) => row.prunable !== true);
  const livePaths = await Promise.all(liveRows.map(
    async (row) => fs.realpath(row.path).catch(() => null)
  ));
  if (!livePaths.some((livePath) => livePath
    && normalizeComparablePath(livePath) === normalizeComparablePath(selectedPath))) {
    return service._failure('Worktree is no longer registered with Git.', {
      reason: 'worktree_stale', errorCode: TOOL_ERROR_CODES.DISABLED,
    });
  }
  const anchorRoot = normalizeString(projectRoot) || repo.repository_root;
  const verified = verifyLinkedWorktreeSync(anchorRoot, entry.worktree_path);
  if (!verified.ok) {
    return service._failure('Worktree metadata does not match this repository.', {
      reason: 'worktree_invalid_link',
      errorCode: TOOL_ERROR_CODES.DISABLED,
    });
  }
  return {
    success: true,
    result_kind: 'worktree_select',
    repository_root: repo.repository_root,
    worktree_path: verified.worktreeRoot,
    is_primary: verified.isPrimary,
    worktree: entry,
  };
}

async function resolveSelectableWorktreeForService(service, {
  workspaceRoot,
  projectRoot = '',
  worktreeId = '',
  branch = '',
  signal = null,
} = {}) {
  const repo = await service._resolveRepositoryRoot(workspaceRoot, { signal });
  if (!repo.success) return repo;
  const normalizedId = normalizeString(worktreeId);
  const normalizedBranch = normalizeString(branch);
  if (!normalizedId && !normalizedBranch) {
    return service._failure('A worktree id or branch is required.', {
      reason: 'worktree_id_missing',
      errorCode: TOOL_ERROR_CODES.DISABLED,
    });
  }
  const registryEntries = service._registryForRepository(repo.repository_root);
  const registryById = new Map(registryEntries.map((row) => [row.id, row]));
  const registryByPath = new Map(
    registryEntries.map((row) => [normalizeComparablePath(row.worktree_path), row])
  );

  const directRegistry = normalizedId ? registryById.get(normalizedId) || null : null;
  if (directRegistry) {
    if (normalizedBranch && directRegistry.branch && directRegistry.branch !== normalizedBranch) {
      return service._failure(SELECTION_FAILURE_TEXT.worktree_not_found, {
        reason: 'worktree_not_found',
        errorCode: TOOL_ERROR_CODES.DISABLED,
      });
    }
    return validateRegistrySelection(service, repo, directRegistry, { projectRoot, signal });
  }

  const gitList = await service._worktreeListFor(repo, { signal });
  if (!gitList.success) {
    return service._failure('git worktree list failed.', {
      reason: gitList?.reason === 'aborted' ? 'aborted' : 'git_list_failed',
      details: gitList.message,
    });
  }
  const decorated = parsePorcelainWorktreeList(gitList.stdout).map((row) => decorateGitWorktreeRow(
    row,
    {
      repositoryRoot: repo.repository_root,
      registry: registryByPath.get(normalizeComparablePath(row.path)) || null,
    }
  ));
  const matched = matchSelectableGitWorktree(decorated, {
    worktreeId: normalizedId,
    branch: normalizedBranch,
  });
  if (!matched.ok) {
    return service._failure(
      SELECTION_FAILURE_TEXT[matched.reason] || 'Matching Git worktree was not found.',
      { reason: matched.reason, errorCode: TOOL_ERROR_CODES.DISABLED }
    );
  }
  const targetRow = matched.row;
  const matchedRegistry = targetRow.registry_id ? registryById.get(targetRow.registry_id) || null : null;
  if (matchedRegistry) {
    return validateRegistrySelection(service, repo, matchedRegistry, {
      projectRoot,
      signal,
      gitListStdout: gitList.stdout,
    });
  }
  const stat = await statOrNull(targetRow.path);
  if (!stat) {
    return service._failure('Worktree path is missing.', {
      reason: 'worktree_missing',
      errorCode: TOOL_ERROR_CODES.DISABLED,
    });
  }
  if (stat.isSymbolicLink()) {
    return service._failure('Worktree path cannot be a symbolic link.', {
      reason: 'path_policy_rejected',
      errorCode: TOOL_ERROR_CODES.DISABLED,
    });
  }
  const anchorRoot = normalizeString(projectRoot) || repo.repository_root;
  const verified = verifyLinkedWorktreeSync(anchorRoot, targetRow.path);
  if (!verified.ok) {
    return service._failure('Worktree metadata does not match this repository.', {
      reason: verified.reason === 'worktree_symlink' ? 'path_policy_rejected' : 'worktree_invalid_link',
      errorCode: TOOL_ERROR_CODES.DISABLED,
    });
  }
  return {
    success: true,
    result_kind: 'worktree_select',
    repository_root: repo.repository_root,
    worktree_path: verified.worktreeRoot,
    is_primary: verified.isPrimary,
    worktree: buildSelectedWorktreePayload(targetRow, {
      registry: null,
      worktreePath: verified.worktreeRoot,
    }),
  };
}

module.exports = {
  PRIMARY_SELECTOR_ALIASES,
  buildSelectedWorktreePayload,
  decorateGitWorktreeRow,
  decorateRegistryOnlyEntry,
  folderNameFor,
  matchSelectableGitWorktree,
  resolveSelectableWorktreeForService,
};
