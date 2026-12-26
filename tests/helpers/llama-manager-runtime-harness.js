'use strict';

// The llama-server manager over a fake lifecycle, for the per-model build tests
// (llama-server-manager-runtime.test.js) and row 262's recovery tests
// (llama-server-manager-load-recovery.test.js). Callers register cleanupTrackedResources in afterEach.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createLlamaServerManager } = require('../../services/main/llama-server-manager');
const { resolveLlamaServerSettings } = require('../../services/backend/backend-config');
const { trackDirectory } = require('./resource-cleanup');

const EXE = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
const TAG = 'ternary-bonsai-2-27b-pq2_0';
const KEY = 'ternary-bonsai-2-27b-pq2-0';
const BUNDLED = path.join(os.tmpdir(), 'jenny-bundled-never-created', EXE);

function makeRuntimes() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-manager-runtime-'));
  trackDirectory(root);
  const make = (folder) => {
    fs.mkdirSync(path.join(root, folder), { recursive: true });
    const file = path.join(root, folder, EXE);
    fs.writeFileSync(file, '');
    return file;
  };
  return {
    fork: make('llama-prism-b10683-cuda13.3'),
    other: make('llama-b10800'),
    missing: path.join(root, 'llama-renamed-away', EXE),
    model: path.join(root, 'models', 'Ternary-Bonsai-2-27B-PQ2_0.gguf'),
    model2: path.join(root, 'models2', 'Ternary-Bonsai-2-27B-PQ2_0.gguf'),
  };
}

const MTP_ACCEL = { mode: 'mtp', reason: 'mtp', extraArgs: ['--spec-type', 'draft-mtp'], drafter: '', vramHeadroomMb: 0 };

function makeHarness({
  managed = { enabled: true, perModel: {} },
  settings = {},
  // The real env/persisted-config resolution instead of the fixed fake below.
  realSettings = false,
  env = {},
  accel = null,
  acceleration = null,
  // Called before each spawn with (options, callIndex); may throw to fail it.
  onStart = null,
  // A stand-in runtime chooser (row 262); the real one, flag off, otherwise.
  chooser = null,
} = {}) {
  const launches = [];
  const logs = [];
  const resolverCalls = [];
  let nextPid = 500;
  const state = { managed };
  const lifecycle = {
    reuseNext: false,
    lastHandle: null,
    async startLlamaServer(options) {
      launches.push(options);
      if (onStart) onStart(options, launches.length - 1);
      const pid = nextPid++;
      const reused = lifecycle.reuseNext;
      lifecycle.reuseNext = false;
      // As the real lifecycle: what a reused server loaded is not known, so one asked for a projector is refused.
      if (reused && options.projectorPath) throw new Error('llama_server_port_busy_no_mmproj');
      lifecycle.lastHandle = {
        pid: reused ? 0 : pid,
        baseUrl: `http://127.0.0.1:${options.port}/v1`,
        reused,
        mmproj: reused ? 'unknown' : (options.projectorPath || ''),
        apiKey: reused ? '' : `key-${pid}`,
        onExit: options.onExit,
        async stop() { return { confirmed: true }; },
        stopSync() {},
      };
      return lifecycle.lastHandle;
    },
    resolveBinaryPath: () => BUNDLED,
    resolveGgufPath: () => ({ path: '', projectorPath: '' }),
    resolveProjectorPath: () => '',
    sweepStaleApiKeyFiles() {},
  };
  const manager = createLlamaServerManager({
    processRef: { env: { ...env }, resourcesPath: '' },
    rootDir: os.tmpdir(),
    userDataPath: os.tmpdir(),
    getShellConfigService: () => ({
      getLocalEngines: () => ({ openaiCompatible: { port: 8033, apiUrl: '', acceleration, managed: state.managed } }),
      getState: () => ({ featureOverrides: {} }),
    }),
    log: (level, event, details) => logs.push({ level, event, details }),
    lifecycle,
    resolveLaunchAccelerationImpl: (options) => {
      resolverCalls.push(options);
      return accel || { mode: 'off', reason: 'disabled', extraArgs: [], drafter: '', vramHeadroomMb: 0 };
    },
    resolveSettingsImpl: realSettings
      ? (args) => resolveLlamaServerSettings({ ...args, repoRoot: path.resolve(__dirname, '..', '..') })
      : () => ({
        autostart: true, binaryOverride: '', host: '127.0.0.1', port: 8033, profileId: '', profile: null,
        profileError: '', modelPathOverride: '', modelTagOverride: '', readinessTimeoutMs: 1000, ...settings,
      }),
    buildFeatureFlagsImpl: () => ({ llama_server_acceleration: true }),
    ...(chooser ? { createRuntimeChooserImpl: () => chooser } : {}),
  });
  return { manager, launches, logs, resolverCalls, lifecycle, state };
}

function entry(extra = {}) {
  return { engine: 'llama-server', tag: TAG, modelPath: '', mtp: { mode: 'off', draftNMax: 4 }, ...extra };
}

module.exports = { BUNDLED, EXE, KEY, MTP_ACCEL, TAG, entry, makeHarness, makeRuntimes };
