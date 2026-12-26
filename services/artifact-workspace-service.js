'use strict';

const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

const { normalizeMimeType } = require('./artifact-metadata-utils');
const {
  ARTIFACT_ERROR_CODES,
  artifactError,
} = require('./artifact-workspace-errors');
const { isJennyStateDirRoot } = require('./workspace-root-identity');
const { ArtifactSessionAuthority, createSessionArtifactWorkspaceFacade } = require('./artifact-session-authority');
const { cloneSessionArtifactsForBranch } = require('./artifact-branch-workspace');
const { resolveRealPath, assertRealPathInside, assertSessionScratchDirUnredirected } = require('./artifact-scratch-containment');
const { deleteSessionArtifactsForScope, prepareSessionArtifactDeletion } = require('./artifact-session-cleanup');
const { removeFile } = require('./fs-remove-no-follow');
const { removeTree } = require('./fs-remove-no-follow');
const { installPrototypeMethods } = require('./shared/install-prototype-methods');
const { artifactCreateMethods } = require('./artifact-workspace-create');
const { artifactResolveMethods } = require('./artifact-workspace-resolve');
const {
  MAX_BINARY_ARTIFACT_BYTES,
  RASTER_IMAGE_MIMES,
  MAX_BRANCH_CLONE_TOTAL_BYTES,
  MAX_BRANCH_CLONE_ENTRIES,
  MAX_EDITABLE_BYTES,
  SESSION_ARTIFACT_ROOT,
  sanitizeSessionId,
  isRedactedArtifactPath,
  isDataUrlPreviewMimeType,
  toRendererSafeArtifact,
  isPathInside,
  getEditableStateForContent,
} = require('./artifact-workspace-names');

class ArtifactWorkspaceService {
  constructor({
    configService,
    sessionMessageReader,
    openPathImpl,
    showItemInFolderImpl,
    logger,
    fsImpl,
    pathImpl,
    projectAuthorityProvider,
    generalScratchProvider,
  } = {}) {
    this._configService = configService || null;
    this._sessionMessageReader = typeof sessionMessageReader === 'function'
      ? sessionMessageReader
      : async () => [];
    this._openPathImpl = typeof openPathImpl === 'function' ? openPathImpl : null;
    this._showItemInFolderImpl = typeof showItemInFolderImpl === 'function'
      ? showItemInFolderImpl
      : null;
    this._logger = typeof logger === 'function' ? logger : () => {};
    this._fs = fsImpl || fs;
    this._path = pathImpl || path;
    this._sessionAuthority = new ArtifactSessionAuthority({
      configService: this._configService, projectAuthorityProvider, generalScratchProvider, sanitizeSessionId,
    });
    this._writeLocks = new Map();
    this._pruneProtectedSessionIds = new Map();
  }

  forSessionAuthority(authority, sessionId) {
    if (!this._sessionAuthority.hasProvider) {
      throw new TypeError('Session artifact authority requires a project authority provider.');
    }
    return createSessionArtifactWorkspaceFacade(this, authority, sessionId, sanitizeSessionId);
  }

  _captureSessionScope(sessionId, admittedAuthority = null, options) {
    return this._sessionAuthority.capture(sessionId, admittedAuthority, options); }

  // True when the session has a project folder or a scratch-eligible General chat. Planning a
  // scratch path creates nothing, so this is safe to call before expensive work.
  _canStoreSessionArtifacts(sessionId, admittedAuthority = null) {
    try {
      return Boolean(this._captureSessionScope(sanitizeSessionId(sessionId), admittedAuthority).rootPath);
    } catch (_error) {
      return false; // a capture that throws (no root, stale or missing authority) could not save either
    }
  }

  canStoreSessionArtifacts(sessionId) {
    return this._canStoreSessionArtifacts(sessionId);
  }

  _assertSessionScopeCurrent(scope) {
    return this._sessionAuthority.assertCurrent(scope); }

  getWorkspaceRoot() {
    if (this._sessionAuthority.hasProvider) return '';
    const configured = this._configService?.getState?.().toolsWorkspaceRoot;
    return String(configured || '').trim(); }

  async requireWorkspaceRoot() {
    if (this._sessionAuthority.hasProvider) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.WORKSPACE_ROOT_UNAVAILABLE,
        'A session project authority is required for artifact operations.',
        { reason: 'session_authority_required' }
      );
    }
    return this._requireWorkspaceRootForScope(this._captureSessionScope('legacy-artifact-session'));
  }

  // `create` (writes only) makes a General chat's scratch folder on first use.
  async _requireWorkspaceRootForScope(scope, { create = false } = {}) {
    this._assertSessionScopeCurrent(scope);
    if (create && scope.generalScratch) this._sessionAuthority.ensureGeneralScratchRoot(scope);
    const workspaceRoot = scope.rootPath;
    if (!workspaceRoot) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.WORKSPACE_ROOT_MISSING,
        'Tools workspace root is not configured.'
      );
    }
    const resolved = this._path.resolve(workspaceRoot);
    // Defense in depth: reject a root that is Jenny's own .jenny state
    // directory even if it was persisted before the coordinator/picker guard
    // existed. Every consumer appends its own .jenny/... suffix, so using
    // this as a root would materialize a doubled .jenny/.jenny/... tree.
    if (isJennyStateDirRoot(resolved)) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.WORKSPACE_ROOT_STATE_DIR,
        'Tools workspace root cannot be Jenny\'s own internal state directory (.jenny).'
      );
    }
    // A General scratch folder is never followed through a link, and one not made yet means no artifacts.
    const stats = await (scope.generalScratch ? this._fs.lstat(resolved) : this._fs.stat(resolved)).catch(() => null);
    this._assertSessionScopeCurrent(scope);
    if (!stats?.isDirectory()) {
      throw artifactError(
        scope.generalScratch && !stats ? ARTIFACT_ERROR_CODES.WORKSPACE_ROOT_MISSING : ARTIFACT_ERROR_CODES.WORKSPACE_ROOT_UNAVAILABLE,
        scope.generalScratch && !stats ? 'Tools workspace root is not configured.' : 'Tools workspace root is unavailable.'
      );
    }
    return resolved;
  }

  async getSessionScratchDir(sessionId) {
    return this._getSessionScratchDir(sanitizeSessionId(sessionId), null); }

  async _getSessionScratchDir(sessionId, admittedAuthority) {
    const scope = this._captureSessionScope(sessionId, admittedAuthority);
    const workspaceRoot = await this._requireWorkspaceRootForScope(scope);
    return this._buildSessionScratchDir(workspaceRoot, sessionId);
  }

  _buildSessionScratchDir(workspaceRoot, sessionId) {
    return this._path.join(
      workspaceRoot,
      SESSION_ARTIFACT_ROOT,
      sanitizeSessionId(sessionId)
    );
  }

  _assertPathInside(parentPath, targetPath, code, message) {
    if (!isPathInside(this._path, parentPath, targetPath)) {
      throw artifactError(code, message);
    }
  }

  async readArtifact(sessionId, artifactId) {
    return this._readArtifact(sanitizeSessionId(sessionId), artifactId, null); }

  async _readArtifact(sessionId, artifactId, admittedAuthority) {
    const scope = this._captureSessionScope(sessionId, admittedAuthority);
    const artifact = await this._resolveArtifact(sessionId, artifactId, {}, scope);
    if (artifact.status !== 'available') {
      throw artifactError(
        ARTIFACT_ERROR_CODES.FILE_UNAVAILABLE,
        'Artifact file is unavailable.'
      );
    }
    const mimeType = normalizeMimeType(artifact.mime_type);
    const binary = artifact.artifact_kind === 'image' && isDataUrlPreviewMimeType(mimeType);
    if (!artifact.editable && !binary) return { artifact: toRendererSafeArtifact(artifact), content: '' };
    const maxBytes = binary ? MAX_BINARY_ARTIFACT_BYTES : MAX_EDITABLE_BYTES;
    const readPath = await this._fs.realpath(artifact.absolute_path);
    const handle = await this._fs.open(readPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const opened = await handle.stat();
      this._assertSessionScopeCurrent(scope);
      if (!opened.isFile()) throw artifactError(ARTIFACT_ERROR_CODES.FILE_UNAVAILABLE, 'Artifact file is unavailable.');
      const buffer = Buffer.allocUnsafe(maxBytes + 1);
      let used = 0;
      while (used < buffer.length) {
        const { bytesRead } = await handle.read(buffer, used, buffer.length - used, null);
        if (!bytesRead) break;
        used += bytesRead;
      }
      const after = await this._fs.stat(artifact.absolute_path);
      if (after.dev !== opened.dev || after.ino !== opened.ino
        || await this._fs.realpath(artifact.absolute_path) !== readPath) {
        throw artifactError(ARTIFACT_ERROR_CODES.FILE_UNAVAILABLE, 'Artifact file changed while reading.');
      }
      this._assertSessionScopeCurrent(scope);
      if (used > maxBytes) return { artifact: toRendererSafeArtifact({ ...artifact, editable: false }), content: '' };
      const bytes = buffer.subarray(0, used);
      return binary
        ? { artifact: toRendererSafeArtifact(artifact), content: '', asset_data_url: `data:${mimeType};base64,${bytes.toString('base64')}` }
        : { artifact: toRendererSafeArtifact(artifact), content: bytes.toString('utf8') };
    } finally {
      await handle.close();
    }
  }

  async saveArtifact(sessionId, artifactId, content) {
    return this._saveArtifact(sanitizeSessionId(sessionId), artifactId, content, null); }

  async _saveArtifact(sessionId, artifactId, content, admittedAuthority) {
    const scope = this._captureSessionScope(sessionId, admittedAuthority);
    return this._withArtifactWriteLock(
      `${scope.rootPath}:${sessionId}:${String(artifactId || '').trim()}`,
      async () => {
        this._assertSessionScopeCurrent(scope);
        const artifact = await this._resolveArtifact(
          sessionId, artifactId, { requireEditable: true }, scope
        );
        const normalizedContent = String(content || '');
        if (!getEditableStateForContent(normalizedContent)) {
          throw artifactError(
            ARTIFACT_ERROR_CODES.OVERSIZED,
            'Artifact exceeds Jenny\'s 512 KB inline editor limit.'
          );
        }
        this._assertSessionScopeCurrent(scope);
        await this._writeFileAtomic(artifact.absolute_path, normalizedContent, scope);
        return {
          artifact: toRendererSafeArtifact({
            ...artifact,
            status: 'available',
          }),
        };
      }
    );
  }

  async revealArtifact(sessionId, artifactId) {
    return this._revealArtifact(sanitizeSessionId(sessionId), artifactId, null); }

  async _revealArtifact(sessionId, artifactId, admittedAuthority) {
    const scope = this._captureSessionScope(sessionId, admittedAuthority);
    const artifact = await this._resolveArtifact(sessionId, artifactId, {}, scope);
    this._assertArtifactCanExternalAction(artifact, 'revealed');
    if (!this._showItemInFolderImpl) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.REVEAL_UNAVAILABLE,
        'Reveal in folder is unavailable.'
      );
    }
    this._assertSessionScopeCurrent(scope);
    this._showItemInFolderImpl(artifact.absolute_path);
    return { ok: true, artifact: toRendererSafeArtifact(artifact) };
  }

  async openArtifactExternal(sessionId, artifactId) {
    return this._openArtifactExternal(sanitizeSessionId(sessionId), artifactId, null); }

  async _openArtifactExternal(sessionId, artifactId, admittedAuthority) {
    const scope = this._captureSessionScope(sessionId, admittedAuthority);
    const artifact = await this._resolveArtifact(sessionId, artifactId, {}, scope);
    this._assertArtifactCanExternalAction(artifact, 'opened');
    if (!this._openPathImpl) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.OPEN_UNAVAILABLE,
        'Open externally is unavailable.'
      );
    }
    this._assertSessionScopeCurrent(scope);
    const result = await this._openPathImpl(artifact.absolute_path);
    this._assertSessionScopeCurrent(scope);
    return { ok: !result, result, artifact: toRendererSafeArtifact(artifact) };
  }

  async _resolveRealPath(targetPath) {
    return resolveRealPath(this._fs, targetPath);
  }

  async _assertRealPathInside(targetPath, parentPath) {
    return assertRealPathInside(this._fs, this._path, targetPath, parentPath);
  }

  _assertScratchDirUnredirected(realWorkspaceRoot, realScratchDir, sessionId) {
    return assertSessionScratchDirUnredirected({ pathImpl: this._path, realWorkspaceRoot, realScratchDir, sessionId, sessionArtifactRoot: SESSION_ARTIFACT_ROOT }); }

  async deleteSessionArtifacts(sessionId) {
    return this._deleteSessionArtifacts(sanitizeSessionId(sessionId), null); }

  async _deleteSessionArtifacts(sessionId, admittedAuthority) {
    const safeSessionId = sanitizeSessionId(sessionId);
    const scope = this._captureSessionScope(safeSessionId, admittedAuthority);
    return deleteSessionArtifactsForScope(this, safeSessionId, scope, SESSION_ARTIFACT_ROOT);
  }

  _prepareSessionArtifactDeletion(sessionId, admittedAuthority) {
    return prepareSessionArtifactDeletion(
      this, sanitizeSessionId(sessionId), admittedAuthority, SESSION_ARTIFACT_ROOT
    );
  }

  /**
   * Delete a single artifact file from disk. Only the file is removed;
   * artifact metadata remains in session messages (transcript-derived)
   * so conversation history is preserved.
   */
  async deleteArtifact(sessionId, artifactId) {
    return this._deleteArtifact(sanitizeSessionId(sessionId), artifactId, null); }

  async _deleteArtifact(sessionId, artifactId, admittedAuthority) {
    const scope = this._captureSessionScope(sessionId, admittedAuthority);
    const artifact = await this._resolveArtifact(sessionId, artifactId, {}, scope);
    // File already removed externally — treat as successful deletion.
    if (artifact.status !== 'available') {
      return { deleted: true, artifact: toRendererSafeArtifact(artifact) };
    }
    const scratchDir = this._buildSessionScratchDir(scope.rootPath, sessionId);
    await this._assertRealPathInside(artifact.absolute_path, scratchDir);
    this._assertSessionScopeCurrent(scope);
    await removeFile(artifact.absolute_path, { fsImpl: this._fs });
    this._logger('INFO', 'artifacts.file_deleted', {
      sessionId: sanitizeSessionId(sessionId),
      artifactId: String(artifactId || ''),
    });
    return { deleted: true, artifact: toRendererSafeArtifact(artifact) };
  }

  /**
   * Hold a session's scratch dir out of pruneOrphanedArtifacts while a fork
   * copies artifacts into it: the branch id only reaches listSessions() once
   * the branch persists, so an unprotected mid-copy dir reads as orphaned.
   * Ref-counted; callers must invoke the returned release fn (idempotent
   * per holder) once the branch persists or the copy is abandoned.
   */
  markSessionPruneProtected(sessionId) {
    const safeSessionId = sanitizeSessionId(sessionId);
    this._pruneProtectedSessionIds.set(
      safeSessionId,
      (this._pruneProtectedSessionIds.get(safeSessionId) || 0) + 1
    );
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const count = this._pruneProtectedSessionIds.get(safeSessionId) || 0;
      if (count <= 1) {
        this._pruneProtectedSessionIds.delete(safeSessionId);
      } else {
        this._pruneProtectedSessionIds.set(safeSessionId, count - 1);
      }
    };
  }

  /**
   * Copy the source session's artifact scratch dir into a branch session's
   * scratch dir so a fork can carry its generated artifacts (B2 of the
   * fork-artifact plan). Returns a structured result and never throws:
   *   { cloned: true, files, bytes, rewriteEntry } |
   *   { cloned: false, reason, bytes? } with reason one of
   *   workspace_root_unavailable | source_scratch_missing |
   *   scratch_redirected | size_cap_exceeded | entry_cap_exceeded | copy_failed.
   * A failed copy removes the partial target dir it created. `rewriteEntry`
   * rebases one `generated_artifacts` entry (id, display_path,
   * absolute_path) onto the branch; it returns null for entries that do not
   * normalize or whose display_path sits outside the source scratch dir -
   * callers fall back to strip-and-mark (B1) semantics for those.
   */
  async cloneSessionArtifactsForBranch(sourceSessionId, targetSessionId, { maxTotalBytes, maxEntries } = {}) {
    return this._cloneSessionArtifactsForBranch(
      sourceSessionId, targetSessionId, { maxTotalBytes, maxEntries }, null
    );
  }

  async _cloneSessionArtifactsForBranch(
    sourceSessionId,
    targetSessionId,
    { maxTotalBytes, maxEntries } = {},
    admittedAuthority = null
  ) {
    return cloneSessionArtifactsForBranch(
      this,
      sourceSessionId,
      targetSessionId,
      { maxTotalBytes, maxEntries },
      admittedAuthority,
      {
        maxTotalBytes: MAX_BRANCH_CLONE_TOTAL_BYTES,
        maxEntries: MAX_BRANCH_CLONE_ENTRIES,
        sessionArtifactRoot: SESSION_ARTIFACT_ROOT,
        isRedactedArtifactPath,
        sanitizeSessionId,
      }
    );
  }

  getRetentionScopes() {
    return this._sessionAuthority.retentionScopes(this._fs, this._path);
  }

  // Re-read session ids immediately before mutation to protect in-flight forks.
  async pruneOrphanedArtifacts(activeSessionIds) {
    if (this._sessionAuthority.hasProvider) return this._sessionAuthority.pruneOrphans(this, activeSessionIds);
    return this._pruneOrphanedArtifacts(activeSessionIds, null, null); }

  async _pruneOrphanedArtifacts(activeSessionIds, admittedAuthority, admittedSessionId) {
    let scope = null;
    if (admittedAuthority && admittedSessionId) {
      scope = this._captureSessionScope(admittedSessionId, admittedAuthority);
    }
    // Legacy artifact dirs cannot prove orphan ownership across projects that share a root;
    // scoped facades therefore leave cleanup to explicit session deletion.
    if (scope?.kind === 'project') return { removed: 0 };
    const workspaceRoot = scope ? scope.rootPath : this.getWorkspaceRoot();
    if (!workspaceRoot) return { removed: 0 };
    const artifactsRoot = this._path.join(
      this._path.resolve(workspaceRoot),
      SESSION_ARTIFACT_ROOT
    );
    if (scope) this._assertSessionScopeCurrent(scope);
    const stats = await this._fs.stat(artifactsRoot).catch(() => null);
    if (scope) this._assertSessionScopeCurrent(scope);
    if (!stats?.isDirectory()) return { removed: 0 };
    const resolveActiveSet = () => {
      // Fail closed: if the active set cannot be resolved, prune nothing.
      try {
        const ids = typeof activeSessionIds === 'function'
          ? activeSessionIds()
          : activeSessionIds;
        return new Set(
          (Array.isArray(ids) ? ids : []).map((id) => sanitizeSessionId(id))
        );
      } catch (_error) {
        return null;
      }
    };
    const activeSet = resolveActiveSet();
    if (!activeSet) return { removed: 0 };
    const entries = await this._fs.readdir(artifactsRoot, { withFileTypes: true });
    if (scope) this._assertSessionScopeCurrent(scope);
    let removed = 0;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (activeSet.has(entry.name)) continue;
      // In-flight fork copies register protection BEFORE creating the dir
      // and release it only AFTER the branch session persists. Checking
      // protection first and then re-resolving the active set therefore
      // closes the stale-snapshot race: a dir that is no longer protected
      // is either already persisted (fresh set contains it) or genuinely
      // orphaned.
      if (this._pruneProtectedSessionIds.has(entry.name)) continue;
      const freshActiveSet = resolveActiveSet();
      if (!freshActiveSet || freshActiveSet.has(entry.name)) continue;
      const fullPath = this._path.join(artifactsRoot, entry.name);
      try {
        await this._assertRealPathInside(fullPath, artifactsRoot);
        if (scope) this._assertSessionScopeCurrent(scope);
        await removeTree(fullPath, { fsImpl: this._fs });
        removed += 1;
      } catch (_) {
        // Skip entries that resolve outside the artifacts root (e.g. symlinks).
      }
    }
    if (removed) {
      this._logger('INFO', 'artifacts.orphans_pruned', { removed });
    }
    return { removed };
  }

  async _pathExists(targetPath) {
    try {
      await this._fs.access(targetPath);
      return true;
    } catch {
      return false;
    }
  }

  async _writeFileAtomic(targetPath, content, scope = null) {
    const tempPath = `${targetPath}.tmp-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    try {
      if (scope) this._assertSessionScopeCurrent(scope);
      await this._fs.writeFile(tempPath, String(content || ''), 'utf8');
      if (scope) this._assertSessionScopeCurrent(scope);
      await this._fs.rename(tempPath, targetPath);
      if (scope) this._assertSessionScopeCurrent(scope);
    } catch (error) {
      await removeFile(tempPath, { fsImpl: this._fs }).catch(() => {});
      throw error;
    }
  }

  async _writeBufferAtomic(targetPath, content, scope = null) {
    const tempPath = `${targetPath}.tmp-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    try {
      if (scope) this._assertSessionScopeCurrent(scope);
      await this._fs.writeFile(tempPath, Buffer.isBuffer(content) ? content : Buffer.from(content || []));
      if (scope) this._assertSessionScopeCurrent(scope);
      await this._fs.rename(tempPath, targetPath);
      if (scope) this._assertSessionScopeCurrent(scope);
    } catch (error) {
      await removeFile(tempPath, { fsImpl: this._fs }).catch(() => {});
      throw error;
    }
  }

  _withArtifactWriteLock(lockKey, action) {
    const key = String(lockKey || '').trim() || 'artifact';
    const previous = this._writeLocks.get(key) || Promise.resolve();
    const next = previous.then(action, action);
    const cleanup = next.finally(() => {
      if (this._writeLocks.get(key) === next) {
        this._writeLocks.delete(key);
      }
    });
    cleanup.catch(() => {});
    this._writeLocks.set(key, next);
    return next;
  }
}

installPrototypeMethods(ArtifactWorkspaceService.prototype, artifactCreateMethods, artifactResolveMethods);

module.exports = {
  MAX_BINARY_ARTIFACT_BYTES, RASTER_IMAGE_MIMES,
  MAX_BRANCH_CLONE_TOTAL_BYTES,
  MAX_EDITABLE_BYTES,
  SESSION_ARTIFACT_ROOT,
  ArtifactWorkspaceService,
};
