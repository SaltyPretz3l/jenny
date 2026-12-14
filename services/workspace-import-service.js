'use strict';

const fsPromises = require('node:fs/promises');
const nodePath = require('node:path');

const { WORKSPACE_FS_ERROR_CODES, workspaceFsError } = require('./workspace-ide-errors');
const {
  buildPathLogHint,
  existsError,
  normalizeWorkspaceRelPath,
} = require('./workspace-ide-path-guard');
const { normalizeExternalSources, normalizeLimit } = require('./workspace-import-scan');
const { WorkspaceRootOperationManager } = require('./workspace-root-operation');
const { installPrototypeMethods } = require('./shared/install-prototype-methods');
const { COPY_ERROR_CODES, IMPORT_ERROR_CODES, copyEngineMethods } = require('./workspace-import-copy');
const { externalImportMethods } = require('./workspace-import-external');

const IMPORT_LIMIT_DEFAULTS = Object.freeze({ largeTreeFiles: 5000, largeTreeBytes: 512 * 1024 * 1024 });

class WorkspaceImportService {
  constructor({
    rootContextProvider = null,
    fs = fsPromises,
    path = nodePath,
    platform = process.platform,
    logger = null,
    sendProgress = () => {},
    limits = null,
    now = Date.now,
    hooks = null,
  } = {}) {
    this._fs = fs;
    this._path = path;
    this._platform = String(platform || process.platform);
    this._logger = typeof logger === 'function' ? logger : null;
    this._sendProgress = typeof sendProgress === 'function' ? sendProgress : () => {};
    this._now = typeof now === 'function' ? now : Date.now;
    this._limits = {
      largeTreeFiles: normalizeLimit(limits?.largeTreeFiles, IMPORT_LIMIT_DEFAULTS.largeTreeFiles),
      largeTreeBytes: normalizeLimit(limits?.largeTreeBytes, IMPORT_LIMIT_DEFAULTS.largeTreeBytes),
    };
    this._activeImports = new Map();
    this._rootOperations = new WorkspaceRootOperationManager({
      rootContextProvider,
      fs,
      path,
      platform,
      hooks,
    });
  }

  _log(level, event, details = {}) {
    if (!this._logger) return;
    try {
      this._logger(level, event, details);
    } catch (_error) {
      /* logging must never break a copy */
    }
  }

  _importError(code, message, details = {}) {
    return workspaceFsError(code, message, details);
  }

  async _withMutation(payload, callback) {
    const operation = this._rootOperations.acquire({
      kind: 'mutation',
      expectedGeneration: payload?.expectedGeneration,
    });
    try {
      await this._rootOperations.prepareRoot(operation);
      this._rootOperations.assertCurrent(operation);
      const result = await callback(operation);
      this._rootOperations.assertCurrent(operation);
      return result;
    } finally {
      operation.release();
    }
  }

  async _withRead(callback) {
    const operation = this._rootOperations.acquire({ kind: 'read' });
    try {
      await this._rootOperations.prepareRoot(operation);
      this._rootOperations.assertCurrent(operation);
      const result = await callback(operation);
      this._rootOperations.assertCurrent(operation);
      return result;
    } finally {
      operation.release();
    }
  }

  _validateCollisionPolicy(value) {
    if (value === 'fail' || value === 'auto-rename') return value;
    throw workspaceFsError(
      WORKSPACE_FS_ERROR_CODES.PATH_INVALID,
      'Collision policy must be "fail" or "auto-rename".',
      { reason: 'collision_policy_invalid' }
    );
  }

  _normalizeExternalSources(value) {
    const sources = normalizeExternalSources(this._path, value);
    if (sources.some((source) => !this._path.basename(source))) {
      throw workspaceFsError(
        WORKSPACE_FS_ERROR_CODES.PATH_INVALID,
        'External import sources must name a file or folder.',
        { reason: 'source_name_empty' }
      );
    }
    return sources;
  }

  _validateImportId(value) {
    if (typeof value !== 'string' || !value.trim()) {
      throw workspaceFsError(
        WORKSPACE_FS_ERROR_CODES.PATH_INVALID,
        'External imports require a caller-minted importId.'
      );
    }
    return value.trim();
  }

  _validateDestination(value) {
    if (value === undefined || value === null || value === '') return '';
    if (typeof value !== 'string') {
      throw workspaceFsError(
        WORKSPACE_FS_ERROR_CODES.PATH_INVALID,
        'Import destination must be a workspace-relative directory.'
      );
    }
    // The destination is a folder as Explorer listed it, so its name is exact.
    return value.trim() ? normalizeWorkspaceRelPath(value) : '';
  }

  async importExternal(payload = {}) {
    const importId = this._validateImportId(payload?.importId);
    const sources = this._normalizeExternalSources(payload?.sources);
    const destination = this._validateDestination(payload?.destination);
    const collisionPolicy = this._validateCollisionPolicy(payload?.onCollision ?? 'auto-rename');
    if (this._activeImports.has(importId)) {
      throw this._importError(
        IMPORT_ERROR_CODES.IMPORT_IN_PROGRESS,
        'An import with this importId is already running.'
      );
    }
    const controller = new AbortController();
    const progress = this._createProgressState(importId);
    this._activeImports.set(importId, controller);
    try {
      const result = await this._runExternalImport({
        payload,
        importId,
        sources,
        destination,
        collisionPolicy,
        controller,
        progress,
      });
      const phase = result.cancelled ? 'cancelled' : 'done';
      this._emitImportProgress(progress, phase, { force: true, terminal: true });
      return result;
    } catch (error) {
      this._emitImportProgress(progress, 'failed', { force: true, terminal: true });
      throw error;
    } finally {
      this._activeImports.delete(importId);
    }
  }

  async cancelImport(payload = {}) {
    const importId = this._validateImportId(payload?.importId);
    const controller = this._activeImports.get(importId);
    if (!controller) return { ok: true, cancelled: false };
    controller.abort();
    return { ok: true, cancelled: true };
  }

  async copyEntry(payload = {}) {
    const from = normalizeWorkspaceRelPath(payload.from);
    const to = normalizeWorkspaceRelPath(payload.to, { strictName: true, relocationFrom: from });
    const collisionPolicy = this._validateCollisionPolicy(payload.onCollision ?? 'fail');
    if (from === to && collisionPolicy !== 'auto-rename') throw existsError(to);

    return this._withMutation(payload, async (operation) => {
      const root = operation.root;
      const source = await this._rootOperations.resolveLeaf(root, from, operation, {
        preserveLeaf: true,
      });
      if (source.stats.isSymbolicLink()) {
        throw workspaceFsError(
          COPY_ERROR_CODES.SYMLINK_UNSUPPORTED,
          'Symbolic links cannot be copied directly.',
          buildPathLogHint(from)
        );
      }
      const kind = source.stats.isDirectory() ? 'directory' : 'file';
      if (kind === 'file' && !source.stats.isFile()) {
        throw workspaceFsError(
          COPY_ERROR_CODES.UNSUPPORTED_ENTRY,
          'Only files and folders can be copied.',
          buildPathLogHint(from)
        );
      }
      if (kind === 'directory') {
        this._assertDirectoryTargetSafe(root, source, from, to, collisionPolicy);
      }

      let candidate = await this._resolveTarget(root, to, kind, collisionPolicy, operation);
      await this._rootOperations.runHook('beforeLeafMutation', {
        kind: 'copyEntry', operation, root, source, target: candidate.target,
      }, operation);
      const skipped = [];
      if (kind === 'file') {
        candidate = await this._copyFile(
          source.operationPath, root, to, collisionPolicy, operation, candidate
        );
      } else {
        candidate = await this._createDirectory(
          root, to, collisionPolicy, operation, candidate
        );
        await this._copyDirectoryContents({
          sourcePath: source.operationPath,
          sourceRel: from,
          targetRel: candidate.relPath,
          root,
          operation,
          skipped,
        });
      }
      this._log('INFO', 'workspace_fs.copy_entry', {
        from: buildPathLogHint(from),
        to: buildPathLogHint(candidate.relPath),
        kind,
        renamed: candidate.relPath !== to,
        skipped_count: skipped.length,
      });
      return {
        from,
        to: candidate.relPath,
        kind,
        renamed: candidate.relPath !== to,
        skipped,
      };
    });
  }
}

installPrototypeMethods(WorkspaceImportService.prototype, copyEngineMethods, externalImportMethods);

module.exports = {
  COPY_ERROR_CODES, IMPORT_ERROR_CODES,
  WorkspaceImportService,
};
