'use strict';

// A managed GPU server is about to take the card, and the chat engine is not
// Ollama (or holds no model), so the usual "evict the previous model" step has
// nothing to name. A runner can still be resident in the Ollama daemon Jenny
// started: left by a failed unload, an earlier Ollama > cloud > managed switch,
// or an auxiliary job. Those are evicted here, straight over loopback, so the
// launch never shares the GPU with them.
//
// Only Jenny's own daemon: a user's separately running Ollama is theirs. Never
// starts the daemon (a port that does not answer has nothing resident). Best
// effort: the launch's own VRAM check still refuses a card that stayed full.

const { ollamaOrigin } = require('./ollama-lazy-start');

const PS_TIMEOUT_MS = 1500;
const EVICT_TIMEOUT_MS = 4000;
const MAX_EVICTIONS = 8;

async function evictStrayOllamaResidents(service, { fetchImpl = globalThis.fetch } = {}) {
  const manager = service?.ollamaManager;
  if (!manager || !manager._ownedProcess || typeof fetchImpl !== 'function') return 0;
  let names;
  try {
    const response = await fetchImpl(`${ollamaOrigin(manager)}/api/ps`, { signal: AbortSignal.timeout(PS_TIMEOUT_MS) });
    const payload = response.ok ? await response.json() : null;
    names = (Array.isArray(payload?.models) ? payload.models : [])
      .map((entry) => String(entry?.name || entry?.model || '').trim())
      .filter(Boolean)
      .slice(0, MAX_EVICTIONS);
  } catch (_error) {
    return 0;
  }
  const results = await Promise.all(names.map(async (name) => {
    try {
      const response = await fetchImpl(`${ollamaOrigin(manager)}/api/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: name, keep_alive: 0 }),
        signal: AbortSignal.timeout(EVICT_TIMEOUT_MS),
      });
      return response.ok === true;
    } catch (_error) {
      return false; // the launch's VRAM check is the backstop
    }
  }));
  const evicted = results.filter(Boolean).length;
  if (names.length > 0) {
    service._emitServiceLog?.(evicted === names.length ? 'INFO' : 'WARN', 'backend.engine_switch_stray_ollama_evicted', {
      resident: names.length, evicted,
    });
  }
  return evicted;
}

module.exports = {
  evictStrayOllamaResidents,
};
