'use strict';

// Row 166: the model calls a chat makes beside its own replies. A `helper` row is an in-process
// sub-agent's work, a `summary` row the requests that summarize a chat, an `assist` row the one-shot
// suggestion, prompt-improvement and commit-message calls (with no chat, `session_id` is empty).
// All sit beside the turn rows in usage-history.json: their tokens and spend count, but none is a
// turn. The sidecar reports each as one growing record under a stable id (`usage.auxiliary`,
// sidecar/protocol.py, or the request's result), so the same record arriving twice is one row.

const { normalizeText } = require('./shared/normalize');

const AUXILIARY_KINDS = new Set(['helper', 'summary', 'assist']);
const AUXILIARY_ID_RE = /^[0-9a-f]{32}:\d{1,3}$/;
const RECORD_PREFIX = 'aux:';
const MAX_CALLS = 1_000_000;
const MAX_RESULT_ROWS = 16;

function count(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.min(Math.trunc(numeric), MAX_CALLS) : 0;
}

const isAuxiliaryRow = (row) => AUXILIARY_KINDS.has(row?.kind);
const turnsOf = (rows) => rows.filter((row) => !isAuxiliaryRow(row));

// The row's stable id: from a live report (`auxiliary_id`) or a stored row (`record_id`).
function auxiliaryRecordId(source) {
  const stored = normalizeText(source.record_id);
  const id = normalizeText(source.auxiliary_id)
    || (stored.startsWith(RECORD_PREFIX) ? stored.slice(RECORD_PREFIX.length) : '');
  return AUXILIARY_ID_RE.test(id) ? RECORD_PREFIX + id : '';
}

// `calls` counts model requests; the unreported ones gave no token count.
function auxiliaryFields(source) {
  const calls = Math.max(count(source.calls), 1);
  return { kind: source.kind, calls, unreported_calls: Math.min(count(source.unreported_calls), calls) };
}

// Nothing was reported, so nothing may be priced: an estimate over zero tokens would read as $0.
const hasNoReportedCall = (row) => isAuxiliaryRow(row) && row.unreported_calls >= row.calls;

// The newest `maxTurns` turns of time-ordered rows, with the auxiliary rows of that same span: they
// never push a turn out, and none outlives the turns around it.
function newestTurns(rows, maxTurns) {
  const turns = turnsOf(rows);
  const from = turns.length > maxTurns ? Date.parse(turns[turns.length - maxTurns].recorded_at) : -Infinity;
  const kept = new Set(turns.slice(-maxTurns));
  const auxiliary = rows.filter((row) => isAuxiliaryRow(row) && Date.parse(row.recorded_at) >= from);
  for (const row of auxiliary.slice(-2 * maxTurns)) kept.add(row);
  return rows.filter((row) => kept.has(row));
}

// A helper that runs as its own session keeps its own rows; in its parent chat's figures they are helper work.
function chatRows(rows, sessionId) {
  const own = [];
  for (const row of rows) {
    if (row.session_id === sessionId) own.push(row);
    else if (row.parent_session_id === sessionId) {
      const silent = !(row.total_tokens > 0);
      own.push(isAuxiliaryRow(row) ? { ...row, kind: 'helper' }
        : { ...row, kind: 'helper', calls: 1, unreported_calls: silent ? 1 : 0 });
    }
  }
  return own;
}

function emptyAuxiliaryTotals() {
  const bucket = () => ({ calls: 0, unreported_calls: 0, total_tokens: 0, cost_usd: 0 });
  return { helper: bucket(), summary: bucket(), assist: bucket(), cloud_calls: 0, cloud_unpriced_calls: 0, missing_before: '' };
}

function addAuxiliaryRow(auxiliary, row, { totalTokens, costUsd, cloud }) {
  const bucket = auxiliary[row.kind];
  bucket.calls += row.calls;
  bucket.unreported_calls += row.unreported_calls;
  bucket.total_tokens += totalTokens;
  bucket.cost_usd += costUsd;
  if (!cloud) return;
  auxiliary.cloud_calls += row.calls;
  if (row.cost_source === 'unavailable') auxiliary.cloud_unpriced_calls += row.calls - row.unreported_calls;
}

// A request/response method (`chat.compact`, `handoff.generate_note`, the `assist` calls) returns its records on
// the result, failed or not: record them and hand on the result without them.
function takeAuxiliaryUsage(service, sessionId, result) {
  if (!Array.isArray(result?.auxiliary_usage)) return result;
  const { auxiliary_usage: rows, ...rest } = result;
  for (const row of rows.slice(0, MAX_RESULT_ROWS)) service.usageHistory?.noteAuxiliaryUsage?.(sessionId, row);
  return rest;
}

module.exports = {
  AUXILIARY_KINDS,
  addAuxiliaryRow,
  auxiliaryFields,
  auxiliaryRecordId,
  chatRows,
  emptyAuxiliaryTotals,
  hasNoReportedCall,
  isAuxiliaryRow,
  newestTurns,
  takeAuxiliaryUsage,
  turnsOf,
};
