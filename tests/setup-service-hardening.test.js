'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { SetupService } = require('../services/setup-service');
const { SetupEndpointService } = require('../services/setup-endpoint-service');
const { OllamaPullService } = require('../services/ollama-pull-service');
const {
  shouldRefreshManagedConfigForShellConfigReason,
  shouldBroadcastFeatureState,
} = require('../services/main/main-process-policy');
const { createConfigService } = require('./helpers/setup-service-test-support');

function fakeChild() {
  const child = new EventEmitter();
  child.pid = 4242;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  return child;
}

test('A1 updateState never persists completion; setupComplete:false still passes through', () => {
  const configService = createConfigService();
  const service = new SetupService({ configService });
  const state = service.updateState({
    setupComplete: true,
    setup_complete: true,
    completedAt: '2026-01-01T00:00:00.000Z',
    completed_at: '2026-01-01T00:00:00.000Z',
    seen: true,
  });
  const persisted = configService.getSetupState();
  assert.equal(persisted.setupComplete, false);
  assert.ok(!persisted.completedAt);
  assert.equal(persisted.seen, true, 'unrelated patch fields still persist');
  assert.equal(state.setup_complete, false);

  const done = createConfigService({ setup: { setupComplete: true, completedAt: '2026-01-01T00:00:00.000Z', steps: {} } });
  const doneService = new SetupService({ configService: done });
  doneService.updateState({ setupComplete: false });
  assert.equal(done.getSetupState().setupComplete, false);
});

test('A2 the factory-reset commit refreshes the managed config but stays a non-feature reason', () => {
  assert.equal(shouldRefreshManagedConfigForShellConfigReason('onboarding_reset'), true);
  assert.equal(shouldBroadcastFeatureState('onboarding_reset'), false);
});

test('A3 detectOllama probes only loopback hosts and drops userinfo', async () => {
  const urls = [];
  const fetchImpl = async (url) => { urls.push(String(url)); throw new Error('ECONNREFUSED'); };
  const service = new SetupService({
    configService: createConfigService(), fetchImpl, commandLookupImpl: async () => '', fileExists: () => false,
  });
  await service.detectOllama({ host: 'http://user:pw@example.com:11434' });
  await service.detectOllama({ host: 'http://user:pw@127.0.0.1:11500' });
  await service.detectOllama({ host: 'http://192.168.1.5:11434' });
  assert.deepEqual(urls, [
    'http://127.0.0.1:11434/api/version',
    'http://127.0.0.1:11500/api/version',
    'http://127.0.0.1:11434/api/version',
  ]);
});

test('A4 endpoint validation and Ollama detection refuse redirects', async () => {
  const inits = [];
  const endpoint = new SetupEndpointService({
    fetchImpl: async (_url, init) => { inits.push(init); throw new TypeError('fetch failed'); },
  });
  const result = await endpoint.validate({ engineType: 'vllm', apiUrl: 'http://127.0.0.1:8000/v1' });
  assert.equal(result.code, 'request_failed');
  assert.equal(inits[0].redirect, 'error');

  const detectInits = [];
  const service = new SetupService({
    configService: createConfigService(),
    fetchImpl: async (_url, init) => { detectInits.push(init); throw new Error('ECONNREFUSED'); },
    commandLookupImpl: async () => '',
    fileExists: () => false,
  });
  await service.detectOllama();
  assert.equal(detectInits[0].redirect, 'error');
});

test('A5 startOllamaPullPublic returns a structured failure for an invalid model name', () => {
  let spawned = 0;
  const service = new SetupService({
    configService: createConfigService(),
    spawnImpl: () => { spawned += 1; return fakeChild(); },
  });
  let result;
  assert.doesNotThrow(() => { result = service.startOllamaPullPublic({ model: 'bad name; rm -rf' }); });
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'invalid_tag');
  assert.equal(spawned, 0);
});

test('A6 pull dedupe treats an implicit tag as :latest without changing the spawned name', async () => {
  const spawns = [];
  const service = new OllamaPullService({
    spawnImpl: (_cmd, args) => { spawns.push(args); return fakeChild(); },
    killProcessTreeImpl: async () => ({ terminated: true }),
  });
  const first = service.start({ model: 'llama3' });
  const second = service.start({ model: 'llama3:latest' });
  assert.equal(second, first);
  assert.deepEqual(spawns, [['pull', 'llama3']]);
  const refused = await service.delete({ model: 'llama3:latest' });
  assert.equal(refused.code, 'pull_in_progress');
  const cancelled = await service.cancel({ model: 'llama3:latest' });
  assert.equal(cancelled.status, 'cancelled');
});

test('A6 namespaced and hosted names stay distinct from their latest siblings', () => {
  const spawns = [];
  const service = new OllamaPullService({
    spawnImpl: (_cmd, args) => { spawns.push(args[1]); return fakeChild(); },
  });
  service.start({ model: 'hf.co/org/repo:Q4' });
  service.start({ model: 'org/model' });
  service.start({ model: 'org/model:latest' });
  assert.deepEqual(spawns, ['hf.co/org/repo:Q4', 'org/model']);
  service.signalActive();
});

// Row 191 C2: "Local only" stops Ollama install and model pull in the main process.
const LOCAL_ONLY_TEXT = 'Local only is on, so Jenny downloads nothing.';

function installManifest(sizeBytes) {
  return {
    source: 'ollama.com',
    url: 'https://example.test/OllamaSetup.exe',
    version: '1.2.3',
    minimumSupportedVersion: '1.2.3',
    sizeBytes,
    sha256: 'a'.repeat(64),
    license: 'MIT',
    manualFallbackUrl: 'https://ollama.com/download/windows',
  };
}

test('C2 installOllama refuses with local_only and contacts nothing while Local only is on', async () => {
  const { OllamaInstallService } = require('../services/ollama-install-service');
  let fetched = 0;
  let spawned = 0;
  const service = new OllamaInstallService({
    manifest: installManifest(30),
    platform: 'win32',
    arch: 'x64',
    fetchImpl: async () => { fetched += 1; throw new Error('must not fetch'); },
    spawnImpl: () => { spawned += 1; return fakeChild(); },
    isLocalOnly: () => true,
  });
  const result = await service.installOllama({ confirmed: true });
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'local_only');
  assert.equal(result.summary, LOCAL_ONLY_TEXT);
  assert.equal(fetched, 0);
  assert.equal(spawned, 0);
});

test('C2 an install in flight stops at the next progress tick when Local only turns on', async () => {
  const { OllamaInstallService } = require('../services/ollama-install-service');
  let localOnly = false;
  let spawned = 0;
  const service = new OllamaInstallService({
    manifest: installManifest(30),
    platform: 'win32',
    arch: 'x64',
    spawnImpl: () => { spawned += 1; return fakeChild(); },
    isLocalOnly: () => localOnly,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: { get: () => '30' },
      body: (async function* body() {
        yield Buffer.alloc(10);
        localOnly = true; // the owner flips the switch mid-download
        yield Buffer.alloc(10);
        yield Buffer.alloc(10);
      })(),
    }),
  });
  const result = await service.installOllama({ confirmed: true });
  assert.equal(result.code, 'local_only');
  assert.notEqual(result.status, 'completed');
  assert.equal(spawned, 0, 'the installer never runs');
});

test('C2 a pull refuses with local_only and spawns nothing while Local only is on', () => {
  let spawned = 0;
  let daemonStarts = 0;
  const service = new SetupService({
    configService: createConfigService(),
    spawnImpl: () => { spawned += 1; return fakeChild(); },
    getBackendService: () => { daemonStarts += 1; return null; },
    isLocalOnly: () => true,
  });
  const result = service.startOllamaPullPublic({ model: 'qwen3:8b' });
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'local_only');
  assert.equal(result.error, LOCAL_ONLY_TEXT);
  assert.equal(result.model, 'qwen3:8b');
  const direct = service.startOllamaPull({ model: 'qwen3:8b' });
  assert.equal(direct.code, 'local_only');
  assert.equal(spawned, 0);
  assert.equal(daemonStarts, 0);
});

test('C2 a pull in flight is stopped when Local only turns on', async () => {
  let localOnly = false;
  const child = fakeChild();
  const killed = [];
  const service = new OllamaPullService({
    spawnImpl: () => child,
    killProcessTreeImpl: async (pid) => { killed.push(pid); return { terminated: true }; },
    isLocalOnly: () => localOnly,
  });
  const entry = service.start({ model: 'qwen3:8b' });
  assert.equal(entry.status, 'running');
  localOnly = true;
  child.stdout.emit('data', 'pulling 1234abcd... 10% ▕█   ▏ 1.0 GB/10 GB\n');
  const settled = await entry.promise;
  assert.equal(settled.status, 'failed');
  assert.equal(settled.code, 'local_only');
  assert.deepEqual(killed, [4242]);
});
