'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeState, serializeState } = require('../../services/shell-config-state');
test('v53 defaults old profiles off and preserves model and preferences', () => {
 const previous = normalizeState({ version: 52, preferredEngineType: 'ollama', uiLanguage: 'ja', safetyMode: 'paranoid', toolsWorkspaceRoot: 'C:\\work' });
 assert.equal(previous.version, 64);
 // Row 106 adds `mode` additively: a profile that never enabled the sandbox starts in synced.
 assert.deepEqual(previous.commandSandbox, { enabled: false, mode: 'synced', intro: 'offer' });
 assert.equal(previous.preferredEngineType, 'ollama'); assert.equal(previous.uiLanguage, 'ja'); assert.equal(previous.safetyMode, 'paranoid');
 const enabled = normalizeState({ ...previous, commandSandbox: { enabled: true } });
 // A profile enabled before row 106 keeps the isolated copy.
 assert.deepEqual(serializeState(enabled).commandSandbox, { enabled: true, mode: 'copy', intro: 'done' });
 assert.deepEqual(normalizeState({ ...previous, commandSandbox: { enabled: true, mode: 'synced' } }).commandSandbox,
  { enabled: true, mode: 'synced', intro: 'done' });
 for (const commandSandbox of [null, {}, { enabled: 'false' }, { enabled: 0 }]) {
  assert.equal(normalizeState({ ...previous, commandSandbox }).commandSandbox.enabled, true);
 }
});
// Row 214 Q3 (v63): a profile with no file is new; an existing one keeps its setting and is offered the choice once.
test('v63 marks a new profile, offers an existing host profile the choice once, and leaves an enabled one alone', () => {
 const { commandProtection, normalizeCommandSandbox } = require('../../services/shell-config-command-sandbox');
 assert.deepEqual(normalizeState({}).commandSandbox, { enabled: false, mode: 'synced', intro: 'new' });
 assert.deepEqual(normalizeState({ version: 62, uiLanguage: 'ja' }).commandSandbox, { enabled: false, mode: 'synced', intro: 'offer' });
 assert.deepEqual(normalizeState({ version: 62, commandSandbox: { enabled: false, mode: 'copy' } }).commandSandbox,
  { enabled: false, mode: 'copy', intro: 'offer' });
 assert.deepEqual(normalizeState({ version: 62, commandSandbox: { enabled: true, mode: 'synced' } }).commandSandbox,
  { enabled: true, mode: 'synced', intro: 'done' });
 // Once at v63 the stored word is kept, an enabled sandbox has nothing to offer, and an unknown word never reopens the choice.
 for (const intro of ['new', 'offer', 'done']) {
  const stored = normalizeState({ version: 63, commandSandbox: { enabled: false, mode: 'synced', intro } });
  assert.equal(stored.commandSandbox.intro, intro);
  assert.equal(serializeState(stored).commandSandbox.intro, intro);
 }
 assert.equal(normalizeCommandSandbox({ enabled: true, mode: 'copy', intro: 'offer' }).intro, 'done');
 assert.equal(normalizeCommandSandbox({ enabled: false, mode: 'copy', intro: 'again' }).intro, 'done');
 assert.equal(normalizeState({ version: 63 }).commandSandbox.intro, 'done');
 // Where a command runs, as a command's always-allow records it (row 214 S6).
 assert.equal(commandProtection({ enabled: false, mode: 'synced' }), 'host');
 assert.equal(commandProtection({ enabled: true, mode: 'synced' }), 'synced');
 assert.equal(commandProtection({ enabled: true, mode: 'synced' }, { syncedAllowed: false }), 'copy');
 assert.equal(commandProtection({ enabled: true, mode: 'copy' }), 'copy');
 assert.equal(commandProtection(undefined), 'host');
});
