'use strict';

// Where this process keeps its profile (row 216). main.js asks before its boot
// gate, ahead of every require that can read userData. Order:
//   1. JENNY_USER_DATA_DIR: the automation contract, always first.
//   2. Agent mode (JENNY_AGENT_DEV, the launcher's truthy test): Electron's
//      default; start.js has already set a throwaway JENNY_USER_DATA_DIR.
//   3. JENNY_PROFILE_DIR: the owner's moved profile, validated without writing
//      (second launches and plain requires pass through here too). An invalid
//      folder blocks the launch; it never falls back to the old profile.
//   4. A tombstone (profile-moved.json) in Electron's default profile folder:
//      the profile moved but this process did not get the variable. Blocks.
//   5. Electron's default.
// Keep the requires light: every launch pays for them before the lock.
// The same order is repeated where JS cannot be imported: the session-log export script,
// scripts/dev/cleanup-jenny.ps1, scripts/packaging/install-native-windows.ps1 and build/installer.nsh.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { isLocalAbsolutePath } = require('../shared/local-absolute-path');
const { shouldAutoStartMainProcess } = require('./main-process-policy');

const PROFILE_DIR_ENV = 'JENNY_PROFILE_DIR';
const USER_DATA_DIR_ENV = 'JENNY_USER_DATA_DIR';
const AGENT_ENV = 'JENNY_AGENT_DEV';
const TOMBSTONE_NAME = 'profile-moved.json';
const TOMBSTONE_MAX_BYTES = 4096;
const AGENT_TRUTHY = /^(1|true|yes|on)$/i;

function readEnv(env, name) {
  return String((env || {})[name] || '').trim();
}

function isAgentMode(env) {
  return AGENT_TRUTHY.test(readEnv(env, AGENT_ENV));
}

function samePath(a, b, platform) {
  return platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

// Returns null when the folder is usable, else a short reason for the dialog.
// `subject` names what the folder holds in the link message (the models folder reuses this, row 216 phase 2).
function profileDirProblem(dir, { platform = process.platform, fsApi = fs, subject = 'profile' } = {}) {
  if (!isLocalAbsolutePath(dir, { platform })) return 'it is not a folder on a local drive';
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const resolved = pathApi.resolve(dir);
  let stat;
  try {
    stat = fsApi.lstatSync(resolved);
  } catch (_error) {
    return 'it does not exist';
  }
  if (stat.isSymbolicLink()) return `it is a link, and Jenny does not follow links for its ${subject}`;
  if (!stat.isDirectory()) return 'it is not a folder';
  let real;
  try {
    real = fsApi.realpathSync.native(resolved);
  } catch (_error) {
    return 'its real location could not be read';
  }
  if (!samePath(pathApi.resolve(real), resolved, platform)) {
    return 'a link or junction on its path points elsewhere';
  }
  return null;
}

// Bounded, never throws. Missing -> null; unreadable or malformed -> movedTo null.
function readTombstone(defaultUserDataDir, { fsApi = fs } = {}) {
  if (!defaultUserDataDir) return null;
  const file = path.join(defaultUserDataDir, TOMBSTONE_NAME);
  let stat;
  try {
    stat = fsApi.statSync(file);
  } catch (_error) {
    return null;
  }
  if (!stat.isFile() || stat.size > TOMBSTONE_MAX_BYTES) return { movedTo: null };
  try {
    const parsed = JSON.parse(fsApi.readFileSync(file, 'utf8'));
    const movedTo = parsed && typeof parsed.movedTo === 'string' && parsed.movedTo.trim() ? parsed.movedTo.trim() : null;
    return { movedTo };
  } catch (_error) {
    return { movedTo: null };
  }
}

// Pure decision. defaultUserDataDir is Electron's userData before any setPath.
function resolveProfileLocation({ env = process.env, platform = process.platform, defaultUserDataDir = '', fsApi = fs } = {}) {
  const override = readEnv(env, USER_DATA_DIR_ENV);
  if (override) return { kind: 'user-data-override', dir: path.resolve(override) };
  if (isAgentMode(env)) return { kind: 'agent-default' };
  const profileDir = readEnv(env, PROFILE_DIR_ENV);
  if (profileDir) {
    const problem = profileDirProblem(profileDir, { platform, fsApi });
    if (problem) return { kind: 'profile-invalid', dir: profileDir, reason: problem };
    const pathApi = platform === 'win32' ? path.win32 : path.posix;
    return { kind: 'profile', dir: pathApi.resolve(profileDir) };
  }
  const tombstone = readTombstone(defaultUserDataDir, { fsApi });
  if (tombstone) return { kind: 'profile-moved', movedTo: tombstone.movedTo };
  return { kind: 'default' };
}

function blockedMessage(location) {
  if (location.kind === 'profile-invalid') {
    return `Jenny's profile folder is set to\n${location.dir}\nbut ${location.reason}.\n\n`
      + `Jenny will not start on another profile. Fix the folder, or change the ${PROFILE_DIR_ENV} user variable, then start Jenny again.`;
  }
  const where = location.movedTo || 'an unknown location';
  return `Jenny's profile has moved to\n${where}\n\nThis window was started without the ${PROFILE_DIR_ENV} variable that points there `
    + '(a window opened before the move keeps its old settings). Close it and start Jenny from the desktop shortcut or a new window.';
}

// Applies the decision to Electron. A blocked launch shows why and exits, but
// only for a real launch: a plain require (tests, tooling) is told and left alone.
function applyProfileLocation({
  app,
  dialog,
  env = process.env,
  platform = process.platform,
  fsApi = fs,
  autoStart = shouldAutoStartMainProcess,
} = {}) {
  const defaultUserDataDir = (() => {
    try { return app.getPath('userData'); } catch (_error) { return ''; }
  })();
  const location = resolveProfileLocation({ env, platform, defaultUserDataDir, fsApi });
  if (location.kind === 'user-data-override' || location.kind === 'profile') {
    app.setPath('userData', location.dir);
    return { ...location, blocked: false };
  }
  if (location.kind !== 'profile-invalid' && location.kind !== 'profile-moved') return { ...location, blocked: false };
  if (autoStart()) {
    try {
      dialog.showErrorBox('Jenny could not open its profile', blockedMessage(location));
    } catch (_error) {
      // Exit anyway: never start on the wrong profile.
    }
    app.exit(1);
  }
  return { ...location, blocked: true };
}

function defaultAppDataDir(env, platform) {
  if (platform === 'win32') return readEnv(env, 'APPDATA') || path.join(os.homedir(), 'AppData', 'Roaming');
  if (platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support');
  return readEnv(env, 'XDG_CONFIG_HOME') || path.join(os.homedir(), '.config');
}

// For scripts and tools that run outside the Electron app: the owner's real
// profile folder. Order: JENNY_USER_DATA_DIR, JENNY_PROFILE_DIR, the tombstone's
// movedTo, then the default `<appData>\jenny`. No validation: callers that write
// check the folder themselves.
function resolveOwnerProfileDir({ env = process.env, platform = process.platform, fsApi = fs } = {}) {
  const override = readEnv(env, USER_DATA_DIR_ENV);
  if (override) return path.resolve(override);
  const profileDir = readEnv(env, PROFILE_DIR_ENV);
  if (profileDir) return path.resolve(profileDir);
  const legacy = path.join(defaultAppDataDir(env, platform), 'jenny');
  const tombstone = readTombstone(legacy, { fsApi });
  if (tombstone && tombstone.movedTo) return path.resolve(tombstone.movedTo);
  return legacy;
}

module.exports = {
  TOMBSTONE_NAME,
  applyProfileLocation,
  isAgentMode,
  profileDirProblem,
  resolveOwnerProfileDir,
  resolveProfileLocation,
  samePath,
};
