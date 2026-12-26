'use strict';

/* services/backend/llama-server-fit-cache.js - remembered llama-server memory plans.
 *
 * Every managed llama-server launch used to run the build's `llama-fit-params`
 * (a cold CUDA process, 0.7-0.8 s on the RTX 5090) even when the identical
 * model reloaded. The plan depends only on the files, the requested context,
 * the arguments the tool sees and the card's total VRAM, so it is kept (owner
 * decision D5): the key hashes all of those, and an entry is also guarded by a
 * free-VRAM floor, the least free memory under which the plan is known to have
 * fit. Tighter pressure than that re-plans live. The launch invalidates an entry
 * whose plan then fails with an out-of-memory startup and retries once live
 * (services/main/llama-server-launch-plan.js).
 *
 * `<userData>/llama-server-fit-cache.json`: { version: 1, entries: [...] },
 * at most MAX_ENTRIES, least recently used evicted first (the list is kept
 * oldest first), written through FileJsonStore. The file holds a hash of the
 * key, never a path. It is read once, lazily; a corrupt file, an unknown
 * version or a failed write degrades to an empty or memory-only cache and
 * never throws into a launch.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { FileJsonStore } = require('./file-json-store');
const { draftModelPath } = require('./llama-server-memory-fit');
const { TOLERANCE_MB } = require('./vram-load-preflight');

const CACHE_VERSION = 1;
// Bump when planLaunchMemory's margin/context math changes so old disk entries miss cleanly.
const PLAN_FORMULA_VERSION = 3;
const MAX_ENTRIES = 32;
const CACHE_FILENAME = 'llama-server-fit-cache.json';
const MAX_ARG_COUNT = 64;
const MAX_MB = 16_777_216;
const KEY_PATTERN = /^[0-9a-f]{64}$/;

function emptyState() {
  return { version: CACHE_VERSION, entries: [] };
}

function boundedMb(value) {
  return Number.isFinite(value) && value >= 0 && value <= MAX_MB;
}

function stringList(value) {
  return Array.isArray(value) && value.length <= MAX_ARG_COUNT && value.every((item) => typeof item === 'string');
}

// The file is read back into a server's argv, so a stored plan may carry only what the planner
// writes (llama-server-memory-fit.js): these flags, each with one short plain value.
const PLAN_FLAGS = new Set(['-np', '-ctk', '-ctv', '-ngl', '--fit-target']);
const PLAN_VALUE = /^[A-Za-z0-9_]{1,16}$/;
function plannerArgs(value) {
  if (!Array.isArray(value) || value.length > MAX_ARG_COUNT || value.length % 2 !== 0) return false;
  return value.every((item, index) => typeof item === 'string'
    && (index % 2 === 0 ? PLAN_FLAGS.has(item) : PLAN_VALUE.test(item)));
}

// A stored plan as the exact shape planLaunchMemory returns, or null.
function validPlan(plan) {
  if (!plan || typeof plan !== 'object') return null;
  const nullableNumber = (value) => value === null || (Number.isFinite(value) && value >= -1 && value <= MAX_MB * 1024);
  if (!Number.isInteger(plan.contextSize) || plan.contextSize <= 0 || !plannerArgs(plan.extraArgs)
    || typeof plan.reason !== 'string' || plan.reason.length > 40
    || !nullableNumber(plan.fittedContext) || !nullableNumber(plan.gpuLayers) || !nullableNumber(plan.marginMb)) {
    return null;
  }
  return {
    contextSize: plan.contextSize,
    extraArgs: [...plan.extraArgs],
    reason: plan.reason,
    fittedContext: plan.fittedContext,
    gpuLayers: plan.gpuLayers,
    marginMb: plan.marginMb,
  };
}

function validEntry(entry) {
  if (!entry || typeof entry !== 'object' || typeof entry.key !== 'string' || !KEY_PATTERN.test(entry.key)
    || !boundedMb(entry.minFreeVramMb)) {
    return null;
  }
  const plan = validPlan(entry.plan);
  return plan ? { key: entry.key, minFreeVramMb: entry.minFreeVramMb, plan } : null;
}

// Only a plan that fits whole is kept. A reduced context or a spill was shaped by what else held
// the card that day and would be served again on an empty card; the fallbacks (tool missing,
// unparsed, failed or aborted run) are cheap or transient. All of those are planned live.
function isCacheablePlan(plan) {
  return Boolean(plan) && plan.reason === 'fits';
}

// `filePath` (or `userDataPath`: the folder the file lives in) is a string or a thunk, asked when the file is first
// needed, so the cache can be built before the app is ready.
function createLlamaServerFitCache({
  filePath = '',
  userDataPath = '',
  logger = null,
  statImpl = fs.promises.stat,
  store = null,
  maxEntries = MAX_ENTRIES,
  toleranceMb = TOLERANCE_MB,
} = {}) {
  let backing = store;
  let backingResolved = Boolean(store);
  let entries = null; // oldest first
  let persistFailed = false;

  function log(event, error) {
    try {
      logger?.('WARN', event, { code: String(error?.code || 'error') });
    } catch (_error) { /* logging never throws */ }
  }

  function getBacking() {
    if (backingResolved) return backing;
    backingResolved = true;
    try {
      const ask = (source) => (typeof source === 'function' ? source() : source);
      const dir = String(ask(userDataPath) || '');
      const file = String(ask(filePath) || '') || (dir ? path.join(dir, CACHE_FILENAME) : '');
      backing = file ? new FileJsonStore(file, { logger, compact: true }) : null;
    } catch (error) {
      log('llama.server.fit_cache_read_failed', error);
    }
    return backing;
  }

  function load() {
    if (entries) return entries;
    entries = [];
    if (!getBacking()) return entries;
    try {
      const { value } = backing.readWithStatus(emptyState());
      if (value && value.version === CACHE_VERSION && Array.isArray(value.entries)) {
        const seen = new Set();
        for (const raw of value.entries.slice(-maxEntries)) {
          const entry = validEntry(raw);
          if (entry && !seen.has(entry.key)) {
            seen.add(entry.key);
            entries.push(entry);
          }
        }
      }
    } catch (error) {
      log('llama.server.fit_cache_read_failed', error);
    }
    return entries;
  }

  function persist() {
    if (persistFailed || !getBacking()) return;
    try {
      backing.write({ version: CACHE_VERSION, entries });
    } catch (error) {
      // Memory-only from here on: one failed write is not retried every launch.
      persistFailed = true;
      log('llama.server.fit_cache_write_failed', error);
    }
  }

  async function statParts(files) {
    const parts = [];
    for (const file of files) {
      if (!file) {
        parts.push(['', 0, 0]);
        continue;
      }
      const stat = await statImpl(file);
      if (!Number.isFinite(stat?.size) || !Number.isFinite(stat?.mtimeMs)) throw new Error('unstattable');
      parts.push([file, stat.size, stat.mtimeMs]);
    }
    return parts;
  }

  return {
    // The key for one launch, or '' when no cache may be used: a model or
    // binary that cannot be stat-ed, or no total-VRAM reading.
    async keyFor({
      modelPath = '', projectorPath = '', binaryPath = '', requestedContext, args = [], accelArgs = [], headroomMb = 0,
      totalVramMb, slots = 1, kvCacheType = 'q8_0', skipFitCap = false,
    } = {}) {
      try {
        if (!modelPath || !binaryPath || !Number.isFinite(totalVramMb) || totalVramMb <= 0
          || !Number.isFinite(requestedContext) || !stringList(args) || !stringList(accelArgs)) {
          return '';
        }
        const files = await statParts([modelPath, projectorPath, binaryPath, draftModelPath(args, binaryPath)]);
        const normalizedSlots = Number.isInteger(slots) && slots >= 1 ? slots : 1;
        const normalizedKv = typeof kvCacheType === 'string' && kvCacheType.trim() ? kvCacheType.trim().toLowerCase() : 'q8_0';
        return crypto.createHash('sha256').update(JSON.stringify([
          PLAN_FORMULA_VERSION, files, requestedContext, args, accelArgs, Number(headroomMb) || 0, totalVramMb,
          normalizedSlots, normalizedKv, skipFitCap === true,
        ])).digest('hex');
      } catch (_error) {
        return '';
      }
    },

    // The plan, only while the card has at least the free VRAM the plan was made under.
    get(key, { freeVramMb } = {}) {
      try {
        if (!KEY_PATTERN.test(String(key)) || !Number.isFinite(freeVramMb)) return null;
        const list = load();
        const index = list.findIndex((entry) => entry.key === key);
        if (index < 0 || freeVramMb < list[index].minFreeVramMb) return null;
        const [entry] = list.splice(index, 1);
        list.push(entry); // most recently used last; persisted with the next set
        return validPlan(entry.plan);
      } catch (_error) {
        return null;
      }
    },

    // Keeps `plan` (exactly what planLaunchMemory returned) for this key. Returns whether it was kept.
    set(key, plan, { freeVramMb } = {}) {
      try {
        const kept = validPlan(plan);
        if (!KEY_PATTERN.test(String(key)) || !kept || !isCacheablePlan(plan) || !Number.isFinite(freeVramMb)) return false;
        const list = load();
        const index = list.findIndex((entry) => entry.key === key);
        if (index >= 0) list.splice(index, 1);
        list.push({ key, minFreeVramMb: Math.max(0, Math.min(MAX_MB, Math.floor(freeVramMb - toleranceMb))), plan: kept });
        while (list.length > maxEntries) list.shift();
        persist();
        return true;
      } catch (_error) {
        return false;
      }
    },

    invalidate(key) {
      try {
        const list = load();
        const index = list.findIndex((entry) => entry.key === key);
        if (index < 0) return false;
        list.splice(index, 1);
        persist();
        return true;
      } catch (_error) {
        return false;
      }
    },

    size() {
      return load().length;
    },
  };
}

module.exports = {
  CACHE_FILENAME,
  CACHE_VERSION,
  MAX_ENTRIES,
  createLlamaServerFitCache,
  isCacheablePlan,
};
