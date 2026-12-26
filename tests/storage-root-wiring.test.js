'use strict';

// new-test-file: row 216 phase 2, where main hands the storage root to each owner of a models, engines or runtimes
// folder (a new surface: no existing test file builds the engine IPC group or the backend wiring with a storage root
// resolved). The owners' own tests cover their paths; these pin that the wiring passes the root, and only for those
// folders: state stays in the profile folder.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const { applyStorageRoot, resetStorageRootForTests } = require('../services/main/storage-roots');
const { registerEngineIpcHandlers } = require('../services/main/ipc-registration/engines-ipc');
const { createBackendServiceWithDeps } = require('../services/main/backend-service-wiring');
const { ShellConfigService } = require('../services/shell-config-service');
const { createFakeSafeStorage } = require('./helpers/fake-safe-storage');
const { cleanupTrackedResources, trackDirectory } = require('./helpers/resource-cleanup');

test.afterEach(async () => {
  resetStorageRootForTests();
  await cleanupTrackedResources();
});

// A profile folder, and (when `separate`) a storage root named by the profile's shell-config.json, resolved the way
// main.js does it before any service exists.
function folders({ separate, parent = os.tmpdir() }) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'jenny-storage-wiring-')));
  trackDirectory(base);
  const userData = path.join(base, 'profile');
  const storage = path.join(base, 'volume', 'storage');
  fs.mkdirSync(userData);
  fs.mkdirSync(storage, { recursive: true });
  if (separate) fs.writeFileSync(path.join(userData, 'shell-config.json'), JSON.stringify({ storage: { modelsFolder: storage } }));
  const app = { getPath: () => userData, getVersion: () => '0.0.0-test', isReady: () => true, isPackaged: false, once() {}, exit() {} };
  applyStorageRoot({ app, dialog: { showErrorBox() {} }, autoStart: () => false });
  return { base, userData, storage, app };
}

function backendFor({ app, userData }) {
  const processRef = { env: {}, argv: [], platform: process.platform, resourcesPath: path.join(userData, 'resources'), cwd: () => path.join(userData, 'repo') };
  return createBackendServiceWithDeps({
    app, processRef, safeStorage: createFakeSafeStorage(), dialog: {}, shellConfigService: new ShellConfigService({ userDataPath: userData, env: {} }),
    personalityWorkspace: {}, toolExecutor: null, toolPermissionStore: null, attachmentAssetStore: null, artifactService: null,
    worktreeService: { describeStatus: () => ({ ok: true }) }, automationService: null, skillsService: { getBundledRoot: () => '', on: () => {} },
    mcpDiscoveryService: { setBackendService: () => {} }, setupService: null, usageHistory: null, logStore: null,
    getMainWindow: () => undefined, log: () => {}, shouldUsePackagedSidecarRuntime: () => false,
  });
}

const within = (parent, child) => path.relative(parent, child) !== '' && !path.relative(parent, child).startsWith('..') && !path.isAbsolute(path.relative(parent, child));

for (const separate of [true, false]) {
  test(`the engines, image engine and speech model live under the ${separate ? 'storage root' : 'profile folder'}`, async (t) => {
    const { userData, storage, app } = folders({ separate });
    const root = separate ? storage : userData;
    const created = backendFor({ app, userData });
    t.after(() => { created.dispose?.(); });
    const { backendService } = created;
    assert.equal(within(path.join(root, 'engines'), backendService.imageEngine.root), true, 'sdcpp');
    assert.equal(within(path.join(root, 'engines'), backendService.dictation.root), true, 'speech');
    assert.equal(backendService.ninferRuntime.enabled, true, 'NInfer is on by default');
    assert.equal(within(path.join(root, 'engines'), backendService.ninferRuntime.install.root), true, 'ninfer runtime');
    assert.equal(within(path.join(root, 'engines'), backendService.ninferRuntime.artifacts.modelsDir), true, 'ninfer models');
    if (separate) {
      assert.equal(fs.existsSync(path.join(userData, 'engines')), false, 'nothing of the engines is made in the profile folder');
    }
  });
}

test('the model scan lists the storage root\'s models folder when one is set', async () => {
  const { userData, storage, app } = folders({ separate: true });
  for (const [base, tag] of [[storage, 'in-storage'], [userData, 'in-profile']]) {
    fs.mkdirSync(path.join(base, 'models', tag), { recursive: true });
    fs.writeFileSync(path.join(base, 'models', tag, 'main.gguf'), 'main');
  }
  const handlers = new Map();
  const ipcMain = { handle: (channel, handler) => handlers.set(channel, handler), on() {}, removeHandler() {} };
  const backendService = { featureFlags: {}, getOllamaModelBlob: async () => null, listModelsForEngine: async () => ({ available: false, data: [] }) };
  const shellConfigService = { getState: () => ({ offlineIntelligence: { mode: 'auto' }, featureOverrides: {} }), getLocalEngines: () => ({ openaiCompatible: { managed: {} } }), on() {}, off() {} };
  const registered = registerEngineIpcHandlers(ipcMain, {
    app, backendService, shellConfigService, processRef: { env: {}, platform: process.platform, arch: process.arch, cwd: () => path.join(userData, 'repo') },
    dialog: {}, getMainWindow: () => null, getLlamaServerManager: () => null, attachmentAssetStore: null, sendBridgeEvent() {}, log() {},
    getMainLifecycle: () => null, workspaceAuthorization: { authorize: () => true, unauthorizedResult: () => ({ ok: false }) },
  });
  const listed = await registered.listLocalGgufs();
  assert.deepEqual(listed.map((entry) => entry.tag), ['in-storage']);
});

// The system temp folder sits under AppData, which the policy refuses anyway: this one is built in the checkout, or,
// for a worktree under `.claude` (a credential folder to the policy), in the folder that holds `.claude`.
function bindableParent() {
  const checkout = path.join(__dirname, '..');
  const segments = checkout.split(path.sep);
  const at = segments.findIndex((segment) => segment.toLowerCase() === '.claude');
  return at === -1 ? checkout : segments.slice(0, at).join(path.sep);
}

test('the Jenny chat may not bind a project folder inside or above a separate storage root', async () => {
  const { userData, storage, app } = folders({ separate: true, parent: bindableParent() });
  const created = backendFor({ app, userData });
  const { primaryChatPlacement } = created.backendService;
  created.backendService.primaryChatControls = { primarySessionId: () => 'sess_a' };
  const refusal = async (folder) => {
    const answer = await primaryChatPlacement.prepareCard({ session_id: 'sess_a', tool_call_id: 'call_a', name: 'Models', folder });
    return answer.ok ? null : answer.reason;
  };
  fs.mkdirSync(path.join(storage, 'models', 'qwen'), { recursive: true });
  const sibling = path.join(path.dirname(path.dirname(storage)), 'sibling-project');
  fs.mkdirSync(sibling);
  assert.equal(await refusal(path.join(storage, 'models', 'qwen')), 'protected_folder', 'inside the models folder');
  assert.equal(await refusal(storage), 'protected_folder', 'the root itself');
  assert.equal(await refusal(path.dirname(storage)), 'protected_folder', 'the folder above it');
  assert.equal(await refusal(sibling), null, 'a sibling stays bindable');
});
