'use strict';

/* services/settings-change-log-store.js - Bounded log of recent Settings changes (row 202 S2).
 *
 * Stored in `settings-change-log.json` right beside `shell-config.json` (no config version bump,
 * excluded from data export). Keeps the last 200 changes or 30 days, whichever is smaller.
 * Jenny's own settings card changes are already recorded in `primaryChat.history` as
 * `setting_changed` / `setting_undone`; `list()` reads and merges those instead of writing twice.
 * A damaged or unreadable file reads as empty. Never stores secrets (only scalar values of
 * registered Settings descriptors).
 */

const crypto = require('node:crypto');
const path = require('node:path');
const { FileJsonStore } = require('./backend/file-json-store');
const { LOGGED_SETTING_IDS } = require('./settings-change-log-ids');

const SETTINGS_CHANGE_LOG_FILENAME = 'settings-change-log.json';
const SETTINGS_CHANGE_LOG_SCHEMA_VERSION = 1;
const MAX_ENTRIES = 200;
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_ENTRY_ID_CHARS = 96;
const MAX_STRING_VALUE_CHARS = 20000;
const ENTRY_ID_RE = /^[A-Za-z0-9._:-]+$/;
const VALID_WHO = Object.freeze(['you', 'jenny', 'reset', 'put_back']);
const VALID_WHO_SET = new Set(VALID_WHO);

// Exact mapping from primary-settings-allowlist.js keys to renderer-settings-field-descriptors.js IDs.
// Verified by tests/settings-change-log-store.test.js against both registries.
const PRIMARY_KEY_TO_DESCRIPTOR_ID = Object.freeze({
  time_format_24h: 'use24HourTime',
  ui_language: 'uiLanguageSelect',
  default_run_mode: 'defaultRunModeSelect',
  transcript_view_default: 'transcriptViewDefaultSelect',
  app_zoom_percent: 'appearanceAppZoomSelect',
  palette: 'appearancePaletteSelect',
  typography: 'appearanceTypographySelect',
  font_scale: 'appearanceFontScaleSelect',
  chat_width: 'appearanceChatWidthSelect',
  notifications_enabled: 'notificationsEnabledToggle',
  notifications_sound: 'notificationsSoundToggle',
  notifications_only_when_unfocused: 'notificationsBackgroundOnlyToggle',
  notifications_category_replies: 'notificationsCategoryRepliesToggle',
  notifications_category_failures: 'notificationsCategoryFailuresToggle',
  notifications_category_permissions: 'notificationsCategoryPermissionsToggle',
  notifications_category_questions: 'notificationsCategoryQuestionsToggle',
  notifications_category_reminders: 'notificationsCategoryRemindersToggle',
  memory_take_notes: 'memoryTakeNotes',
  memory_ask_before_saving: 'memoryAskBeforeSaving',
  memory_pause_saving: 'memoryPauseSaving',
  memory_use_in_chats: 'memoryUseInChats',
  editor_font_size: 'editorFontSizeSelect',
  editor_tab_size: 'editorTabSizeSelect',
  editor_auto_save: 'editorAutoSaveModeSelect',
});

function parseIsoMs(value) {
  if (typeof value !== 'string' || value.length < 10 || value.length > 64) return NaN;
  return Date.parse(value);
}

function normalizeScalar(value) {
  if (value === null || typeof value === 'boolean') return { ok: true, value, truncated: false };
  if (typeof value === 'number' && Number.isFinite(value)) return { ok: true, value, truncated: false };
  if (typeof value === 'string') {
    const truncated = value.length > MAX_STRING_VALUE_CHARS;
    return { ok: true, value: truncated ? value.slice(0, MAX_STRING_VALUE_CHARS) : value, truncated };
  }
  return { ok: false, value: undefined, truncated: false };
}

function normalizeEntry(raw, fallbackIso, makeId) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const settingId = typeof raw.settingId === 'string' ? raw.settingId.trim() : '';
  if (!LOGGED_SETTING_IDS.has(settingId)) return null;
  const who = typeof raw.who === 'string' ? raw.who.trim() : '';
  if (!VALID_WHO_SET.has(who)) return null;
  const before = normalizeScalar(raw.before);
  const after = normalizeScalar(raw.after);
  if (!before.ok || !after.ok || before.value === after.value) return null;
  const atMs = parseIsoMs(raw.at);
  const at = Number.isFinite(atMs) ? new Date(atMs).toISOString() : fallbackIso;
  if (!Number.isFinite(parseIsoMs(at))) return null;
  const rawId = typeof raw.id === 'string' ? raw.id.trim() : '';
  const id = rawId && rawId.length <= MAX_ENTRY_ID_CHARS && ENTRY_ID_RE.test(rawId) ? rawId : makeId();
  const truncated = raw.truncated === true || before.truncated || after.truncated;
  return truncated
    ? { id, at, settingId, before: before.value, after: after.value, who, truncated: true }
    : { id, at, settingId, before: before.value, after: after.value, who };
}

function pruneAndBound(entries, cutoffMs) {
  const kept = entries.filter((entry) => {
    const ms = parseIsoMs(entry.at);
    return Number.isFinite(ms) && ms >= cutoffMs;
  });
  kept.sort((a, b) => parseIsoMs(b.at) - parseIsoMs(a.at));
  return kept.slice(0, MAX_ENTRIES);
}

function projectPrimaryHistory(history, cutoffMs, clearedBeforeMs) {
  if (!Array.isArray(history) || !history.length) return [];
  const byChangeId = new Map();
  for (const row of history) {
    if (row && row.kind === 'setting_changed' && typeof row.change_id === 'string' && Array.isArray(row.changes)) {
      byChangeId.set(row.change_id, row);
    }
  }
  const out = [];
  for (const row of history) {
    if (!row || typeof row !== 'object') continue;
    const atMs = parseIsoMs(row.at);
    if (!Number.isFinite(atMs) || atMs < cutoffMs) continue;
    if (Number.isFinite(clearedBeforeMs) && atMs <= clearedBeforeMs) continue;
    const at = new Date(atMs).toISOString();
    if (row.kind === 'setting_changed' && typeof row.change_id === 'string' && Array.isArray(row.changes)) {
      for (const item of row.changes) {
        const settingId = item && Object.hasOwn(PRIMARY_KEY_TO_DESCRIPTOR_ID, item.key) ? PRIMARY_KEY_TO_DESCRIPTOR_ID[item.key] : '';
        if (!settingId) continue;
        const normalized = normalizeEntry(
          { id: `jenny:${row.change_id}:${item.key}`, at, settingId, before: item.before, after: item.after, who: 'jenny' },
          at,
          () => `jenny:${row.change_id}:${item.key}`
        );
        if (normalized) out.push(normalized);
      }
    } else if (row.kind === 'setting_undone' && typeof row.change_id === 'string') {
      const origin = byChangeId.get(row.change_id);
      if (!origin) continue;
      for (const item of origin.changes) {
        const settingId = item && Object.hasOwn(PRIMARY_KEY_TO_DESCRIPTOR_ID, item.key) ? PRIMARY_KEY_TO_DESCRIPTOR_ID[item.key] : '';
        if (!settingId) continue;
        const normalized = normalizeEntry(
          { id: `jenny-undo:${row.change_id}:${item.key}`, at, settingId, before: item.after, after: item.before, who: 'put_back' },
          at,
          () => `jenny-undo:${row.change_id}:${item.key}`
        );
        if (normalized) out.push(normalized);
      }
    }
  }
  return out;
}

// A code only: a write error's message names the profile folder.
const writeFailure = (error) => (/^[A-Z][A-Z0-9_]{1,39}$/.test(String(error?.code || '')) ? error.code : 'write_failed');

function createSettingsChangeLogStore({
  userDataPath,
  getPrimaryHistory = () => [],
  now = () => Date.now(),
  logger = null,
  createId = () => `scl_${crypto.randomBytes(8).toString('hex')}`,
  store = null,
} = {}) {
  if (!store && !String(userDataPath || '').trim()) {
    throw new TypeError('createSettingsChangeLogStore requires userDataPath.');
  }
  const filePath = store ? store.filePath : path.join(path.resolve(userDataPath), SETTINGS_CHANGE_LOG_FILENAME);
  const jsonStore = store || new FileJsonStore(filePath, { logger, compact: true });
  let loaded = false;
  let clearedBefore = null;
  let storedEntries = [];

  function ensureLoaded() {
    if (loaded) return true;
    const state = jsonStore.readWithStatus(null);
    if (state.unreadable) {
      // Transient read failure (e.g. lock): do not latch loaded or overwrite the file.
      return false;
    }
    loaded = true;
    if (state.missing || state.corrupted || !state.value || typeof state.value !== 'object' || Array.isArray(state.value)) {
      clearedBefore = null;
      storedEntries = [];
      return true;
    }
    const raw = state.value;
    if (raw.schema_version !== SETTINGS_CHANGE_LOG_SCHEMA_VERSION) {
      clearedBefore = null;
      storedEntries = [];
      return true;
    }
    const cbMs = parseIsoMs(raw.clearedBefore);
    clearedBefore = Number.isFinite(cbMs) ? new Date(cbMs).toISOString() : null;
    const list = Array.isArray(raw.entries) ? raw.entries : [];
    const parsed = [];
    for (const item of list) {
      const normalized = normalizeEntry(item, '', createId);
      if (normalized) parsed.push(normalized);
    }
    storedEntries = pruneAndBound(parsed, now() - MAX_AGE_MS);
    return true;
  }

  function persistSnapshot(nextEntries, nextClearedBefore) {
    jsonStore.write({
      schema_version: SETTINGS_CHANGE_LOG_SCHEMA_VERSION,
      clearedBefore: nextClearedBefore,
      entries: nextEntries,
    });
  }

  function list() {
    const ready = ensureLoaded();
    const cutoffMs = now() - MAX_AGE_MS;
    const clearedMs = ready && clearedBefore ? parseIsoMs(clearedBefore) : NaN;
    let primaryHistory;
    try { primaryHistory = getPrimaryHistory() || []; } catch (_error) { primaryHistory = []; }
    const primary = projectPrimaryHistory(primaryHistory, cutoffMs, clearedMs);
    const merged = pruneAndBound((ready ? storedEntries : []).concat(primary), cutoffMs);
    return { ok: true, entries: merged };
  }

  function record(input) {
    if (!ensureLoaded()) return { ok: false, recorded: 0, reason: 'store_unreadable' };
    const items = Array.isArray(input) ? input.slice(0, MAX_ENTRIES) : (input ? [input] : []);
    if (!items.length) return { ok: true, recorded: 0 };
    const nowIso = new Date(now()).toISOString();
    const accepted = [];
    for (const item of items) {
      const normalized = normalizeEntry(item, nowIso, createId);
      if (normalized) accepted.push(normalized);
    }
    if (!accepted.length) return { ok: true, recorded: 0 };
    // Newest entries first; for a batch sharing the same timestamp, later items sit on top.
    const nextEntries = pruneAndBound(accepted.reverse().concat(storedEntries), now() - MAX_AGE_MS);
    try {
      persistSnapshot(nextEntries, clearedBefore);
      storedEntries = nextEntries;
      return { ok: true, recorded: accepted.length };
    } catch (error) {
      return { ok: false, recorded: 0, reason: writeFailure(error) };
    }
  }

  function clear() {
    ensureLoaded();
    const nextClearedBefore = new Date(now()).toISOString();
    try {
      persistSnapshot([], nextClearedBefore);
      loaded = true;
      storedEntries = [];
      clearedBefore = nextClearedBefore;
      return { ok: true };
    } catch (error) {
      return { ok: false, reason: writeFailure(error) };
    }
  }

  return { filePath, list, record, clear };
}

module.exports = {
  MAX_AGE_MS,
  MAX_ENTRIES,
  PRIMARY_KEY_TO_DESCRIPTOR_ID,
  SETTINGS_CHANGE_LOG_FILENAME,
  SETTINGS_CHANGE_LOG_SCHEMA_VERSION,
  VALID_WHO,
  createSettingsChangeLogStore,
};
