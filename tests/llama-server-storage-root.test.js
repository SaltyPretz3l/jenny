'use strict';

// new-test-file: row 216 phase 2, the storage root for the llama-server chain. The lifecycle, the manager and the
// runtime chooser use the profile folder for state (pid file, key files, the catalog cache) AND for the models and
// runtimes folders, so each takes a `storageRoot` option for the second use only; the existing files for those three
// are at the 600-line cap.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const { createRuntimeChooser } = require('../services/main/llama-server-runtime-choice');
const { createLlamaServerManager } = require('../services/main/llama-server-manager');
const { DEFAULT_CATALOG_PATH, CACHE_FILENAME } = require('../services/llama-server-runtime-catalog');
const { startLlamaServer } = require('../services/llama-server-lifecycle');
const { cleanupTrackedResources, trackDirectory } = require('./helpers/resource-cleanup');
const { FakeChildProcess, getClosedPort, makeUserDataDir } = require('./helpers/llama-server-lifecycle-fixtures');

test.afterEach(async () => {
  await cleanupTrackedResources();
});

const tempDir = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  trackDirectory(dir);
  return dir;
};

test('a launch finds the model under the storage root and keeps its pid and key files in the profile folder', async () => {
  const userDataPath = makeUserDataDir('jenny-llama-profile-');
  const storageRoot = makeUserDataDir('jenny-llama-storage-');
  const modelDir = path.join(storageRoot, 'models', 'qwen3_0.5b');
  fs.mkdirSync(modelDir, { recursive: true });
  fs.writeFileSync(path.join(modelDir, 'Qwen3-0.5B.gguf'), '');
  fs.mkdirSync(path.join(userDataPath, 'models', 'qwen3_0.5b'), { recursive: true });
  fs.writeFileSync(path.join(userDataPath, 'models', 'qwen3_0.5b', 'Profile-Copy.gguf'), '');
  const port = await getClosedPort();
  let spawned = null;
  await assert.rejects(startLlamaServer({
    modelTag: 'qwen3:0.5b', binaryPath: path.join(userDataPath, 'llama-server.exe'), userDataPath, storageRoot, port,
    readinessTimeoutMs: 1, readinessPollIntervalMs: 1, platform: 'win32',
    spawnImpl: (_command, args) => {
      spawned = { model: args[args.indexOf('-m') + 1], keyFile: args[args.indexOf('--api-key-file') + 1] };
      return new FakeChildProcess(42003);
    },
    spawnSyncImpl: () => ({ status: 0 }),
    isProcessAliveImpl: () => false,
  }), /llama_server_readiness_timeout/);
  assert.equal(spawned.model, path.join(modelDir, 'Qwen3-0.5B.gguf'));
  assert.equal(path.dirname(spawned.keyFile), userDataPath, 'the key file is state: it stays in the profile folder');
});

test('without a storage root the launch looks in the profile folder as before', async () => {
  const userDataPath = makeUserDataDir('jenny-llama-profile-');
  const modelDir = path.join(userDataPath, 'models', 'qwen3_0.5b');
  fs.mkdirSync(modelDir, { recursive: true });
  fs.writeFileSync(path.join(modelDir, 'Qwen3-0.5B.gguf'), '');
  const port = await getClosedPort();
  let model = '';
  await assert.rejects(startLlamaServer({
    modelTag: 'qwen3:0.5b', binaryPath: path.join(userDataPath, 'llama-server.exe'), userDataPath, port,
    readinessTimeoutMs: 1, readinessPollIntervalMs: 1, platform: 'win32',
    spawnImpl: (_command, args) => { model = args[args.indexOf('-m') + 1]; return new FakeChildProcess(42004); },
    spawnSyncImpl: () => ({ status: 0 }),
    isProcessAliveImpl: () => false,
  }), /llama_server_readiness_timeout/);
  assert.equal(model, path.join(modelDir, 'Qwen3-0.5B.gguf'));
});

function managerHarness(options = {}) {
  const launches = [];
  const resolved = [];
  const accelerationCalls = [];
  const sweeps = [];
  const lifecycle = {
    async startLlamaServer(launch) {
      launches.push(launch);
      return { pid: 7, baseUrl: `http://127.0.0.1:${launch.port}`, reused: false, mmproj: '', apiKey: 'k',
        onExit: launch.onExit, async stop() { return { confirmed: true }; }, stopSync() {} };
    },
    resolveGgufPath: (lookup) => { resolved.push(lookup); return { path: '', projectorPath: '' }; },
    resolveProjectorPath: () => '',
    sweepStaleApiKeyFiles: (dir) => sweeps.push(dir),
  };
  const settings = {
    autostart: true, binaryOverride: '', host: '127.0.0.1', port: 8033, profileId: '', profile: null, profileError: '',
    modelPathOverride: '', modelTagOverride: '', readinessTimeoutMs: 1000,
  };
  const manager = createLlamaServerManager({
    processRef: { env: {}, resourcesPath: '' }, rootDir: 'G:/repo', userDataPath: 'G:/userData', ...options,
    getShellConfigService: () => ({
      getLocalEngines: () => ({ startupModelLoad: true, openaiCompatible: { port: 8033, apiUrl: '', acceleration: null, managed: null } }),
      getState: () => ({ featureOverrides: {} }),
    }),
    log: () => {}, lifecycle,
    resolveLaunchAccelerationImpl: (call) => { accelerationCalls.push(call); return { mode: 'off', reason: 'flag_off', extraArgs: [], drafter: '', vramHeadroomMb: 0 }; },
    planLaunchMemoryImpl: async (call) => ({ contextSize: call.requestedContext, extraArgs: [], reason: 'fit_tool_missing' }),
    resolveSettingsImpl: () => settings,
    buildFeatureFlagsImpl: () => ({ llama_server_acceleration: false }),
  });
  return { manager, launches, resolved, accelerationCalls, sweeps };
}

test('the manager searches the storage root for models and keeps the profile folder for state', async () => {
  const h = managerHarness({ storageRoot: () => 'D:/Jenny' });
  await h.manager.ensureRunning({ modelTag: 'gemma4:12b' });
  assert.equal(h.launches.length, 1);
  assert.equal(h.launches[0].storageRoot, 'D:/Jenny', 'the launch carries the root the lifecycle searches');
  assert.equal(h.launches[0].userDataPath, 'G:/userData', 'pid and key files stay with the profile');
  assert.ok(h.accelerationCalls.length >= 1);
  assert.ok(h.accelerationCalls.every((call) => call.userDataPath === 'D:/Jenny'), 'the acceleration probe resolves the model there');
  assert.ok(h.resolved.every((lookup) => lookup.userDataPath === 'D:/Jenny'), 'the projector lookup too');
  h.manager.stopSync?.();
});

test('without a storage root the manager behaves as before: everything under the profile folder', async () => {
  const h = managerHarness();
  await h.manager.ensureRunning({ modelTag: 'gemma4:12b' });
  assert.equal(h.launches[0].userDataPath, 'G:/userData');
  assert.equal(h.launches[0].storageRoot || 'G:/userData', 'G:/userData');
  assert.ok(h.accelerationCalls.every((call) => call.userDataPath === 'G:/userData'));
});

const EXE = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';

test('the runtime chooser reads builds from the storage root and the catalog cache from the profile folder', async () => {
  const profile = tempDir('jenny-chooser-profile-');
  const root = tempDir('jenny-chooser-root-');
  const build = (home, name) => {
    const file = path.join(home, 'runtimes', name, EXE);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
    return file;
  };
  const inRoot = build(root, 'b12100-cpu');
  const inProfile = build(profile, 'b12000-cpu');
  const bundled = JSON.parse(fs.readFileSync(DEFAULT_CATALOG_PATH, 'utf8'));
  fs.writeFileSync(path.join(profile, CACHE_FILENAME), JSON.stringify({ ...bundled, build: bundled.build + 1, release: `b${bundled.build + 1}` }));
  const probed = [];
  const chooser = createRuntimeChooser({
    userDataPath: () => profile, storageRoot: () => root, getManaged: () => ({}), resolveBundledPath: () => '',
    isEnabled: () => true, validateImpl: async (file) => { probed.push(file.toLowerCase()); return { ok: true, build: 12100 }; },
    archSupportImpl: () => 'unknown',
  });
  await chooser.prepare();
  assert.ok(probed.includes(inRoot.toLowerCase()), 'the build under the storage root is trusted');
  assert.equal(probed.includes(inProfile.toLowerCase()), false, 'the profile folder is not searched for builds');
  assert.equal(chooser.catalog.current().build, bundled.build + 1, 'the catalog cache is still read from the profile folder');
});

test('without a storage root the chooser searches the profile folder as before', async () => {
  const profile = tempDir('jenny-chooser-profile-');
  const file = path.join(profile, 'runtimes', 'b12000-cpu', EXE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  const probed = [];
  const chooser = createRuntimeChooser({
    userDataPath: () => profile, getManaged: () => ({}), resolveBundledPath: () => '', isEnabled: () => true,
    validateImpl: async (candidate) => { probed.push(candidate.toLowerCase()); return { ok: true, build: 12000 }; },
    archSupportImpl: () => 'unknown',
  });
  await chooser.prepare();
  assert.deepEqual(probed, [file.toLowerCase()]);
});
