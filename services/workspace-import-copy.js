/* services/workspace-import-copy.js - the internal copy engine of WorkspaceImportService
 * (numbered collision targets, temp-file landing, directory creation and in-workspace tree
 * copies), extracted for the file-size ceiling. Installed on the service prototype
 * (installPrototypeMethods) so the class surface and test stubs stay unchanged. Every method keeps
 * resolving and revalidating its leaves through the service's pinned `_rootOperations`. Also
 * owns the copy/import error-code tables the service exports. */

'use strict';

const crypto = require('node:crypto');
const { constants: fsConstants } = require('node:fs');

const { WORKSPACE_FS_ERROR_CODES, workspaceFsError } = require('./workspace-ide-errors');
const { buildPathLogHint, existsError } = require('./workspace-ide-path-guard');
const { removeFile } = require('./fs-remove-no-follow');

const COPY_ERROR_CODES = Object.freeze({
  NAME_EXHAUSTED: 'name_exhausted',
  SYMLINK_SKIPPED: 'symlink_skipped',
  SYMLINK_UNSUPPORTED: 'symlink_unsupported',
  UNSUPPORTED_ENTRY: 'unsupported_entry',
});
const IMPORT_ERROR_CODES = Object.freeze({
  IMPORT_IN_PROGRESS: 'import_in_progress',
  IMPORT_TOO_LARGE: 'import_too_large',
  INSIDE_WORKSPACE: 'inside_workspace',
  SENSITIVE_SOURCE: 'sensitive_source',
  SOURCE_CHANGED: 'source_changed',
  UNSUPPORTED_SOURCE: 'unsupported_source',
});
const MAX_COPY_NUMBER = 999;
const COLLISION_CODES = new Set(['EEXIST', 'ENOTEMPTY', 'EPERM']);
const LINK_FALLBACK_CODES = new Set(['EPERM', 'ENOSYS', 'ENOTSUP', 'EXDEV']);
const FATAL_OPERATION_CODES = new Set([
  WORKSPACE_FS_ERROR_CODES.PATH_OUTSIDE_ROOT,
  WORKSPACE_FS_ERROR_CODES.ROOT_INVALID,
  WORKSPACE_FS_ERROR_CODES.ROOT_TRANSITIONING,
  WORKSPACE_FS_ERROR_CODES.STALE_GENERATION,
  IMPORT_ERROR_CODES.SOURCE_CHANGED,
]);

function joinRel(parent, name) {
  return parent ? `${parent}/${name}` : name;
}

function numberedLeafName(name, kind, number) {
  if (kind === 'directory') return `${name} (${number})`;
  const lastDot = name.lastIndexOf('.');
  if (lastDot <= 0) return `${name} (${number})`;
  return `${name.slice(0, lastDot)} (${number})${name.slice(lastDot)}`;
}

const copyEngineMethods = {
  _nameExhaustedError(relPath) {
    return workspaceFsError(
      COPY_ERROR_CODES.NAME_EXHAUSTED,
      'No available numbered name remains for this copy.',
      buildPathLogHint(relPath)
    );
  },

  _isDescendant(sourcePath, targetPath) {
    const relative = this._path.relative(sourcePath, targetPath);
    return Boolean(relative)
      && relative !== '..'
      && !relative.startsWith(`..${this._path.sep}`)
      && !this._path.isAbsolute(relative);
  },

  _windowsLeafKey(name) {
    return String(name || '').replace(/[. ]+$/g, '').toLowerCase();
  },

  async _hasWindowsLeafAlias(root, target, operation) {
    if (this._platform !== 'win32') return false;
    await this._rootOperations.revalidateParent(root, target.parent, operation);
    const requestedKey = this._windowsLeafKey(this._path.basename(target.lexicalPath));
    const names = await this._fs.readdir(target.parent.realPath);
    this._rootOperations.assertCurrent(operation);
    return names.some((name) => this._windowsLeafKey(name) === requestedKey);
  },

  _assertDirectoryTargetSafe(root, source, from, to, collisionPolicy) {
    if (from === to && collisionPolicy === 'auto-rename') return;
    const requestedPath = this._path.resolve(root.realPath, ...to.split('/'));
    if (this._isDescendant(source.realPath, requestedPath)) {
      throw workspaceFsError(
        WORKSPACE_FS_ERROR_CODES.PATH_INVALID,
        'A folder cannot be copied inside itself.',
        { ...buildPathLogHint(to), reason: 'destination_inside_source' }
      );
    }
  },

  async _resolveNumberedTarget(root, requestedRel, kind, operation, startNumber = 2) {
    const parentRel = requestedRel.includes('/')
      ? requestedRel.slice(0, requestedRel.lastIndexOf('/'))
      : '';
    const requestedName = requestedRel.split('/').pop();
    for (let number = Math.max(2, startNumber); number <= MAX_COPY_NUMBER; number += 1) {
      const relPath = joinRel(parentRel, numberedLeafName(requestedName, kind, number));
      const target = await this._rootOperations.resolveLeaf(root, relPath, operation, {
        allowMissing: true,
        preserveLeaf: true,
      });
      if (!target.stats && !await this._hasWindowsLeafAlias(root, target, operation)) {
        return { relPath, target, number };
      }
    }
    throw this._nameExhaustedError(requestedRel);
  },

  async _resolveTarget(root, requestedRel, kind, collisionPolicy, operation) {
    const target = await this._rootOperations.resolveLeaf(root, requestedRel, operation, {
      createParents: true,
      allowMissing: true,
      preserveLeaf: true,
    });
    if (!target.stats && !await this._hasWindowsLeafAlias(root, target, operation)) {
      return { relPath: requestedRel, target, number: 1 };
    }
    if (collisionPolicy === 'fail') throw existsError(requestedRel);
    return this._resolveNumberedTarget(root, requestedRel, kind, operation);
  },

  async _nextTarget(root, requestedRel, kind, collisionPolicy, operation, candidate) {
    if (collisionPolicy === 'fail') throw existsError(candidate.relPath);
    return this._resolveNumberedTarget(
      root,
      requestedRel,
      kind,
      operation,
      candidate.number + 1
    );
  },

  async _fsyncFile(targetPath) {
    const handle = await this._fs.open(targetPath, 'r+');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  },

  async _landTempFile(tempPath, targetPath) {
    try {
      await this._fs.link(tempPath, targetPath);
    } catch (error) {
      if (!LINK_FALLBACK_CODES.has(error?.code)) throw error;
      // Volumes without hard links retain rename's narrow replacement race.
      await this._fs.rename(tempPath, targetPath);
      return;
    }
    await removeFile(tempPath, { fsImpl: this._fs });
  },

  async _copyFile(
    sourcePath,
    root,
    requestedRel,
    collisionPolicy,
    operation,
    candidate,
    checkCancellation = null
  ) {
    const tempPath = this._path.join(
      candidate.target.parent.realPath,
      `.${this._path.basename(candidate.target.lexicalPath).slice(0, 180)}.tmp-${process.pid}-${crypto.randomBytes(8).toString('hex')}`
    );
    try {
      checkCancellation?.();
      await this._fs.copyFile(sourcePath, tempPath, fsConstants.COPYFILE_EXCL);
      checkCancellation?.();
      this._rootOperations.assertCurrent(operation);
      await this._fsyncFile(tempPath);
      checkCancellation?.();
      this._rootOperations.assertCurrent(operation);

      while (true) {
        checkCancellation?.();
        await this._rootOperations.revalidateParent(root, candidate.target.parent, operation);
        const current = await this._rootOperations.revalidateLeaf(root, candidate.target, operation);
        if (current.exists || await this._hasWindowsLeafAlias(root, candidate.target, operation)) {
          candidate = await this._nextTarget(
            root, requestedRel, 'file', collisionPolicy, operation, candidate
          );
          continue;
        }
        try {
          await this._landTempFile(tempPath, candidate.target.operationPath);
          this._rootOperations.assertCurrent(operation);
          break;
        } catch (error) {
          if (!COLLISION_CODES.has(error?.code)) throw error;
          candidate = await this._nextTarget(
            root, requestedRel, 'file', collisionPolicy, operation, candidate
          );
        }
      }
    } catch (error) {
      await removeFile(tempPath, { fsImpl: this._fs }).catch(() => {});
      throw error;
    }
    await this._rootOperations.revalidateRoot(root, operation);
    await this._rootOperations.revalidateParent(root, candidate.target.parent, operation);
    await this._fs.stat(candidate.target.operationPath);
    this._rootOperations.assertCurrent(operation);
    return candidate;
  },

  async _createDirectory(root, requestedRel, collisionPolicy, operation, candidate) {
    while (true) {
      await this._rootOperations.revalidateParent(root, candidate.target.parent, operation);
      const current = await this._rootOperations.revalidateLeaf(root, candidate.target, operation);
      if (current.exists || await this._hasWindowsLeafAlias(root, candidate.target, operation)) {
        candidate = await this._nextTarget(
          root, requestedRel, 'directory', collisionPolicy, operation, candidate
        );
        continue;
      }
      try {
        await this._fs.mkdir(candidate.target.operationPath);
        this._rootOperations.assertCurrent(operation);
        break;
      } catch (error) {
        if (!COLLISION_CODES.has(error?.code)) throw error;
        candidate = await this._nextTarget(
          root, requestedRel, 'directory', collisionPolicy, operation, candidate
        );
      }
    }
    await this._rootOperations.revalidateRoot(root, operation);
    await this._rootOperations.revalidateParent(root, candidate.target.parent, operation);
    return candidate;
  },

  _skip(skipped, relPath, code) {
    const entry = { path: relPath, code: String(code || 'copy_failed') };
    skipped.push(entry);
    this._log('WARN', 'workspace_fs.copy_entry_skipped', {
      ...buildPathLogHint(relPath),
      code: entry.code,
    });
  },

  _isFatalOperationError(error) {
    return FATAL_OPERATION_CODES.has(error?.code);
  },

  async _createChildDirectory(root, relPath, operation) {
    const target = await this._rootOperations.resolveLeaf(root, relPath, operation, {
      allowMissing: true,
      preserveLeaf: true,
    });
    if (target.stats || await this._hasWindowsLeafAlias(root, target, operation)) {
      throw existsError(relPath);
    }
    await this._rootOperations.revalidateParent(root, target.parent, operation);
    const current = await this._rootOperations.revalidateLeaf(root, target, operation);
    if (current.exists || await this._hasWindowsLeafAlias(root, target, operation)) {
      throw existsError(relPath);
    }
    try {
      await this._fs.mkdir(target.operationPath);
    } catch (error) {
      if (COLLISION_CODES.has(error?.code)) throw existsError(relPath);
      throw error;
    }
    this._rootOperations.assertCurrent(operation);
    await this._rootOperations.revalidateParent(root, target.parent, operation);
  },

  async _copyDirectoryContents({ sourcePath, sourceRel, targetRel, root, operation, skipped }) {
    this._rootOperations.assertCurrent(operation);
    const names = await this._fs.readdir(sourcePath);
    this._rootOperations.assertCurrent(operation);
    names.sort((left, right) => left.localeCompare(right));
    for (const name of names) {
      const childSourcePath = this._path.join(sourcePath, name);
      const childSourceRel = joinRel(sourceRel, name);
      const childTargetRel = joinRel(targetRel, name);
      try {
        const stats = await this._fs.lstat(childSourcePath);
        this._rootOperations.assertCurrent(operation);
        if (stats.isSymbolicLink()) {
          this._skip(skipped, childSourceRel, COPY_ERROR_CODES.SYMLINK_SKIPPED);
          continue;
        }
        if (stats.isDirectory()) {
          await this._createChildDirectory(root, childTargetRel, operation);
          await this._copyDirectoryContents({
            sourcePath: childSourcePath,
            sourceRel: childSourceRel,
            targetRel: childTargetRel,
            root,
            operation,
            skipped,
          });
          continue;
        }
        if (!stats.isFile()) {
          this._skip(skipped, childSourceRel, COPY_ERROR_CODES.UNSUPPORTED_ENTRY);
          continue;
        }
        const candidate = await this._resolveTarget(
          root, childTargetRel, 'file', 'fail', operation
        );
        await this._copyFile(
          childSourcePath, root, childTargetRel, 'fail', operation, candidate
        );
      } catch (error) {
        if (this._isFatalOperationError(error)) throw error;
        this._skip(skipped, childSourceRel, error?.code);
      }
    }
  },
};

module.exports = {
  COPY_ERROR_CODES,
  IMPORT_ERROR_CODES,
  copyEngineMethods,
  joinRel,
};
