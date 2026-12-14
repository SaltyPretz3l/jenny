/* services/versioned-workspace-file-temp-write.js - parent-directory and temp-file methods of
 * VersionedWorkspaceFileService's atomic replace (open/revalidate the parent, create, fill and
 * revalidate the temp file, sync the parent), extracted for the file-size ceiling. Installed on
 * the service prototype (installPrototypeMethods) so the class surface and test stubs stay
 * unchanged. The containment checks stay beside the temp-file code that depends on them. */
'use strict';

const crypto = require('node:crypto');

const {
  WORKSPACE_FS_ERROR_CODES: VERSIONED_WORKSPACE_FILE_ERROR_CODES,
  workspaceFsError,
} = require('./workspace-ide-errors');
const { sameFileIdentity } = require('./versioned-workspace-file-bytes');
const { markResourceCleanupUncertain } = require('./versioned-workspace-file-resources');
const { buildPathHint } = require('./versioned-workspace-file-replace');

const TEMP_CREATE_ATTEMPTS = 8;
const PARENT_SYNC_UNSUPPORTED = new Set(['EINVAL', 'EISDIR', 'ENOSYS', 'ENOTSUP']);
const WINDOWS_PARENT_SYNC_UNSUPPORTED = new Set(['EACCES', 'EBADF', 'EPERM']);

const tempWriteMethods = {
  async _openParent(root, target, lease) {
    const parentPath = this._path.dirname(target.realPath);
    let realPath;
    let handle = null;
    try {
      realPath = await this._step(lease, () => this._fs.realpath(parentPath));
      if (!this._isInside(root.realPath, realPath)) {
        throw workspaceFsError(
          VERSIONED_WORKSPACE_FILE_ERROR_CODES.PATH_OUTSIDE_ROOT,
          'The target directory resolves outside the workspace root.',
          buildPathHint(target.requestedPath)
        );
      }
      handle = await this._step(lease, () => this._fs.open(realPath, 'r'));
      const stats = await this._step(lease, () => handle.stat());
      if (!stats.isDirectory()) throw this._rootError('parent_not_directory');
      await this._revalidateParent(root, { realPath, handle, stats }, lease);
      return { realPath, handle, stats };
    } catch (error) {
      if (handle) await handle.close().catch(() => markResourceCleanupUncertain());
      if (this._structured(error)) throw error;
      throw this._ioError('open_parent', target.requestedPath, error);
    }
  },

  async _revalidateParent(root, parent, lease) {
    await this._revalidateRoot(root, lease);
    let currentRealPath;
    let currentStats;
    try {
      currentRealPath = await this._step(lease, () => this._fs.realpath(parent.realPath));
      currentStats = await this._step(lease, () => this._fs.stat(currentRealPath));
    } catch (error) {
      if (this._structured(error)) throw error;
      throw this._ioError('revalidate_parent', '', error);
    }
    if (!this._samePath(currentRealPath, parent.realPath)
      || !currentStats.isDirectory()
      || !sameFileIdentity(parent.stats, currentStats)) {
      throw this._rootError('parent_identity_changed');
    }
  },

  async _cleanupTemp(tempPath, relPath) {
    if (!tempPath) return;
    try {
      await this._fs.unlink(tempPath);
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      markResourceCleanupUncertain();
      this._log('WARN', 'workspace_file.temp_cleanup_failed', {
        ...buildPathHint(relPath),
        os_code: String(error?.code || ''),
      });
    }
  },

  async _createTemp(root, parent, target, mode, lease) {
    for (let attempt = 0; attempt < TEMP_CREATE_ATTEMPTS; attempt += 1) {
      const suffix = crypto.randomBytes(8).toString('hex');
      const tempPath = this._path.join(
        parent.realPath,
        `.${this._path.basename(target.realPath)}.jenny-vfs-${process.pid}-${suffix}`
      );
      let handle = null;
      try {
        await this._revalidateParent(root, parent, lease);
        handle = await this._step(lease, () => this._fs.open(tempPath, 'wx', mode));
        const stats = await this._step(lease, () => handle.stat());
        const currentRealPath = await this._step(lease, () => this._fs.realpath(tempPath));
        const currentStats = await this._step(lease, () => this._fs.stat(currentRealPath));
        if (!this._isInside(root.realPath, currentRealPath)
          || !this._samePath(currentRealPath, tempPath)
          || !sameFileIdentity(stats, currentStats)) {
          throw workspaceFsError(
            VERSIONED_WORKSPACE_FILE_ERROR_CODES.PATH_OUTSIDE_ROOT,
            'Temporary file identity escaped the workspace.',
            buildPathHint(target.requestedPath)
          );
        }
        await this._revalidateParent(root, parent, lease);
        return { path: tempPath, handle, stats };
      } catch (error) {
        const ownsTemp = Boolean(handle);
        if (handle) await handle.close().catch(() => markResourceCleanupUncertain());
        // `wx` can fail because another process already owns this random name.
        // Never unlink a path unless this attempt successfully created it.
        if (ownsTemp) await this._cleanupTemp(tempPath, target.requestedPath);
        if (!ownsTemp && error?.code === 'EEXIST') continue;
        if (this._structured(error)) throw error;
        throw this._ioError('create_temp', target.requestedPath, error);
      }
    }
    throw this._ioError('create_temp', target.requestedPath, { code: 'EEXIST' });
  },

  async _writeAndCloseTemp(temp, bytes, mode, target, lease) {
    let operationError = null;
    try {
      await this._step(lease, () => temp.handle.writeFile(bytes));
      await this._step(lease, () => temp.handle.chmod(mode));
      await this._step(lease, () => temp.handle.sync());
      const stats = await this._step(lease, () => temp.handle.stat());
      if (stats.size !== bytes.length) {
        throw this._ioError('write_temp', target.requestedPath, { code: 'SHORT_WRITE' });
      }
      temp.stats = stats;
    } catch (error) {
      operationError = this._structured(error)
        ? error
        : this._ioError('write_temp', target.requestedPath, error);
    }
    let closeError = null;
    try {
      await temp.handle.close();
    } catch (error) {
      closeError = markResourceCleanupUncertain(error);
    }
    temp.handle = null;
    if (operationError) throw operationError;
    if (closeError) throw this._ioError('close_temp', target.requestedPath, closeError);
    this._assertCurrent(lease);
  },

  async _revalidateTemp(root, temp, target, lease) {
    let currentRealPath;
    let currentStats;
    try {
      currentRealPath = await this._step(lease, () => this._fs.realpath(temp.path));
      currentStats = await this._step(lease, () => this._fs.stat(currentRealPath));
    } catch (error) {
      if (this._structured(error)) throw error;
      throw this._ioError('revalidate_temp', target.requestedPath, error);
    }
    if (!this._isInside(root.realPath, currentRealPath)
      || !this._samePath(currentRealPath, temp.path)
      || !sameFileIdentity(temp.stats, currentStats)) {
      throw workspaceFsError(
        VERSIONED_WORKSPACE_FILE_ERROR_CODES.PATH_OUTSIDE_ROOT,
        'Temporary file identity changed before replacement.',
        buildPathHint(target.requestedPath)
      );
    }
  },

  async _syncParent(parent, target, lease) {
    try {
      await this._step(lease, () => parent.handle.sync());
    } catch (error) {
      if (this._structured(error)) throw error;
      this._assertCurrent(lease);
      const osCode = String(error?.code || '');
      if (PARENT_SYNC_UNSUPPORTED.has(osCode)
        || (this._platform === 'win32' && WINDOWS_PARENT_SYNC_UNSUPPORTED.has(osCode))) {
        this._log('DEBUG', 'workspace_file.parent_sync_unsupported', {
          ...buildPathHint(target.requestedPath),
          os_code: osCode,
        });
        return;
      }
      this._log('WARN', 'workspace_file.parent_sync_failed', {
        ...buildPathHint(target.requestedPath),
        os_code: osCode,
        bytes_replaced: true,
      });
      throw workspaceFsError(
        VERSIONED_WORKSPACE_FILE_ERROR_CODES.IO_FAILED,
        'File contents were replaced, but durable storage could not be confirmed.',
        {
          ...buildPathHint(target.requestedPath),
          operation: 'sync_parent',
          os_code: osCode,
          bytes_replaced: true,
          durability_uncertain: true,
        }
      );
    }
  },
};

module.exports = { tempWriteMethods };
