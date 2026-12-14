'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { hostFailure } = require('../api-contract');
const { logCode, readBytes, writeText } = require('../../services/host/durable-json');
const { isProjectId } = require('./member-schema');
const { safeLogger } = require('./safe-logger');

/**
 * Keyed per-entity JSON document store under a host profile folder (row 223,
 * generalized in row 235 W3.4). Used by `project-settings-store.js`,
 * `project-brain-store.js`, and `conversation-threads-store.js`.
 *
 * - Missing file reads as the store's empty document; reads never write files.
 * - Atomic writes (temp file, fsync, rename via durable-json); links and hard
 *   links are never followed; reads enforce `maxBytes`.
 * - Content refusals are set aside once (`<id>.refused-<ms>.json`) and read back
 *   as empty; newer schemas are untouched and fail closed; transient fs errors
 *   report unavailable and retry on the next read.
 */
const DEFAULT_CACHE_MAX = 64;
const PRUNE_MAX = 4096;
const PROJECT_FILE = /^(project_[A-Za-z0-9_-]{1,128})(?:\.refused-\d{1,16})?\.json$/u;

/**
 * Reads, parses, and validates one JSON document file.
 * Returns `{ ok: true, doc }` (`doc: null` when absent or set aside) or `{ ok: false }`.
 */
function readDocument({ file, maxBytes, validate, setAside, log }) {
  let doc;
  try {
    const bytes = readBytes(file, { maxBytes });
    if (bytes === null) return { ok: true, doc: null };
    doc = JSON.parse(bytes.toString('utf8'));
  } catch (error) {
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

function stillLive(isLive, id) {
  try { return isLive(id) !== false; } catch { return true; }
}

function createKeyedJsonStore({
  userDataPath,
  dir,
  maxBytes,
  validate,
  empty,
  isId = isProjectId,
  idLogKey = 'project_id',
  filePattern = PROJECT_FILE,
  cacheMax = DEFAULT_CACHE_MAX,
  cloneOnAccess = true,
  logName,
  logger = null,
  now = Date.now,
} = {}) {
  if (typeof userDataPath !== 'string' || !userDataPath) throw new TypeError('createKeyedJsonStore requires userDataPath.');
  if (typeof validate !== 'function' || typeof empty !== 'function' || !Number.isSafeInteger(maxBytes)) {
    throw new TypeError('createKeyedJsonStore requires validate, empty and maxBytes.');
  }
  const root = path.join(userDataPath, dir);
  const log = safeLogger(logger);
  const cache = new Map();
  const fileOf = (id) => path.join(root, `${id}.json`);
  const maybeClone = (doc) => (cloneOnAccess ? structuredClone(doc) : doc);

  function remember(id, doc) {
    cache.delete(id);
    cache.set(id, maybeClone(doc));
    while (cache.size > cacheMax) cache.delete(cache.keys().next().value);
  }

  function setAside(id, reason) {
    try { fs.renameSync(fileOf(id), path.join(root, `${id}.refused-${now()}.json`)); }
    catch (error) {
      log('WARN', `${logName}.set_aside_failed`, { [idLogKey]: id, reason: logCode(error) });
      return false;
    }
    log('WARN', `${logName}.set_aside`, { [idLogKey]: id, reason });
    return true;
  }

  function readDoc(id) {
    if (!isId(id)) return { ok: false };
    const held = cache.get(id);
    if (held) {
      cache.delete(id);
      cache.set(id, held);
      return { ok: true, doc: maybeClone(held) };
    }
    const got = readDocument({
      file: fileOf(id),
      maxBytes,
      validate: (doc) => validate(doc, id),
      setAside: (reason) => setAside(id, reason),
      log: (event, fields) => log('WARN', `${logName}.${event}`, { [idLogKey]: id, ...fields }),
    });
    if (!got.ok) return { ok: false };
    const value = got.doc ?? empty(id);
    remember(id, value);
    return { ok: true, doc: maybeClone(value) };
  }

  /** Returns `'ok'`, `'too_large'`, or `'failed'`. */
  function writeDoc(id, doc, { checkValidate = true, enforceMaxBytes = false } = {}) {
    if (!isId(id)) return 'failed';
    if (checkValidate && validate(doc, id).ok !== true) return 'failed';
    const text = JSON.stringify(doc);
    if (enforceMaxBytes && Buffer.byteLength(text, 'utf8') > maxBytes) return 'too_large';
    try { writeText(fileOf(id), text); }
    catch (error) {
      cache.delete(id);
      log('WARN', `${logName}.write_failed`, { [idLogKey]: id, reason: logCode(error) });
      return 'failed';
    }
    remember(id, doc);
    return 'ok';
  }

  function entriesOf(listEvent = `${logName}.list_failed`) {
    try { return fs.readdirSync(root, { withFileTypes: true }); }
    catch (error) {
      if (error?.code !== 'ENOENT') log('WARN', listEvent, { reason: logCode(error) });
      return null;
    }
  }

  function remove(id, { includeSetAside = true } = {}) {
    cache.delete(id);
    if (!isId(id)) return false;
    if (!includeSetAside) {
      try { fs.unlinkSync(fileOf(id)); }
      catch (error) {
        if (error?.code === 'ENOENT') return true;
        log('WARN', `${logName}.remove_failed`, { [idLogKey]: id, reason: logCode(error) });
        return false;
      }
      return true;
    }
    const names = entriesOf();
    if (names === null) return !fs.existsSync(root);
    let left = false;
    for (const entry of names.slice(0, PRUNE_MAX)) {
      const match = entry.isFile() ? filePattern.exec(entry.name) : null;
      if (!match || match[1] !== id) continue;
      try { fs.unlinkSync(path.join(root, entry.name)); }
      catch (error) {
        if (error?.code === 'ENOENT') continue;
        left = true;
        log('WARN', `${logName}.remove_failed`, { [idLogKey]: id, reason: logCode(error) });
      }
    }
    return !left;
  }

  function prune(isLive, { extraEntry = null, listEvent = `${logName}.list_failed` } = {}) {
    const names = entriesOf(listEvent);
    if (names === null) return 0;
    let removed = 0;
    for (const entry of names.slice(0, PRUNE_MAX)) {
      if (extraEntry) {
        const extra = extraEntry(entry, (id) => stillLive(isLive, id), (id) => cache.delete(id));
        if (extra.handled) {
          removed += extra.removed || 0;
          continue;
        }
      }
      const match = entry.isFile() ? filePattern.exec(entry.name) : null;
      if (!match) continue;
      if (stillLive(isLive, match[1])) continue;
      cache.delete(match[1]);
      try { fs.unlinkSync(path.join(root, entry.name)); removed += 1; } catch { /* next start tries again */ }
    }
    if (removed) log('INFO', `${logName}.pruned`, { count: removed });
    return removed;
  }

  return Object.freeze({ root, readDoc, writeDoc, remove, prune, evict: (id) => cache.delete(id) });
}

function createProjectDocStore({
  userDataPath, dir, maxBytes, validate, empty, key, reasons, logName, logger = null, now = Date.now,
} = {}) {
  if (typeof userDataPath !== 'string' || !userDataPath) throw new TypeError('createProjectDocStore requires userDataPath.');
  if (typeof validate !== 'function' || typeof empty !== 'function' || !Number.isSafeInteger(maxBytes)) {
    throw new TypeError('createProjectDocStore requires validate, empty and maxBytes.');
  }
  const unavailable = () => hostFailure('unavailable', reasons.unavailable);
  const writeFailed = () => hostFailure('persistence', reasons.writeFailed, '', true);
  const store = createKeyedJsonStore({
    userDataPath, dir, maxBytes, validate, empty, logName, logger, now,
  });
  return Object.freeze({
    read(projectId) {
      const got = store.readDoc(projectId);
      return got.ok ? { ok: true, [key]: got.doc } : unavailable();
    },
    write(projectId, doc) {
      return store.writeDoc(projectId, doc) === 'ok' ? { ok: true } : writeFailed();
    },
    remove: (projectId) => store.remove(projectId),
    prune: (isLive) => store.prune(isLive),
  });
}

module.exports = { createKeyedJsonStore, createProjectDocStore, readDocument };
