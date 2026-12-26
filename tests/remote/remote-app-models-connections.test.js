'use strict';

// new-test-file: models and connections from a phone (row 277, G15 and G16); connections run over the real service.

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');

const { McpDiscoveryService } = require('../../services/mcp-discovery-service');
const { createRemoteConnectionsAdapter } = require('../../services/remote/remote-connections-adapter');
const { createRemoteModelsAdapter } = require('../../services/remote/remote-models-adapter');
const { cleanupTrackedResources } = require('../helpers/resource-cleanup');
const { approvedServer, userData, writeConfig } = require('../helpers/mcp-discovery-fixtures');

test.afterEach(async () => cleanupTrackedResources());

const refused = (reason, detail = null) => (error) => {
  assert.deepEqual([error.reason, error.detail], [reason, detail]);
  return true;
};
const settle = async () => { for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => { setImmediate(resolve); }); };
const runner = (handlers) => async (operation, params = {}) => handlers[operation]({}, params, {});
const TOOLS_DIGEST = 'c'.repeat(64);

function connections({ rows = [], inspection = { ok: true, tools_digest: TOOLS_DIGEST, tools: [{ name: 'search' }, { name: 'open' }] }, secrets = [] } = {}) {
  const directory = userData();
  writeConfig(directory, rows, { mcp_sse_enabled: true });
  const calls = { dialogs: 0, inspected: [] };
  const backend = {
    currentStatus: {},
    sidecarClient: { connected: true, async request(_method, params) { calls.inspected.push(params.server); return typeof inspection === 'function' ? inspection() : inspection; } },
    secureStore: { getStatus: () => ({ status: 'ready' }), hasMcpAuthToken: (ref) => secrets.includes(ref) },
  };
  backend.mcpDiscoveryService = new McpDiscoveryService({
    userDataPath: directory, backendService: backend, confirmStdio: async () => { calls.dialogs += 1; return false; },
  });
  return { calls, service: backend.mcpDiscoveryService, run: runner(createRemoteConnectionsAdapter({ backendService: backend }).handlers) };
}
const rowOf = async (h, name) => (await h.run('connections.list')).connections.find((row) => row.name === name);

test('a program is tested only with the command this phone was shown, then approved, then switched on', async () => {
  const h = connections();
  assert.equal((await h.run('connections.add', { name: 'docs', transport: 'stdio', command: 'node', args: ['server one.js', '--mode', 'safe'] })).saved, true);
  const asked = await h.run('connections.test', { name: 'docs' });
  assert.deepEqual([asked.state, asked.command, asked.variables], ['confirm', ['node "server one.js" --mode safe'], []]);
  assert.equal(h.calls.inspected.length, 0, 'nothing ran yet');
  assert.equal((await h.run('connections.test', { name: 'docs', digest: 'd'.repeat(64) })).state, 'confirm', 'another digest is asked again');
  // An edit on the PC after the question makes it another question.
  await h.service.updateServer({ name: 'docs', server: { name: 'docs', transport: 'stdio', command: 'node', args: ['other.js'] } });
  const again = await h.run('connections.test', { name: 'docs', digest: asked.digest });
  assert.deepEqual([again.state, again.command], ['confirm', ['node other.js']]);
  await assert.rejects(h.run('connections.approve', { name: 'docs', tools_digest: TOOLS_DIGEST }), refused('stale_approval', 'revision'));
  assert.deepEqual(await h.run('connections.test', { name: 'docs', digest: again.digest }), { state: 'running' });
  await settle();
  const { test: seen } = await rowOf(h, 'docs');
  assert.deepEqual([seen.state, seen.tools, seen.tools_digest], ['done', ['search', 'open'], TOOLS_DIGEST]);
  assert.equal(h.calls.dialogs, 0, 'the PC asks nothing');
  await assert.rejects(h.run('connections.approve', { name: 'docs', tools_digest: 'e'.repeat(64) }), refused('stale_approval', 'revision'));
  await assert.rejects(h.run('connections.set_enabled', { name: 'docs', on: true }), (error) => error.reason === 'invalid_request');
  // A Test on the PC meanwhile found other tools: this phone's approval is not for those.
  const inspected = h.service.lastInspections.get('docs');
  h.service.lastInspections.set('docs', { ...inspected, toolsDigest: 'f'.repeat(64) });
  await assert.rejects(h.run('connections.approve', { name: 'docs', tools_digest: TOOLS_DIGEST }), refused('stale_approval', 'revision'));
  h.service.lastInspections.set('docs', inspected);
  assert.equal((await h.run('connections.approve', { name: 'docs', tools_digest: TOOLS_DIGEST })).saved, true);
  assert.equal((await h.run('connections.set_enabled', { name: 'docs', on: true })).saved, true);
  const row = await rowOf(h, 'docs');
  assert.deepEqual([row.approved, row.on, row.target, row.test], [true, true, 'node', null]);
  assert.equal((await h.run('connections.remove', { name: 'docs' })).saved, true);
  await assert.rejects(h.run('connections.remove', { name: 'docs' }), refused('not_found'));
});

test('no key, variable value or argument reaches a phone, and none is taken from it', async () => {
  const program = { name: 'rea', transport: 'stdio', command: 'npx', args: ['-y', 'agents'], env: { LOG_LEVEL: 'hush-value' } };
  const site = { name: 'site', transport: 'sse', url: 'https://mcp.example.test/sse?token=hush-query', auth: { kind: 'bearer', secret_ref: 'mcp:site' } };
  const h = connections({ rows: [approvedServer(program), approvedServer(site)] });
  const list = await h.run('connections.list');
  assert.ok(!/hush|agents/.test(JSON.stringify(list)));
  const row = list.connections.find((entry) => entry.name === 'site');
  assert.deepEqual([row.target, row.needs_key, row.has_key], ['https://mcp.example.test/sse', true, false]);
  const asked = await h.run('connections.test', { name: 'rea' });
  assert.deepEqual(asked.variables, ['LOG_LEVEL']);
  assert.ok(!JSON.stringify(asked).includes('hush'));
  await assert.rejects(h.run('connections.add', { name: 'p', transport: 'stdio', command: 'node', needs_key: true }), refused('invalid_request', 'key_on_pc'));
  await assert.rejects(h.run('connections.add', { name: 'p', transport: 'stdio', url: 'https://a.test' }), refused('invalid_request', 'bad_params'));
  await assert.rejects(h.run('connections.add', { name: 'p', transport: 'sse', url: 'https://a.test', command: 'node' }), refused('invalid_request', 'bad_params'));
  await assert.rejects(h.run('connections.add', { name: 'REA', transport: 'stdio', command: 'node' }), refused('invalid_request', 'duplicate_server_identity'));
});

test('a key typed into the arguments is shown as dots, and one sent from a phone is refused', async () => {
  const args = ['--api-key', 'hush1', '--port', '80', 'TOKEN=hush2', '--url=https://a.test/x?access_token=hush3&page=2', 'Authorization: hush4', 'https://me:hush5@a.test', 'ghp_hush6hush6hush6hush6', '--tokens', '-v'];
  const h = connections({ rows: [approvedServer({ name: 'odd', transport: 'stdio', command: 'node', args })] });
  const { command } = await h.run('connections.test', { name: 'odd' });
  assert.ok(!command.join().includes('hush'), command.join());
  for (const kept of ['--api-key •••', '--port 80', 'TOKEN=•••', 'page=2', '-v']) assert.ok(command.join().includes(kept), kept);
  const add = (more) => h.run('connections.add', { name: 'p', ...more });
  await assert.rejects(add({ transport: 'stdio', command: 'node', args: ['--api-key', 'abc'] }), refused('invalid_request', 'key_on_pc'));
  await assert.rejects(add({ transport: 'sse', url: 'https://a.test/sse?api_key=abc' }), refused('invalid_request', 'key_on_pc'));
  assert.equal((await add({ transport: 'stdio', command: 'npx', args: ['-y', '@scope/server', 'D:\\work', '--port=80'] })).saved, true);
});

test('a command that would read differently from what runs is shown with its marks, and one too long is refused', async () => {
  const h = connections({ rows: [approvedServer({ name: 'odd', transport: 'stdio', command: 'node', args: ['a\u202Ecod.js'] }),
    approvedServer({ name: 'long', transport: 'stdio', command: 'node', args: ['x'.repeat(2000), 'y'.repeat(2000), 'z'.repeat(2000)] })] });
  assert.deepEqual((await h.run('connections.test', { name: 'odd' })).command, ['node a\\u{202E}cod.js']);
  await assert.rejects(h.run('connections.test', { name: 'long' }), refused('invalid_request', 'command_too_long'));
});

test('a failed test says why in one word and leaves nothing to approve', async () => {
  const h = connections({ rows: [approvedServer({ name: 'docs', transport: 'stdio', command: 'node', args: [] })], inspection: () => { throw new Error('spawn C:\\secret failed'); } });
  const { digest } = await h.run('connections.test', { name: 'docs' });
  await h.run('connections.test', { name: 'docs', digest });
  await settle();
  const { test: seen } = await rowOf(h, 'docs');
  assert.equal(seen.state, 'failed');
  assert.match(seen.reason, /^[a-z_]+$/);
  await assert.rejects(h.run('connections.approve', { name: 'docs', tools_digest: TOOLS_DIGEST }), refused('stale_approval', 'revision'));
});

function models({ data = [{ id: 'local/a', label: 'A' }, { id: 'cloud/b', label: 'B', available: false }, { id: 'team/c', label: 'C' }], ...more } = {}) {
  const setupService = Object.assign(new EventEmitter(), {
    startOllamaPullPublic: ({ model }) => (model === 'bad name' ? { status: 'failed', code: 'invalid_model' } : { status: 'running' }),
    cancelOllamaPull: async ({ model }) => (model === 'qwen' ? { cancelled: true } : { code: 'not_found' }),
  });
  const calls = { loaded: [], unloaded: [], preferred: [], engine: [], listed: 0 };
  let clock = 1000;
  const engine = { answer: { state: 'ready' } };
  const pending = [];
  const backend = {
    currentModel: 'local/a', setupService, listModels: async () => { calls.listed += 1; return { data }; },
    loadModel: (id) => { calls.loaded.push(id); return new Promise((resolve, reject) => { pending.push({ resolve, reject }); }); },
    unloadModel: async (options) => { calls.unloaded.push(options); },
    runManagedEngineAction: async ({ kind, action, call }) => { calls.engine.push([kind, action]); return call(); },
    options: { getLlamaServerManager: () => ({ getStatus: () => ({ state: 'ready' }), restart: async () => engine.answer }) },
    ...more.backend,
  };
  const appServices = {
    offlineIntelligenceService: {
      getPreferredLocalModel: () => 'local/a',
      updateSettings: async ({ preferredLocalModel }) => { if (!preferredLocalModel.startsWith('local/')) throw new Error('no'); calls.preferred.push(preferredLocalModel); },
    },
    ...more.appServices,
  };
  const adapter = createRemoteModelsAdapter({ backendService: backend, appServices, now: () => clock });
  return { engine, later: (ms) => { clock += ms; }, calls, pending, setupService, adapter, run: runner(adapter.handlers) };
}

test('a load answers at once, one at a time, and says how it ended', async () => {
  const h = models();
  const status = await h.run('models.status');
  assert.deepEqual([status.current, status.default_model, status.models.map((row) => row.id), status.can_download_hf],
    ['local/a', 'local/a', ['local/a', 'cloud/b'], false]);
  assert.equal((await h.run('models.load', { model: 'local/a' })).job.state, 'running');
  await assert.rejects(h.run('models.unload'), refused('session_busy', 'engine_busy'));
  await settle();
  h.pending[0].reject(Object.assign(new Error('A response is running in D:\\private'), { code: 'MODEL_BUSY' }));
  await settle();
  assert.deepEqual((await h.run('models.status')).job, { action: 'load', model: 'local/a', state: 'failed', reason: 'busy' });
  await h.run('models.unload');
  await settle();
  assert.deepEqual([(await h.run('models.status')).job.state, h.calls.unloaded], ['done', [{ stopManagedServer: true }]]);
  await h.run('models.restart_engine');
  await settle();
  assert.deepEqual([h.calls.engine, (await h.run('models.status')).job.state], [[['llama-server', 'restart']], 'done']);
  h.engine.answer = { state: 'failed', lastError: 'x' };
  await h.run('models.restart_engine');
  await settle();
  assert.equal((await h.run('models.status')).job.state, 'failed', 'a server that did not come up is not called done');
  await assert.rejects(h.run('models.load', { model: 'cloud/b' }), refused('invalid_request', 'model_unavailable'));
  for (const model of ['team/c', 'nobody']) await assert.rejects(h.run('models.load', { model }), refused('not_found'), model);
  assert.deepEqual(await h.run('models.set_default', { model: 'local/a' }), { default_model: 'local/a' });
});

test('downloads are followed, cancelled and refused in fixed words', async () => {
  const hfCalls = [];
  const state = { state: 'running', repo: 'owner/name', versionId: 'q4', receivedBytes: 25, totalBytes: 100, reason: '' };
  const h = models({ appServices: { getHfDownloads: () => ({
    lister: { list: async (repo) => (repo === 'owner/gone' ? { ok: false, reason: 'not_gguf' } : { ok: true, repo, budgetMb: 8000, versions: [{ id: 'q4', downloadBytes: 100, fitsAtReference: true, path: 'D:\\models' }] }) },
    service: { status: () => state, start: async (input) => { hfCalls.push(input); return hfCalls.length > 1 ? { ok: false, reason: 'busy' } : { ok: true }; }, cancel: () => { state.state = 'idle'; } },
  }) } });
  await h.run('models.download', { model: 'qwen' });
  h.setupService.emit('model-pull-progress', { model: 'qwen', status: 'running', percent: 41.6, detail: 'from C:\\x' });
  assert.deepEqual((await h.run('models.status')).pulls, [{ model: 'qwen', state: 'running', percent: 42, reason: '' }]);
  // While something runs the phone asks often; the list of models behind it is read again only now and then.
  const read = h.calls.listed;
  await h.run('models.status');
  assert.equal(h.calls.listed, read);
  h.later(31_000);
  await h.run('models.status');
  assert.equal(h.calls.listed, read + 1);
  await assert.rejects(h.run('models.download', { model: 'bad name' }), refused('invalid_request', 'bad_model_name'));
  assert.deepEqual(await h.run('models.download_cancel', { model: 'qwen' }), { cancelled: true });
  await assert.rejects(h.run('models.download_cancel', { model: 'other' }), refused('invalid_request', 'not_running'));
  const versions = await h.run('models.hf_versions', { repo: 'https://huggingface.co/owner/name' });
  assert.deepEqual(versions, { repo: 'owner/name', versions: [{ version_id: 'q4', bytes: 100, fits: true }] });
  await assert.rejects(h.run('models.hf_versions', { repo: 'owner/gone' }), refused('invalid_request', 'hf_not_gguf'));
  await assert.rejects(h.run('models.hf_versions', { repo: 'https://elsewhere.test/a/b' }), refused('invalid_request', 'hf_invalid_repo'));
  await h.run('models.hf_download', { repo: 'owner/name', version_id: 'q4' });
  await assert.rejects(h.run('models.hf_download', { repo: 'owner/name', version_id: 'q4' }), refused('invalid_request', 'hf_busy'));
  assert.equal((await h.run('models.status')).hf_download.percent, 25);
  await h.run('models.hf_cancel');
  assert.equal((await h.run('models.status')).hf_download, null);
  h.adapter.dispose();
  assert.equal(h.setupService.listenerCount('model-pull-progress'), 0, 'nothing is followed once Remote Control is off');
});
