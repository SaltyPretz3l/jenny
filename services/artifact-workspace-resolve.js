'use strict';

// Artifact resolution: finds an artifact in the session's tool results and proves its path stays
// inside the workspace root and the session scratch directory (lexically and by real path), plus
// the external-action gate. A prototype method bag for ArtifactWorkspaceService, installed there;
// the methods keep their `this`. Split out of artifact-workspace-service.js (row 236 W3.4).
const { normalizeGeneratedArtifactMetadata } = require('./artifact-metadata-utils');
const {
  ARTIFACT_ERROR_CODES,
  artifactError,
} = require('./artifact-workspace-errors');
const { isExternalOpenAllowed } = require('./shared/external-open-policy');
const {
  MAX_EDITABLE_BYTES,
  RASTER_IMAGE_MIMES,
  sanitizeSessionId,
  isRedactedArtifactPath,
} = require('./artifact-workspace-names');

const artifactResolveMethods = {
  async resolveArtifact(sessionId, artifactId, { requireEditable = false } = {}) {
    return this._resolveArtifactForSession(
      sanitizeSessionId(sessionId), artifactId, { requireEditable }, null
    );
  },

  async _resolveArtifactForSession(sessionId, artifactId, options = {}, admittedAuthority = null) {
    const scope = this._captureSessionScope(sessionId, admittedAuthority);
    return this._resolveArtifact(sessionId, artifactId, options, scope);
  },

  async _resolveArtifact(sessionId, artifactId, { requireEditable = false } = {}, scope) {
    const targetId = String(artifactId || '').trim();
    const safeSessionId = sanitizeSessionId(sessionId);
    if (!targetId) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.INVALID_ARTIFACT_ID,
        'Artifact id is required.'
      );
    }

    const workspaceRoot = await this._requireWorkspaceRootForScope(scope);
    const sessionScratchDir = this._buildSessionScratchDir(workspaceRoot, safeSessionId);
    const messages = await Promise.resolve(this._sessionMessageReader(safeSessionId));
    this._assertSessionScopeCurrent(scope);
    const toolResults = Array.isArray(messages) ? messages : [];
    for (const message of toolResults) {
      const artifacts = Array.isArray(message?.tool_result?.generated_artifacts)
        ? message.tool_result.generated_artifacts
        : [];
      const match = artifacts.find((entry) => String(entry?.artifact_id || '').trim() === targetId);
      if (!match) {
        continue;
      }
      const normalized = normalizeGeneratedArtifactMetadata(match);
      if (!normalized) {
        continue;
      }
      const storedAbsolutePath = String(normalized.absolute_path || '').trim();
      const resolvedPath = isRedactedArtifactPath(storedAbsolutePath)
        ? this._path.resolve(this._path.join(workspaceRoot, normalized.display_path))
        : this._path.resolve(storedAbsolutePath);
      const rootResolved = this._path.resolve(workspaceRoot);
      this._assertPathInside(
        rootResolved,
        resolvedPath,
        ARTIFACT_ERROR_CODES.PATH_OUTSIDE_ROOT,
        'Artifact path is outside the configured workspace root.'
      );
      const sessionScratchResolved = this._path.resolve(sessionScratchDir);
      this._assertPathInside(
        sessionScratchResolved,
        resolvedPath,
        ARTIFACT_ERROR_CODES.PATH_OUTSIDE_SCRATCH,
        'Artifact path is outside the session scratch directory.'
      );
      // Symlink/junction guard: require the real path to stay within the
      // real session scratch directory (which in turn lives inside the
      // real workspace root). This blocks junctions that would let an
      // artifact read/write escape the per-session sandbox even when the
      // lexical path looks confined.
      this._assertSessionScopeCurrent(scope);
      const stats = await this._fs.stat(resolvedPath).catch(() => null);
      this._assertSessionScopeCurrent(scope);
      let effectivePath;
      const realScratchDir = await this._fs
        .realpath(sessionScratchResolved)
        .catch(() => sessionScratchResolved);
      this._assertSessionScopeCurrent(scope);
      const realWorkspaceRoot = await this._fs
        .realpath(rootResolved)
        .catch(() => rootResolved);
      this._assertSessionScopeCurrent(scope);
      this._assertScratchDirUnredirected(realWorkspaceRoot, realScratchDir, safeSessionId);
      this._assertPathInside(
        realWorkspaceRoot,
        realScratchDir,
        ARTIFACT_ERROR_CODES.REAL_PATH_ESCAPES,
        'Session scratch directory escapes the workspace root.'
      );
      const realParentDir = await this._fs
        .realpath(this._path.dirname(resolvedPath))
        .catch(() => this._path.dirname(resolvedPath));
      this._assertSessionScopeCurrent(scope);
      this._assertPathInside(
        realScratchDir,
        realParentDir,
        ARTIFACT_ERROR_CODES.REAL_PATH_ESCAPES,
        'Artifact real path escapes the session scratch directory.'
      );
      if (stats) {
        const realPath = await this._fs.realpath(resolvedPath).catch(() => resolvedPath);
        this._assertSessionScopeCurrent(scope);
        this._assertPathInside(
          realScratchDir,
          realPath,
          ARTIFACT_ERROR_CODES.REAL_PATH_ESCAPES,
          'Artifact real path escapes the session scratch directory.'
        );
        effectivePath = realPath;
      } else {
        effectivePath = this._path.join(realParentDir, this._path.basename(resolvedPath));
      }
      const actualDisplayPath = this._path.relative(rootResolved, effectivePath).replace(/\\/g, '/');
      const refreshed = {
        ...normalized,
        file_name: this._path.basename(effectivePath),
        display_path: actualDisplayPath,
        absolute_path: effectivePath,
        status: stats?.isFile() ? 'available' : 'missing',
        editable: Boolean(normalized.editable) && Boolean(stats?.isFile()) && Number(stats.size || 0) <= MAX_EDITABLE_BYTES,
      };
      if (requireEditable && !refreshed.editable) {
        throw artifactError(
          ARTIFACT_ERROR_CODES.NOT_EDITABLE,
          'Artifact is not editable in Jenny.'
        );
      }
      this._assertSessionScopeCurrent(scope);
      return refreshed;
    }
    throw artifactError(
      ARTIFACT_ERROR_CODES.NOT_FOUND,
      'Artifact not found for this session.'
    );
  },

  _assertArtifactCanExternalAction(artifact, actionName) {
    if (artifact.status !== 'available') {
      throw artifactError(
        ARTIFACT_ERROR_CODES.FILE_UNAVAILABLE,
        'Artifact file is unavailable.'
      );
    }
    // Reveal only selects the file in the OS file manager and runs nothing, so
    // it stays available for code artifacts. Open hands the path to the OS
    // opener: the shared allowlist (services/shared/external-open-policy.js)
    // applies to both the recorded name and the path actually passed.
    if (actionName !== 'opened') return;
    if ((artifact.artifact_kind === 'image' && RASTER_IMAGE_MIMES.get(this._path.extname(artifact.absolute_path).toLowerCase()) !== artifact.mime_type)
      || !isExternalOpenAllowed(artifact.absolute_path)
      || (artifact.file_name && !isExternalOpenAllowed(artifact.file_name))) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.DANGEROUS_EXTENSION,
        `Artifact extension is dangerous and cannot be ${actionName} externally.`
      );
    }
  },
};

module.exports = { artifactResolveMethods };
