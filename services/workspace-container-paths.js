'use strict';
// Row 224 Track D, slice D3 (the workspace IDE toolchains plan, section 8):
// paths and file URIs between this PC and an open dev container, both ways.
//
// The project folder on this PC (`root`) is the container's workspace folder; nothing else
// maps. A path outside the project has no name in the container (`toContainer` answers null)
// and a path outside the workspace folder has no name on this PC (`toHost` answers null).
// A file URI from the container that does not map is rewritten to the `jenny-container:`
// scheme, so nothing downstream can take a container path (`/usr/include/stdio.h`) for a file
// on this PC.

const path = require('node:path');

const { fileURLToPath, pathToFileURL } = require('node:url');

const UNMAPPED_SCHEME = 'jenny-container:';
const MAX_PATH_CHARS = 4096;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

// The path a `file:` URI names under the given path rules, or null.
function uriToPath(uri, windows) {
  try {
    return fileURLToPath(uri, { windows });
  } catch (_error) {
    return null;
  }
}

function cleanFolder(workspaceFolder) {
  const folder = String(workspaceFolder || '').replace(/\/+$/, '');
  return folder === '' ? '/' : folder;
}

/**
 * @param {object} options
 * @param {string} options.root the project folder on this PC (a real, absolute path)
 * @param {string} options.workspaceFolder the same folder inside the container (absolute, POSIX)
 * @param {string} [options.platform] this PC's platform
 */
const WINDOWS_DEVICE_RE = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\..*)?$/i;

function createContainerPaths({ root, workspaceFolder, platform = process.platform }) {
  const api = platform === 'win32' ? path.win32 : path.posix;
  const folder = cleanFolder(workspaceFolder);
  const usable = typeof root === 'string' && api.isAbsolute(root) && folder.startsWith('/');

  /** The container's name for a path on this PC, or null when it is outside the project. */
  function toContainer(hostPath) {
    if (!usable || typeof hostPath !== 'string' || hostPath.length > MAX_PATH_CHARS || !api.isAbsolute(hostPath)) return null;
    const relative = api.relative(root, hostPath);
    if (relative === '') return folder;
    if (relative === '..' || relative.startsWith(`..${api.sep}`) || api.isAbsolute(relative)) return null;
    const parts = relative.split(api.sep);
    if (parts.some((part) => part === '' || part === '.' || part === '..' || CONTROL_RE.test(part) || part.includes('/'))) return null;
    return `${folder === '/' ? '' : folder}/${parts.join('/')}`;
  }

  /** This PC's name for a path in the container, or null when it is outside the workspace folder. */
  function toHost(containerPath) {
    if (!usable || typeof containerPath !== 'string' || containerPath.length > MAX_PATH_CHARS || !containerPath.startsWith('/')) return null;
    if (CONTROL_RE.test(containerPath)) return null;
    const relative = path.posix.relative(folder, path.posix.normalize(containerPath));
    if (relative === '') return root;
    if (relative === '..' || relative.startsWith('../') || path.posix.isAbsolute(relative)) return null;
    const parts = relative.split('/');
    // A name this PC cannot hold as one path part (a backslash or a colon on Windows) does not map.
    if (parts.some((part) => part === '' || part === '.' || part === '..' || (platform === 'win32' && (/[\\:]/.test(part) || WINDOWS_DEVICE_RE.test(part) || /[. ]$/.test(part))))) return null;
    return api.join(root, ...parts);
  }

  /** A `file:` URI on this PC as the container names it, or null (not a file URI, or outside). */
  function uriToContainer(uri) {
    const hostPath = typeof uri === 'string' && uri.startsWith('file:') ? uriToPath(uri, platform === 'win32') : null;
    const inside = hostPath ? toContainer(hostPath) : null;
    return inside ? pathToFileURL(inside, { windows: false }).href : null;
  }

  /**
   * A URI from the container as this PC names it. A `file:` URI inside the workspace folder
   * maps; any other `file:` URI comes back under `jenny-container:`; other schemes are untouched.
   */
  function uriToHost(uri) {
    if (typeof uri !== 'string' || !uri.startsWith('file:')) return uri;
    const containerPath = uriToPath(uri, false);
    const hostPath = containerPath ? toHost(containerPath) : null;
    return hostPath ? pathToFileURL(hostPath, { windows: platform === 'win32' }).href : `${UNMAPPED_SCHEME}${uri.slice('file:'.length)}`;
  }

  return Object.freeze({ root, workspaceFolder: folder, toContainer, toHost, uriToContainer, uriToHost });
}

module.exports = { UNMAPPED_SCHEME, createContainerPaths };
