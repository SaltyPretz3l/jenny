'use strict';

// Row 216 phase 2: downloaded models, engines and runtimes may live in a storage root
// of their own (`storage.modelsFolder`, resolved by services/main/storage-roots.js)
// instead of the profile folder. These are the path rules the data lifecycle shares:
// when the root is the profile, everything behaves as before; when it is separate,
// usage reads it, cleanup never touches it by accident, and the uninstall assistant
// can remove its three folders (and nothing else in it) on an explicit choice.

const fs = require('node:fs');
const path = require('node:path');

// The only folders under a storage root that Jenny owns and may remove.
const STORAGE_ROOT_CHILDREN = Object.freeze(['models', 'engines', 'runtimes']);

function key(value, platform) {
  const resolved = path.resolve(String(value || ''));
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSameLocation(left, right, platform = process.platform) {
  return key(left, platform) === key(right, platform);
}

// True when `target` is `root` or sits below it (lexical, after resolving both).
function isWithinOrEqual(root, target, platform = process.platform) {
  const relative = path.relative(key(root, platform), key(target, platform));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

// The storage root, resolved, when it is a folder of its own: an absolute path that is not
// the profile. Otherwise ''.
function separateStorageRoot(userDataPath, storageRoot, platform = process.platform) {
  const root = String(storageRoot || '').trim();
  if (!String(userDataPath || '').trim() || !root || !path.isAbsolute(root)) return '';
  return isSameLocation(userDataPath, root, platform) ? '' : path.resolve(root);
}

// The same check on real paths, for links and junctions on either path. A path that
// does not exist yet keeps its lexical form.
function realOrResolved(target) {
  try {
    return fs.realpathSync.native(target);
  } catch (_error) {
    return path.resolve(target);
  }
}

// True when one path is the other, inside it, or contains it (removing either would
// take the other with it), by lexical path or by real path.
function pathsOverlap(left, right, platform = process.platform) {
  if (isWithinOrEqual(left, right, platform) || isWithinOrEqual(right, left, platform)) return true;
  const realLeft = realOrResolved(left);
  const realRight = realOrResolved(right);
  return isWithinOrEqual(realLeft, realRight, platform) || isWithinOrEqual(realRight, realLeft, platform);
}

module.exports = {
  STORAGE_ROOT_CHILDREN,
  isSameLocation,
  isWithinOrEqual,
  pathsOverlap,
  separateStorageRoot,
};
