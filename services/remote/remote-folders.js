'use strict';

// The folders of this PC a phone with Full control may walk through to give a project one (row 277, G12). Names only:
// no file, size or date. Walking and using are two rules. `C:\` and `C:\Users` can be opened but never used; a folder
// of Windows, of an app's own data or of another tool's login is neither, by the policy that already limits the
// folders the Jenny chat may name (agent-folder-policy.js). Links and network folders are left out: what a phone picks
// is the folder that is bound.
const fs = require('node:fs');
const os = require('node:os');
const nodePath = require('node:path');
const { remoteError } = require('./remote-errors');
const { agentFolderRefusal } = require('../agent-folder-policy');
const { canonicalizeProjectRootAsync } = require('../projects/project-service');
const { isSensitiveDirectoryName, isSensitiveProfileDirectoryName } = require('../tools/sensitive-paths');

const FOLDERS_MAX = 400;
const SCANNED_MAX = 5000;
const READ_TIMEOUT_MS = 5000;
const SHARE_RE = /^[\\/]{2}/;
// Refusals that say "not this one" and not "nothing below it".
const WALKABLE = new Set(['root_folder', 'home_folder']);

function within(promise, ms = READ_TIMEOUT_MS) {
  let timer = null;
  const late = new Promise((_resolve, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

function createRemoteFolders({
  protectedPaths = () => [], platform = process.platform, env = process.env, homedir = () => os.homedir(), fsPromises = fs.promises,
} = {}) {
  const flavour = platform === 'win32' ? nodePath.win32 : nodePath.posix;
  const same = (left, right) => {
    const [a, b] = [left, right].map((value) => flavour.resolve(value));
    return platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  };

  // One look at the disk per guarded folder and command: a listing asks about hundreds of names.
  function onceRealpath() {
    const seen = new Map();
    return (value) => {
      if (!seen.has(value)) {
        let real = value;
        try { real = fs.realpathSync.native(value) || value; } catch { /* compared as written */ }
        seen.set(value, real);
      }
      return seen.get(value);
    };
  }

  function refusalOf(canonical, realpath = onceRealpath()) {
    let extra;
    try { extra = protectedPaths() || []; } catch { return 'protected_folder'; }
    return agentFolderRefusal(canonical, { platform, env, homedir: homedir(), protectedPaths: extra, realpath });
  }

  // The folder that holds every home: it is refused with app data (it contains it), yet it is on the way to one.
  const isHomesFolder = (folder) => same(folder, flavour.dirname(homedir()));

  // The real folder at `requested`, spelled the same, or a refusal.
  async function resolve(requested) {
    if (SHARE_RE.test(requested) || !flavour.isAbsolute(requested)) throw remoteError('invalid_request', 'folder_not_allowed');
    let canonical;
    try {
      canonical = await within(canonicalizeProjectRootAsync(requested, { fsPromises }));
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') throw remoteError('not_found');
      throw remoteError('invalid_request', err?.code === 'invalid_root' ? 'folder_not_allowed' : 'folder_unavailable');
    }
    if (!canonical || SHARE_RE.test(canonical) || !same(requested, canonical)) throw remoteError('invalid_request', 'folder_is_link');
    return canonical;
  }

  // The folder to bind, or a refusal a phone can say in words.
  async function usable(requested) {
    const canonical = await resolve(requested);
    if (refusalOf(canonical)) throw remoteError('invalid_request', 'folder_not_allowed');
    return canonical;
  }

  async function drives() {
    if (platform !== 'win32') return ['/'];
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
    const found = await Promise.all(letters.map(async (letter) => {
      const drive = `${letter}:\\`;
      // A mapped network drive resolves to its share.
      try {
        const real = await within(fsPromises.realpath(drive), 1500);
        return SHARE_RE.test(real) ? '' : drive;
      } catch { return ''; }
    }));
    return found.filter(Boolean);
  }

  async function list(requested) {
    if (requested === undefined) {
      const home = homedir();
      const roots = await drives();
      return {
        path: '', parent: null, can_use: false, truncated: false,
        folders: [{ name: flavour.basename(home), path: home, home: true }, ...roots.map((path) => ({ name: path, path, home: false }))],
      };
    }
    const canonical = await resolve(requested);
    const realpath = onceRealpath();
    const refusal = refusalOf(canonical, realpath);
    if (refusal && !WALKABLE.has(refusal) && !isHomesFolder(canonical)) throw remoteError('invalid_request', 'folder_not_allowed');
    const folders = [];
    let truncated = false;
    let scanned = 0;
    const opening = fsPromises.opendir(canonical);
    let handle = null;
    try {
      handle = await within(opening);
      for await (const entry of handle) {
        scanned += 1;
        if (scanned > SCANNED_MAX) { truncated = true; break; }
        // A link and a junction are not directories here.
        if (!entry.isDirectory() || entry.name.startsWith('$')) continue;
        if (isSensitiveDirectoryName(entry.name) || isSensitiveProfileDirectoryName(entry.name)) continue;
        const path = flavour.join(canonical, entry.name);
        const inner = refusalOf(path, realpath);
        if (inner && !WALKABLE.has(inner) && !isHomesFolder(path)) continue;
        folders.push({ name: entry.name, path, home: false });
      }
    } catch (err) {
      // A slow disk may still open it after the wait is over.
      if (!handle) void opening.then((late) => late.close()).catch(() => {});
      throw remoteError('invalid_request', err?.code === 'EACCES' || err?.code === 'EPERM' ? 'folder_not_allowed' : 'folder_unavailable');
    }
    folders.sort((left, right) => left.name.localeCompare(right.name));
    const parent = flavour.dirname(canonical);
    return {
      path: canonical, parent: same(parent, canonical) ? '' : parent, can_use: refusal === null,
      truncated: truncated || folders.length > FOLDERS_MAX, folders: folders.slice(0, FOLDERS_MAX),
    };
  }

  return Object.freeze({ list, usable });
}

module.exports = { createRemoteFolders };
