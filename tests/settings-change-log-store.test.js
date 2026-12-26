'use strict';
// new-test-file: new module services/settings-change-log-store.js (row 202 S2 bounded log of recent Settings changes)

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  MAX_AGE_MS,
  MAX_ENTRIES,
  PRIMARY_KEY_TO_DESCRIPTOR_ID,
  SETTINGS_CHANGE_LOG_FILENAME,
  createSettingsChangeLogStore,
} = require('../services/settings-change-log-store');
const { LOGGED_SETTING_IDS } = require('../services/settings-change-log-ids');
const { PRIMARY_SETTINGS_ALLOWLIST } = require('../services/primary-settings-allowlist');
const { getSettingDescriptor, listSettingDescriptors } = require('../renderer/shell/renderer-settings-field-descriptors');
const { registerUiSettingsIpcHandlers } = require('../services/main/ipc-registration/app-shell-ipc');
const { getBridgeChannel } = require('../services/ipc-contract');

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-scl-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('every primary-settings allowlist key maps to a real Settings descriptor', () => {
  for (const entry of PRIMARY_SETTINGS_ALLOWLIST) {
    const id = PRIMARY_KEY_TO_DESCRIPTOR_ID[entry.id];
    assert.ok(id, `missing descriptor mapping for primary setting "${entry.id}"`);
    assert.ok(getSettingDescriptor(id), `mapped descriptor "${id}" does not exist for "${entry.id}"`);
  }
});

test('persists entries in settings-change-log.json beside shell-config.json, newest first', (t) => {
  const dir = makeTempDir(t);
  let clock = Date.parse('2026-12-17T10:00:00.000Z');
  const store = createSettingsChangeLogStore({ userDataPath: dir, now: () => clock });
  assert.equal(store.filePath, path.join(dir, SETTINGS_CHANGE_LOG_FILENAME));
  assert.equal(fs.existsSync(store.filePath), false, 'does not create a file before the first write');

  assert.deepEqual(store.record({ settingId: 'defaultRunModeSelect', before: 'ask', after: 'auto', who: 'you' }), { ok: true, recorded: 1 });
  clock += 60_000;
  assert.deepEqual(store.record({ settingId: 'appearancePaletteSelect', before: 'slate', after: 'obsidian', who: 'you' }), { ok: true, recorded: 1 });

  const reloaded = createSettingsChangeLogStore({ userDataPath: dir, now: () => clock });
  const listed = reloaded.list();
  assert.equal(listed.ok, true);
  assert.equal(listed.entries.length, 2);
  assert.equal(listed.entries[0].settingId, 'appearancePaletteSelect');
  assert.equal(listed.entries[0].before, 'slate');
  assert.equal(listed.entries[0].after, 'obsidian');
  assert.equal(listed.entries[1].settingId, 'defaultRunModeSelect');
});

test('enforces the 200-entry bound and 30-day age pruning', (t) => {
  const dir = makeTempDir(t);
  const base = Date.parse('2026-12-17T12:00:00.000Z');
  let clock = base;
  const store = createSettingsChangeLogStore({ userDataPath: dir, now: () => clock });

  // Older than 30 days is pruned.
  const staleAt = new Date(base - MAX_AGE_MS - 1000).toISOString();
  const freshAt = new Date(base - MAX_AGE_MS + 60_000).toISOString();
  store.record([
    { settingId: 'use24HourTime', before: false, after: true, who: 'you', at: staleAt },
    { settingId: 'use24HourTime', before: true, after: false, who: 'reset', at: freshAt },
  ]);
  assert.equal(store.list().entries.length, 1);
  assert.equal(store.list().entries[0].at, freshAt);

  // Over 200 entries keeps only the newest 200.
  for (let i = 0; i < MAX_ENTRIES + 25; i += 1) {
    clock += 1000;
    store.record({ settingId: 'autoApproveStreakCapInput', before: i, after: i + 1, who: 'you' });
  }
  const listed = store.list();
  assert.equal(listed.entries.length, MAX_ENTRIES);
  assert.equal(listed.entries[0].after, MAX_ENTRIES + 25);
  assert.equal(listed.entries[MAX_ENTRIES - 1].after, 26);
});

test('a damaged, truncated, or wrong-schema file reads as empty and recovers on write', (t) => {
  const dir = makeTempDir(t);
  const filePath = path.join(dir, SETTINGS_CHANGE_LOG_FILENAME);

  fs.writeFileSync(filePath, '{not valid json', 'utf8');
  const damaged = createSettingsChangeLogStore({ userDataPath: dir });
  assert.deepEqual(damaged.list(), { ok: true, entries: [] });

  fs.writeFileSync(filePath, JSON.stringify({ schema_version: 99, entries: [{ settingId: 'use24HourTime', before: false, after: true, who: 'you', at: new Date().toISOString() }] }), 'utf8');
  const wrongSchema = createSettingsChangeLogStore({ userDataPath: dir });
  assert.deepEqual(wrongSchema.list(), { ok: true, entries: [] });

  assert.deepEqual(wrongSchema.record({ settingId: 'use24HourTime', before: false, after: true, who: 'you' }), { ok: true, recorded: 1 });
  assert.equal(wrongSchema.list().entries.length, 1);
});

test('ignores no-ops, invalid who values, invalid setting IDs, and non-scalar values', (t) => {
  const dir = makeTempDir(t);
  const store = createSettingsChangeLogStore({ userDataPath: dir });
  assert.equal(store.record({ settingId: 'use24HourTime', before: true, after: true, who: 'you' }).recorded, 0);
  assert.equal(store.record({ settingId: 'use24HourTime', before: false, after: true, who: 'alien' }).recorded, 0);
  assert.equal(store.record({ settingId: 'bad id!', before: false, after: true, who: 'you' }).recorded, 0);
  assert.equal(store.record({ settingId: 'use24HourTime', before: { nested: 1 }, after: true, who: 'you' }).recorded, 0);
  assert.deepEqual(store.list().entries, []);
});

test('merges Jenny setting_changed and setting_undone from primaryChat.history, and Clear hides earlier entries without touching primary history', (t) => {
  const dir = makeTempDir(t);
  let clock = Date.parse('2026-12-17T14:00:00.000Z');
  const primaryHistory = [
    {
      kind: 'setting_changed',
      at: '2026-12-17T13:30:00.000Z',
      change_id: 'sc_0123456789abcdef',
      changes: [{ key: 'default_run_mode', before: 'ask', after: 'plan' }],
    },
    {
      kind: 'setting_undone',
      at: '2026-12-17T13:45:00.000Z',
      change_id: 'sc_0123456789abcdef',
    },
  ];
  const store = createSettingsChangeLogStore({
    userDataPath: dir,
    getPrimaryHistory: () => primaryHistory,
    now: () => clock,
  });
  store.record({ settingId: 'appearancePaletteSelect', before: 'slate', after: 'obsidian', who: 'you' });

  const beforeClear = store.list().entries;
  assert.equal(beforeClear.length, 3);
  assert.equal(beforeClear[0].settingId, 'appearancePaletteSelect');
  assert.equal(beforeClear[0].who, 'you');
  assert.equal(beforeClear[1].settingId, 'defaultRunModeSelect');
  assert.equal(beforeClear[1].who, 'put_back');
  assert.equal(beforeClear[1].before, 'plan');
  assert.equal(beforeClear[1].after, 'ask');
  assert.equal(beforeClear[2].settingId, 'defaultRunModeSelect');
  assert.equal(beforeClear[2].who, 'jenny');

  clock = Date.parse('2026-12-17T14:05:00.000Z');
  assert.deepEqual(store.clear(), { ok: true });
  assert.deepEqual(store.list().entries, [], 'Clear hides prior stored and Jenny entries');
  assert.equal(primaryHistory.length, 2, 'primaryChat.history is never mutated by Clear');

  // A new Jenny change after Clear appears.
  primaryHistory.push({
    kind: 'setting_changed',
    at: '2026-12-17T14:10:00.000Z',
    change_id: 'sc_fedcba9876543210',
    changes: [{ key: 'time_format_24h', before: false, after: true }],
  });
  clock = Date.parse('2026-12-17T14:11:00.000Z');
  const afterNewJenny = store.list().entries;
  assert.equal(afterNewJenny.length, 1);
  assert.equal(afterNewJenny[0].settingId, 'use24HourTime');
  assert.equal(afterNewJenny[0].who, 'jenny');
});

test('registerUiSettingsIpcHandlers exposes settingsChangeLog list, record, and clear over IPC', async (t) => {
  const dir = makeTempDir(t);
  const handlers = new Map();
  const ipcMainLike = { handle: (channel, fn) => handlers.set(channel, fn) };
  const fakeConfig = {
    store: { filePath: path.join(dir, 'shell-config.json') },
    getState: () => ({ primaryChat: { history: [] } }),
    getChatUiState: () => ({}),
    updateChatUiSettings: () => ({}),
    getWindowUiState: () => ({}),
    updateWindowUiSettings: () => ({}),
  };
  registerUiSettingsIpcHandlers(ipcMainLike, { ipcAuthorization: { authorize: () => true }, shellConfigService: fakeConfig });

  const listHandler = handlers.get(getBridgeChannel('settingsChangeLog.list', 'invoke'));
  const recordHandler = handlers.get(getBridgeChannel('settingsChangeLog.record', 'invoke'));
  const clearHandler = handlers.get(getBridgeChannel('settingsChangeLog.clear', 'invoke'));
  assert.ok(listHandler && recordHandler && clearHandler);

  assert.deepEqual(await listHandler({}), { ok: true, entries: [] });
  assert.equal((await recordHandler({}, { settingId: 'use24HourTime', before: false, after: true, who: 'you' })).recorded, 1);
  assert.equal((await listHandler({})).entries.length, 1);
  assert.deepEqual(await clearHandler({}), { ok: true });
  assert.deepEqual(await listHandler({}), { ok: true, entries: [] });
});

test('persist failure leaves in-memory state unchanged on record and clear, and oversized strings mark truncated', (t) => {
  const dir = makeTempDir(t);
  let failWrite = false;
  let saved = null;
  const fakeStore = {
    filePath: path.join(dir, SETTINGS_CHANGE_LOG_FILENAME),
    readWithStatus: () => (saved ? { value: saved, missing: false, corrupted: false, unreadable: false } : { value: null, missing: true, corrupted: false, unreadable: false }),
    write: (value) => {
      if (failWrite) throw new Error('disk_full');
      saved = JSON.parse(JSON.stringify(value));
    },
  };
  const store = createSettingsChangeLogStore({ store: fakeStore });
  assert.equal(store.record({ settingId: 'use24HourTime', before: false, after: true, who: 'you' }).ok, true);
  assert.equal(store.list().entries.length, 1);

  failWrite = true;
  assert.equal(store.record({ settingId: 'defaultRunModeSelect', before: 'ask', after: 'auto', who: 'you' }).ok, false);
  assert.equal(store.list().entries.length, 1, 'failed record does not mutate in-memory entries');
  assert.equal(store.clear().ok, false);
  assert.equal(store.list().entries.length, 1, 'failed clear does not wipe in-memory entries');

  failWrite = false;
  const huge = 'x'.repeat(25000);
  assert.equal(store.record({ settingId: 'compactionPromptField', before: huge, after: '', who: 'you' }).ok, true);
  assert.equal(store.list().entries[0].truncated, true);
});

test('JB-333: a write failure answers with a code, and only a known setting is written', () => {
  let code = 'EACCES';
  const store = { filePath: 'x', readWithStatus: () => ({ missing: true }), write: () => { throw Object.assign(new Error("EACCES: open 'C:\\Users\\someone\\log.json'"), code ? { code } : {}); } };
  const log = createSettingsChangeLogStore({ store });
  const change = (settingId) => ({ settingId, before: 'a', after: 'b', who: 'you' });
  assert.equal(log.record([change('uiLanguageSelect')]).reason, 'EACCES');
  assert.equal(log.clear().reason, 'EACCES');
  code = '';
  assert.equal(log.record([change('uiLanguageSelect')]).reason, 'write_failed');
  for (const id of ['webSearchApiKeyField', 'accessTokenField', 'clientSecret', 'proxyPassword', 'signingKeyField', 'someToggle']) assert.deepEqual(log.record([change(id)]), { ok: true, recorded: 0 }, id);
  // A new setting is added to the list on purpose, after checking that its value may stand in a plain file.
  assert.deepEqual([...LOGGED_SETTING_IDS].sort(), listSettingDescriptors().map((d) => d.id).sort());
});
