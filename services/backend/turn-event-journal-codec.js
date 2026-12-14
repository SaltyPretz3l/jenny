'use strict';

// Shared constants and pure helpers for the turn-event journal and the modules
// split out of it: the on-disk schema version, the per-record byte ceiling,
// event normalisation and cloning, and partition identity/temp-file naming.

const crypto = require('crypto');

const JOURNAL_SCHEMA_VERSION = 2;
const MAX_RECORD_BYTES = 8 * 1024 * 1024;

function normalizeEvents(events) {
  return Array.isArray(events)
    ? events.filter((event) => event && typeof event === 'object' && !Array.isArray(event))
    : [];
}

function cloneEvents(events) {
  return normalizeEvents(events).map((event) => JSON.parse(JSON.stringify(event)));
}

function hashIdentity(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function buildTempPath(filePath) {
  return `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(5).toString('hex')}.tmp`;
}

module.exports = {
  JOURNAL_SCHEMA_VERSION,
  MAX_RECORD_BYTES,
  buildTempPath,
  cloneEvents,
  hashIdentity,
  normalizeEvents,
};
