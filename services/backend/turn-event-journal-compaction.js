'use strict';

// Partition snapshot compaction, rollback restore and deletion for the
// turn-event journal. Installed on TurnEventJournal.prototype; every method
// runs with the journal as `this`.

const fs = require('fs');
const path = require('path');

const {
  JOURNAL_SCHEMA_VERSION,
  MAX_RECORD_BYTES,
  buildTempPath,
  cloneEvents,
  hashIdentity,
} = require('./turn-event-journal-codec');
const { normalizeId } = require('../shared/normalize');

const turnEventJournalCompactionMethods = {
  _compactPartition(sessionId, turnId, compactionEvents = null) {
    const events = compactionEvents == null
      ? this.list(sessionId, turnId)
      : cloneEvents(compactionEvents);
    const partitionPath = this._partitionPath(sessionId, turnId);
    const record = {
      schema_version: JOURNAL_SCHEMA_VERSION,
      session_id: sessionId,
      turn_id: turnId,
      op: 'snapshot',
      events,
    };
    const serialized = `${JSON.stringify(record)}\n`;
    const serializedBytes = Buffer.byteLength(serialized, 'utf8');
    if (serializedBytes > MAX_RECORD_BYTES) {
      this._log('WARN', 'turn_journal.compaction_bound_exceeded', {
        partition: hashIdentity(turnId).slice(0, 16),
        events: events.length,
      });
      return false;
    }
    const key = this._partitionKey(sessionId, turnId);
    const priorStats = this._partitionStats.get(key);
    const priorBytes = priorStats?.bytes || 0;
    const createsPartition = !fs.existsSync(partitionPath);
    if (createsPartition && this._partitionCount + 1 > this._maxPartitions) {
      return false;
    }
    if (this._totalPartitionBytes - priorBytes + serializedBytes > this._maxStartupBytes) {
      return false;
    }
    const tempPath = buildTempPath(partitionPath);
    fs.mkdirSync(path.dirname(partitionPath), { recursive: true });
    fs.writeFileSync(tempPath, serialized, 'utf8');
    this._fsyncPath(tempPath);
    fs.renameSync(tempPath, partitionPath);
    this._fsyncDirectory(path.dirname(partitionPath));
    this._dirtyPaths.delete(partitionPath);
    this._partitionStats.set(key, {
      records: 1,
      bytes: serializedBytes,
      snapshotBytes: serializedBytes,
    });
    if (createsPartition) {
      this._partitionCount += 1;
    }
    this._totalPartitionBytes = this._totalPartitionBytes - priorBytes + serializedBytes;
    return true;
  },

  _restorePartition(sessionId, turnId, events) {
    try {
      this._setTurnEvents(sessionId, turnId, events);
      return this._compactPartition(sessionId, turnId, events);
    } catch (error) {
      this._blockedPartitions.add(this._partitionKey(sessionId, turnId));
      this._log('WARN', 'turn_journal.partition_rollback_failed', {
        partition: hashIdentity(turnId).slice(0, 16),
        errorCode: normalizeId(error?.code) || null,
      });
      return false;
    }
  },

  _deletePartition(sessionId, turnId) {
    this._ensureWritable(sessionId, turnId);
    const partitionPath = this._partitionPath(sessionId, turnId);
    const key = this._partitionKey(sessionId, turnId);
    const priorStats = this._partitionStats.get(key);
    const existed = fs.existsSync(partitionPath);
    const priorBytes = priorStats?.bytes
      ?? (existed ? fs.statSync(partitionPath).size : 0);
    if (existed) {
      fs.unlinkSync(partitionPath);
    }
    this._dirtyPaths.delete(partitionPath);
    this._partitionStats.delete(key);
    this._blockedPartitions.delete(key);
    if (existed) {
      this._partitionCount = Math.max(0, this._partitionCount - 1);
      this._totalPartitionBytes = Math.max(0, this._totalPartitionBytes - priorBytes);
    }
    const turns = this._turnsBySession.get(sessionId);
    turns?.delete(turnId);
    if (turns?.size === 0) {
      this._turnsBySession.delete(sessionId);
    }
    if (existed) {
      this._fsyncDirectory(path.dirname(partitionPath));
    }
    return existed;
  },
};

module.exports = { turnEventJournalCompactionMethods };
