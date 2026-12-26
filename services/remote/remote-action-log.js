'use strict';

// What phones with Full control did (row 277), newest first, for the owner to read in Settings > Remote Control.
// One line is a time, the phone's id and name, and a fixed action word: never a prompt, a path, a command or a key.
// Kept in one small file so a line written while the owner was away is still there after a restart. A file that
// cannot be read or written never stops a command: the lines then live in memory until Jenny closes.
const { FileJsonStore } = require('../backend/file-json-store');
const { REMOTE_LIMITS } = require('./remote-limits');

const SCHEMA_VERSION = 1;
const ENTRIES_MAX = 200;
// What the owner must still find after a phone has run every other command there is: these keep half of the log.
const KEPT = new Set(['full_control_on', 'full_control_off', 'check_passed', 'check_failed', 'full_auto_arm', 'terminal_open', 'pc_tools', 'run_mode_auto', 'always_allow']);
const ACTION_RE = /^[a-z][a-z_]{2,47}$/;
const DEVICE_ID_RE = /^rdev_[A-Za-z0-9]{16,32}$/;

function cleanEntry(entry) {
  if (!entry || typeof entry !== 'object' || !Number.isSafeInteger(entry.at) || entry.at <= 0) return null;
  if (!ACTION_RE.test(String(entry.action || '')) || !DEVICE_ID_RE.test(String(entry.device_id || ''))) return null;
  return {
    at: entry.at, action: entry.action, device_id: entry.device_id, label: String(entry.label || '').slice(0, REMOTE_LIMITS.DEVICE_LABEL_MAX),
  };
}

// Newest first, as they came: the oldest ordinary lines go before a kept one does. Of the kept ones the newest of each
// phone and action come first, then the second newest, so one phone repeating itself pushes out only its own (JB-580).
function trimmed(rows, max = ENTRIES_MAX) {
  if (rows.length <= max) return rows;
  const seen = new Map();
  const ranked = rows.filter((entry) => KEPT.has(entry.action)).map((entry) => {
    const key = `${entry.device_id} ${entry.action}`;
    seen.set(key, (seen.get(key) || 0) + 1);
    return { entry, rank: seen.get(key) };
  });
  const kept = new Set(ranked.sort((a, b) => a.rank - b.rank).slice(0, max / 2).map(({ entry }) => entry));
  let room = max - kept.size;
  return rows.filter((entry) => {
    if (kept.has(entry)) return true;
    room -= 1;
    return room >= 0;
  });
}

function createRemoteActionLog({ filePath = '', now = Date.now, log = () => {}, onChange = () => {} } = {}) {
  const store = filePath ? new FileJsonStore(filePath) : null;
  let entries = null;
  let writable = Boolean(store);

  function load() {
    if (entries) return entries;
    const read = store ? store.readWithStatus(null) : { value: null, missing: true };
    const stored = read.value;
    // A file that is there but could not be read, and a newer Jenny's file, are left alone.
    if (!stored && !read.missing && !read.corrupted) writable = false;
    if (Number(stored?.schema_version) > SCHEMA_VERSION) writable = false;
    const rows = stored?.schema_version === SCHEMA_VERSION && Array.isArray(stored.entries) ? stored.entries : [];
    entries = trimmed(rows.map(cleanEntry).filter(Boolean));
    return entries;
  }

  function record({ action, deviceId, label }) {
    const entry = cleanEntry({ at: now(), action, device_id: deviceId, label });
    if (!entry) return;
    entries = trimmed([entry, ...load()]);
    if (writable) {
      try { store.writeImmediate({ schema_version: SCHEMA_VERSION, entries }); } catch { log('WARN', 'remote.action_log_not_saved'); }
    }
    onChange();
  }

  return Object.freeze({ record, list: (limit = ENTRIES_MAX) => trimmed(load(), limit).map((entry) => ({ ...entry })) });
}

module.exports = { SCHEMA_VERSION, ENTRIES_MAX, createRemoteActionLog };
