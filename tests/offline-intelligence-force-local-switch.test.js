'use strict';

// new-test-file: offline-intelligence-service.test.js is over the 600-line cap and may not grow; this is what turning Force local on stops.

const test = require('node:test');
const assert = require('node:assert/strict');
const { OfflineIntelligenceService } = require('../services/offline-intelligence-service');

function switchable({ browserUse, mcpDiscoveryService } = {}) {
  let mode = 'disabled';
  const seen = { denied: [], disabled: [], refreshed: [] };
  const backend = {
    currentStatus: { tools_status: { read_file: {}, mcp__here__read: {}, mcp__away__search: {} } },
    pendingToolApprovals: new Map([['here', { toolName: 'mcp__here__read' }], ['away', { toolName: 'mcp__away__search' }], ['gone', { toolName: 'mcp__gone__x' }]]),
    denyToolCall: (id) => { seen.denied.push(id); return true; },
    sessionExecutionAuthority: { disableToolsInRunningTurns: (names) => seen.disabled.push([...names]) },
    refreshManagedConfig: async (reason) => { seen.refreshed.push(reason); },
    toolExecutor: { browserUse }, mcpDiscoveryService,
  };
  const service = new OfflineIntelligenceService({ backendService: backend,
    configService: { getState: () => ({}), getOfflineMode: () => mode, updateOfflineIntelligence: (patch) => { mode = patch.mode || mode; } } });
  service.getMode = () => mode;
  service.getState = async () => ({ mode });
  backend.offlineIntelligenceService = service;
  return { service, seen };
}

test('turning Force local on closes every browser page, and a browser that fails does not stop the rest (JB-504)', async () => {
  let closes = 0;
  const { service, seen } = switchable({ browserUse: { closeAll: () => { closes += 1; if (closes === 1) throw new Error('gone'); return Promise.reject(new Error('later')); } } });
  await service.updateSettings({ mode: 'local_only' });
  assert.equal(closes, 1);
  assert.deepEqual(seen.refreshed, ['force_local_changed']);
  await service.updateSettings({ mode: 'disabled' });
  assert.equal(closes, 1, 'turning it off closes nothing');
  await service.updateSettings({ mode: 'local_only' });
  assert.equal(closes, 2);
});

test('turning Force local on takes remote MCP tools from running turns, denies their cards and stops a running Test (JB-503)', async () => {
  let stopped = 0;
  const { service, seen } = switchable({ mcpDiscoveryService: {
    cancelRemoteInspections: () => { stopped += 1; },
    toolServers: () => [{ name: 'here', transport: 'stdio' }, { name: 'away', transport: 'sse' }],
  } });
  await service.updateSettings({ mode: 'local_only' });
  assert.deepEqual(seen.disabled, [['browser', 'fetch_url', 'web_search', 'mcp__away__search']]);
  assert.deepEqual(seen.denied, ['away', 'gone']);
  assert.equal(stopped, 1);
});

test('with nothing to say which MCP tools run here, all of them are refused (JB-503)', async () => {
  const { service, seen } = switchable();
  await service.updateSettings({ mode: 'local_only' });
  assert.deepEqual(seen.denied, ['here', 'away', 'gone']);
});
