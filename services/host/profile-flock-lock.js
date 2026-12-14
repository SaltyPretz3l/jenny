'use strict';

// Shared POSIX advisory flock helper (mirroring profile-pipe-lock.js on Windows).
// Both the hosted server (`services/host/profile-ownership.js`) and the CLI host
// (`services/cli-host/profile-lock.js`) acquire a live process lock by opening
// a plain non-link lock file and handing the inherited fd to `profile_lock.py`.

const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { spawnSync } = require('node:child_process');

const DEFAULT_LOCK_HELPER = path.join(__dirname, 'profile_lock.py');

function flockError(reason, message) {
  return Object.assign(new Error(message), { reason });
}

/**
 * Acquires a non-blocking advisory flock on `lockPath` via `profile_lock.py`.
 * Rejects (synchronously throws) with typed `{ reason }`:
 *   - `'invalid_lock'` when the opened descriptor is not a plain single-link file
 *   - `'busy'` when another process holds the lock (`status === 2`)
 *   - `'unavailable'` when the helper fails to acknowledge the challenge
 */
function acquireFlockLock({
  lockPath,
  pythonExecutable,
  helperPath = DEFAULT_LOCK_HELPER,
  spawn = spawnSync,
} = {}) {
  const fd = fs.openSync(
    lockPath,
    fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW,
    0o600
  );
  let retained = false;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) {
      throw flockError('invalid_lock', 'invalid_profile_lock');
    }
    const challenge = randomBytes(32).toString('hex');
    const result = spawn(pythonExecutable, [helperPath, challenge], {
      stdio: ['ignore', 'pipe', 'pipe', fd],
      timeout: 10_000,
      maxBuffer: 1024,
      windowsHide: true,
    });
    if (result.status === 2) {
      throw flockError('busy', 'Profile is locked or locking is unavailable.');
    }
    if (result.error || result.status !== 0 || result.stdout?.toString('utf8') !== `locked:${challenge}`) {
      throw flockError('unavailable', 'Profile lock helper did not acknowledge acquisition.');
    }
    retained = true;
    let released = false;
    return {
      kind: 'flock',
      release() {
        if (!released) {
          released = true;
          fs.closeSync(fd);
        }
      },
    };
  } finally {
    if (!retained) fs.closeSync(fd);
  }
}

module.exports = { DEFAULT_LOCK_HELPER, acquireFlockLock };
