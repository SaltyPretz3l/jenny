'use strict';

// Pure-filesystem Git worktree mutual-backlink verifier.
// Mirrors sidecar/ai/tools/builtins/git_ops.py::_validate_git_metadata_root so
// ApplicationProjectAuthority.captureSession and requireCurrent can prove a
// linked worktree belongs to a project's Git repository synchronously in <1 ms
// without spawning a git subprocess on hot paths.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { normalizeComparablePath } = require('./worktree-path-policy');
const { containsJennyStateDirSegment } = require('./workspace-root-identity');

const MAX_GIT_META_FILE_BYTES = 8192;
const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });
// eslint-disable-next-line no-control-regex -- reject NUL/control bytes in Git metadata files.
const DISALLOWED_CONTROL_CHARS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;

function positiveIntegerToken(value) {
  if (typeof value === 'bigint') return value > 0n ? String(value) : null;
  return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
}

function filesystemIdentityFromStat(stat) {
  const deviceId = positiveIntegerToken(stat?.dev);
  const inode = positiveIntegerToken(stat?.ino);
  return deviceId && inode ? { device_id: deviceId, inode } : { device_id: null, inode: null };
}

function realpathSyncNative(targetPath, fsImpl) {
  if (typeof fsImpl?.realpathSync?.native === 'function') {
    return fsImpl.realpathSync.native(targetPath);
  }
  return fsImpl.realpathSync(targetPath);
}

function readRegularMetaFileSync(filePath, fsImpl, label) {
  let stat;
  try {
    stat = fsImpl.lstatSync(filePath);
  } catch (_error) {
    return { ok: false, reason: `${label}_missing` };
  }
  if (stat.isSymbolicLink()) return { ok: false, reason: `${label}_symlink` };
  if (!stat.isFile()) return { ok: false, reason: `${label}_not_file` };
  if (stat.size <= 0 || stat.size > MAX_GIT_META_FILE_BYTES) {
    return { ok: false, reason: `${label}_invalid_size` };
  }
  let rawBytes;
  if (typeof fsImpl.openSync === 'function' && typeof fsImpl.fstatSync === 'function'
    && typeof fsImpl.closeSync === 'function') {
    const flags = (fsImpl.constants?.O_RDONLY ?? fs.constants.O_RDONLY)
      | (fsImpl.constants?.O_NOFOLLOW ?? 0);
    let fd = null;
    try {
      fd = fsImpl.openSync(filePath, flags);
      const fdStat = fsImpl.fstatSync(fd);
      if (!fdStat.isFile()) return { ok: false, reason: `${label}_not_file` };
      if (fdStat.size <= 0 || fdStat.size > MAX_GIT_META_FILE_BYTES) {
        return { ok: false, reason: `${label}_invalid_size` };
      }
      if (positiveIntegerToken(stat.dev) && positiveIntegerToken(stat.ino)
        && (String(fdStat.dev) !== String(stat.dev) || String(fdStat.ino) !== String(stat.ino))) {
        return { ok: false, reason: `${label}_changed` };
      }
      rawBytes = fsImpl.readFileSync(fd);
    } catch (_error) {
      return { ok: false, reason: `${label}_unreadable` };
    } finally {
      if (fd !== null) {
        try { fsImpl.closeSync(fd); } catch (_closeError) { /* best-effort close */ }
      }
    }
  } else {
    try {
      rawBytes = fsImpl.readFileSync(filePath);
    } catch (_error) {
      return { ok: false, reason: `${label}_unreadable` };
    }
  }
  let raw;
  try {
    if (typeof rawBytes === 'string') {
      raw = rawBytes;
    } else {
      if (rawBytes.length <= 0 || rawBytes.length > MAX_GIT_META_FILE_BYTES) {
        return { ok: false, reason: `${label}_invalid_size` };
      }
      raw = STRICT_UTF8_DECODER.decode(rawBytes);
    }
  } catch (_error) {
    return { ok: false, reason: `${label}_invalid_encoding` };
  }
  if (DISALLOWED_CONTROL_CHARS_RE.test(raw)) {
    return { ok: false, reason: `${label}_invalid_content` };
  }
  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length !== 1) return { ok: false, reason: `${label}_invalid_content` };
  return { ok: true, line: lines[0] };
}

function resolveGitCommonDirSync(repoRoot, { fsImpl = fs } = {}) {
  if (typeof repoRoot !== 'string' || !repoRoot.trim()) {
    return { ok: false, reason: 'invalid_root' };
  }
  let repoReal;
  let repoStat;
  try {
    repoReal = realpathSyncNative(repoRoot, fsImpl);
    repoStat = fsImpl.statSync(repoReal, { bigint: true });
  } catch (_error) {
    return { ok: false, reason: 'root_unavailable' };
  }
  if (!repoStat.isDirectory()) return { ok: false, reason: 'root_not_directory' };

  const dotGitPath = path.join(repoReal, '.git');
  let dotGitStat;
  try {
    dotGitStat = fsImpl.lstatSync(dotGitPath);
  } catch (_error) {
    return { ok: false, reason: 'not_git_repository' };
  }
  if (dotGitStat.isSymbolicLink()) return { ok: false, reason: 'git_metadata_symlink' };
  if (dotGitStat.isDirectory()) {
    let commonDir;
    try {
      commonDir = realpathSyncNative(dotGitPath, fsImpl);
    } catch (_error) {
      return { ok: false, reason: 'git_metadata_unavailable' };
    }
    return { ok: true, isLinked: false, worktreeRoot: repoReal, gitDir: commonDir, commonDir };
  }
  if (!dotGitStat.isFile()) return { ok: false, reason: 'not_git_repository' };

  const gitFile = readRegularMetaFileSync(dotGitPath, fsImpl, 'gitfile');
  if (!gitFile.ok) return gitFile;
  if (!gitFile.line.toLowerCase().startsWith('gitdir:')) {
    return { ok: false, reason: 'gitfile_invalid_header' };
  }
  const rawGitDirTarget = gitFile.line.slice('gitdir:'.length).trim();
  if (!rawGitDirTarget) return { ok: false, reason: 'gitfile_empty_target' };

  const resolvedGitDir = path.resolve(repoReal, rawGitDirTarget);
  let gitDirStat;
  let gitDirReal;
  try {
    gitDirStat = fsImpl.lstatSync(resolvedGitDir);
    if (gitDirStat.isSymbolicLink() || !gitDirStat.isDirectory()) {
      return { ok: false, reason: 'gitdir_invalid' };
    }
    gitDirReal = realpathSyncNative(resolvedGitDir, fsImpl);
  } catch (_error) {
    return { ok: false, reason: 'gitdir_unavailable' };
  }

  const commonFile = readRegularMetaFileSync(path.join(gitDirReal, 'commondir'), fsImpl, 'commondir');
  if (!commonFile.ok) return commonFile;
  const resolvedCommonDir = path.resolve(gitDirReal, commonFile.line);
  let commonDirReal;
  try {
    const commonStat = fsImpl.lstatSync(resolvedCommonDir);
    if (commonStat.isSymbolicLink() || !commonStat.isDirectory()) {
      return { ok: false, reason: 'commondir_invalid' };
    }
    commonDirReal = realpathSyncNative(resolvedCommonDir, fsImpl);
  } catch (_error) {
    return { ok: false, reason: 'commondir_unavailable' };
  }

  let worktreesDirReal;
  try {
    const wtDir = path.join(commonDirReal, 'worktrees');
    const wtStat = fsImpl.lstatSync(wtDir);
    if (wtStat.isSymbolicLink() || !wtStat.isDirectory()) {
      return { ok: false, reason: 'worktrees_dir_invalid' };
    }
    worktreesDirReal = realpathSyncNative(wtDir, fsImpl);
  } catch (_error) {
    return { ok: false, reason: 'worktrees_dir_unavailable' };
  }
  if (normalizeComparablePath(path.dirname(gitDirReal)) !== normalizeComparablePath(worktreesDirReal)) {
    return { ok: false, reason: 'gitdir_outside_worktrees' };
  }

  const backlinkFile = readRegularMetaFileSync(path.join(gitDirReal, 'gitdir'), fsImpl, 'backlink');
  if (!backlinkFile.ok) return backlinkFile;
  const backlinkTarget = path.resolve(gitDirReal, backlinkFile.line);
  if (path.basename(backlinkTarget) !== '.git') {
    return { ok: false, reason: 'backlink_invalid' };
  }
  let backlinkParentReal;
  try {
    backlinkParentReal = realpathSyncNative(path.dirname(backlinkTarget), fsImpl);
  } catch (_error) {
    return { ok: false, reason: 'backlink_unavailable' };
  }
  if (normalizeComparablePath(backlinkParentReal) !== normalizeComparablePath(repoReal)) {
    return { ok: false, reason: 'backlink_mismatch' };
  }

  return { ok: true, isLinked: true, worktreeRoot: repoReal, gitDir: gitDirReal, commonDir: commonDirReal };
}

function verifyLinkedWorktreeSync(primaryProjectRoot, candidatePath, { fsImpl = fs } = {}) {
  const trimmedPrimary = typeof primaryProjectRoot === 'string' ? primaryProjectRoot.trim() : '';
  const trimmedCandidate = typeof candidatePath === 'string' ? candidatePath.trim() : '';
  if (!trimmedPrimary || !trimmedCandidate
    || !path.isAbsolute(trimmedPrimary) || !path.isAbsolute(trimmedCandidate)) {
    return { ok: false, reason: 'invalid_root' };
  }
  const resolvedPrimary = path.resolve(trimmedPrimary);
  const resolvedCandidate = path.resolve(trimmedCandidate);
  let primaryReal;
  let candidateReal;
  let candidateStat;
  try {
    primaryReal = realpathSyncNative(resolvedPrimary, fsImpl);
    const primaryStat = fsImpl.statSync(primaryReal, { bigint: true });
    if (!primaryStat.isDirectory()) return { ok: false, reason: 'primary_not_directory' };
  } catch (_error) {
    return { ok: false, reason: 'primary_unavailable' };
  }
  try {
    const candidateLstat = fsImpl.lstatSync(resolvedCandidate);
    if (candidateLstat.isSymbolicLink()) return { ok: false, reason: 'worktree_symlink' };
    candidateReal = realpathSyncNative(resolvedCandidate, fsImpl);
    if (containsJennyStateDirSegment(candidateReal)) {
      return { ok: false, reason: 'worktree_state_dir_forbidden' };
    }
    candidateStat = fsImpl.statSync(candidateReal, { bigint: true });
    if (!candidateStat.isDirectory()) return { ok: false, reason: 'worktree_not_directory' };
  } catch (_error) {
    return { ok: false, reason: 'worktree_missing' };
  }

  const identity = filesystemIdentityFromStat(candidateStat);
  if (normalizeComparablePath(primaryReal) === normalizeComparablePath(candidateReal)) {
    return { ok: true, isPrimary: true, worktreeRoot: candidateReal, commonDir: null, ...identity };
  }

  const primaryGit = resolveGitCommonDirSync(primaryReal, { fsImpl });
  if (!primaryGit.ok) return { ok: false, reason: primaryGit.reason };
  const candidateGit = resolveGitCommonDirSync(candidateReal, { fsImpl });
  if (!candidateGit.ok) return { ok: false, reason: candidateGit.reason };
  if (normalizeComparablePath(primaryGit.commonDir) !== normalizeComparablePath(candidateGit.commonDir)) {
    return { ok: false, reason: 'worktree_repository_mismatch' };
  }

  return {
    ok: true,
    isPrimary: false,
    worktreeRoot: candidateReal,
    commonDir: candidateGit.commonDir,
    ...identity,
  };
}

function deterministicGitWorktreeId(targetPath) {
  const comparable = normalizeComparablePath(targetPath);
  const hash = crypto.createHash('sha256').update(comparable, 'utf8').digest('hex').slice(0, 8);
  return `git_${hash}`;
}

module.exports = {
  MAX_GIT_META_FILE_BYTES,
  deterministicGitWorktreeId,
  resolveGitCommonDirSync,
  verifyLinkedWorktreeSync,
};
