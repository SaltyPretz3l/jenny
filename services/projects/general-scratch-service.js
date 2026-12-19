'use strict';

// Row 261 (Section 3): App-managed isolated per-chat scratch storage for ordinary
// personal chats in General (folderless), plus safe, verifiable, restartable
// "Make project" promotion and pre-delete export/cleanup.
//
// Security boundary:
// - Never reinterprets a null project root as filesystem permission.
// - Lazily creates `<userDataPath>/general-scratch/<sessionId>` only on first file use.
//   Text-only chats leave zero directories.
// - Explicit session-bound authority verifies session ownership, General membership,
//   and realpath containment inside `<userDataPath>/general-scratch/<sessionId>`.
// - Never exposes the shared parent, userData profile, neighbouring chats, or arbitrary
//   host paths. Refuses symlinks/junctions, traversal, conflicts, and unsafe nesting.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { GENERAL_PROJECT_ID, normalizeProjectName } = require('./project-schema');
const { isPrimaryRole } = require('../backend/primary-session');
const { isLocalAbsolutePath } = require('../shared/local-absolute-path');
const { removeTree } = require('../fs-remove-no-follow');
const { t } = require('../i18n-main');

const SCRATCH_PARENT_DIR = 'general-scratch';
const PROMOTION_JOURNAL = '.jenny-promotion.json';
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,127}$/;
const HASH_CHUNK_BYTES = 64 * 1024;
// Typed file tools permitted inside an isolated per-chat General scratch directory.
const SCRATCH_FILE_TOOLS = Object.freeze(new Set([
  'read_file',
  'write_file',
  'edit_file',
  'list_dir',
  'glob_files',
  'grep_search',
  'delete_file',
  'move_file',
]));

function scratchError(code, message, details = {}) {
  return Object.assign(new Error(message), { code, ...details });
}

function normKey(value, platform = process.platform) {
  const resolved = path.resolve(String(value || ''));
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInsideOrSame(child, parent, platform = process.platform) {
  const rel = path.relative(normKey(parent, platform), normKey(child, platform));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isStrictlyInside(child, parent, platform = process.platform) {
  const rel = path.relative(normKey(parent, platform), normKey(child, platform));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function validateSessionId(sessionId) {
  const id = String(sessionId || '').trim();
  if (!SAFE_SESSION_ID_RE.test(id) || id.includes('..')) {
    throw scratchError('invalid_session_id', 'Invalid session id for General scratch.');
  }
  return id;
}

function sha256FileSync(filePath, fsImpl = fs) {
  const hash = crypto.createHash('sha256');
  if (typeof fsImpl.openSync === 'function' && typeof fsImpl.readSync === 'function' && typeof fsImpl.closeSync === 'function') {
    const fd = fsImpl.openSync(filePath, 'r');
    let sizeBytes = 0;
    try {
      const buf = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
      for (;;) {
        const read = fsImpl.readSync(fd, buf, 0, buf.length, null);
        if (!read) break;
        hash.update(read === buf.length ? buf : buf.subarray(0, read));
        sizeBytes += read;
      }
    } finally {
      fsImpl.closeSync(fd);
    }
    return { sha256: hash.digest('hex'), sizeBytes };
  }
  const data = fsImpl.readFileSync(filePath);
  return {
    sha256: hash.update(data).digest('hex'),
    sizeBytes: data.length,
  };
}

function checkNoLinkAncestors(targetPath, { fsImpl = fs, platform = process.platform } = {}) {
  const realpathFn = fsImpl.realpathSync.native || fsImpl.realpathSync;
  let current = path.resolve(targetPath);
  for (;;) {
    try {
      const lstat = fsImpl.lstatSync(current);
      if (lstat.isSymbolicLink()) return false;
      const real = path.resolve(realpathFn(current));
      if (normKey(real, platform) !== normKey(current, platform)) return false;
      return true;
    } catch (error) {
      if (error && error.code !== 'ENOENT') return false;
      const parent = path.dirname(current);
      if (parent === current) return false;
      current = parent;
    }
  }
}

function walkRegularFiles(rootDir, { fsImpl = fs, platform = process.platform } = {}) {
  const realpathFn = fsImpl.realpathSync.native || fsImpl.realpathSync;
  const realRoot = path.resolve(realpathFn(rootDir));
  const files = [];
  const skipped = [];

  function visit(dir, relPrefix) {
    const entries = fsImpl.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => String(a.name).localeCompare(String(b.name)));
    for (const entry of entries) {
      const name = String(entry.name || '');
      if (!name || name === '.' || name === '..' || name === PROMOTION_JOURNAL) continue;
      const fullPath = path.join(dir, name);
      const relPath = relPrefix ? path.join(relPrefix, name) : name;
      let lstat;
      try {
        lstat = fsImpl.lstatSync(fullPath);
      } catch (_error) {
        skipped.push({ relPath, reason: 'unreadable' });
        continue;
      }
      if (lstat.isSymbolicLink()) {
        skipped.push({ relPath, reason: 'symlink_refused' });
        continue;
      }
      const realPath = path.resolve(realpathFn(fullPath));
      if (!isStrictlyInside(realPath, realRoot, platform)) {
        skipped.push({ relPath, reason: 'path_escape' });
        continue;
      }
      if (lstat.isDirectory()) {
        visit(fullPath, relPath);
      } else if (lstat.isFile()) {
        files.push({ relPath, fullPath, sizeBytes: lstat.size, mtimeMs: lstat.mtimeMs });
      } else {
        skipped.push({ relPath, reason: 'unsupported_entry' });
      }
    }
  }

  visit(rootDir, '');
  return { files, skipped };
}

class GeneralScratchService {
  constructor({
    userDataPath,
    getSession = null,
    projectService = null,
    assignSessionToProject = null,
    isSessionIdle = () => true,
    fsImpl = fs,
    platform = process.platform,
    logger = null,
  } = {}) {
    if (!userDataPath || !path.isAbsolute(userDataPath)) {
      throw new Error('GeneralScratchService requires an absolute userDataPath.');
    }
    this._userDataPath = path.resolve(userDataPath);
    this._scratchRoot = path.join(this._userDataPath, SCRATCH_PARENT_DIR);
    this._getSession = typeof getSession === 'function' ? getSession : null;
    this._projectService = projectService || null;
    this._assignSessionToProject = typeof assignSessionToProject === 'function' ? assignSessionToProject : null;
    this._isSessionIdle = typeof isSessionIdle === 'function' ? isSessionIdle : () => true;
    this._fs = fsImpl;
    this._platform = platform;
    this._logger = typeof logger === 'function' ? logger : () => {};
    this._writeLocks = new Set();
  }

  getScratchRootPath() {
    return this._scratchRoot;
  }

  isToolAllowedInScratch(toolName) {
    return SCRATCH_FILE_TOOLS.has(String(toolName || '').trim());
  }

  resolveToolRoot(sessionId, toolName) {
    if (!this.isToolAllowedInScratch(toolName)) return null;
    try { return this.ensureScratchAuthority(sessionId).rootPath; } catch (_error) { return null; }
  }

  isEligibleGeneralSession(sessionId) {
    try {
      this._requireEligibleGeneralSession(sessionId);
      return true;
    } catch (_error) {
      return false;
    }
  }

  checkPromotionReady(sessionId) {
    try {
      const { safeId } = this._requireEligibleGeneralSession(sessionId);
      if (!this._isSessionIdle(safeId)) return { ok: false, reason: 'session_busy' };
      if (this._writeLocks.has(safeId)) return { ok: false, reason: 'promotion_in_progress' };
      return { ok: true, sessionId: safeId };
    } catch (error) {
      return { ok: false, reason: error?.code || 'invalid_session_id', message: error?.message || '' };
    }
  }

  _requireEligibleGeneralSession(sessionId) {
    const safeId = validateSessionId(sessionId);
    if (!this._getSession) {
      throw scratchError('session_lookup_unavailable', 'Session lookup is unavailable.');
    }
    const session = this._getSession(safeId);
    if (!session || typeof session !== 'object') {
      throw scratchError('session_not_found', 'Session not found.');
    }
    const projectId = String(session.project_id || session.projectId || '').trim();
    if (projectId !== GENERAL_PROJECT_ID) {
      throw scratchError('not_general_session', 'Session is not an ordinary General chat.');
    }
    if (isPrimaryRole(session) || session.primary_chat === true || session.isPrimary === true) {
      throw scratchError('primary_chat_preserved', 'Primary Jenny chat stays in General.');
    }
    if (session.team_id || session.teamId) {
      throw scratchError('team_session_refused', 'Team sessions do not use personal General scratch.');
    }
    if (session.general_scratch_enabled !== true) {
      throw scratchError('legacy_session', 'This chat has no scratch file authority.');
    }
    return { safeId, session };
  }

  _scratchDirFor(safeId) {
    return path.join(this._scratchRoot, safeId);
  }

  plannedScratchDir(sessionId) {
    try { return this._scratchDirFor(this._requireEligibleGeneralSession(sessionId).safeId); } catch (_e) { return null; }
  }

  _assertScratchDirContained(safeId, dirPath) {
    if (!checkNoLinkAncestors(this._scratchRoot, { fsImpl: this._fs, platform: this._platform })) {
      throw scratchError('scratch_root_redirected', 'General scratch root cannot sit behind a symlink or junction.');
    }
    const realpathFn = this._fs.realpathSync.native || this._fs.realpathSync;
    const realParent = path.resolve(realpathFn(this._scratchRoot));
    const realDir = path.resolve(realpathFn(dirPath));
    const expected = path.resolve(path.join(realParent, safeId));
    if (normKey(realDir, this._platform) !== normKey(expected, this._platform)) {
      throw scratchError('scratch_redirected', 'Session scratch directory is redirected outside its session.');
    }
    return realDir;
  }

  // Lazy creation on first file use: text-only chats never call this and leave no directories.
  ensureScratchAuthority(sessionId) {
    const { safeId } = this._requireEligibleGeneralSession(sessionId);
    if (!checkNoLinkAncestors(this._scratchRoot, { fsImpl: this._fs, platform: this._platform })) {
      throw scratchError('scratch_root_redirected', 'General scratch root cannot sit behind a symlink or junction.');
    }
    this._fs.mkdirSync(this._scratchRoot, { recursive: true });
    const dir = this._scratchDirFor(safeId);
    let exists = false;
    try {
      const lstat = this._fs.lstatSync(dir);
      if (lstat.isSymbolicLink() || !lstat.isDirectory()) {
        throw scratchError('scratch_redirected', 'Session scratch path is not a regular directory.');
      }
      exists = true;
    } catch (error) {
      if (error && error.code !== 'ENOENT') throw error;
    }
    if (!exists) {
      this._fs.mkdirSync(dir);
    }
    const realDir = this._assertScratchDirContained(safeId, dir);
    return Object.freeze({
      kind: 'general_scratch',
      sessionId: safeId,
      rootPath: realDir,
    });
  }

  // Validates a target path strictly inside a single session's scratch authority.
  resolveScratchFilePath(authority, relativeTarget) {
    if (!authority || authority.kind !== 'general_scratch' || !authority.sessionId || !authority.rootPath) {
      throw scratchError('rootless_refused', 'Explicit session-bound scratch authority is required.');
    }
    const safeId = validateSessionId(authority.sessionId);
    const realRoot = this._assertScratchDirContained(safeId, authority.rootPath);
    const rel = String(relativeTarget || '').trim();
    if (!rel || path.isAbsolute(rel)) {
      throw scratchError('path_outside_scratch', 'Path must stay inside this chat\'s scratch folder.');
    }
    const candidate = path.resolve(realRoot, rel);
    if (!isStrictlyInside(candidate, realRoot, this._platform)) {
      throw scratchError('path_outside_scratch', 'Path escapes this chat\'s scratch folder.');
    }
    if (!checkNoLinkAncestors(candidate, { fsImpl: this._fs, platform: this._platform })) {
      throw scratchError('symlink_refused', 'Symlinks and junctions are not permitted in General scratch.');
    }
    return candidate;
  }

  listScratchFiles(sessionId) {
    const safeId = validateSessionId(sessionId);
    const dir = this._scratchDirFor(safeId);
    if (!this._fs.existsSync(dir)) {
      return { exists: false, sessionId: safeId, files: [], skipped: [], totalBytes: 0 };
    }
    const realDir = this._assertScratchDirContained(safeId, dir);
    const { files, skipped } = walkRegularFiles(realDir, { fsImpl: this._fs, platform: this._platform });
    const totalBytes = files.reduce((sum, f) => sum + f.sizeBytes, 0);
    return {
      exists: true,
      sessionId: safeId,
      scratchDir: realDir,
      files: files.map(({ relPath, sizeBytes, mtimeMs }) => ({ relPath, sizeBytes, mtimeMs })),
      skipped,
      totalBytes,
    };
  }

  _validateDestination(destinationPath, sourceScratchDir) {
    const raw = String(destinationPath || '').trim();
    if (!raw || !isLocalAbsolutePath(raw, { platform: this._platform })) {
      throw scratchError('invalid_destination', 'Destination must be an absolute path on a local drive.');
    }
    const resolved = path.resolve(raw);
    if (!checkNoLinkAncestors(resolved, { fsImpl: this._fs, platform: this._platform })) {
      throw scratchError('destination_redirected', 'Destination cannot be or sit inside a symlink or junction.');
    }
    // Refuse unsafe nesting inside userData, general-scratch, or the source scratch dir.
    if (isInsideOrSame(resolved, this._userDataPath, this._platform)
      || isInsideOrSame(this._userDataPath, resolved, this._platform)
      || isInsideOrSame(resolved, this._scratchRoot, this._platform)
      || (sourceScratchDir && isInsideOrSame(resolved, sourceScratchDir, this._platform))) {
      throw scratchError('unsafe_nesting', 'Destination cannot overlap Jenny\'s internal profile or scratch storage.');
    }
    return resolved;
  }

  async promoteScratchToProject({
    sessionId,
    destinationPath,
    projectName = '',
    beforeCleanupHook = null, // test seam for simulating concurrent edits or crash points
  } = {}) {
    const { safeId } = this._requireEligibleGeneralSession(sessionId);
    if (!this._isSessionIdle(safeId)) {
      return { ok: false, reason: 'session_busy' };
    }
    if (this._writeLocks.has(safeId)) {
      return { ok: false, reason: 'promotion_in_progress' };
    }
    if (!this._projectService || typeof this._projectService.create !== 'function'
      || typeof this._projectService.bindRoot !== 'function'
      || !this._assignSessionToProject) {
      return { ok: false, reason: 'project_service_unavailable' };
    }

    const srcDir = this._scratchDirFor(safeId);
    const hasSrc = this._fs.existsSync(srcDir);
    const realSrcDir = hasSrc ? this._assertScratchDirContained(safeId, srcDir) : '';
    let destDir;
    try {
      destDir = this._validateDestination(destinationPath, realSrcDir);
    } catch (error) {
      return { ok: false, reason: error.code || 'invalid_destination', message: error.message };
    }

    this._writeLocks.add(safeId);
    try {
      // Check existing promotion journal for restartable recovery
      const journalPath = realSrcDir ? path.join(realSrcDir, PROMOTION_JOURNAL) : '';
      let journal = null;
      if (journalPath && this._fs.existsSync(journalPath)) {
        try { journal = JSON.parse(this._fs.readFileSync(journalPath, 'utf8')); } catch (_e) { journal = null; }
      }

      // Inspect destination for conflicts (allow resuming same destination from journal)
      const isResume = Boolean(journal && normKey(journal.destinationPath, this._platform) === normKey(destDir, this._platform));
      if (this._fs.existsSync(destDir)) {
        const lstat = this._fs.lstatSync(destDir);
        if (!lstat.isDirectory() || lstat.isSymbolicLink()) {
          return { ok: false, reason: 'destination_conflict' };
        }
        const existingEntries = this._fs.readdirSync(destDir);
        if (existingEntries.length > 0 && !isResume) {
          return { ok: false, reason: 'destination_not_empty' };
        }
      } else {
        this._fs.mkdirSync(destDir, { recursive: true });
      }

      // Persist journal BEFORE copying so a crash or disk-full mid-copy is restartable
      if (journalPath) {
        this._fs.writeFileSync(journalPath, JSON.stringify({
          projectId: journal?.projectId || null,
          destinationPath: destDir,
          startedAt: journal?.startedAt || new Date().toISOString(),
          state: journal?.projectId ? 'bound' : 'copying',
        }), 'utf8');
      }

      // Copy & verify every regular file in scratch
      const copied = [];
      const keptFiles = [];
      if (realSrcDir) {
        const walked = walkRegularFiles(realSrcDir, { fsImpl: this._fs, platform: this._platform });
        for (const item of walked.skipped) {
          keptFiles.push({ relPath: item.relPath, reason: item.reason });
        }
        for (const file of walked.files) {
          const destFile = path.resolve(destDir, file.relPath);
          if (!isStrictlyInside(destFile, destDir, this._platform)) {
            keptFiles.push({ relPath: file.relPath, reason: 'path_escape' });
            continue;
          }
          this._fs.mkdirSync(path.dirname(destFile), { recursive: true });
          const srcHash = sha256FileSync(file.fullPath, this._fs);
          // On resume, skip already-identical files; copy via temp sibling + rename so crashes never leave partials.
          if (this._fs.existsSync(destFile)) {
            if (sha256FileSync(destFile, this._fs).sha256 !== srcHash.sha256) {
              return { ok: false, reason: 'destination_conflict', file: file.relPath };
            }
          } else {
            const tmpDest = `${destFile}.jenny-tmp`;
            try { this._fs.unlinkSync(tmpDest); } catch (_e) { /* best effort */ }
            this._fs.copyFileSync(file.fullPath, tmpDest);
            const tmpHash = sha256FileSync(tmpDest, this._fs);
            if (tmpHash.sha256 !== srcHash.sha256 || tmpHash.sizeBytes !== srcHash.sizeBytes) {
              try { this._fs.unlinkSync(tmpDest); } catch (_e) { /* best effort */ }
              return { ok: false, reason: 'verification_failed', file: file.relPath };
            }
            this._fs.renameSync(tmpDest, destFile);
          }
          const destHash = sha256FileSync(destFile, this._fs);
          if (destHash.sha256 !== srcHash.sha256 || destHash.sizeBytes !== srcHash.sizeBytes) {
            return { ok: false, reason: 'verification_failed', file: file.relPath };
          }
          copied.push({ relPath: file.relPath, fullPath: file.fullPath, sha256: srcHash.sha256, sizeBytes: srcHash.sizeBytes });
        }
      }

      // Create or reuse project (idempotent on restartable resume!)
      const existingProjects = typeof this._projectService.list === 'function' ? this._projectService.list() : [];
      let project = (journal && journal.projectId && existingProjects.find((p) => p.id === journal.projectId))
        || existingProjects.find((p) => p.root_path && normKey(p.root_path, this._platform) === normKey(destDir, this._platform))
        || null;

      if (!project) {
        const name = normalizeProjectName(projectName) || normalizeProjectName(path.basename(destDir)) || 'Project';
        const created = this._projectService.create({ name });
        if (!created?.ok) return { ok: false, reason: created?.reason || 'project_create_failed' };
        const bound = this._projectService.bindRoot(created.project.id, destDir, { expectedRevision: 0 });
        if (!bound?.ok) return { ok: false, reason: bound?.reason || 'project_bind_failed' };
        project = bound.project;
      }

      // Persist journal before binding & cleanup so interruption is safely restartable
      if (journalPath) {
        this._fs.writeFileSync(journalPath, JSON.stringify({
          projectId: project.id,
          destinationPath: destDir,
          startedAt: journal?.startedAt || new Date().toISOString(),
          state: 'bound',
        }), 'utf8');
      }

      // Persist new session->project binding BEFORE any scratch cleanup
      const assigned = await this._assignSessionToProject(safeId, project.id);
      if (assigned && assigned.ok === false) {
        return { ok: false, reason: assigned.reason || 'session_assign_failed', project };
      }

      if (typeof beforeCleanupHook === 'function') {
        await beforeCleanupHook({ realSrcDir, destDir, project });
      }

      // Cleanup: recheck every source file under the write guard; remove ONLY confirmed unchanged copies!
      const removedFiles = [];
      if (realSrcDir) {
        for (const item of copied) {
          try {
            const currentHash = sha256FileSync(item.fullPath, this._fs);
            if (currentHash.sha256 === item.sha256 && currentHash.sizeBytes === item.sizeBytes) {
              this._fs.unlinkSync(item.fullPath);
              removedFiles.push(item.relPath);
            } else {
              keptFiles.push({ relPath: item.relPath, reason: 'modified_during_promotion' });
            }
          } catch (_error) {
            keptFiles.push({ relPath: item.relPath, reason: 'cleanup_unverified' });
          }
        }
        // Check for any extra files created concurrently during promotion
        const remaining = walkRegularFiles(realSrcDir, { fsImpl: this._fs, platform: this._platform });
        for (const extra of remaining.files) {
          if (!keptFiles.some((k) => k.relPath === extra.relPath)) {
            keptFiles.push({ relPath: extra.relPath, reason: 'extra_file_during_promotion' });
          }
        }
        if (keptFiles.length === 0 && remaining.files.length === 0 && remaining.skipped.length === 0) {
          await removeTree(realSrcDir, { fsImpl: this._fs });
        } else if (journalPath && this._fs.existsSync(journalPath)) {
          try { this._fs.unlinkSync(journalPath); } catch (_e) { /* ignore */ }
        }
      }

      this._logger('INFO', 'general_scratch.promoted', {
        sessionId: safeId,
        projectId: project.id,
        copiedCount: copied.length,
        removedCount: removedFiles.length,
        keptCount: keptFiles.length,
      });

      return {
        ok: true,
        project,
        destinationPath: destDir,
        copiedCount: copied.length,
        removedFiles,
        keptFiles,
        recoveryDir: keptFiles.length > 0 ? realSrcDir : '',
      };
    } catch (error) {
      return { ok: false, reason: error?.code || 'promotion_failed', message: String(error?.message || error) };
    } finally {
      this._writeLocks.delete(safeId);
    }
  }

  exportScratchFiles(sessionId, exportDir) {
    const safeId = validateSessionId(sessionId);
    const srcDir = this._scratchDirFor(safeId);
    if (!this._fs.existsSync(srcDir)) {
      return { ok: true, exportedCount: 0, exportDir: '' };
    }
    const realSrcDir = this._assertScratchDirContained(safeId, srcDir);
    try {
      const dest = this._validateDestination(exportDir, realSrcDir);
      this._fs.mkdirSync(dest, { recursive: true });
      if (this._fs.readdirSync(dest).length) throw scratchError('destination_not_empty', 'Choose an empty folder.');
      const { files, skipped } = walkRegularFiles(realSrcDir, { fsImpl: this._fs, platform: this._platform });
      if (skipped.length) throw scratchError('unsafe_source', 'Some scratch entries cannot be exported safely.');
      for (const file of files) {
        const target = path.resolve(dest, file.relPath);
        const safe = () => checkNoLinkAncestors(target, { fsImpl: this._fs, platform: this._platform });
        if (!isStrictlyInside(target, dest, this._platform) || !safe()) throw scratchError('unsafe_target', 'Unsafe export path.');
        this._fs.mkdirSync(path.dirname(target), { recursive: true });
        if (!safe()) throw scratchError('unsafe_target', 'Unsafe export path.');
        this._fs.copyFileSync(file.fullPath, target, fs.constants.COPYFILE_EXCL);
      }
      return { ok: true, exportedCount: files.length, exportDir: dest };
    } catch (error) {
      return { ok: false, reason: error?.code || 'export_failed', message: String(error?.message || error) };
    }
  }

  // Removes ONLY this chat's isolated scratch folder after confirmed deletion.
  // Never touches ordinary project files.
  async deleteScratchForSession(sessionId, { afterCommit = false } = {}) {
    const safeId = validateSessionId(sessionId);
    if (this._writeLocks.has(safeId)) {
      return { ok: false, reason: 'scratch_busy', message: t('projects.generalScratch.busy', 'Scratch operation is already in progress.') };
    }
    // The deletion actor remains busy until cleanup finishes. Only the backend
    // commit path can take this branch, and only after the session has gone.
    if (afterCommit ? !this._getSession || this._getSession(safeId) : !this._isSessionIdle(safeId)) {
      return { ok: false, reason: 'session_busy', message: t('projects.generalScratch.sessionBusy', 'Wait for the chat to finish before deleting scratch files.') };
    }
    const dir = this._scratchDirFor(safeId);
    if (!this._fs.existsSync(dir)) return { ok: true, deleted: false };
    const realDir = this._assertScratchDirContained(safeId, dir);
    await removeTree(realDir, { fsImpl: this._fs });
    this._logger('INFO', 'general_scratch.deleted', { sessionId: safeId });
    return { ok: true, deleted: true };
  }
}

module.exports = {
  GeneralScratchService,
  PROMOTION_JOURNAL,
  SCRATCH_FILE_TOOLS,
  SCRATCH_PARENT_DIR,
  scratchError,
};
