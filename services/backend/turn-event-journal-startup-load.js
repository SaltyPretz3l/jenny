'use strict';

// Startup recovery for the turn-event journal: orphan-partition detection, the
// manifest-and-partitions scan with its startup bounds, and single-partition
// replay with tail repair. Installed on TurnEventJournal.prototype; every
// method runs with the journal as `this`.

const fs = require('fs');
const path = require('path');

const {
  JOURNAL_SCHEMA_VERSION,
  MAX_RECORD_BYTES,
  cloneEvents,
} = require('./turn-event-journal-codec');
const { normalizeId } = require('../shared/normalize');

const turnEventJournalStartupLoadMethods = {
  _hasOrphanPartitions() {
    if (!fs.existsSync(this.rootPath)) {
      return false;
    }
    try {
      return fs.readdirSync(this.rootPath, { withFileTypes: true }).some((entry) => {
        if (!entry.isDirectory()) {
          return false;
        }
        return fs.readdirSync(path.join(this.rootPath, entry.name))
          .some((name) => name.endsWith('.ndjson'));
      });
    } catch (error) {
      this._storageBlocked = true;
      this._log('WARN', 'turn_journal.orphan_scan_failed', {
        errorCode: normalizeId(error?.code) || null,
      });
      return false;
    }
  },

  _loadManifestAndPartitions() {
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(this.manifestPath, 'utf8'));
    } catch (error) {
      this._storageBlocked = true;
      this._log('WARN', 'turn_journal.manifest_unreadable', {
        errorCode: normalizeId(error?.code) || null,
      });
      return;
    }
    if (Number(manifest?.schema_version) !== JOURNAL_SCHEMA_VERSION) {
      this._storageBlocked = true;
      this._log('WARN', 'turn_journal.future_or_invalid_manifest', {
        schemaVersion: Number(manifest?.schema_version) || 0,
      });
      return;
    }
    let sessionDirectories;
    try {
      sessionDirectories = fs.readdirSync(this.rootPath, { withFileTypes: true });
    } catch (error) {
      this._storageBlocked = true;
      this._log('WARN', 'turn_journal.partition_scan_failed', {
        errorCode: normalizeId(error?.code) || null,
      });
      return;
    }
    let partitionCount = 0;
    let startupBytes = 0;
    for (const sessionDirectory of sessionDirectories) {
      if (!sessionDirectory.isDirectory()) {
        continue;
      }
      const directoryPath = path.join(this.rootPath, sessionDirectory.name);
      let files;
      try {
        files = fs.readdirSync(directoryPath, { withFileTypes: true });
      } catch (error) {
        this._log('WARN', 'turn_journal.partition_directory_unreadable', {
          partition: sessionDirectory.name.slice(0, 16),
          errorCode: normalizeId(error?.code) || null,
        });
        this._storageBlocked = true;
        return;
      }
      for (const file of files) {
        if (file.isFile() && file.name.endsWith('.ndjson')) {
          const partitionPath = path.join(directoryPath, file.name);
          let partitionBytes;
          try {
            partitionBytes = fs.statSync(partitionPath).size;
          } catch (error) {
            this._log('WARN', 'turn_journal.partition_unreadable', {
              partition: file.name.slice(0, 16),
              errorCode: normalizeId(error?.code) || null,
            });
            this._storageBlocked = true;
            return;
          }
          partitionCount += 1;
          startupBytes += partitionBytes;
          if (
            partitionCount > this._maxPartitions
            || partitionBytes > this._maxPartitionBytes
            || startupBytes > this._maxStartupBytes
          ) {
            this._storageBlocked = true;
            this._log('WARN', 'turn_journal.startup_bound_exceeded', {
              partitionCount,
              partitionBytes,
              startupBytes,
            });
            return;
          }
          this._partitionCount = partitionCount;
          this._totalPartitionBytes = startupBytes;
          const loaded = this._loadPartition(partitionPath);
          if (loaded === false) {
            this._storageBlocked = true;
            return;
          }
          if (loaded === null) {
            this._partitionCount = --partitionCount;
            this._totalPartitionBytes = startupBytes -= partitionBytes;
            continue;
          }
          startupBytes = this._totalPartitionBytes += loaded.bytes - partitionBytes;
          if (loaded.empty && loaded.identity && !loaded.blocked) {
            try {
              this._deletePartition(loaded.identity.sessionId, loaded.identity.turnId);
              partitionCount = this._partitionCount;
              startupBytes = this._totalPartitionBytes;
            } catch (error) {
              this._storageBlocked = true;
              this._log('WARN', 'turn_journal.empty_partition_reclaim_failed', {
                partition: file.name.slice(0, 16),
                errorCode: normalizeId(error?.code) || null,
              });
              return;
            }
          }
        }
      }
    }
  },

  _loadPartition(partitionPath) {
    let raw;
    try {
      raw = fs.readFileSync(partitionPath, 'utf8');
    } catch (error) {
      this._log('WARN', 'turn_journal.partition_unreadable', {
        partition: path.basename(partitionPath).slice(0, 16),
        errorCode: normalizeId(error?.code) || null,
      });
      return false;
    }
    const lines = raw.split('\n');
    let identity = null;
    let events = [];
    let blocked = false;
    let recordCount = 0;
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (!line) {
        continue;
      }
      if (Buffer.byteLength(line, 'utf8') > MAX_RECORD_BYTES) {
        blocked = true;
        this._log('WARN', 'turn_journal.record_too_large', {
          partition: path.basename(partitionPath).slice(0, 16),
          line: index + 1,
        });
        break;
      }
      let record;
      try {
        record = JSON.parse(line);
      } catch (_error) {
        const crashTruncatedTail = index === lines.length - 1 && !raw.endsWith('\n');
        this._log('WARN', crashTruncatedTail
          ? 'turn_journal.truncated_tail_ignored'
          : 'turn_journal.partition_corrupted', {
          partition: path.basename(partitionPath).slice(0, 16),
          line: index + 1,
        });
        if (crashTruncatedTail) {
          const rawBuffer = Buffer.from(raw, 'utf8');
          const lastNewline = rawBuffer.lastIndexOf(10);
          try {
            fs.truncateSync(partitionPath, lastNewline + 1);
            raw = rawBuffer.subarray(0, lastNewline + 1).toString('utf8');
          } catch (error) {
            this._log('WARN', 'turn_journal.truncated_tail_repair_failed', {
              partition: path.basename(partitionPath).slice(0, 16),
              errorCode: normalizeId(error?.code) || null,
            });
            blocked = true;
          }
        }
        if (!crashTruncatedTail) {
          blocked = true;
        }
        break;
      }
      const schemaVersion = Number(record?.schema_version);
      const sessionId = normalizeId(record?.session_id);
      const turnId = normalizeId(record?.turn_id);
      if (schemaVersion !== JOURNAL_SCHEMA_VERSION || !sessionId || !turnId) {
        blocked = true;
        this._log('WARN', 'turn_journal.partition_record_rejected', {
          partition: path.basename(partitionPath).slice(0, 16),
          schemaVersion: schemaVersion || 0,
        });
        break;
      }
      if (!identity) {
        identity = { sessionId, turnId };
      } else if (identity.sessionId !== sessionId || identity.turnId !== turnId) {
        blocked = true;
        this._log('WARN', 'turn_journal.partition_identity_mismatch', {
          partition: path.basename(partitionPath).slice(0, 16),
        });
        break;
      }
      const carriesEvents = record.op === 'snapshot' || record.op === 'append';
      if (
        carriesEvents
        && (!Array.isArray(record.events)
          || record.events.length > this._maxEventsPerTurn
          || record.events.some((event) => !event || typeof event !== 'object' || Array.isArray(event)))
      ) {
        blocked = true;
        this._log('WARN', 'turn_journal.partition_events_rejected', {
          partition: path.basename(partitionPath).slice(0, 16),
        });
        break;
      }
      try {
        if (record.op === 'snapshot') {
          events = cloneEvents(record.events);
        } else if (record.op === 'append') {
          events = this._mergeEvents(events, record.events);
        } else if (record.op === 'clear') {
          events = [];
        } else {
          blocked = true;
          this._log('WARN', 'turn_journal.partition_operation_rejected', {
            partition: path.basename(partitionPath).slice(0, 16),
          });
          break;
        }
      } catch (_error) {
        blocked = true;
        this._log('WARN', 'turn_journal.partition_event_limit_exceeded', {
          partition: path.basename(partitionPath).slice(0, 16),
        });
        break;
      }
      recordCount += 1;
    }
    if (!blocked && (!raw || !raw.endsWith('\n'))) {
      try {
        if (raw) {
          fs.appendFileSync(partitionPath, '\n', 'utf8');
          raw += '\n';
          this._log('WARN', 'turn_journal.tail_newline_repaired', {
            partition: path.basename(partitionPath).slice(0, 16),
          });
        } else {
          fs.unlinkSync(partitionPath);
          this._log('WARN', 'turn_journal.empty_partition_reclaimed', {
            partition: path.basename(partitionPath).slice(0, 16),
          });
          return null;
        }
      } catch (error) {
        this._log('WARN', raw ? 'turn_journal.truncated_tail_repair_failed' : 'turn_journal.empty_partition_reclaim_failed', {
          partition: path.basename(partitionPath).slice(0, 16),
          errorCode: normalizeId(error?.code) || null,
        });
        blocked = true;
      }
    }
    if (!identity) {
      this._log('WARN', 'turn_journal.partition_identity_missing', {
        partition: path.basename(partitionPath).slice(0, 16),
      });
      return false;
    }
    const bytes = Buffer.byteLength(raw, 'utf8');
    const key = this._partitionKey(identity.sessionId, identity.turnId);
    if (path.resolve(partitionPath) !== path.resolve(this._partitionPath(
      identity.sessionId,
      identity.turnId
    ))) {
      this._blockedPartitions.add(key);
      this._log('WARN', 'turn_journal.partition_path_identity_mismatch', {
        partition: path.basename(partitionPath).slice(0, 16),
      });
      return { blocked: true, empty: false, identity, bytes };
    }
    this._setTurnEvents(identity.sessionId, identity.turnId, events);
    this._partitionStats.set(key, { records: recordCount, bytes });
    if (blocked) {
      this._blockedPartitions.add(key);
    }
    return { blocked, empty: events.length === 0, identity, bytes };
  },
};

module.exports = { turnEventJournalStartupLoadMethods };
