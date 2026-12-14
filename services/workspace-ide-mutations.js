/* services/workspace-ide-mutations.js - write/create/rename/delete methods of
 * WorkspaceIdeService, extracted for the file-size ceiling. Installed on the service prototype
 * (installPrototypeMethods) so the class surface and test stubs stay unchanged; every method
 * keeps resolving its leaf through the service's pinned-root operation and revalidates it
 * before mutating. */

'use strict';

const crypto = require('crypto');

const { WORKSPACE_FS_ERROR_CODES, workspaceFsError } = require('./workspace-ide-errors');
const { buildPathLogHint } = require('./workspace-ide-path-guard');
const { sameFileIdentity } = require('./workspace-root-operation');
const { replaceLeafAtomically } = require('./workspace-ide-recovery-io');

const mutationMethods = {
  async writeFile(payload = {}) {
    return this._withRootOperation('mutation', payload, null, async (operation) => {
      const relPath = this._normalizeRelPath(payload.path); const root = operation.root;
      const target = await this._rootOperations.resolveLeaf(root, relPath, operation, {
        createParents: true,
        allowMissing: true,
      }); // Creating (not saving-over) validates strictly: legacy names stay savable.
      if (!target.stats) this._normalizeRelPath(payload.path, { strictName: true });
      const content = String(payload.content ?? '');
      const expectedMtimeMs = Number(payload.expectedMtimeMs);
      const assertExpectedMtime = (stats) => {
        if (Number.isFinite(expectedMtimeMs)
          && expectedMtimeMs > 0
          && stats
          && stats.mtimeMs !== expectedMtimeMs) {
          throw workspaceFsError(
            WORKSPACE_FS_ERROR_CODES.WRITE_CONFLICT,
            'File changed on disk since it was last loaded.',
            { ...buildPathLogHint(relPath), currentMtimeMs: stats.mtimeMs }
          );
        }
      };
      assertExpectedMtime(target.stats);
      await this._rootOperations.runHook('beforeLeafMutation', {
        kind: 'writeFile', operation, root, target,
      }, operation);
      const current = await this._rootOperations.revalidateLeaf(root, target, operation);
      if (!target.lexicalStats && current.exists) {
        throw workspaceFsError(
          WORKSPACE_FS_ERROR_CODES.WRITE_CONFLICT,
          'A file appeared at the target path before it could be saved.',
          buildPathLogHint(relPath)
        );
      }
      assertExpectedMtime(current.currentStats || target.stats);

      const stats = await replaceLeafAtomically({
        fs: this._fs, path: this._path, rootOperations: this._rootOperations, operation, root, target,
        data: content, encoding: 'utf8',
        beforeReplace: (beforeReplace) => {
          if (!target.lexicalStats && beforeReplace.exists) {
            throw workspaceFsError(
              WORKSPACE_FS_ERROR_CODES.WRITE_CONFLICT,
              'A file appeared at the target path before it could be saved.',
              buildPathLogHint(relPath)
            );
          }
          assertExpectedMtime(beforeReplace.currentStats || target.stats);
        },
      });
      this._recordRecentWrite(target.operationPath, stats);
      this._log('INFO', 'workspace_fs.write', {
        ...buildPathLogHint(relPath),
        size: stats.size,
      });
      return { path: relPath, size: stats.size, mtimeMs: stats.mtimeMs };
    });
  },

  async _createLeaf(payload, { kind, create }) {
    return this._withRootOperation('mutation', payload, null, async (operation) => {
      const relPath = this._normalizeRelPath(payload.path, { strictName: true });
      const root = operation.root;
      const target = await this._rootOperations.resolveLeaf(root, relPath, operation, {
        createParents: true,
        allowMissing: true,
      });
      if (target.stats) throw this._existsError(relPath);
      await this._rootOperations.runHook('beforeLeafMutation', {
        kind: kind === 'file' ? 'createFile' : 'createDirectory', operation, root, target,
      }, operation);
      const current = await this._rootOperations.revalidateLeaf(root, target, operation);
      if (current.exists) throw this._existsError(relPath);
      try {
        await create(target.operationPath);
      } catch (error) {
        if (error?.code === 'EEXIST') throw this._existsError(relPath);
        throw error;
      }
      this._rootOperations.assertCurrent(operation);
      await this._rootOperations.revalidateRoot(root, operation);
      await this._rootOperations.revalidateParent(root, target.parent, operation);
      let stats = null;
      if (kind === 'file') {
        stats = await this._fs.stat(target.operationPath);
        this._rootOperations.assertCurrent(operation);
        this._recordRecentWrite(target.operationPath, stats);
      }
      this._log('INFO', `workspace_fs.create_${kind}`, buildPathLogHint(relPath));
      return kind === 'file'
        ? { path: relPath, kind, size: stats.size, mtimeMs: stats.mtimeMs }
        : { path: relPath, kind };
    });
  },

  async createFile(payload = {}) {
    return this._createLeaf(payload, {
      kind: 'file',
      create: (targetPath) => this._fs.writeFile(targetPath, '', { encoding: 'utf8', flag: 'wx' }),
    });
  },

  async createDirectory(payload = {}) {
    return this._createLeaf(payload, {
      kind: 'directory',
      create: (targetPath) => this._fs.mkdir(targetPath),
    });
  },

  async rename(payload = {}) {
    return this._withRootOperation('mutation', payload, null, async (operation) => {
      const from = this._normalizeRelPath(payload.from);
      const to = this._normalizeRelPath(payload.to, { strictName: true, relocationFrom: from });
      const root = operation.root;
      const source = await this._rootOperations.resolveLeaf(root, from, operation, {
        preserveLeaf: true,
      });
      const target = await this._rootOperations.resolveLeaf(root, to, operation, {
        createParents: true,
        allowMissing: true,
      });
      const sameIdentity = from !== to
        && from.toLowerCase() === to.toLowerCase()
        && Boolean(source.lexicalStats?.dev)
        && Boolean(source.lexicalStats?.ino)
        && sameFileIdentity(source.lexicalStats, target.lexicalStats);
      if (target.stats && !sameIdentity) throw this._existsError(to);
      await this._rootOperations.runHook('beforeLeafMutation', {
        kind: 'rename', operation, root, source, target,
      }, operation);
      await this._rootOperations.revalidateLeaf(root, source, operation);
      const targetCurrent = await this._rootOperations.revalidateLeaf(root, target, operation);
      if (targetCurrent.exists && !sameIdentity) throw this._existsError(to);
      if (sameIdentity) {
        let tempPath;
        while (!tempPath) {
          const candidate = this._path.join(target.parent.realPath,
            `.${this._path.basename(target.lexicalPath).slice(0, 180)}.tmp-rename-${process.pid}-${crypto.randomBytes(8).toString('hex')}`);
          try {
            await this._fs.lstat(candidate);
          } catch (error) {
            if (error?.code !== 'ENOENT') throw error;
            tempPath = candidate;
          }
        }
        await this._fs.rename(source.operationPath, tempPath);
        try {
          await this._rootOperations.revalidateParent(root, target.parent, operation);
          await this._fs.rename(tempPath, target.lexicalPath);
        } catch (error) {
          await this._fs.rename(tempPath, source.operationPath).catch(() => {});
          throw error;
        }
      } else {
        await this._fs.rename(source.operationPath, target.operationPath);
      }
      this._rootOperations.assertCurrent(operation);
      await this._rootOperations.revalidateRoot(root, operation);
      await this._rootOperations.revalidateParent(root, target.parent, operation);
      this._log('INFO', 'workspace_fs.rename', {
        from: buildPathLogHint(from),
        to: buildPathLogHint(to),
      });
      return {
        from,
        to,
        kind: source.stats.isDirectory() ? 'directory' : 'file',
      };
    });
  },

  async delete(payload = {}) {
    return this._withRootOperation('mutation', payload, null, async (operation) => {
      const relPath = this._normalizeRelPath(payload.path);
      const root = operation.root;
      const target = await this._rootOperations.resolveLeaf(root, relPath, operation, {
        preserveLeaf: true,
      });
      const stats = target.stats;
      if (!this._trashItemImpl) {
        throw workspaceFsError(
          WORKSPACE_FS_ERROR_CODES.TRASH_FAILED,
          "Delete is unavailable in this shell mode — the OS recycle bin isn't reachable. Delete the item from your file manager instead.",
          buildPathLogHint(relPath)
        );
      }
      await this._rootOperations.runHook('beforeLeafMutation', {
        kind: 'delete', operation, root, target,
      }, operation);
      await this._rootOperations.revalidateLeaf(root, target, operation);
      try {
        await this._trashItemImpl(target.operationPath);
      } catch (error) {
        throw workspaceFsError(
          WORKSPACE_FS_ERROR_CODES.TRASH_FAILED,
          "The item couldn't be moved to the recycle bin. Delete it from your file manager instead.",
          { ...buildPathLogHint(relPath), message: String(error?.message || error || '') }
        );
      }
      this._rootOperations.assertCurrent(operation);
      this._log('INFO', 'workspace_fs.delete', {
        ...buildPathLogHint(relPath),
        kind: stats.isDirectory() ? 'directory' : 'file',
      });
      return { path: relPath, trashed: true, kind: stats.isDirectory() ? 'directory' : 'file' };
    });
  },
};

module.exports = { mutationMethods };
