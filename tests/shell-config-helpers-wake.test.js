'use strict';

// new-test-file: tests/shell-config-service.test.js is at its size ceiling (check_file_size.py).
// Row 257 1E: "Wake Jenny when helpers finish" saves through updateChatUiSettings and survives a reload.

const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');

const { ShellConfigService } = require('../services/shell-config-service');
const { cleanupTrackedResources, trackDirectory } = require('./helpers/resource-cleanup');

test.afterEach(async () => { await cleanupTrackedResources(); });

test('helpersWakeJenny is on by default, saves off through updateChatUiSettings, and reads back false after a reload', () => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-shell-config-helpers-wake-'));
  trackDirectory(userDataPath);
  const service = new ShellConfigService({ userDataPath, env: {} });
  assert.equal(service.getChatUiState().helpersWakeJenny, true);
  const changes = [];
  service.on('changed', (_state, context) => changes.push(context?.reason));
  assert.equal(service.updateChatUiSettings({ helpersWakeJenny: false }).helpersWakeJenny, false);
  assert.deepEqual(changes, ['chat_ui_settings_updated'], 'the commit is broadcast to Settings');
  assert.equal(new ShellConfigService({ userDataPath, env: {} }).getChatUiState().helpersWakeJenny, false, 'a stored off survives a reload');
  service.updateChatUiSettings({ helpersWakeJenny: true });
  assert.equal(new ShellConfigService({ userDataPath, env: {} }).getChatUiState().helpersWakeJenny, true);
  service.updateChatUiSettings({ helpersWakeJenny: 'no' });
  assert.equal(service.getChatUiState().helpersWakeJenny, true, 'only an explicit false turns it off');
});

test('another writer turning helpersWakeJenny off reaches the renderer state, echo-safe', () => {
  const { createExternalSettingsSync } = require('../renderer/shell/renderer-settings-support');
  const state = { helpersWakeJenny: true };
  let repaints = 0;
  const sync = createExternalSettingsSync({ state, windowRef: { jennyShell: {} }, renderSettings: () => { repaints += 1; } });
  assert.deepEqual(sync.applyChatUi({ helpersWakeJenny: false }), ['helpersWakeJenny']);
  assert.equal(state.helpersWakeJenny, false);
  assert.deepEqual(sync.applyChatUi({ helpersWakeJenny: false }), [], 'the same payload changes nothing');
  assert.equal(repaints, 1);
  assert.deepEqual(sync.applyChatUi({ helpersWakeJenny: true }), ['helpersWakeJenny']);
  assert.equal(state.helpersWakeJenny, true);
});

test('row 257 3D: helpersModelResume is on by default, saves off only for an explicit false, and survives a reload', () => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-shell-config-helpers-resume-'));
  trackDirectory(userDataPath);
  const service = new ShellConfigService({ userDataPath, env: {} });
  assert.equal(service.getChatUiState().helpersModelResume, true);
  const changes = [];
  service.on('changed', (_state, context) => changes.push(context?.reason));
  assert.equal(service.updateChatUiSettings({ helpersModelResume: false }).helpersModelResume, false);
  assert.deepEqual(changes, ['chat_ui_settings_updated']);
  assert.equal(service.getChatUiState().helpersWakeJenny, true, 'the wake switch is its own');
  assert.equal(new ShellConfigService({ userDataPath, env: {} }).getChatUiState().helpersModelResume, false, 'a stored off survives a reload');
  service.updateChatUiSettings({ helpersModelResume: 'no' });
  assert.equal(service.getChatUiState().helpersModelResume, true, 'only an explicit false turns it off');
  service.updateChatUiSettings({ helpersModelResume: false });
  service.updateChatUiSettings({ helpersModelResume: true });
  assert.equal(new ShellConfigService({ userDataPath, env: {} }).getChatUiState().helpersModelResume, true);
});

test('another writer turning helpersModelResume off reaches the renderer state, echo-safe', () => {
  const { createExternalSettingsSync } = require('../renderer/shell/renderer-settings-support');
  const state = { helpersModelResume: true };
  let repaints = 0;
  const sync = createExternalSettingsSync({ state, windowRef: { jennyShell: {} }, renderSettings: () => { repaints += 1; } });
  assert.deepEqual(sync.applyChatUi({ helpersModelResume: false }), ['helpersModelResume']);
  assert.equal(state.helpersModelResume, false);
  assert.deepEqual(sync.applyChatUi({ helpersModelResume: false }), [], 'the same payload changes nothing');
  assert.equal(repaints, 1);
  assert.deepEqual(sync.applyChatUi({ helpersModelResume: true }), ['helpersModelResume']);
});

test('row 257 Wave 4: helpersWrite is on by default, saves off only for an explicit false, and survives a reload', () => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-shell-config-helpers-write-'));
  trackDirectory(userDataPath);
  const service = new ShellConfigService({ userDataPath, env: {} });
  assert.equal(service.getChatUiState().helpersWrite, true);
  assert.equal(service.updateChatUiSettings({ helpersWrite: false }).helpersWrite, false);
  assert.equal(new ShellConfigService({ userDataPath, env: {} }).getChatUiState().helpersWrite, false);
  service.updateChatUiSettings({ helpersWrite: 'no' });
  assert.equal(service.getChatUiState().helpersWrite, true);
  const { createExternalSettingsSync } = require('../renderer/shell/renderer-settings-support');
  const state = { helpersWrite: true };
  const sync = createExternalSettingsSync({ state, windowRef: { jennyShell: {} }, renderSettings() {} });
  assert.deepEqual(sync.applyChatUi({ helpersWrite: false }), ['helpersWrite']);
  assert.equal(state.helpersWrite, false);
});

for (const key of ['helpersMessage', 'helpersWeb', 'helpersCommands']) test(`rows 257 Wave 6 and 286: ${key} is on by default and saves off only for an explicit false`, () => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-shell-config-helpers-message-'));
  trackDirectory(userDataPath);
  const service = new ShellConfigService({ userDataPath, env: {} });
  const { createExternalSettingsSync } = require('../renderer/shell/renderer-settings-support');
  assert.equal(service.getChatUiState()[key], true, key);
  assert.equal(service.updateChatUiSettings({ [key]: false })[key], false, key);
  assert.equal(new ShellConfigService({ userDataPath, env: {} }).getChatUiState()[key], false, key);
  service.updateChatUiSettings({ [key]: 'no' });
  assert.equal(service.getChatUiState()[key], true, key);
  const state = { [key]: true };
  const sync = createExternalSettingsSync({ state, windowRef: { jennyShell: {} }, renderSettings() {} });
  assert.deepEqual(sync.applyChatUi({ [key]: false }), [key]);
  assert.equal(state[key], false, key);
});

test('row 257 Wave 5: specialistMemoryReview is off by default, saves on only for an explicit true, and survives a reload', () => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-shell-config-specialists-'));
  trackDirectory(userDataPath);
  const service = new ShellConfigService({ userDataPath, env: {} });
  assert.equal(service.getChatUiState().specialistMemoryReview, false);
  assert.equal(service.updateChatUiSettings({ specialistMemoryReview: true }).specialistMemoryReview, true);
  assert.equal(new ShellConfigService({ userDataPath, env: {} }).getChatUiState().specialistMemoryReview, true);
  service.updateChatUiSettings({ specialistMemoryReview: 'yes' });
  assert.equal(service.getChatUiState().specialistMemoryReview, false);
});
