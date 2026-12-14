'use strict';

// Row 223 Phase 6 (TEAM_COLLABORATION_OVERHAUL_2026-12-07.md 3.6): the pre-edit copies behind a team project's Changes
// tab, under `<profile>/team-project-snapshots/<project_id>/` (collab-contract.js STORE_DIRS.project_snapshots).
//
// - One manifest per project (`manifest.json`, collab-schemas-work.js validateSnapshotManifest) with hashes, sizes and
//   names only; the earlier bytes of each kept change live beside it as `<session_id or _files>/<snapshot_id>.bin`.
// - Bounded: at most SNAPSHOTS_PER_PROJECT_MAX_BYTES of kept bytes and SNAPSHOT_ENTRIES_MAX changes per project; adding
//   one past either cap drops the oldest changes first, with their bytes.
// - Atomic: a copy is written (temp file, fsync, rename) before the manifest names it, and the manifest the same way;
//   a copy is read without following a link, at exactly its recorded size, and must hash to its recorded digest.
// - A manifest refused for its content (broken JSON, a link, a shape that does not validate) is set aside once and the
//   project starts empty; a newer schema is never touched and reads as unavailable; a passing fs error answers
//   unavailable and the next read retries. Copies the manifest does not name are removed once per project in this
//   process, on the event loop's next turn after its manifest is first read (`tidy`), never inside that read.
// - Deleted with its project (`remove`); `prune` drops the folders of projects that no longer exist, once at start.
// - Synchronous: a change runs with no await between its read and its write. Not in team backups or exports
//   (team-export.js leaves this folder out).
// The store decides nothing about who may act. Log lines carry a reason word and a project id, never a path or a name.

const fs = require('node:fs');
const path = require('node:path');

const { hostFailure } = require('../api-contract');
const { logCode, readBytes, writeBytes, writeText } = require('../../services/host/durable-json');
const { sha256 } = require('./project-changes-track');
const { readDocument } = require('./project-doc-store');
const { removeTreeSync } = require('../../services/fs-remove-no-follow');
const { LIMITS, STORE_DIRS } = require('./collab-contract');
const { emptySnapshotManifest, validateSnapshotManifest } = require('./collab-schemas-work');
const { isSessionId } = require('./ids');
const { isProjectId } = require('./member-schema');
const { safeLogger } = require('./safe-logger');

const MANIFEST = 'manifest.json';
const NO_SESSION = '_files';
// 8,192 entries of a few hundred bytes each.
const MANIFEST_MAX_BYTES = 8 * 1024 * 1024;
const CACHE_MAX = 16;
const PRUNE_MAX = 4096;
const BLOB = /^snap_[0-9A-HJKMNP-TV-Z]{26}\.bin$/u;
const SESSION_DIR = /^(?:sess_[A-Za-z0-9_-]{1,123}|_files)$/u;

function createProjectSnapshotsStore({ userDataPath, logger = null, now = Date.now, maxBytes = LIMITS.SNAPSHOTS_PER_PROJECT_MAX_BYTES } = {}) {
  if (typeof userDataPath !== 'string' || !userDataPath) throw new TypeError('createProjectSnapshotsStore requires userDataPath.');
  const root = path.join(userDataPath, STORE_DIRS.project_snapshots);
  const log = safeLogger(logger);
  // A test may ask for a smaller cap; never a larger one than the manifest's own.
  const keepBytes = Math.min(LIMITS.SNAPSHOTS_PER_PROJECT_MAX_BYTES, Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : Infinity);
  const cache = new Map(); // projectId -> validated manifest, most recent last
  const tidied = new Set();
  const tidying = new Map(); // projectId -> the immediate that will tidy it
  const unavailable = () => hostFailure('unavailable', 'team_changes_unavailable');
  const writeFailed = () => hostFailure('persistence', 'team_file_write_failed', '', true);

  const projectDir = (projectId) => path.join(root, projectId);
  const sessionDir = (entry) => (isSessionId(entry.session_id) ? entry.session_id : NO_SESSION);
  const blobFile = (projectId, entry) => path.join(projectDir(projectId), sessionDir(entry), `${entry.snapshot_id}.bin`);

  // A folder this store made: a real directory (never a link), made when missing.
  function ownFolder(folder) {
    try {
      if (fs.lstatSync(folder).isDirectory()) return true;
      return false;
    } catch (error) {
      if (error?.code !== 'ENOENT') return false;
    }
    try { fs.mkdirSync(folder, { mode: 0o700 }); return fs.lstatSync(folder).isDirectory(); } catch { return false; }
  }

  function remember(projectId, doc) {
    cache.delete(projectId);
    cache.set(projectId, doc);
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  }

  function setAside(projectId, reason) {
    const file = path.join(projectDir(projectId), MANIFEST);
    try { fs.renameSync(file, path.join(projectDir(projectId), `manifest.refused-${now()}.json`)); }
    catch (error) { log('WARN', 'team_snapshots.set_aside_failed', { project_id: projectId, reason: logCode(error) }); return false; }
    log('WARN', 'team_snapshots.set_aside', { project_id: projectId, reason });
    return true;
  }

  // Tidy runs on the next turn, not in the read that found the manifest. It is one synchronous run, so it never falls
  // between an `add`'s copy and its manifest; `remove` and `prune` call it off. It names the manifest as it is then.
  function scheduleTidy(projectId) {
    if (tidied.has(projectId) || tidying.has(projectId)) return;
    const handle = setImmediate(() => { tidying.delete(projectId); tidy(projectId); });
    handle.unref?.();
    tidying.set(projectId, handle);
  }

  function cancelTidy(projectId) {
    const handle = tidying.get(projectId);
    if (handle === undefined) return;
    clearImmediate(handle);
    tidying.delete(projectId);
  }

  // Copies of this project the manifest does not name (a write the manifest never took, a dropped change).
  function tidy(projectId) {
    const doc = cache.get(projectId);
    if (tidied.has(projectId) || !doc) return; // a manifest no longer held is named again by the next read
    tidied.add(projectId);
    const named = new Set(doc.entries.map((entry) => path.join(sessionDir(entry), `${entry.snapshot_id}.bin`)));
    let folders;
    try { folders = fs.readdirSync(projectDir(projectId), { withFileTypes: true }); } catch { return; }
    for (const folder of folders.slice(0, PRUNE_MAX)) {
      if (!folder.isDirectory() || !SESSION_DIR.test(folder.name)) continue;
      let names;
      try { names = fs.readdirSync(path.join(projectDir(projectId), folder.name)); } catch { continue; }
      for (const name of names.slice(0, LIMITS.SNAPSHOT_ENTRIES_MAX)) {
        if (BLOB.test(name) && !named.has(path.join(folder.name, name))) {
          try { fs.unlinkSync(path.join(projectDir(projectId), folder.name, name)); } catch { /* the next start tries again */ }
        }
      }
    }
  }

  /** { ok: true, manifest } (an empty one when there is no file; never a shared copy), or unavailable. */
  function read(projectId) {
    if (!isProjectId(projectId)) return unavailable();
    const held = cache.get(projectId);
    if (held) { remember(projectId, held); return { ok: true, manifest: structuredClone(held) }; }
    const got = readDocument({ file: path.join(projectDir(projectId), MANIFEST), maxBytes: MANIFEST_MAX_BYTES,
      validate: (doc) => validateSnapshotManifest(doc, projectId), setAside: (reason) => setAside(projectId, reason),
      log: (event, fields) => log('WARN', `team_snapshots.${event}`, { project_id: projectId, ...fields }) });
    if (!got.ok) return unavailable();
    const doc = got.doc ?? emptySnapshotManifest(projectId);
    remember(projectId, doc);
    if (got.doc) scheduleTidy(projectId);
    return { ok: true, manifest: structuredClone(doc) };
  }

  /**
   * The cached manifest itself, for a read-only walk (no copy). Never mutate it: `add` and `markReverted` copy the entries
   * array and replace what they change, so a view held across an await stays the manifest it was.
   */
  function view(projectId) {
    const held = cache.get(projectId);
    if (held) { remember(projectId, held); return { ok: true, manifest: held }; }
    const fresh = read(projectId);
    return fresh.ok ? { ok: true, manifest: cache.get(projectId) } : fresh;
  }

  function writeManifest(projectId, doc) {
    if (validateSnapshotManifest(doc, projectId).ok !== true) return false;
    try { writeText(path.join(projectDir(projectId), MANIFEST), JSON.stringify(doc)); }
    catch (error) {
      cache.delete(projectId);
      log('WARN', 'team_snapshots.write_failed', { project_id: projectId, reason: logCode(error) });
      return false;
    }
    remember(projectId, doc);
    return true;
  }

  function dropBlob(projectId, entry) {
    if (!entry.kept || !entry.existed) return;
    try { fs.unlinkSync(blobFile(projectId, entry)); } catch { /* tidy takes it at the next start */ }
  }

  /**
   * Adds one change, its earlier bytes (`bytes`, for a kept change of a file that existed) first. The oldest changes go
   * while the project is past either cap. { ok: true, dropped } (the snapshot ids dropped), or a failure.
   */
  function add(projectId, entry, bytes = null) {
    const held = view(projectId);
    if (!held.ok) return held;
    if (!ownFolder(root) || !ownFolder(projectDir(projectId))) return unavailable();
    const keepsBytes = entry.kept && entry.existed;
    if (keepsBytes) {
      if (!(bytes instanceof Uint8Array) || bytes.length !== entry.size_bytes || sha256(bytes) !== entry.pre_sha256) return writeFailed();
      if (!ownFolder(path.join(projectDir(projectId), sessionDir(entry)))) return unavailable();
      try { writeBytes(blobFile(projectId, entry), bytes); }
      catch (error) {
        log('WARN', 'team_snapshots.copy_failed', { project_id: projectId, reason: logCode(error) });
        return writeFailed();
      }
    }
    const doc = { ...held.manifest, entries: [...held.manifest.entries, { ...entry }] }; // copy-on-write: the cache stays whole on a failure
    doc.total_bytes += entry.size_bytes;
    const dropped = [];
    while (doc.entries.length > LIMITS.SNAPSHOT_ENTRIES_MAX || doc.total_bytes > keepBytes) {
      const oldest = doc.entries.shift();
      doc.total_bytes -= oldest.size_bytes;
      dropped.push(oldest);
    }
    if (!writeManifest(projectId, doc)) {
      if (keepsBytes) dropBlob(projectId, entry);
      return writeFailed();
    }
    for (const gone of dropped) dropBlob(projectId, gone);
    if (dropped.length) log('INFO', 'team_snapshots.swept', { project_id: projectId, count: dropped.length });
    return { ok: true, dropped: dropped.map((gone) => gone.snapshot_id) };
  }

  /** Marks one change reverted. { ok: true } or a failure (team_change_not_found when it is gone). */
  function markReverted(projectId, snapshotId, reverted) {
    const held = view(projectId);
    if (!held.ok) return held;
    const at = held.manifest.entries.findIndex((entry) => entry.snapshot_id === snapshotId);
    if (at < 0) return hostFailure('conflict', 'team_change_not_found');
    const entries = held.manifest.entries.slice();
    entries[at] = { ...entries[at], reverted: { ...reverted } };
    return writeManifest(projectId, { ...held.manifest, entries }) ? { ok: true } : writeFailed();
  }

  /**
   * The newest change `match(entry)` takes, visiting newest first until `stop(entry)` (no copy of the manifest is made);
   * a copy of it, or null (none, or the manifest unavailable).
   */
  function newest(projectId, match, stop = () => false) {
    const doc = cache.get(projectId) ?? (read(projectId).ok ? cache.get(projectId) : null);
    const entries = doc?.entries ?? [];
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      if (stop(entries[index])) return null;
      if (match(entries[index])) return structuredClone(entries[index]);
    }
    return null;
  }

  /** The earlier bytes of a kept change, checked against its size and digest; null when they cannot be read whole. */
  function bytesOf(projectId, entry) {
    if (!entry?.kept || !entry.existed) return null;
    try {
      const bytes = readBytes(blobFile(projectId, entry), { maxBytes: Math.max(1, entry.size_bytes) });
      return bytes && bytes.length === entry.size_bytes && sha256(bytes) === entry.pre_sha256 ? bytes : null;
    } catch {
      return null;
    }
  }

  function removeFolder(folder) {
    try {
      const stat = fs.lstatSync(folder);
      if (stat.isSymbolicLink()) fs.unlinkSync(folder);
      else removeTreeSync(folder);
      return true;
    } catch (error) {
      return error?.code === 'ENOENT';
    }
  }

  /** Removes a project's copies and manifest; true when nothing is left. */
  function remove(projectId) {
    cache.delete(projectId);
    tidied.delete(projectId);
    cancelTidy(projectId);
    if (!isProjectId(projectId)) return false;
    const done = removeFolder(projectDir(projectId));
    if (!done) log('WARN', 'team_snapshots.remove_failed', { project_id: projectId });
    return done;
  }

  /** Drops the folders of projects `isLive(id)` denies (a throw keeps it); answers the count removed. */
  function prune(isLive) {
    let names;
    try { names = fs.readdirSync(root, { withFileTypes: true }); } catch { return 0; }
    let removed = 0;
    for (const entry of names.slice(0, PRUNE_MAX)) {
      if (!isProjectId(entry.name)) continue;
      let live;
      try { live = isLive(entry.name) !== false; } catch { live = true; }
      if (live) continue;
      cache.delete(entry.name);
      cancelTidy(entry.name);
      if (removeFolder(path.join(root, entry.name))) removed += 1;
    }
    if (removed) log('INFO', 'team_snapshots.pruned', { count: removed });
    return removed;
  }

  return Object.freeze({ read, view, newest, add, markReverted, bytesOf, remove, prune });
}

module.exports = { createProjectSnapshotsStore };
