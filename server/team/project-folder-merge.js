'use strict';

// Row 225: a merge upload, the part of the folder transfer (project-folder-io.js `createFolderTransfer`) that places
// files into a folder that is already there. Nothing that exists is replaced, renamed or removed: a file goes in only
// at a name its folder does not hold, compared folded against the names on disk, so two spellings one file system
// could treat alike never both land. The file system helpers are the transfer's own, handed in as `tools`.

const fs = require('node:fs');
const path = require('node:path');

const { foldKey, validateRelativePath } = require('./path-segments');

function createFolderMerge({ projects, gate, log, entryCap, childState, install, placeFile, tools }) {
  const { INSTALL_BATCH, INSTALL_FAILED, PATH_INVALID, TARGET_EXISTS, InstallStop, entryState, identity, intact, nameHolds, readNames, refuse, sameFolder, syncDirectory, syncFiles } = tools;

  // One folder's names by fold key, and its identity; kept in `seen` for the length of one check or install.
  function mergeFolder(folder, seen) {
    const kept = seen.get(folder);
    if (kept) return kept;
    let stat;
    try {
      stat = fs.lstatSync(folder, { bigint: true });
    } catch {
      return null;
    }
    if (!stat.isDirectory() || !nameHolds(folder)) return null;
    const read = readNames(folder, entryCap);
    if (read === null || read.truncated) return null;
    const entry = { names: new Map(read.names.map((name) => [foldKey(name), name])), made: { dev: stat.dev, ino: stat.ino } };
    seen.set(folder, entry);
    return entry;
  }

  // Where one manifest path would land under `target`: `{ folders: [[full, name]...] to make, parent, name }`, or the
  // refusal. A name already there, a folder spelled another way, or a file where a folder is needed: target exists.
  function mergeSlot(target, relative, seen) {
    const segments = relative.split('/');
    let current = target;
    let known = mergeFolder(current, seen);
    if (known === null) return refuse(INSTALL_FAILED);
    const missing = [];
    for (const [index, segment] of segments.entries()) {
      const last = index === segments.length - 1;
      const actual = known ? known.names.get(foldKey(segment)) : undefined;
      if (last) return actual === undefined ? { ok: true, missing, parent: current, name: segment } : refuse(TARGET_EXISTS);
      const next = path.join(current, segment);
      if (actual === undefined) {
        missing.push(next);
        known = null; // nothing below a folder that is not there yet
      } else if (actual !== segment || entryState(next) !== 'present') {
        return refuse(TARGET_EXISTS);
      } else {
        known = mergeFolder(next, seen);
        if (known === null) return refuse(TARGET_EXISTS); // a link or a folder that cannot be read: never entered
      }
      current = next;
    }
    return refuse(PATH_INVALID);
  }

  function mergeTarget(projectId, folderName) {
    const state = childState(projectId, folderName);
    if (!state.ok) return state;
    if (state.state === 'unknown') return refuse(TARGET_EXISTS);
    return { ok: true, absent: state.state === 'absent', target: path.join(projects, projectId, folderName) };
  }

  /** Begin's check for a merge upload: every path free under the folder as it is now. An absent folder is free. */
  function mergeCheck(projectId, folderName, paths) {
    const found = mergeTarget(projectId, folderName);
    if (!found.ok || found.absent) return found.ok ? { ok: true } : found;
    if (!paths.every((relative) => validateRelativePath(relative).ok)) return refuse(PATH_INVALID);
    const seen = new Map();
    for (const relative of paths) {
      const slot = mergeSlot(found.target, relative, seen);
      if (!slot.ok) return slot;
    }
    return { ok: true };
  }

  /**
   * Installs a verified upload into a folder that may already exist. Absent: `install` (one new folder, one rename).
   * Present: every path is checked free first, so the usual conflict places nothing; then each file is placed with
   * the exclusive link or copy `placeFile` uses, a missing folder made on its way. `ready()` runs before the first
   * file and after every INSTALL_BATCH, with the target re-identified. A stop or failure part-way keeps what is
   * already placed (each file whole and hash-verified) and answers `{ ok: false, reason, placed: { files, bytes } }`.
   */
  async function mergeInstall(projectId, folderName, uploadId, files, { ready = () => null } = {}) {
    const found = mergeTarget(projectId, folderName);
    if (!found.ok) return found;
    if (found.absent) return install(projectId, folderName, uploadId, files, { ready });
    if (!files.every((entry) => validateRelativePath(entry.path).ok)) return refuse(PATH_INVALID);
    const { target } = found;
    const top = identity(target);
    if (top === null || !nameHolds(target)) return refuse(TARGET_EXISTS);
    const seen = new Map();
    for (const entry of files) {
      const slot = mergeSlot(target, entry.path, seen);
      if (!slot.ok) return slot;
    }
    const placed = [];
    const touched = new Set();
    let bytes = 0;
    let linked = 0;
    let reason = null;
    try {
      for (const [index, entry] of files.entries()) {
        if (index % INSTALL_BATCH === 0) {
          if (index > 0) await new Promise((resolve) => { setImmediate(resolve); });
          if (gate(projectId) || !sameFolder(target, top)) throw new InstallStop(INSTALL_FAILED);
          const stop = ready();
          if (stop) throw new InstallStop(stop);
        }
        // Again at the moment of placing: the first pass read the folders before anything was awaited.
        const slot = mergeSlot(target, entry.path, seen);
        if (!slot.ok) throw new InstallStop(slot.reason);
        for (const folder of slot.missing) {
          const parent = seen.get(path.dirname(folder));
          if (!parent || !intact(path.dirname(folder), parent.made)) throw new InstallStop(INSTALL_FAILED);
          fs.mkdirSync(folder);
          const stat = fs.lstatSync(folder, { bigint: true });
          if (!stat.isDirectory() || !nameHolds(folder)) throw new InstallStop(INSTALL_FAILED);
          parent.names.set(foldKey(path.basename(folder)), path.basename(folder));
          seen.set(folder, { names: new Map(), made: { dev: stat.dev, ino: stat.ino } });
          touched.add(path.dirname(folder));
        }
        const parent = seen.get(slot.parent);
        const destination = path.join(slot.parent, slot.name);
        if (await placeFile(entry, destination, top.dev, parent.made)) linked += 1;
        parent.names.set(foldKey(slot.name), slot.name);
        touched.add(slot.parent);
        placed.push(destination);
        bytes += entry.size;
      }
    } catch (error) {
      reason = error instanceof InstallStop ? error.reason : error?.code === 'EEXIST' ? TARGET_EXISTS : INSTALL_FAILED;
      log('WARN', 'team.project_files.merge_stopped', { project_id: projectId, reason, placed: placed.length });
    }
    try {
      await syncFiles(placed);
      for (const folder of touched) await syncDirectory(folder);
    } catch {
      reason = reason ?? INSTALL_FAILED;
    }
    if (reason !== null) return { ok: false, reason, placed: { files: placed.length, bytes } };
    return { ok: true, files: placed.length, bytes, linked };
  }

  return { mergeCheck, mergeInstall };
}

module.exports = { createFolderMerge };
