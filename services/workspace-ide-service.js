/* services/workspace-ide-service.js - root-scoped filesystem access for the
 * Workspace IDE page. Every renderer-supplied path is workspace-root-relative
 * (POSIX separators); absolute paths, drive letters, UNC shares, `..`
 * segments, and NUL bytes are rejected lexically before any fs call, then the
 * resolved target is realpath-contained inside toolsWorkspaceRoot (symlink /
 * junction escapes rejected) via ToolPathPolicy. */

const fsPromises = require('fs/promises');
const nodePath = require('path');

const { ToolPathPolicy } = require('./tools/tool-path-policy');
const { WORKSPACE_FS_ERROR_CODES, workspaceFsError } = require('./workspace-ide-errors');
const {
  buildPathLogHint,
  existsError,
  normalizeWorkspaceRelPath,
} = require('./workspace-ide-path-guard');
const { searchInFilesForService } = require('./workspace-ide-service-search');
const { readCappedFile } = require('./workspace-ide-file-reads');
const { IMAGE_READ_MAX_BYTES, imageMimeTypeForExtension } = require('./workspace-ide-image-reads');
const { WorkspaceRootOperationManager } = require('./workspace-root-operation');
const { createWorkspaceIdeRecoveryIo } = require('./workspace-ide-recovery-io');
const { EXTERNAL_OPEN_REFUSED_CODE, isExternalOpenAllowed } = require('./shared/external-open-policy');
const { installPrototypeMethods } = require('./shared/install-prototype-methods');
const { listingMethods } = require('./workspace-ide-listing');
const { mutationMethods } = require('./workspace-ide-mutations');

const READ_MAX_BYTES_DEFAULT = 5 * 1024 * 1024;
const BINARY_SCAN_LENGTH = 8192;
// Saves recorded here let the (later-wave) watcher drop self-echo events.
const RECENT_WRITE_CAP = 256;
// WIDE-028 (c): a suppression token the watcher never consumed must expire -
// without a TTL, a lost/unstarted watch left the record alive indefinitely
// and a later external edit with the same fingerprint could be swallowed.
const RECENT_WRITE_TTL_MS = 30_000;

function recentWriteFingerprint(stats) {
  if (!stats || typeof stats !== 'object') return null;
  const result = {};
  for (const key of ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs']) {
    const value = stats[key];
    result[key] = typeof value === 'bigint' ? value.toString() : Number.isFinite(value) ? String(value) : '';
  }
  return result;
}

function sameRecentWrite(left, right) {
  return Boolean(left && right
    && ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].every((key) => left[key] === right[key]));
}

class WorkspaceIdeService {
  constructor({
    configService,
    fs = fsPromises,
    path = nodePath,
    logger = null,
    trashItemImpl = null,
    showItemInFolderImpl = null,
    openPathImpl = null,
    snapshotStore = null,
    rootContextProvider = null,
    gitServiceProvider = null,
    platform = process.platform,
    hooks = null,
    now = Date.now,
  } = {}) {
    if (!configService) {
      throw new TypeError('WorkspaceIdeService requires configService');
    }
    this._configService = configService;
    this._fs = fs;
    this._path = path;
    this._platform = platform;
    this._logger = typeof logger === 'function' ? logger : null;
    this._pathPolicy = new ToolPathPolicy({ fs, path, logger });
    this._recentWrites = new Map();
    // Electron shell.trashItem injected at construction (artifact-workspace
    // pattern); delete NEVER falls back to a hard unlink when it is absent.
    this._trashItemImpl = typeof trashItemImpl === 'function' ? trashItemImpl : null;
    // Electron shell.showItemInFolder / shell.openPath, same injection
    // pattern; reveal/open degrade to typed errors when absent (test shells).
    this._showItemInFolderImpl = typeof showItemInFolderImpl === 'function' ? showItemInFolderImpl : null;
    this._openPathImpl = typeof openPathImpl === 'function' ? openPathImpl : null;
    // Pre-change snapshot store (workspace-ide-snapshot-store.js); readable
    // even when absent - readPreChange degrades to a found:false miss.
    this._snapshotStore = snapshotStore || null;
    this._gitServiceProvider = gitServiceProvider;
    this._now = typeof now === 'function' ? now : Date.now;
    this._activeSearchController = null;
    this._rootOperations = new WorkspaceRootOperationManager({
      rootContextProvider,
      fs,
      path,
      platform,
      hooks,
    });
    this._recoveryIo = createWorkspaceIdeRecoveryIo({ fs, path, rootOperations: this._rootOperations,
      getTrashItem: () => this._trashItemImpl, log: (...args) => this._log(...args) });
  }

  _log(level, event, details = {}) {
    if (this._logger) {
      try {
        this._logger(level, event, details);
      } catch (_error) {
        /* logging must never break file access */
      }
    }
  }

  _requireRoot() {
    const root = String(this._configService.getToolsWorkspaceRoot?.() || '').trim();
    if (!root) {
      throw workspaceFsError(
        WORKSPACE_FS_ERROR_CODES.ROOT_MISSING,
        'No workspace root is configured; choose a workspace folder first.'
      );
    }
    return root;
  }

  async acquireRootOperation({ kind = 'read', expectedGeneration = null } = {}) {
    const operation = this._rootOperations.acquire({ kind, expectedGeneration });
    try {
      await this._rootOperations.prepareRoot(operation);
      return operation;
    } catch (error) {
      operation.release();
      throw error;
    }
  }

  async _withRootOperation(kind, payload, existingOperation, callback) {
    let operation = existingOperation;
    let release = false;
    if (operation) {
      if (!this._rootOperations.owns(operation)) {
        throw workspaceFsError(
          WORKSPACE_FS_ERROR_CODES.ROOT_TRANSITIONING,
          'The workspace root operation is invalid.',
          { reason: 'operation_invalid' }
        );
      }
    } else {
      operation = await this.acquireRootOperation({
        kind,
        expectedGeneration: payload?.expectedGeneration,
      });
      release = true;
    }
    try {
      this._rootOperations.assertCurrent(operation);
      const result = await callback(operation);
      this._rootOperations.assertCurrent(operation);
      return result;
    } finally {
      if (release) operation.release();
    }
  }

  // Lexical gate: returns the normalized POSIX relative path or throws.
  _normalizeRelPath(value, options) {
    return normalizeWorkspaceRelPath(value, options);
  }

  async _resolveInsideRoot(relPath) {
    const root = this._requireRoot();
    const normalizedRel = this._normalizeRelPath(relPath);
    const resolved = this._path.resolve(root, normalizedRel);
    let realPath;
    try {
      realPath = await this._pathPolicy.assertInsideRoot(resolved, { workingDirectory: root });
    } catch (error) {
      if (error?.code && String(error.code).startsWith('CMP-')) {
        throw error;
      }
      throw workspaceFsError(
        WORKSPACE_FS_ERROR_CODES.PATH_OUTSIDE_ROOT,
        'Path resolves outside the workspace root.',
        buildPathLogHint(normalizedRel)
      );
    }
    return { root, relPath: normalizedRel, resolved, realPath };
  }

  getRootState() {
    return {
      workspaceRoot: this._configService.getToolsWorkspaceRoot?.() || '',
      workspaceRootStatus: this._configService.getWorkspaceRootStatus(),
    };
  }

  async stat(payload = {}, existingOperation = null) {
    return this._withRootOperation('read', payload, existingOperation, async (operation) => {
      const relPath = this._normalizeRelPath(payload.path);
      let target;
      try {
        target = await this._rootOperations.resolveLeaf(operation.root, relPath, operation, {
          allowMissing: true,
        });
      } catch (error) {
        if (error?.code === WORKSPACE_FS_ERROR_CODES.NOT_FOUND) {
          return { path: relPath, exists: false, kind: 'missing', size: 0, mtimeMs: 0, ctimeMs: 0 };
        }
        throw error;
      }
      if (!target.stats) {
        return { path: relPath, exists: false, kind: 'missing', size: 0, mtimeMs: 0, ctimeMs: 0 };
      }
      const stats = target.stats;
      return {
        path: relPath,
        exists: true,
        kind: stats.isDirectory() ? 'directory' : stats.isFile() ? 'file' : 'other',
        size: stats.size,
        mtimeMs: stats.mtimeMs,
        ctimeMs: stats.ctimeMs,
        dev: String(stats.dev ?? ''),
        ino: String(stats.ino ?? ''),
      };
    });
  }

  async readFile(payload = {}) {
    const { relPath, realPath } = await this._resolveInsideRoot(payload.path);
    const maxBytesRaw = Number(payload.maxBytes);
    const maxBytes = Number.isFinite(maxBytesRaw) && maxBytesRaw > 0
      ? Math.min(maxBytesRaw, READ_MAX_BYTES_DEFAULT)
      : READ_MAX_BYTES_DEFAULT;

    let stats;
    try {
      stats = await this._fs.stat(realPath);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        throw workspaceFsError(
          WORKSPACE_FS_ERROR_CODES.NOT_FOUND,
          'File not found in the workspace.',
          buildPathLogHint(relPath)
        );
      }
      throw error;
    }
    if (!stats.isFile()) {
      throw workspaceFsError(
        WORKSPACE_FS_ERROR_CODES.NOT_A_FILE,
        'Path is not a regular file.',
        buildPathLogHint(relPath)
      );
    }
    // A declared-over-cap file is rejected without being read at all; otherwise
    // the cap is enforced against what the read actually produced.
    const buffer = stats.size > maxBytes
      ? null
      : await readCappedFile(this._fs, realPath, maxBytes);
    const observedSize = Math.max(stats.size, buffer?.length || 0);
    if (observedSize > maxBytes) {
      throw workspaceFsError(
        WORKSPACE_FS_ERROR_CODES.TOO_LARGE,
        `File is too large to open in the editor (${observedSize} bytes > ${maxBytes} bytes).`,
        { ...buildPathLogHint(relPath), size: observedSize, max_bytes: maxBytes }
      );
    }
    const scanLength = Math.min(buffer.length, BINARY_SCAN_LENGTH);
    for (let index = 0; index < scanLength; index += 1) {
      if (buffer[index] === 0) {
        throw workspaceFsError(
          WORKSPACE_FS_ERROR_CODES.BINARY,
          'File appears to be binary and cannot be opened as text.',
          buildPathLogHint(relPath)
        );
      }
    }
    const content = buffer.toString('utf8');
    return {
      path: relPath,
      content,
      size: stats.size,
      mtimeMs: stats.mtimeMs,
      eol: content.includes('\r\n') ? 'crlf' : 'lf',
    };
  }

  // Base64 read for the image preview surface: same containment as readFile,
  // no binary scan (images ARE binary), its own 10 MB cap, extension-derived
  // MIME. Unknown extensions still read - the renderer routed by extension.
  async readFileBase64(payload = {}) {
    const { relPath, realPath } = await this._resolveInsideRoot(payload.path);
    let stats;
    try {
      stats = await this._fs.stat(realPath);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        throw workspaceFsError(
          WORKSPACE_FS_ERROR_CODES.NOT_FOUND,
          'File not found in the workspace.',
          buildPathLogHint(relPath)
        );
      }
      throw error;
    }
    if (!stats.isFile()) {
      throw workspaceFsError(
        WORKSPACE_FS_ERROR_CODES.NOT_A_FILE,
        'Path is not a regular file.',
        buildPathLogHint(relPath)
      );
    }
    const buffer = stats.size > IMAGE_READ_MAX_BYTES
      ? null
      : await readCappedFile(this._fs, realPath, IMAGE_READ_MAX_BYTES);
    const observedSize = Math.max(stats.size, buffer?.length || 0);
    if (observedSize > IMAGE_READ_MAX_BYTES) {
      throw workspaceFsError(
        WORKSPACE_FS_ERROR_CODES.IMAGE_TOO_LARGE,
        `Image is too large to preview (${observedSize} bytes > ${IMAGE_READ_MAX_BYTES} bytes).`,
        { ...buildPathLogHint(relPath), size: observedSize, max_bytes: IMAGE_READ_MAX_BYTES }
      );
    }
    const extension = (relPath.split('/').pop() || '').split('.').pop().toLowerCase();
    return {
      path: relPath,
      base64: buffer.toString('base64'),
      mime: imageMimeTypeForExtension(extension),
      size: stats.size,
      mtimeMs: stats.mtimeMs,
    };
  }

  async _statIfExists(realPath) {
    try {
      return await this._fs.lstat(realPath);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return null;
      }
      throw error;
    }
  }

  _existsError(relPath) {
    return existsError(relPath);
  }

  // Main-process-only recovery IO for the safety copies (never IPC-exposed); see workspace-ide-recovery-io.
  recoveryBinding(operation) { return this._recoveryIo.bindingFor(operation); }
  readFileBytesForRecovery(payload, operation) { return this._recovery('read', 'readFileBytes', payload, operation); }
  writeFileBytesForRecovery(payload, operation) { return this._recovery('mutation', 'writeFileBytes', payload, operation); }
  trashFileForRecovery(payload, operation) { return this._recovery('mutation', 'trashFile', payload, operation); }

  _recovery(kind, method, payload = {}, operation = null) {
    return this._withRootOperation(kind, payload, operation,
      (op) => this._recoveryIo[method](this._normalizeRelPath(payload.path), op, payload));
  }

  // Opens the OS file manager with the item selected. Same lexical +
  // realpath containment as every other renderer-supplied path; the resolved
  // real path (not the renderer string) is what reaches the shell.
  async revealInFolder(payload = {}) {
    const { relPath, realPath } = await this._resolveInsideRoot(payload.path);
    if (!(await this._statIfExists(realPath))) {
      throw workspaceFsError(
        WORKSPACE_FS_ERROR_CODES.NOT_FOUND,
        'File or folder not found in the workspace.',
        buildPathLogHint(relPath)
      );
    }
    if (!this._showItemInFolderImpl) {
      throw workspaceFsError(
        WORKSPACE_FS_ERROR_CODES.REVEAL_UNAVAILABLE,
        'Reveal in File Explorer is unavailable in this shell mode.',
        buildPathLogHint(relPath)
      );
    }
    this._showItemInFolderImpl(realPath);
    this._log('INFO', 'workspace_fs.reveal_in_folder', buildPathLogHint(relPath));
    return { path: relPath, revealed: true };
  }

  // Opens the item with the OS default application (shell.openPath), only for
  // the shared external-open allowlist: the requested AND the real (symlink-
  // resolved) path must both be a passive document/media type, else typed
  // CMP-ARTIFACT-0013. openPath resolves to '' or a human-readable error string.
  async openInDefaultApp(payload = {}) {
    const { relPath, realPath } = await this._resolveInsideRoot(payload.path);
    const hint = buildPathLogHint(relPath);
    if (!isExternalOpenAllowed(relPath) || !isExternalOpenAllowed(realPath)) {
      this._log('WARN', 'workspace_fs.open_in_default_app_refused', hint);
      throw workspaceFsError(EXTERNAL_OPEN_REFUSED_CODE, 'File type is unsafe and cannot be opened externally.', hint);
    }
    if (!(await this._statIfExists(realPath))) {
      throw workspaceFsError(WORKSPACE_FS_ERROR_CODES.NOT_FOUND, 'File or folder not found in the workspace.', hint);
    }
    if (!this._openPathImpl) {
      throw workspaceFsError(WORKSPACE_FS_ERROR_CODES.OPEN_UNAVAILABLE, 'Open in Default App is unavailable in this shell mode.', hint);
    }
    const failure = String((await this._openPathImpl(realPath)) || '');
    if (failure) {
      throw workspaceFsError(
        WORKSPACE_FS_ERROR_CODES.OPEN_FAILED,
        'The OS could not open the item.',
        { ...buildPathLogHint(relPath), message: failure }
      );
    }
    this._log('INFO', 'workspace_fs.open_in_default_app', buildPathLogHint(relPath));
    return { path: relPath, opened: true };
  }

  // Returns the pre-change snapshot for a ledger before_hash, or a
  // found:false miss (evicted / never captured / store absent) the renderer
  // renders as the hunks-summary placeholder - misses are data, not errors.
  // The path rides along for the same lexical+containment validation every
  // renderer-supplied path gets; the lookup itself is hash-addressed.
  async readPreChange(payload = {}) {
    const { relPath } = await this._resolveInsideRoot(payload.path);
    const beforeHash = String(payload.beforeHash || '').trim();
    let result = { found: false, reason: 'unavailable' };
    if (this._snapshotStore && typeof this._snapshotStore.read === 'function') {
      result = await this._snapshotStore.read(beforeHash);
    }
    this._log('INFO', 'workspace_fs.read_pre_change', {
      ...buildPathLogHint(relPath),
      found: result.found === true,
      ...(result.found === true ? {} : { reason: String(result.reason || 'missing') }),
    });
    if (result.found !== true) {
      return { path: relPath, found: false, reason: String(result.reason || 'missing') };
    }
    return { path: relPath, found: true, content: String(result.content ?? '') };
  }

  // Streamed find-in-files over the pinned workspace root; see
  // workspace-ide-service-search.js and workspace-ide-search.js.
  async searchInFiles(payload = {}, existingOperation = null) {
    return searchInFilesForService(this, payload, existingOperation);
  }

  // WIDE-028 (c): suppression records are short-lived one-shot tokens - full
  // stat fingerprint (dev/ino/size/mtime/ctime), consumed on first match
  // attempt, and TTL-expired so a record the watcher never observed (watch
  // stopped, event lost) cannot suppress a genuinely external edit that lands
  // minutes later with the same coarse timestamp.
  _recordRecentWrite(realPath, stats) {
    const now = this._now();
    for (const [existingKey, existing] of this._recentWrites) {
      if (existing.expiresAt <= now) this._recentWrites.delete(existingKey);
    }
    const key = process.platform === 'win32' ? String(realPath).toLowerCase() : String(realPath);
    this._recentWrites.delete(key);
    this._recentWrites.set(key, {
      fingerprint: recentWriteFingerprint(stats),
      expiresAt: now + RECENT_WRITE_TTL_MS,
    });
    while (this._recentWrites.size > RECENT_WRITE_CAP) {
      const oldestKey = this._recentWrites.keys().next().value;
      this._recentWrites.delete(oldestKey);
    }
  }

  consumeRecentWrite(realPath, stats) {
    const key = process.platform === 'win32' ? String(realPath).toLowerCase() : String(realPath);
    const record = this._recentWrites.get(key);
    if (!record) return false;
    this._recentWrites.delete(key);
    if (record.expiresAt <= this._now()) return false;
    return sameRecentWrite(record.fingerprint, recentWriteFingerprint(stats));
  }

  clearRecentWrites() {
    this._recentWrites.clear();
  }
}

installPrototypeMethods(WorkspaceIdeService.prototype, listingMethods, mutationMethods);

module.exports = {
  WorkspaceIdeService,
};
