'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { HOST_ERROR_CODES } = require('../backend/error-codes');

const CONTAINER_MARKERS = Object.freeze(['/.dockerenv', '/run/.containerenv']);

function isDirectory(target) {
  try { return fs.statSync(target).isDirectory(); } catch (_error) { return false; }
}

// JB-244: the default runtime home is per user. A POSIX host prefers `$XDG_RUNTIME_DIR/jenny-host-runtime` (a private
// per-user directory) when that variable names an existing absolute directory, else `<tmp>/jenny-host-runtime-<uid>`,
// with ownership checked before use. Windows keeps the single temp-directory name. The owner and mode of
// the directory are checked where it is created and used (services/host/sidecar-environment.js).
function defaultRuntimeHome({ platform = process.platform, env = process.env, tmpdir = os.tmpdir(),
  getuid = process.getuid ? () => process.getuid() : null } = {}) {
  if (platform === 'win32' || typeof getuid !== 'function') return path.join(tmpdir, 'jenny-host-runtime');
  const xdg = env.XDG_RUNTIME_DIR;
  if (typeof xdg === 'string' && path.posix.isAbsolute(xdg) && isDirectory(xdg)) return path.join(xdg, 'jenny-host-runtime');
  return path.join(tmpdir, `jenny-host-runtime-${getuid()}`);
}

function defaultIsContainer(platform = process.platform) {
  if (platform === 'win32') return false;
  return CONTAINER_MARKERS.some((marker) => fs.existsSync(marker));
}

function unsafeRuntimeHome(reason, cause) {
  return Object.assign(new Error('invalid_runtime_home', cause ? { cause } : undefined),
    { code: HOST_ERROR_CODES.INVALID, reason });
}

// JB-244: on POSIX the runtime home is HOME and XDG for the sidecar, so a directory another local user created
// first would control it. Create it 0700 when missing, then refuse a symlink, a non-directory, a directory not
// owned by this process, or one with group/other bits. A directory this process owns that carries loose bits is
// tightened to 0700 (only its owner could have made it; the home is disposable) and checked again. win32 skips.
function assertRuntimeHomeSafe(runtimeHome, { platform = process.platform, fsImpl = fs,
  getuid = process.getuid ? () => process.getuid() : null } = {}) {
  fsImpl.mkdirSync(runtimeHome, { recursive: true, mode: 0o700 });
  let stat = fsImpl.lstatSync(runtimeHome);
  if (stat.isSymbolicLink()) throw unsafeRuntimeHome('runtime_home_symlink');
  if (!stat.isDirectory()) throw unsafeRuntimeHome('runtime_home_not_directory');
  if (platform === 'win32' || typeof getuid !== 'function') return;
  if (stat.uid !== getuid()) throw unsafeRuntimeHome('runtime_home_not_owned');
  if ((stat.mode & 0o077) !== 0) {
    fsImpl.chmodSync(runtimeHome, 0o700);
    stat = fsImpl.lstatSync(runtimeHome);
    if (stat.isSymbolicLink() || !stat.isDirectory() || stat.uid !== getuid()
      || (stat.mode & 0o077) !== 0) throw unsafeRuntimeHome('runtime_home_mode_unsafe');
  }
}

// Trusted composition input, never a browser or model supplied path. Python
// opens its startup log before initialize, so this must happen before spawn.
function hostedSidecarEnvironment(environment, runtimeHome, options = {}) {
  if (!path.isAbsolute(runtimeHome)) throw new Error('invalid_runtime_home');
  try {
    assertRuntimeHomeSafe(runtimeHome, options);
    const stat = fs.lstatSync(runtimeHome);
    if (!stat.isDirectory() || stat.isSymbolicLink()
      || fs.realpathSync(runtimeHome) !== path.resolve(runtimeHome)) throw new Error('invalid_runtime_home');
    fs.accessSync(runtimeHome, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
  } catch (error) {
    if (error?.code === HOST_ERROR_CODES.INVALID) throw error;
    throw new Error('invalid_runtime_home', { cause: error });
  }
  const result = { ...environment };
  for (const key of Object.keys(result)) {
    if (/^JENNY_/i.test(key) || /^(PYTHONPATH|PYTHONHOME)$/i.test(key)) delete result[key];
  }
  return {
    ...result, HOME: runtimeHome, USERPROFILE: runtimeHome,
    XDG_CACHE_HOME: path.join(runtimeHome, '.cache'),
    XDG_CONFIG_HOME: path.join(runtimeHome, '.config'),
    XDG_DATA_HOME: path.join(runtimeHome, '.local', 'share'),
    XDG_STATE_HOME: path.join(runtimeHome, '.local', 'state'),
  };
}

module.exports = { defaultRuntimeHome, defaultIsContainer, assertRuntimeHomeSafe, hostedSidecarEnvironment };
