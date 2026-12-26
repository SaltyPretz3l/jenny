'use strict';

const path = require('node:path');
const {
  MAX_INDEX_BYTES,
  createIndexDocument,
  cloneJson,
  validId,
  validateIndexDocument,
} = require('./contracts');
const { RuntimeStoreError, isoNow } = require('./store-control');
const { RETENTION_MS, TERMINAL, isTerminalTombstone } = require('./terminal-retention-contract');

const PRUNE_JOURNAL_FILE = 'prune.json';
// Keep compacted tombstones for 60 days after compaction (90 days total after settlement),
// unless terminal count exceeds MAX_RETAINED_TOMBSTONES.
const PRUNE_RETENTION_MS = 60 * 24 * 60 * 60 * 1000;
const MAX_RETAINED_TOMBSTONES = 4000;
const MAX_PRUNE_BATCH = 513;
const DEFAULT_SCAN_LIMIT = 32;
const MAX_PRUNE_JOURNAL_BYTES = 64 * 1024;
const PRUNE_JOURNAL_KEYS = Object.freeze([
  'at', 'index_revision', 'schema_version', 'transaction_id', 'work_ids',
]);

function validTimestamp(value) {
  return typeof value === 'string' && value.length >= 20 && value.length <= 40
    && Number.isFinite(Date.parse(value));
}

function validatePruneJournal(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, reason: 'prune_journal_invalid' };
  }
  if (Object.keys(value).sort().join('\0') !== PRUNE_JOURNAL_KEYS.join('\0')) {
    return { ok: false, reason: 'prune_journal_invalid' };
  }
  if (value.schema_version !== 1 || !validId(value.transaction_id) || !validTimestamp(value.at)
    || !Number.isSafeInteger(value.index_revision) || value.index_revision < 1) {
    return { ok: false, reason: 'prune_journal_invalid' };
  }
  if (!Array.isArray(value.work_ids) || value.work_ids.length < 1
    || value.work_ids.length > MAX_PRUNE_BATCH) {
    return { ok: false, reason: 'prune_journal_invalid' };
  }
  const seen = new Set();
  for (const workId of value.work_ids) {
    if (!validId(workId) || seen.has(workId)) return { ok: false, reason: 'prune_journal_invalid' };
    seen.add(workId);
  }
  return { ok: true, journal: Object.freeze({ ...value, work_ids: Object.freeze([...value.work_ids]) }) };
}

function pruneJournalPath(store) {
  return path.join(store.root, PRUNE_JOURNAL_FILE);
}

function readPruneJournal(store) {
  const filePath = pruneJournalPath(store);
  const read = store._readDocument(filePath, MAX_PRUNE_JOURNAL_BYTES);
  if (read.status === 'missing') return { ok: true, journal: null };
  if (read.status === 'corrupt') return { ok: false, reason: 'prune_journal_unreadable', error: read.error };
  return validatePruneJournal(read.value);
}

function removePruneJournalBestEffort(store) {
  try {
    store.io.remove(pruneJournalPath(store));
  } catch (error) {
    try { store.logger?.('WARN', 'runtime_store.prune_journal_remove_failed', { error_code: error?.code || null }); }
    catch (_error) { /* Diagnostics must not hide a completed prune. */ }
  }
}

function removeWorkFilesBestEffort(store, workIds) {
  for (const workId of workIds) {
    try {
      store.io.remove(store._workPath(workId));
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    store.recordFiles.delete(workId);
    store.records.delete(workId);
  }
}

function reconcilePruneFailure(store, pruneJournal) {
  const persisted = store._readDocument(pruneJournalPath(store), MAX_PRUNE_JOURNAL_BYTES);
  if (persisted.status !== 'corrupt' && (persisted.status !== 'ok'
    || persisted.value.transaction_id !== pruneJournal.transaction_id)) {
    return true;
  }
  const previousIndex = store.index;
  if (persisted.status === 'ok') {
    store.records.clear();
    store.recordFiles.clear();
    store.index = createIndexDocument();
    store.readOnly = false;
    store.reason = null;
    store._load(false);
    if (!store.readOnly) return true;
  }
  const indexRead = store._readDocument(store.indexPath, MAX_INDEX_BYTES);
  const checked = indexRead.status === 'ok' ? validateIndexDocument(indexRead.value) : null;
  const source = checked?.ok ? checked.document : previousIndex;
  const dropped = new Set(pruneJournal.work_ids);
  store.index = createIndexDocument(
    source.summaries.filter(entry => !dropped.has(entry.work_id)),
    source.revision,
    source.next_submission_sequence,
  );
  return false;
}

// Only compacted records go, unless `canDropDetail(work)` proves the detail has no owner left (a deleted helper's).
function pruneWorkIds(store, workIds, { canDropDetail = null } = {}) {
  store._assertWritable();
  if (!Array.isArray(workIds) || workIds.length < 1 || workIds.length > MAX_PRUNE_BATCH) {
    throw new RuntimeStoreError('prune_request_invalid');
  }
  const uniqueIds = [];
  const dropSet = new Set();
  for (const id of workIds) {
    if (!validId(id)) throw new RuntimeStoreError('prune_request_invalid');
    if (dropSet.has(id)) continue;
    dropSet.add(id);
    uniqueIds.push(id);
  }
  for (const workId of uniqueIds) {
    const work = store.get(workId);
    if (!work || !TERMINAL.has(work.status)
      || !(canDropDetail?.(work) === true || (isTerminalTombstone(work.input) && !work.checkpoint_ref))) {
      throw new RuntimeStoreError('prune_work_not_eligible');
    }
  }
  const nextSummaries = store.index.summaries.filter(entry => !dropSet.has(entry.work_id));
  const nextIndex = createIndexDocument(
    nextSummaries,
    store.index.revision + 1,
    store.index.next_submission_sequence,
  );
  const checkedIndex = validateIndexDocument(nextIndex);
  if (!checkedIndex.ok) throw new RuntimeStoreError(checkedIndex.reason);
  const pruneJournal = {
    schema_version: 1,
    transaction_id: store.createId('prune'),
    work_ids: uniqueIds,
    index_revision: checkedIndex.document.revision,
    at: isoNow(store.now),
  };
  const checkedJournal = validatePruneJournal(pruneJournal);
  if (!checkedJournal.ok) throw new RuntimeStoreError(checkedJournal.reason);
  try {
    store.io.writeJsonAtomic(pruneJournalPath(store), checkedJournal.journal);
    store.io.writeJsonAtomic(store.indexPath, checkedIndex.document);
    removeWorkFilesBestEffort(store, uniqueIds);
  } catch (error) {
    if (reconcilePruneFailure(store, checkedJournal.journal)) {
      try { store.logger?.('WARN', 'runtime_store.prune_failed_reconciled', { error: error?.message || null }); }
      catch (_error) { /* Diagnostics must not hide the original failure. */ }
    } else {
      store._setReadOnly('prune_failed', error);
    }
    throw new RuntimeStoreError('prune_failed', error?.message || 'prune_failed');
  }
  store.index = checkedIndex.document;
  removePruneJournalBestEffort(store);
  return Object.freeze({ pruned: uniqueIds.length, work_ids: Object.freeze(uniqueIds) });
}

function pruneTerminalTombstones(store, {
  limit = 8,
  scanLimit = DEFAULT_SCAN_LIMIT,
  afterSequence = 0,
  maxAgeMs = PRUNE_RETENTION_MS,
  maxRetained = MAX_RETAINED_TOMBSTONES,
  canPrune,
} = {}) {
  store._assertWritable();
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PRUNE_BATCH
    || !Number.isSafeInteger(scanLimit) || scanLimit < 1 || scanLimit > MAX_PRUNE_BATCH
    || !Number.isSafeInteger(afterSequence) || afterSequence < 0
    || !Number.isSafeInteger(maxAgeMs) || maxAgeMs < 0
    || !Number.isSafeInteger(maxRetained) || maxRetained < 0
    || typeof canPrune !== 'function') {
    throw new RuntimeStoreError('prune_request_invalid');
  }
  const nowMs = Date.parse(isoNow(store.now));
  const compactCutoff = nowMs - RETENTION_MS;
  const tombstoneCutoff = nowMs - maxAgeMs;
  const ordered = [...store.index.summaries].sort((a, b) => a.submission_sequence - b.submission_sequence);
  let terminalRemaining = 0;
  for (const row of ordered) {
    if (TERMINAL.has(row.status)) terminalRemaining += 1;
  }
  const candidates = ordered.filter(row => row.submission_sequence > afterSequence);
  const batch = candidates.slice(0, scanLimit);
  const eligible = [];
  for (const summary of batch) {
    if (eligible.length >= limit) break;
    if (!TERMINAL.has(summary.status)) continue;
    const overCap = terminalRemaining > maxRetained;
    if (!overCap && Date.parse(summary.updated_at) > compactCutoff) continue;
    const work = store.get(summary.work_id);
    if (!work || !isTerminalTombstone(work.input) || work.checkpoint_ref) continue;
    const compactedMs = Date.parse(work.input.compacted_at);
    if (!overCap && (!Number.isFinite(compactedMs) || compactedMs > tombstoneCutoff)) continue;
    let confirmed = false;
    try { confirmed = canPrune(cloneJson(work)) === true; } catch (_error) { /* Retain evidence. */ }
    if (!confirmed) continue;
    eligible.push(work.work_id);
    terminalRemaining -= 1;
  }
  const nextSequence = candidates.length > batch.length ? batch.at(-1).submission_sequence : 0;
  if (eligible.length === 0) {
    return Object.freeze({ scanned: batch.length, pruned: 0, work_ids: Object.freeze([]), next_sequence: nextSequence });
  }
  const res = pruneWorkIds(store, eligible);
  return Object.freeze({ scanned: batch.length, pruned: res.pruned, work_ids: res.work_ids, next_sequence: nextSequence });
}

module.exports = {
  MAX_PRUNE_BATCH,
  MAX_RETAINED_TOMBSTONES,
  PRUNE_JOURNAL_FILE,
  PRUNE_RETENTION_MS,
  pruneTerminalTombstones,
  pruneWorkIds,
  readPruneJournal,
  removePruneJournalBestEffort,
  removeWorkFilesBestEffort,
  validatePruneJournal,
};
