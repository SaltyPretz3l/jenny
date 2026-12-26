'use strict';

// Row 261 (Section 2): Profile compatibility and selective defaults adoption tests.
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');

const { ShellConfigService } = require('../services/shell-config-service');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('genuinely fresh profile receives v64 defaults and no adoption prompt', (t) => {
  const dir = makeTempDir(t, 'jenny-cp2-fresh-');
  const svc = new ShellConfigService({ userDataPath: dir, env: {} });
  const state = svc.getState();
  assert.equal(state.version, 64);
  assert.equal(state.autoApproveStreakCap, 1000);
  assert.match(state.storage.modelsDownloadDir, /Jenny Models$/);
  assert.equal(svc.getDefaultsAdoptionPreview().available, false);
  assert.equal(svc.isFreshProfile(), true);
  assert.equal(new ShellConfigService({ userDataPath: dir, env: {} }).isFreshProfile(), true, 'still true after a restart');
});

test('the preview names every setting Apply writes, and a blocked save is reported instead of claimed', (t) => {
  const dir = makeTempDir(t, 'jenny-cp2-honest-');
  fs.writeFileSync(path.join(dir, 'shell-config.json'), JSON.stringify({
    version: 63, windowUi: { notifications: { sound: true, onlyWhenUnfocused: false, replyPreview: true } },
  }));
  const svc = new ShellConfigService({ userDataPath: dir, env: {} });
  assert.equal(svc.isFreshProfile(), false);
  const items = Object.fromEntries(svc.getDefaultsAdoptionPreview().items.map((item) => [item.key, item]));
  assert.equal(items.unfocusedSilentNotifications.before, 'Shown even while Jenny is in front, with sound, with a reply preview');
  assert.equal(items.unfocusedSilentNotifications.after, 'Only while you are in another app, silent, without a reply preview');
  assert.match(items.localUnlimitedBudgets.before, /100 web calls.*10,000 calls/);

  svc._persistState = () => false;
  const blocked = svc.applyDefaultsAdoption({ keys: ['autoApproveStreakCap'], dismiss: true });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'write_failed');
  assert.equal(blocked.preview.available, true, 'the choice is still offered');
  assert.equal(svc.getState().autoApproveStreakCap, 250);
  assert.throws(() => svc.dismissDefaultsAdoption(), /Could not save/);
});

test('sparse legacy record, existing profile with sessions.db, and corrupt file preserve old effective values', (t) => {
  // 1. Sparse legacy {} file on disk (missing version and missing fields)
  const sparseDir = makeTempDir(t, 'jenny-cp2-sparse-');
  fs.writeFileSync(path.join(sparseDir, 'shell-config.json'), '{}', 'utf8');
  const sparseSvc = new ShellConfigService({ userDataPath: sparseDir, env: {} });
  assert.equal(sparseSvc.getState().autoApproveStreakCap, 250);
  assert.equal(sparseSvc.getState().storage.modelsDownloadDir, '');
  assert.equal(sparseSvc.getDefaultsAdoptionPreview().available, true);

  // 2. Missing shell-config.json but existing sessions.db (restored/migrated profile)
  const restoredDir = makeTempDir(t, 'jenny-cp2-restored-');
  fs.writeFileSync(path.join(restoredDir, 'sessions.db'), '', 'utf8');
  const restoredSvc = new ShellConfigService({ userDataPath: restoredDir, env: {} });
  assert.equal(restoredSvc.getState().autoApproveStreakCap, 250);
  assert.equal(restoredSvc.getState().storage.modelsDownloadDir, '');
  assert.equal(restoredSvc.getDefaultsAdoptionPreview().available, true);

  // 3. Corrupt shell-config.json (failed read)
  const corruptDir = makeTempDir(t, 'jenny-cp2-corrupt-');
  fs.writeFileSync(path.join(corruptDir, 'shell-config.json'), '{not-valid-json', 'utf8');
  const corruptSvc = new ShellConfigService({ userDataPath: corruptDir, env: {} });
  assert.equal(corruptSvc.getState().autoApproveStreakCap, 250);
  assert.equal(corruptSvc.getState().storage.modelsDownloadDir, '');
});

test('saving an unrelated field and restarting never alters preserved existing-user values', (t) => {
  const dir = makeTempDir(t, 'jenny-cp2-preserve-');
  fs.writeFileSync(path.join(dir, 'shell-config.json'), JSON.stringify({
    version: 63,
    use24HourTime: true,
    storage: { modelsFolder: '' },
  }), 'utf8');

  const svc = new ShellConfigService({ userDataPath: dir, env: {} });
  assert.equal(svc.getState().autoApproveStreakCap, 250);
  assert.equal(svc.getState().storage.modelsDownloadDir, '');

  // Save an unrelated setting
  svc.updateChatUiSettings({ use24HourTime: false });

  // Restart (reload from disk)
  const reloaded = new ShellConfigService({ userDataPath: dir, env: {} });
  assert.equal(reloaded.getState().autoApproveStreakCap, 250);
  assert.equal(reloaded.getState().storage.modelsDownloadDir, '');
  assert.equal(reloaded.getDefaultsAdoptionPreview().available, true);
});

test('selective adoption preview marks increased autonomy, applies only chosen items, and persists dismiss across restart', (t) => {
  const dir = makeTempDir(t, 'jenny-cp2-adopt-');
  fs.writeFileSync(path.join(dir, 'shell-config.json'), JSON.stringify({ version: 63 }), 'utf8');

  const svc = new ShellConfigService({ userDataPath: dir, env: {} });
  const preview = svc.getDefaultsAdoptionPreview();
  assert.equal(preview.available, true);
  const streakItem = preview.items.find((i) => i.key === 'autoApproveStreakCap');
  assert.ok(streakItem);
  assert.equal(streakItem.increasesAutonomy, true);

  // Partial selection: adopt only editorScrollback, leave autoApproveStreakCap at 250
  const applied = svc.applyDefaultsAdoption({ keys: ['editorScrollback'], dismiss: false });
  assert.equal(applied.ok, true);
  assert.deepEqual(applied.appliedKeys, ['editorScrollback']);
  assert.equal(svc.getState().autoApproveStreakCap, 250);
  assert.equal(svc.getState().workspaceIde.preferences.terminalScrollback, 5000);

  // Dismiss remaining items and verify across restart
  svc.dismissDefaultsAdoption();
  const reloaded = new ShellConfigService({ userDataPath: dir, env: {} });
  assert.equal(reloaded.getDefaultsAdoptionPreview().available, false);
  assert.equal(reloaded.getState().autoApproveStreakCap, 250);
  assert.equal(reloaded.getState().workspaceIde.preferences.terminalScrollback, 5000);
});

test('fresh profiles honor detected system 24h clock when use24HourTime is unset without overriding existing profiles', () => {
  const { normalizeState } = require('../services/shell-config-state');
  const fresh24 = normalizeState({}, { isFreshProfile: true, systemUse24Hour: true });
  assert.equal(fresh24.use24HourTime, true);
  const layout = fresh24.workspaceIde.preferences;
  assert.deepEqual([layout.wordWrap, layout.chatDockOpen, layout.workbenchLayout ?? null], ['prose', true, null]);
  const freshExplicit = normalizeState({ use24HourTime: false }, { isFreshProfile: true, systemUse24Hour: true });
  assert.equal(freshExplicit.use24HourTime, false);
  const existing = normalizeState({ version: 63 }, { isFreshProfile: false, systemUse24Hour: true });
  assert.equal(existing.use24HourTime, false);
});

test('adoption removes only migration-supplied budgets, preserving explicit legacy values', (t) => {
  const dir = makeTempDir(t, 'jenny-explicit-budget-');
  fs.writeFileSync(path.join(dir, 'shell-config.json'), JSON.stringify({ version: 63, engineTuning: { maxToolsPerTurn: 500 } }));
  const svc = new ShellConfigService({ userDataPath: dir, env: {} });
  svc.updateEngineTuning({ maxChatLoopIterations: 300 });
  const restored = new ShellConfigService({ userDataPath: dir, env: {} });
  restored.applyDefaultsAdoption({ keys: ['localUnlimitedBudgets'] });
  assert.equal(restored.getEngineTuning().maxToolsPerTurn, 500);
  assert.equal(restored.getEngineTuning().maxChatLoopIterations, 300);
  assert.equal(restored.getEngineTuning().maxTaskLoopIterations, undefined);
});
