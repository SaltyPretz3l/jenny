'use strict';

// Row 223 Phase 6: the one file write and removal of a team project folder (TEAM_COLLABORATION_OVERHAUL 3.6): the
// single-file upload, the Files pane's text save and a Changes revert. project-folders.js builds it with its root and
// gate; every call takes a project id and a relative path that passes the folder upload's rules (path-segments.js,
// the sensitive list included), and a link is never entered, read through or written over.
//
// - A write lands whole or not at all: the bytes go to `<projects root>/.jenny-write-<id>` (outside every project
//   folder, so no listing or typed tool sees it; a leading dot, so the project list never takes it for a project),
//   synced, then put in place. A file that is not there yet is hard-linked in (a link never replaces a name), or on a
//   volume without hard links renamed in after a last look that nothing took the name (so a crash leaves the whole
//   file or none); a file that is there is replaced by one rename only while it is still the very file the caller read
//   (device, inode, size and modification time, `expect`), and the new file takes the old one's permission bits.
// - `stage` writes the bytes to that temp file ahead of time, so a caller can do it before it takes the project chain
//   and hand the result to `write`; `drop` removes a staged file that was not used.
// - Folders on the way are proved by `lstat` (a directory, never a link); a missing one is made, one level at a time,
//   and must then be a real directory at its own real path. The parent is re-identified just before the final call.
// - `remove` unlinks a regular file with one link only while it is still the file the caller read.
// - `sweep` removes `.jenny-write-*` leftovers in the projects root at start.
// The caller holds the project's chain (projects.serialized) and decides who may write. Known limit, as file-checks.js:
// a program already running on the host PC as the host's user can swap a name between a check and the call it guards.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { WINDOWS, nameHolds, openNoFollow, ownDirectory } = require('./file-checks');
const {
  CREATE_FLAGS, PATH_INVALID, ROOT_UNAVAILABLE, absentCode, entryState, refuse, syncDirectory,
} = require('./project-folder-io');
const { isOpenPath } = require('./path-segments');

const CONFLICT = 'team_change_conflict';
const WRITE_FAILED = 'team_file_write_failed';
const TEMP = /^\.jenny-write-[0-9a-f]{24}$/u;
const SWEEP_LIMIT = 256;

const sameIdentity = (stat, expect) => stat.isFile() && stat.nlink === 1n && stat.dev === expect.dev
  && stat.ino === expect.ino && stat.size === BigInt(expect.size) && stat.mtimeNs === expect.mtimeNs;
const identityOf = (stat) => ({ dev: stat.dev, ino: stat.ino, size: Number(stat.size), mtimeNs: stat.mtimeNs });

function lstatOrNull(file) {
  try {
    return fs.lstatSync(file, { bigint: true });
  } catch (error) {
    return absentCode(error) ? null : undefined;
  }
}

/** projects: the projects root. gate(projectId): null or the refusal. randomId: a test seam. */
function createProjectFileWrite({ projects, gate, log = () => {}, randomId = () => crypto.randomBytes(12).toString('hex'),
  chmod = fs.chmodSync, carried = () => undefined }) {
  function checkPath(projectId, relative) {
    const refused = gate(projectId);
    if (refused) return refused;
    if (!isOpenPath(relative, carried(projectId))) return refuse(PATH_INVALID);
    if (entryState(path.join(projects, projectId)) !== 'present') return refuse(ROOT_UNAVAILABLE);
    return null;
  }

  // The parent folder of `relative`, every folder on the way a directory by `lstat`; with `make`, a missing folder is
  // made (non-recursively) and must be a real directory at its own real path. { folder, stat } or a refusal.
  function parentOf(projectId, relative, make) {
    let current = path.join(projects, projectId);
    for (const segment of relative.split('/').slice(0, -1)) {
      current = path.join(current, segment);
      const state = entryState(current);
      if (state === 'present') continue;
      if (state !== 'absent' || !make) return refuse(state === 'absent' ? CONFLICT : PATH_INVALID);
      try { fs.mkdirSync(current, { mode: 0o755 }); } catch { return refuse(WRITE_FAILED); }
      if (!ownDirectory(current)) return refuse(PATH_INVALID);
    }
    const stat = lstatOrNull(current);
    if (!stat?.isDirectory()) return refuse(PATH_INVALID);
    return { ok: true, folder: current, stat };
  }

  // The parent is still the directory proved above (Windows: also at its own real path).
  function parentHolds(parent) {
    const now = lstatOrNull(parent.folder);
    if (!now?.isDirectory() || now.dev !== parent.stat.dev || now.ino !== parent.stat.ino) return false;
    return !WINDOWS || ownDirectory(parent.folder) !== null;
  }

  async function writeTemp(temp, bytes) {
    const handle = await openNoFollow(temp, CREATE_FLAGS, 0o644);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  function dropTemp(temp) {
    try { fs.unlinkSync(temp); } catch (error) { if (!absentCode(error)) log('WARN', 'team.project_file.temp_left', {}); }
  }

  // A file that is not there yet: linked in (EEXIST if anything took the name); with no hard links, renamed in after a
  // last look at the name.
  function placeNew(temp, target) {
    try {
      fs.linkSync(temp, target);
      return;
    } catch (error) {
      if (error?.code === 'EEXIST') throw error;
    }
    if (lstatOrNull(target) !== null) throw Object.assign(new Error('name taken'), { code: 'EEXIST' });
    fs.renameSync(temp, target);
  }

  const ownTemp = (file) => typeof file === 'string' && path.dirname(file) === projects && TEMP.test(path.basename(file));

  /** Writes `bytes` to a temp file in the projects root. { ok: true, staged } (hand it to `write`, then `drop`) or a refusal. */
  async function stage(bytes) {
    if (!(bytes instanceof Uint8Array) || typeof projects !== 'string') return refuse(WRITE_FAILED);
    const temp = path.join(projects, `.jenny-write-${randomId()}`);
    try {
      await writeTemp(temp, bytes);
      return { ok: true, staged: temp };
    } catch {
      dropTemp(temp);
      return refuse(WRITE_FAILED);
    }
  }

  /** Removes a staged file `write` did not use. */
  function drop(staged) {
    if (ownTemp(staged)) dropTemp(staged);
  }

  /**
   * Writes `bytes` to `relative`. `expect`: `{ absent: true }` (the file must not exist) or the identity the caller
   * read (readListed's `identity`). { ok: true, identity } or a refusal: PATH_INVALID, ROOT_UNAVAILABLE,
   * team_change_conflict (the file is not the one expected), team_file_write_failed. `staged`: these bytes already on
   * disk (`stage`); it is used up or removed either way.
   */
  async function write(projectId, relative, bytes, expect, staged = null) {
    const early = (refusal) => { drop(staged); return refusal; };
    const refused = checkPath(projectId, relative);
    if (refused) return early(refused);
    if (!(bytes instanceof Uint8Array) || !expect || typeof expect !== 'object') return early(refuse(WRITE_FAILED));
    const creating = expect.absent === true;
    const parent = parentOf(projectId, relative, creating);
    if (!parent.ok) return early(parent);
    const target = path.join(parent.folder, path.basename(relative));
    const ready = ownTemp(staged) ? { ok: true, staged } : await stage(bytes);
    if (!ready.ok) return ready;
    const temp = ready.staged;
    try {
      if (gate(projectId) || !parentHolds(parent)) return refuse(CONFLICT);
      const now = lstatOrNull(target);
      if (creating) {
        if (now !== null) return refuse(CONFLICT);
        placeNew(temp, target);
      } else {
        if (!now || !sameIdentity(now, expect) || !nameHolds(target)) return refuse(CONFLICT);
        // The replacement keeps the old file's permission bits (never its set-id bits); a failure keeps the default.
        try { chmod(temp, Number(now.mode & 0o777n)); } catch { log('INFO', 'team.project_file.mode_not_kept', {}); }
        fs.renameSync(temp, target);
      }
    } catch (error) {
      return refuse(error?.code === 'EEXIST' || error?.code === 'file_changed' ? CONFLICT : WRITE_FAILED);
    } finally {
      dropTemp(temp);
    }
    await syncDirectory(parent.folder);
    const placed = lstatOrNull(target);
    if (!placed?.isFile()) return refuse(WRITE_FAILED);
    return { ok: true, identity: identityOf(placed) };
  }

  /** Removes `relative` while it is still the file `expect` names. { ok: true } or a refusal as `write`. */
  function remove(projectId, relative, expect) {
    const refused = checkPath(projectId, relative);
    if (refused) return refused;
    if (!expect || typeof expect !== 'object' || expect.absent) return refuse(WRITE_FAILED);
    const parent = parentOf(projectId, relative, false);
    if (!parent.ok) return parent;
    const target = path.join(parent.folder, path.basename(relative));
    const now = lstatOrNull(target);
    if (!now || !sameIdentity(now, expect) || !nameHolds(target) || !parentHolds(parent)) return refuse(CONFLICT);
    try {
      fs.unlinkSync(target);
    } catch (error) {
      return refuse(absentCode(error) ? CONFLICT : WRITE_FAILED);
    }
    return { ok: true };
  }

  /** Removes write leftovers (regular files only) from the projects root; answers the count removed. */
  function sweep() {
    if (typeof projects !== 'string' || !ownDirectory(projects)) return 0;
    let names;
    try { names = fs.readdirSync(projects, { withFileTypes: true }); } catch { return 0; }
    let removed = 0;
    for (const entry of names.slice(0, SWEEP_LIMIT * 16)) {
      if (removed >= SWEEP_LIMIT || !TEMP.test(entry.name) || !entry.isFile()) continue;
      try { fs.unlinkSync(path.join(projects, entry.name)); removed += 1; } catch { /* the next start tries again */ }
    }
    if (removed) log('INFO', 'team.project_file.swept', { count: removed });
    return removed;
  }

  return Object.freeze({ write, remove, sweep, stage, drop });
}

module.exports = { createProjectFileWrite };
