'use strict';

/* services/backend/ollama-lazy-start.js - Ollama starts when something needs it (owner decision D2).
 *
 * `ollama serve` costs a PowerShell tray-app scan (~365 ms) and 55+ MB idle, and people who run another
 * engine never use it. Boot starts it only when it is the boot load target (ollamaBootDecision).
 * Everything else that talks to Ollama awaits ensureOllamaStarted first: a load, a pull, blob discovery,
 * the chat preflight. The Settings tag list only kicks it (listOllamaTagsWithoutWaiting). A start flight
 * is shared per manager, and the manager's own start() is a single flight too, so the chat preflight's
 * ensureRunning() joins the same one.
 *
 * Also holds the 5 s chat liveness cache: a healthy preflight is not repeated on every turn, for a daemon
 * Jenny started only (an adopted one can die unseen).
 */

const { sameLocalOrigin } = require('../local-origin');
const { resolveOpenAICompatibleApiUrl } = require('./managed-sidecar-config');

const LIVENESS_TTL_MS = 5000;
// An optional caller (Settings opening) does not repeat the install lookup and tray scan of a start that
// found no Ollama on the machine every time the page opens.
const NOT_INSTALLED_RECHECK_MS = 60_000;
const SKIPPED = Object.freeze({ started: false, external: false, skipped: true });

const startFlights = new WeakMap();
const notInstalled = new WeakMap(); // manager -> { until, result }
const managerIds = new WeakMap();
let nextManagerId = 1;
// origin -> { at, token }. A healthy answer only; a failed probe is never stored.
const liveness = new Map();

const monotonicNow = () => performance.now();

function ownsEngineLifecycle(service) {
  return service?.hostPorts?.posture?.ownsEngineLifecycle !== false;
}

function ollamaOrigin(manager) {
  return `http://${manager?._host || '127.0.0.1'}:${Number(manager?._port) || 11434}`;
}

/**
 * Why boot starts or defers `ollama serve`. It starts only when the boot will load an Ollama model (the
 * engine is Ollama, "Load model at startup" is on, a default is configured), or when the openai-compatible
 * endpoint is Ollama's own /v1 (the sidecar's initialize probes that port).
 */
function ollamaBootDecision(service) {
  if (service?.configService?.getLocalEngines?.()?.startupModelLoad === false) {
    return { start: false, reason: 'startup_model_load_off' };
  }
  const engine = String(service?.currentEngineType || '').trim().toLowerCase();
  if (engine === 'openai-compatible') {
    const apiUrl = resolveOpenAICompatibleApiUrl(service);
    return apiUrl && sameLocalOrigin(apiUrl, ollamaOrigin(service.ollamaManager))
      ? { start: true, reason: 'openai_compatible_on_ollama' }
      : { start: false, reason: 'engine_not_ollama' };
  }
  if (engine !== 'ollama') return { start: false, reason: 'engine_not_ollama' };
  if (!String(service.defaultModel || '').trim()) return { start: false, reason: 'no_default_model' };
  return { start: true, reason: 'boot_load_target' };
}

// A stop (generation bump), an exit or a restart (a new child) changes this, so the cache needs no hook
// in the manager: the entry it was stored under no longer matches. The manager's own id keeps one
// manager's answer from standing in for another's on the same port.
function lifecycleToken(manager) {
  if (!managerIds.has(manager)) managerIds.set(manager, nextManagerId++);
  return `${managerIds.get(manager)}:${Number(manager?._lifecycleGeneration) || 0}:${Number(manager?._process?.pid) || 0}`;
}

// Only a daemon Jenny started: its exit is seen through the token. An adopted or external one can die
// unseen, so its health is probed every turn.
function markOllamaLive(manager, now = monotonicNow()) {
  if (manager?._ownedProcess) liveness.set(ollamaOrigin(manager), { at: now, token: lifecycleToken(manager) });
}

function isOllamaLive(manager, now = monotonicNow()) {
  const entry = manager?._ownedProcess ? liveness.get(ollamaOrigin(manager)) : null;
  if (!entry) return false;
  if (now < entry.at || now - entry.at >= LIVENESS_TTL_MS || entry.token !== lifecycleToken(manager)) {
    liveness.delete(ollamaOrigin(manager));
    return false;
  }
  return true;
}

function invalidateOllamaLiveness(manager) {
  if (manager) liveness.delete(ollamaOrigin(manager));
}

function clearOllamaLivenessCache() {
  liveness.clear();
}

/** The chat preflight, skipped for 5 s after it answered healthy. `run` is the real preflight. */
async function withOllamaLivenessCache(service, engineType, run) {
  const manager = service?.ollamaManager;
  if (String(engineType || '').trim().toLowerCase() !== 'ollama' || !manager || !ownsEngineLifecycle(service)) {
    return run();
  }
  if (isOllamaLive(manager)) return true;
  const ready = await run();
  if (ready === true) markOllamaLive(manager);
  return ready;
}

async function probeRunning(manager) {
  if (typeof manager._isRunning !== 'function') return false;
  try { return (await manager._isRunning()) === true; } catch (_error) { return false; }
}

async function startFlight(service, manager, { reason, optional }) {
  if (isOllamaLive(manager)) return { started: false, external: !manager._ownedProcess, ready: true };
  if (await probeRunning(manager)) {
    markOllamaLive(manager);
    return { started: false, external: !manager._ownedProcess, ready: true };
  }
  const missing = optional ? notInstalled.get(manager) : null;
  if (missing && monotonicNow() < missing.until) return missing.result;
  service._emitServiceLog?.('INFO', 'ollama.on_demand_start', { reason: String(reason || '') });
  const result = await manager.start({ optional });
  if (result?.started === true || result?.external === true || result?.ready === true) markOllamaLive(manager);
  if (result?.failure?.reason === 'not_found') {
    notInstalled.set(manager, { until: monotonicNow() + NOT_INSTALLED_RECHECK_MS, result });
  } else {
    notInstalled.delete(manager);
  }
  return result;
}

/**
 * Makes sure Ollama's daemon is up before something that needs it. Single flight per manager; returns at
 * once when the manager already started it or something answers the port. Resolves the manager's own
 * start() result (a failed start is `{ failure }`, as at boot) and rejects when start() rejects, unless
 * `soft`: callers whose own failure path already covers a down daemon (a load, a pull, the tag list)
 * log it and carry on. `optional` marks a missing install as no fault (Settings opening, not a chat).
 */
function ensureOllamaStarted(service, { reason = '', optional = false, soft = false } = {}) {
  const manager = service?.ollamaManager;
  if (!manager || typeof manager.start !== 'function' || !ownsEngineLifecycle(service)
    || service._stopping || service._disposed) {
    return Promise.resolve(SKIPPED);
  }
  let flight = startFlights.get(manager);
  if (!flight) {
    flight = startFlight(service, manager, { reason, optional }).finally(() => {
      if (startFlights.get(manager) === flight) startFlights.delete(manager);
    });
    startFlights.set(manager, flight);
  }
  if (!soft) return flight;
  return flight.catch((error) => {
    service._emitServiceLog?.('WARN', 'ollama.on_demand_start_failed', {
      reason: String(reason || ''), message: String(error?.message || error).slice(0, 240),
    });
    return { started: false, external: false, failed: true };
  });
}

/**
 * The Settings > Models tag list. It never waits on a cold start: a down daemon is kicked in the
 * background and the list answers at once from the sidecar's own fallback (manifests, cached catalog).
 * `start: false` is the hidden library's own read at boot: nobody is looking, so it kicks nothing.
 */
function listOllamaTagsWithoutWaiting(service, { start = true } = {}) {
  if (start && !isOllamaLive(service?.ollamaManager)) {
    ensureOllamaStarted(service, { reason: 'settings_models', optional: true, soft: true }).catch(() => null);
  }
  return service.listModelsForEngine('ollama');
}

module.exports = {
  LIVENESS_TTL_MS,
  clearOllamaLivenessCache,
  ensureOllamaStarted,
  invalidateOllamaLiveness,
  isOllamaLive,
  listOllamaTagsWithoutWaiting,
  markOllamaLive,
  ollamaBootDecision,
  ollamaOrigin,
  withOllamaLivenessCache,
};
