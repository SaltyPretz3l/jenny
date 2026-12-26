'use strict';

/* services/computer-use/launcher-match.js: match a launched program's visible window,
 * including multi-process launchers whose UI window belongs to a helper executable inside
 * the same app install folder (e.g. Steam's steam.exe -> steamwebhelper.exe).
 *
 * Security boundary:
 * - Never matches a helper inside broad/shared roots (drive root, Program Files, Windows,
 *   user profile, Desktop, Downloads, OneDrive, AppData roots, Temp, Microsoft's per-user
 *   folders, one-folder catch-alls such as D:\Games, network shares).
 * - A helper is found only when this launch started it (a new window of a process that had
 *   none before), or its program file carries the launched program's own name. A window title
 *   never covers a window that was already open (JB-490).
 * - Only a helper with the launched program's name (`ownHelper`) is covered by the yes to `open`. Any
 *   other may be a program the owner opened in the wait, so it gets a card of its own (JB-587).
 * - Every candidate helper must independently pass `judgeKind(program) === 'grantable'`
 *   (never `never`, never `view_only`). */

const path = require('node:path');
const { normalizeProgramPath } = require('./program-rules');

const BROAD_TOP_FOLDERS = new Set([
  'program files',
  'program files (x86)',
  'windows',
  'programdata',
  'users',
  'temp',
  'tmp',
]);

const BROAD_USER_FOLDERS = new Set([
  'desktop',
  'downloads',
  'documents',
  'appdata',
  'local',
  'roaming',
  'programs',
  'temp',
  'tmp',
]);

// A folder directly under a drive that holds unrelated programs side by side.
const SHARED_TOP_FOLDERS = new Set(['apps', 'bin', 'games', 'portable', 'programs', 'software', 'tools', 'utilities', 'utils']);
// Under AppData\Local (or Roaming), shared by many unrelated programs.
const SHARED_APPDATA_FOLDERS = new Set(['microsoft', 'temp']);

function splitWinPath(normalized) {
  // A network share has no folder that can be trusted to hold one app only.
  const match = /^([a-z]:)\\(.*)$/.exec(normalized || '');
  if (!match) return null;
  const parts = match[2].split('\\').filter(Boolean);
  return { prefix: match[1], parts };
}

/**
 * Returns the normalized app install directory for `exePath`, or `''` if `exePath` sits
 * directly inside a broad system/shared/user folder where sibling executables are unrelated.
 */
function installRootOf(exePath) {
  const norm = normalizeProgramPath(exePath);
  if (!norm.endsWith('.exe')) return '';
  const parsed = splitWinPath(norm);
  if (!parsed || parsed.parts.length < 2) return '';
  const folders = parsed.parts.slice(0, -1); // directory segments above the .exe
  const first = folders[0];
  if (first === 'windows') return '';
  // OneDrive and `OneDrive - <organisation>` are the owner's synced files, not an install.
  if (folders.some((folder) => folder.startsWith('onedrive'))) return '';
  if (folders.length === 1 && SHARED_TOP_FOLDERS.has(first)) return '';
  if (first === 'programdata' && folders[1] === 'microsoft') return '';
  if (BROAD_TOP_FOLDERS.has(first)) {
    // Require at least one dedicated app folder beneath Program Files / ProgramData / etc.
    if (folders.length < 2) return '';
    if ((first === 'program files' || first === 'program files (x86)') && folders[1] === 'common files' && folders.length < 3) {
      return '';
    }
    if (first === 'users') {
      // C:\Users\<user>\<sub...>
      if (folders.length < 3) return '';
      if (BROAD_USER_FOLDERS.has(folders[folders.length - 1])) return '';
      const userSub = folders[2];
      if (userSub === 'appdata') {
        // C:\Users\<user>\AppData\Local\<app> or AppData\Local\Programs\<app>
        if (folders.length < 5 || SHARED_APPDATA_FOLDERS.has(folders[4])) return '';
        if (folders[4] === 'programs' && folders.length < 6) return '';
      } else if (BROAD_USER_FOLDERS.has(userSub) && folders.length < 4) {
        return '';
      }
    }
  }
  return `${parsed.prefix}\\${folders.join('\\')}`;
}

function baseName(programPath) {
  const file = path.win32.basename(normalizeProgramPath(programPath));
  return file.endsWith('.exe') ? file.slice(0, -4) : file;
}

/**
 * Find the visible window for a program launched by `open`.
 * `priorHwnds` and `priorPids` are every window and its process from before the launch.
 * Returns `{ window, isHelper, ownHelper? }` or `null`.
 */
function findLauncherWindow(openWindows, { launchedProgram, launcherName = '', priorHwnds = null, priorPids = null, judgeKind }) {
  if (!Array.isArray(openWindows) || !openWindows.length || !launchedProgram) return null;
  const want = normalizeProgramPath(launchedProgram);
  const exactMatches = openWindows.filter((item) => normalizeProgramPath(item?.program) === want);
  if (exactMatches.length) {
    return { window: exactMatches.find((item) => !item.elevated) || exactMatches[0], isHelper: false };
  }

  const root = installRootOf(launchedProgram);
  if (!root || typeof judgeKind !== 'function') return null;
  const prefix = `${root}\\`;
  const needle = String(launcherName || baseName(launchedProgram)).trim().toLowerCase();

  const helpers = openWindows.filter((item) => {
    const prog = normalizeProgramPath(item?.program);
    return prog.startsWith(prefix) && judgeKind(item.program) === 'grantable';
  });
  if (!helpers.length) return null;

  const stem = baseName(launchedProgram);
  // Unknown "before" means nothing counts as started by this launch.
  const startedNow = (item) => Boolean(priorHwnds && priorPids) && !priorHwnds.has(item.hwnd) && !priorPids.has(item.pid);
  // The launcher's own helper carries its name (steam -> steamwebhelper), so it may already be running.
  const ownHelper = (item) => stem.length >= 4 && baseName(item.program).startsWith(stem);
  const covered = helpers.filter((item) => startedNow(item) || ownHelper(item));
  const nonElevated = covered.filter((item) => !item.elevated);
  const pool = nonElevated.length ? nonElevated : covered;
  const matchesName = (item) => Boolean(needle) && (
    String(item?.title || '').toLowerCase().includes(needle)
    || baseName(item?.program).includes(needle)
  );

  // A window this launch started (one naming the launcher first), then its own already-running helper.
  const pick = pool.find((item) => startedNow(item) && matchesName(item))
    || pool.find((item) => startedNow(item))
    || pool[0]
    || null;
  return pick ? { window: pick, isHelper: true, ownHelper: ownHelper(pick) } : null;
}

module.exports = { findLauncherWindow, installRootOf };
