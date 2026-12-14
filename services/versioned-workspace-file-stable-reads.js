/* services/versioned-workspace-file-stable-reads.js - stable, lease-bound byte and text reads of
 * VersionedWorkspaceFileService (bounded handle reads, open-read-revalidate-close), extracted for
 * the file-size ceiling. Installed on the service prototype (installPrototypeMethods) so the class
 * surface and test stubs stay unchanged. */
'use strict';

const {
  WORKSPACE_FS_ERROR_CODES: VERSIONED_WORKSPACE_FILE_ERROR_CODES,
  workspaceFsError,
} = require('./workspace-ide-errors');
const {
  StableFileReadError,
  createFileVersion,
  readStableFileBytes,
} = require('./versioned-workspace-file-bytes');
const { decodeWorkspaceText } = require('./versioned-workspace-file-encoding');
const { assertAdmittedResourceTarget, markResourceCleanupUncertain } = require('./versioned-workspace-file-resources');
const { buildPathHint } = require('./versioned-workspace-file-replace');

const stableReadMethods = {
  async _readHandleBounded(handle, initialStats, relPath, lease, {
    maxBytes = this._maxReadBytes,
    tooLargeCode = VERSIONED_WORKSPACE_FILE_ERROR_CODES.TOO_LARGE,
    tooLargeMessage = 'File is too large to open in the editor.',
  } = {}) {
    try {
      return await readStableFileBytes({
        initialStats,
        maxBytes,
        readAt: (chunk, offset) => this._step(
          lease,
          () => handle.read(chunk, 0, chunk.length, offset)
        ),
        statAfter: () => this._step(lease, () => handle.stat()),
      });
    } catch (error) {
      if (!(error instanceof StableFileReadError)) throw error;
      if (error.reason === 'not_regular_file') {
        throw workspaceFsError(
          VERSIONED_WORKSPACE_FILE_ERROR_CODES.NOT_A_FILE,
          'Path is not a regular file.',
          buildPathHint(relPath)
        );
      }
      if (error.reason === 'too_large') {
        throw workspaceFsError(
          tooLargeCode,
          tooLargeMessage,
          {
            ...buildPathHint(relPath),
            size: error.details.size,
            max_bytes: error.details.maxBytes,
          }
        );
      }
      throw workspaceFsError(
        VERSIONED_WORKSPACE_FILE_ERROR_CODES.WRITE_CONFLICT,
        'The file changed while it was being read.',
        buildPathHint(relPath)
      );
    }
  },

  async _openStableBytes(root, target, lease, stage, readOptions = {}) {
    let handle = null;
    let state = null;
    let operationError = null;
    try {
      if (stage !== 'write-result') assertAdmittedResourceTarget(target.realPath);
      handle = await this._openCancellableHandle(lease, () => this._fs.open(target.realPath, 'r'));
      await this._runHook('afterTargetOpen', {
        operationId: lease.operationId,
        stage,
        path: target.displayPath,
      }, lease);
      const initialStats = await this._step(lease, () => handle.stat());
      if (stage !== 'write-result') assertAdmittedResourceTarget(target.realPath);
      await this._revalidateTarget(root, target, initialStats, lease);
      const read = readOptions.statsOnly === true
        ? { stats: initialStats }
        : await this._readHandleBounded(
          handle, initialStats, target.requestedPath, lease, readOptions
        );
      await this._revalidateTarget(root, target, read.stats, lease);
      state = readOptions.statsOnly === true
        ? { ...target, stats: read.stats }
        : { ...target, ...read, fileVersion: createFileVersion(read.stats, read.bytes) };
    } catch (error) {
      if (this._structured(error)) {
        operationError = error;
      } else if (error?.code === 'ENOENT') {
        operationError = workspaceFsError(
          VERSIONED_WORKSPACE_FILE_ERROR_CODES.NOT_FOUND,
          'File not found in the workspace.',
          buildPathHint(target.requestedPath)
        );
      } else {
        operationError = this._ioError('read', target.requestedPath, error);
      }
    }
    let closeError = null;
    if (handle) {
      try {
        await handle.close();
      } catch (error) {
        closeError = markResourceCleanupUncertain(error);
      }
    }
    if (operationError) throw operationError;
    if (closeError) throw this._ioError('close', target.requestedPath, closeError);
    this._assertCurrent(lease);
    return state;
  },

  async _openStableText(root, target, lease, stage, intent = 'edit', maxBytes = this._maxReadBytes) {
    const state = await this._openStableBytes(root, target, lease, stage, { maxBytes });
    return {
      ...state,
      ...decodeWorkspaceText(state.bytes, {
        intent,
        details: buildPathHint(target.requestedPath),
      }),
    };
  },
};

module.exports = { stableReadMethods };
