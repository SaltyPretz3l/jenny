'use strict';

// How a root's budget record.json is read, cached, written and recovered (row 236
// W1.4). RootRunBudgetStore installs the methods below on its prototype; the record
// schema and every budget rule stay in budgets.js.
//
// The cache holds each root's validated record, deep-frozen so callers share it
// instead of cloning, plus a Map<operation_id, index>. An entry is used only while
// record.json still has the stat identity seen when it was stored, checked with one
// stat on every lookup, so an out-of-band write is observed on the next call.
// Identity is (dev, ino, size, mtime ns, ctime ns) from a bigint stat. An atomic
// replacement always gives the file a new inode/FileId, because the temp file and
// the target exist together, so detection never rests on timestamps alone. A file
// system without stable file IDs (ino 0) is never cached. Doubt is a miss: a stat
// error, an untrusted key, or a key that changed while the record was being read.

const fs = require('node:fs');
const path = require('node:path');
const { stableJson } = require('./contracts');

function readStatKey(file) {
  let stat;
  try {
    stat = fs.statSync(file, { bigint: true });
  } catch (_error) {
    return null;
  }
  return Object.freeze({ dev: stat.dev, ino: stat.ino, size: stat.size,
    mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs });
}

function trustedKey(key) {
  return Boolean(key) && key.ino !== 0n;
}

function sameKey(left, right) {
  return Boolean(left && right) && left.dev === right.dev && left.ino === right.ino
    && left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

function freezeReservation(reservation) {
  Object.freeze(reservation.maxima);
  if (reservation.settlement) {
    if (reservation.settlement.usage) Object.freeze(reservation.settlement.usage);
    Object.freeze(reservation.settlement);
  }
  return Object.freeze(reservation);
}

function freezeRecord(record) {
  Object.freeze(record.allowed_provider_ids);
  Object.freeze(record.limits);
  Object.freeze(record.charged);
  for (const reservation of record.reservations) freezeReservation(reservation);
  Object.freeze(record.reservations);
  return Object.freeze(record);
}

function indexOperations(reservations) {
  const index = new Map();
  reservations.forEach((reservation, position) => index.set(reservation.operation_id, position));
  return index;
}

// Roots kept at once. A long-lived process sees many root runs; only recent ones are
// hot, and a miss costs one read of record.json (row 236 deferred finding).
const MAX_CACHED_BUDGET_RECORDS = 64;

class BudgetRecordCache {
  constructor({ maxEntries = MAX_CACHED_BUDGET_RECORDS } = {}) {
    this.entries = new Map();
    this.maxEntries = maxEntries;
  }

  // The cached entry when `key`, a fresh stat of record.json, proves it current.
  lookup(rootRunId, key) {
    const entry = this.entries.get(rootRunId);
    this.entries.delete(rootRunId);
    if (entry && trustedKey(key) && sameKey(entry.statKey, key)) {
      this.entries.set(rootRunId, entry); // most recently used last
      return entry;
    }
    return null;
  }

  // Returns the entry for this call; it is kept for later calls only under a trusted key.
  store(rootRunId, key, record, opIndex = indexOperations(record.reservations)) {
    const cached = trustedKey(key);
    const entry = { statKey: cached ? key : null, record, frozenRecord: record, opIndex };
    this.entries.delete(rootRunId);
    if (cached) {
      this.entries.set(rootRunId, entry);
      while (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value);
    }
    return entry;
  }

  // After the store's own atomic write of `record` (`bytes` long): keep it only when
  // the fresh stat proves that write, meaning a trusted key of the written size that
  // differs from the known key of the record it replaced. False: read it back instead.
  publish(rootRunId, key, record, { bytes, entry = null, added = null, created = false }) {
    if (!trustedKey(key) || key.size !== BigInt(bytes)
      || (!created && (!entry?.statKey || sameKey(entry.statKey, key)))) return false;
    const opIndex = entry ? entry.opIndex : indexOperations(record.reservations);
    if (added !== null) opIndex.set(added, record.reservations.length - 1);
    this.store(rootRunId, key, record, opIndex);
    return true;
  }

  drop(rootRunId) {
    this.entries.delete(rootRunId);
  }

  clear() {
    this.entries.clear();
  }
}

function createRecordPersistenceMethods({ fail, RuntimeBudgetError, validateRecord, maxDocumentBytes }) {
  return {
    recover() {
      if (!this.pendingWrite) return this.snapshot();
      const pending = this.pendingWrite;
      this.cache.clear();
      try {
        const read = this._readMaybe(pending.rootRunId, { allowEmpty: pending.previous === null });
        if (read && stableJson(read) === stableJson(pending.next)) {
          this.rootIds.add(pending.rootRunId);
        } else if (pending.previous && read
          && stableJson(read) === stableJson(pending.previous)) {
          // A reservation that never authorized dispatch can be retried. A
          // settlement contains observed consumption and must not be forgotten.
          if (pending.mustCommit) {
            this.io.writeJsonAtomic(this._file(pending.rootRunId), pending.next);
            if (stableJson(this._readMaybe(pending.rootRunId)) !== stableJson(pending.next)) {
              throw fail('budget_publication_mismatch');
            }
          }
        } else if (pending.previous === null && read === null) {
          this.io.writeJsonAtomic(this._file(pending.rootRunId), pending.next);
          const persisted = this._readMaybe(pending.rootRunId);
          if (stableJson(persisted) !== stableJson(pending.next)) {
            throw fail('budget_publication_mismatch');
          }
          this.rootIds.add(pending.rootRunId);
        } else {
          throw fail('budget_recovery_conflict');
        }
        this.pendingWrite = null;
        this.readOnly = false;
        this.reason = null;
        return this.snapshot();
      } catch (error) {
        this._block(error, pending);
        throw error instanceof RuntimeBudgetError ? error : fail('budget_recovery_failed', error);
      }
    },

    // A cached entry is used only while the stat taken here proves record.json
    // unchanged; otherwise the record is read, validated and cached again.
    _readEntry(directory, rootRunId = null) {
      this._assertRoot();
      this._assertDirectory(directory);
      const file = path.join(directory, 'record.json');
      const before = readStatKey(file);
      const cached = rootRunId === null ? null : this.cache.lookup(rootRunId, before);
      if (cached) return cached;
      const result = this.io.readJson(file, { maxBytes: maxDocumentBytes });
      this._assertDirectory(directory);
      if (result.status !== 'ok') throw fail('budget_record_unreadable', result.error);
      const record = freezeRecord(validateRecord(result.value));
      if (this._directory(record.root_run_id) !== directory) throw fail('budget_root_id_conflict');
      const after = readStatKey(file);
      return this.cache.store(record.root_run_id, sameKey(before, after) ? after : null, record);
    },

    _readMaybe(rootRunId, { allowEmpty = false } = {}) {
      const directory = this._directory(rootRunId);
      this._assertRoot();
      this._assertDirectory(directory, { allowEmpty });
      const result = this.io.readJson(path.join(directory, 'record.json'), {
        maxBytes: maxDocumentBytes,
      });
      this._assertDirectory(directory, { allowEmpty: result.status === 'missing' && allowEmpty });
      if (result.status === 'missing' && allowEmpty) return null;
      if (result.status !== 'ok') throw fail('budget_record_unreadable', result.error);
      const record = validateRecord(result.value);
      if (record.root_run_id !== rootRunId || this._directory(record.root_run_id) !== directory) {
        throw fail('budget_root_id_conflict');
      }
      return record;
    },

    // `next` and `previous` are frozen records, so the pending recovery state holds
    // them without copies. `entry` is the cache entry `previous` was read from.
    _write(rootRunId, next, previous, { entry = null, added = null, mustCommit = false } = {}) {
      const bytes = Buffer.byteLength(JSON.stringify(next), 'utf8');
      if (bytes > maxDocumentBytes) throw fail('budget_document_capacity');
      const pending = { rootRunId, previous, next, mustCommit };
      const directory = this._directory(rootRunId);
      this._assertRoot();
      this._assertDirectory(directory, { allowEmpty: previous === null });
      this.cache.drop(rootRunId);
      try {
        this.io.writeJsonAtomic(this._file(rootRunId), next);
        this._assertRoot();
        this._assertDirectory(directory);
        const key = readStatKey(this._file(rootRunId));
        if (!this.cache.publish(rootRunId, key, next, { bytes, entry, added, created: previous === null })
          && stableJson(this._readMaybe(rootRunId)) !== stableJson(next)) {
          throw fail('budget_publication_mismatch');
        }
      } catch (error) {
        this._block(fail('budget_write_uncertain', error), pending);
        throw fail('budget_write_uncertain', error);
      }
    },

    _block(error, pending = this.pendingWrite) {
      this.cache.clear();
      this.readOnly = true;
      this.reason = String(error?.code || error?.message || 'budget_store_read_only').slice(0, 256);
      this.pendingWrite = pending;
    },
  };
}

module.exports = {
  BudgetRecordCache,
  createRecordPersistenceMethods,
  freezeRecord,
  freezeReservation,
};
