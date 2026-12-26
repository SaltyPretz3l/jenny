'use strict';

// One temp folder per test run (row 222). Tests make folders under os.tmpdir()
// and about twenty of them never remove what they made, so the runner points
// its test processes at a folder of its own and removes it when the run ends.
// A failed run keeps its folder, so a failing test's fixtures can be read; the
// next run sweeps the folders of runners that are gone. Nothing here may fail
// or change the result of a test run.

const fs = require('fs');
const os = require('os');
const path = require('path');

// Names the run's folder for nested runners and for buildChildEnv, the way
// LOCK_ENV_VAR names the run lock.
const TEMP_ROOT_ENV_VAR = 'JENNY_TEST_TEMP_ROOT';
const ROOT_NAME = /^jenny-test-run-(\d+)-\d+$/;
// No run lasts a day, so a folder that old belongs to a pid that was reused.
const STALE_ROOT_MS = 24 * 60 * 60 * 1000;
const TEMP_NAMES = new Set(['TEMP', 'TMP', 'TMPDIR']);
const REMOVE_OPTIONS = Object.freeze({ recursive: true, force: true, maxRetries: 3, retryDelay: 100 });

function describe(error) {
  return (error && (error.code || error.message)) || String(error);
}

function defaultIsPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function removeDir(dir) {
  fs.rmSync(dir, REMOVE_OPTIONS);
}

// The run folder sits under the temp folder's native real path. On Windows a
// temp folder named through an 8.3 alias (a hosted runner's C:\Users\RUNNER~1)
// would otherwise reach every test, and the stores that refuse an alias on the
// way to their root (file-checks.js `ownDirectory`) would refuse the fixtures.
function realBaseDir(baseDir, realpath) {
  try {
    return realpath(baseDir);
  } catch {
    return baseDir;
  }
}

/** Removes the run folders in `baseDir` whose runner is gone, or that are older than any run. */
function sweepStaleTempRoots({ baseDir, isPidAlive = defaultIsPidAlive, remove = removeDir, now = Date.now } = {}) {
  let entries;
  try {
    entries = fs.readdirSync(baseDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let removed = 0;
  for (const entry of entries) {
    const match = ROOT_NAME.exec(entry.name);
    if (!match || !entry.isDirectory()) continue;
    const dir = path.join(baseDir, entry.name);
    try {
      const aged = now() - fs.statSync(dir).mtimeMs > STALE_ROOT_MS;
      if (!aged && isPidAlive(Number(match[1]))) continue;
      remove(dir);
      removed += 1;
    } catch {
      // Another runner's sweep took it, or a file in it is still held: the next run tries again.
    }
  }
  return removed;
}

/**
 * Opens the temp folder of this run. A runner started inside a run (the name is
 * already in `env`) uses its parent's folder and owns nothing. Returns
 * `{ dir, owned, close({ keep }) }`; `dir` is null when no folder could be made,
 * and the tests then use the machine's temp folder as before.
 */
function openRunTempRoot({
  env = process.env, baseDir = os.tmpdir(), pid = process.pid, now = Date.now, isPidAlive = defaultIsPidAlive,
  log = (line) => console.error(line), mkdir = (dir) => fs.mkdirSync(dir), remove = removeDir,
  realpath = fs.realpathSync.native,
} = {}) {
  if (env[TEMP_ROOT_ENV_VAR]) return { dir: env[TEMP_ROOT_ENV_VAR], owned: false, close() {} };
  const realBase = realBaseDir(baseDir, realpath);
  sweepStaleTempRoots({ baseDir: realBase, isPidAlive, remove, now });
  const dir = path.join(realBase, `jenny-test-run-${pid}-${now()}`);
  try {
    mkdir(dir);
  } catch (error) {
    log(`[run-node-tests-safe] no temp folder for this run (${describe(error)}); tests use ${baseDir}`);
    return { dir: null, owned: false, close() {} };
  }
  env[TEMP_ROOT_ENV_VAR] = dir;
  let closed = false;
  return {
    dir,
    owned: true,
    close({ keep = false } = {}) {
      if (closed) return;
      closed = true;
      delete env[TEMP_ROOT_ENV_VAR];
      if (keep) {
        log(`[run-node-tests-safe] temp folder kept until the next run: ${dir}`);
        return;
      }
      try {
        remove(dir);
      } catch (error) {
        log(`[run-node-tests-safe] could not remove the run's temp folder (${describe(error)}): ${dir}`);
      }
    },
  };
}

/** Points a child environment's temp folder at the run's folder, when one is named in it. */
function withRunTempRoot(env) {
  const dir = env[TEMP_ROOT_ENV_VAR];
  if (!dir) return env;
  // Windows reads these names in any case; a copied environment may spell them otherwise.
  const rest = Object.fromEntries(Object.entries(env).filter(([name]) => !TEMP_NAMES.has(name.toUpperCase())));
  return { ...rest, TEMP: dir, TMP: dir, TMPDIR: dir };
}

module.exports = { STALE_ROOT_MS, TEMP_ROOT_ENV_VAR, openRunTempRoot, sweepStaleTempRoots, withRunTempRoot };
