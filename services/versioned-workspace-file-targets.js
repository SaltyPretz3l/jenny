/* services/versioned-workspace-file-targets.js - root and target path resolution methods of
 * VersionedWorkspaceFileService (lexical path gate, realpath containment, root and target
 * identity revalidation), extracted for the file-size ceiling. Installed on the service prototype
 * (installPrototypeMethods) so the class surface and test stubs stay unchanged. Containment checks
 * live with the resolution code that relies on them. */
'use strict';

const {
  WORKSPACE_FS_ERROR_CODES: VERSIONED_WORKSPACE_FILE_ERROR_CODES,
  workspaceFsError,
} = require('./workspace-ide-errors');
const { sameFileIdentity } = require('./versioned-workspace-file-bytes');
const { buildPathHint } = require('./versioned-workspace-file-replace');

const targetMethods = {
  _normalizeRelPath(value) {
    if (typeof value !== 'string') {
      throw workspaceFsError(
        VERSIONED_WORKSPACE_FILE_ERROR_CODES.PATH_INVALID,
        'Path must be a workspace-relative string.'
      );
    }
    // Whitespace in a name is identity: the path is never trimmed (typed-input callers trim first).
    const raw = value.replace(/\\/g, '/');
    const lead = raw.trimStart();
    if (!lead || raw.includes('\0') || lead.startsWith('/') || /^[A-Za-z]:/.test(lead)) {
      throw workspaceFsError(
        VERSIONED_WORKSPACE_FILE_ERROR_CODES.PATH_INVALID,
        'Path must be a workspace-relative path.'
      );
    }
    const segments = raw.split('/').filter((segment) => segment && segment !== '.');
    if (!segments.length || segments.some((segment) => segment === '..')) {
      throw workspaceFsError(
        VERSIONED_WORKSPACE_FILE_ERROR_CODES.PATH_INVALID,
        'Path must stay inside the workspace.'
      );
    }
    if (this._platform === 'win32' && segments.some((segment) => /[. ]$/.test(segment))) {
      throw workspaceFsError(
        VERSIONED_WORKSPACE_FILE_ERROR_CODES.PATH_INVALID,
        'A name can\'t end with a space or a period on Windows.'
      );
    }
    return segments.join('/');
  },

  _pathComparable(value) {
    const resolved = this._path.resolve(value);
    return this._platform === 'win32' ? resolved.toLowerCase() : resolved;
  },

  _samePath(left, right) {
    return this._pathComparable(left) === this._pathComparable(right);
  },

  _isInside(rootPath, targetPath) {
    const relative = this._path.relative(rootPath, targetPath);
    if (!relative) return true;
    return !relative.startsWith(`..${this._path.sep}`)
      && relative !== '..'
      && !this._path.isAbsolute(relative);
  },

  _displayPath(rootPath, targetPath) {
    const relative = this._path.relative(rootPath, targetPath).replace(/\\/g, '/');
    if (!relative || relative === '..' || relative.startsWith('../')) {
      throw workspaceFsError(
        VERSIONED_WORKSPACE_FILE_ERROR_CODES.PATH_OUTSIDE_ROOT,
        'Path resolves outside the workspace root.'
      );
    }
    return relative;
  },

  _pathKey(displayPath) {
    return this._platform === 'win32' ? displayPath.toLowerCase() : displayPath;
  },

  async _prepareRoot(lease) {
    const configuredPath = String(lease.context.rootPath);
    let realPath;
    let stats;
    try {
      realPath = await this._step(lease, () => this._fs.realpath(configuredPath));
      stats = await this._step(lease, () => this._fs.stat(realPath));
    } catch (error) {
      if (this._structured(error)) throw error;
      throw this._rootError('root_unavailable');
    }
    if (!stats.isDirectory()) throw this._rootError('root_not_directory');
    return { configuredPath, realPath, stats };
  },

  async _revalidateRoot(root, lease) {
    let currentRealPath;
    let currentStats;
    try {
      currentRealPath = await this._step(lease, () => this._fs.realpath(root.configuredPath));
      currentStats = await this._step(lease, () => this._fs.stat(currentRealPath));
    } catch (error) {
      if (this._structured(error)) throw error;
      throw this._rootError('root_unavailable');
    }
    if (!this._samePath(currentRealPath, root.realPath)
      || !currentStats.isDirectory()
      || !sameFileIdentity(root.stats, currentStats)) {
      throw this._rootError('root_identity_changed');
    }
  },

  async _resolveTarget(root, relPath, lease) {
    const candidatePath = this._path.resolve(root.configuredPath, ...relPath.split('/'));
    if (!this._isInside(root.configuredPath, candidatePath)) {
      throw workspaceFsError(
        VERSIONED_WORKSPACE_FILE_ERROR_CODES.PATH_OUTSIDE_ROOT,
        'Path resolves outside the workspace root.',
        buildPathHint(relPath)
      );
    }
    let realPath;
    try {
      realPath = await this._step(lease, () => this._fs.realpath(candidatePath));
    } catch (error) {
      if (this._structured(error)) throw error;
      if (error?.code === 'ENOENT') {
        throw workspaceFsError(
          VERSIONED_WORKSPACE_FILE_ERROR_CODES.NOT_FOUND,
          'File not found in the workspace.',
          buildPathHint(relPath)
        );
      }
      throw this._ioError('resolve', relPath, error);
    }
    if (!this._isInside(root.realPath, realPath)) {
      throw workspaceFsError(
        VERSIONED_WORKSPACE_FILE_ERROR_CODES.PATH_OUTSIDE_ROOT,
        'Path resolves outside the workspace root.',
        buildPathHint(relPath)
      );
    }
    const displayPath = this._displayPath(root.realPath, realPath);
    return {
      requestedPath: relPath,
      candidatePath,
      realPath,
      displayPath,
      pathKey: this._pathKey(displayPath),
    };
  },

  async _revalidateTarget(root, target, handleStats, lease) {
    await this._revalidateRoot(root, lease);
    let currentRealPath;
    let currentStats;
    try {
      currentRealPath = await this._step(lease, () => this._fs.realpath(target.candidatePath));
      if (!this._isInside(root.realPath, currentRealPath)) {
        throw workspaceFsError(
          VERSIONED_WORKSPACE_FILE_ERROR_CODES.PATH_OUTSIDE_ROOT,
          'Path resolves outside the workspace root.',
          buildPathHint(target.requestedPath)
        );
      }
      currentStats = await this._step(lease, () => this._fs.stat(currentRealPath));
    } catch (error) {
      if (this._structured(error)) throw error;
      if (error?.code === 'ENOENT') {
        throw workspaceFsError(
          VERSIONED_WORKSPACE_FILE_ERROR_CODES.WRITE_CONFLICT,
          'The file identity changed while it was open.',
          buildPathHint(target.requestedPath)
        );
      }
      throw this._ioError('revalidate', target.requestedPath, error);
    }
    if (!this._samePath(currentRealPath, target.realPath) || !sameFileIdentity(handleStats, currentStats)) {
      throw workspaceFsError(
        VERSIONED_WORKSPACE_FILE_ERROR_CODES.WRITE_CONFLICT,
        'The file identity changed while it was open.',
        buildPathHint(target.requestedPath)
      );
    }
  },
};

module.exports = { targetMethods };
