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
// JB-321: the promotion journal lives beside the chat folders, where a chat's file tools cannot write it.
const PROMOTION_JOURNAL_DIR = '.promotion';
// Written inside the chat's folder by earlier versions; never read, copied or exported.
const LEGACY_PROMOTION_JOURNAL = '.jenny-promotion.json';
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,127}$/;
const HASH_CHUNK_BYTES = 64 * 1024;
const WALK_ENTRIES_PER_TURN = 64;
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

// JB-324: hashing and copying never hold the main process (a scratch file has no size cap).
async function sha256File(filePath, fsImpl = fs) {
  const hash = crypto.createHash('sha256');
  const handle = await fsImpl.promises.open(filePath, 'r');
  let sizeBytes = 0;
  try {
    const buf = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    for (;;) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (!bytesRead) break;
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
      sizeBytes += bytesRead;
    }
  } finally {
    await handle.close();
  }
  return { sha256: hash.digest('hex'), sizeBytes };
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

// One step per entry, so a caller may drain it at once or give the event loop turns in between.
function* walkSteps(rootDir, { fsImpl = fs, platform = process.platform } = {}) {
  const realpathFn = fsImpl.realpathSync.native || fsImpl.realpathSync;
  const realRoot = path.resolve(realpathFn(rootDir));
  const files = [];
  const skipped = [];

  function* visit(dir, relPrefix) {
    const entries = fsImpl.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => String(a.name).localeCompare(String(b.name)));
    for (const entry of entries) {
      yield;
      const name = String(entry.name || '');
      if (!name || name === '.' || name === '..' || (!relPrefix && name === LEGACY_PROMOTION_JOURNAL)) continue;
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
        yield* visit(fullPath, relPath);
      } else if (lstat.isFile()) {
        files.push({ relPath, fullPath, sizeBytes: lstat.size, mtimeMs: lstat.mtimeMs });
      } else {
        skipped.push({ relPath, reason: 'unsupported_entry' });
      }
    }
  }

  yield* visit(rootDir, '');
  return { files, skipped };
}

function walkRegularFiles(rootDir, options) {
  const steps = walkSteps(rootDir, options);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

async function walkRegularFilesAsync(rootDir, options) {
  const steps = walkSteps(rootDir, options);
  let step = steps.next();
  for (let count = 1; !step.done; count += 1) {
    if (count % WALK_ENTRIES_PER_TURN === 0) await new Promise((resolve) => setImmediate(resolve));
    step = steps.next();
  }
  return step.value;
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
    this._writeLocks = new Map(); // chat id -> a promise that settles when its copy ends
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

  _lock(safeId) {
    let settle;
    this._writeLocks.set(safeId, new Promise((resolve) => { settle = resolve; }));
    return () => { this._writeLocks.delete(safeId); settle(); };
  }

  _journalPathFor(safeId) {
    const dir = path.join(this._scratchRoot, PROMOTION_JOURNAL_DIR);
    if (!checkNoLinkAncestors(dir, { fsImpl: this._fs, platform: this._platform })) {
      throw scratchError('scratch_root_redirected', 'General scratch root cannot sit behind a symlink or junction.');
    }
    return path.join(dir, `${safeId}.json`);
  }

  _dropJournal(safeId) {
    try { this._fs.unlinkSync(this._journalPathFor(safeId)); } catch (_error) { /* none, or best effort */ }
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

  async listScratchFiles(sessionId) {
    const safeId = validateSessionId(sessionId);
    const dir = this._scratchDirFor(safeId);
    if (!this._fs.existsSync(dir)) {
      return { exists: false, sessionId: safeId, files: [], skipped: [], totalBytes: 0 };
    }
    const realDir = this._assertScratchDirContained(safeId, dir);
    const { files: found, skipped } = await walkRegularFilesAsync(realDir, { fsImpl: this._fs, platform: this._platform });
    const files = found.filter((file) => file.relPath.split(/[\\/]/u)[0] !== '.jenny'); // Jenny's own edit backups are not the user's files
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

    const unlock = this._lock(safeId);
    try {
      // Check existing promotion journal for restartable recovery
      const journalPath = realSrcDir ? this._journalPathFor(safeId) : '';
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
        this._fs.mkdirSync(path.dirname(journalPath), { recursive: true });
        this._fs.writeFileSync(journalPath, JSON.stringify({ destinationPath: destDir }), 'utf8');
      }

      // Copy & verify every regular file in scratch
      const copied = [];
      const created = []; // destination files this run wrote
      const keptFiles = [];
      if (realSrcDir) {
        const walked = await walkRegularFilesAsync(realSrcDir, { fsImpl: this._fs, platform: this._platform });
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
          const srcHash = await sha256File(file.fullPath, this._fs);
          // On resume, skip already-identical files; copy via temp sibling + rename so crashes never leave partials.
          if (this._fs.existsSync(destFile)) {
            if ((await sha256File(destFile, this._fs)).sha256 !== srcHash.sha256) {
              return { ok: false, reason: 'destination_conflict', file: file.relPath };
            }
          } else {
            const tmpDest = `${destFile}.jenny-tmp`;
            try { this._fs.unlinkSync(tmpDest); } catch (_e) { /* best effort */ }
            await this._fs.promises.copyFile(file.fullPath, tmpDest);
            const tmpHash = await sha256File(tmpDest, this._fs);
            if (tmpHash.sha256 !== srcHash.sha256 || tmpHash.sizeBytes !== srcHash.sizeBytes) {
              try { this._fs.unlinkSync(tmpDest); } catch (_e) { /* best effort */ }
              return { ok: false, reason: 'verification_failed', file: file.relPath };
            }
            this._fs.renameSync(tmpDest, destFile);
            created.push(destFile);
          }
          const destHash = await sha256File(destFile, this._fs);
          if (destHash.sha256 !== srcHash.sha256 || destHash.sizeBytes !== srcHash.sizeBytes) {
            return { ok: false, reason: 'verification_failed', file: file.relPath };
          }
          copied.push({ relPath: file.relPath, fullPath: file.fullPath, sha256: srcHash.sha256, sizeBytes: srcHash.sizeBytes });
        }
        // The copy yields, so a message may have started a turn meanwhile. Nothing is bound yet: take this run's
        // copies back, so that a later try starts from the chat's newest files.
        const stamp = (files) => files.map((file) => `${file.relPath}|${file.sizeBytes}|${file.mtimeMs}`).join('\n');
        const now = await walkRegularFilesAsync(realSrcDir, { fsImpl: this._fs, platform: this._platform });
        if (!this._isSessionIdle(safeId) || stamp(now.files) !== stamp(walked.files)) {
          for (const file of created) { try { this._fs.unlinkSync(file); } catch (_e) { /* best effort */ } }
          return { ok: false, reason: 'session_busy' };
        }
      }

      // Create or reuse project (idempotent on restartable resume!). The bound folder is the only identity:
      // a project named by a journal could be any project, and the chat would inherit its rules.
      const existingProjects = typeof this._projectService.list === 'function' ? this._projectService.list() : [];
      let project = existingProjects.find((p) => p.root_path && normKey(p.root_path, this._platform) === normKey(destDir, this._platform)) || null;

      if (!project) {
        const name = normalizeProjectName(projectName) || normalizeProjectName(path.basename(destDir)) || 'Project';
        const created = this._projectService.create({ name });
        if (!created?.ok) return { ok: false, reason: created?.reason || 'project_create_failed' };
        const bound = this._projectService.bindRoot(created.project.id, destDir, { expectedRevision: 0 });
        if (!bound?.ok) {
          this._projectService.remove?.(created.project.id); // a retry makes its own; leave no empty project behind
          return { ok: false, reason: bound?.reason || 'project_bind_failed' };
        }
        project = bound.project;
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
            // Hashing yields, so the file must also be untouched since the read began when it is removed.
            const before = this._fs.statSync(item.fullPath);
            const currentHash = await sha256File(item.fullPath, this._fs);
            const after = this._fs.statSync(item.fullPath);
            if (currentHash.sha256 === item.sha256 && currentHash.sizeBytes === item.sizeBytes
              && before.mtimeMs === after.mtimeMs && before.size === after.size) {
              this._fs.unlinkSync(item.fullPath);
              removedFiles.push(item.relPath);
            } else {
              keptFiles.push({ relPath: item.relPath, reason: 'modified_during_promotion' });
            }
          } catch (_error) {
            keptFiles.push({ relPath: item.relPath, reason: 'cleanup_unverified' });
          }
        }
        // Check for any extra files created concurrently during promotion. This walk must not yield: a file
        // written between it and the removal below would be deleted unseen.
        const remaining = walkRegularFiles(realSrcDir, { fsImpl: this._fs, platform: this._platform });
        for (const extra of remaining.files) {
          if (!keptFiles.some((k) => k.relPath === extra.relPath)) {
            keptFiles.push({ relPath: extra.relPath, reason: 'extra_file_during_promotion' });
          }
        }
        if (keptFiles.length === 0 && remaining.files.length === 0 && remaining.skipped.length === 0) {
          await removeTree(realSrcDir, { fsImpl: this._fs });
        }
        this._dropJournal(safeId);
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
      unlock();
    }
  }

  async exportScratchFiles(sessionId, exportDir) {
    const safeId = validateSessionId(sessionId);
    if (this._writeLocks.has(safeId)) return { ok: false, reason: 'scratch_busy' };
    const srcDir = this._scratchDirFor(safeId);
    if (!this._fs.existsSync(srcDir)) {
      return { ok: true, exportedCount: 0, exportDir: '' };
    }
    const realSrcDir = this._assertScratchDirContained(safeId, srcDir);
    const unlock = this._lock(safeId); // a delete or a promotion waits for the copy
    try {
      const dest = this._validateDestination(exportDir, realSrcDir);
      this._fs.mkdirSync(dest, { recursive: true });
      if (this._fs.readdirSync(dest).length) throw scratchError('destination_not_empty', 'Choose an empty folder.');
      const { files, skipped } = await walkRegularFilesAsync(realSrcDir, { fsImpl: this._fs, platform: this._platform });
      if (skipped.length) throw scratchError('unsafe_source', 'Some scratch entries cannot be exported safely.');
      for (const file of files) {
        const target = path.resolve(dest, file.relPath);
        const safe = () => checkNoLinkAncestors(target, { fsImpl: this._fs, platform: this._platform });
        if (!isStrictlyInside(target, dest, this._platform) || !safe()) throw scratchError('unsafe_target', 'Unsafe export path.');
        this._fs.mkdirSync(path.dirname(target), { recursive: true });
        if (!safe()) throw scratchError('unsafe_target', 'Unsafe export path.');
        await this._fs.promises.copyFile(file.fullPath, target, fs.constants.COPYFILE_EXCL);
      }
      return { ok: true, exportedCount: files.length, exportDir: dest };
    } catch (error) {
      return { ok: false, reason: error?.code || 'export_failed', message: String(error?.message || error) };
    } finally {
      unlock();
    }
  }

  // Removes ONLY this chat's isolated scratch folder after confirmed deletion.
  // Never touches ordinary project files.
  async deleteScratchForSession(sessionId, { afterCommit = false } = {}) {
    const safeId = validateSessionId(sessionId);
    // The chat is already gone and nothing comes back for its files later, so its cleanup waits for a running copy.
    while (afterCommit && this._writeLocks.has(safeId)) await this._writeLocks.get(safeId);
    if (this._writeLocks.has(safeId)) {
      return { ok: false, reason: 'scratch_busy', message: t('projects.generalScratch.busy', 'Scratch operation is already in progress.') };
    }
    // The deletion actor remains busy until cleanup finishes. Only the backend
    // commit path can take this branch, and only after the session has gone.
    if (afterCommit ? !this._getSession || this._getSession(safeId) : !this._isSessionIdle(safeId)) {
      return { ok: false, reason: 'session_busy', message: t('projects.generalScratch.sessionBusy', 'Wait for the chat to finish before deleting scratch files.') };
    }
    this._dropJournal(safeId);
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
  SAFE_SESSION_ID_RE,
  PROMOTION_JOURNAL_DIR,
  SCRATCH_FILE_TOOLS,
  SCRATCH_PARENT_DIR,
  scratchError,
};
