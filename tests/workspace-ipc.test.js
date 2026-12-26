const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const test = require('node:test');
const assert = require('node:assert/strict');

// main.js claims the desktop profile under userData at load: keep that marker out of the repo.
const USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-workspace-ipc-userdata-'));
test.after(() => fs.rmSync(USER_DATA, { recursive: true, force: true }));

function loadWithElectronMock(modulePath, electronMock) {
  const resolvedPath = require.resolve(modulePath);
  const originalLoad = Module._load;
  delete require.cache[resolvedPath];
  Module._load = function mockedLoad(request, parent, isMain) {
    if (request === 'electron') {
      return electronMock;
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    return require(resolvedPath);
  } finally {
    Module._load = originalLoad;
    delete require.cache[resolvedPath];
  }
}

function createElectronMock() {
  return {
    app: {
      getPath: () => USER_DATA,
      // Real Electron has setPath, and main.js calls it when JENNY_USER_DATA_DIR
      // is set -- which dev:agent, smoke:gui and capture-ui all export. getPath
      // stays fixed on purpose: nothing here tests profile overriding.
      setPath() {},
      whenReady: () => ({ then() {} }),
      on() {},
      quit() {},
      exit() {},
      setAppUserModelId() {},
    },
    BrowserWindow: {
      getAllWindows: () => [],
    },
    clipboard: { writeText() {} },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    globalShortcut: { register() { return false; }, unregister() {} },
    ipcMain: { handle() {} },
    nativeImage: {},
    powerMonitor: { on() {}, removeListener() {} },
    safeStorage: {
      isEncryptionAvailable: () => false,
      encryptString: (value) => Buffer.from(String(value || ''), 'utf8'),
      decryptString: (buffer) => Buffer.from(buffer).toString('utf8'),
    },
    shell: { openPath() {}, showItemInFolder() {} },
  };
}

test('workspace IPC handlers delegate round-trip state through shell config service', async () => {
  const handlers = new Map();
  const ipcRegistration = require('../services/main/ipc-handler-registration');
  const shellConfigService = {
    getWorkspaceState() {
      return { activeSessionId: 'sess_1', openSessionIds: ['sess_1'] };
    },
    updateWorkspaceState(patch) {
      return {
        activeSessionId: Object.prototype.hasOwnProperty.call(patch, 'activeSessionId')
          ? patch.activeSessionId
          : 'sess_1',
        openSessionIds: Object.prototype.hasOwnProperty.call(patch, 'openSessionIds')
          ? patch.openSessionIds
          : ['sess_1'],
      };
    },
  };

  ipcRegistration.registerWorkspaceIpcHandlers({
    handle(channel, handler) {
      handlers.set(channel, handler);
    },
  }, shellConfigService, { authorization: { authorize: () => true } });

  assert.deepEqual(await handlers.get('workspace:get-state')(), {
    activeSessionId: 'sess_1',
    openSessionIds: ['sess_1'],
  });
  assert.deepEqual(await handlers.get('workspace:update-state')(null, {
    activeSessionId: null,
    openSessionIds: ['sess_2', 'sess_3'],
  }), {
    activeSessionId: null,
    openSessionIds: ['sess_2', 'sess_3'],
  });
});

test('workspace-root IPC exposes two-phase transitions and legacy aliases stay prepare-only', async () => {
  const handlers = new Map();
  const ipcRegistration = require('../services/main/ipc-handler-registration');
  const calls = [];
  const context = { rootPath: 'G:/workspace/project', rootId: 'root-1', generation: 4, phase: 'ready' };

  ipcRegistration.registerWorkspaceRootIpcHandlers({
    handle(channel, handler) {
      handlers.set(channel, handler);
    },
  }, {
    authorization: { authorize: () => true },
    getState() {
      return {
        workspaceRoot: 'G:/workspace/project',
        workspaceRootStatus: {
          state: 'ready',
          message: 'Workspace root is configured.',
        },
      };
    },
    captureContext() {
      calls.push('capture');
      return context;
    },
    prepareChoose() {
      calls.push('prepareChoose');
      return { prepared: true, transitionId: 'transition-1' };
    },
    prepareClear() {
      calls.push('prepareClear');
      return { prepared: true, transitionId: 'transition-2' };
    },
    prepareProject(payload) {
      calls.push(['prepareProject', payload]);
      return { prepared: true, transitionId: 'transition-3' };
    },
    commit(payload) {
      calls.push(['commit', payload]);
      return { committed: true, context };
    },
    cancel(payload) {
      calls.push(['cancel', payload]);
      return { canceled: true, context };
    },
  });

  assert.deepEqual(await handlers.get('workspace-root:get-state')(), {
    workspaceRoot: 'G:/workspace/project',
    workspaceRootStatus: {
      state: 'ready',
      message: 'Workspace root is configured.',
    },
  });
  assert.deepEqual(await handlers.get('workspace-root:capture-context')(), context);
  assert.deepEqual(await handlers.get('workspace-root:prepare-choose')(), {
    prepared: true,
    transitionId: 'transition-1',
  });
  assert.deepEqual(await handlers.get('workspace-root:prepare-clear')(), {
    prepared: true,
    transitionId: 'transition-2',
  });
  assert.deepEqual(await handlers.get('workspace-root:prepare-project')(null, { project_id: 'project_a' }), {
    prepared: true,
    transitionId: 'transition-3',
  });
  assert.deepEqual(await handlers.get('workspace-root:commit')(null, {
    transitionId: 'transition-1',
    terminateProcesses: true,
  }), { committed: true, context });
  assert.deepEqual(await handlers.get('workspace-root:cancel')(null, {
    transitionId: 'transition-2',
  }), { canceled: true, context });
  assert.deepEqual(calls, [
    'capture',
    'prepareChoose',
    'prepareClear',
    ['prepareProject', { project_id: 'project_a' }],
    ['commit', { transitionId: 'transition-1', terminateProcesses: true }],
    ['cancel', { transitionId: 'transition-2' }],
  ]);
});

test('workspace IDE debounced updates require the exact ready root context', async () => {
  const handlers = new Map();
  const { registerWorkspaceIpcHandlers } = require('../services/main/ipc-handler-registration');
  let context = { rootPath: 'G:/one', rootId: 'root_111111111111111111111111', generation: 3, phase: 'ready' };
  const writes = [];
  let touches = 0;
  const state = {
    openTabs: [{ path: 'one.txt' }],
    activeTabPath: 'one.txt',
    expandedDirs: [],
    activeStageSurface: 'editor',
    previewPath: '',
    fontSize: 13,
  };
  const configService = {
    getWorkspaceState: () => ({}),
    updateWorkspaceState: () => ({}),
    touchWorkspaceIdeRoot: () => {
      touches += 1;
      return { ...state };
    },
    getWorkspaceIdeState: () => ({ ...state }),
    getWorkspaceIdeStore: () => ({ preferences: { fontSize: state.fontSize } }),
    updateWorkspaceIdePreferences: (patch) => ({ ...state, ...patch }),
    updateWorkspaceIdeState: (rootId, patch) => {
      writes.push([rootId, patch]);
      Object.assign(state, patch);
      return { ...state };
    },
  };
  registerWorkspaceIpcHandlers({
    handle(channel, handler) { handlers.set(channel, handler); },
  }, configService, { authorization: { authorize: () => true }, getRootContext: () => context });

  const update = handlers.get('workspace-ide:update-state');
  const preferenceUpdate = await handlers.get('workspace-ide:update-settings')(null, { fontSize: 18 });
  assert.equal(preferenceUpdate.updated, true);
  assert.equal(preferenceUpdate.fontSize, 18);
  const stale = await update(null, {
    expectedRootId: context.rootId,
    expectedGeneration: 2,
    rootState: { openTabs: [{ path: 'stale.txt' }] },
  });
  assert.equal(stale.updated, false);
  assert.equal(stale.code, 'stale_root_context');
  assert.deepEqual(writes, []);

  const accepted = await update(null, {
    expectedRootId: context.rootId,
    expectedGeneration: 3,
    preferences: { fontSize: 16, openTabs: [{ path: 'wrong-bucket.txt' }] },
    rootState: {
      openTabs: [{ path: 'fresh.txt' }],
      activeTabPath: 'fresh.txt',
      fontSize: 40,
    },
  });
  assert.equal(accepted.updated, true);
  assert.equal(writes.length, 1);
  assert.equal(writes[0][0], context.rootId);
  assert.equal(writes[0][1].fontSize, 16);
  assert.deepEqual(writes[0][1].openTabs, [{ path: 'fresh.txt' }]);

  const malformedPayloads = [
    null,
    [],
    { expectedGeneration: 3 },
    { expectedRootId: context.rootId, expectedGeneration: '3' },
    { expectedRootId: context.rootId, expectedGeneration: 3.5 },
    { expectedRootId: context.rootId, expectedGeneration: -1 },
    { expectedRootId: context.rootId, expectedGeneration: 3, preferences: [] },
    { expectedRootId: context.rootId, expectedGeneration: 3, rootState: [] },
  ];
  for (const payload of malformedPayloads) {
    const invalid = await update(null, payload);
    assert.equal(invalid.updated, false);
    assert.equal(invalid.code, 'invalid_payload');
  }
  assert.equal(writes.length, 1);

  context = { ...context, generation: 4, phase: 'transitioning' };
  const transitioning = await update(null, {
    expectedRootId: context.rootId,
    expectedGeneration: 4,
    rootState: { openTabs: [] },
  });
  assert.equal(transitioning.updated, false);
  assert.equal(transitioning.code, 'root_transitioning');
  assert.equal(writes.length, 1);

  const duringTransition = await handlers.get('workspace-ide:get-state')();
  assert.equal(duringTransition.ok, false);
  assert.equal(duringTransition.code, 'root_transitioning');
  assert.equal(touches, 0);

  context = { ...context, phase: 'error' };
  const duringRecovery = await handlers.get('workspace-ide:get-state')();
  assert.equal(duringRecovery.ok, false);
  assert.equal(duringRecovery.code, 'root_recovery_required');
  assert.equal(touches, 0);
});

test('workspace IDE IPC reports a future-schema write refusal and preserves bytes', async () => {
  const handlers = new Map();
  const { registerWorkspaceIpcHandlers } = require('../services/main/ipc-handler-registration');
  const { CONFIG_VERSION, ShellConfigService } = require('../services/shell-config-service');
  const { workspaceRootId } = require('../services/workspace-root-identity');
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-workspace-ipc-future-'));
  const workspaceRoot = 'G:/future-workspace';
  const rootId = workspaceRootId(workspaceRoot);
  const configPath = path.join(userDataPath, 'shell-config.json');
  const rawText = JSON.stringify({
    version: CONFIG_VERSION + 1,
    toolsWorkspaceRoot: workspaceRoot,
    workspaceIde: {
      preferences: { fontSize: 14 },
      rootLru: [rootId],
      roots: { [rootId]: { openTabs: ['before.txt'] } },
    },
  }, null, 2);
  fs.writeFileSync(configPath, rawText);
  try {
    const configService = new ShellConfigService({ userDataPath, env: {} });
    const context = {
      rootPath: workspaceRoot,
      rootId,
      generation: 8,
      phase: 'ready',
    };
    registerWorkspaceIpcHandlers({
      handle(channel, handler) { handlers.set(channel, handler); },
    }, configService, { authorization: { authorize: () => true }, getRootContext: () => context });

    const result = await handlers.get('workspace-ide:update-state')(null, {
      expectedRootId: rootId,
      expectedGeneration: 8,
      preferences: { fontSize: 20 },
      rootState: { openTabs: [{ path: 'after.txt' }] },
    });

    assert.equal(result.updated, false);
    assert.equal(result.code, 'config_write_blocked');
    assert.equal(configService.getWorkspaceIdeStore().preferences.fontSize, 14);
    assert.equal(fs.readFileSync(configPath, 'utf8'), rawText);
    const preferenceResult = await handlers.get('workspace-ide:update-settings')(null, { fontSize: 20 });
    assert.equal(preferenceResult.updated, false);
    assert.equal(preferenceResult.code, 'config_write_blocked');
  } finally {
    fs.rmSync(userDataPath, { recursive: true, force: true });
  }
});

test('auxiliary IPC handlers delegate chat UI zoom state through shell config service', async () => {
  const handlers = new Map();
  const { registerAuxiliaryIpcHandlers } = require('../services/auxiliary-ipc-handlers');
  const chatUiState = { zoomPercent: 110 };
  const shellConfigService = {
    getChatUiState() {
      return { ...chatUiState };
    },
    updateChatUiSettings(patch) {
      chatUiState.zoomPercent = Number(patch?.zoomPercent || 100);
      return { ...chatUiState };
    },
  };

  registerAuxiliaryIpcHandlers({
    ipcAuthorization: { authorize: () => true },
    ipcMainLike: {
      handle(channel, handler) {
        handlers.set(channel, handler);
      },
    },
    personalityWorkspace: {},
    artifactService: {},
    backendService: {},
    getProactiveStatePayload() { return {}; },
    shellConfigService,
    companionService: {},
    suggestionCache: {},
    getCachedOrGenerateSuggestions() { return {}; },
    offlineIntelligenceService: {},
    applyFeatureSettingsPatch() { return {}; },
    dialog: {},
    getMainWindow() { return null; },
    chooseWorkspaceRoot() { return {}; },
    clearWorkspaceRoot() { return {}; },
    prepareAttachmentEntries() { return {}; },
    attachmentAssetStore: {},
    processRef: process,
    os: require('os'),
    isChildPath() { return false; },
    clipboard: {},
    log() {},
    getMainLifecycle() { return null; },
    toolExecutor: {},
    toolPermissionStore: {},
    usageHistory: {},
    speechService: {},
  });

  assert.deepEqual(await handlers.get('chat-ui:get-state')(), {
    zoomPercent: 110,
    freshProfile: false,
  });
  assert.deepEqual(await handlers.get('chat-ui:update-settings')(null, { zoomPercent: 125 }), {
    zoomPercent: 125,
  });
});

test('auxiliary IPC handlers persist app zoom and apply it live to the requesting frame', async () => {
  const handlers = new Map();
  const { registerAuxiliaryIpcHandlers } = require('../services/auxiliary-ipc-handlers');
  const windowUiState = { appZoomPercent: 110 };
  const shellConfigService = {
    getWindowUiState() {
      return { ...windowUiState };
    },
    updateWindowUiSettings(patch) {
      // Mimic the real clamp/step (80–150, step 5) just enough for the assert.
      const raw = Number(patch?.appZoomPercent || 110);
      windowUiState.appZoomPercent = Math.min(150, Math.max(80, raw));
      return { ...windowUiState };
    },
  };

  registerAuxiliaryIpcHandlers({
    ipcAuthorization: { authorize: () => true },
    ipcMainLike: {
      handle(channel, handler) {
        handlers.set(channel, handler);
      },
    },
    personalityWorkspace: {},
    artifactService: {},
    backendService: {},
    getProactiveStatePayload() { return {}; },
    shellConfigService,
    companionService: {},
    suggestionCache: {},
    getCachedOrGenerateSuggestions() { return {}; },
    offlineIntelligenceService: {},
    applyFeatureSettingsPatch() { return {}; },
    dialog: {},
    getMainWindow() { return null; },
    chooseWorkspaceRoot() { return {}; },
    clearWorkspaceRoot() { return {}; },
    prepareAttachmentEntries() { return {}; },
    attachmentAssetStore: {},
    processRef: process,
    os: require('os'),
    isChildPath() { return false; },
    clipboard: {},
    log() {},
    getMainLifecycle() { return null; },
    toolExecutor: {},
    toolPermissionStore: {},
    usageHistory: {},
    speechService: {},
  });

  assert.deepEqual(await handlers.get('window-ui:get-state')(), { appZoomPercent: 110 });

  const zoomCalls = [];
  const event = { sender: { setZoomFactor(factor) { zoomCalls.push(factor); } } };
  const result = await handlers.get('window-ui:update-settings')(event, { appZoomPercent: 125 });
  assert.deepEqual(result, { appZoomPercent: 125 });
  assert.deepEqual(zoomCalls, [1.25]);
  shellConfigService.updateWindowUiSettings = () => ({});
  await handlers.get('window-ui:update-settings')(event, {});
  assert.deepEqual(zoomCalls, [1.25, 1.1], 'missing app zoom uses the service default');
});

test('auxiliary artifact IPC handlers preserve structured artifact error codes', async () => {
  const handlers = new Map();
  const { registerAuxiliaryIpcHandlers } = require('../services/auxiliary-ipc-handlers');
  const { ArtifactWorkspaceError, ARTIFACT_ERROR_CODES } = require('../services/artifact-workspace-errors');

  registerAuxiliaryIpcHandlers({
    ipcAuthorization: { authorize: () => true },
    ipcMainLike: {
      handle(channel, handler) {
        handlers.set(channel, handler);
      },
    },
    personalityWorkspace: {},
    artifactService: {
      async readArtifact() {
        throw new ArtifactWorkspaceError(
          ARTIFACT_ERROR_CODES.NOT_FOUND,
          'Artifact not found.'
        );
      },
    },
    backendService: {},
    getProactiveStatePayload() { return {}; },
    shellConfigService: {},
    companionService: {},
    suggestionCache: {},
    getCachedOrGenerateSuggestions() { return {}; },
    offlineIntelligenceService: {},
    applyFeatureSettingsPatch() { return {}; },
    dialog: {},
    getMainWindow() { return null; },
    chooseWorkspaceRoot() { return {}; },
    clearWorkspaceRoot() { return {}; },
    prepareAttachmentEntries() { return {}; },
    attachmentAssetStore: {},
    processRef: process,
    os: require('os'),
    isChildPath() { return false; },
    clipboard: {},
    log() {},
    getMainLifecycle() { return null; },
    toolExecutor: {},
    toolPermissionStore: {},
    usageHistory: {},
    speechService: {},
  });

  await assert.rejects(
    () => handlers.get('artifacts:read')(null, 'session-1', 'missing-artifact'),
    (error) => error.code === ARTIFACT_ERROR_CODES.NOT_FOUND
  );
});

test('auxiliary proactive reminder IPC rejects over-limit reminder payloads with CMP code', async () => {
  const handlers = new Map();
  const { registerAuxiliaryIpcHandlers } = require('../services/auxiliary-ipc-handlers');
  const { PROACTIVE_ERROR_CODES } = require('../services/backend/error-codes');

  registerAuxiliaryIpcHandlers({
    ipcAuthorization: { authorize: () => true },
    ipcMainLike: {
      handle(channel, handler) {
        handlers.set(channel, handler);
      },
    },
    personalityWorkspace: {},
    artifactService: {},
    backendService: {},
    getProactiveStatePayload() { return {}; },
    shellConfigService: {
      getState() {
        return {
          proactive: {
            reminders: [],
          },
        };
      },
      upsertReminder() {
        throw new Error('service should not receive invalid reminder');
      },
    },
    companionService: {},
    suggestionCache: {},
    getCachedOrGenerateSuggestions() { return {}; },
    offlineIntelligenceService: {},
    applyFeatureSettingsPatch() { return {}; },
    dialog: {},
    getMainWindow() { return null; },
    chooseWorkspaceRoot() { return {}; },
    clearWorkspaceRoot() { return {}; },
    prepareAttachmentEntries() { return {}; },
    attachmentAssetStore: {},
    processRef: process,
    os: require('os'),
    isChildPath() { return false; },
    clipboard: {},
    log() {},
    getMainLifecycle() { return null; },
    toolExecutor: {},
    toolPermissionStore: {},
    usageHistory: {},
    speechService: {},
  });

  assert.throws(
    () => handlers.get('proactive:upsert-reminder')(null, {
      label: 'L'.repeat(201),
      prompt: 'Prompt',
      scheduleType: 'daily_at',
      dailyAt: '09:00',
    }),
    (error) => error.code === PROACTIVE_ERROR_CODES.REMINDER_INVALID
  );
});

test('auxiliary attachment prepare only forwards workspace-root files', async () => {
  const handlers = new Map();
  const { registerAuxiliaryIpcHandlers } = require('../services/auxiliary-ipc-handlers');
  const { isChildPath } = require('../services/backend/path-utils');
  const workspaceRoot = path.resolve('G:/workspace/project');
  const homeFile = path.resolve(process.env.USERPROFILE || process.cwd(), '.ssh', 'id_rsa');
  const workspaceFile = path.join(workspaceRoot, 'notes.txt');
  let preparedPaths = [];

  registerAuxiliaryIpcHandlers({
    ipcAuthorization: { authorize: () => true },
    ipcMainLike: {
      handle(channel, handler) {
        handlers.set(channel, handler);
      },
    },
    personalityWorkspace: {},
    artifactService: {},
    backendService: {},
    getProactiveStatePayload() { return {}; },
    shellConfigService: {
      getState() {
        return { toolsWorkspaceRoot: workspaceRoot };
      },
    },
    companionService: {},
    suggestionCache: {},
    getCachedOrGenerateSuggestions() { return {}; },
    offlineIntelligenceService: {},
    applyFeatureSettingsPatch() { return {}; },
    dialog: {},
    getMainWindow() { return null; },
    chooseWorkspaceRoot() { return {}; },
    clearWorkspaceRoot() { return {}; },
    prepareAttachmentEntries(filePaths) {
      preparedPaths = filePaths;
      return { accepted: filePaths, rejected: [] };
    },
    attachmentAssetStore: {},
    processRef: process,
    os: require('os'),
    isChildPath,
    clipboard: {},
    log() {},
    getMainLifecycle() { return null; },
    toolExecutor: {},
    toolPermissionStore: {},
    usageHistory: {},
    speechService: {},
  });

  const result = await handlers.get('attachments:prepare')(null, [homeFile, workspaceFile]);

  assert.deepEqual(preparedPaths, [workspaceFile]);
  assert.deepEqual(result.accepted, [workspaceFile]);
});

function registerToolsListHandler({ backendService, registryTools = [] }) {
  const handlers = new Map();
  const { registerAuxiliaryIpcHandlers } = require('../services/auxiliary-ipc-handlers');

  registerAuxiliaryIpcHandlers({
    ipcAuthorization: { authorize: () => true },
    ipcMainLike: {
      handle(channel, handler) {
        handlers.set(channel, handler);
      },
    },
    personalityWorkspace: {},
    artifactService: {},
    backendService,
    getProactiveStatePayload() { return {}; },
    shellConfigService: {
      getState() { return {}; },
    },
    companionService: {},
    suggestionCache: {},
    getCachedOrGenerateSuggestions() { return {}; },
    offlineIntelligenceService: {},
    applyFeatureSettingsPatch() { return {}; },
    dialog: {},
    getMainWindow() { return null; },
    chooseWorkspaceRoot() { return {}; },
    clearWorkspaceRoot() { return {}; },
    prepareAttachmentEntries() { return {}; },
    attachmentAssetStore: {},
    processRef: process,
    os: require('os'),
    isChildPath() { return false; },
    clipboard: {},
    log() {},
    getMainLifecycle() { return null; },
    toolExecutor: {
      registry: {
        getAllTools() {
          return registryTools;
        },
      },
    },
    toolPermissionStore: {},
    usageHistory: {},
    speechService: {},
  });

  return handlers.get('tools:list');
}

test('IPC tool status preserves connection and side effect metadata in both casings', () => {
  const { normalizeRuntimeToolStatusMap } = require('../services/ipc-validation-helpers');
  for (const camel of [false, true]) {
    const raw = camel
      ? { connectionId: 'plugin:pub:tools', serverName: 'electron_tool_bridge', sideEffecting: false }
      : { connection_id: 'plugin:pub:tools', server_name: 'electron_tool_bridge', side_effecting: false };
    const status = normalizeRuntimeToolStatusMap({ plugin_tool: { available: true, ...raw } }).plugin_tool;
    assert.equal(status.connectionId, 'plugin:pub:tools');
    assert.equal(status.serverName, 'electron_tool_bridge');
    assert.equal(status.sideEffecting, false);
  }
  assert.equal(normalizeRuntimeToolStatusMap({ legacy: {} }).legacy.sideEffecting, undefined);
});

test('tools list delivers panel metadata through managed status and the registered IPC entry point', async () => {
  const { normalizeToolsStatus } = require('../services/backend/managed-sidecar-status');
  const toolsStatus = normalizeToolsStatus({
    read_file: { available: true, source_kind: 'builtin', tool_family: 'filesystem', side_effecting: false },
    monitor: { available: true, tool_family: 'shell', side_effecting: true },
    home: { available: true, side_effecting: true },
    write_file: { available: true, side_effecting: true },
    mcp__github__x: { available: false, source_kind: 'mcp', tool_family: 'other', server_name: 'github',
      connection_id: 'mcp:github', side_effecting: true },
    'plugin:pub:first:x': { available: true, source_kind: 'restricted', server_name: 'electron_tool_bridge',
      connection_id: 'plugin:pub:first', side_effecting: true },
    'plugin:pub:second:x': { available: true, source_kind: 'plugin_native_mcp', server_name: 'electron_tool_bridge',
      connection_id: 'plugin:pub:second', side_effecting: true },
    mcp__legacy__x: { available: true, source_kind: 'mcp', server_name: 'legacy' },
    legacy_bridge: { available: true, source_kind: 'mcp', server_name: 'electron_tool_bridge' },
    override: { available: true, side_effecting: false },
    registry_only: { available: true },
  });
  const registryTools = [
    { name: 'read_file', description: ' Read file ', readOnly: true, category: 'builtin' },
    { name: 'override', readOnly: false }, { name: 'registry_only', readOnly: false },
  ];
  for (const phase of ['ready', 'failed']) {
    const listTools = registerToolsListHandler({ registryTools, backendService: {
      currentStatus: { tools_status: toolsStatus }, getBackendStatus: () => ({ phase }),
    } });
    const byName = Object.fromEntries((await listTools()).map(tool => [tool.name, tool]));
    assert.equal(byName.read_file.surfaceFamily, 'files');
    assert.equal(byName.read_file.toolFamily, 'filesystem');
    assert.equal(byName.read_file.sourceKind, 'builtin');
    assert.equal(byName.read_file.description, 'Read file');
    assert.equal(byName.read_file.readOnly, true);
    assert.equal(byName.read_file.category, 'builtin');
    assert.equal(byName.read_file.connectionId, '');
    assert.equal(byName.read_file.sideEffecting, false);
    assert.equal(byName.monitor.surfaceFamily, 'terminal');
    assert.equal(byName.mcp__github__x.surfaceFamily, '');
    assert.equal(byName.mcp__github__x.connectionId, 'mcp:github');
    assert.equal(byName.mcp__github__x.serverName, 'github');
    assert.equal(byName.mcp__github__x.approvalDefault, 'ask');
    assert.equal(byName.home.approvalDefault, 'auto');
    assert.equal(byName.write_file.approvalDefault, 'ask');
    assert.equal(byName['plugin:pub:first:x'].connectionId, 'plugin:pub:first');
    assert.equal(byName['plugin:pub:second:x'].connectionId, 'plugin:pub:second');
    assert.equal(byName.mcp__legacy__x.connectionId, 'mcp:legacy');
    assert.equal(byName.legacy_bridge.connectionId, '');
    assert.equal(byName.override.sideEffecting, false);
    assert.equal(byName.override.approvalDefault, 'auto');
    assert.equal(byName.registry_only.sideEffecting, true);
    assert.equal(byName.registry_only.approvalDefault, 'ask');
    assert.equal(byName.read_file.available, phase === 'ready');
  }
});

test('tools list includes managed sidecar-only availability statuses', async () => {
  const listTools = registerToolsListHandler({
    backendService: {
      currentStatus: {
        tools_status: {
          read_file: {
            available: false,
            reason: 'workspace requirement missing',
            tool_family: 'filesystem',
          },
          web_search: {
            available: true,
            reason: '',
            tool_family: 'web',
          },
          list_dir: {
            available: true,
            reason: '',
            tool_family: 'filesystem',
          },
        },
      },
    },
    registryTools: [{
      name: 'read_file',
      description: 'Read file',
      readOnly: true,
      category: 'builtin',
    }],
  });

  const tools = await listTools();
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  assert.equal(byName.get('read_file').available, false);
  assert.equal(byName.get('read_file').reason, 'workspace requirement missing');
  assert.equal(byName.get('web_search').available, true);
  assert.equal(byName.get('web_search').lockdownAvailable, false);
  assert.equal(byName.get('read_file').lockdownAvailable, true);
  assert.equal(byName.get('web_search').category, 'web');
  assert.equal(byName.get('list_dir').available, true);
  assert.equal(byName.get('list_dir').category, 'filesystem');
});

test('tools list fails closed when managed tool status has not been reported', async () => {
  const listTools = registerToolsListHandler({
    backendService: {
      currentStatus: null,
      getBackendStatus() {
        return { phase: 'ready' };
      },
    },
    registryTools: [{
      name: 'read_file',
      description: 'Read file',
      readOnly: true,
      category: 'builtin',
    }],
  });

  const tools = await listTools();

  assert.deepEqual(tools, [
    {
      name: 'read_file',
      description: 'Read file',
      readOnly: true,
      category: 'builtin',
      available: false,
      reason: 'Tool availability has not been reported yet.',
      toolFamily: '', sourceKind: '', serverName: '', connectionId: '',
      sideEffecting: false, surfaceFamily: 'files', approvalDefault: 'auto', lockdownAvailable: true,
    },
  ]);
});

test('tools list fails closed while managed backend phase is not ready', async () => {
  const listTools = registerToolsListHandler({
    backendService: {
      currentStatus: {
        tools_status: {
          web_search: {
            available: true,
            reason: '',
            tool_family: 'web',
          },
        },
      },
      getBackendStatus() {
        return { phase: 'failed' };
      },
    },
  });

  const tools = await listTools();

  assert.deepEqual(tools, [
    {
      name: 'web_search',
      description: '',
      readOnly: false,
      category: 'web',
      available: false,
      reason: 'Managed sidecar is not ready yet.',
      toolFamily: 'web', sourceKind: '', serverName: '', connectionId: '',
      sideEffecting: false, surfaceFamily: 'web', approvalDefault: 'auto', lockdownAvailable: false,
    },
  ]);
});

test('main process auto-start detection enables Electron runtime and respects skip override', () => {
  const mainModule = loadWithElectronMock('../main.js', createElectronMock());

  assert.equal(mainModule.shouldAutoStartMainProcess({
    hasElectronRuntime: false,
    isMainModule: false,
    env: {},
  }), false);

  assert.equal(mainModule.shouldAutoStartMainProcess({
    hasElectronRuntime: true,
    isMainModule: false,
    env: {},
  }), true);

  assert.equal(mainModule.shouldAutoStartMainProcess({
    hasElectronRuntime: true,
    isMainModule: true,
    env: { JENNY_SKIP_MAIN_AUTOSTART: '1' },
  }), false);
});

test('main shell config refresh reasons exclude model-tuning transactions with their own acknowledgement', () => {
  const mainModule = loadWithElectronMock('../main.js', createElectronMock());

  assert.equal(mainModule.shouldRefreshManagedConfigForShellConfigReason('feature_settings_updated'), true);
  assert.equal(mainModule.shouldRefreshManagedConfigForShellConfigReason('workspace_root_updated'), true);
  assert.equal(mainModule.shouldRefreshManagedConfigForShellConfigReason('model_tuning_updated'), false);
  assert.equal(mainModule.shouldRefreshManagedConfigForShellConfigReason('model_tuning_legacy_claimed'), false);
  assert.equal(mainModule.shouldRefreshManagedConfigForShellConfigReason('chunk_inactivity_seconds_updated'), false);
  assert.equal(mainModule.shouldRefreshManagedConfigForShellConfigReason('context_length_tuning_updated'), false);
  assert.equal(mainModule.shouldRefreshManagedConfigForShellConfigReason('compaction_tuning_updated'), false);
  assert.equal(mainModule.shouldRefreshManagedConfigForShellConfigReason('unrelated_change'), false);
});
