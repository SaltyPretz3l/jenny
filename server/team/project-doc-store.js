'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { hostFailure } = require('../api-contract');
const { logCode, readBytes, writeText } = require('../../services/host/durable-json');
const { isProjectId } = require('./member-schema');
const { safeLogger } = require('./safe-logger');

/**
 * One JSON document per team project under a host profile folder (row 223): the project settings
 * (`team-project-policy`, Phase 3, project-settings-store.js) and the project brain (`team-project-brain`, Phase 4,
 * project-brain-store.js) share these mechanics.
 *
 * - A missing file reads as the store's empty document (rev 0); a document is never created by a read.
 * - Atomic: every write is temp file, fsync, rename (services/host/durable-json.js); a link or a hard-linked file is
 *   never read, and the whole file is read with the store's byte cap.
 * - A file refused for its content is set aside once (renamed `<project_id>.refused-<ms>.json`, never rewritten in
 *   place) and the project reads as empty; a schema newer than this build is never touched and reads as unavailable
 *   until a build that knows it; a passing fs error answers unavailable and the next read retries.
 * - Deleted with its project (`remove`); `prune` drops the files of projects that no longer exist, once at start.
 *
 * The store decides nothing about who may act: its operations module does, behind the router's authorization.
 * Log lines carry a reason word and a project id, never a path, a name or the document's text.
 *
 * options: userDataPath, dir (STORE_DIRS entry), maxBytes, validate(doc, projectId), empty(projectId), key (the
 * answer's field: `settings`, `brain`), reasons { unavailable, writeFailed }, logName (the log event prefix).
 */
const CACHE_MAX = 64; // a team's project limit, so one projects list (a read per row) never evicts its own reads
const PRUNE_MAX = 4096;
const FILE = /^(project_[A-Za-z0-9_-]{1,128})(?:\.refused-\d{1,16})?\.json$/u;

/**
 * The read both project stores share (this one and project-snapshots-store.js): `file` parsed and validated.
 * { ok: true, doc } (null when there is no file, or its content was refused and set aside), or { ok: false } (a passing
 * fs error, a schema newer than this build, or a set-aside that failed). `log(event, fields)` names what happened.
 */
function readDocument({ file, maxBytes, validate, setAside, log }) {
  let doc;
  try {
    const bytes = readBytes(file, { maxBytes });
    if (bytes === null) return { ok: true, doc: null };
    doc = JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    // An fs error (busy, denied) or a file that changed while read is passing: nothing moves, the next read retries.
    // Broken JSON, a link, a hard link or an oversized file is the content's fault: it is set aside.
    if ((typeof error?.code === 'string' && error.code !== 'ELOOP') || error?.message === 'metadata_changed_during_read') {
      log('read_failed', { reason: logCode(error) });
      return { ok: false };
    }
    return setAside('unreadable') ? { ok: true, doc: null } : { ok: false };
  }
  const verdict = validate(doc);
  if (verdict.ok === true) return { ok: true, doc };
  if (verdict.schema) { log('schema_newer', {}); return { ok: false }; }
  return setAside(verdict.reason || 'shape_invalid') ? { ok: true, doc: null } : { ok: false };
}

// A check that throws keeps the file.
function stillLive(isLive, projectId) {
  try { return isLive(projectId) !== false; } catch { return true; }
}

function createProjectDocStore({
  userDataPath, dir, maxBytes, validate, empty, key, reasons, logName, logger = null, now = Date.now,
} = {}) {
  if (typeof userDataPath !== 'string' || !userDataPath) throw new TypeError('createProjectDocStore requires userDataPath.');
  if (typeof validate !== 'function' || typeof empty !== 'function' || !Number.isSafeInteger(maxBytes)) {
    throw new TypeError('createProjectDocStore requires validate, empty and maxBytes.');
  }
  const root = path.join(userDataPath, dir);
  const log = safeLogger(logger);
  const cache = new Map(); // projectId -> validated document, most recent last
  const unavailable = () => hostFailure('unavailable', reasons.unavailable);
  const writeFailed = () => hostFailure('persistence', reasons.writeFailed, '', true);

  const fileOf = (projectId) => path.join(root, `${projectId}.json`);
  function remember(projectId, doc) {
    cache.delete(projectId);
    cache.set(projectId, structuredClone(doc));
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  }

  function setAside(projectId, reason) {
    try { fs.renameSync(fileOf(projectId), path.join(root, `${projectId}.refused-${now()}.json`)); }
    catch (error) { log('WARN', `${logName}.set_aside_failed`, { project_id: projectId, reason: logCode(error) }); return false; }
    log('WARN', `${logName}.set_aside`, { project_id: projectId, reason });
    return true;
  }

  const answer = (projectId, doc) => ({ ok: true, [key]: structuredClone(doc ?? empty(projectId)) });

  /** { ok: true, [key]: doc } (the empty document when there is no file), or the store's unavailable failure. */
  function read(projectId) {
    if (!isProjectId(projectId)) return unavailable();
    const held = cache.get(projectId);
    if (held) { cache.delete(projectId); cache.set(projectId, held); return answer(projectId, held); }
    const got = readDocument({ file: fileOf(projectId), maxBytes, validate: (doc) => validate(doc, projectId),
      setAside: (reason) => setAside(projectId, reason),
      log: (event, fields) => log('WARN', `${logName}.${event}`, { project_id: projectId, ...fields }) });
    if (!got.ok) return unavailable();
    remember(projectId, got.doc ?? empty(projectId));
    return answer(projectId, got.doc);
  }

  /** { ok: true }, or the store's write failure (a document that does not validate writes nothing). */
  function write(projectId, doc) {
    if (!isProjectId(projectId) || validate(doc, projectId).ok !== true) return writeFailed();
    try { writeText(fileOf(projectId), JSON.stringify(doc)); }
    catch (error) {
      cache.delete(projectId);
      log('WARN', `${logName}.write_failed`, { project_id: projectId, reason: logCode(error) });
      return writeFailed();
    }
    remember(projectId, doc);
    return { ok: true };
  }

  function entriesOf() {
    try { return fs.readdirSync(root, { withFileTypes: true }); }
    catch (error) {
      if (error?.code !== 'ENOENT') log('WARN', `${logName}.list_failed`, { reason: logCode(error) });
      return null;
    }
  }

  /** Removes a project's file and its set-aside copies; true when none are left. */
  function remove(projectId) {
    cache.delete(projectId);
    if (!isProjectId(projectId)) return false;
    const names = entriesOf();
    if (names === null) return !fs.existsSync(root);
    let left = false;
    for (const entry of names.slice(0, PRUNE_MAX)) {
      const match = entry.isFile() ? FILE.exec(entry.name) : null;
      if (!match || match[1] !== projectId) continue;
      try { fs.unlinkSync(path.join(root, entry.name)); }
      catch (error) {
        if (error?.code === 'ENOENT') continue;
        left = true;
        log('WARN', `${logName}.remove_failed`, { project_id: projectId, reason: logCode(error) });
      }
    }
    return !left;
  }

  /** Drops every file (set-aside ones too) of a project `isLive(id)` denies (a throw keeps it); answers the count removed. */
  function prune(isLive) {
    const names = entriesOf();
    if (names === null) return 0;
    let removed = 0;
    for (const entry of names.slice(0, PRUNE_MAX)) {
      const match = entry.isFile() ? FILE.exec(entry.name) : null;
      if (!match) continue;
      if (stillLive(isLive, match[1])) continue;
      cache.delete(match[1]);
      try { fs.unlinkSync(path.join(root, entry.name)); removed += 1; } catch { /* the next start tries again */ }
    }
    if (removed) log('INFO', `${logName}.pruned`, { count: removed });
    return removed;
  }

  return Object.freeze({ read, write, remove, prune });
}

module.exports = { createProjectDocStore, readDocument };
