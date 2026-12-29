'use strict';

const nodeFs = require('node:fs');
const nodePath = require('node:path');

const { TOOL_ERROR_CODES } = require('../backend/error-codes');

const TOOL_DISABLED_CODE = TOOL_ERROR_CODES.DISABLED;

class ToolPathPolicyError extends Error {
  constructor(message, { code = TOOL_DISABLED_CODE, retryable = false } = {}) {
    super(message);
    this.name = 'ToolPathPolicyError';
    this.code = code;
    this.retryable = retryable;
  }
}

// Whether a resolved path names another PC, outside a project that is itself on a share. Looking one up connects to that
// PC and offers it the user's sign-in, so it is told from its text, before any realpath (JB-603).
function isOutsideNetworkPath(resolved, root, api = nodePath) {
  if (api.sep !== '\\' || !/^[\\/]{2}/.test(resolved)) return false;
  const relative = api.relative(root, resolved);
  return api.isAbsolute(relative) || relative.split(api.sep)[0] === '..';
}

const MAX_LINK_HOPS = 64; // Windows follows 63

// The first link on the way to `target`: { at, named, rest }, or null.
function firstLink(target, fs) {
  const { root: anchor } = nodePath.parse(target);
  const parts = target.slice(anchor.length).split(nodePath.sep).filter(Boolean);
  let at = anchor;
  for (const [index, part] of parts.entries()) {
    at = nodePath.join(at, part);
    try {
      if (fs.lstatSync(at).isSymbolicLink()) return { at, named: fs.readlinkSync(at), rest: parts.slice(index + 1) };
    } catch (_error) { return null; } // missing: nothing further to follow
  }
  return null;
}

/**
 * Whether `target` names another PC or a link on the way to it does, read without following one: a cloned project can
 * hold such a link (JB-603). The sidecar's twin is `leads_to_other_pc`.
 */
function leadsToOtherPc(target, root, fs = nodeFs) {
  if (nodePath.sep !== '\\') return false;
  let current = nodePath.resolve(target);
  for (let hop = 0; hop < MAX_LINK_HOPS; hop += 1) {
    if (isOutsideNetworkPath(current, root)) return true;
    const link = firstLink(current, fs);
    if (!link) return false;
    current = nodePath.resolve(nodePath.dirname(link.at), link.named.replace(/^\\\\\?\\(?=[A-Za-z]:)/, ''), ...link.rest);
  }
  return true; // a link to itself, or more links than Windows follows: never looked up (JB-640)
}

function normalizeWorkingDirectory(context) {
  const raw = context && typeof context === 'object' ? context.workingDirectory : undefined;
  const normalized = typeof raw === 'string' ? raw.trim() : raw;
  return normalized || null;
}

function requireWorkingDirectory(context) {
  const normalized = normalizeWorkingDirectory(context);
  if (!normalized) {
    throw new ToolPathPolicyError(
      'tools workspace root is not configured; filesystem tools are blocked'
    );
  }
  return normalized;
}

class ToolPathPolicy {
  constructor({ fs, path }) {
    this._fs = fs;
    this._path = path;
  }

  resolvePath(requestedPath, context) {
    const workingDirectory = requireWorkingDirectory(context);
    if (!requestedPath) {
      throw new Error('Path is required');
    }
    const p = this._path;
    const resolved = p.isAbsolute(requestedPath)
      ? p.resolve(requestedPath)
      : p.resolve(workingDirectory, requestedPath);
    return resolved;
  }

  async assertInsideRoot(resolvedPath, context) {
    const workingDirectory = requireWorkingDirectory(context);
    const fs = this._fs;
    const p = this._path;
    if (isOutsideNetworkPath(resolvedPath, workingDirectory, p) || leadsToOtherPc(resolvedPath, workingDirectory)) {
      throw new Error(`Path "${resolvedPath}" resolves outside the working directory "${workingDirectory}"`);
    }
    const rootReal = await this._realpathSafe(workingDirectory);

    let targetReal;
    try {
      targetReal = await fs.realpath(resolvedPath);
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        targetReal = await this._realpathForNewPath(resolvedPath);
      } else {
        throw error;
      }
    }

    const rootNorm = this._normalizeForComparison(rootReal);
    const targetNorm = this._normalizeForComparison(targetReal);
    const sepLower = p.sep.toLowerCase();
    const prefix = rootNorm.endsWith(sepLower) ? rootNorm : rootNorm + sepLower;

    if (targetNorm !== rootNorm && !targetNorm.startsWith(prefix)) {
      throw new Error(
        `Path "${resolvedPath}" resolves outside the working directory "${workingDirectory}"`
      );
    }

    return targetReal;
  }

  async _realpathSafe(targetPath) {
    try {
      return await this._fs.realpath(targetPath);
    } catch {
      return this._path.resolve(targetPath);
    }
  }

  async _realpathForNewPath(targetPath) {
    const p = this._path;
    const fs = this._fs;
    let current = targetPath;
    const trailing = [];

    while (current !== p.dirname(current)) {
      try {
        const real = await fs.realpath(current);
        let result = real;
        for (let i = trailing.length - 1; i >= 0; i--) {
          result = p.join(result, trailing[i]);
        }
        return result;
      } catch (error) {
        if (error && error.code === 'ENOENT') {
          trailing.push(p.basename(current));
          current = p.dirname(current);
          continue;
        }
        throw error;
      }
    }

    return targetPath;
  }

  _normalizeForComparison(filePath) {
    const normalized = this._path.resolve(filePath);
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
  }
}

module.exports = {
  ToolPathPolicy,
  TOOL_DISABLED_CODE,
  isOutsideNetworkPath,
  leadsToOtherPc,
  normalizeWorkingDirectory,
};
