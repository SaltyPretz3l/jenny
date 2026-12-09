'use strict';

// Row 223 Phase 5 (plan 3.5): the team metadata of the approvals that wait durably, one file under the host profile
// (collab-contract.js STORE_FILES.parked_approvals). Row 186's own record of the same wait lives in the backend's
// session-runtime folder (services/session-runtime/parked-decisions.js); this file adds what a team needs to answer it
// days later: the prompter, the project, the target path and its SHA-256 when the GPU was let go, who was asked to
// review, the review mode then, and a decision kept while no GPU can run it (`ready_waiting_gpu`).
//
// - Bounded: at most MAX_ENTRIES records (row 186's own cap), each validated by collab-schemas-work.js.
// - Atomic: every write is temp file, fsync, rename (services/host/durable-json.js).
// - A file refused for its content (broken JSON, a record that does not validate, a newer schema) is set aside once
//   and the store starts empty: the team sweep then closes every row 186 wait it has no record for (fail closed).
// - Synchronous: a change runs with no await between its read and its write.
// Logs carry event names and reason words only.

const fs = require('node:fs');
const path = require('node:path');

const { logCode, readBytes, writeText } = require('../../services/host/durable-json');
const { SCHEMA_VERSIONS, STORE_FILES } = require('./collab-contract');
const { validateParkedApprovalMeta } = require('./collab-schemas-work');
const { safeLogger } = require('./safe-logger');

const MAX_ENTRIES = 32;
const FILE_MAX_BYTES = 256 * 1024;
const VERSION = SCHEMA_VERSIONS.parked_approvals;

function validDocument(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return false;
  if (Object.keys(doc).sort().join(',') !== 'entries,schema_version' || doc.schema_version !== VERSION) return false;
  if (!Array.isArray(doc.entries) || doc.entries.length > MAX_ENTRIES) return false;
  const ids = new Set(doc.entries.map((entry) => entry?.approval_id));
  return ids.size === doc.entries.length && doc.entries.every((entry) => validateParkedApprovalMeta(entry).ok === true);
}

function createTeamParkedStore({ userDataPath, logger = null, now = Date.now } = {}) {
  if (typeof userDataPath !== 'string' || !userDataPath) throw new TypeError('createTeamParkedStore requires userDataPath.');
  const filePath = path.join(userDataPath, STORE_FILES.parked_approvals);
  const say = safeLogger(logger);
  // approval_id -> record, oldest first. null until `open`, or when the file could not be read (every call fails).
  let entries = null;

  function setAside(reason) {
    try { fs.renameSync(filePath, `${filePath.slice(0, -'.json'.length)}.refused-${now()}.json`); }
    catch (error) { say('WARN', 'team_parked.set_aside_failed', { reason: logCode(error) }); return false; }
    say('WARN', 'team_parked.set_aside', { reason });
    return true;
  }

  /** Reads the file once at host start. Answers whether the store is usable. */
  function open() {
    let doc;
    try {
      const bytes = readBytes(filePath, { maxBytes: FILE_MAX_BYTES });
      doc = bytes === null ? { schema_version: VERSION, entries: [] } : JSON.parse(bytes.toString('utf8'));
    } catch (error) {
      if (typeof error?.code === 'string' && error.code !== 'ELOOP') {
        say('WARN', 'team_parked.read_failed', { reason: logCode(error) });
        entries = null;
        return false;
      }
      doc = setAside('unreadable') ? { schema_version: VERSION, entries: [] } : null;
    }
    if (doc && !validDocument(doc)) doc = setAside('shape_invalid') ? { schema_version: VERSION, entries: [] } : null;
    entries = doc ? new Map(doc.entries.map((entry) => [entry.approval_id, entry])) : null;
    return entries !== null;
  }

  function persist(next) {
    try { writeText(filePath, JSON.stringify({ schema_version: VERSION, entries: [...next.values()] })); }
    catch (error) { say('WARN', 'team_parked.write_failed', { reason: logCode(error) }); return false; }
    entries = next;
    return true;
  }

  const copy = (record) => (record ? structuredClone(record) : null);

  return Object.freeze({
    open,
    available: () => entries !== null,
    get: (approvalId) => copy(entries?.get(approvalId)),
    /** Records oldest first; `sessionId` limits them to one conversation. */
    list: ({ sessionId } = {}) => [...(entries?.values() ?? [])]
      .filter((entry) => sessionId === undefined || entry.session_id === sessionId).map(copy),
    /** Stores or replaces one record. Refuses an invalid record, a 33rd record, or a write that fails. */
    put(record) {
      if (!entries || validateParkedApprovalMeta(record).ok !== true) return false;
      if (!entries.has(record.approval_id) && entries.size >= MAX_ENTRIES) return false;
      const next = new Map(entries);
      next.delete(record.approval_id);
      next.set(record.approval_id, structuredClone(record));
      return persist(next);
    },
    /** Deletes one record; true when it is gone (also when it was never there). */
    remove(approvalId) {
      if (!entries) return false;
      if (!entries.has(approvalId)) return true;
      const next = new Map(entries);
      next.delete(approvalId);
      return persist(next);
    },
  });
}

module.exports = { MAX_ENTRIES, createTeamParkedStore };
