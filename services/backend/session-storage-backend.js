const path = require('path');

const { createSessionWriteMeter } = require('./session-write-meter');
const {
  logNewerSchemaDetected,
  logWriteFailed,
  safeEmitLog,
} = require('./session-store-logging');
const {
  sanitizeSessionId,
  deriveSessionsDirectory,
  summariesEqual,
} = require('./session-storage-fs-utils');
const {
  SPLIT_MIGRATION_BATCH_SIZE,
  migrateFromMonolithic,
  queueSplitLayoutMigration,
  runSplitLayoutMigrationAsync,
} = require('./session-storage-migration');
const { skipsReadonlyModeWrite } = require('./session-storage-guards');
const { deleteSessionFromBackend } = require('./session-storage-deletion');
const {
  createSessionFileStore,
  normalizeJournalOption,
} = require('./session-journal-wiring');
const { purgeSessionRecoveryCopies } = require('./session-recovery-copies');
const { flushBackend, flushBackendAsync } = require('./session-storage-flush');
const {
  SessionStorageDurability,
  flushSessionDurably,
  reconcileSessionDurability,
  recordAcceptedSessionMutation,
  restoreCachedSessionSnapshot,
} = require('./session-storage-durability');
const {
  TranscriptCacheAccounting,
} = require('./session-transcript-cache');
const { ActiveTurnMarker } = require('./session-active-turn-marker');
const { installPrototypeMethods } = require('../shared/install-prototype-methods');
const { recoveryIoMethods } = require('./session-storage-backend-recovery-io');
const { cacheMethods } = require('./session-storage-backend-cache');
const { activeTurnScanMethods } = require('./session-storage-backend-active-turns');

let mutationAfterDisposeWarningEmitted = false;

function dropMutationAfterDispose(backend, method) {
  if (!backend._disposed) return false;
  if (!mutationAfterDisposeWarningEmitted && backend._logger) {
    mutationAfterDisposeWarningEmitted = true;
    safeEmitLog(backend._logger, 'WARN', 'session_store.mutation_after_dispose', { method });
  }
  return true;
}

function countPendingSessions(backend) {
  const sessionIds = new Set([...backend._dirtySessionIds, ...backend._sessionStores.keys()]);
  let pending = 0;
  for (const sessionId of sessionIds) {
    if (backend.hasPendingWriteForSession(sessionId)) pending += 1;
  }
  return pending;
}

// Per-session directory backend used by ElectronSessionStore and
// SessionShadowStore. Replaces the single-file monolithic layout that froze
// the UI on long histories (every active-turn touch rewrote 64MB+). With the
// split, per-write cost is O(one session) regardless of total history.
//
// Layout (rooted at `rootDir`):
//   rootDir/_index.json         - summaries used by listSessions / lookups
//   rootDir/<sessionId>.json    - full session record, lazy-loaded on first get
//
// On construct, if a legacy monolithic file is present and no index exists,
// the backend runs the supplied `migratePayload` over the monolithic payload,
// writes per-session files + the index atomically, then renames the monolithic
// file to `<monolithic>.migrated-<timestamp>` so it can be inspected.
//
// Public surface (all instance methods):
//   - getIndexSnapshot()            -> { schema_version, sessions: { id: summary } }
//   - getSession(id)                -> normalized record or null (lazy disk read)
//   - peekSession(id)               -> cache-neutral read for bulk scans (read-only)
//   - getActiveTurnSnapshots()      -> Map(id -> active_turn) without loading bodies
//   - upsertSession(id, record, { persist })
//   - deleteSession(id)             -> true on success; `{ ok: false, reason }`
//     (or false for the newer-schema/unknown-session early returns) when the
//     underlying file removal genuinely failed — the session is RETAINED so
//     the still-on-disk data isn't orphaned (see session-storage-deletion.js)
//   - flush()                       -> boolean (true if any disk write happened)
//   - dispose(), disposeAsync()     -> { disposed: true, pending: <dirty sessions> }
//                                      after flush; reject later mutations
//   - hasNewerSchema()
//   - hasPendingWriteForSession(id), hasPendingWrites()
//
// Modes:
//   - `split` (default): per-session files + index
//   - `monolithic_readonly`: a future-schema monolithic file was found; data
//     stays in memory, no disk writes are scheduled, write attempts log
//     `<store>.newer_schema_write_blocked` and return without touching disk.
//     A failed split migration also lands here without a newer schema: the
//     legacy file stays authoritative and mutations stay in memory, undurable.
class SessionStorageBackend {
  constructor(rootDir, {
    legacyMonolithicPath = null,
    schemaVersion,
    legacyMaxSchemaVersion = schemaVersion,
    migratePayload,
    normalizeSession,
    summarizeSession,
    migrateSummary = summary => summary,
    writeDebounceMs = 0,
    journal = null,
    logger = null,
    storeName = 'session_store',
    activeTurnMarker = false,
  } = {}) {
    if (!rootDir) {
      throw new Error('SessionStorageBackend requires a rootDir.');
    }
    if (typeof migratePayload !== 'function') {
      throw new Error('SessionStorageBackend requires a migratePayload function.');
    }
    if (typeof normalizeSession !== 'function') {
      throw new Error('SessionStorageBackend requires a normalizeSession function.');
    }
    if (typeof summarizeSession !== 'function') {
      throw new Error('SessionStorageBackend requires a summarizeSession function.');
    }
    this._rootDir = rootDir;
    this._indexPath = path.join(rootDir, '_index.json');
    this._legacyMonolithicPath = legacyMonolithicPath || null;
    this._schemaVersion = schemaVersion;
    this._legacyMaxSchemaVersion = legacyMaxSchemaVersion;
    this._migratePayload = migratePayload;
    this._normalizeSession = normalizeSession;
    this._summarizeSession = summarizeSession;
    this._migrateSummary = migrateSummary;
    this._writeDebounceMs = Math.max(0, Number(writeDebounceMs) || 0);
    this._logger = typeof logger === 'function' ? logger : null;
    this._storeName = String(storeName || 'session_store');
    this._journal = normalizeJournalOption(journal);

    this._mode = 'split';
    this._newerSchemaVersion = 0;
    this._cachedIndex = { schema_version: this._schemaVersion, sessions: {} };
    this._indexStore = null;
    this._indexDirty = false;
    this._sessionStores = new Map();
    this._writeMeter = createSessionWriteMeter();
    this._loadedSessions = new Map();
    this._dirtySessionIds = new Set();
    this._durability = new SessionStorageDurability();
    this._dirtyFlushFailureCounts = new Map();
    this._sessionLru = new Set();
    this._transcriptCache = new TranscriptCacheAccounting();
    this._cacheAvailabilityListeners = new Set();
    this._cacheNotificationQueued = false;
    this._disposed = false;
    // Scan registry: sessionId -> active_turn (or null) for every session the
    // backend has authoritative in-memory knowledge of. Lets bulk callers
    // (listSessionRecords) answer active_turn without loading message bodies.
    // Lazily seeded from disk once per process by getActiveTurnSnapshots(),
    // then maintained on every upsert/load/delete. With `activeTurnMarker` the
    // seed reads only the chats session-active-turn-marker.js lists.
    this._scanActiveTurns = new Map();
    this._activeTurnScanSeeded = false;
    this._activeTurnMarker = new ActiveTurnMarker(this, { enabled: activeTurnMarker === true });
    // Non-persisted sessionId -> count of accepted writes that moved
    // turn_event_seq_counter (every turn-event append path ends in upsert).
    this._turnEventStamps = new Map();
    this._pendingSplitMigration = null;
    this._pendingMigrationPromise = null;

    this._initialize();
  }

  _queueSplitLayoutMigration(indexRaw, observedVersion) {
    this._activeTurnMarker.distrust();
    return queueSplitLayoutMigration(this, indexRaw, observedVersion);
  }

  _migrateFromMonolithic() {
    return migrateFromMonolithic(this);
  }

  // Public API

  hasNewerSchema() {
    return this._newerSchemaVersion > 0;
  }

  isDisposed() { return this._disposed; }

  getTurnEventStamp(sessionId) { return this._turnEventStamps.get(sessionId) || 0; }

  _bumpTurnEventStamp(sessionId, next) {
    const previous = this._loadedSessions.get(sessionId);
    if (previous && previous.turn_event_seq_counter === next?.turn_event_seq_counter) return;
    this._turnEventStamps.set(sessionId, this.getTurnEventStamp(sessionId) + 1);
  }

  // One index summary by reference, without copying the index: callers only read it.
  peekIndexSummary(sessionId) {
    const sessions = this._cachedIndex.sessions;
    return sessions && Object.hasOwn(sessions, sessionId) ? sessions[sessionId] : null;
  }

  getIndexSnapshot() {
    return {
      schema_version: this._cachedIndex.schema_version,
      sessions: { ...(this._cachedIndex.sessions || {}) },
    };
  }

  hasSession(sessionId) {
    return Object.prototype.hasOwnProperty.call(
      this._cachedIndex.sessions || {},
      sessionId
    );
  }

  getSessionIds() {
    return Object.keys(this._cachedIndex.sessions || {});
  }

  getSession(sessionId) {
    if (!this.hasSession(sessionId)) {
      return null;
    }
    const session = this._loadSession(sessionId);
    if (session && this._loadedSessions.has(sessionId)) this._durability.markLoaded(sessionId);
    return session;
  }

  // Cache-neutral read for bulk scans (attachment-asset sweep, active-turn
  // seed). Returns the authoritative cached record when loaded — which covers
  // every session with a pending debounced write, since _pruneCache never
  // evicts those — otherwise reads and normalizes straight from disk WITHOUT
  // inserting into the session LRU. Periodic whole-store walks previously
  // churned the entire 30-slot cache (hot active session included) per pass.
  // Callers must treat the result as read-only.
  peekSession(sessionId) {
    if (!this.hasSession(sessionId)) {
      return null;
    }
    if (this._loadedSessions.has(sessionId)) {
      return this._loadedSessions.get(sessionId);
    }
    if (this._mode === 'monolithic_readonly') {
      // monolithic_readonly pre-populates every session into the loaded cache
      // during init; a miss here means the session truly doesn't exist.
      return null;
    }
    return this._readSessionFromDisk(sessionId);
  }

  upsertSession(sessionId, sessionRecord, { persist = true, alreadyNormalized = false } = {}) {
    if (dropMutationAfterDispose(this, 'upsertSession')) return false;
    if (this._newerSchemaVersion > 0) {
      this._logNewerSchemaWriteBlocked();
      return false;
    }
    if (this.hasSession(sessionId)) this._durability.markLoaded(sessionId);
    const normalized = alreadyNormalized ? sessionRecord : this._normalizeSession(sessionId, sessionRecord);

    // A failed split migration keeps accepted mutations in memory, undurable.
    if (!persist || skipsReadonlyModeWrite(this, 'upsertSession')) {
      const summary = this._summarizeSession(normalized);
      const cachedSummary = this._cachedIndex.sessions[sessionId];
      const indexChanged = !cachedSummary || !summariesEqual(cachedSummary, summary);
      if (indexChanged) {
        this._cachedIndex = {
          ...this._cachedIndex,
          sessions: { ...(this._cachedIndex.sessions || {}), [sessionId]: summary },
        };
        this._indexDirty = true;
      }
      recordAcceptedSessionMutation(this, sessionId, { indexChanged });
      this._bumpTurnEventStamp(sessionId, normalized);
      this._loadedSessions.set(sessionId, normalized);
      this._transcriptCache.invalidate(sessionId, normalized);
      this._trackActiveTurn(sessionId, normalized);
      this._touchSession(sessionId);
      return true;
    }

    const summary = this._summarizeSession(normalized);
    const cachedSummary = this._cachedIndex.sessions[sessionId];
    const summaryChanged = !cachedSummary || !summariesEqual(cachedSummary, summary);
    const nextIndex = summaryChanged
      ? {
          schema_version: this._cachedIndex.schema_version,
          sessions: { ...(this._cachedIndex.sessions || {}), [sessionId]: summary },
        }
      : this._cachedIndex;

    let writeError = null;
    let sessionWrite = null;
    this._activeTurnMarker.note(sessionId, normalized?.active_turn);
    try {
      const store = this._getOrCreateSessionStore(sessionId);
      sessionWrite = store.write({
        schema_version: this._schemaVersion,
        session: normalized,
      });
    } catch (error) {
      writeError = error;
      logWriteFailed(
        this._logger,
        `${this._storeName}.write_failed`,
        this._sessionFilePath(sessionId),
        error
      );
    }
    let deferredIndexWrite = false;
    let indexWrite = null;
    if (!writeError && this._indexStore && summaryChanged) {
      if (this._pendingSplitMigration) {
        deferredIndexWrite = true;
      } else {
        try {
          indexWrite = this._indexStore.write(nextIndex);
        } catch (error) {
          writeError = error;
          logWriteFailed(
            this._logger,
            `${this._storeName}.write_failed`,
            this._indexPath,
            error
          );
        }
      }
    }
    if (writeError) {
      return false;
    }
    if (summaryChanged) {
      this._indexDirty = deferredIndexWrite;
      this._cachedIndex = nextIndex;
    }
    this._bumpTurnEventStamp(sessionId, normalized);
    this._loadedSessions.set(sessionId, normalized);
    this._transcriptCache.invalidate(sessionId, normalized);
    recordAcceptedSessionMutation(this, sessionId, {
      sessionWrite,
      indexWrite,
      indexChanged: summaryChanged,
    });
    this._trackActiveTurn(sessionId, normalized);
    this._touchSession(sessionId);
    return true;
  }

  deleteSession(sessionId) {
    if (dropMutationAfterDispose(this, 'deleteSession')) return false;
    if (this._newerSchemaVersion > 0) {
      this._logNewerSchemaWriteBlocked();
      return false;
    }
    if (!this.hasSession(sessionId)) {
      return false;
    }
    const result = deleteSessionFromBackend(this, sessionId);
    if (result === true) this._turnEventStamps.delete(sessionId);
    if (result === true) {
      this._transcriptCache.remove(sessionId);
      this._notifyCacheAvailability();
    }
    return result;
  }

  purgeSessionRecoveryCopies(sessionId) {
    if (skipsReadonlyModeWrite(this, 'purgeSessionRecoveryCopies')) return { removed: 0, failed: 0 };
    return purgeSessionRecoveryCopies(this, sessionId);
  }

  flush() {
    if (this._disposed && !this.hasPendingWrites()) return false;
    const result = flushBackend(this);
    this._pruneCache();
    return result;
  }

  async flushAsync() {
    if (this._disposed && !this.hasPendingWrites()) return false;
    const result = await flushBackendAsync(this);
    this._pruneCache();
    return result;
  }

  dispose() {
    if (this._disposed && !this.hasPendingWrites()) return { disposed: true, pending: 0 };
    this._disposed = true;
    this._cacheAvailabilityListeners.clear();
    flushBackend(this, { compact: true });
    this._pruneCache();
    this._activeTurnMarker.rebuild();
    return { disposed: true, pending: countPendingSessions(this) };
  }

  async disposeAsync() {
    if (this._disposed && !this.hasPendingWrites()) return { disposed: true, pending: 0 };
    this._disposed = true;
    this._cacheAvailabilityListeners.clear();
    await flushBackendAsync(this);
    this._pruneCache();
    this._activeTurnMarker.rebuild();
    return { disposed: true, pending: countPendingSessions(this) };
  }

  flushSession(sessionId) {
    if (this._disposed && !this.hasPendingWriteForSession(sessionId)) return false;
    const result = flushSessionDurably(this, sessionId);
    this._pruneCache();
    return result;
  }

  getSessionDurability(sessionId) {
    return reconcileSessionDurability(this, sessionId);
  }

  restoreSessionSnapshot(sessionId, snapshot, indexSnapshot) {
    if (dropMutationAfterDispose(this, 'restoreSessionSnapshot')) return false;
    const previous = this._loadedSessions.get(sessionId);
    const result = restoreCachedSessionSnapshot(this, sessionId, snapshot, indexSnapshot);
    const restored = this._loadedSessions.get(sessionId);
    if (restored && (result === true || restored !== previous)) {
      this._transcriptCache.invalidate(sessionId, restored);
    }
    this._pruneCache();
    return result;
  }
  hasPendingWriteForSession(sessionId) {
    const durability = reconcileSessionDurability(this, sessionId);
    if (durability && durability.dirtyEpoch > durability.durableEpoch) return true;
    if (this._dirtySessionIds.has(sessionId)) {
      return true;
    }
    const store = this._sessionStores.get(sessionId);
    return Boolean(store && typeof store.hasPendingWrite === 'function' && store.hasPendingWrite());
  }

  hasPendingWrites() {
    if (this._indexDirty || this._dirtySessionIds.size > 0) return true;
    if (this._indexStore?.hasPendingWrite?.()) return true;
    for (const store of this._sessionStores.values()) {
      if (store?.hasPendingWrite?.()) return true;
    }
    return false;
  }

  hasPendingMigrations() {
    return Boolean(this._pendingSplitMigration);
  }

  async runPendingMigrations({ batchSize = SPLIT_MIGRATION_BATCH_SIZE } = {}) {
    if (dropMutationAfterDispose(this, 'runPendingMigrations')) {
      return { ran: false, success: true, storeName: this._storeName, reason: 'none' };
    }
    if (!this._pendingSplitMigration) {
      return {
        ran: false,
        success: true,
        storeName: this._storeName,
        reason: 'none',
      };
    }
    if (this._pendingMigrationPromise) {
      return this._pendingMigrationPromise;
    }
    this._pendingMigrationPromise = runSplitLayoutMigrationAsync(this, {
      batchSize,
    }).finally(() => {
      this._pendingMigrationPromise = null;
    });
    return this._pendingMigrationPromise;
  }

  _loadSession(sessionId) {
    if (this._loadedSessions.has(sessionId)) {
      const cached = this._loadedSessions.get(sessionId);
      this._touchSession(sessionId);
      return cached;
    }
    if (this._mode === 'monolithic_readonly') {
      // monolithic_readonly pre-populates every session into the loaded cache
      // during init; a miss here means the session truly doesn't exist.
      return null;
    }
    const normalized = this._readSessionFromDisk(sessionId);
    if (!normalized) {
      return null;
    }
    this._loadedSessions.set(sessionId, normalized);
    this._trackActiveTurn(sessionId, normalized);
    this._touchSession(sessionId);
    return normalized;
  }

  _getOrCreateSessionStore(sessionId) {
    let store = this._sessionStores.get(sessionId);
    if (!store) {
      store = createSessionFileStore(this, sessionId);
      this._sessionStores.set(sessionId, store);
    }
    return store;
  }

  _measuredWrites(kind, sessionId) {
    return (write) => this._writeMeter.record({ ...write, kind, sessionId });
  }

  takeTurnWriteVolume(sessionId) {
    return this._writeMeter.takeTurn(String(sessionId));
  }

  // Logs the turn's disk write roll-up (INFO) and returns it, or null when the
  // turn wrote nothing. Never throws: this runs on the commit success path.
  logTurnWriteVolume(sessionId) {
    try {
      const volume = this.takeTurnWriteVolume(sessionId);
      if (volume.session_writes + volume.index_writes === 0) return null;
      safeEmitLog(this._logger, 'INFO', `${this._storeName}.turn_write_volume`, {
        ...volume,
        session_id: String(sessionId),
      });
      return volume;
    } catch (volumeError) {
      void volumeError;
      return null;
    }
  }

  getWriteVolumeSnapshot() {
    return this._writeMeter.snapshot();
  }

  _sessionFilePath(sessionId) {
    return path.join(this._rootDir, `${sanitizeSessionId(sessionId)}.json`);
  }

  _scheduleIndexWrite() {
    if (this._mode === 'monolithic_readonly' || !this._indexStore) {
      return;
    }
    if (this._pendingSplitMigration) {
      this._indexDirty = true;
      return;
    }
    try {
      this._indexStore.write(this._cachedIndex);
      this._indexDirty = false;
    } catch (error) {
      this._indexDirty = true;
      logWriteFailed(
        this._logger,
        `${this._storeName}.write_failed`,
        this._indexPath,
        error
      );
    }
  }

  _logNewerSchemaWriteBlocked() {
    logNewerSchemaDetected(
      this._logger,
      `${this._storeName}.newer_schema_write_blocked`,
      this._indexStore ? this._indexPath : this._legacyMonolithicPath,
      this._newerSchemaVersion,
      this._schemaVersion
    );
  }
}

// Startup and recovery I/O, the loaded-session cache and the active-turn scan
// live in session-storage-backend-*.js; installing them keeps the class surface unchanged.
installPrototypeMethods(SessionStorageBackend.prototype, recoveryIoMethods, cacheMethods, activeTurnScanMethods);

module.exports = {
  SessionStorageBackend,
  deriveSessionsDirectory,
  sanitizeSessionId,
};
