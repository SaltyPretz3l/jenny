'use strict';

/* services/performance/inference-intake.js - per-session ownership of the
 * ephemeral `inference.performance` notifications (row 59 checkpoint 6).
 *
 * The router hands every notification here with its stream context. Nothing a
 * provider or sidecar says can select a session: `request_id` must equal the
 * stream id and `session_id` the resolved session. A session keeps only its
 * latest physical attempt; older attempts and older requests are retired so a
 * late frame cannot resurrect them. Terminal observations are also kept as
 * bounded summaries (latest 32 per request) for the turn's usage record.
 *
 * accept() never throws and never touches the stream: telemetry must not affect
 * liveness, watchdogs or row rendering.
 */

const { aggregateTerminalSummaries, createAttemptMetrics, hasMeasuredMetrics } = require('./inference-metrics');
const {
  LIVE_PROVIDER_KINDS, MAX_SUMMARIES, TERMINAL_PHASES, boundInferencePerformance, normalizeObservation,
} = require('./performance-contract');

const MAX_SESSIONS = 256;
const MAX_RETIRED = 64;
const MAX_TERMINAL_REQUESTS = 64;
const MAX_ROLLUP_TURNS = 64;
const ACTIVE_SESSION_WINDOW_MS = 10_000;
const SUMMARY_FIELDS = Object.freeze([
  'turn_id', 'provider_call_id', 'attempt_id', 'sampled_at', 'phase', 'provider_kind',
  'generated_tokens', 'decode_interval_tokens', 'decode_elapsed_ms', 'prompt_tokens', 'cached_prompt_tokens',
  'processed_prompt_tokens', 'prefill_elapsed_ms', 'time_to_first_generated_token_ms',
  'terminal_decode_tps', 'terminal_prefill_tps',
]);

const unavailable = () => ({ value: null, state: 'unavailable', sampled_at: null });
const finitePositive = (value) => typeof value === 'number' && Number.isFinite(value) && value > 0;
const finiteNonNegative = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;

function bounded(set, value, limit) {
  set.add(value);
  if (set.size > limit) set.delete(set.values().next().value);
}

function createInferenceIntake({ now = Date.now, loadPersistedSummaries = null, loadPersistedHistory = null } = {}) {
  // sessionId -> { requestId, mark, attempt: {id, metrics, providerKind} | null,
  //                attemptTerminal: boolean, lastFrameAtMs: number,
  //                turnSummaries: [], settledSnapshot: object | null,
  //                settledTurns: Map<requestId, summary[]>, peakCombinedDecodeTps: number | null,
  //                retiredAttempts, retiredRequests }
  const sessions = new Map();
  // requestId -> { sessionId, summaries, omitted }
  const terminals = new Map();
  const listeners = new Set();

  function cloneSnapshot(snapshot) {
    if (!snapshot) return null;
    return {
      observation: snapshot.observation ? { ...snapshot.observation } : null,
      live_decode: snapshot.live_decode ? { ...snapshot.live_decode } : unavailable(),
      live_prefill: snapshot.live_prefill ? { ...snapshot.live_prefill } : unavailable(),
      cache_fraction: snapshot.cache_fraction ? { ...snapshot.cache_fraction } : unavailable(),
    };
  }

  function loadSettledFallback(sessionId) {
    if (typeof loadPersistedSummaries !== 'function') return null;
    try {
      const persisted = loadPersistedSummaries(sessionId);
      const summaries = Array.isArray(persisted) ? persisted : persisted?.summaries;
      return aggregateTerminalSummaries(summaries);
    } catch (_error) {
      return null;
    }
  }

  function touch(sessionId, entry) {
    sessions.delete(sessionId);
    sessions.set(sessionId, entry);
    while (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
    return entry;
  }

  function emit(sessionId, detail) {
    for (const listener of [...listeners]) {
      try { listener(sessionId, detail); } catch (_error) { /* a bad listener never breaks the intake */ }
    }
  }

  function newEntry(sessionId, previous, requestId, mark) {
    const retiredRequests = previous?.retiredRequests || new Set();
    if (previous?.requestId && previous.requestId !== requestId) bounded(retiredRequests, previous.requestId, MAX_RETIRED);
    const settledSnapshot = previous?.settledSnapshot || loadSettledFallback(sessionId);
    return {
      requestId,
      mark,
      attempt: null,
      attemptTerminal: false,
      lastFrameAtMs: 0,
      turnSummaries: [],
      settledSnapshot,
      settledTurns: previous?.settledTurns || new Map(),
      peakCombinedDecodeTps: previous?.peakCombinedDecodeTps ?? null,
      retiredAttempts: new Set(),
      retiredRequests,
    };
  }

  function recordTerminal(sessionId, requestId, observation) {
    let record = terminals.get(requestId);
    if (!record) {
      record = { sessionId, summaries: [], omitted: 0 };
      terminals.set(requestId, record);
      while (terminals.size > MAX_TERMINAL_REQUESTS) terminals.delete(terminals.keys().next().value);
    }
    const summary = Object.fromEntries(SUMMARY_FIELDS.map((field) => [field, observation[field] ?? null]));
    record.summaries.push(summary);
    if (record.summaries.length > MAX_SUMMARIES) {
      record.summaries.shift();
      record.omitted += 1;
    }
    return summary;
  }

  function isEntryActive(entry, nowMs) {
    if (!entry || !entry.attempt || entry.attemptTerminal) return false;
    const projected = entry.attempt.metrics.project(nowMs);
    if (projected.live_decode.state === 'available' || projected.live_prefill.state === 'available') return true;
    return entry.lastFrameAtMs > 0 && (nowMs - entry.lastFrameAtMs) < ACTIVE_SESSION_WINDOW_MS;
  }

  function collectActiveEntries(nowMs) {
    const active = [];
    for (const entry of sessions.values()) {
      if (isEntryActive(entry, nowMs)) active.push(entry);
    }
    return active;
  }

  function computeAggregate(nowMs, meta = {}) {
    const active = collectActiveEntries(nowMs);
    let decodeSum = 0;
    let decodeCount = 0;
    let prefillSum = 0;
    let prefillCount = 0;
    for (const entry of active) {
      const projected = entry.attempt.metrics.project(nowMs);
      if (projected.live_decode.state === 'available' && finitePositive(projected.live_decode.value)) {
        decodeSum += projected.live_decode.value;
        decodeCount += 1;
      }
      if (projected.live_prefill.state === 'available' && finitePositive(projected.live_prefill.value)) {
        prefillSum += projected.live_prefill.value;
        prefillCount += 1;
      }
    }
    const decodeTps = decodeCount > 0 ? Math.round(decodeSum * 10) / 10 : null;
    const prefillTps = prefillCount > 0 ? Math.round(prefillSum * 10) / 10 : null;
    if (active.length >= 2 && finitePositive(decodeTps)) {
      for (const entry of active) {
        if (entry.peakCombinedDecodeTps === null || decodeTps > entry.peakCombinedDecodeTps) {
          entry.peakCombinedDecodeTps = decodeTps;
        }
      }
    }
    return {
      active_count: active.length,
      decode_tps: decodeTps,
      prefill_tps: prefillTps,
      slots: Number.isInteger(meta.slots) && meta.slots >= 1 ? meta.slots : 1,
      model_name: typeof meta.model_name === 'string' ? meta.model_name : '',
    };
  }

  function accept(ctx, params) {
    try {
      const sessionId = ctx?.resolvedSessionId;
      const requestId = ctx?.streamId;
      if (typeof sessionId !== 'string' || !sessionId || typeof requestId !== 'string' || !requestId) return false;
      if (!params || typeof params !== 'object' || params.request_id !== requestId || params.session_id !== sessionId) {
        return false;
      }
      const observation = normalizeObservation(params);
      if (!observation) return false;
      const nowMs = now();
      const wasConcurrent = collectActiveEntries(nowMs).length >= 2;
      let entry = sessions.get(sessionId);
      if (entry?.retiredRequests.has(requestId)) return false;
      if (!entry || (entry.requestId && entry.requestId !== requestId)) {
        entry = newEntry(sessionId, entry, requestId, null);
      }
      entry.requestId = requestId;
      let attempt = entry.attempt;
      if (!attempt || attempt.id !== observation.attempt_id) {
        if (entry.retiredAttempts.has(observation.attempt_id)) return false;
        if (attempt) bounded(entry.retiredAttempts, attempt.id, MAX_RETIRED);
        attempt = {
          id: observation.attempt_id,
          providerKind: observation.provider_kind,
          metrics: createAttemptMetrics({ now, live: entry.mark?.live_requested !== false }),
        };
        entry.attempt = attempt;
      }
      if (!attempt.metrics.observe(params, nowMs)) return false;
      const terminal = TERMINAL_PHASES.includes(observation.phase);
      entry.attemptTerminal = terminal;
      if (!terminal) entry.lastFrameAtMs = nowMs;
      touch(sessionId, entry);
      const isConcurrent = collectActiveEntries(nowMs).length >= 2;
      if (isConcurrent) computeAggregate(nowMs);
      const aggregateChanged = wasConcurrent || isConcurrent;
      if (terminal) {
        const projected = attempt.metrics.project(nowMs);
        const summary = recordTerminal(sessionId, requestId, projected.observation || observation);
        if (hasMeasuredMetrics(summary)) {
          entry.turnSummaries.push(summary);
          if (entry.turnSummaries.length > MAX_SUMMARIES) entry.turnSummaries.shift();
          entry.settledSnapshot = aggregateTerminalSummaries(entry.turnSummaries);
          const turnBucket = entry.settledTurns.get(requestId) || [];
          turnBucket.push(summary);
          if (turnBucket.length > MAX_SUMMARIES) turnBucket.shift();
          entry.settledTurns.set(requestId, turnBucket);
          while (entry.settledTurns.size > MAX_ROLLUP_TURNS) {
            entry.settledTurns.delete(entry.settledTurns.keys().next().value);
          }
        }
        emit(sessionId, aggregateChanged ? { terminal: true, aggregateChanged: true } : { terminal: true });
      } else {
        const projected = attempt.metrics.project(nowMs);
        const hasLiveRate = projected.live_decode.state === 'available' || projected.live_prefill.state === 'available';
        if (!entry.settledSnapshot || hasLiveRate || aggregateChanged) {
          emit(sessionId, aggregateChanged ? { terminal: false, aggregateChanged: true } : { terminal: false });
        }
      }
      return true;
    } catch (_error) {
      return false;
    }
  }

  // The counter was off (or the provider cannot stream live metrics) when the
  // request was created. A live-capable provider reports available_next_request:
  // turning the counter on never restarts the request.
  function applyMark(projected, mark, providerKind) {
    if (!mark || mark.live_requested !== false) return projected;
    const next = mark.live_capable !== false && (providerKind === null || LIVE_PROVIDER_KINDS.has(providerKind))
      ? { value: null, state: 'available_next_request', sampled_at: null }
      : unavailable();
    return { ...projected, live_decode: next, live_prefill: { ...next } };
  }

  function snapshotForSession(sessionId, nowMs = now()) {
    try {
      const entry = sessions.get(sessionId);
      if (!entry) return loadSettledFallback(sessionId);
      // When a follow-up turn is actively streaming measured live rates, show
      // the live attempt instead of masking it with the previous turn's settled
      // average; keep settledSnapshot steady during warming / tool pauses.
      if (entry.attempt && !entry.attemptTerminal) {
        const liveProjected = entry.attempt.metrics.project(nowMs);
        const hasLiveRate = liveProjected.live_decode.state === 'available'
          || liveProjected.live_prefill.state === 'available';
        if (!entry.settledSnapshot || hasLiveRate) {
          return applyMark(liveProjected, entry.mark, entry.attempt.providerKind);
        }
      }
      if (entry.settledSnapshot) {
        const providerKind = entry.settledSnapshot.observation?.provider_kind ?? entry.attempt?.providerKind ?? null;
        return applyMark(cloneSnapshot(entry.settledSnapshot), entry.mark, providerKind);
      }
      if (!entry.attempt) {
        // Marked but no frame yet: the request exists, nothing has been measured.
        if (!entry.mark) return null;
        return applyMark({
          observation: null,
          live_decode: { value: null, state: entry.mark.live_requested ? 'warming' : 'unavailable', sampled_at: null },
          live_prefill: { value: null, state: entry.mark.live_requested ? 'warming' : 'unavailable', sampled_at: null },
          cache_fraction: unavailable(),
        }, entry.mark, null);
      }
      return applyMark(entry.attempt.metrics.project(nowMs), entry.mark, entry.attempt.providerKind);
    } catch (_error) {
      return null;
    }
  }

  function summariesForSession(sessionId) {
    const entry = sessions.get(sessionId);
    const liveSummaries = [];
    const seenAttempts = new Set();
    let liveTurns = 0;
    if (entry && entry.settledTurns.size > 0) {
      liveTurns = entry.settledTurns.size;
      for (const bucket of entry.settledTurns.values()) {
        for (const item of bucket) {
          liveSummaries.push(item);
          if (item?.attempt_id) seenAttempts.add(item.attempt_id);
        }
      }
    }
    let persistedTurns = 0;
    const persistedSummaries = [];
    if (typeof loadPersistedHistory === 'function') {
      try {
        const history = loadPersistedHistory(sessionId);
        if (history && Array.isArray(history.turns)) {
          for (const turn of history.turns) {
            const list = Array.isArray(turn?.summaries) ? turn.summaries : [];
            const novel = list.filter((item) => !item?.attempt_id || !seenAttempts.has(item.attempt_id));
            if (novel.length > 0) {
              persistedTurns += 1;
              persistedSummaries.push(...novel);
            }
          }
        } else if (history && Number(history.turn_count) > 0 && Array.isArray(history.summaries)) {
          const novel = history.summaries.filter((item) => !item?.attempt_id || !seenAttempts.has(item.attempt_id));
          if (novel.length > 0) {
            persistedTurns = Math.max(1, Number(history.turn_count) - (novel.length < history.summaries.length ? liveTurns : 0));
            persistedSummaries.push(...novel);
          }
        }
      } catch (_error) { /* ignore persistence read error */ }
    } else if (liveTurns === 0 && typeof loadPersistedSummaries === 'function') {
      try {
        const persisted = loadPersistedSummaries(sessionId);
        const list = Array.isArray(persisted) ? persisted : persisted?.summaries;
        if (Array.isArray(list) && list.length > 0) {
          persistedTurns = 1;
          persistedSummaries.push(...list);
        }
      } catch (_error) { /* ignore persistence read error */ }
    }
    return {
      turnCount: persistedTurns + liveTurns,
      summaries: [...persistedSummaries, ...liveSummaries],
      peakCombined: entry?.peakCombinedDecodeTps ?? null,
    };
  }

  function sessionRollup(sessionId, { childSessions = [] } = {}) {
    try {
      if (typeof sessionId !== 'string' || !sessionId) return null;
      const seen = new Set([sessionId]);
      const targets = [{ id: sessionId, isChild: false, title: '' }];
      for (const child of Array.isArray(childSessions) ? childSessions : []) {
        const cid = typeof child === 'string' ? child : child?.id;
        if (typeof cid !== 'string' || !cid || seen.has(cid)) continue;
        seen.add(cid);
        targets.push({ id: cid, isChild: true, title: typeof child === 'object' ? String(child.title || '').trim() : '' });
      }
      let turnCount = 0;
      let generatedTokens = 0;
      let promptTokens = 0;
      let cachedPromptTokens = 0;
      let decodeTokens = 0;
      let decodeMs = 0;
      let peakCombined = null;
      let spawnedCount = 0;
      const spawnedTitles = [];
      for (const target of targets) {
        const stats = summariesForSession(target.id);
        if (finitePositive(stats.peakCombined) && (peakCombined === null || stats.peakCombined > peakCombined)) {
          peakCombined = stats.peakCombined;
        }
        if (stats.turnCount <= 0) continue;
        turnCount += stats.turnCount;
        if (target.isChild) {
          spawnedCount += 1;
          if (target.title && spawnedTitles.length < 4) spawnedTitles.push(target.title);
        }
        for (const item of stats.summaries) {
          if (!item || typeof item !== 'object') continue;
          if (finiteNonNegative(item.generated_tokens)) generatedTokens += item.generated_tokens;
          if (finiteNonNegative(item.prompt_tokens)) promptTokens += item.prompt_tokens;
          if (finiteNonNegative(item.cached_prompt_tokens)) cachedPromptTokens += item.cached_prompt_tokens;
          if (finitePositive(item.decode_interval_tokens) && finitePositive(item.decode_elapsed_ms)) {
            decodeTokens += item.decode_interval_tokens;
            decodeMs += item.decode_elapsed_ms;
          }
        }
      }
      if (turnCount === 0) return null;
      const avgDecodeTps = decodeTokens > 0 && decodeMs > 0
        ? Math.round((decodeTokens / decodeMs) * 1000 * 10) / 10
        : null;
      return {
        turn_count: turnCount,
        generated_tokens: generatedTokens,
        prompt_tokens: promptTokens,
        cached_prompt_tokens: cachedPromptTokens,
        avg_decode_tps: avgDecodeTps,
        peak_combined_decode_tps: peakCombined,
        spawned_count: spawnedCount,
        spawned_titles: spawnedTitles,
      };
    } catch (_error) {
      return null;
    }
  }

  function aggregateSnapshot(nowMs = now(), meta = {}) {
    try {
      return computeAggregate(nowMs, meta);
    } catch (_error) {
      return null;
    }
  }

  // Recorded when the request is created, before any frame. `request_id` (when
  // known) lets late frames of the previous request be refused immediately.
  function markRequest(sessionId, { live_requested: liveRequested, live_capable: liveCapable, request_id: requestId } = {}) {
    if (typeof sessionId !== 'string' || !sessionId) return false;
    const mark = { live_requested: liveRequested === true, live_capable: liveCapable !== false };
    const previous = sessions.get(sessionId);
    const entry = newEntry(sessionId, previous, typeof requestId === 'string' && requestId ? requestId : null, mark);
    touch(sessionId, entry);
    if (!entry.settledSnapshot) emit(sessionId, { terminal: false });
    return true;
  }

  function takeTerminalSummaries(requestId) {
    const record = terminals.get(requestId);
    if (!record) return null;
    terminals.delete(requestId);
    return boundInferencePerformance({ summaries: record.summaries, omitted_count: record.omitted });
  }

  function onChange(listener) {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  function forgetSession(sessionId) {
    sessions.delete(sessionId);
    for (const [requestId, record] of terminals) if (record.sessionId === sessionId) terminals.delete(requestId);
  }

  function clearAll() {
    sessions.clear();
    terminals.clear();
  }

  return {
    accept, snapshotForSession, aggregateSnapshot, sessionRollup,
    markRequest, onChange, forgetSession, clearAll, takeTerminalSummaries,
  };
}

module.exports = { createInferenceIntake };
