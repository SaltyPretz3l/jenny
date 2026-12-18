'use strict';

// Off-critical-path cleanup of obsolete V8 compile-cache version folders
// inside the resolved profile (row 203 C2).
//
// Node/Electron writes compile cache files under `<userData>/compile-cache/<ver>`
// (for example `v24.18.0` or `v22.23.2-x64-9ac5647c`). Across Electron upgrades
// older version folders remain unused on disk and add thousands of loose files
// inside the profile. This helper removes only positively identified inactive
// version directories inside `<userData>/compile-cache`, refusing links,
// junctions, unknown folder names, and uncertain containment.

const fs = require('node:fs');
const path = require('node:path');
const { removeTree } = require('../fs-remove-no-follow');

const CACHE_DIR_NAME = 'compile-cache';
const VERSION_DIR_PATTERN = /^v(\d+\.\d+\.\d+)(?:-[a-z0-9_]+-[0-9a-f]{4,32}(?:-\d{1,10})?)?$/iu;
const SEMVER_VERSION_PATTERN = /^v\d+\.\d+\.\d+$/u;

function isSameOrChildPath(parentReal, candidateReal, platform = process.platform) {
  const norm = (value) => (platform === 'win32' ? value.toLowerCase() : value);
  const rel = path.relative(norm(parentReal), norm(candidateReal));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isCurrentVersionFolder(folderName, currentVersion) {
  const name = String(folderName || '').trim();
  const ver = String(currentVersion || '').trim();
  if (!name || !ver) return true;
  return name.toLowerCase() === ver.toLowerCase()
    || name.toLowerCase().startsWith(`${ver.toLowerCase()}-`);
}

async function cleanupObsoleteCompileCache({
  userDataPath,
  currentVersion = process.version,
  fsImpl = fs,
  platform = process.platform,
  log = () => {},
} = {}) {
  const result = { removedDirs: 0, skipped: 0, reason: 'ok' };
  const root = String(userDataPath || '').trim();
  const version = String(currentVersion || '').trim();
  if (!root || !SEMVER_VERSION_PATTERN.test(version)) {
    return { ...result, reason: 'uncertain_owner' };
  }
  const realpath = (target) => (typeof fsImpl.realpathSync?.native === 'function'
    ? fsImpl.realpathSync.native(target)
    : fsImpl.realpathSync(target));

  let userDataStat;
  let realUserData;
  try {
    userDataStat = fsImpl.lstatSync(root);
    if (!userDataStat.isDirectory() || userDataStat.isSymbolicLink()) {
      return { ...result, reason: 'refused_profile_link' };
    }
    realUserData = realpath(root);
  } catch (error) {
    return { ...result, reason: error?.code === 'ENOENT' ? 'missing' : 'unreadable_profile' };
  }

  const cacheDir = path.join(root, CACHE_DIR_NAME);
  let cacheStat;
  let realCacheDir;
  try {
    cacheStat = fsImpl.lstatSync(cacheDir);
    if (!cacheStat.isDirectory() || cacheStat.isSymbolicLink()) {
      return { ...result, reason: 'refused_cache_link' };
    }
    realCacheDir = realpath(cacheDir);
  } catch (error) {
    return { ...result, reason: error?.code === 'ENOENT' ? 'missing' : 'unreadable_cache' };
  }

  if (!isSameOrChildPath(realUserData, realCacheDir, platform)) {
    return { ...result, reason: 'refused_outside_profile' };
  }

  let entries;
  try {
    entries = fsImpl.readdirSync(cacheDir, { withFileTypes: true });
  } catch (_error) {
    return { ...result, reason: 'unreadable_cache' };
  }

  for (const entry of entries) {
    const name = String(entry?.name || '');
    if (!VERSION_DIR_PATTERN.test(name)) {
      result.skipped += 1;
      continue;
    }
    if (isCurrentVersionFolder(name, version)) {
      result.skipped += 1;
      continue;
    }
    const targetPath = path.join(cacheDir, name);
    try {
      const entryStat = fsImpl.lstatSync(targetPath);
      if (!entryStat.isDirectory() || entryStat.isSymbolicLink()) {
        result.skipped += 1;
        continue;
      }
      const realTarget = realpath(targetPath);
      if (!isSameOrChildPath(realCacheDir, realTarget, platform)) {
        result.skipped += 1;
        continue;
      }
      await removeTree(targetPath, { fsImpl, retries: 2, retryDelayMs: 50 });
      result.removedDirs += 1;
    } catch (_error) {
      result.skipped += 1;
    }
  }

  if (result.removedDirs > 0) {
    try {
      log('INFO', 'compile_cache.obsolete_cleaned', {
        removedDirs: result.removedDirs,
        skipped: result.skipped,
      });
    } catch (_error) {
      /* advisory log */
    }
  }
  return result;
}

module.exports = {
  CACHE_DIR_NAME,
  VERSION_DIR_PATTERN,
  cleanupObsoleteCompileCache,
  isCurrentVersionFolder,
};
