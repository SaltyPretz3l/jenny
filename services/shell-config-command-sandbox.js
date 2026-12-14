'use strict';
const { isFeatureEnabledByDefault } = require('./feature-flags');
const COMMAND_SANDBOX_MODES = Object.freeze(['copy', 'synced']);
// Row 214 Q3, whether the profile has had its say about the sandbox:
//   'new'   a profile that has not started yet: its first start turns the sandbox on when Docker answers;
//   'offer' the sandbox is off and the owner has not been shown the choice;
//   'done'  the owner chose, or the choice was made for a new profile.
const COMMAND_SANDBOX_INTROS = Object.freeze(['new', 'offer', 'done']);
function normalizeCommandSandbox(value) {
  // Missing field is the v52 migration; malformed present values never disable protection.
  if (value === undefined) return { enabled: false, mode: 'synced', intro: 'done' };
  const enabled = value?.enabled !== false;
  // Row 106 (additive, no CONFIG_VERSION bump): a profile that enabled the sandbox before modes
  // existed keeps the isolated copy; turning it on fresh starts in the synced workspace.
  const mode = COMMAND_SANDBOX_MODES.includes(value?.mode) ? value.mode : (enabled ? 'copy' : 'synced');
  // An enabled sandbox has nothing left to offer; an unknown word never reopens the choice.
  const intro = !enabled && COMMAND_SANDBOX_INTROS.includes(value?.intro) ? value.intro : 'done';
  return { enabled, mode, intro };
}
// v63: a profile with no file yet is new; an existing one keeps its setting and is offered the choice once.
// A block that already carries the word keeps it, so the step can run again on a current file.
function migrateCommandSandboxIntro(value, fresh) {
  const sandbox = normalizeCommandSandbox(value);
  if (COMMAND_SANDBOX_INTROS.includes(value?.intro)) return sandbox;
  return { ...sandbox, intro: sandbox.enabled ? 'done' : (fresh ? 'new' : 'offer') };
}
// Where a command runs for this profile (row 214 S6): on the host, in the isolated copy, or in the synced workspace.
function commandProtection(config, { syncedAllowed = true } = {}) {
  return config?.enabled === true ? effectiveSandboxMode(config.mode, syncedAllowed) : 'host';
}
// Kill switch JENNY_ENABLE_SANDBOX_SYNCED_MODE=0 forces the isolated copy; the one reader and the one rule.
function syncedModeAllowed(env = process.env) {
  return isFeatureEnabledByDefault(env?.JENNY_ENABLE_SANDBOX_SYNCED_MODE, true);
}
function effectiveSandboxMode(mode, syncedAllowed) {
  return syncedAllowed && mode === 'synced' ? 'synced' : 'copy';
}
module.exports = { normalizeCommandSandbox, migrateCommandSandboxIntro, commandProtection, syncedModeAllowed, effectiveSandboxMode,
  COMMAND_SANDBOX_MODES, COMMAND_SANDBOX_INTROS };
