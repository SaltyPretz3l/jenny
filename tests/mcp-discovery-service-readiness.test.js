'use strict';

// Row 53 S9: the rea readiness probe seen from McpDiscoveryService (consent,
// transient state, the Test hook and the stale-result guard).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { McpDiscoveryService } = require('../services/mcp-discovery-service');
const { remoteMcpToolNames } = require('../services/backend/session-lockdown-gate');
const { pendingTrust } = require('../services/mcp-config-store');
// Stands in for main's native question about a stdio command (JB-001): the user says yes.
const yes = async () => true;
const { cleanupTrackedResources } = require('./helpers/resource-cleanup');
const { userData, writeConfig, approvedServer, REA_ROW } = require('./helpers/mcp-discovery-fixtures');

test.afterEach(cleanupTrackedResources);

test('successful rea Test probes once, exposes transient readiness and records consent', async () => {
  const directory = userData();
  writeConfig(directory, [{ ...REA_ROW, enabled: false, trust: pendingTrust(REA_ROW) }]);
  const before = fs.readFileSync(path.join(directory, 'mcp-servers.json'), 'utf8');
  const readiness = { healthy: true, tools: 170, prompts: 6, checkedAt: '2026-10-14T14:02:00.000Z', reason: '' };
  const probes = [], logs = [];
  const inspection = { ok: true, tools_digest: 'a'.repeat(64), tool_count: 170 };
  const service = new McpDiscoveryService({ confirmStdio: yes, userDataPath: directory,
    readinessProbe: async ({ server }) => { probes.push(server); return readiness; },
    log: (...entry) => logs.push(entry), backendService: { currentStatus: {}, sidecarClient: {
      connected: true, request: async () => inspection } } });
  assert.equal(service.getState().servers.find((row) => row.name === 'rea').readiness, null);
  await service.refresh();
  assert.equal(probes.length, 0);
  assert.equal(await service.testServer({ name: 'rea' }), inspection);
  assert.equal(probes.length, 1);
  assert.deepEqual(probes[0].env, REA_ROW.env);
  assert.equal(service.getState().servers.find((row) => row.name === 'rea').readiness, readiness);
  assert.deepEqual(logs.at(-1), ['INFO', 'mcp.readiness.checked', { server_name: 'rea', healthy: true, reason: '' }]);
  assert.deepEqual(await service.checkReadiness({ name: 'rea' }), { ok: true, readiness });
  assert.equal(fs.readFileSync(path.join(directory, 'mcp-servers.json'), 'utf8'), before);
  await service.updateServer({ name: 'rea', server: { ...REA_ROW, args: ['new.mjs', 'mcp'] } });
  assert.equal((await service.checkReadiness({ name: 'rea' })).error.code, 'readiness_unconsented');
});

test('readiness refuses unavailable and unconsented rows, permits approved rows and clears removal', async () => {
  const directory = userData();
  const docs = { ...REA_ROW, name: 'docs' };
  writeConfig(directory, [{ ...REA_ROW, enabled: false, trust: pendingTrust(REA_ROW) }, approvedServer(docs)]);
  let calls = 0;
  const readiness = { healthy: false, tools: 170, prompts: 6, checkedAt: '2026-10-14T14:02:00.000Z', reason: 'exit_nonzero' };
  const service = new McpDiscoveryService({ confirmStdio: yes, userDataPath: directory,
    readinessProbe: async () => { calls += 1; return readiness; } });
  for (const name of ['missing', 'docs']) assert.deepEqual(await service.checkReadiness({ name }),
    { ok: false, error: { code: 'readiness_unavailable', message: 'This connection has no readiness check.' } });
  assert.deepEqual(await service.checkReadiness({ name: 'rea' }),
    { ok: false, error: { code: 'readiness_unconsented', message: 'Test the connection first.' } });
  assert.equal(calls, 0);
  service.configStore.update((document) => ({ ...document, mcp_servers: [approvedServer(REA_ROW)] }));
  assert.deepEqual(await service.checkReadiness({ name: 'rea' }), { ok: true, readiness });
  assert.equal(calls, 1);
  assert.equal((await service.removeServer({ name: 'rea' })).ok, true);
  assert.equal(service.readiness.has('rea'), false);
  await service.createServer(REA_ROW);
  assert.equal(service.getState().servers.find((row) => row.name === 'rea').readiness, null);
});

test('failed inspections and non-rea Tests never probe; unhealthy readiness never fails Test', async () => {
  const directory = userData();
  writeConfig(directory, [approvedServer(REA_ROW), approvedServer({ ...REA_ROW, name: 'docs' })]);
  let calls = 0;
  let inspection = { ok: false };
  const service = new McpDiscoveryService({ confirmStdio: yes, userDataPath: directory,
    readinessProbe: async () => { calls += 1; return { healthy: false, tools: 0, prompts: 0,
      checkedAt: '2026-10-14T14:02:00.000Z', reason: 'timed_out' }; },
    backendService: { sidecarClient: { connected: true, request: async () => inspection } } });
  await service.testServer({ name: 'rea' });
  inspection = { ok: true, tools_digest: 'a'.repeat(64) };
  await service.testServer({ name: 'docs' });
  assert.equal(calls, 0);
  assert.equal(await service.testServer({ name: 'rea' }), inspection);
  assert.equal(calls, 1);
});

test('a rejecting probe is logged and never fails the Test; a mid-probe edit drops the result', async () => {
  const directory = userData();
  writeConfig(directory, [approvedServer(REA_ROW)]);
  const logs = [];
  let service;
  let mode = 'reject';
  const inspection = { ok: true, tools_digest: 'a'.repeat(64) };
  service = new McpDiscoveryService({ confirmStdio: yes, userDataPath: directory, log: (...entry) => logs.push(entry),
    readinessProbe: async () => {
      if (mode === 'reject') throw new Error('private probe failure');
      await service.updateServer({ name: 'rea', server: { ...REA_ROW, args: ['-y', 'rea-agents@6.4.1', 'mcp'] } });
      return { healthy: true, tools: 1, prompts: 0, checkedAt: '2026-10-14T14:02:00.000Z', reason: '' };
    },
    backendService: { sidecarClient: { connected: true, request: async () => inspection } } });
  assert.equal(await service.testServer({ name: 'rea' }), inspection);
  assert.deepEqual(logs.at(-1), ['WARN', 'mcp.readiness.failed', { server_name: 'rea', error_name: 'Error' }]);
  assert.equal(JSON.stringify(logs).includes('private'), false);
  mode = 'edit';
  assert.equal((await service.checkReadiness({ name: 'rea' })).ok, true);
  assert.equal(service.readiness.has('rea'), false);
  assert.equal(service.getState().servers.find((row) => row.name === 'rea').readiness, null);
});

test('an edit made while the question is open asks again: one answer never runs a command it did not show', async () => {
  // Correctness review of JB-001: a second Test of the edited row used to join the first question.
  const asked = [];
  const inspected = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const service = new McpDiscoveryService({ userDataPath: userData(), backendService: { currentStatus: {},
    sidecarClient: { connected: true, async request(method, params) { inspected.push(params?.server?.args?.join(' ')); return { ok: true, tools_digest: 'b'.repeat(64) }; } },
    async refreshManagedConfig() {} },
  confirmStdio: async (question) => { asked.push(question.args.join(' ')); if (asked.length === 1) await gate; return true; } });
  assert.equal((await service.createServer({ name: 'docs', transport: 'stdio', command: 'node', args: ['ok.js'] })).ok, true);
  const first = service.testServer({ name: 'docs' });
  await new Promise(setImmediate);
  assert.equal((await service.updateServer({ name: 'docs', server: { name: 'docs', transport: 'stdio', command: 'node', args: ['other.js'] } })).ok, true);
  const second = service.testServer({ name: 'docs' });
  await new Promise(setImmediate);
  release();
  assert.equal((await first).error.code, 'stdio_not_confirmed');
  await second;
  assert.deepEqual(asked, ['ok.js', 'other.js']);
  assert.deepEqual(inspected, ['other.js']);
});

test('JB-089: readiness probe asks confirmStdio with the exact doctor launch command and honors decline or mid-dialog edit', async () => {
  const directory = userData();
  const row = process.platform === 'win32'
    ? { ...REA_ROW, command: 'C:\\Program Files\\nodejs\\npx.cmd' }
    : REA_ROW;
  writeConfig(directory, [approvedServer(row)]);

  // Missing confirmStdio fails closed.
  let probes = 0;
  const unconfirmed = new McpDiscoveryService({ userDataPath: directory,
    readinessProbe: async () => { probes += 1; return { healthy: true, tools: 1, prompts: 0, checkedAt: '', reason: '' }; } });
  const deniedDefault = await unconfirmed.checkReadiness({ name: 'rea' });
  assert.equal(deniedDefault.ok, false);
  assert.equal(deniedDefault.error.code, 'stdio_not_confirmed');
  assert.equal(deniedDefault.confirmation_declined, true);
  assert.equal(probes, 0);

  // JB-099: Test on rea asks ONCE with both the inspect command and the exact resolved readiness launch command.
  const questions = [];
  const inspection = { ok: true, tools_digest: 'a'.repeat(64), tool_count: 10 };
  const service = new McpDiscoveryService({
    userDataPath: directory,
    confirmStdio: async (question) => {
      questions.push(question);
      return true;
    },
    readinessProbe: async () => { probes += 1; return { healthy: true, tools: 10, prompts: 1, checkedAt: '', reason: '' }; },
    backendService: { currentStatus: {}, sidecarClient: { connected: true, request: async () => inspection } },
  });
  assert.equal(await service.testServer({ name: 'rea' }), inspection);
  assert.equal(probes, 1, 'Test runs the readiness probe after the single combined confirmation');
  assert.equal(questions.length, 1);
  assert.equal(questions[0].command, row.command);
  assert.deepEqual(questions[0].args, row.args);
  assert.deepEqual(questions[0].env, row.env);
  if (process.platform === 'win32') {
    assert.equal(questions[0].readinessCommand, 'C:\\Program Files\\nodejs\\node.exe');
    assert.equal(questions[0].readinessArgs[0], 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npx-cli.js');
    assert.deepEqual(questions[0].readinessArgs.slice(1), [...row.args, 'doctor', '--json']);
  } else {
    assert.equal(questions[0].readinessCommand, row.command);
    assert.deepEqual(questions[0].readinessArgs, [...row.args, 'doctor', '--json']);
  }

  // Standalone checkReadiness still confirms the exact doctor launch command and honors decline.
  probes = 0;
  const standaloneQuestions = [];
  const standaloneService = new McpDiscoveryService({
    userDataPath: directory,
    confirmStdio: async (question) => { standaloneQuestions.push(question); return false; },
    readinessProbe: async () => { probes += 1; return { healthy: true, tools: 10, prompts: 1, checkedAt: '', reason: '' }; },
  });
  const declinedStandalone = await standaloneService.checkReadiness({ name: 'rea' });
  assert.equal(declinedStandalone.error.code, 'stdio_not_confirmed');
  assert.equal(probes, 0);
  assert.equal(standaloneQuestions.length, 1);
  if (process.platform === 'win32') {
    assert.equal(standaloneQuestions[0].command, 'C:\\Program Files\\nodejs\\node.exe');
    assert.equal(standaloneQuestions[0].args[0], 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npx-cli.js');
    assert.deepEqual(standaloneQuestions[0].args.slice(1), [...row.args, 'doctor', '--json']);
  } else {
    assert.equal(standaloneQuestions[0].command, row.command);
    assert.deepEqual(standaloneQuestions[0].args, [...row.args, 'doctor', '--json']);
  }
  assert.deepEqual(standaloneQuestions[0].env, row.env);

  // Editing the row while the readiness confirm dialog is open refuses to launch the edited command.
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const editService = new McpDiscoveryService({
    userDataPath: directory,
    confirmStdio: async () => { await gate; return true; },
    readinessProbe: async () => { probes += 1; return { healthy: true, tools: 1, prompts: 0, checkedAt: '', reason: '' }; },
  });
  const pending = editService.checkReadiness({ name: 'rea' });
  await new Promise(setImmediate);
  await editService.updateServer({ name: 'rea', server: { ...row, args: ['-y', 'rea-agents@6.4.2', 'mcp'] } });
  release();
  const afterEdit = await pending;
  assert.equal(afterEdit.error.code, 'stdio_not_confirmed');
  assert.equal(probes, 0);

  // Stale trust.configuration_digest is refused before even prompting.
  let staleAsked = 0;
  const drifted = { ...approvedServer(row), trust: { ...approvedServer(row).trust, configuration_digest: '0'.repeat(64) } };
  const staleService = new McpDiscoveryService({
    userDataPath: directory,
    configStore: { configPath: path.join(directory, 'mcp-servers.json'),
      getState: () => ({ document: { mcp_servers: [drifted], mcp_sse_enabled: false } }) },
    confirmStdio: async () => { staleAsked += 1; return true; },
    readinessProbe: async () => { probes += 1; return { healthy: true, tools: 1, prompts: 0, checkedAt: '', reason: '' }; },
  });
  assert.equal((await staleService.checkReadiness({ name: 'rea' })).error.code, 'readiness_unconsented');
  assert.equal(staleAsked, 0);
  assert.equal(probes, 0);
});

test('Force local leaves remote servers out of the sidecar config and keeps local ones (JB-404)', () => {
  const directory = userData();
  const stdio = { name: 'stdio_ok', transport: 'stdio', command: 'node', args: ['server.js'] };
  const remote = { name: 'remote', transport: 'sse', url: 'https://mcp.example.test/sse', auth: { kind: 'bearer', secret_ref: 'mcp:remote' } };
  writeConfig(directory, [approvedServer(stdio), approvedServer(remote)], { mcp_sse_enabled: true });
  let mode = 'local_only';
  const service = new McpDiscoveryService({ confirmStdio: yes, userDataPath: directory,
    backendService: { offlineIntelligenceService: { getMode: () => mode } } });
  const held = service.getSidecarConfig();
  assert.equal(held.mcp_sse_enabled, false);
  assert.deepEqual(held.mcp_servers.map((row) => row.name), ['stdio_ok']);
  mode = 'disabled';
  assert.deepEqual(service.getSidecarConfig().mcp_servers.map((row) => row.name), ['stdio_ok', 'remote']);
});

function forceLocalFixture() {
  const directory = userData();
  const stdio = { name: 'stdio_ok', transport: 'stdio', command: 'node', args: ['server.js'] };
  const remote = { name: 'remote', transport: 'sse', url: 'https://mcp.example.test/sse' };
  const near = { name: 'near', transport: 'sse', url: 'http://127.0.0.1:7777/sse' };
  const prompts = [{ name: 'review', description: '', arguments: [] }];
  writeConfig(directory, [stdio, remote, near].map((row) => ({ ...approvedServer(row), prompts,
    trust: { ...approvedServer(row).trust, advertised_prompts_digest: 'b'.repeat(64) } })), { mcp_config_schema_version: 2, mcp_sse_enabled: true });
  const state = { mode: 'local_only', sent: [], answer: async () => ({ ok: true, tools: [], tools_digest: 'a'.repeat(64), tool_count: 0, text: 'x' }) };
  const service = new McpDiscoveryService({ confirmStdio: yes, userDataPath: directory, backendService: {
    currentStatus: {}, offlineIntelligenceService: { getMode: () => state.mode },
    sidecarClient: { connected: true, request: (method, params, options) => { state.sent.push(params.server.name || params.server); return state.answer(options); } },
  } });
  return { service, state };
}

test('Force local refuses a Test and a prompt of a remote server, and keeps both for one that runs here (JB-503)', async () => {
  const { service, state } = forceLocalFixture();
  for (const name of ['remote', 'near']) {
    for (const answer of [await service.testServer({ name }), await service.getPrompt({ name, prompt: 'review', arguments: {} })]) {
      assert.deepEqual([answer.ok, answer.error?.code], [false, 'force_local'], name);
    }
  }
  assert.deepEqual(state.sent, []);
  assert.equal((await service.testServer({ name: 'stdio_ok' })).ok, true);
  assert.equal((await service.getPrompt({ name: 'stdio_ok', prompt: 'review', arguments: {} })).ok, true);
  state.mode = 'disabled';
  assert.equal((await service.testServer({ name: 'remote' })).ok, true);
  assert.equal((await service.getPrompt({ name: 'remote', prompt: 'review', arguments: {} })).ok, true);
  assert.deepEqual(state.sent, ['stdio_ok', 'stdio_ok', 'remote', 'remote']);
});

test('Force local going on stops a Test of a remote server that is still running (JB-503)', async () => {
  const { service, state } = forceLocalFixture();
  state.mode = 'disabled';
  state.answer = ({ signal }) => new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(new Error('aborted'))); });
  const running = service.testServer({ name: 'remote' });
  service.cancelRemoteInspections();
  assert.equal((await running).error.code, 'inspect_unavailable');
});

test('a tool counts as remote unless only servers that run here own its name (JB-503)', () => {
  const { service } = forceLocalFixture();
  service.backendService.currentStatus = { mcp_servers: [{ name: 'runtime', transport: 'stdio' }] };
  assert.deepEqual(remoteMcpToolNames({ mcpDiscoveryService: service }, ['web_search', 'mcp__stdio_ok__read', 'mcp__runtime__x', 'mcp__remote__search', 'mcp__near__x', 'mcp__gone__x']),
    ['mcp__remote__search', 'mcp__near__x', 'mcp__gone__x']);
});
