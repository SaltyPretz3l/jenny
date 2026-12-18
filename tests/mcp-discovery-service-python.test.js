'use strict';
// new-test-file: only the real parser boundary belongs in the Python-required lane.
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { McpDiscoveryService } = require('../services/mcp-discovery-service');
const { cleanupTrackedResources } = require('./helpers/resource-cleanup');
const { userData, writeConfig, approvedServer } = require('./helpers/mcp-discovery-fixtures');
test.afterEach(cleanupTrackedResources);

test('confirmed stdio arguments survive the real Python parsing boundary', async () => {
  const { spawnSync } = require('node:child_process');
  const directory = userData();
  const args = ['--label', '', '  ', '--mode', 'safe'];
  const server = { name: 'docs', transport: 'stdio', command: 'node', args };
  writeConfig(directory, [approvedServer(server)]);
  let inspected;
  const service = new McpDiscoveryService({ confirmStdio: async () => true, userDataPath: directory, backendService: {
    sidecarClient: { connected: true, async request(_method, params) {
      inspected = params.server;
      return { ok: true, tools_digest: 'a'.repeat(64) };
    } },
  } });
  assert.equal((await service.testServer({ name: 'docs' })).ok, true);
  const python = process.env.JENNY_TEST_PYTHON || (process.platform === 'win32'
    ? path.join(__dirname, '..', '.venv', 'Scripts', 'python.exe') : 'python3');
  const result = spawnSync(python, ['-c',
    'import json,sys; from sidecar.ai.config_parsing import _parse_mcp_servers; '
      + 'print(json.dumps(list(_parse_mcp_servers([json.load(sys.stdin)], sse_enabled=False)[0].args)))'],
  { cwd: path.join(__dirname, '..'), input: JSON.stringify(inspected), encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), args);
});
