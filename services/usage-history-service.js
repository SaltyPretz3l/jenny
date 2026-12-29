'use strict';

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { FileJsonStore } = require('./backend/file-json-store');
const {
  TERMINAL_STATUSES,
  normalizeTerminalStatus,
} = require('./backend/generated-chat-lifecycle-contract');
const { normalizeText } = require('./shared/normalize');
const { boundInferencePerformance } = require('./performance/performance-contract');
const { createUsageRollupStore, localDateKey } = require('./usage-rollup');
const {
  AUXILIARY_KINDS, addAuxiliaryRow, auxiliaryFields, auxiliaryRecordId, chatRows, emptyAuxiliaryTotals,
  hasNoReportedCall, isAuxiliaryRow, newestTurns, turnsOf,
} = require('./usage-auxiliary');
const { CACHE_COUNTER_FIELDS, LONG_PROMPT_FIELDS, estimateTurnCostUsd } = require('./backend/api-provider-spend');

// 3 (row 166 P2c) adds the prompt-cache counters and the 'estimated' cost source.
// 4 (row 166) adds the rows of helper calls and chat summaries (usage-auxiliary.js). An older
// file loads with the counters at 0 and its stored cost fields kept, and is rewritten by the load
// repair. Nothing is back-filled: `auxiliary_since` marks when an older file's rows end.
// 5 adds the `assist` kind; no stored row changes, and `auxiliary_since` moves to that load.
const USAGE_HISTORY_SCHEMA_VERSION = 5;
const USAGE_HISTORY_FILE = 'usage-history.json';
const MAX_PENDING_STREAMS = 64;
const LEGACY_COST_FILE = 'cost-tracker.json';
const DEFAULT_MAX_TURNS = 500;
const DEFAULT_MAX_AGE_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_ID_CHARS = 160;
const MAX_MODEL_CHARS = 200;
const MAX_PROVIDER_CHARS = 80;
const MAX_PRICE_LOG_MODEL_CHARS = 80;
const MAX_OUTCOME_DETAIL_CHARS = 120;
const MAX_PROVIDER_COST_USD = 1_000_000_000;
const MAX_TOKEN_COUNT = 1_000_000_000;
const COST_DECIMALS = 1e6;
const SPEND_DAYS = 7;
const MAX_DURATION_MS = 7 * DAY_MS;
const LOCAL_ZERO_PROVIDERS = new Set([
  'ollama',
  'vllm',
  'openai-compatible',
  'openai-compatible-local',
  'replay',
  'mock',
]);

function boundedText(value, limit) {
  return normalizeText(value).slice(0, limit);
}

function nonNegativeInt(value, maximum = MAX_TOKEN_COUNT) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0
    ? Math.min(Math.trunc(numeric), maximum)
    : 0;
}

function nonNegativeNumber(value, maximum = MAX_DURATION_MS) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.min(numeric, maximum) : 0;
}

function boundedErrorReason(error, fallback = 'operation_failed') {
  return boundedText(error?.code, 40) || fallback;
}

function normalizeIsoTimestamp(value) {
  const numeric = Date.parse(String(value || ''));
  return Number.isFinite(numeric) ? new Date(numeric).toISOString() : '';
}

function normalizeLimit(value, fallback, maximum = fallback) {
  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric <= 0) {
    return fallback;
  }
  return Math.min(numeric, maximum);
}

function normalizeOutcome(value, fallback = 'complete') {
  const normalized = normalizeTerminalStatus(value);
  if (TERMINAL_STATUSES.has(normalized)) {
    return normalized;
  }
  const normalizedFallback = normalizeTerminalStatus(fallback);
  return TERMINAL_STATUSES.has(normalizedFallback) ? normalizedFallback : 'complete';
}

function normalizeOutcomeDetail(value) {
  const detail = boundedText(value, MAX_OUTCOME_DETAIL_CHARS);
  return /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(detail) ? detail : '';
}

function emptyOutcomes() {
  const outcomes = {};
  for (const status of TERMINAL_STATUSES) {
    outcomes[status] = 0;
  }
  return outcomes;
}

function isCostNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

// `estimateCost` is passed only for a live turn: loading a stored row never re-prices it.
function resolveCost(usage, provider, estimateCost = null) {
  if (LOCAL_ZERO_PROVIDERS.has(provider)) {
    return { cost_source: 'local_zero', cost_usd: 0 };
  }
  const requestedSource = boundedText(usage?.cost_source, 32).toLowerCase();
  const numeric = usage?.cost_usd;
  if (requestedSource === 'provider' && isCostNumber(numeric)) {
    return {
      cost_source: 'provider',
      cost_usd: Math.min(numeric, MAX_PROVIDER_COST_USD),
    };
  }
  if (requestedSource === 'estimated' && !estimateCost && isCostNumber(numeric)) {
    return { cost_source: 'estimated', cost_usd: Math.min(numeric, MAX_PROVIDER_COST_USD) };
  }
  const estimated = estimateCost ? estimateCost() : null;
  if (isCostNumber(estimated)) {
    return { cost_source: 'estimated', cost_usd: estimated };
  }
  return { cost_source: 'unavailable', cost_usd: null };
}

function buildRecordId(_sessionId, streamId, requestId) {
  if (streamId) {
    return `stream:${streamId}`;
  }
  if (requestId) {
    return `request:${requestId}`;
  }
  return '';
}

// rebuildChatDoneUsage (chat-stream-usage.js) lifts these to the usage's top level.
function cacheCounters(source, fields = CACHE_COUNTER_FIELDS) {
  const counters = {};
  for (const field of fields) counters[field] = nonNegativeInt(source[field]);
  return counters;
}

function inferencePerformanceField(value) {
  const bounded = value === undefined || value === null ? null : boundInferencePerformance(value);
  return bounded ? { inference_performance: bounded } : {};
}

// `priceCost({ model, ...counters })` prices a live turn (null = no price); omit it to load a stored row.
function normalizeTurnRow(value, { nowIso = '', requireTimestamp = true, priceCost = null } = {}) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const sessionId = boundedText(source.session_id || source.sessionId, MAX_ID_CHARS);
  const streamId = boundedText(source.stream_id || source.streamId, MAX_ID_CHARS);
  const requestId = boundedText(source.request_id || source.requestId, MAX_ID_CHARS);
  const parentSessionId = boundedText(source.parent_session_id, MAX_ID_CHARS);
  const auxiliary = isAuxiliaryRow(source) ? auxiliaryFields(source) : null;
  const recordId = auxiliary ? auxiliaryRecordId(source) : buildRecordId(sessionId, streamId, requestId);
  const recordedAt = normalizeIsoTimestamp(source.recorded_at || source.recordedAt || nowIso);
  if (!recordId || (requireTimestamp && !recordedAt)) {
    return null;
  }
  const provider = boundedText(source.provider, MAX_PROVIDER_CHARS).toLowerCase();
  const model = boundedText(source.model || 'unknown', MAX_MODEL_CHARS) || 'unknown';
  const inputTokens = nonNegativeInt(source.input_tokens);
  const outputTokens = nonNegativeInt(source.output_tokens);
  const reportedTotal = nonNegativeInt(source.total_tokens);
  const cache = cacheCounters(source);
  const cost = resolveCost(
    source,
    provider,
    priceCost && !hasNoReportedCall(auxiliary) ? () => priceCost({ model, input_tokens: inputTokens, output_tokens: outputTokens, ...cache, ...cacheCounters(source, LONG_PROMPT_FIELDS) }) : null
  );
  return {
    record_id: recordId,
    recorded_at: recordedAt,
    session_id: sessionId,
    stream_id: streamId,
    request_id: requestId,
    trace_id: boundedText(source.trace_id || source.traceId, MAX_ID_CHARS),
    model,
    provider,
    terminal_type: boundedText(source.terminal_type || source.terminalType || 'complete', 40),
    outcome: normalizeOutcome(source.outcome),
    outcome_detail: normalizeOutcomeDetail(
      source.outcome_detail || source.outcomeDetail,
    ),
    duration_ms: nonNegativeNumber(source.duration_ms ?? source.durationMs),
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    total_tokens: Math.max(reportedTotal, inputTokens + outputTokens),
    ...cache,
    generation_tokens: nonNegativeInt(source.generation_tokens ?? source.generationTokens),
    generation_duration_ms: nonNegativeNumber(
      source.generation_duration_ms ?? source.generationDurationMs
    ),
    ttft_ms: nonNegativeNumber(
      source.ttft_ms ?? source.time_to_first_token_ms ?? source.timeToFirstTokenMs
    ),
    estimated: source.estimated === true,
    ...cost,
    ...auxiliary,
    // The chat a helper session works for: its rows also count there, as helper work.
    ...(parentSessionId && parentSessionId !== sessionId ? { parent_session_id: parentSessionId } : {}),
    // Bounded terminal inference summaries (<= 32, <= 16 KiB) from the performance intake.
    ...inferencePerformanceField(source.inference_performance),
  };
}

function compareRows(left, right) {
  const timeDelta = Date.parse(left.recorded_at) - Date.parse(right.recorded_at);
  if (timeDelta) {
    return timeDelta;
  }
  if (left.record_id === right.record_id) {
    return 0;
  }
  return left.record_id < right.record_id ? -1 : 1;
}

function pruneRows(rows, { nowMs, maxAgeMs, maxTurns }) {
  const cutoff = nowMs - maxAgeMs;
  const byId = new Map();
  for (const row of rows) {
    if (Date.parse(row.recorded_at) < cutoff) {
      continue;
    }
    const previous = byId.get(row.record_id);
    if (!previous || compareRows(previous, row) <= 0) {
      byId.set(row.record_id, row);
    }
  }
  return newestTurns([...byId.values()].sort(compareRows), maxTurns);
}

// A row is a cloud turn when it ran on an `api-provider/<instance>/<model>` id, or on a named
// provider that is not one of the local engines above. A row with no provider is not cloud.
function isCloudRow(row) {
  const provider = boundedText(row?.provider, MAX_PROVIDER_CHARS).toLowerCase();
  return String(row?.model || '').startsWith('api-provider/')
    || (provider !== '' && !LOCAL_ZERO_PROVIDERS.has(provider));
}

function roundCost(value) {
  return Math.round(value * COST_DECIMALS) / COST_DECIMALS;
}

function emptyTotals() {
  return {
    turn_count: 0,
    input_tokens: 0,
    output_tokens: 0,
    total_tokens: 0,
    generation_tokens: 0,
    generation_duration_ms: 0,
    estimated_turns: 0,
    duration_ms: 0,
    outcomes: emptyOutcomes(),
    provider_cost_usd: 0,
    estimated_cost_usd: 0,
    cost_coverage: {
      local_zero_turns: 0,
      provider_reported_turns: 0,
      unavailable_turns: 0,
      estimated_cost_turns: 0,
      cloud_unpriced_turns: 0,
    },
    auxiliary: emptyAuxiliaryTotals(), // helper calls, summaries and assists: in the sums above, never turns
    models: {},
  };
}

function nearestRank(sortedSamples, percentile) {
  if (!sortedSamples.length) {
    return 0;
  }
  const rank = Math.ceil((percentile / 100) * sortedSamples.length);
  const index = Math.min(Math.max(rank - 1, 0), sortedSamples.length - 1);
  return sortedSamples[index];
}

function buildSpeed(rows) {
  const speedSamples = [];
  const ttftSamples = [];
  for (const row of rows) {
    const durationMs = nonNegativeNumber(row?.generation_duration_ms);
    if (durationMs <= 0) {
      continue;
    }
    const generationTokens = nonNegativeInt(row?.generation_tokens);
    speedSamples.push((generationTokens * 1000) / durationMs);
    const ttftMs = nonNegativeNumber(row?.ttft_ms);
    if (ttftMs > 0) {
      ttftSamples.push(ttftMs);
    }
  }
  speedSamples.sort((left, right) => left - right);
  ttftSamples.sort((left, right) => left - right);
  return {
    measured_turns: speedSamples.length,
    tokens_per_second: {
      median: nearestRank(speedSamples, 50),
      p10: nearestRank(speedSamples, 10),
      p90: nearestRank(speedSamples, 90),
    },
    ttft_ms: {
      measured_turns: ttftSamples.length,
      median: nearestRank(ttftSamples, 50),
    },
  };
}

function buildTotals(rows) {
  const totals = emptyTotals();
  const rowsByModel = new Map();
  for (const row of rows) {
    const inputTokens = nonNegativeInt(row?.input_tokens);
    const outputTokens = nonNegativeInt(row?.output_tokens);
    const totalTokens = Math.max(nonNegativeInt(row?.total_tokens), inputTokens + outputTokens);
    const isTurn = !isAuxiliaryRow(row);
    const turn = isTurn ? 1 : 0;
    const generationTokens = isTurn ? nonNegativeInt(row?.generation_tokens) : 0;
    const generationDurationMs = isTurn ? nonNegativeNumber(row?.generation_duration_ms) : 0;
    const durationMs = isTurn ? nonNegativeNumber(row?.duration_ms) : 0;
    const estimatedTurn = isTurn && row?.estimated === true ? 1 : 0;
    const model = boundedText(row?.model || 'unknown', MAX_MODEL_CHARS) || 'unknown';
    const costSource = ['local_zero', 'provider', 'estimated', 'unavailable'].includes(row?.cost_source)
      ? row.cost_source
      : 'unavailable';
    totals.turn_count += turn;
    totals.input_tokens += inputTokens;
    totals.output_tokens += outputTokens;
    totals.total_tokens += totalTokens;
    totals.generation_tokens += generationTokens;
    totals.generation_duration_ms += generationDurationMs;
    totals.estimated_turns += estimatedTurn;
    totals.duration_ms += durationMs;
    totals.outcomes[normalizeOutcome(row?.outcome)] += turn;
    // An estimated row is counted only under estimated_cost_turns; it is no longer "unavailable".
    const coverageKey = {
      provider: 'provider_reported_turns',
      estimated: 'estimated_cost_turns',
    }[costSource] || `${costSource}_turns`;
    totals.cost_coverage[coverageKey] += turn;
    if (costSource === 'unavailable' && isCloudRow(row)) {
      totals.cost_coverage.cloud_unpriced_turns += turn;
    }
    const rowEstimatedCost = costSource === 'estimated' ? nonNegativeNumber(row?.cost_usd, MAX_PROVIDER_COST_USD) : 0;
    totals.estimated_cost_usd += rowEstimatedCost;
    const rowProviderCost = costSource === 'provider' ? nonNegativeNumber(row?.cost_usd, MAX_PROVIDER_COST_USD) : 0;
    totals.provider_cost_usd += rowProviderCost;
    if (!isTurn) {
      addAuxiliaryRow(totals.auxiliary, row, {
        totalTokens, costUsd: rowEstimatedCost + rowProviderCost, cloud: isCloudRow(row),
      });
    }
    let bucket;
    if (Object.prototype.hasOwnProperty.call(totals.models, model)) {
      bucket = totals.models[model];
    } else {
      bucket = {
        turn_count: 0,
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
        generation_tokens: 0,
        generation_duration_ms: 0,
        estimated_turns: 0,
        duration_ms: 0,
        outcomes: emptyOutcomes(),
        estimated_cost_usd: 0,
        cloud: false, // a model any row ran on in the cloud: Usage tells a local dash from an unpriced one
      };
      Object.defineProperty(totals.models, model, {
        value: bucket,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    bucket.turn_count += turn;
    bucket.input_tokens += inputTokens;
    bucket.output_tokens += outputTokens;
    bucket.total_tokens += totalTokens;
    bucket.generation_tokens += generationTokens;
    bucket.generation_duration_ms += generationDurationMs;
    bucket.estimated_turns += estimatedTurn;
    bucket.duration_ms += durationMs;
    bucket.outcomes[normalizeOutcome(row?.outcome)] += turn;
    bucket.estimated_cost_usd += rowEstimatedCost;
    bucket.cloud = bucket.cloud || isCloudRow(row);
    const modelRows = rowsByModel.get(model) || [];
    if (isTurn) modelRows.push(row);
    rowsByModel.set(model, modelRows);
  }
  totals.estimated_cost_usd = roundCost(totals.estimated_cost_usd);
  for (const kind of AUXILIARY_KINDS) totals.auxiliary[kind].cost_usd = roundCost(totals.auxiliary[kind].cost_usd);
  totals.speed = buildSpeed(turnsOf(rows));
  for (const [model, modelRows] of rowsByModel) {
    totals.models[model].estimated_cost_usd = roundCost(totals.models[model].estimated_cost_usd);
    totals.models[model].speed = buildSpeed(modelRows);
  }
  return totals;
}

// Local calendar day keys, today first. Built from calendar dates, never `now - n * 86400000`,
// so a 23- or 25-hour day around a DST change cannot repeat or skip a date.
function recentLocalDayKeys(nowMs, count = SPEND_DAYS) {
  const now = new Date(nowMs);
  const keys = [];
  for (let back = 0; back < count; back += 1) {
    keys.push(localDateKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - back)));
  }
  return keys;
}

// `cloud_turns` = that day's turns on models that carry an estimated cost that day.
function buildSpendByDay(keys, rollupDays) {
  return keys.map((date) => {
    const day = rollupDays && Object.prototype.hasOwnProperty.call(rollupDays, date) ? rollupDays[date] : null;
    let cloudTurns = 0;
    for (const entry of Object.values(day?.models || {})) {
      if (Number(entry?.estimated_cost_usd) > 0) {
        cloudTurns += nonNegativeInt(entry.turns);
      }
    }
    return { date, cloud_turns: cloudTurns, estimated_cost_usd: roundCost(Number(day?.estimated_cost_usd) || 0) };
  });
}

// Snapshot and export rows leave the per-row inference summaries on disk: they are
// diagnostic detail, and up to 16 KiB each must not ride every usage IPC payload.
function cloneRows(rows) {
  return rows.map((row) => {
    const copy = { ...row };
    delete copy.inference_performance;
    return copy;
  });
}

class UsageHistoryService extends EventEmitter {
  constructor({
    userDataPath,
    logger = null,
    now = () => Date.now(),
    maxTurns = DEFAULT_MAX_TURNS,
    maxAgeDays = DEFAULT_MAX_AGE_DAYS,
    store = null,
    fsImpl = fs,
    rollupStore = null,
    priceForModel = null,
  } = {}) {
    super();
    this._logger = typeof logger === 'function' ? logger : null;
    this._now = typeof now === 'function' ? now : () => Date.now();
    this._maxTurns = normalizeLimit(maxTurns, DEFAULT_MAX_TURNS, DEFAULT_MAX_TURNS);
    this._maxAgeMs = normalizeLimit(maxAgeDays, DEFAULT_MAX_AGE_DAYS, DEFAULT_MAX_AGE_DAYS) * DAY_MS;
    this._store = store || (userDataPath
      ? new FileJsonStore(path.join(userDataPath, USAGE_HISTORY_FILE), { logger: this._logger, compact: true })
      : null);
    this._legacyPath = userDataPath ? path.join(userDataPath, LEGACY_COST_FILE) : '';
    this._fs = fsImpl;
    this._rows = [];
    this._auxiliarySince = ''; // rows older than this were kept before some kind of auxiliary call was
    this._pendingAuxiliary = new Map(); // stream id -> (record id -> its latest report), until the turn ends
    this._lastRecordError = null;
    this._readOnlyReason = '';
    this._priceCost = typeof priceForModel === 'function' ? this._buildPriceCost(priceForModel) : null;
    this._priceLookupWarned = false;
    this._load();
    // Durable daily aggregate (usage-rollup.js): seeded from the retained rows on first run.
    this._rollup = rollupStore || createUsageRollupStore({ userDataPath, logger: this._logger, now: this._now });
    try {
      this._rollup.load(this._rows);
    } catch (error) {
      this._log('WARN', 'usage_history.rollup_load_failed', { errorCode: boundedText(error?.code, 40) });
    }
  }

  // Prices a live turn from the catalog; a failing lookup leaves the cost unavailable and is warned once.
  _buildPriceCost(priceForModel) {
    return ({ model, ...counters }) => {
      try {
        const prices = priceForModel(model);
        return prices ? estimateTurnCostUsd(counters, prices) : null;
      } catch (error) {
        if (!this._priceLookupWarned) {
          this._priceLookupWarned = true;
          this._log('WARN', 'usage_history.price_lookup_failed', {
            model: boundedText(model, MAX_PRICE_LOG_MODEL_CHARS),
            errorCode: boundedText(error?.code, 40),
          });
        }
        return null;
      }
    };
  }

  _log(level, event, details = {}) {
    try {
      this._logger?.(level, event, details);
    } catch (_error) {
      // Diagnostics must never interfere with chat settlement.
    }
  }

  _payload(rows = this._rows) {
    return {
      schema_version: USAGE_HISTORY_SCHEMA_VERSION,
      updated_at: new Date(this._now()).toISOString(),
      ...(this._auxiliarySince ? { auxiliary_since: this._auxiliarySince } : {}),
      turns: rows,
    };
  }

  _load() {
    if (!this._store) {
      return;
    }
    const status = this._store.readWithStatus(null);
    if (status.corrupted || status.unreadable) {
      this._readOnlyReason = 'corrupt_store';
      this._log('WARN', 'usage_history.load_failed', { reason: 'corrupt_store' });
      return;
    }
    if (status.missing) {
      try {
        this._store.writeImmediate(this._payload([]));
        this._retireLegacyCostFile();
      } catch (error) {
        this._readOnlyReason = 'initialize_failed';
        this._log('WARN', 'usage_history.initialize_failed', {
          errorCode: boundedText(error?.code, 40),
        });
      }
      return;
    }
    const source = status.value && typeof status.value === 'object' && !Array.isArray(status.value)
      ? status.value
      : {};
    const version = Number(source.schema_version ?? USAGE_HISTORY_SCHEMA_VERSION);
    if (!Number.isInteger(version) || version > USAGE_HISTORY_SCHEMA_VERSION) {
      this._readOnlyReason = 'future_schema';
      const futureRows = Array.isArray(source.turns) ? source.turns : [];
      this._rows = pruneRows(
        futureRows.map((row) => normalizeTurnRow(row)).filter(Boolean),
        this._retentionOptions()
      );
      this._log('WARN', 'usage_history.future_schema', { observedVersion: version });
      return;
    }
    const rawRows = Array.isArray(source.turns) ? source.turns : [];
    const normalized = rawRows
      .map((row) => normalizeTurnRow(row))
      .filter(Boolean);
    this._rows = pruneRows(normalized, this._retentionOptions());
    this._auxiliarySince = version < 5 && this._rows.length
      ? new Date(this._now()).toISOString()
      : normalizeIsoTimestamp(source.auxiliary_since);
    const repaired = version !== USAGE_HISTORY_SCHEMA_VERSION
      || this._rows.length !== rawRows.length
      || JSON.stringify(this._rows) !== JSON.stringify(rawRows);
    if (repaired) {
      this._log('WARN', 'usage_history.rows_repaired', {
        droppedCount: Math.max(rawRows.length - this._rows.length, 0),
      });
      try {
        this._store.writeImmediate(this._payload());
      } catch (error) {
        this._lastRecordError = boundedErrorReason(error, 'repair_persist_failed');
        this._log('WARN', 'usage_history.repair_persist_failed', {
          errorCode: boundedText(error?.code, 40),
        });
      }
    }
    this._retireLegacyCostFile();
  }

  _retentionOptions() {
    return {
      nowMs: this._now(),
      maxAgeMs: this._maxAgeMs,
      maxTurns: this._maxTurns,
    };
  }

  _retireLegacyCostFile() {
    if (!this._legacyPath) {
      return;
    }
    try {
      this._fs.unlinkSync(this._legacyPath);
      this._log('INFO', 'usage_history.legacy_cost_retired');
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        this._log('WARN', 'usage_history.legacy_cost_retire_failed', {
          errorCode: boundedText(error?.code, 40),
        });
      }
    }
  }

  _commit(nextRows, { clearRecordError = true } = {}) {
    if (this._readOnlyReason) {
      throw new Error(`Usage history is read-only (${this._readOnlyReason}).`);
    }
    const pruned = pruneRows(nextRows, this._retentionOptions());
    if (this._store) {
      this._store.writeImmediate(this._payload(pruned));
    }
    this._rows = pruned;
    if (clearRecordError) {
      this._lastRecordError = null;
    }
    return { durable: Boolean(this._store), rows: pruned };
  }

  _retainedRows() {
    const retained = pruneRows(this._rows, this._retentionOptions());
    return retained.length === this._rows.length ? this._rows : retained;
  }

  recordTurnUsage(sessionId, usage, metadata = {}) {
    if (!usage || typeof usage !== 'object') {
      return { recorded: false, reason: 'missing_usage' };
    }
    const nowIso = new Date(this._now()).toISOString();
    const row = normalizeTurnRow({
      ...usage,
      // A live usage block never claims an estimate: only this service prices a turn.
      ...(usage.cost_source === 'estimated' ? { cost_source: 'unavailable', cost_usd: null } : {}),
      session_id: sessionId,
      stream_id: metadata.streamId || metadata.stream_id,
      request_id: metadata.requestId || metadata.request_id,
      trace_id: metadata.traceId || metadata.trace_id,
      terminal_type: metadata.terminalType || metadata.terminal_type,
      outcome: metadata.outcome,
      parent_session_id: metadata.parentSessionId,
      outcome_detail: metadata.outcomeDetail || metadata.outcome_detail,
      inference_performance: metadata.inferencePerformance ?? metadata.inference_performance,
      duration_ms: metadata.durationMs ?? metadata.duration_ms,
      model: usage.model || metadata.model,
      recorded_at: nowIso,
    }, { nowIso, priceCost: this._priceCost });
    if (!row) {
      this._log('WARN', 'usage_history.record_rejected', { reason: 'missing_stable_identity' });
      return { recorded: false, reason: 'missing_stable_identity' };
    }
    // The turn's helper calls and summaries were held until now, so the turn is one write.
    const auxiliary = [...(this._pendingAuxiliary.get(row.stream_id)?.values() || [])]
      .map((report) => this._auxiliaryRow(report, row.parent_session_id)).filter(Boolean);
    const result = this._upsert([row, ...auxiliary], metadata);
    this._pendingAuxiliary.delete(row.stream_id);
    return { recorded: true, durable: result.durable };
  }

  _upsert(rows, metadata = {}) {
    const ids = new Set(rows.map((entry) => entry.record_id));
    const previous = new Map(this._rows.filter((entry) => ids.has(entry.record_id)).map((entry) => [entry.record_id, entry]));
    const result = this._commit([...this._rows.filter((entry) => !ids.has(entry.record_id)), ...rows]);
    for (const entry of rows) {
      try { // an upsert applies only the difference
        this._rollup.apply(previous.get(entry.record_id) || null, entry, { write: entry === rows.at(-1) });
      } catch (error) {
        this._log('WARN', 'usage_history.rollup_apply_failed', { errorCode: boundedText(error?.code, 40) });
      }
    }
    this.emit('updated', { sessionId: rows[0].session_id, recordId: rows[0].record_id });
    for (const entry of rows) this._emitTurnRecorded(entry, previous.get(entry.record_id) || null, entry === rows[0] ? metadata : {});
    return result;
  }

  _auxiliaryRow(report, parentSessionId = '') {
    const nowIso = new Date(this._now()).toISOString();
    return normalizeTurnRow({ ...report, parent_session_id: parentSessionId, recorded_at: nowIso }, { nowIso, priceCost: this._priceCost });
  }

  // One report of a helper's or a summary's usage so far. While its turn runs, the latest report is
  // held and saved with the turn, however that ends; with no turn open it is saved at once.
  noteAuxiliaryUsage(sessionId, report, { streamId = '' } = {}) {
    if (!isAuxiliaryRow(report)) return { recorded: false, reason: 'invalid_report' };
    const source = {
      ...report,
      ...(report.cost_source === 'provider' ? {} : { cost_source: 'unavailable', cost_usd: null }),
      session_id: sessionId, stream_id: streamId,
    };
    const turn = this._rows.find((entry) => streamId && entry.record_id === `stream:${streamId}`);
    const row = this._auxiliaryRow(source, turn?.parent_session_id);
    if (!row) return { recorded: false, reason: 'invalid_report' };
    if (!row.stream_id || turn) return this._saveAuxiliary(sessionId, [row]);
    const held = this._pendingAuxiliary.get(row.stream_id) || new Map();
    held.set(row.record_id, source);
    this._pendingAuxiliary.set(row.stream_id, held);
    // A turn that never reported an end must not hold its spend back forever.
    if (this._pendingAuxiliary.size > MAX_PENDING_STREAMS) this.saveHeldAuxiliaryUsage(this._pendingAuxiliary.keys().next().value);
    return { recorded: true, durable: false };
  }

  // Saves what a stream holds without its turn: a paused turn goes on under a new stream id.
  saveHeldAuxiliaryUsage(streamId) {
    const held = [...(this._pendingAuxiliary.get(streamId)?.values() || [])];
    this._pendingAuxiliary.delete(streamId);
    const rows = held.map((report) => this._auxiliaryRow(report)).filter(Boolean);
    return rows.length ? this._saveAuxiliary(rows[0].session_id, rows) : { recorded: false };
  }

  // Accounting never fails the request it counts: a failed write is reported on the Usage page.
  _saveAuxiliary(sessionId, rows) {
    try {
      return { recorded: true, durable: this._upsert(rows).durable };
    } catch (error) {
      this.reportRecordFailure({ sessionId, error });
      return { recorded: false, reason: 'write_failed' };
    }
  }

  // Feeds the credit tally. A listener that throws must never fail the recording.
  _emitTurnRecorded(row, previous, metadata) {
    const spend = (entry) => (entry?.cost_source === 'estimated' && isCostNumber(entry.cost_usd) ? entry.cost_usd : 0);
    try {
      this.emit('turn-recorded', {
        model: row.model,
        costDeltaUsd: Math.max(0, roundCost(spend(row) - spend(previous))),
        errorCode: boundedText(metadata?.errorCode || metadata?.error_code, 40),
        recordedAt: row.recorded_at,
      });
    } catch (error) {
      this._log('WARN', 'usage_history.turn_recorded_listener_failed', { errorCode: boundedText(error?.code, 40) });
    }
  }

  // True when retention has dropped turns that predate the chat's first retained turn: the
  // chat's own first retained row is the oldest retained row overall, and the durable rollup
  // saw a turn earlier than that row. A chat that started after the oldest retained row is
  // not flagged. Conservative limits: a chat reset can also read as dropped, and a chat
  // whose own early turns were dropped while an older chat's rows remain is not flagged.
  _sessionWindowLimited(retainedRows, sessionRows) {
    if (!sessionRows.length || retainedRows[0] !== sessionRows[0]) {
      return false;
    }
    const first = Date.parse(this._rollup.peekDays?.([])?.first_recorded_at || '');
    return Number.isFinite(first) && first < Date.parse(retainedRows[0].recorded_at);
  }

  _spendByDay(nowMs) {
    const keys = recentLocalDayKeys(nowMs);
    let days = {};
    try {
      days = this._rollup.peekDays?.(keys)?.days || {};
    } catch (error) {
      this._log('WARN', 'usage_history.spend_by_day_failed', { errorCode: boundedText(error?.code, 40) });
    }
    return buildSpendByDay(keys, days);
  }

  reportRecordFailure({ sessionId, error } = {}) {
    this._lastRecordError = boundedErrorReason(error, 'record_failed');
    this.emit('updated', {
      sessionId: boundedText(sessionId, MAX_ID_CHARS),
      recordFailed: true,
      record_failed: true,
      last_record_error: this._lastRecordError,
    });
  }

  // A scope that reaches back past `auxiliary_since` says before when some of its small calls are missing.
  _scopeTotals(rows) {
    const totals = buildTotals(rows);
    const since = Date.parse(this._auxiliarySince);
    if (rows.some((row) => Date.parse(row.recorded_at) < since)) totals.auxiliary.missing_before = this._auxiliarySince;
    return totals;
  }

  getSnapshot({ sessionId = '', limit = 50 } = {}) {
    const retainedRows = this._retainedRows();
    const turns = turnsOf(retainedRows);
    const normalizedSessionId = boundedText(sessionId, MAX_ID_CHARS);
    const sessionRows = normalizedSessionId ? chatRows(retainedRows, normalizedSessionId) : [];
    const recentLimit = normalizeLimit(limit, 50, this._maxTurns);
    const oldest = retainedRows[0]?.recorded_at || '';
    const now = new Date(this._now());
    const todayStartMs = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate()
    ).getTime();
    const todayRows = retainedRows.filter((row) => Date.parse(row.recorded_at) >= todayStartMs);
    return {
      available: !this._readOnlyReason,
      persistence: {
        available: Boolean(this._store) && !this._readOnlyReason,
        durable: Boolean(this._store) && !this._readOnlyReason,
        read_only_reason: this._readOnlyReason || null,
      },
      retention: {
        max_age_days: this._maxAgeMs / DAY_MS,
        max_turns: this._maxTurns,
        retained_turns: turns.length,
        oldest_at: oldest,
      },
      session_id: normalizedSessionId,
      today: this._scopeTotals(todayRows),
      session: this._scopeTotals(sessionRows),
      session_window_limited: this._sessionWindowLimited(turns, turnsOf(sessionRows)),
      cumulative: this._scopeTotals(retainedRows),
      spend_by_day: this._spendByDay(now.getTime()),
      recent_turns: cloneRows(turns.slice(-recentLimit).reverse()),
      last_record_error: this._lastRecordError,
    };
  }

  // `limit` counts turns; helper and summary rows of the same span come along unless `turnsOnly`.
  getExportRows({ sessionId = '', scope = 'all', limit = DEFAULT_MAX_TURNS, turnsOnly = false } = {}) {
    const normalizedScope = boundedText(scope, 16).toLowerCase();
    if (!['session', 'today', 'all'].includes(normalizedScope)) {
      return {
        ok: false,
        scope: normalizedScope,
        rows: [],
        persistence: {
          available: Boolean(this._store) && !this._readOnlyReason,
          durable: Boolean(this._store) && !this._readOnlyReason,
          read_only_reason: this._readOnlyReason || null,
        },
        retention: {
          max_age_days: this._maxAgeMs / DAY_MS,
          max_turns: this._maxTurns,
          retained_turns: turnsOf(this._retainedRows()).length,
          oldest_at: this._retainedRows()[0]?.recorded_at || '',
        },
        error: 'invalid_scope',
      };
    }
    const retainedRows = this._retainedRows();
    const normalizedSessionId = boundedText(sessionId, MAX_ID_CHARS);
    const now = new Date(this._now());
    const todayStartMs = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const scopedRows = retainedRows.filter((row) => {
      if (turnsOnly && isAuxiliaryRow(row)) return false;
      if (normalizedScope === 'session') {
        return Boolean(normalizedSessionId)
          && (row.session_id === normalizedSessionId || (!turnsOnly && row.parent_session_id === normalizedSessionId));
      }
      if (normalizedScope === 'today') {
        return Date.parse(row.recorded_at) >= todayStartMs;
      }
      return true;
    });
    const exportLimit = normalizeLimit(limit, DEFAULT_MAX_TURNS, DEFAULT_MAX_TURNS);
    return {
      ok: true,
      scope: normalizedScope,
      rows: cloneRows(newestTurns(scopedRows, exportLimit).reverse()),
      persistence: {
        available: Boolean(this._store) && !this._readOnlyReason,
        durable: Boolean(this._store) && !this._readOnlyReason,
        read_only_reason: this._readOnlyReason || null,
      },
      retention: {
        max_age_days: this._maxAgeMs / DAY_MS,
        max_turns: this._maxTurns,
        retained_turns: turnsOf(retainedRows).length,
        oldest_at: retainedRows[0]?.recorded_at || '',
      },
    };
  }

  getRecentTurnUsage({ sessionId = '', limit = 50 } = {}) {
    const snapshot = this.getSnapshot({ sessionId, limit });
    return snapshot.recent_turns;
  }

  // Latest persisted turn performance record for a chat (used to hydrate the
  // Session panel's Performance section on reopen/restart).
  getLatestSessionInferencePerformance(sessionId) {
    const normalized = boundedText(sessionId, MAX_ID_CHARS);
    if (!normalized) return null;
    const rows = this._retainedRows();
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const row = rows[i];
      if (row.session_id === normalized && Array.isArray(row.inference_performance?.summaries) && row.inference_performance.summaries.length) {
        return structuredClone(row.inference_performance);
      }
    }
    return null;
  }

  // Cumulative persisted inference summaries across all retained turns for a chat
  // (used by the Session panel's rollup disclosure for this chat + spawned children).
  getSessionInferenceHistory(sessionId) {
    const normalized = boundedText(sessionId, MAX_ID_CHARS);
    if (!normalized) return null;
    // Fast read path: rows are kept pruned/sorted on _commit; avoid per-tick pruneRows/structuredClone.
    const rows = Array.isArray(this._rows) ? this._rows : [];
    const turns = [];
    const summaries = [];
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (row.session_id !== normalized) continue;
      const list = row.inference_performance?.summaries;
      if (!Array.isArray(list) || list.length === 0) continue;
      turns.push({ summaries: list });
      for (const item of list) summaries.push(item);
    }
    return turns.length > 0 ? { turn_count: turns.length, turns, summaries } : null;
  }

  getRollupSnapshot() {
    return this._rollup.snapshot();
  }

  // The rollup is untouched here: lifetime stats survive chat deletes and the primary reset (owner O1).
  resetSession(sessionId) {
    const normalized = boundedText(sessionId, MAX_ID_CHARS);
    if (!normalized) {
      return { ok: true, cleared_turn_count: 0, durable: Boolean(this._store) };
    }
    // The chat's own helpers keep their rows, but no longer count in this chat.
    const nextRows = this._rows.filter((row) => row.session_id !== normalized)
      .map((row) => (row.parent_session_id === normalized ? { ...row, parent_session_id: undefined } : row));
    const cleared = turnsOf(this._rows).length - turnsOf(nextRows).length;
    try {
      const result = this._commit(nextRows);
      this.emit('updated', { sessionId: normalized, clearedTurnCount: cleared });
      return { ok: true, cleared_turn_count: cleared, durable: result.durable };
    } catch (error) {
      this._lastRecordError = boundedErrorReason(error, 'reset_failed');
      this._log('WARN', 'usage_history.reset_failed', {
        errorCode: boundedText(error?.code, 40),
      });
      return {
        ok: false,
        cleared_turn_count: 0,
        durable: false,
        error: `Usage history could not be reset (${this._lastRecordError}).`,
      };
    }
  }

  clearHistory() {
    const cleared = turnsOf(this._rows).length;
    const since = this._auxiliarySince;
    try {
      this._auxiliarySince = ''; // no older row is left to explain
      const result = this._commit([]);
      this._pendingAuxiliary.clear();
      this._rollup.clear();
      this.emit('updated', { cleared: true, clearedTurnCount: cleared });
      return { ok: true, cleared_turn_count: cleared, durable: result.durable };
    } catch (error) {
      if (this._rows.length) this._auxiliarySince = since;
      this._lastRecordError = boundedErrorReason(error, 'clear_failed');
      this._log('WARN', 'usage_history.clear_failed', {
        errorCode: boundedText(error?.code, 40),
      });
      return {
        ok: false,
        cleared_turn_count: 0,
        durable: false,
        error: `Usage history could not be cleared (${this._lastRecordError || 'clear_failed'}).`,
      };
    }
  }
}

module.exports = {
  DEFAULT_MAX_AGE_DAYS,
  DEFAULT_MAX_TURNS,
  USAGE_HISTORY_SCHEMA_VERSION,
  UsageHistoryService,
  buildSpeed,
  buildTotals,
  normalizeTurnRow,
  pruneRows,
};
