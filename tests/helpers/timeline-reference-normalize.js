'use strict';

// Replaces what changes between two runs (random ids, times, durations, file times) with
// placeholders numbered in order of first appearance, so two recordings of one scenario are equal
// byte for byte and an id keeps its placeholder across payloads, checkpoints, stored and reopened.
// Long texts of rows become a digest afterwards, so a digest never hides a changing id.

const crypto = require('node:crypto');

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
// Longest first: an id that contains another id is replaced as one.
const VOLATILE = new RegExp([
  '(?<turn>turn_UUID)', '(?<stream>stream_UUID)', '(?<work>work_UUID)', '(?<session>sess_\\d{13}_[0-9a-f]+)',
  '(?<trace>trace_\\d{13}_[0-9a-f]+)',
  '(?<incarnation>inc_[0-9a-f]{32})', '(?<receipt>(?:durable_)?send_receipt_[0-9a-z]+_\\d+)', '(?<outbox>outbox_[0-9a-z]+_[0-9a-z_]+)',
  '(?<entry>reasoning_\\d{13}_\\d+_[0-9a-f]+)', '(?<repair>repair_UUID)', '(?<plan>plan_[0-9a-f]{20})', '(?<uuid>UUID)',
  '(?<time>\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?Z)', '(?<date>\\b\\d{4}-\\d{2}-\\d{2}\\b)',
  '(?<clock>\\b1[789]\\d{11}\\b)',
].join('|').replaceAll('UUID', UUID), 'g');
const VOLATILE_NUMBER_KEY = /(?:_ms|Ms|_at|At|timestamp|elapsed|duration|latency)$/i;

function createNormalizer() {
  const placeholders = new Map();
  const counts = new Map();

  function placeholder(kind, value) {
    const known = placeholders.get(value);
    if (known) return known;
    const next = (counts.get(kind) || 0) + 1;
    counts.set(kind, next);
    const name = `<${kind}-${next}>`;
    placeholders.set(value, name);
    return name;
  }

  function normalizeString(value) {
    return value.replace(VOLATILE, (match, ...rest) => {
      const groups = rest.at(-1);
      const kind = Object.keys(groups).find((name) => groups[name] !== undefined);
      if (kind === 'time' || kind === 'clock' || kind === 'date') return `<${kind}>`;
      return placeholder(kind, match);
    });
  }

  return function normalize(value, key = '') {
    if (typeof value === 'string') return normalizeString(value);
    if (typeof value === 'number') {
      if (value > 1e12 && value < 3e12) return '<clock>';
      return VOLATILE_NUMBER_KEY.test(key) ? '<duration>' : value;
    }
    if (Array.isArray(value)) return value.map((entry) => normalize(entry, key));
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value)
        .filter(([, entry]) => entry !== undefined)
        .map(([field, entry]) => [normalizeString(field), normalize(entry, field)]));
    }
    return value;
  };
}

const TEXT_LIMIT = 200;

function digestLongText(value) {
  if (typeof value === 'string') {
    return value.length < TEXT_LIMIT ? value
      : { sha256: crypto.createHash('sha256').update(value).digest('hex'), length: value.length };
  }
  if (Array.isArray(value)) return value.map(digestLongText);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([field, entry]) => [field, digestLongText(entry)]));
}

module.exports = { createNormalizer, digestLongText };
