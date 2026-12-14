'use strict';

// Pure unreferenced-asset clock parsing and serialization shared by Desktop
// (`services/boards/board-assets.js`, epoch-ms timestamps) and the Team host
// (`server/team/boards/board-host-assets.js`, ISO-8601 UTC timestamps).

const { isPlainObject } = require('../value-utils');
const ids = require('./board-ids');

const CLOCKS_SCHEMA_VERSION = 1;
const CLOCKS_MAX = 20000;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

/**
 * Parses a raw `unreferenced.json` payload into `{ status: 'ok', since: Map<asset, ms>, rebuilt }`
 * or `{ status: 'newer' }` when `rejectNewer` is true and `schema_version > CLOCKS_SCHEMA_VERSION`.
 */
function parseAssetClocks(value, { format = 'ms', strictKeys = false, rejectNewer = false } = {}) {
  const version = isPlainObject(value) ? value.schema_version : undefined;
  if (rejectNewer && Number.isSafeInteger(version) && version > CLOCKS_SCHEMA_VERSION) {
    return { status: 'newer' };
  }
  const since = new Map();
  if (
    !isPlainObject(value)
    || version !== CLOCKS_SCHEMA_VERSION
    || !isPlainObject(value.since)
    || (strictKeys && Object.keys(value).length !== 2)
  ) {
    return { status: 'ok', since, rebuilt: true };
  }
  let rebuilt = false;
  for (const [asset, rawTime] of Object.entries(value.since)) {
    if (since.size >= CLOCKS_MAX || !ids.isAssetId(asset)) {
      rebuilt = true;
      continue;
    }
    const ms = format === 'iso'
      ? (typeof rawTime === 'string' && ISO_UTC_RE.test(rawTime) ? Date.parse(rawTime) : Number.NaN)
      : (Number.isSafeInteger(rawTime) && rawTime >= 0 ? rawTime : Number.NaN);
    if (!Number.isFinite(ms) || ms < 0) {
      rebuilt = true;
      continue;
    }
    since.set(asset, ms);
  }
  return { status: 'ok', since, rebuilt };
}

/**
 * Builds the canonical `{ schema_version, since }` document from a Map or plain
 * object of `<asset> -> <epoch ms>`.
 */
function serializeAssetClocks(since, { format = 'ms', sort = false } = {}) {
  const pairs = since instanceof Map ? [...since.entries()] : Object.entries(since || {});
  if (sort) pairs.sort(([a], [b]) => (a < b ? -1 : 1));
  const out = {};
  for (const [asset, ms] of pairs.slice(0, CLOCKS_MAX)) {
    out[asset] = format === 'iso' ? new Date(ms).toISOString() : ms;
  }
  return { schema_version: CLOCKS_SCHEMA_VERSION, since: out };
}

module.exports = {
  CLOCKS_MAX,
  CLOCKS_SCHEMA_VERSION,
  ISO_UTC_RE,
  parseAssetClocks,
  serializeAssetClocks,
};
