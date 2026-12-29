'use strict';

// Whether the installed kiwix-serve is still the pinned one (row 288), asked before every start (JB-648). Its folder
// must be a real folder that holds the files of the pinned archive and nothing else: Windows takes a DLL from beside a
// program before any other.
//
// kiwix-serve also needs Microsoft's Visual C++ runtime, which is not in the archive. It runs from the folder of the
// Wikipedia file, often Downloads, and Windows would look there for a library it finds nowhere before. So the runtime
// must be in the Windows folder (JB-643). It cannot run from anywhere else: any folder before the file's name becomes
// part of the book's address.

const fs = require('node:fs');
const path = require('node:path');

const { hashFile } = require('./hf-resumable-download');

const RECEIPT_NAME = 'jenny-install.json';

async function isRealFolder(folder, fsImpl) {
  const stat = await fsImpl.promises.lstat(folder);
  return stat.isDirectory() && !stat.isSymbolicLink();
}

async function sha256Of(file, fsImpl) {
  return (await fsImpl.promises.lstat(file)).isFile() ? hashFile(fsImpl, file) : '';
}

// { ok: true } or { ok: false, reason }: 'not_installed' (set it up again) or 'kiwix_runtime_missing'.
async function inspectKiwixProgram(folder, {
  manifest = require('../config/kiwix-install-manifest.json'), env = process.env, fsImpl = fs,
} = {}) {
  const { files, systemLibraries } = manifest;
  try {
    if (!await isRealFolder(path.dirname(folder), fsImpl) || !await isRealFolder(folder, fsImpl)) return { ok: false, reason: 'not_installed' };
    const names = await fsImpl.promises.readdir(folder);
    if (names.some((name) => name !== RECEIPT_NAME && !Object.hasOwn(files, name))) return { ok: false, reason: 'not_installed' };
    const found = await Promise.all(Object.keys(files).map((name) => sha256Of(path.join(folder, name), fsImpl)));
    if (Object.values(files).some((expected, index) => found[index] !== expected)) return { ok: false, reason: 'not_installed' };
  } catch (_error) {
    return { ok: false, reason: 'not_installed' };
  }
  const windows = env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows';
  const missing = systemLibraries.some((name) => !fsImpl.existsSync(path.join(windows, 'System32', name)));
  return missing ? { ok: false, reason: 'kiwix_runtime_missing' } : { ok: true };
}

module.exports = { RECEIPT_NAME, inspectKiwixProgram };
