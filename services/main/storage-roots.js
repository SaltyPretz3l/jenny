'use strict';

// Where downloaded models, engines and runtimes live (row 216 phase 2): the three
// folders `models`, `engines` and `runtimes` under one storage root. The root is
// `storage.modelsFolder` from shell-config.json when set, else the profile folder
// (as before). main.js resolves it once per launch, after the profile location and
// before the boot gate; a change takes effect at the next launch.
//
// An unusable folder (not a local drive path, a link or junction, not a folder)
// blocks the launch with a dialog, like an invalid JENNY_PROFILE_DIR: Jenny never
// falls back to the profile and never writes models anywhere else. A folder that
// does not exist yet is created at first use (each owner makes its own subfolder).
// The setting is written only by main-side tools (scripts/dev/storage-move/), never
// by a renderer patch (services/shell-config-storage.js).

const fs = require('fs');
const path = require('path');
const { isLocalAbsolutePath } = require('../shared/local-absolute-path');
const { shouldAutoStartMainProcess } = require('./main-process-policy');
const { profileDirProblem, samePath } = require('./profile-location');
const { MODELS_FOLDER_MAX_LENGTH } = require('../shell-config-storage');

const CONFIG_FILE = 'shell-config.json';
const CONFIG_MAX_BYTES = 16 * 1024 * 1024;
const BOM = new RegExp(`^${String.fromCharCode(0xfeff)}`);

let resolvedRoot = null;

const READ_ATTEMPTS = 3;
const READ_RETRY_MS = 50;

function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// The raw setting from shell-config.json: '' when the file is missing or holds no
// setting, null when it exists but cannot be read (a lock held past three tries),
// which blocks the launch: reading it as "no setting" would put models in the
// profile. Bounded; never throws. A corrupt file is the config service's to
// recover (known limit: that launch uses the profile folder, as with no setting).
function readConfiguredModelsFolder(userDataPath, { fsApi = fs } = {}) {
  if (!userDataPath) return '';
  const file = path.join(userDataPath, CONFIG_FILE);
  let text;
  for (let attempt = 1; ; attempt += 1) {
    try {
      const stat = fsApi.statSync(file);
      if (!stat.isFile() || stat.size > CONFIG_MAX_BYTES) return '';
      text = String(fsApi.readFileSync(file, 'utf8'));
      break;
    } catch (error) {
      if (error && error.code === 'ENOENT') return '';
      if (attempt >= READ_ATTEMPTS) return null;
      pause(READ_RETRY_MS);
    }
  }
  try {
    const parsed = JSON.parse(text.replace(BOM, ''));
    const value = parsed && parsed.storage && parsed.storage.modelsFolder;
    return typeof value === 'string' ? value.trim() : '';
  } catch (_error) {
    return '';
  }
}

// The nearest existing ancestor of a missing folder must not sit behind a link.
function missingFolderProblem(resolved, { pathApi, platform, fsApi }) {
  let current = resolved;
  for (;;) {
    const parent = pathApi.dirname(current);
    if (parent === current) return 'its drive could not be read';
    current = parent;
    let stat;
    try {
      stat = fsApi.lstatSync(current);
    } catch (error) {
      if (error && error.code === 'ENOENT') continue;
      return 'its location could not be read';
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) return 'a link or file on its path is in the way';
    try {
      const real = pathApi.resolve(fsApi.realpathSync.native(current));
      return samePath(real, current, platform) ? null : 'a link or junction on its path points elsewhere';
    } catch (_error) {
      return 'its location could not be read';
    }
  }
}

// Pure decision: { source: 'profile' | 'setting', root, configured, missing, problem }.
function resolveStorageRoot({ userDataPath, configured = '', platform = process.platform, fsApi = fs } = {}) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  if (!configured) return { source: 'profile', root: userDataPath, configured: '', missing: false, problem: null };
  const base = { source: 'setting', root: '', configured, missing: false };
  if (configured.length > MODELS_FOLDER_MAX_LENGTH) return { ...base, problem: `its path is longer than ${MODELS_FOLDER_MAX_LENGTH} characters` };
  if (!isLocalAbsolutePath(configured, { platform })) return { ...base, problem: 'it is not a folder on a local drive' };
  const resolved = pathApi.resolve(configured);
  try {
    fsApi.lstatSync(resolved);
  } catch (error) {
    if (!error || error.code !== 'ENOENT') return { ...base, problem: 'it could not be read' };
    const problem = missingFolderProblem(resolved, { pathApi, platform, fsApi });
    return problem ? { ...base, problem } : { ...base, root: resolved, missing: true, problem: null };
  }
  // An existing folder: the profile folder's rules (a local folder, not a link, no junction on its path).
  const problem = profileDirProblem(resolved, { platform, fsApi, subject: 'models' });
  return problem ? { ...base, problem } : { ...base, root: resolved, problem: null };
}

// A missing root passed the checks: made now, so every owner (downloads, team receives, free-space checks) finds it.
function createMissingRoot(location, fsApi) {
  if (location.problem || !location.missing) return location;
  try {
    fsApi.mkdirSync(location.root, { recursive: true });
    return location;
  } catch (_error) {
    return { ...location, root: '', problem: 'it could not be created' };
  }
}

function blockedMessage(location) {
  if (location.unreadable) {
    return `Jenny could not read
${location.unreadable}
to find its models folder (storage.modelsFolder).

`
      + 'Another program may be holding the file. Start Jenny again in a moment.';
  }
  return `Jenny's models folder is set to\n${location.configured}\nbut ${location.problem}.\n\n`
    + 'Jenny will not start without it. Fix the folder, or clear "storage.modelsFolder" in shell-config.json '
    + 'in the profile folder, then start Jenny again.';
}

// Applies the decision for this process. A blocked launch shows why and exits, but
// only for a real launch: a plain require (tests, tooling) is told and left alone.
function applyStorageRoot({
  app,
  dialog,
  platform = process.platform,
  fsApi = fs,
  autoStart = shouldAutoStartMainProcess,
} = {}) {
  const userDataPath = (() => {
    try { return app.getPath('userData'); } catch (_error) { return ''; }
  })();
  const configured = readConfiguredModelsFolder(userDataPath, { fsApi });
  const location = configured === null
    ? { source: 'setting', root: '', configured: '', missing: false, unreadable: path.join(userDataPath, CONFIG_FILE), problem: 'its settings file could not be read' }
    : createMissingRoot(resolveStorageRoot({ userDataPath, configured, platform, fsApi }), fsApi);
  resolvedRoot = location.problem ? null : location;
  if (location.problem && autoStart()) {
    try {
      dialog.showErrorBox('Jenny could not open its models folder', blockedMessage(location));
    } catch (_error) {
      // Exit anyway: never start with models in the wrong place.
    }
    app.exit(1);
  }
  return { ...location, blocked: Boolean(location.problem) };
}

// The storage root for this launch: the resolved setting, else the profile folder.
// Owners join their own subfolder: `models`, `engines` or `runtimes`.
function getStorageRoot(app) {
  if (resolvedRoot && resolvedRoot.root) return resolvedRoot.root;
  return app.getPath('userData');
}

// True when the root is a folder of its own (not the profile), so it is listed,
// protected and offered for removal separately.
function hasSeparateStorageRoot() {
  return Boolean(resolvedRoot && resolvedRoot.source === 'setting');
}

// Row 261: resolves the single effective directory for Jenny-managed model files.
// When `modelsDownloadDir` is set (e.g. `~/Jenny Models` on fresh profiles or a
// user-chosen folder), it is used directly without appending a duplicate `models`
// child and without redirecting unrelated profile data (engines, runtimes, DBs).
// Otherwise falls back to `<storageRoot>/models` so existing profiles stay untouched.
function resolveModelsDirectory({
  userDataPath = '',
  storageRoot = '',
  modelsDownloadDir = '',
  platform = process.platform,
  fsApi = fs,
} = {}) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const configured = typeof modelsDownloadDir === 'string' ? modelsDownloadDir.trim() : '';
  if (configured) {
    const check = resolveStorageRoot({ userDataPath, configured, platform, fsApi });
    if (!check.problem && check.root) {
      return {
        source: 'download_dir',
        dir: check.root,
        configured,
        missing: check.missing === true,
        problem: null,
      };
    }
    return {
      source: 'download_dir',
      dir: '',
      configured,
      missing: false,
      problem: check.problem || 'it is not a valid local folder',
    };
  }
  const base = String(storageRoot || userDataPath || '').trim();
  return {
    source: 'storage_root',
    dir: base ? pathApi.join(base, 'models') : '',
    configured: '',
    missing: false,
    problem: null,
  };
}

function getModelsDirectory(app, shellConfigService = null, { platform = process.platform, fsApi = fs } = {}) {
  const userDataPath = (() => {
    try { return app && typeof app.getPath === 'function' ? app.getPath('userData') : ''; } catch (_error) { return ''; }
  })();
  const storageRoot = getStorageRoot(app);
  const configured = String(shellConfigService?.getState?.()?.storage?.modelsDownloadDir || '').trim();
  const resolved = resolveModelsDirectory({ userDataPath, storageRoot, modelsDownloadDir: configured, platform, fsApi });
  if (!resolved.problem && resolved.dir) return resolved.dir;
  return path.join(storageRoot || userDataPath, 'models');
}

// Row 261: when a destination drive is tight on free space, suggest another local
// drive that has enough room without ever switching silently.
async function suggestAlternateLocalDrive({
  excludePath = '',
  requiredBytes = 0,
  folderName = 'Jenny Models',
  platform = process.platform,
  fsApi = fs,
  statfsImpl = fs.promises.statfs,
} = {}) {
  if (typeof statfsImpl !== 'function') return null;
  const need = Number(requiredBytes) > 0 ? Number(requiredBytes) : 0;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const excludeRoot = excludePath ? pathApi.parse(pathApi.resolve(excludePath)).root.toLowerCase() : '';
  const candidates = [];
  if (platform === 'win32') {
    for (let code = 67; code <= 90; code += 1) {
      const root = `${String.fromCharCode(code)}:\\`;
      if (root.toLowerCase() === excludeRoot) continue;
      try {
        if (fsApi.existsSync(root)) candidates.push(root);
      } catch (_error) { /* ignore inaccessible drive */ }
    }
  } else if (platform === 'darwin') {
    try {
      for (const name of fsApi.readdirSync('/Volumes')) {
        const vol = pathApi.join('/Volumes', name);
        if (vol.toLowerCase() === excludeRoot) continue;
        candidates.push(vol);
      }
    } catch (_error) { /* ignore */ }
  }
  let best = null;
  for (const root of candidates) {
    try {
      const info = await statfsImpl(root);
      const freeBytes = Number(info?.bavail) * Number(info?.bsize);
      if (!Number.isFinite(freeBytes) || freeBytes <= 0) continue;
      if (need > 0 && freeBytes < need) continue;
      if (!best || freeBytes > best.freeBytes) {
        best = {
          drive: root,
          freeBytes,
          suggestedPath: pathApi.join(root, folderName),
        };
      }
    } catch (_error) { /* ignore unreadable volume */ }
  }
  return best;
}

function resetStorageRootForTests() {
  resolvedRoot = null;
}

module.exports = {
  applyStorageRoot,
  getModelsDirectory,
  getStorageRoot,
  hasSeparateStorageRoot,
  readConfiguredModelsFolder,
  resetStorageRootForTests,
  resolveModelsDirectory,
  resolveStorageRoot,
  suggestAlternateLocalDrive,
};
