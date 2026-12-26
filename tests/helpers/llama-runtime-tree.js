'use strict';

// Shared fixtures for the automatic-build tests (llama-server-runtime-choice.test.js and
// llama-server-projector-recovery.test.js): a folder tree of fake builds and the runtime IPC
// handlers over a live chooser. Callers register cleanupTrackedResources in afterEach.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createRuntimeChooser } = require('../../services/main/llama-server-runtime-choice');
const { createRuntimePickRegistry } = require('../../services/main/llama-server-runtime');
const { registerLlamaServerRuntimeIpcHandlers } = require('../../services/main/llama-server-runtime-ipc-handlers');
const { getBridgeChannel } = require('../../services/ipc-contract');
const { trackDirectory } = require('./resource-cleanup');

const EXE = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
const TAG = 'lfm3-omni-2b-uncensored.f16';
const KEY = 'lfm3-omni-2b-uncensored-f16';

// A folder tree of fake builds. `reads` names the architectures each build's
// library "carries"; the injected arch answer reads it, so the tests do not
// depend on the Windows-only 'no' of the real library scan.
function makeTree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-runtime-choice-'));
  trackDirectory(root);
  const reads = new Map();
  const builds = new Map();
  const make = (rel, build, archs) => {
    const file = path.join(root, rel, EXE);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
    reads.set(file.toLowerCase(), archs);
    builds.set(file.toLowerCase(), build);
    return file;
  };
  const model = path.join(root, 'models', 'LFM3-Omni-2B-Uncensored.f16.gguf');
  fs.mkdirSync(path.dirname(model), { recursive: true });
  fs.writeFileSync(model, '');
  const archSupportImpl = (binaryPath, architecture) => {
    const archs = reads.get(String(binaryPath).toLowerCase());
    if (!archs || !architecture) return 'unknown';
    if (archs === 'unknown') return 'unknown';
    return archs.includes(architecture) ? 'yes' : 'no';
  };
  const validateCalls = [];
  const validateImpl = async (candidate) => {
    validateCalls.push(candidate);
    const build = builds.get(String(candidate).toLowerCase());
    return build ? { ok: true, build } : { ok: false, reason: 'runtime_probe_failed' };
  };
  return { root, make, model, archSupportImpl, validateImpl, validateCalls, builds };
}

const TRUSTED = { sender: 'main-window' };
const allowMainWindow = {
  authorize: (event) => event === TRUSTED,
  unauthorizedResult: () => ({ ok: false, authorized: false, code: 'ipc_sender_unauthorized' }),
};

function ipcHarness({
  tree, managed, bundled, dialogResult = { canceled: true, filePaths: [] }, authorization = allowMainWindow, flagOn = true,
  runtimeDownload = null,
}) {
  const handlers = new Map();
  const state = { managed };
  const shellConfigService = {
    getState: () => ({ featureOverrides: {} }),
    getLocalEngines: () => ({ openaiCompatible: { managed: state.managed } }),
    updateManagedLlamaServer(patch) {
      state.managed = { ...state.managed, perModel: { ...state.managed.perModel, ...patch.perModel } };
    },
  };
  // The chooser reads the live settings, as the manager's does.
  const runtimeChooser = createRuntimeChooser({
    getManaged: () => state.managed, resolveBundledPath: () => bundled, isEnabled: () => true,
    readArchitecture: () => 'lfm3', validateImpl: tree.validateImpl, archSupportImpl: tree.archSupportImpl,
    catalog: { minBuildFor: () => 0, refresh: async () => { state.catalogRefreshes = (state.catalogRefreshes || 0) + 1; } },
  });
  const manager = {
    runtimeChooser, runtimeFolderPicks: createRuntimePickRegistry(), getStatus: () => ({ lastError: state.lastError || '' }),
  };
  const dialogCalls = [];
  registerLlamaServerRuntimeIpcHandlers({ handle: (channel, handler) => handlers.set(channel, handler) }, {
    getManager: () => manager,
    shellConfigService,
    getMainWindow: () => 'main-window',
    dialogImpl: { showOpenDialog: async (win, options) => { dialogCalls.push(options); return dialogResult; } },
    authorization,
    env: { JENNY_ENABLE_AUTO_RUNTIME_PICK: flagOn ? '1' : '0' },
    validateImpl: tree.validateImpl,
    runtimeDownload,
  });
  const call = (method, payload, event = TRUSTED) => handlers.get(getBridgeChannel(method, 'invoke'))(event, payload);
  return { call, manager, state, dialogCalls };
}

module.exports = { EXE, KEY, TAG, TRUSTED, ipcHarness, makeTree };
