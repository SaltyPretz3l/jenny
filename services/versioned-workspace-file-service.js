'use strict';
/*
 * Generation-pinned, optimistic-concurrency text-file access for the main
 * process. This service is deliberately standalone: the root coordinator is
 * injected and no renderer, preload, IPC, or sidecar module is imported.
 */
const fsPromises = require('node:fs/promises');
const nodePath = require('node:path');

const { WORKSPACE_FS_ERROR_CODES, workspaceFsError } = require('./workspace-ide-errors');
const {
  DEFAULT_MAX_IMAGE_BYTES,
  buildImageMetadata,
  createFileVersion,
  getMatchingImageDescriptor, hasUnpairedSurrogate, imageBytesMatchDescriptor,
} = require('./versioned-workspace-file-bytes');
const { UTF8_BOM, decodeWorkspaceText } = require('./versioned-workspace-file-encoding');
const { createVersionedWorkspaceFileResources, markResourceCleanupUncertain } = require('./versioned-workspace-file-resources');
const {
  DEFAULT_MAX_DOCUMENT_BYTES,
  readDocument,
  writeDocument,
} = require('./versioned-workspace-file-documents');
const { buildPathHint, replaceFileBytes } = require('./versioned-workspace-file-replace');
const { installPrototypeMethods } = require('./shared/install-prototype-methods');
const { stableReadMethods } = require('./versioned-workspace-file-stable-reads');
const { targetMethods } = require('./versioned-workspace-file-targets');
const { tempWriteMethods } = require('./versioned-workspace-file-temp-write');

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_PENDING_WRITES = 256;

const VERSIONED_WORKSPACE_FILE_ERROR_CODES = Object.freeze({
  ROOT_TRANSITIONING: WORKSPACE_FS_ERROR_CODES.ROOT_TRANSITIONING,
  ROOT_MISSING: WORKSPACE_FS_ERROR_CODES.ROOT_MISSING,
  STALE_GENERATION: WORKSPACE_FS_ERROR_CODES.STALE_GENERATION,
  PATH_INVALID: WORKSPACE_FS_ERROR_CODES.PATH_INVALID,
  PATH_OUTSIDE_ROOT: WORKSPACE_FS_ERROR_CODES.PATH_OUTSIDE_ROOT,
  NOT_FOUND: WORKSPACE_FS_ERROR_CODES.NOT_FOUND,
  NOT_A_FILE: WORKSPACE_FS_ERROR_CODES.NOT_A_FILE,
  INVALID_UTF8: WORKSPACE_FS_ERROR_CODES.UNSUPPORTED_ENCODING,
  IMAGE_TOO_LARGE: WORKSPACE_FS_ERROR_CODES.IMAGE_TOO_LARGE,
  IMAGE_UNSUPPORTED: WORKSPACE_FS_ERROR_CODES.IMAGE_UNSUPPORTED,
  DOCUMENT_UNSUPPORTED: WORKSPACE_FS_ERROR_CODES.DOCUMENT_UNSUPPORTED,
  DOCUMENT_TOO_LARGE: WORKSPACE_FS_ERROR_CODES.DOCUMENT_TOO_LARGE,
  TOO_LARGE: WORKSPACE_FS_ERROR_CODES.TOO_LARGE,
  WRITE_CONFLICT: WORKSPACE_FS_ERROR_CODES.WRITE_CONFLICT,
  ATOMIC_WRITE_FAILED: WORKSPACE_FS_ERROR_CODES.ATOMIC_WRITE_FAILED,
  IO_FAILED: WORKSPACE_FS_ERROR_CODES.IO_FAILED,
  WRITE_QUEUE_FULL: WORKSPACE_FS_ERROR_CODES.WRITE_QUEUE_FULL,
  CONTENT_INVALID: WORKSPACE_FS_ERROR_CODES.UNSUPPORTED_ENCODING,
});

class VersionedWorkspaceFileService {
  constructor({
    rootContext,
    fs = fsPromises,
    path = nodePath,
    platform = process.platform,
    logger = null,
    hooks = null,
    writeObserver = null,
    maxReadBytes = DEFAULT_MAX_BYTES,
    maxImageBytes = DEFAULT_MAX_IMAGE_BYTES,
    maxDocumentBytes = DEFAULT_MAX_DOCUMENT_BYTES,
    maxWriteBytes = DEFAULT_MAX_BYTES,
    maxPendingWrites = DEFAULT_MAX_PENDING_WRITES,
    resourceAdmissionProvider = null,
  } = {}) {
    if (!rootContext
      || typeof rootContext.captureContext !== 'function'
      || typeof rootContext.acquireOperation !== 'function'
      || typeof rootContext.isCurrent !== 'function') {
      throw new TypeError('VersionedWorkspaceFileService requires a root-context coordinator');
    }
    this._rootContext = rootContext;
    this._fs = fs;
    this._path = path;
    this._platform = String(platform || process.platform);
    this._logger = typeof logger === 'function' ? logger : null;
    this._hooks = hooks && typeof hooks === 'object' ? hooks : {};
    this._writeObserver = writeObserver && typeof writeObserver === 'object' ? writeObserver : null;
    this._maxReadBytes = this._positiveInteger(maxReadBytes, 'maxReadBytes');
    this._maxImageBytes = this._positiveInteger(maxImageBytes, 'maxImageBytes');
    this._maxDocumentBytes = Number.isSafeInteger(maxDocumentBytes) && maxDocumentBytes > 0
      ? maxDocumentBytes
      : DEFAULT_MAX_DOCUMENT_BYTES;
    this._maxWriteBytes = this._positiveInteger(maxWriteBytes, 'maxWriteBytes');
    this._maxPendingWrites = this._positiveInteger(maxPendingWrites, 'maxPendingWrites');
    this._resources = createVersionedWorkspaceFileResources({ resourceAdmissionProvider, pathImpl: path });
    this._pathWriteTails = new Map();
    this._pendingWrites = 0;
  }

  _positiveInteger(value, name) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new TypeError(`${name} must be a positive safe integer`);
    }
    return value;
  }

  _log(level, event, details = {}) {
    if (!this._logger) return;
    try {
      this._logger(level, event, details);
    } catch (_error) {
      /* diagnostics never break file integrity */
    }
  }

  _structured(error) {
    return Boolean(error && (
      String(error.error_code || '').startsWith('CMP-')
      || String(error.code || '').startsWith('CMP-')
    ));
  }

  _ioError(operation, relPath, error, code = VERSIONED_WORKSPACE_FILE_ERROR_CODES.IO_FAILED) {
    return workspaceFsError(
      code,
      code === VERSIONED_WORKSPACE_FILE_ERROR_CODES.ATOMIC_WRITE_FAILED
        ? 'The file could not be replaced atomically; the original was left intact.'
        : 'The workspace file operation failed safely.',
      {
        ...buildPathHint(relPath),
        operation,
        os_code: String(error?.code || ''),
      }
    );
  }

  _rootError(reason = 'root_transitioning') {
    return workspaceFsError(
      VERSIONED_WORKSPACE_FILE_ERROR_CODES.ROOT_TRANSITIONING,
      'The workspace root is changing; retry after the transition completes.',
      { reason: String(reason || 'root_transitioning') }
    );
  }

  _captureContext(expectedGeneration = null) {
    let context;
    try {
      context = this._rootContext.captureContext();
    } catch (_error) {
      throw this._rootError('context_unavailable');
    }
    if (context?.phase !== 'ready') throw this._rootError('root_transitioning');
    if (context?.rootId === null && !String(context.rootPath || '')) {
      throw workspaceFsError(
        VERSIONED_WORKSPACE_FILE_ERROR_CODES.ROOT_MISSING,
        'No workspace root is configured; choose a workspace folder first.'
      );
    }
    if (!context
      || !this._path.isAbsolute(String(context.rootPath || ''))
      || !String(context.rootId || '')
      || !Number.isSafeInteger(context.generation)) {
      throw this._rootError('context_invalid');
    }
    if (expectedGeneration !== null && context.generation !== expectedGeneration) {
      throw workspaceFsError(
        VERSIONED_WORKSPACE_FILE_ERROR_CODES.STALE_GENERATION,
        'The editor belongs to an older workspace generation; reload the file before saving.',
        { expected_generation: expectedGeneration, current_generation: context.generation }
      );
    }
    return context;
  }

  _sameContext(left, right) {
    return Boolean(left && right
      && left.rootId === right.rootId
      && left.generation === right.generation
      && left.phase === 'ready'
      && right.phase === 'ready');
  }

  async _acquireLease(kind, capturedContext) {
    let lease;
    try {
      lease = await this._rootContext.acquireOperation({
        kind,
        cancellable: kind === 'read',
      });
    } catch (_error) {
      throw this._rootError('lease_unavailable');
    }
    if (!lease || lease.acquired !== true) {
      throw this._rootError(lease?.code || 'root_transitioning');
    }
    if (typeof lease.release !== 'function'
      || typeof lease.isCurrent !== 'function'
      || !this._sameContext(capturedContext, lease.context)) {
      try { lease.release?.(); } catch (_error) { /* best effort */ }
      throw this._rootError('lease_invalid');
    }
    try {
      this._assertCurrent(lease);
    } catch (error) {
      try { lease.release(); } catch (_error) { /* best effort */ }
      throw error;
    }
    return lease;
  }

  async _withResourceLease(kind, relPath, capturedContext, operation) {
    const rootLease = await this._acquireLease(kind, capturedContext);
    return this._resources.run({ relPath, capturedContext, rootLease }, () => operation(rootLease));
  }

  _assertCurrent(lease) {
    let current;
    try {
      current = lease?.acquired === true
        && lease.signal?.aborted !== true
        && lease.isCurrent() === true;
    } catch (_error) {
      current = false;
    }
    if (!current) throw this._rootError(lease?.signal?.aborted ? 'operation_cancelled' : 'root_changed');
  }

  async _step(lease, operation) {
    this._assertCurrent(lease);
    const result = await operation();
    this._assertCurrent(lease);
    return result;
  }

  async _openCancellableHandle(lease, operation) {
    this._assertCurrent(lease);
    const handle = await operation();
    try {
      this._assertCurrent(lease);
      return handle;
    } catch (error) {
      try {
        await handle.close();
      } catch (closeError) {
        markResourceCleanupUncertain();
        this._log('WARN', 'workspace_file.cancelled_handle_close_failed', {
          os_code: String(closeError?.code || ''),
        });
      }
      throw error;
    }
  }

  async _runHook(name, payload, lease) {
    const hook = this._hooks[name];
    if (typeof hook !== 'function') return;
    this._assertCurrent(lease);
    await hook(payload);
    this._assertCurrent(lease);
  }

  _metadata(state, context, includeContent = false) {
    const metadata = {
      path: state.displayPath,
      pathKey: state.pathKey,
      requestedPath: state.requestedPath,
      requestedPathKey: this._pathKey(state.requestedPath),
      size: state.bytes.length,
      mtimeMs: state.stats.mtimeMs,
      eol: state.eol,
      rootId: context.rootId,
      generation: context.generation,
      fileVersion: state.fileVersion,
      encoding: state.encoding,
      editable: state.editable,
      truncated: state.truncated === true,
    };
    if (includeContent) metadata.content = state.content;
    return metadata;
  }

  _imageDescriptor(relPath, canonicalPath = null) {
    const descriptor = getMatchingImageDescriptor(relPath, canonicalPath ?? relPath);
    if (!descriptor) {
      throw workspaceFsError(
        VERSIONED_WORKSPACE_FILE_ERROR_CODES.IMAGE_UNSUPPORTED,
        'Only supported workspace image files can be opened as images.',
        buildPathHint(relPath)
      );
    }
    return descriptor;
  }

  _previewReadLimit(payload, intent) {
    if (intent !== 'preview' || payload.maxBytes === undefined) return this._maxReadBytes;
    if (!Number.isSafeInteger(payload.maxBytes) || payload.maxBytes <= 0) {
      throw workspaceFsError(
        VERSIONED_WORKSPACE_FILE_ERROR_CODES.PATH_INVALID,
        'Preview byte limit must be a positive safe integer.'
      );
    }
    return Math.min(payload.maxBytes, this._maxReadBytes);
  }

  _validateWritePayload(payload) {
    const relPath = this._normalizeRelPath(payload?.path);
    if (typeof payload?.content !== 'string'
      || hasUnpairedSurrogate(payload.content)
      || payload.content.startsWith('\ufeff')) {
      throw workspaceFsError(
        VERSIONED_WORKSPACE_FILE_ERROR_CODES.CONTENT_INVALID,
        'Editor content must be well-formed Unicode without an embedded leading BOM.',
        buildPathHint(relPath)
      );
    }
    if (!Number.isSafeInteger(payload.expectedGeneration) || payload.expectedGeneration < 0) {
      throw workspaceFsError(
        VERSIONED_WORKSPACE_FILE_ERROR_CODES.STALE_GENERATION,
        'A valid workspace generation is required before saving.'
      );
    }
    if (typeof payload.expectedFileVersion !== 'string'
      || !payload.expectedFileVersion
      || payload.expectedFileVersion.length > 256) {
      throw workspaceFsError(
        VERSIONED_WORKSPACE_FILE_ERROR_CODES.WRITE_CONFLICT,
        'A valid file version is required before saving.',
        buildPathHint(relPath)
      );
    }
    const bodyBytes = Buffer.from(payload.content, 'utf8');
    if (bodyBytes.length > this._maxWriteBytes) {
      throw workspaceFsError(
        VERSIONED_WORKSPACE_FILE_ERROR_CODES.TOO_LARGE,
        'Editor content exceeds the write limit.',
        { ...buildPathHint(relPath), size: bodyBytes.length, max_bytes: this._maxWriteBytes }
      );
    }
    return { relPath, bodyBytes };
  }

  async _withPathLock(key, lease, hookPayload, operation) {
    if (this._pendingWrites >= this._maxPendingWrites) {
      throw workspaceFsError(
        VERSIONED_WORKSPACE_FILE_ERROR_CODES.WRITE_QUEUE_FULL,
        'Too many workspace file writes are pending; retry shortly.'
      );
    }
    const previous = this._pathWriteTails.get(key) || Promise.resolve();
    let releaseTail;
    const tail = new Promise((resolve) => { releaseTail = resolve; });
    this._pathWriteTails.set(key, tail);
    this._pendingWrites += 1;
    try {
      await this._runHook('afterWriteQueued', hookPayload, lease);
      await previous;
      this._assertCurrent(lease);
      return await operation();
    } finally {
      releaseTail();
      this._pendingWrites -= 1;
      if (this._pathWriteTails.get(key) === tail) this._pathWriteTails.delete(key);
    }
  }

  _observeWrite(method, ...args) {
    try {
      return typeof this._writeObserver?.[method] === 'function'
        ? this._writeObserver[method](...args)
        : null;
    } catch (error) {
      this._log('WARN', 'workspace_file.write_observer_failed', {
        method: String(method || '').slice(0, 32),
        code: String(error?.code || '').slice(0, 64),
      });
      return null;
    }
  }

  async readText(payload = {}) {
    const relPath = this._normalizeRelPath(payload.path);
    const intent = payload.intent === 'preview' ? 'preview' : 'edit';
    const maxBytes = this._previewReadLimit(payload, intent);
    const capturedContext = this._captureContext();
    try {
      return await this._withResourceLease('read', relPath, capturedContext, async (lease) => {
        const root = await this._prepareRoot(lease);
        const target = await this._resolveTarget(root, relPath, lease);
        const state = await this._openStableText(root, target, lease, 'read', intent, maxBytes);
        this._assertCurrent(lease);
        return this._metadata(state, lease.context, true);
      });
    } catch (error) {
      if (this._structured(error)) throw error;
      throw this._ioError('read_text', relPath, error);
    }
  }

  async readImage(payload = {}) {
    const relPath = this._normalizeRelPath(payload.path);
    this._imageDescriptor(relPath);
    const capturedContext = this._captureContext();
    try {
      return await this._withResourceLease('read', relPath, capturedContext, async (lease) => {
        const root = await this._prepareRoot(lease);
        const target = await this._resolveTarget(root, relPath, lease);
        const descriptor = this._imageDescriptor(relPath, target.displayPath);
        const state = await this._openStableBytes(root, target, lease, 'read-image', {
          maxBytes: this._maxImageBytes,
          tooLargeCode: VERSIONED_WORKSPACE_FILE_ERROR_CODES.IMAGE_TOO_LARGE,
          tooLargeMessage: 'Image is too large to preview.',
        });
        if (!imageBytesMatchDescriptor(state.bytes, descriptor)) {
          throw workspaceFsError(
            VERSIONED_WORKSPACE_FILE_ERROR_CODES.IMAGE_UNSUPPORTED,
            'Only supported workspace image files can be opened as images.',
            buildPathHint(relPath));
        }
        this._assertCurrent(lease);
        return buildImageMetadata(
          state, lease.context, this._pathKey(state.requestedPath), descriptor
        );
      });
    } catch (error) {
      if (this._structured(error)) throw error;
      throw this._ioError('read_image', relPath, error);
    }
  }

  async readDocument(payload = {}) {
    return readDocument(this, payload);
  }

  async writeText(payload = {}) {
    const { relPath, bodyBytes } = this._validateWritePayload(payload);
    const capturedContext = this._captureContext(payload.expectedGeneration);
    try {
      return await this._withResourceLease('mutation', relPath, capturedContext, async (lease) => {
        const root = await this._prepareRoot(lease);
        const initialTarget = await this._resolveTarget(root, relPath, lease);
        const lockKey = `${lease.context.rootId}:${lease.context.generation}:${initialTarget.pathKey}`;
        return await this._withPathLock(lockKey, lease, {
          operationId: lease.operationId,
          path: initialTarget.displayPath,
        }, async () => {
        const target = await this._resolveTarget(root, relPath, lease);
        if (target.pathKey !== initialTarget.pathKey) {
          throw workspaceFsError(
            VERSIONED_WORKSPACE_FILE_ERROR_CODES.WRITE_CONFLICT,
            'The file path identity changed before saving.',
            buildPathHint(relPath)
          );
        }
        const current = await this._openStableText(root, target, lease, 'write-current');
        if (current.fileVersion !== payload.expectedFileVersion) {
          throw workspaceFsError(
            VERSIONED_WORKSPACE_FILE_ERROR_CODES.WRITE_CONFLICT,
            'File changed on disk since it was loaded.',
            {
              ...buildPathHint(relPath),
              current_file_version: current.fileVersion,
            }
          );
        }
        const bytes = current.encoding === 'utf-8-bom'
          ? Buffer.concat([UTF8_BOM, bodyBytes])
          : bodyBytes;
        if (bytes.length > this._maxWriteBytes) {
          throw workspaceFsError(
            VERSIONED_WORKSPACE_FILE_ERROR_CODES.TOO_LARGE,
            'Editor content exceeds the write limit.',
            { ...buildPathHint(relPath), size: bytes.length, max_bytes: this._maxWriteBytes }
          );
        }
        if (bytes.equals(current.bytes)) return this._metadata(current, lease.context);

        const landed = await replaceFileBytes(this, {
          root,
          target,
          relPath,
          current,
          bytes,
          lease,
          buildLanded: (snapshot, bytes) => ({
            ...snapshot,
            bytes,
            fileVersion: createFileVersion(snapshot.stats, bytes),
            ...decodeWorkspaceText(bytes, { details: buildPathHint(relPath) }),
          }),
        });
        return this._metadata(landed, lease.context);
        });
      });
    } catch (error) {
      if (this._structured(error)) throw error;
      throw this._ioError('write_text', relPath, error);
    }
  }

  async writeDocument(payload = {}) {
    return writeDocument(this, payload);
  }
}
installPrototypeMethods(VersionedWorkspaceFileService.prototype, targetMethods, stableReadMethods, tempWriteMethods);
module.exports = {
  DEFAULT_MAX_DOCUMENT_BYTES,
  DEFAULT_MAX_IMAGE_BYTES,
  VERSIONED_WORKSPACE_FILE_ERROR_CODES,
  VersionedWorkspaceFileService,
};
