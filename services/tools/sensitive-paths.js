'use strict';
// Row 214 S1: the one list of credential-like names kept away from models. The data lives in
// sensitive-paths.json beside this file; the Python sidecar reads the same file
// (sidecar/ai/tools/sensitive_paths.py), and tests/fixtures/sensitive-path-cases.json holds both
// readers to the same answers. Two basename tiers: the core tier refuses attachments; the broad
// tier (core plus *credentials* and *secret*) only hides a change review's contents, because it
// would wrongly refuse an attachment such as secret-santa.pdf. Two folder tiers: directory_names are
// credential stores wherever they sit; profile_directory_names (.config) are sensitive only in a path
// on the owner's machine (attachments), because a project may keep its own .config folder.
// A missing, unreadable or wrongly shaped list fails closed: every non-empty name is sensitive. A
// failed read of the shipped list is logged once and tried again after RELOAD_MS, so one locked
// read does not refuse every file until a restart.

const path = require('node:path');

const LIST_KEYS = [
  'directory_names', 'profile_directory_names', 'exact_names', 'allowed_exact_names', 'basename_globs', 'broad_basename_globs',
];
// `*` is the only wildcard; `?` and brackets mean something to Python's fnmatch, so they are refused.
const UNSUPPORTED_GLOB_CHARS = /[?[\]]/;
// A well-formed list with nothing in one of these would mark nothing sensitive, so it is refused too.
const REQUIRED_KEYS = ['directory_names', 'exact_names', 'basename_globs'];

function isListOfNames(value) {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string' && entry !== ''
    && entry === foldName(entry) && !UNSUPPORTED_GLOB_CHARS.test(entry));
}

function globPattern(glob) {
  return new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`, 's');
}

// The compiled list, or null when the payload is not a version 1 list of lower-case names.
function compileSensitivePathList(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.version !== 1) return null;
  if (!LIST_KEYS.every((key) => isListOfNames(payload[key]))) return null;
  if (!REQUIRED_KEYS.every((key) => payload[key].length > 0)) return null;
  return {
    directories: new Set(payload.directory_names),
    profileDirectories: new Set([...payload.directory_names, ...payload.profile_directory_names]),
    exact: new Set(payload.exact_names),
    allowedExact: new Set(payload.allowed_exact_names),
    core: payload.basename_globs.map(globPattern),
    broad: payload.broad_basename_globs.map(globPattern),
  };
}

// Any UTF-16 code unit past ASCII (no u flag: an astral character is two such units).
const NON_ASCII = /[\u0080-\uffff]/;

// The spelling the sandbox compares (NFKC, upper, lower): `.\u017fsh` is `.ssh`.
function foldName(name) {
  return name.normalize('NFKC').toUpperCase().toLowerCase();
}

// The spellings to test: the lower-cased name, plus its fold when that differs. The fold only adds
// matches. Alone it could drop one: `id_rsa` plus a combining accent folds to `id_rs\u00e1` and
// would stop matching `id_rsa*`.
function nameForms(name) {
  if (typeof name !== 'string' || !name) return [];
  const lowered = name.toLowerCase();
  if (!NON_ASCII.test(name)) return [lowered]; // the fold of plain ASCII is its lower case
  const folded = foldName(name);
  return folded === lowered ? [lowered] : [lowered, folded];
}

function createMatcher(getList) {
  const isCore = (list, name) => !list.allowedExact.has(name)
    && (list.exact.has(name) || list.core.some((pattern) => pattern.test(name)));
  // Each check: a non-string or empty name is not sensitive; with no valid list, any other name is.
  const check = (test) => (name) => {
    const forms = nameForms(name);
    if (!forms.length) return false;
    const list = getList();
    return !list || forms.some((form) => test(list, form));
  };
  return {
    isSensitiveDirectoryName: check((list, name) => list.directories.has(name)),
    isSensitiveProfileDirectoryName: check((list, name) => list.profileDirectories.has(name)),
    isSensitiveBasename: check(isCore),
    isSensitiveBasenameBroad: check((list, name) => !list.allowedExact.has(name)
      && (isCore(list, name) || list.broad.some((pattern) => pattern.test(name)))),
  };
}

/**
 * A matcher over the list at `jsonPath` (an absolute path to a `.json` file), read once. The test
 * seam for the fail-closed cases; production code uses the module-level functions below.
 */
function loadSensitivePathMatcher(jsonPath) {
  let list = null;
  if (typeof jsonPath === 'string' && path.isAbsolute(jsonPath) && jsonPath.endsWith('.json')) {
    try { list = compileSensitivePathList(require(jsonPath)); } catch { list = null; }
  }
  return createMatcher(() => list);
}

// How long a failed read of the shipped list stands before it is tried again.
const RELOAD_MS = 30000;

// The shipped list through `read` (which returns the parsed JSON or throws), with the retry rule.
function createReloadingList(read, { now = Date.now, warn = console.warn } = {}) {
  let list;
  let retryAt = 0;
  let warned = false;
  return () => {
    if (list || (list === null && now() < retryAt)) return list;
    try { list = compileSensitivePathList(read()); } catch { list = null; }
    if (!list) {
      retryAt = now() + RELOAD_MS;
      if (!warned) {
        warned = true;
        warn('sensitive path list could not be read; every name is treated as sensitive until it loads');
      }
    }
    return list;
  };
}

function readShippedList() {
  // A parsed but wrongly shaped file stays in the require cache: drop it so the retry reads the disk.
  try { delete require.cache[require.resolve('./sensitive-paths.json')]; } catch { /* nothing cached */ }
  return require('./sensitive-paths.json');
}

const defaultMatcher = createMatcher(createReloadingList(readShippedList));
const {
  isSensitiveDirectoryName, isSensitiveProfileDirectoryName, isSensitiveBasename, isSensitiveBasenameBroad,
} = defaultMatcher;

// The name Windows would open for `part`: no `:stream` suffix, no trailing dots or spaces.
function foldedPart(part) {
  return typeof part === 'string' ? part.split(':', 1)[0].replace(/[. ]+$/u, '') : '';
}

/**
 * Whether a file's folder-relative path names a credential file (row 214 S3, S4 and Q7): the core
 * tier on the last part, or a credential folder name on any part. A folder is never matched against
 * the file globs, so a `.env/` virtual environment stays readable. The same rule as
 * is_sensitive_file_parts in sidecar/ai/tools/sensitive_paths.py.
 */
function isSensitiveFileParts(parts, matcher = defaultMatcher) {
  if (!Array.isArray(parts)) return false;
  const names = parts.map(foldedPart).filter((name) => name && name !== '.');
  if (!names.length) return false;
  return matcher.isSensitiveBasename(names[names.length - 1]) || names.some(matcher.isSensitiveDirectoryName);
}

function isSensitiveFilePath(relativePath) {
  return typeof relativePath === 'string' && isSensitiveFileParts(relativePath.split(/[\\/]+/u));
}

module.exports = {
  isSensitiveBasename, isSensitiveBasenameBroad, isSensitiveDirectoryName, isSensitiveProfileDirectoryName,
  isSensitiveFileParts, isSensitiveFilePath, loadSensitivePathMatcher, createReloadingList, RELOAD_MS,
};
