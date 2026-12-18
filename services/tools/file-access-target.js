'use strict';

// Target inspection for row 252 desktop file access rules (services/tools/file-access-rules.js).
// Shared sync and async checks enforce protected roots, Jenny profile markers, UNC/mapped-drive
// and subst-drive refusals, and symlink/junction refusal on every save, list, and covered read.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isSensitiveBasenameBroad, isSensitiveProfileDirectoryName } = require('./sensitive-paths');

const MAX_PATH_CHARS = 4096;
const JENNY_PROFILE_MARKERS = Object.freeze(['profile-owner.json', 'host-profile.json']);
const JENNY_PROFILE_DIR_RE = /^jenny(?:[-_.\s]|$)/iu;

function foldFor(platform) {
  return platform === 'win32' ? (value) => value.toLowerCase() : (value) => value;
}

function pathApi(platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

// Is `candidate` the root itself or inside it (by whole path components)?
function isSameOrWithin(candidate, root, platform) {
  const api = pathApi(platform);
  // A relative or drive-relative spelling (`D:Ref`) is never inside anything.
  if (!root || !api.isAbsolute(candidate)) return false;
  const fold = foldFor(platform);
  const relative = api.relative(fold(api.resolve(root)), fold(api.resolve(candidate)));
  // `..notes.txt` is a name inside the root; only `..` itself or `..` plus a separator leaves it.
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${api.sep}`) && !api.isAbsolute(relative));
}

// `~`, `~/x` and `~\\x` name the user's home folder, as the sidecar reads them (desktop only).
function expandHome(rawPath, homeDir = os.homedir()) {
  if (typeof rawPath !== 'string' || !/^~(?:$|[\\/])/u.test(rawPath) || !homeDir) return rawPath;
  return homeDir + rawPath.slice(1);
}

function uniquePaths(values, api, platform) {
  const seen = new Set();
  const fold = foldFor(platform);
  const out = [];
  for (const value of values) {
    if (typeof value !== 'string' || !value || !api.isAbsolute(value)) continue;
    const resolved = api.resolve(value);
    const key = fold(resolved);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(resolved);
  }
  return out;
}

function isJennyAppDataChild(target, bases, api, platform) {
  const fold = foldFor(platform);
  const resolvedTarget = api.resolve(target);
  for (const base of bases) {
    const rel = api.relative(fold(base), fold(resolvedTarget));
    if (!rel || rel === '..' || rel.startsWith(`..${api.sep}`) || api.isAbsolute(rel)) continue;
    const first = rel.split(api.sep)[0];
    if (JENNY_PROFILE_DIR_RE.test(first)) return true;
  }
  return false;
}

function protectedSubfolders(platform, api, homeDir, appDataPath, localAppDataPath) {
  const dirs = [];
  if (platform === 'win32') {
    const roaming = uniquePaths([appDataPath, homeDir ? api.join(homeDir, 'AppData', 'Roaming') : ''], api, platform);
    const local = uniquePaths([localAppDataPath, homeDir ? api.join(homeDir, 'AppData', 'Local') : ''], api, platform);
    for (const base of roaming) {
      for (const rel of [
        'GitHub CLI', 'Mozilla/Firefox', 'Opera Software',
        'Microsoft/Credentials', 'Microsoft/Protect', 'Microsoft/Vault', 'jenny', 'jenny-cli',
      ]) {
        dirs.push(api.join(base, rel));
      }
    }
    for (const base of local) {
      for (const rel of [
        'Google/Chrome/User Data', 'Microsoft/Edge/User Data', 'BraveSoftware/Brave-Browser/User Data',
        'Chromium/User Data', 'Vivaldi/User Data', 'Opera Software', 'Mozilla/Firefox',
        'Microsoft/Credentials', 'Microsoft/Vault', 'jenny', 'jenny-cli',
      ]) {
        dirs.push(api.join(base, rel));
      }
    }
    return { dirs, jennyBases: [...roaming, ...local] };
  }
  if (platform === 'darwin') {
    const appSupport = uniquePaths([appDataPath, homeDir ? api.join(homeDir, 'Library', 'Application Support') : ''], api, platform);
    if (homeDir) {
      dirs.push(api.join(homeDir, 'Library', 'Keychains'), api.join(homeDir, '.jenny-cli'));
    }
    for (const base of appSupport) {
      for (const rel of ['Google/Chrome', 'Firefox', 'Mozilla', 'Microsoft Edge', 'BraveSoftware', 'Chromium', 'Vivaldi', 'jenny', 'jenny-cli']) {
        dirs.push(api.join(base, rel));
      }
    }
    return { dirs, jennyBases: appSupport };
  }
  if (homeDir) {
    for (const rel of ['.local/share/keyrings', '.mozilla', '.pki', '.password-store', '.jenny-cli']) {
      dirs.push(api.join(homeDir, rel));
    }
  }
  if (appDataPath && api.isAbsolute(appDataPath)) dirs.push(appDataPath);
  return { dirs, jennyBases: uniquePaths([appDataPath, homeDir ? api.join(homeDir, '.config') : ''], api, platform) };
}

function dirHasJennyMarker(dirPath, api, fsImpl) {
  for (const marker of JENNY_PROFILE_MARKERS) {
    try {
      if (fsImpl.lstatSync(api.join(dirPath, marker)).isFile()) return true;
    } catch { /* not present */ }
  }
  return false;
}

function hasJennyProfileMarker(realTarget, kind, api, fsImpl, { scanChildren = true } = {}) {
  let cursor = kind === 'folder' ? realTarget : api.dirname(realTarget);
  for (let depth = 0; depth < 64 && cursor; depth += 1) {
    if (dirHasJennyMarker(cursor, api, fsImpl)) return true;
    const parent = api.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  if (!scanChildren || kind !== 'folder' || typeof fsImpl.readdirSync !== 'function') return false;
  try {
    const entries = fsImpl.readdirSync(realTarget, { withFileTypes: true }).slice(0, 256);
    for (const entry of entries) {
      if (entry.isDirectory() && dirHasJennyMarker(api.join(realTarget, entry.name), api, fsImpl)) {
        return true;
      }
    }
  } catch { /* unreadable or synthetic fsImpl */ }
  return false;
}

// JB-102: on a covered read under a folder rule, check every directory between the requested
// path and the rule folder (catching portable Jenny profiles at any depth without scanning
// sibling children).
function hasJennyProfileMarkerBetween(requestedPath, stopDir, { platform = process.platform, fsImpl = fs } = {}) {
  const api = pathApi(platform);
  const fold = foldFor(platform);
  const stopFold = fold(api.resolve(stopDir));
  let cursor = api.resolve(requestedPath);
  for (let depth = 0; depth < 64 && cursor; depth += 1) {
    if (fold(cursor) === stopFold) return false;
    if (dirHasJennyMarker(cursor, api, fsImpl)) return true;
    const parent = api.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return false;
}

// The one target check, used when a rule is saved, when Settings lists it and on every read.
function protectedTarget(target, kind, platform, homeDir, userDataPath, appDataPath, localAppDataPath) {
  const api = pathApi(platform);
  const folder = kind === 'folder';
  const within = (child, parent) => isSameOrWithin(child, parent, platform);
  if (userDataPath && (within(target, userDataPath) || (folder && within(userDataPath, target)))) return true;
  const parts = target.split(api.sep);
  if (!folder && isSensitiveBasenameBroad(parts.pop())) return true;
  if (parts.some(isSensitiveProfileDirectoryName)) return true;
  const { dirs, jennyBases } = protectedSubfolders(platform, api, homeDir, appDataPath, localAppDataPath);
  if (dirs.some((dir) => within(target, dir) || (folder && within(dir, target)))) return true;
  if (isJennyAppDataChild(target, jennyBases, api, platform)) return true;
  if (!folder) return false;
  const roots = [homeDir, appDataPath, localAppDataPath];
  if (platform === 'win32' && homeDir) roots.push(...['AppData', 'AppData/Roaming', 'AppData/Local', 'AppData/LocalLow']
    .map((part) => api.join(homeDir, part)));
  if (platform === 'darwin' && homeDir) roots.push(api.join(homeDir, 'Library'), api.join(homeDir, 'Library/Application Support'));
  if (platform !== 'win32' && platform !== 'darwin' && homeDir) roots.push(api.join(homeDir, '.local'), api.join(homeDir, '.local/share'));
  return roots.some((root) => root && within(root, target));
}

function hasLinkComponent(target, api, fsImpl) {
  const root = api.parse(target).root;
  let cursor = target;
  for (let depth = 0; depth < 64 && cursor && cursor !== root; depth += 1) {
    try {
      if (fsImpl.lstatSync(cursor).isSymbolicLink()) return true;
    } catch {
      return true;
    }
    const parent = api.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return false;
}

async function hasLinkComponentAsync(target, api, fsPromises) {
  const root = api.parse(target).root;
  let cursor = target;
  for (let depth = 0; depth < 64 && cursor && cursor !== root; depth += 1) {
    try {
      if ((await fsPromises.lstat(cursor)).isSymbolicLink()) return true;
    } catch {
      return true;
    }
    const parent = api.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return false;
}

async function dirHasJennyMarkerAsync(dirPath, api, fsPromises) {
  for (const marker of JENNY_PROFILE_MARKERS) {
    try {
      if ((await fsPromises.lstat(api.join(dirPath, marker))).isFile()) return true;
    } catch { /* not present */ }
  }
  return false;
}

async function hasJennyProfileMarkerAsync(realTarget, kind, api, fsPromises, { scanChildren = true } = {}) {
  let cursor = kind === 'folder' ? realTarget : api.dirname(realTarget);
  for (let depth = 0; depth < 64 && cursor; depth += 1) {
    if (await dirHasJennyMarkerAsync(cursor, api, fsPromises)) return true;
    const parent = api.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  if (!scanChildren || kind !== 'folder' || typeof fsPromises.readdir !== 'function') return false;
  try {
    const entries = (await fsPromises.readdir(realTarget, { withFileTypes: true })).slice(0, 256);
    for (const entry of entries) {
      if (entry.isDirectory() && await dirHasJennyMarkerAsync(api.join(realTarget, entry.name), api, fsPromises)) {
        return true;
      }
    }
  } catch { /* unreadable or synthetic fsPromises */ }
  return false;
}

async function hasJennyProfileMarkerBetweenAsync(requestedPath, stopDir, {
  platform = process.platform, fsImpl = fs, fsPromises = null,
} = {}) {
  const promises = fsPromises || (fsImpl && fsImpl.promises) || (fsImpl === fs ? fs.promises : null);
  if (!promises || typeof promises.lstat !== 'function') {
    return hasJennyProfileMarkerBetween(requestedPath, stopDir, { platform, fsImpl });
  }
  const api = pathApi(platform);
  const fold = foldFor(platform);
  const stopFold = fold(api.resolve(stopDir));
  let cursor = api.resolve(requestedPath);
  for (let depth = 0; depth < 64 && cursor; depth += 1) {
    if (fold(cursor) === stopFold) return false;
    if (await dirHasJennyMarkerAsync(cursor, api, promises)) return true;
    const parent = api.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return false;
}

function validateRawTarget(rawPath, {
  homeDir = os.homedir(), userDataPath, appDataPath, localAppDataPath, kind = 'file', rootPaths = [], platform = process.platform,
}) {
  if (typeof rawPath !== 'string' || !rawPath || rawPath.length > MAX_PATH_CHARS || rawPath.includes('\0')) {
    return { ok: false, reason: 'invalid_path' };
  }
  const api = pathApi(platform);
  if (!api.isAbsolute(rawPath)) return { ok: false, reason: 'not_absolute' };
  // UNC shares and device namespaces (\\server\share, \\?\, \\.\) are refused on Windows.
  if (platform === 'win32' && /^[\\/]{2}/u.test(rawPath)) return { ok: false, reason: 'network_or_device_path' };
  const normalized = api.resolve(rawPath);
  if (rootPaths.some((root) => isSameOrWithin(normalized, root, platform))) return { ok: false, reason: 'inside_project' };
  // A whole drive or filesystem root is not one folder of reference material.
  if (kind === 'folder' && api.parse(normalized).root === normalized) return { ok: false, reason: 'too_broad' };
  if (protectedTarget(normalized, kind, platform, homeDir, userDataPath, appDataPath, localAppDataPath)) {
    return { ok: false, reason: 'too_broad' };
  }
  return { ok: true, normalized, api };
}

function validateResolvedBasics(normalized, real, status, { kind, api, platform }) {
  // JB-090: a mapped network drive on Windows resolves to its UNC share (\\server\share\...).
  if (platform === 'win32' && /^[\\/]{2}/u.test(real)) return { ok: false, reason: 'network_or_device_path' };
  const fold = foldFor(platform);
  if (fold(real) !== fold(normalized)) {
    return {
      ok: false,
      reason: 'mismatch',
      differentDriveRoot: platform === 'win32' && fold(api.parse(real).root) !== fold(api.parse(normalized).root),
    };
  }
  const plain = kind === 'folder' ? status.isDirectory() : status.isFile();
  if (status.isSymbolicLink() || !plain) return { ok: false, reason: kind === 'folder' ? 'not_folder' : 'not_regular_file' };
  return { ok: true, path: real };
}

function refusalMessage(kind, reason) {
  switch (reason) {
    case 'network_or_device_path':
      return 'Network shares and mapped network drives cannot be allowed. Choose a local folder or file.';
    case 'subst_drive':
      return 'Substituted drive letters cannot be allowed. Choose the real folder or file on its local drive.';
    case 'link_in_path':
      return 'Shortcuts, symlinks, and junctions cannot be allowed. Choose the real folder or file instead.';
    case 'inside_project':
      return 'This is already inside the project folder.';
    case 'not_found':
      return `The ${kind} could not be found.`;
    case 'unreadable':
      return `The ${kind} could not be read.`;
    case 'not_folder':
      return 'Choose a folder, not a file.';
    case 'not_regular_file':
      return 'Choose a plain file.';
    default:
      return `The ${kind} cannot be allowed (${reason}).`;
  }
}

// `kind` is 'file' or 'folder'. Returns { ok: true, path } with the real path, or { ok: false, reason }.
function inspectExternalTarget(rawPath, {
  homeDir = os.homedir(), userDataPath, appDataPath, localAppDataPath, kind = 'file', rootPaths = [],
  fsImpl = fs, platform = process.platform, scanChildren = true,
} = {}) {
  const pre = validateRawTarget(rawPath, {
    homeDir, userDataPath, appDataPath, localAppDataPath, kind, rootPaths, platform,
  });
  if (!pre.ok) return pre;
  const { normalized, api } = pre;
  let real;
  let status;
  try {
    real = fsImpl.realpathSync.native(normalized);
    status = fsImpl.lstatSync(real);
  } catch (error) {
    return { ok: false, reason: error?.code === 'ENOENT' ? 'not_found' : 'unreadable' };
  }
  const checked = validateResolvedBasics(normalized, real, status, { kind, api, platform });
  if (!checked.ok) {
    if (checked.reason === 'mismatch') {
      return { ok: false, reason: checked.differentDriveRoot && !hasLinkComponent(normalized, api, fsImpl) ? 'subst_drive' : 'link_in_path' };
    }
    return checked;
  }
  if (hasJennyProfileMarker(real, kind, api, fsImpl, { scanChildren })) return { ok: false, reason: 'too_broad' };
  return { ok: true, path: real };
}

// JB-090: async twin of inspectExternalTarget so Settings list and covered read checks
// never run synchronous realpath/lstat on the Electron main-process event loop.
async function inspectExternalTargetAsync(rawPath, {
  homeDir = os.homedir(), userDataPath, appDataPath, localAppDataPath, kind = 'file', rootPaths = [],
  fsImpl = fs, fsPromises = null, platform = process.platform, scanChildren = true,
} = {}) {
  const promises = fsPromises || (fsImpl && fsImpl.promises) || (fsImpl === fs ? fs.promises : null);
  if (!promises || typeof promises.realpath !== 'function' || typeof promises.lstat !== 'function') {
    return inspectExternalTarget(rawPath, {
      homeDir, userDataPath, appDataPath, localAppDataPath, kind, rootPaths, fsImpl, platform, scanChildren,
    });
  }
  const pre = validateRawTarget(rawPath, {
    homeDir, userDataPath, appDataPath, localAppDataPath, kind, rootPaths, platform,
  });
  if (!pre.ok) return pre;
  const { normalized, api } = pre;
  let real;
  let status;
  try {
    real = await promises.realpath(normalized);
    status = await promises.lstat(real);
  } catch (error) {
    return { ok: false, reason: error?.code === 'ENOENT' ? 'not_found' : 'unreadable' };
  }
  const checked = validateResolvedBasics(normalized, real, status, { kind, api, platform });
  if (!checked.ok) {
    if (checked.reason === 'mismatch') {
      const isSubst = checked.differentDriveRoot && !(await hasLinkComponentAsync(normalized, api, promises));
      return { ok: false, reason: isSubst ? 'subst_drive' : 'link_in_path' };
    }
    return checked;
  }
  if (await hasJennyProfileMarkerAsync(real, kind, api, promises, { scanChildren })) return { ok: false, reason: 'too_broad' };
  return { ok: true, path: real };
}

module.exports = {
  MAX_PATH_CHARS,
  expandHome,
  foldFor,
  hasJennyProfileMarkerBetween,
  hasJennyProfileMarkerBetweenAsync,
  inspectExternalTarget,
  inspectExternalTargetAsync,
  isSameOrWithin,
  pathApi,
  refusalMessage,
};
