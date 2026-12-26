'use strict';

/* services/session-runtime/wake-budget.js - row 257 1E: how many times helper reports have woken their
 * parent chat, per root run, kept across restarts so a run's helpers cannot keep waking a chat.
 *
 * One small atomic JSON file in the runtime directory: { schema_version: 1, roots: { id: { wakes, updated_at } } }.
 * Read once, lazily. Every problem (a missing, corrupt or newer file, a failed write) degrades to the
 * in-memory count: nothing here throws. Without an IO the store is memory only. Logs carry reasons only.
 */

const path = require('node:path');

const SCHEMA_VERSION = 1;
const FILE_NAME = 'wake-budget.json';
const MAX_FILE_BYTES = 262144;
const ROOT_ID_PATTERN = /^[A-Za-z0-9_.:-]+$/;
const MAX_ROOT_ID_LENGTH = 128;
const MAX_WAKES = 1000000;

const validRootId = (id) => typeof id === 'string' && id.length > 0 && id.length <= MAX_ROOT_ID_LENGTH && ROOT_ID_PATTERN.test(id);

function loadRoots(document) {
  if (!document || typeof document !== 'object' || document.schema_version !== SCHEMA_VERSION
    || !document.roots || typeof document.roots !== 'object' || Array.isArray(document.roots)) return null;
  const roots = new Map();
  for (const [id, entry] of Object.entries(document.roots)) {
    if (!validRootId(id) || !entry || typeof entry !== 'object') continue;
    const { wakes, updated_at: updatedAt } = entry;
    if (!Number.isSafeInteger(wakes) || wakes < 0 || wakes > MAX_WAKES) continue;
    roots.set(id, { wakes, updated_at: typeof updatedAt === 'string' ? updatedAt.slice(0, 40) : '' });
  }
  return roots;
}

function createWakeBudgetStore({
  io = null, root = '', now = () => Date.now(), log = () => {}, maxRoots = 1024, limit = 12,
} = {}) {
  const file = io && typeof root === 'string' && root ? path.join(root, FILE_NAME) : '';
  let roots = null; // id -> { wakes, updated_at }; loaded on first use
  let unreadableLogged = false;
  let readOnly = false; // a newer build's file: counted in memory, never overwritten

  const note = (level, event, details) => { try { log(level, event, details); } catch { /* logging never breaks a wake */ } };

  function load() {
    if (roots) return roots;
    roots = new Map();
    if (!file) return roots;
    let read;
    try { read = io.readJson(file, { maxBytes: MAX_FILE_BYTES }); } catch { read = { status: 'corrupt' }; }
    const loaded = read?.status === 'ok' ? loadRoots(read.value) : null;
    const newer = read?.status === 'ok' && Number.isSafeInteger(read.value?.schema_version) && read.value.schema_version > SCHEMA_VERSION;
    if (newer) readOnly = true;
    if (loaded) roots = loaded;
    else if (read?.status !== 'missing' && !unreadableLogged) {
      unreadableLogged = true;
      note('WARN', 'chat_messaging.wake_budget_unreadable', { reason: read?.status === 'ok' ? 'schema' : 'corrupt' });
    }
    return roots;
  }

  const stamp = () => { try { return new Date(Number(now())).toISOString(); } catch { return new Date().toISOString(); } };

  function trim() {
    if (roots.size <= maxRoots) return;
    // Oldest updated_at first; the sort is stable, so equal stamps drop in insertion order.
    const oldestFirst = [...roots.entries()].sort((a, b) => (a[1].updated_at < b[1].updated_at ? -1 : (a[1].updated_at > b[1].updated_at ? 1 : 0)));
    for (const [id] of oldestFirst.slice(0, roots.size - maxRoots)) roots.delete(id);
  }

  function persist() {
    if (!file || readOnly) return;
    try {
      io.writeJsonAtomic(file, { schema_version: SCHEMA_VERSION, roots: Object.fromEntries(roots) });
    } catch (error) {
      note('WARN', 'chat_messaging.wake_budget_persist_failed', { reason: String(error?.code || 'write_failed').slice(0, 60) });
    }
  }

  const count = (id) => (validRootId(id) ? load().get(id)?.wakes || 0 : 0);

  function charge(id, by = 1) {
    if (!validRootId(id) || !Number.isSafeInteger(by) || by < 1) return;
    const map = load();
    const wakes = Math.min((map.get(id)?.wakes || 0) + by, MAX_WAKES);
    map.delete(id); // the freshest root is last, so a tie never drops it first
    map.set(id, { wakes, updated_at: stamp() });
    trim();
    persist();
  }

  // The counts so far, for handing over to another store.
  const entries = () => [...load().entries()].map(([id, entry]) => [id, entry.wakes]);

  return { count, exhausted: (id) => count(id) >= limit, charge, entries };
}

module.exports = { createWakeBudgetStore };
