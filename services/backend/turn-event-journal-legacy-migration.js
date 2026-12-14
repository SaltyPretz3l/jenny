'use strict';

// One-time import of the v1 single-file journal into v2 partitions. Installed
// on TurnEventJournal.prototype; the method runs with the journal as `this`.

const fs = require('fs');
const path = require('path');

const { cloneEvents } = require('./turn-event-journal-codec');
const { validateLegacyJournal } = require('./turn-event-journal-contract');
const { normalizeId } = require('../shared/normalize');

const turnEventJournalLegacyMigrationMethods = {
  _migrateLegacyJournal() {
    let legacy;
    let legacyBytes;
    try {
      const stats = fs.statSync(this.filePath);
      legacyBytes = stats.size;
      if (!stats.isFile() || legacyBytes > this._maxStartupBytes) {
        this._storageBlocked = true;
        this._log('WARN', 'turn_journal.legacy_migration_blocked', {
          reason: stats.isFile() ? 'source_too_large' : 'source_not_file',
          legacyBytes,
          maxStartupBytes: this._maxStartupBytes,
        });
        return;
      }
      legacy = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
    } catch (error) {
      this._storageBlocked = true;
      this._log('WARN', 'turn_journal.legacy_migration_blocked', {
        reason: 'unreadable',
        errorCode: normalizeId(error?.code) || null,
      });
      return;
    }
    const validation = validateLegacyJournal(legacy);
    if (!validation.ok) {
      this._storageBlocked = true;
      this._log('WARN', 'turn_journal.legacy_migration_blocked', {
        reason: validation.reason,
        ...(validation.schemaVersion != null ? { schemaVersion: validation.schemaVersion } : {}),
      });
      return;
    }
    const sessions = validation.sessions;
    for (const [sessionId, session] of Object.entries(sessions)) {
      const normalizedSessionId = normalizeId(sessionId);
      const turns = session.turns;
      for (const [turnId, events] of Object.entries(turns)) {
        const normalizedTurnId = normalizeId(turnId);
        if (!normalizedSessionId || !normalizedTurnId) {
          continue;
        }
        const normalizedEvents = cloneEvents(events);
        this._setTurnEvents(normalizedSessionId, normalizedTurnId, normalizedEvents);
        if (!this._compactPartition(normalizedSessionId, normalizedTurnId)) {
          throw new Error('Turn-event journal legacy partition exceeds storage bounds');
        }
      }
    }
    this.flush();
    // The completion marker is written last. A crash during import therefore
    // leaves the v1 source authoritative and the next startup idempotently
    // overwrites any partial partition snapshots.
    this._writeManifest();
    const retiredPath = `${this.filePath}.v1.migrated`;
    try {
      if (!fs.existsSync(retiredPath)) {
        fs.renameSync(this.filePath, retiredPath);
        this._fsyncDirectory(path.dirname(this.filePath));
      }
    } catch (error) {
      this._log('WARN', 'turn_journal.legacy_retire_failed', {
        errorCode: normalizeId(error?.code) || null,
      });
    }
    this._log('INFO', 'turn_journal.legacy_migrated', {
      sessions: this._turnsBySession.size,
    });
  },
};

module.exports = { turnEventJournalLegacyMigrationMethods };
