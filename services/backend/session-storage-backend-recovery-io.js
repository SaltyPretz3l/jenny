// SessionStorageBackend startup and recovery I/O: choosing the layout on
// construct, loading the split index, rebuilding it from chat files, reading a
// chat file and quarantining an unreadable one. Installed on the backend
// prototype by session-storage-backend.js, so every method keeps its name and
// `this`.
const fs = require('fs');
const path = require('path');

const {
  logNewerSchemaDetected,
  logWriteFailed,
  safeEmitLog,
} = require('./session-store-logging');
const { sanitizeSessionId } = require('./session-storage-fs-utils');
const { migrateSessionFileRecord } = require('./session-storage-migration');
const {
  readsNewerSchema,
  enterNewerSchemaFreeze,
  isSessionFileShape,
  sessionRecordOf,
  freezeRecoveredIndex,
} = require('./session-storage-guards');
const {
  installIndexStore,
  noteJournalStatus,
  preserveDamagedIndexFile,
  preserveDamagedIndexJournals,
  quarantineSessionJournals,
  readIndexStatus,
  readSessionFileStatus,
  readSessionStatus,
  scheduleIndexRepair,
} = require('./session-journal-wiring');

const recoveryIoMethods = {
  _initialize() {
    if (fs.existsSync(this._indexPath)) {
      this._loadFromSplitLayout();
      return;
    }
    if (
      !(this._legacyMonolithicPath && fs.existsSync(this._legacyMonolithicPath))
      && this._recoverSplitIndexFromSessionFiles('missing_index')
    ) {
      return;
    }
    if (this._legacyMonolithicPath && fs.existsSync(this._legacyMonolithicPath)) {
      this._migrateFromMonolithic();
      return;
    }
    this._initializeEmpty();
  },

  _initializeEmpty() {
    fs.mkdirSync(this._rootDir, { recursive: true });
    installIndexStore(this);
    this._cachedIndex = { schema_version: this._schemaVersion, sessions: {} };
  },

  _loadFromSplitLayout() {
    installIndexStore(this);
    const indexStatus = readIndexStatus(this);
    // A damaged index journal yields only a prefix, which would hide the chats
    // listed after it: such an index is rebuilt from the chat files, keeping the
    // prefix's summary for a chat whose own file does not read. If the rebuild
    // is not possible the prefix is still the best index there is.
    if (indexStatus.journalStatus === 'corrupt') {
      preserveDamagedIndexJournals(this);
      if (this._recoverSplitIndexFromSessionFiles('damaged_index_journal', indexStatus.value?.sessions)) return;
    }
    const raw = indexStatus.value;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      // An unreadable index (value null, not corrupted) stays in place.
      if (indexStatus.corrupted || raw != null) preserveDamagedIndexFile(this);
      if (this._recoverSplitIndexFromSessionFiles('unreadable_index')) {
        return;
      }
      this._cachedIndex = { schema_version: this._schemaVersion, sessions: {} };
      return;
    }
    const observed = Number(raw?.schema_version || 1);
    if (Number.isFinite(observed) && observed > this._schemaVersion) {
      this._newerSchemaVersion = observed;
      logNewerSchemaDetected(
        this._logger,
        `${this._storeName}.newer_schema_detected`,
        this._indexPath,
        observed,
        this._schemaVersion
      );
    }
    const indexSessions =
      raw && raw.sessions && typeof raw.sessions === 'object' && !Array.isArray(raw.sessions)
        ? raw.sessions
        : {};
    if (
      (!raw.sessions || typeof raw.sessions !== 'object' || Array.isArray(raw.sessions))
      && this._newerSchemaVersion === 0
    ) {
      preserveDamagedIndexFile(this);
      if (this._recoverSplitIndexFromSessionFiles('malformed_index')) return;
    }
    if (
      this._newerSchemaVersion === 0
      && Number.isFinite(observed)
      && observed < this._schemaVersion
    ) {
      this._queueSplitLayoutMigration(raw, observed);
      return;
    }
    this._cachedIndex = {
      schema_version: this._schemaVersion,
      sessions: { ...indexSessions },
    };
  },

  _readSessionFromDisk(sessionId) {
    const readStatus = readSessionStatus(this, sessionId);
    if (readStatus.unreadable) {
      // Locked or access denied: the bytes may be healthy, so the file is not
      // moved or replaced, and the next read tries the disk again.
      safeEmitLog(this._logger, 'WARN', `${this._storeName}.session_file_unreadable`, {
        sessionId,
        filePath: this._sessionFilePath(sessionId),
        errorCode: readStatus.errorCode,
      });
      return null;
    }
    noteJournalStatus(this, sessionId, readStatus);
    if (readStatus.corrupted) {
      return this._quarantineAndRecoverCorruptSession(sessionId, readStatus);
    }
    if (readStatus.missing) return null;
    const raw = readStatus.value;
    if (readsNewerSchema(this, raw)) {
      // A newer app wrote this file; freeze and do not load future-schema data.
      enterNewerSchemaFreeze(this, raw.schema_version, this._sessionFilePath(sessionId));
      return null;
    }
    if (!isSessionFileShape(raw)) {
      return this._quarantineAndRecoverCorruptSession(sessionId, {
        errorCode: 'not_a_session_record', errorMessage: 'chat file is not a session record',
      });
    }
    return this._normalizeSession(sessionId, migrateSessionFileRecord(this, sessionId, raw));
  },

  _quarantineAndRecoverCorruptSession(sessionId, readStatus) {
    if (this._disposed) return null;
    const filePath = this._sessionFilePath(sessionId);
    const quarantineDir = path.join(this._rootDir, 'corrupt');
    const stamp = Date.now();
    const quarantinePath = path.join(
      quarantineDir,
      `${path.basename(filePath, '.json')}.${stamp}.json`
    );
    try {
      fs.mkdirSync(quarantineDir, { recursive: true });
      fs.renameSync(filePath, quarantinePath);
    } catch (error) {
      logWriteFailed(
        this._logger,
        `${this._storeName}.session_file_quarantine_failed`,
        filePath,
        error
      );
      return null;
    }
    quarantineSessionJournals(this, sessionId, stamp);
    safeEmitLog(this._logger, 'ERROR', `${this._storeName}.session_file_quarantined`, {
      sessionId,
      filePath,
      quarantinePath,
      errorCode: readStatus.errorCode,
      errorMessage: readStatus.errorMessage,
    });
    // Re-seed a fresh, empty session from the index summary: title and
    // metadata survive, the messages are gone with the unreadable file, and
    // the session id stays functional — reads return an honest empty record
    // and later mutations persist again instead of bailing null forever.
    const summary = this._cachedIndex.sessions[sessionId];
    const stub = this._normalizeSession(sessionId, {
      ...(summary && typeof summary === 'object' ? summary : {}),
      id: sessionId,
      messages: [],
      turn_events: [],
      message_count: 0,
      message_seq_counter: 0,
      turn_event_seq_counter: 0,
      last_message_preview: '',
      active_turn: null,
    });
    this.upsertSession(sessionId, stub, { persist: true, alreadyNormalized: true });
    return this._loadedSessions.get(sessionId) || stub;
  },

  _recoverSplitIndexFromSessionFiles(reason, knownSummaries = null) {
    if (!fs.existsSync(this._rootDir)) {
      return false;
    }
    let entries;
    try {
      entries = fs.readdirSync(this._rootDir, { withFileTypes: true });
    } catch (error) {
      logWriteFailed(
        this._logger,
        `${this._storeName}.split_index_recovery_failed`,
        this._rootDir,
        error
      );
      return false;
    }
    const indexSessions = {};
    const unreadableFiles = [];
    let recoveredCount = 0;
    for (const entry of entries) {
      if (!entry.isFile() || entry.name === '_index.json' || !entry.name.endsWith('.json')) {
        continue;
      }
      const filePath = path.join(this._rootDir, entry.name);
      const readStatus = readSessionFileStatus(this, filePath);
      if (readStatus.unreadable) unreadableFiles.push(filePath);
      if (readStatus.corrupted || readStatus.unreadable) {
        // A damaged or unreadable chat stays listed but is not loaded: its first
        // read either retries the disk (unreadable) or goes through
        // _quarantineAndRecoverCorruptSession, which keeps the bytes. A hashed
        // file name does not map back to this file, so it is not listed.
        const damagedId = path.basename(entry.name, '.json');
        if (sanitizeSessionId(damagedId) !== damagedId) continue;
        const known = knownSummaries && Object.hasOwn(knownSummaries, damagedId) && knownSummaries[damagedId];
        indexSessions[damagedId] = known && typeof known === 'object'
          ? known
          : this._summarizeSession(this._normalizeSession(damagedId, {}));
        recoveredCount += 1;
        continue;
      }
      const raw = readStatus.value;
      if (readsNewerSchema(this, raw)) {
        // Future-schema file: freeze; the post-loop guard aborts the rebuild.
        enterNewerSchemaFreeze(this, raw.schema_version, filePath);
        continue;
      }
      // Not a chat: skipped and left as it is (a later read quarantines it).
      if (!isSessionFileShape(raw)) continue;
      const sessionRecord = sessionRecordOf(raw);
      const sessionId = String(
        sessionRecord.id || path.basename(entry.name, '.json') || ''
      ).trim();
      if (!sessionId) {
        continue;
      }
      noteJournalStatus(this, sessionId, readStatus);
      const normalized = this._normalizeSession(sessionId, migrateSessionFileRecord(this, sessionId, raw));
      this._loadedSessions.set(sessionId, normalized);
      this._sessionLru.add(sessionId);
      this._trackActiveTurn(sessionId, normalized);
      indexSessions[sessionId] = this._summarizeSession(normalized);
      recoveredCount += 1;
    }
    if (this._newerSchemaVersion > 0) {
      // A future-schema file froze the store; present nothing rather than
      // rebuild a current-schema index over newer data.
      freezeRecoveredIndex(this);
      return true;
    }
    if (!recoveredCount) {
      return false;
    }
    installIndexStore(this);
    this._activeTurnMarker.distrust();
    this._cachedIndex = {
      schema_version: this._schemaVersion,
      sessions: indexSessions,
    };
    this._pruneCache();
    scheduleIndexRepair(this, unreadableFiles);
    try {
      this._indexStore.writeImmediate(this._cachedIndex);
      this._indexDirty = false;
    } catch (error) {
      this._indexDirty = true;
      logWriteFailed(
        this._logger,
        `${this._storeName}.split_index_recovery_write_failed`,
        this._indexPath,
        error
      );
    }
    if (this._logger) {
      try {
        this._logger('WARN', `${this._storeName}.split_index_recovered`, {
          rootDir: this._rootDir,
          reason: String(reason || 'unknown'),
          sessionCount: recoveredCount,
        });
      } catch (_logError) {
        void _logError;
      }
    }
    return true;
  },
};

module.exports = { recoveryIoMethods };
