'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { buildFeatureFlags } = require('../services/feature-flags');
const { createDefaultRegistry } = require('../services/tools');
const { desktopRegistryOptions } = require('../services/tools/desktop-registry-options');

const names = (options) => createDefaultRegistry(options).getAllTools().map((tool) => tool.name);

test('the shipped defaults register the desktop tools and keep the opt-in worktree tools out', () => {
  const flags = buildFeatureFlags({});
  const tools = names(desktopRegistryOptions(flags));
  for (const tool of ['ask_user', 'settings_get', 'propose_git_action']) assert.ok(tools.includes(tool), tool);
  assert.ok(names(desktopRegistryOptions(flags, { worktreeEnabled: true })).length > tools.length);
});

test('computer use needs Windows, and the primary-chat tools need the primary chat', () => {
  const flags = { tools_computer_use_enabled: true };
  assert.equal(desktopRegistryOptions(flags, { platform: 'win32' }).toolsComputerUseEnabled, true);
  assert.equal(desktopRegistryOptions(flags, { platform: 'linux' }).toolsComputerUseEnabled, false);
  const off = desktopRegistryOptions({ primary_chat: false, primary_digests: true });
  for (const key of ['toolsPrimaryChatPlacementEnabled', 'toolsPrimaryAppViewEnabled', 'toolsPrimaryChatExportEnabled',
    'toolsTerminalRunEnabled', 'toolsPrimarySchedulesEnabled', 'toolsPrimaryDigestsEnabled']) assert.equal(off[key], false, key);
});
