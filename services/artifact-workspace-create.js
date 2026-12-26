'use strict';

// Artifact creation: the session scratch write with its containment checks, and the text and
// binary artifact creators. A prototype method bag for ArtifactWorkspaceService, installed there;
// the methods keep their `this`. Split out of artifact-workspace-service.js (row 236 W3.4).

const {
  inferLanguageFromPath,
  normalizeArtifactKind,
  normalizeGeneratedArtifactMetadata,
  normalizeLanguage,
} = require('./artifact-metadata-utils');
const {
  ARTIFACT_ERROR_CODES,
  artifactError,
} = require('./artifact-workspace-errors');
const { parsePngDimensions } = require('./png-metadata-utils');
const { createPreviewScreenshot } = require('./preview-screenshot-store');
const { ensureJennyDirGitignore } = require('./jenny-project-dir');
const { removeFile } = require('./fs-remove-no-follow');
const {
  MAX_BINARY_ARTIFACT_BYTES,
  sanitizeSessionId,
  buildArtifactId,
  normalizeExtension,
  isPathInside,
  getEditableStateForContent,
  extensionForArtifact,
  extensionForMimeType,
  normalizeFileStem,
} = require('./artifact-workspace-names');

const artifactCreateMethods = {
  async _writeSessionArtifact(sessionId, { prepare }, scope) {
    const workspaceRoot = await this._requireWorkspaceRootForScope(scope, { create: true });
    const scratchDir = this._buildSessionScratchDir(workspaceRoot, sessionId);
    this._assertSessionScopeCurrent(scope);
    await this._fs.mkdir(scratchDir, { recursive: true });
    this._assertSessionScopeCurrent(scope);
    await ensureJennyDirGitignore(this._path.join(workspaceRoot, '.jenny'), { fs: this._fs });
    this._assertSessionScopeCurrent(scope);

    const realWorkspaceRoot = await this._fs.realpath(workspaceRoot);
    this._assertSessionScopeCurrent(scope);
    const realScratchDir = await this._fs.realpath(scratchDir);
    this._assertSessionScopeCurrent(scope);
    this._assertScratchDirUnredirected(realWorkspaceRoot, realScratchDir, sessionId);
    this._assertPathInside(
      realWorkspaceRoot,
      realScratchDir,
      ARTIFACT_ERROR_CODES.REAL_PATH_ESCAPES,
      'Session scratch directory escapes the configured workspace root.'
    );

    const { artifactKind, title, fileStem, extension, write, metadata } = prepare();
    let fileName = '';
    let absolutePath = '';
    await this._withArtifactWriteLock(`${realScratchDir}:create:${fileStem}${extension}`, async () => {
      this._assertSessionScopeCurrent(scope);
      fileName = `${fileStem}${extension}`;
      absolutePath = this._path.join(realScratchDir, fileName);
      let suffix = 2;
      while (await this._pathExists(absolutePath)) {
        this._assertSessionScopeCurrent(scope);
        fileName = `${fileStem}-${suffix}${extension}`;
        absolutePath = this._path.join(realScratchDir, fileName);
        suffix += 1;
      }
      this._assertSessionScopeCurrent(scope);
      await write(absolutePath, scope);
    });

    this._assertSessionScopeCurrent(scope);
    const realWrittenPath = await this._fs.realpath(absolutePath);
    this._assertSessionScopeCurrent(scope);
    if (!isPathInside(this._path, realScratchDir, realWrittenPath)) {
      await removeFile(absolutePath, { fsImpl: this._fs }).catch(() => {});
      throw artifactError(
        ARTIFACT_ERROR_CODES.REAL_PATH_ESCAPES,
        'Artifact real path escaped the session scratch directory.'
      );
    }

    const displayPath = this._path.relative(realWorkspaceRoot, realWrittenPath).replace(/\\/g, '/');
    const normalizedMetadata = normalizeGeneratedArtifactMetadata(metadata({
      fileName,
      displayPath,
      realWrittenPath,
    }));

    return {
      output: `Created ${artifactKind} "${title}" at ${displayPath}`,
      metadata: normalizedMetadata,
    };
  },

  async createArtifact(sessionId, input = {}) {
    return this._createArtifact(sanitizeSessionId(sessionId), input, null); },

  async _createArtifact(sessionId, input = {}, admittedAuthority = null) {
    const safeSessionId = sanitizeSessionId(sessionId);
    const scope = this._captureSessionScope(safeSessionId, admittedAuthority);
    return this._writeSessionArtifact(safeSessionId, {
      prepare: () => {
        const artifactKind = normalizeArtifactKind(input.artifactKind || input.artifact_kind);
        const title = String(input.title || '').trim() || (artifactKind === 'script' ? 'Scratch script' : 'Scratch document');
        const language = normalizeLanguage(input.language);
        const requestedFileName = String(input.fileName || input.file_name || '').trim();
        const extension = extensionForArtifact({
          artifactKind,
          language,
          extension: input.extension,
          fileName: requestedFileName,
        });
        const fileStem = normalizeFileStem(
          requestedFileName ? this._path.basename(requestedFileName, this._path.extname(requestedFileName)) : title,
          artifactKind === 'script' ? 'scratch-script' : 'scratch-doc'
        );
        const content = String(input.content || '');
        return {
          artifactKind,
          title,
          fileStem,
          extension,
          write: (absolutePath, writeScope) => this._writeFileAtomic(absolutePath, content, writeScope),
          metadata: ({ fileName, displayPath, realWrittenPath }) => ({
            artifact_id: buildArtifactId(safeSessionId, fileName),
            artifact_kind: artifactKind,
            title,
            file_name: fileName,
            display_path: displayPath,
            absolute_path: realWrittenPath,
            language: language || inferLanguageFromPath(fileName),
            editable: getEditableStateForContent(content),
            status: 'available',
          }),
        };
      },
    }, scope);
  },

  async createBinaryArtifact(sessionId, input = {}) {
    return this._createBinaryArtifact(sanitizeSessionId(sessionId), input, null); },

  async _createBinaryArtifact(sessionId, input = {}, admittedAuthority = null) {
    const safeSessionId = sanitizeSessionId(sessionId);
    const scope = this._captureSessionScope(safeSessionId, admittedAuthority);
    if (input.previewScreenshot === true) {
      return createPreviewScreenshot(this, safeSessionId, input, buildArtifactId, scope);
    }
    const content = Buffer.isBuffer(input.content)
      ? input.content
      : Buffer.from(input.content || []);
    if (content.length > MAX_BINARY_ARTIFACT_BYTES) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.OVERSIZED,
        'Binary artifact exceeds Jenny\'s screenshot artifact limit.'
      );
    }

    return this._writeSessionArtifact(safeSessionId, {
      prepare: () => {
        const artifactKind = normalizeArtifactKind(input.artifactKind || input.artifact_kind);
        const mimeType = String(input.mimeType || input.mime_type || '').trim().toLowerCase();
        const title = String(input.title || '').trim() || 'Generated image';
        const requestedFileName = String(input.fileName || input.file_name || '').trim();
        const extension = normalizeExtension(input.extension)
          || this._path.extname(requestedFileName).toLowerCase()
          || extensionForMimeType(mimeType)
          || (artifactKind === 'image' ? '.png' : '.bin');
        const fileStem = normalizeFileStem(
          requestedFileName ? this._path.basename(requestedFileName, this._path.extname(requestedFileName)) : title,
          artifactKind === 'image' ? 'generated-image' : 'binary-artifact'
        );
        return {
          artifactKind,
          title,
          fileStem,
          extension,
          write: (absolutePath, writeScope) => this._writeBufferAtomic(absolutePath, content, writeScope),
          metadata: ({ fileName, displayPath, realWrittenPath }) => {
            const hasValidatedPngDimensions = (input.png_validated === true || input.pngValidated === true)
              && Number(input.width) > 0
              && Number(input.height) > 0;
            const dimensions = mimeType === 'image/png' && !hasValidatedPngDimensions
              ? parsePngDimensions(content)
              : { width: 0, height: 0 };
            return {
              artifact_id: buildArtifactId(safeSessionId, fileName),
              artifact_kind: artifactKind,
              title,
              file_name: fileName,
              display_path: displayPath,
              absolute_path: realWrittenPath,
              language: '',
              mime_type: mimeType,
              width: Number(input.width || dimensions.width || 0),
              height: Number(input.height || dimensions.height || 0),
              editable: false,
              status: 'available',
            };
          },
        };
      },
    }, scope);
  },
};

module.exports = { artifactCreateMethods };
