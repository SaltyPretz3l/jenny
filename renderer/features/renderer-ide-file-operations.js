/* renderer/features/renderer-ide-file-operations.js
 *
 * Single owner for renderer text-file operation ordering and document identity.
 * Every bridge result is checked against the open intent, controller epoch,
 * canonical path key, workspace root/generation, document id, and edit version
 * before a caller may mutate editor state. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeFileOperations = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const MAX_DOCUMENT_BYTES = 32 * 1024 * 1024;
  const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
  const MAX_PREVIEW_PATH_REVISIONS = 512;
  // Never a real file version (main issues vf2_*): a write sent with it always conflicts.
  const CONFLICT_PIN_VERSION = 'conflict-pinned';
  const DOCUMENT_FORMAT_BY_EXTENSION = Object.freeze({ docx: 'docx', pdf: 'pdf' });
  const DOCUMENT_MIME_BY_FORMAT = Object.freeze({
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    pdf: 'application/pdf',
  });
  const IMAGE_MIME_BY_EXTENSION = Object.freeze({
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
    webp: 'image/webp', svg: 'image/svg+xml', ico: 'image/x-icon', bmp: 'image/bmp',
  });

  // No trim: a leading or trailing space is part of the name, and trimming it
  // opened (and saved over) the sibling without the space.
  function normalizePath(value) {
    const raw = String(value || '');
    return raw.trim() ? raw.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/{2,}/g, '/') : '';
  }

  function isWindowsPlatform(platform) {
    return /^(win|windows)/i.test(String(platform || ''));
  }

  function operationError(result, fallback) {
    const error = new Error(String(result?.message || fallback || 'Workspace file operation failed.'));
    error.code = String(result?.code || result?.error_code || 'workspace_file_operation_failed');
    error.error_code = error.code;
    error.details = result?.details && typeof result.details === 'object' ? result.details : {};
    return error;
  }

  function createIdeFileOperations(options = {}) {
    const getWorkspaceFsApi = typeof options.getWorkspaceFsApi === 'function'
      ? options.getWorkspaceFsApi
      : () => null;
    const platform = String(options.platform
      || (typeof navigator !== 'undefined' ? navigator.platform : '')
      || (typeof process !== 'undefined' ? process.platform : ''));
    const documents = new Map();
    const pathAliases = new Map();
    const previewPathRevisions = new Map();
    let activeContext = null;
    let controllerEpoch = 1;
    let documentSequence = 0;
    let openIntentSequence = 0;
    let previewIntentSequence = 0;
    let externalChangeSequence = 0;
    let previewRevisionEpoch = 0;
    let operationSequence = 0;
    let disposed = false;
    let queueTail = Promise.resolve();

    // Identity key for a path: case-insensitive on Windows.
    function pathKey(path) {
      const normalized = normalizePath(path);
      return isWindowsPlatform(platform) ? normalized.toLocaleLowerCase('en-US') : normalized;
    }

    function cloneToken(token) {
      return token ? Object.freeze({ ...token }) : null;
    }

    function canonicalKey(path) {
      const key = pathKey(path);
      return pathAliases.get(key) || key;
    }

    function getMutable(path) {
      return documents.get(canonicalKey(path)) || null;
    }

    function registerPathIdentity(requestedPath, result) {
      const canonical = String(result?.pathKey || '');
      if (!canonical) return;
      pathAliases.set(canonical, canonical);
      pathAliases.set(pathKey(requestedPath), canonical);
      if (result.requestedPath) pathAliases.set(pathKey(result.requestedPath), canonical);
    }

    function getDocumentToken(path) {
      return cloneToken(getMutable(path));
    }

    function resolvePath(path) {
      return getMutable(path)?.path || normalizePath(path);
    }

    function currentContextMatches(rootId, generation) {
      return !activeContext || (
        activeContext.rootId === rootId
        && activeContext.generation === generation
      );
    }

    function validateReadResult(result, requestedPath, { allowPreview = false } = {}) {
      if (!result || result.ok !== true) throw operationError(result, jt('ide.fileOps.readFailed', 'Could not read the workspace file.'));
      const canonicalPath = normalizePath(result.path);
      const canonicalKey = String(result.pathKey || '');
      const requestedKey = String(result.requestedPathKey || '');
      if (!canonicalPath
        || !canonicalKey
        || !requestedKey
        || canonicalKey !== pathKey(canonicalPath)
        || requestedKey !== pathKey(requestedPath)
        || typeof result.rootId !== 'string'
        || !result.rootId
        || !Number.isSafeInteger(result.generation)
        || typeof result.fileVersion !== 'string'
        || !result.fileVersion
        || typeof result.content !== 'string'
        || (!allowPreview && result.editable !== true)) {
        throw operationError({
          code: 'workspace_file_result_invalid',
          message: jt('ide.fileOps.invalidFileResponse', 'The workspace returned an invalid or stale file response.'),
        });
      }
      return { ...result, path: canonicalPath, pathKey: canonicalKey };
    }

    function validateWriteResult(result, snapshot) {
      if (!result || result.ok !== true) throw operationError(result, jt('ide.fileOps.saveFailed', 'Could not save the workspace file.'));
      if (normalizePath(result.path) !== snapshot.path
        || String(result.pathKey || '') !== snapshot.pathKey
        || result.rootId !== snapshot.rootId
        || result.generation !== snapshot.generation
        || typeof result.fileVersion !== 'string'
        || !result.fileVersion) {
        throw operationError({
          code: 'workspace_file_result_invalid',
          message: jt('ide.fileOps.invalidSaveResponse', 'The workspace returned an invalid or stale save response.'),
        });
      }
      return result;
    }

    // Size from length and padding only. Main encodes these payloads with
    // Buffer#toString('base64'), and the consumers' decoders reject a bad
    // alphabet; an alphabet regex here cost ~200 ms per pass on a 32 MiB
    // document and ran twice per open.
    function base64DecodedSize(value) {
      if (typeof value !== 'string' || value.length % 4 !== 0) return -1;
      const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
      return (value.length / 4) * 3 - padding;
    }

    function imageMimeForPath(path) {
      const fileName = normalizePath(path).split('/').pop() || '';
      const dotIndex = fileName.lastIndexOf('.');
      return dotIndex > 0 ? IMAGE_MIME_BY_EXTENSION[fileName.slice(dotIndex + 1).toLowerCase()] || '' : '';
    }

    function documentFormatForPath(path) {
      const fileName = normalizePath(path).split('/').pop() || '';
      const dotIndex = fileName.lastIndexOf('.');
      return dotIndex > 0 ? DOCUMENT_FORMAT_BY_EXTENSION[fileName.slice(dotIndex + 1).toLowerCase()] || '' : '';
    }

    function validateDocumentResult(result, requestedPath) {
      if (!result || result.ok !== true) throw operationError(result, jt('ide.fileOps.documentReadFailed', 'Could not read the workspace document.'));
      const canonicalPath = normalizePath(result.path);
      const canonicalKey = String(result.pathKey || '');
      const requestedKey = String(result.requestedPathKey || '');
      const expectedFormat = documentFormatForPath(canonicalPath);
      const requestedFormat = documentFormatForPath(requestedPath);
      if (!canonicalPath
        || !canonicalKey
        || !requestedKey
        || canonicalKey !== pathKey(canonicalPath)
        || requestedKey !== pathKey(requestedPath)
        || typeof result.rootId !== 'string'
        || !result.rootId
        || !Number.isSafeInteger(result.generation)
        || typeof result.fileVersion !== 'string'
        || !result.fileVersion
        || result.kind !== 'document'
        || result.representation !== 'base64'
        || !expectedFormat
        || requestedFormat !== expectedFormat
        || result.format !== expectedFormat
        || result.mime !== DOCUMENT_MIME_BY_FORMAT[expectedFormat]
        || result.editable !== true
        || result.truncated !== false
        || !Number.isSafeInteger(result.size)
        || result.size < 0
        || result.size > MAX_DOCUMENT_BYTES
        || base64DecodedSize(result.base64) !== result.size) {
        throw operationError({
          code: 'workspace_file_result_invalid',
          message: jt('ide.fileOps.invalidDocumentResponse', 'The workspace returned an invalid or stale document response.'),
        });
      }
      return { ...result, path: canonicalPath, pathKey: canonicalKey };
    }

    function validateImageResult(result, requestedPath) {
      if (!result || result.ok !== true) throw operationError(result, jt('ide.fileOps.imageReadFailed', 'Could not read the workspace image.'));
      const canonicalPath = normalizePath(result.path);
      const canonicalKey = String(result.pathKey || '');
      const requestedKey = String(result.requestedPathKey || '');
      const expectedMime = imageMimeForPath(canonicalPath);
      const requestedMime = imageMimeForPath(requestedPath);
      if (!canonicalPath
        || !canonicalKey
        || !requestedKey
        || canonicalKey !== pathKey(canonicalPath)
        || requestedKey !== pathKey(requestedPath)
        || typeof result.rootId !== 'string'
        || !result.rootId
        || !Number.isSafeInteger(result.generation)
        || typeof result.fileVersion !== 'string'
        || !result.fileVersion
        || result.kind !== 'image'
        || result.representation !== 'base64'
        || !expectedMime
        || requestedMime !== expectedMime
        || result.mime !== expectedMime
        || !Number.isSafeInteger(result.size)
        || result.size < 0
        || result.size > MAX_IMAGE_BYTES
        || base64DecodedSize(result.base64) !== result.size
        || result.editable !== false
        || result.truncated !== false) {
        throw operationError({
          code: 'workspace_file_result_invalid',
          message: jt('ide.fileOps.invalidImageResponse', 'The workspace returned an invalid or stale image response.'),
        });
      }
      return { ...result, path: canonicalPath, pathKey: canonicalKey };
    }
    function runQueued(run) {
      operationSequence += 1;
      const operationId = operationSequence;
      const operationEpoch = controllerEpoch;
      const execute = queueTail.then(async () => {
        if (disposed || operationEpoch !== controllerEpoch) {
          throw operationError({ code: 'workspace_file_operation_stale', message: jt('ide.fileOps.operationNoLongerCurrent', 'The file operation is no longer current.') });
        }
        const result = await run({ operationId, controllerEpoch: operationEpoch });
        if (disposed || operationEpoch !== controllerEpoch) {
          throw operationError({ code: 'workspace_file_operation_stale', message: jt('ide.fileOps.operationNoLongerCurrent', 'The file operation is no longer current.') });
        }
        return result;
      });
      queueTail = execute.catch(() => undefined);
      return execute;
    }
    // A background open (a secondary editor group loading its tab, row 40 W5) neither
    // supersedes the user's opens nor is superseded by them: only a root switch or
    // disposal makes it stale.
    function beginOpen(path, { background = false } = {}) {
      if (!background) openIntentSequence += 1;
      return Object.freeze({
        id: background ? 0 : openIntentSequence,
        background: background === true,
        path: normalizePath(path),
        pathKey: pathKey(path),
        controllerEpoch,
      });
    }

    function isOpenIntentCurrent(intent) {
      return Boolean(intent
        && !disposed
        && (intent.background === true || intent.id === openIntentSequence)
        && intent.controllerEpoch === controllerEpoch);
    }

    // Root-epoch only: a merely superseded open in the SAME root must still
    // clean up its vanished tab, but one from an older root must not touch the
    // new root's same-path tab.
    function isOpenContextCurrent(intent) {
      return Boolean(intent
        && !disposed
        && intent.controllerEpoch === controllerEpoch);
    }

    function cancelOpenIntents() {
      openIntentSequence += 1;
    }

    async function readForOpen(intent, { preview = false } = {}) {
      if (!isOpenIntentCurrent(intent)) return { stale: true, payload: null };
      return runQueued(async () => {
        if (!isOpenIntentCurrent(intent)) return { stale: true, payload: null };
        const api = getWorkspaceFsApi();
        if (typeof api?.readText !== 'function') {
          throw operationError({
            code: 'versioned_file_bridge_unavailable',
            message: jt('ide.fileOps.versionedFileAccessUnavailable', 'Versioned workspace file access is unavailable.'),
          });
        }
        const result = await api.readText({ path: intent.path, intent: preview ? 'preview' : 'edit' });
        if (!isOpenIntentCurrent(intent)) return { stale: true, payload: null };
        const payload = validateReadResult(result, intent.path, { allowPreview: preview });
        if (!currentContextMatches(payload.rootId, payload.generation)) return { stale: true, payload: null };
        return { stale: false, payload };
      });
    }

    async function readImageForOpen(intent) {
      if (!isOpenIntentCurrent(intent)) return { stale: true, payload: null };
      return runQueued(async () => {
        if (!isOpenIntentCurrent(intent)) return { stale: true, payload: null };
        const api = getWorkspaceFsApi();
        if (typeof api?.readImage !== 'function') {
          throw operationError({
            code: 'versioned_file_bridge_unavailable',
            message: jt('ide.fileOps.versionedImageAccessUnavailable', 'Versioned workspace image access is unavailable.'),
          });
        }
        const result = await api.readImage({ path: intent.path });
        if (!isOpenIntentCurrent(intent)) return { stale: true, payload: null };
        const payload = validateImageResult(result, intent.path);
        if (!currentContextMatches(payload.rootId, payload.generation)) return { stale: true, payload: null };
        return { stale: false, payload };
      });
    }

    async function readDocumentForOpen(intent) {
      if (!isOpenIntentCurrent(intent)) return { stale: true, payload: null };
      return runQueued(async () => {
        if (!isOpenIntentCurrent(intent)) return { stale: true, payload: null };
        const api = getWorkspaceFsApi();
        if (typeof api?.readDocument !== 'function') {
          throw operationError({
            code: 'versioned_file_bridge_unavailable',
            message: jt('ide.fileOps.versionedDocumentAccessUnavailable', 'Versioned workspace document access is unavailable.'),
          });
        }
        const result = await api.readDocument({ path: intent.path });
        if (!isOpenIntentCurrent(intent)) return { stale: true, payload: null };
        const payload = validateDocumentResult(result, intent.path);
        if (!currentContextMatches(payload.rootId, payload.generation)) return { stale: true, payload: null };
        return { stale: false, payload };
      });
    }

    function beginPreview(path) {
      previewIntentSequence += 1;
      const normalized = normalizePath(path);
      return Object.freeze({
        id: previewIntentSequence,
        path: normalized,
        pathKey: pathKey(normalized),
        controllerEpoch,
        externalChangeSequence,
      });
    }

    function isPreviewIntentCurrent(intent) {
      return Boolean(intent
        && !disposed
        && intent.id === previewIntentSequence
        && intent.controllerEpoch === controllerEpoch);
    }

    function previewChangedSinceIntent(intent, payload = null) {
      const keys = new Set([
        intent?.pathKey,
        intent?.path ? canonicalKey(intent.path) : '',
        String(payload?.pathKey || ''),
        String(payload?.requestedPathKey || ''),
      ]);
      return [...keys].some((key) => key
        && (previewPathRevisions.get(key) ?? previewRevisionEpoch) > (intent?.externalChangeSequence || 0));
    }

    function cancelPreviewIntents() {
      previewIntentSequence += 1;
    }

    function getPreviewRequestSignature(path) {
      const key = canonicalKey(path);
      return `${controllerEpoch}:${key}:${previewPathRevisions.get(key) ?? previewRevisionEpoch}`;
    }

    function setPreviewPathRevision(key) {
      if (!key) return;
      if (previewPathRevisions.has(key)) previewPathRevisions.delete(key);
      previewPathRevisions.set(key, externalChangeSequence);
      while (previewPathRevisions.size > MAX_PREVIEW_PATH_REVISIONS) {
        const oldest = previewPathRevisions.entries().next().value;
        previewPathRevisions.delete(oldest[0]);
        previewRevisionEpoch = Math.max(previewRevisionEpoch, oldest[1]);
      }
    }

    function noteExternalChange(path) {
      externalChangeSequence += 1;
      const requestedKey = pathKey(path);
      const targetKey = canonicalKey(path);
      setPreviewPathRevision(requestedKey);
      setPreviewPathRevision(targetKey);
      for (const [alias, canonical] of pathAliases) {
        if (canonical === targetKey) setPreviewPathRevision(alias);
      }
    }

    async function readForPreview(intent, { maxBytes = 1_500_000 } = {}) {
      if (!isPreviewIntentCurrent(intent)) return { stale: true, payload: null };
      return runQueued(async () => {
        if (!isPreviewIntentCurrent(intent)) return { stale: true, payload: null };
        const api = getWorkspaceFsApi();
        if (typeof api?.readText !== 'function') {
          throw operationError({
            code: 'versioned_file_bridge_unavailable',
            message: jt('ide.fileOps.versionedPreviewAccessUnavailable', 'Versioned workspace preview access is unavailable.'),
          });
        }
        const result = await api.readText({ path: intent.path, intent: 'preview', maxBytes });
        if (!isPreviewIntentCurrent(intent)) return { stale: true, payload: null };
        const payload = validateReadResult(result, intent.path, { allowPreview: true });
        if (!currentContextMatches(payload.rootId, payload.generation)
          || previewChangedSinceIntent(intent, payload)) return { stale: true, payload: null };
        registerPathIdentity(intent.path, payload);
        return { stale: false, payload };
      });
    }

    // A definition preview's text (renderer-ide-lsp-providers.js): read-only and capped, so it skips the
    // shared queue rather than waiting behind a save or holding up the next open. Null when the file is
    // over the cap or the root changed during the read.
    async function readForDefinitionPreview(path, { maxBytes = 1_000_000 } = {}) {
      const requestedPath = normalizePath(path);
      const api = getWorkspaceFsApi();
      if (typeof api?.readText !== 'function') return null;
      const result = await api.readText({ path: requestedPath, intent: 'preview', maxBytes });
      const payload = validateReadResult(result, requestedPath, { allowPreview: true });
      if (payload.truncated === true || !currentContextMatches(payload.rootId, payload.generation)) return null;
      return payload.content;
    }

    function commitDocumentOpen(intent, payload, documentKind) {
      if (!isOpenIntentCurrent(intent)) return null;
      const result = documentKind === 'document'
        ? validateDocumentResult(payload, intent.path)
        : documentKind === 'image'
          ? validateImageResult(payload, intent.path)
          : validateReadResult(payload, intent.path);
      if (!currentContextMatches(result.rootId, result.generation)) return null;
      registerPathIdentity(intent.path, result);
      activeContext = Object.freeze({ rootId: result.rootId, generation: result.generation });
      documentSequence += 1;
      const token = {
        path: result.path,
        pathKey: result.pathKey,
        rootId: result.rootId,
        generation: result.generation,
        documentId: `document-${controllerEpoch}-${documentSequence}`,
        editVersion: 0,
        dirty: false,
        fileVersion: result.fileVersion,
        editable: result.editable === true,
        documentKind,
        controllerEpoch,
      };
      if (documentKind === 'document') token.format = result.format;
      documents.set(token.pathKey, token);
      return cloneToken(token);
    }

    function commitOpen(intent, payload) {
      return commitDocumentOpen(intent, payload, 'text');
    }

    function commitImageOpen(intent, payload) {
      return commitDocumentOpen(intent, payload, 'image');
    }

    function commitBinaryDocumentOpen(intent, payload) {
      return commitDocumentOpen(intent, payload, 'document');
    }

    function noteEdit(path) {
      const token = getMutable(path);
      if (!token) return false;
      token.editVersion += 1;
      return true;
    }

    function noteDirty(path, dirty) {
      const token = getMutable(path);
      if (!token) return false;
      token.dirty = dirty === true;
      return true;
    }

    // Hot exit put edits made against an older copy onto a freshly read file: the next
    // write must conflict ('changed on disk'), never overwrite the newer copy. A reload
    // (Revert) replaces the token's version and ends the pin.
    function pinConflict(path) {
      const token = getMutable(path);
      if (!token || token.documentKind !== 'text') return false;
      token.fileVersion = CONFLICT_PIN_VERSION;
      return true;
    }

    function captureSave(path, { content, savedVersionId } = {}) {
      const token = getMutable(path);
      if (!token
        || token.editable !== true
        || token.controllerEpoch !== controllerEpoch
        || typeof content !== 'string') return null;
      return Object.freeze({
        ...token,
        content,
        savedVersionId: savedVersionId == null ? null : savedVersionId,
      });
    }

    function captureDocumentSave(path, { base64 } = {}) {
      const token = getMutable(path);
      if (!token
        || token.documentKind !== 'document'
        || token.controllerEpoch !== controllerEpoch
        || typeof base64 !== 'string'
        || !base64) return null;
      return Object.freeze({ ...token, base64 });
    }

    function sameDocument(snapshot) {
      const token = snapshot && documents.get(snapshot.pathKey);
      return Boolean(token
        && !disposed
        && token.documentId === snapshot.documentId
        && token.rootId === snapshot.rootId
        && token.generation === snapshot.generation
        && token.controllerEpoch === snapshot.controllerEpoch
        && snapshot.controllerEpoch === controllerEpoch);
    }

    async function write(snapshot) {
      if (!sameDocument(snapshot)) {
        throw operationError({ code: 'workspace_file_operation_stale', message: jt('ide.fileOps.documentChangedBeforeSave', 'The editor document changed before it could be saved.') });
      }
      return runQueued(async () => {
        if (!sameDocument(snapshot)) {
          throw operationError({ code: 'workspace_file_operation_stale', message: jt('ide.fileOps.documentChangedBeforeSave', 'The editor document changed before it could be saved.') });
        }
        const api = getWorkspaceFsApi();
        if (typeof api?.writeText !== 'function') {
          throw operationError({
            code: 'versioned_file_bridge_unavailable',
            message: jt('ide.fileOps.versionedFileAccessUnavailable', 'Versioned workspace file access is unavailable.'),
          });
        }
        const result = await api.writeText({
          path: snapshot.path,
          content: snapshot.content,
          expectedGeneration: snapshot.generation,
          expectedFileVersion: snapshot.fileVersion,
        });
        return validateWriteResult(result, snapshot);
      });
    }

    async function writeDocument(snapshot) {
      if (!sameDocument(snapshot) || snapshot.documentKind !== 'document') {
        throw operationError({ code: 'workspace_file_operation_stale', message: jt('ide.fileOps.documentChangedBeforeSave', 'The editor document changed before it could be saved.') });
      }
      return runQueued(async () => {
        if (!sameDocument(snapshot) || snapshot.documentKind !== 'document') {
          throw operationError({ code: 'workspace_file_operation_stale', message: jt('ide.fileOps.documentChangedBeforeSave', 'The editor document changed before it could be saved.') });
        }
        const api = getWorkspaceFsApi();
        if (typeof api?.writeDocument !== 'function') {
          throw operationError({
            code: 'versioned_file_bridge_unavailable',
            message: jt('ide.fileOps.versionedDocumentAccessUnavailable', 'Versioned workspace document access is unavailable.'),
          });
        }
        const result = await api.writeDocument({
          path: snapshot.path,
          base64: snapshot.base64,
          format: snapshot.format,
          expectedGeneration: snapshot.generation,
          expectedFileVersion: snapshot.fileVersion,
        });
        return validateWriteResult(result, snapshot);
      });
    }

    function acceptWrite(snapshot, result) {
      if (!sameDocument(snapshot)) return { current: false, exactEdit: false };
      const token = documents.get(snapshot.pathKey);
      token.fileVersion = result.fileVersion;
      const exactEdit = token.editVersion === snapshot.editVersion;
      return { current: true, exactEdit };
    }

    function canApplyWrite(snapshot) {
      if (!sameDocument(snapshot)) return false;
      return documents.get(snapshot.pathKey).editVersion === snapshot.editVersion;
    }

    async function readForMutation(path) {
      const requestedPath = normalizePath(path);
      return runQueued(async ({ operationId, controllerEpoch: operationEpoch }) => {
        const api = getWorkspaceFsApi();
      if (typeof api?.readText !== 'function') throw operationError(null, jt('ide.fileOps.versionedFileAccessUnavailable', 'Versioned workspace file access is unavailable.'));
        const result = validateReadResult(await api.readText({ path: requestedPath, intent: 'edit' }), requestedPath);
        if (!currentContextMatches(result.rootId, result.generation)) {
          throw operationError({ code: 'workspace_file_operation_stale', message: jt('ide.fileOps.rootChangedDuringRead', 'The workspace root changed during the file read.') });
        }
        return Object.freeze({
          ...result,
          documentId: `mutation-${operationEpoch}-${operationId}`,
          editVersion: 0,
          dirty: false,
          controllerEpoch: operationEpoch,
        });
      });
    }

    async function writeMutation(snapshot, content) {
      if (!snapshot || snapshot.controllerEpoch !== controllerEpoch || typeof content !== 'string') {
        throw operationError({ code: 'workspace_file_operation_stale', message: jt('ide.fileOps.mutationNoLongerCurrent', 'The file mutation is no longer current.') });
      }
      return runQueued(async () => {
        if (snapshot.controllerEpoch !== controllerEpoch) {
          throw operationError({ code: 'workspace_file_operation_stale', message: jt('ide.fileOps.mutationNoLongerCurrent', 'The file mutation is no longer current.') });
        }
        const api = getWorkspaceFsApi();
      if (typeof api?.writeText !== 'function') throw operationError(null, jt('ide.fileOps.versionedFileAccessUnavailable', 'Versioned workspace file access is unavailable.'));
        const result = await api.writeText({
          path: snapshot.path,
          content,
          expectedGeneration: snapshot.generation,
          expectedFileVersion: snapshot.fileVersion,
        });
        return validateWriteResult(result, snapshot);
      });
    }

    function captureReload(path, { allowDirty = false } = {}) {
      const token = getMutable(path);
      return token && (allowDirty || token.dirty !== true) ? cloneToken(token) : null;
    }

    function reloadIsCurrent(snapshot, { allowDirty = false } = {}) {
      if (!sameDocument(snapshot)) return false;
      const token = documents.get(snapshot.pathKey);
      return token.editVersion === snapshot.editVersion
        && token.fileVersion === snapshot.fileVersion
        && (allowDirty || token.dirty !== true);
    }

    async function readForReload(snapshot, reloadOptions = {}) {
      if (!reloadIsCurrent(snapshot, reloadOptions)) return { stale: true, payload: null };
      return runQueued(async () => {
        if (!reloadIsCurrent(snapshot, reloadOptions)) return { stale: true, payload: null };
        const api = getWorkspaceFsApi();
      if (typeof api?.readText !== 'function') throw operationError(null, jt('ide.fileOps.versionedFileAccessUnavailable', 'Versioned workspace file access is unavailable.'));
        const result = await api.readText({ path: snapshot.path, intent: 'edit' });
        const payload = validateReadResult(result, snapshot.path);
        if (!reloadIsCurrent(snapshot, reloadOptions)
          || payload.rootId !== snapshot.rootId
          || payload.generation !== snapshot.generation) return { stale: true, payload: null };
        return { stale: false, payload };
      });
    }

    async function readImageForReload(snapshot) {
      if (!reloadIsCurrent(snapshot) || snapshot.documentKind !== 'image') {
        return { stale: true, payload: null };
      }
      return runQueued(async () => {
        if (!reloadIsCurrent(snapshot) || snapshot.documentKind !== 'image') {
          return { stale: true, payload: null };
        }
        const api = getWorkspaceFsApi();
        if (typeof api?.readImage !== 'function') {
      throw operationError(null, jt('ide.fileOps.versionedImageAccessUnavailable', 'Versioned workspace image access is unavailable.'));
        }
        const result = await api.readImage({ path: snapshot.path });
        const payload = validateImageResult(result, snapshot.path);
        if (!reloadIsCurrent(snapshot)
          || payload.rootId !== snapshot.rootId
          || payload.generation !== snapshot.generation) return { stale: true, payload: null };
        return { stale: false, payload };
      });
    }

    async function readDocumentForReload(snapshot, reloadOptions = {}) {
      if (!reloadIsCurrent(snapshot, reloadOptions) || snapshot.documentKind !== 'document') {
        return { stale: true, payload: null };
      }
      return runQueued(async () => {
        if (!reloadIsCurrent(snapshot, reloadOptions) || snapshot.documentKind !== 'document') {
          return { stale: true, payload: null };
        }
        const api = getWorkspaceFsApi();
        if (typeof api?.readDocument !== 'function') {
          throw operationError(null, jt('ide.fileOps.versionedDocumentAccessUnavailable', 'Versioned workspace document access is unavailable.'));
        }
        const result = await api.readDocument({ path: snapshot.path });
        const payload = validateDocumentResult(result, snapshot.path);
        if (!reloadIsCurrent(snapshot, reloadOptions)
          || payload.rootId !== snapshot.rootId
          || payload.generation !== snapshot.generation) return { stale: true, payload: null };
        return { stale: false, payload };
      });
    }

    function commitReload(snapshot, payload, reloadOptions = {}) {
      if (!reloadIsCurrent(snapshot, reloadOptions)) return false;
      const token = documents.get(snapshot.pathKey);
      if (token.editVersion !== snapshot.editVersion
        || (reloadOptions.allowDirty !== true && token.dirty === true)) return false;
      token.fileVersion = payload.fileVersion;
      if (reloadOptions.allowDirty === true) token.dirty = false;
      return true;
    }

    function canCommitReload(snapshot, payload, reloadOptions = {}) {
      return reloadIsCurrent(snapshot, reloadOptions)
        && payload?.rootId === snapshot.rootId
        && payload?.generation === snapshot.generation
        && String(payload?.pathKey || '') === snapshot.pathKey;
    }

    function close(path) {
      const key = canonicalKey(path);
      const removed = documents.delete(key);
      for (const [alias, canonical] of pathAliases) {
        if (canonical === key) pathAliases.delete(alias);
      }
      return removed;
    }

    function reset(context = null) {
      controllerEpoch += 1;
      openIntentSequence += 1;
      previewIntentSequence += 1;
      documents.clear();
      pathAliases.clear();
      previewPathRevisions.clear();
      queueTail = Promise.resolve();
      activeContext = context
        && typeof context.rootId === 'string'
        && Number.isSafeInteger(context.generation)
        ? Object.freeze({ rootId: context.rootId, generation: context.generation })
        : null;
    }

    function acceptsWatcherPayload(payload) {
      if (!activeContext) return true;
      const context = payload?.context || payload;
      return context?.rootId === activeContext.rootId
        && context?.generation === activeContext.generation;
    }

    function dispose() {
      disposed = true;
      reset();
    }

    return {
      acceptWrite,
      acceptsWatcherPayload,
      beginOpen,
      beginPreview,
      canApplyWrite,
      canCommitReload,
      cancelOpenIntents,
      cancelPreviewIntents,
      captureDocumentSave,
      captureReload,
      captureSave,
      close,
      commitBinaryDocumentOpen,
      commitImageOpen,
      commitOpen,
      commitReload,
      dispose,
      getDocumentToken,
      getPreviewRequestSignature,
      isOpenContextCurrent,
      isOpenIntentCurrent,
      isDocumentCurrent: sameDocument,
      noteDirty,
      noteEdit,
      noteExternalChange,
      pinConflict,
      readDocumentForOpen,
      readDocumentForReload,
      readForDefinitionPreview,
      readForPreview,
      readImageForOpen,
      readImageForReload,
      readForOpen,
      readForMutation,
      readForReload,
      reset,
      resolvePath,
      write,
      writeDocument,
      writeMutation,
    };
  }

  return {
    createIdeFileOperations,
  };
});
