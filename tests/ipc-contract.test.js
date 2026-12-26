'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  JENNY_PRELOAD_INTERNAL_DESCRIPTORS,
  JENNY_SHELL_BRIDGE_DESCRIPTORS,
  createJennyShellBridge,
  getBridgeChannel,
  listBridgeMethodPaths,
  registerIpcInvokeHandlers,
} = require('../services/ipc-contract');

test('image viewer exposes capability and ID-only chooser bridge operations', async () => {
  const calls = [];
  const bridge = createJennyShellBridge({ ipcRenderer: {
    invoke: async (...args) => { calls.push(args); return { openWith: true }; },
    on() {}, removeListener() {}, send() {},
  } });
  assert.deepEqual(await bridge.artifacts.capabilities(), { openWith: true });
  await bridge.artifacts.openWith('source-session', 'image-id');
  assert.deepEqual(calls, [['artifacts:capabilities'], ['artifacts:open-with', 'source-session', 'image-id']]);
});

test('ipc contract descriptors use unique invoke/send/subscribe channels', () => {
  const channels = new Map();

  for (const [methodPath, descriptor] of Object.entries(JENNY_SHELL_BRIDGE_DESCRIPTORS)) {
    assert.match(methodPath, /^[a-z][A-Za-z0-9]*(?:\.[a-z][A-Za-z0-9]*)*$/);
    assert.ok(['invoke', 'send', 'subscribe', 'local'].includes(descriptor.kind));
    if (descriptor.kind === 'local') {
      // Local methods run inside the preload context and have no IPC channel;
      // they name the preload implementation they bind to instead.
      assert.match(descriptor.impl, /^[a-z][A-Za-z0-9]*$/);
      assert.equal(descriptor.channel, undefined);
      continue;
    }
    assert.match(descriptor.channel, /^[a-z][a-z0-9-]*(?::[a-z][a-z0-9-]*)+$/);
    assert.equal(channels.has(descriptor.channel), false, `duplicate ${descriptor.channel}`);
    channels.set(descriptor.channel, methodPath);
  }
});

test('workspaceBackup descriptors pin the hot exit invoke channels', () => {
  const expected = {
    'workspaceBackup.write': 'workspace-backup:write',
    'workspaceBackup.remove': 'workspace-backup:remove',
    'workspaceBackup.list': 'workspace-backup:list',
    'workspaceBackup.read': 'workspace-backup:read',
  };
  for (const [methodPath, channel] of Object.entries(expected)) {
    assert.deepEqual(JENNY_SHELL_BRIDGE_DESCRIPTORS[methodPath], { kind: 'invoke', channel });
    assert.equal(getBridgeChannel(methodPath, 'invoke'), channel);
  }
  assert.ok(listBridgeMethodPaths().includes('workspaceBackup.write'));
});

test('dataLifecycle storage descriptors pin the Your data invoke channels', () => {
  const expected = {
    'dataLifecycle.getStorageUsage': 'data-lifecycle:get-storage-usage',
    'dataLifecycle.previewClear': 'data-lifecycle:preview-clear',
    'dataLifecycle.clearCategory': 'data-lifecycle:clear-category',
    'dataLifecycle.revealCategory': 'data-lifecycle:reveal-category',
  };
  for (const [methodPath, channel] of Object.entries(expected)) {
    assert.deepEqual(JENNY_SHELL_BRIDGE_DESCRIPTORS[methodPath], { kind: 'invoke', channel });
    assert.equal(getBridgeChannel(methodPath, 'invoke'), channel);
  }
});

test('projectNotes descriptors pin the invoke channels and the changed subscription', () => {
  const expected = {
    'projectNotes.get': ['invoke', 'project-notes:get'],
    'projectNotes.save': ['invoke', 'project-notes:save'],
    'projectNotes.undo': ['invoke', 'project-notes:undo'],
    'projectNotes.lease': ['invoke', 'project-notes:lease'],
    'projectNotes.onChanged': ['subscribe', 'project-notes:changed'],
  };
  for (const [methodPath, [kind, channel]] of Object.entries(expected)) {
    assert.deepEqual(JENNY_SHELL_BRIDGE_DESCRIPTORS[methodPath], { kind, channel });
    assert.equal(getBridgeChannel(methodPath, kind), channel);
  }
});

test('reminder descriptors pin the fired, open, and snooze channels', () => {
  const expected = {
    'reminders.onFired': ['subscribe', 'reminders:fired'],
    'reminders.onOpen': ['subscribe', 'reminders:open'],
    'reminders.snooze': ['invoke', 'reminders:snooze'],
  };
  for (const [methodPath, [kind, channel]] of Object.entries(expected)) {
    assert.deepEqual(JENNY_SHELL_BRIDGE_DESCRIPTORS[methodPath], { kind, channel });
    assert.equal(getBridgeChannel(methodPath, kind), channel);
  }
});

test('desktop notification descriptors pin the notify send and open subscribe channels', () => {
  const expected = {
    'notifications.notify': ['send', 'notifications:notify'],
    'notifications.onOpen': ['subscribe', 'notifications:open'],
  };
  for (const [methodPath, [kind, channel]] of Object.entries(expected)) {
    assert.deepEqual(JENNY_SHELL_BRIDGE_DESCRIPTORS[methodPath], { kind, channel });
    assert.equal(getBridgeChannel(methodPath, kind), channel);
  }
});

test('workspaceRecovery invoke descriptors use the ten canonical unique channels', () => {
  const expected = {
    'workspaceRecovery.listChangeSets': 'workspace-recovery:list-change-sets',
    'workspaceRecovery.preflightUndo': 'workspace-recovery:preflight-undo',
    'workspaceRecovery.undoChangeSet': 'workspace-recovery:undo-change-set',
    'workspaceRecovery.reapplyChangeSet': 'workspace-recovery:reapply-change-set',
    'workspaceRecovery.restoreTrashEntry': 'workspace-recovery:restore-trash-entry',
    'workspaceRecovery.abandonRestore': 'workspace-recovery:abandon-restore',
    'workspaceRecovery.preflightCheckpointFiles': 'workspace-recovery:preflight-checkpoint-files',
    'workspaceRecovery.restoreCheckpointFiles': 'workspace-recovery:restore-checkpoint-files',
    'workspaceRecovery.preflightSafetyCopy': 'workspace-recovery:preflight-safety-copy',
    'workspaceRecovery.restoreSafetyCopy': 'workspace-recovery:restore-safety-copy',
  };
  const channels = Object.entries(expected).map(([methodPath, channel]) => {
    assert.deepEqual(JENNY_SHELL_BRIDGE_DESCRIPTORS[methodPath], { kind: 'invoke', channel });
    return channel;
  });
  assert.equal(new Set(channels).size, channels.length);
});

test('the preload bridge materializes all ten workspaceRecovery methods', async () => {
  const calls = [];
  const bridge = createJennyShellBridge({
    ipcRenderer: {
      invoke(channel, ...args) {
        calls.push({ channel, args });
        return Promise.resolve({ ok: true });
      },
      send() {},
    },
  });

  await bridge.workspaceRecovery.listChangeSets({});
  await bridge.workspaceRecovery.preflightUndo({ changeSetId: 'set' });
  await bridge.workspaceRecovery.undoChangeSet({ changeSetId: 'set', decisions: {} });
  await bridge.workspaceRecovery.reapplyChangeSet({ changeSetId: 'set' });
  await bridge.workspaceRecovery.restoreTrashEntry({ name: 'trash' });
  await bridge.workspaceRecovery.abandonRestore({ workspaceId: 'root', changeSetId: 'set' });
  await bridge.workspaceRecovery.preflightCheckpointFiles({ ref: 'r', files: [] });
  await bridge.workspaceRecovery.restoreCheckpointFiles({ ref: 'r', paths: [] });
  await bridge.workspaceRecovery.preflightSafetyCopy({ token: 't' });
  await bridge.workspaceRecovery.restoreSafetyCopy({ token: 't', paths: [] });

  assert.deepEqual(calls, [
    { channel: 'workspace-recovery:list-change-sets', args: [{}] },
    { channel: 'workspace-recovery:preflight-undo', args: [{ changeSetId: 'set' }] },
    { channel: 'workspace-recovery:undo-change-set', args: [{ changeSetId: 'set', decisions: {} }] },
    { channel: 'workspace-recovery:reapply-change-set', args: [{ changeSetId: 'set' }] },
    { channel: 'workspace-recovery:restore-trash-entry', args: [{ name: 'trash' }] },
    { channel: 'workspace-recovery:abandon-restore', args: [{ workspaceId: 'root', changeSetId: 'set' }] },
    { channel: 'workspace-recovery:preflight-checkpoint-files', args: [{ ref: 'r', files: [] }] },
    { channel: 'workspace-recovery:restore-checkpoint-files', args: [{ ref: 'r', paths: [] }] },
    { channel: 'workspace-recovery:preflight-safety-copy', args: [{ token: 't' }] },
    { channel: 'workspace-recovery:restore-safety-copy', args: [{ token: 't', paths: [] }] },
  ]);
});

test('llamaServer invoke descriptors use the eleven canonical unique channels', () => {
  const expected = {
    'llamaServer.getStatus': 'llama-server:status', 'llamaServer.start': 'llama-server:start',
    'llamaServer.stop': 'llama-server:stop', 'llamaServer.restart': 'llama-server:restart',
    'llamaServer.listLocalGgufs': 'llama-server:list-local-ggufs', 'llamaServer.chooseGguf': 'llama-server:choose-gguf',
    'llamaServer.chooseLibraryFolder': 'llama-server:choose-library-folder', 'llamaServer.chooseRuntime': 'llama-server:choose-runtime',
    'llamaServer.chooseRuntimeFolder': 'llama-server:choose-runtime-folder',
    'llamaServer.runtimeOptions': 'llama-server:runtime-options', 'llamaServer.useRuntimeBuild': 'llama-server:use-runtime-build',
    'llamaServer.loadTextOnce': 'llama-server:load-text-once',
    'llamaServer.runtimeDownloadStart': 'llama-server:runtime-download-start',
    'llamaServer.runtimeDownloadStatus': 'llama-server:runtime-download-status',
    'llamaServer.runtimeDownloadCancel': 'llama-server:runtime-download-cancel',
    'llamaServer.runtimeFolderSummary': 'llama-server:runtime-folder-summary',
  };
  const channels = Object.entries(expected).map(([methodPath, channel]) => {
    assert.deepEqual(JENNY_SHELL_BRIDGE_DESCRIPTORS[methodPath], { kind: 'invoke', channel });
    return channel;
  });
  assert.equal(new Set(channels).size, channels.length);
});

test('registerIpcInvokeHandlers registers only descriptor-backed invoke channels', () => {
  const registrations = [];
  const ipcMainLike = {
    handle(channel, handler) {
      registrations.push({ channel, handler });
    },
  };
  const handlers = {
    'workspace.getState': () => ({ ok: true }),
    'chat.startStream': () => ({ ok: true }),
    'chat.editAndRegenerate': () => ({ ok: true }),
    'chat.retryUnsavedReply': () => ({ ok: true }),
    'chat.discardUnsavedReply': () => ({ ok: true }),
  };

  const channels = registerIpcInvokeHandlers(ipcMainLike, handlers, { authorize: () => true });

  assert.deepEqual(channels, [
    getBridgeChannel('workspace.getState', 'invoke'),
    getBridgeChannel('chat.startStream', 'invoke'),
    getBridgeChannel('chat.editAndRegenerate', 'invoke'),
    getBridgeChannel('chat.retryUnsavedReply', 'invoke'),
    getBridgeChannel('chat.discardUnsavedReply', 'invoke'),
  ]);
  assert.deepEqual(
    registrations.map((entry) => entry.channel),
    channels
  );
});

test('registerIpcInvokeHandlers denies unauthorized callers before privileged handlers run', async () => {
  const registered = new Map();
  let handlerCalls = 0;
  registerIpcInvokeHandlers({
    handle(channel, handler) { registered.set(channel, handler); },
  }, {
    'workspaceFs.delete': () => { handlerCalls += 1; return { deleted: true }; },
  }, {
    authorize: (event, metadata) => (
      event?.trusted === true && metadata.methodPath === 'workspaceFs.delete'
    ),
  });

  const handler = registered.get(getBridgeChannel('workspaceFs.delete', 'invoke'));
  assert.deepEqual(await handler({ trusted: false }), {
    ok: false,
    authorized: false,
    code: 'ipc_sender_unauthorized',
  });
  assert.equal(handlerCalls, 0);
  assert.deepEqual(await handler({ trusted: true }), { deleted: true });
  assert.equal(handlerCalls, 1);
});

test('ipc contract rejects missing and wrong-kind registrations', () => {
  assert.throws(
    () => registerIpcInvokeHandlers({ handle() {} }, { 'chat.onStream': () => null }),
    /must be "invoke"/
  );
  assert.throws(
    () => registerIpcInvokeHandlers({ handle() {} }, { 'missing.path': () => null }),
    /Unknown Jenny IPC bridge path/
  );
  assert.throws(
    () => registerIpcInvokeHandlers({ handle() {} }, { 'chat.send': null }),
    /must be a function/
  );
});

test('ipc contract exposes a stable sorted method inventory', () => {
  const invokePaths = listBridgeMethodPaths({ kind: 'invoke' });
  const allPaths = listBridgeMethodPaths();

  assert.ok(invokePaths.includes('chat.startStream'));
  assert.ok(invokePaths.includes('chat.editAndRegenerate'));
  assert.ok(invokePaths.includes('chat.retryUnsavedReply'));
  assert.ok(invokePaths.includes('chat.discardUnsavedReply'));
  assert.ok(invokePaths.includes('updates.getState'));
  assert.ok(invokePaths.includes('updates.check'));
  assert.ok(invokePaths.includes('updates.download'));
  assert.ok(invokePaths.includes('updates.install'));
  assert.ok(invokePaths.includes('updates.skip'));
  assert.ok(invokePaths.includes('diagnostics.getJennyStatus'));
  assert.ok(invokePaths.includes('memory.status'));
  assert.ok(invokePaths.includes('usage.clearHistory'));
  assert.ok(invokePaths.includes('usage.getSnapshot'));
  assert.ok(invokePaths.includes('usage.getStats'));
  assert.ok(invokePaths.includes('system.refreshStats'));
  assert.ok(invokePaths.includes('system.setStatsWatch'));
  for (const methodPath of [
    'llamaServer.chooseGguf',
    'llamaServer.chooseLibraryFolder',
    'llamaServer.chooseRuntime',
    'llamaServer.chooseRuntimeFolder',
    'llamaServer.getStatus',
    'llamaServer.listLocalGgufs',
    'llamaServer.restart',
    'llamaServer.runtimeOptions',
    'llamaServer.start',
    'llamaServer.stop',
    'llamaServer.useRuntimeBuild',
  ]) {
    assert.ok(invokePaths.includes(methodPath));
  }
  assert.equal(invokePaths.includes('auth.login'), false);
  assert.equal(invokePaths.includes('auth.register'), false);
  assert.equal(invokePaths.includes('auth.logout'), false);
  assert.ok(invokePaths.includes('auth.updateLocalProfile'));
  assert.equal(invokePaths.includes('cost.getSession'), false);
  assert.equal(invokePaths.includes('cost.getCumulative'), false);
  assert.ok(invokePaths.includes('diagnostics.reportStartupMarksBatch'));
  assert.ok(invokePaths.includes('modelTuning.getState'));
  assert.ok(invokePaths.includes('modelTuning.update'));
  assert.equal(invokePaths.includes('diagnostics.createReviewPrompt'), false);
  assert.equal(invokePaths.some((path) => path.startsWith('diagnostics.dev.')), false);
  assert.ok(invokePaths.includes('codexCli.getState'));
  assert.ok(invokePaths.includes('codexCli.refresh'));
  assert.equal(invokePaths.includes('diagnostics.frontier.getState'), false);
  assert.ok(invokePaths.includes('window.getState'));
  assert.ok(invokePaths.includes('setup.getState'));
  assert.ok(invokePaths.includes('setup.validateEndpoint'));
  assert.ok(invokePaths.includes('setup.startOllamaPull'));
  assert.ok(invokePaths.includes('setup.cancelOllamaPull'));
  assert.ok(invokePaths.includes('setup.factoryReset'));
  assert.ok(invokePaths.includes('mcpDiscovery.getState'));
  assert.ok(invokePaths.includes('mcpDiscovery.refresh'));
  assert.equal(invokePaths.includes('mcpDiscovery.openConfig'), false);
  assert.ok(invokePaths.includes('mcpDiscovery.createServer'));
  assert.ok(invokePaths.includes('mcpDiscovery.updateServer'));
  assert.ok(invokePaths.includes('mcpDiscovery.removeServer'));
  assert.ok(invokePaths.includes('mcpDiscovery.testServer'));
  assert.ok(invokePaths.includes('mcpDiscovery.checkReadiness'));
  assert.equal(getBridgeChannel('mcpDiscovery.checkReadiness', 'invoke'), 'mcp-discovery:check-readiness');
  assert.ok(invokePaths.includes('mcpDiscovery.getPrompt'));
  assert.equal(getBridgeChannel('mcpDiscovery.getPrompt', 'invoke'), 'mcp-discovery:get-prompt');
  assert.ok(invokePaths.includes('mcpDiscovery.getReaInstallPlan'));
  assert.ok(invokePaths.includes('mcpDiscovery.installRea'));
  assert.ok(invokePaths.includes('mcpDiscovery.uninstallRea'));
  assert.equal(getBridgeChannel('mcpDiscovery.getReaInstallPlan', 'invoke'), 'mcp-discovery:rea-install-plan');
  assert.equal(getBridgeChannel('mcpDiscovery.installRea', 'invoke'), 'mcp-discovery:install-rea');
  assert.equal(getBridgeChannel('mcpDiscovery.uninstallRea', 'invoke'), 'mcp-discovery:uninstall-rea');
  assert.ok(listBridgeMethodPaths({ kind: 'subscribe' }).includes('mcpDiscovery.onReaInstallProgress'));
  assert.equal(getBridgeChannel('mcpDiscovery.onReaInstallProgress', 'subscribe'), 'mcp-discovery:rea-install-progress');
  assert.ok(invokePaths.includes('mcpDiscovery.approveServer'));
  assert.ok(invokePaths.includes('mcpDiscovery.setServerEnabled'));
  assert.ok(invokePaths.includes('mcpAuth.getStatus'));
  assert.ok(invokePaths.includes('mcpAuth.set'));
  assert.ok(invokePaths.includes('mcpAuth.delete'));
  assert.equal(getBridgeChannel('mcpAuth.getStatus', 'invoke'), 'mcp-auth:get-status');
  assert.equal(getBridgeChannel('mcpAuth.set', 'invoke'), 'mcp-auth:set');
  assert.equal(getBridgeChannel('mcpAuth.delete', 'invoke'), 'mcp-auth:delete');
  assert.ok(invokePaths.includes('workspace.getState'));
  assert.ok(invokePaths.includes('workspaceFs.readText'));
  assert.ok(invokePaths.includes('workspaceFs.writeText'));
  assert.ok(invokePaths.includes('workspaceRecovery.listChangeSets'));
  assert.ok(invokePaths.includes('workspaceRecovery.preflightUndo'));
  assert.ok(invokePaths.includes('workspaceRecovery.undoChangeSet'));
  assert.ok(invokePaths.includes('workspaceRecovery.reapplyChangeSet'));
  assert.ok(invokePaths.includes('workspaceRecovery.restoreTrashEntry'));
  assert.ok(invokePaths.includes('workspaceRecovery.abandonRestore'));
  assert.ok(invokePaths.includes('workspaceRecovery.preflightCheckpointFiles'));
  assert.ok(invokePaths.includes('workspaceRecovery.restoreCheckpointFiles'));
  assert.ok(invokePaths.includes('workspaceRecovery.preflightSafetyCopy'));
  assert.ok(invokePaths.includes('workspaceRecovery.restoreSafetyCopy'));
  assert.ok(invokePaths.includes('models.delete'));
  assert.ok(invokePaths.includes('sessions.setMeta'));
  assert.ok(invokePaths.includes('sessions.sweepEmpty'));
  assert.ok(invokePaths.includes('workspaceGit.getStatus'));
  assert.ok(invokePaths.includes('workspaceGit.getDiff'));
  assert.ok(invokePaths.includes('workspaceGit.getCommitDiff'));
  assert.ok(invokePaths.includes('workspaceGit.blameRange'));
  assert.ok(invokePaths.includes('workspaceGit.commit'));
  assert.ok(invokePaths.includes('workspaceGit.undoLastCommit'));
  assert.ok(invokePaths.includes('workspaceFileMap.getGraph'));
  assert.ok(invokePaths.includes('workspaceFileMap.refresh'));
  assert.ok(invokePaths.includes('projects.adoptWorkspace'));
  assert.ok(invokePaths.includes('projects.delete'));
  assert.ok(invokePaths.includes('projects.chooseRoot'));
  assert.equal(getBridgeChannel('projects.chooseRoot', 'invoke'), 'projects:choose-root');
  assert.ok(invokePaths.includes('workspaceRoot.prepareProject'));
  assert.deepEqual([...invokePaths].sort(), invokePaths);
  assert.equal(getBridgeChannel('models.delete', 'invoke'), 'models:delete');
  assert.equal(getBridgeChannel('sessions.setMeta', 'invoke'), 'sessions:set-meta');
  assert.equal(getBridgeChannel('sessions.sweepEmpty', 'invoke'), 'sessions:sweep-empty');
  assert.equal(getBridgeChannel('workspaceGit.getStatus', 'invoke'), 'workspace-git:get-status');
  assert.equal(getBridgeChannel('workspaceFs.readText', 'invoke'), 'workspace-fs:read-text');
  assert.equal(getBridgeChannel('workspaceFs.writeText', 'invoke'), 'workspace-fs:write-text');
  assert.equal(getBridgeChannel('workspaceGit.getCommitDiff', 'invoke'), 'workspace-git:get-commit-diff');
  assert.equal(getBridgeChannel('workspaceGit.getFileAtHead', 'invoke'), 'workspace-git:get-file-at-head');
  assert.equal(getBridgeChannel('workspaceGit.checkIgnored', 'invoke'), 'workspace-git:check-ignored');
  // Row 82 P4 (G1/G2).
  assert.equal(getBridgeChannel('workspaceGit.getFileAtIndex', 'invoke'), 'workspace-git:get-file-at-index');
  assert.equal(getBridgeChannel('workspaceGit.getFileAtCommit', 'invoke'), 'workspace-git:get-file-at-commit');
  assert.equal(getBridgeChannel('workspaceGit.getCommitFiles', 'invoke'), 'workspace-git:get-commit-files');
  assert.equal(getBridgeChannel('workspaceGit.listStashes', 'invoke'), 'workspace-git:list-stashes');
  assert.equal(getBridgeChannel('workspaceGit.getLastCommitMessage', 'invoke'), 'workspace-git:get-last-commit-message');
  assert.equal(getBridgeChannel('workspaceGit.deleteBranch', 'invoke'), 'workspace-git:delete-branch');
  assert.equal(getBridgeChannel('workspaceGit.applyPatch', 'invoke'), 'workspace-git:apply-patch');
  assert.equal(getBridgeChannel('workspaceGit.blameFile', 'invoke'), 'workspace-git:blame-file'); // Row 82 cleanup G2
  assert.equal(getBridgeChannel('workspaceGit.discardFiles', 'invoke'), 'workspace-git:discard-files'); // Row 82 cleanup G3
  assert.equal(getBridgeChannel('workspaceGit.discardFile', 'invoke'), 'workspace-git:discard-file');
  assert.equal(getBridgeChannel('workspaceGit.undoLastCommit', 'invoke'), 'workspace-git:undo-last-commit');
  assert.equal(getBridgeChannel('workspaceFileMap.getGraph', 'invoke'), 'workspace-file-map:get-graph');
  assert.equal(getBridgeChannel('workspaceFileMap.refresh', 'invoke'), 'workspace-file-map:refresh');
  assert.equal(getBridgeChannel('diagnostics.getJennyStatus', 'invoke'), 'diagnostics:jenny-status');
  assert.equal(getBridgeChannel('usage.clearHistory', 'invoke'), 'usage:clear-history');
  assert.equal(getBridgeChannel('usage.getSnapshot', 'invoke'), 'usage:get-snapshot');
  assert.equal(
    getBridgeChannel('diagnostics.reportStartupMarksBatch', 'invoke'),
    'diagnostics:startup-marks-batch'
  );
  assert.equal(getBridgeChannel('modelTuning.getState', 'invoke'), 'model-tuning:get-state');
  assert.equal(getBridgeChannel('modelTuning.update', 'invoke'), 'model-tuning:update');
  assert.equal(getBridgeChannel('codexCli.getState', 'invoke'), 'codex-cli:get-state');
  assert.equal(getBridgeChannel('codexCli.refresh', 'invoke'), 'codex-cli:refresh');
  assert.equal(getBridgeChannel('window.getState', 'invoke'), 'window:get-state');
  assert.equal(getBridgeChannel('window.onStateChanged', 'subscribe'), 'window:state-changed');
  assert.equal(getBridgeChannel('setup.getState', 'invoke'), 'setup:get-state');
  assert.equal(getBridgeChannel('setup.factoryReset', 'invoke'), 'setup:factory-reset');
  assert.equal(getBridgeChannel('mcpDiscovery.refresh', 'invoke'), 'mcp-discovery:refresh');
  assert.equal(getBridgeChannel('mcpDiscovery.testServer', 'invoke'), 'mcp-discovery:test-server');
  assert.equal(getBridgeChannel('setup.onModelPullProgress', 'subscribe'), 'setup:model-pull-progress');
  assert.equal(getBridgeChannel('updates.onChanged', 'subscribe'), 'updates:changed');
  assert.ok(listBridgeMethodPaths({ kind: 'subscribe' }).includes('window.onStateChanged'));
  assert.ok(allPaths.length > invokePaths.length);
});

test('bridge methods with no renderer, preload, hosted or remote caller stay retired', () => {
  // Post-1.2.0 sweep S2: each had a descriptor and a main-process handler but
  // no caller. Re-adding one needs a real caller and its handler/tests.
  const retired = [
    'logs.list',
    'logs.onAppend',
    'sessions.updateMessage',
    'sessions.importSession',
    'workspaceTestRunner.listConfigs',
    'attachments.saveAudioAsset',
    'attachments.readToolResultAsset',
    'plugins.setNetworkConsent',
    'plugins.startDistributionOperation',
    'plugins.cancelOperation',
    'plugins.retryRecovery',
    'plugins.beginRemoteMcpAuthorization',
    'plugins.revokeRemoteMcpAuthorization',
    // Plugin retirement stage 4: managed (enterprise) policy retired; no renderer caller.
    'plugins.getPolicyStatus',
    // Plugin retirement stage 4: catalogs, offline mirrors and generation rollback.
    'plugins.getCatalogState',
    'plugins.refreshCatalogs',
    'plugins.installFromCatalog',
    'plugins.updateFromCatalog',
    'plugins.listRollbackCandidates',
    'plugins.rollback',
    'plugins.selectOfflineMirror',
    // Plugin retirement stage 5: the plugin platform was deleted outright.
    'plugins.getState',
    'plugins.getDetails',
    'plugins.getOperation',
    'plugins.installLocalPackage',
    'plugins.installLocalPackageFromPath',
    'plugins.enable',
    'plugins.disable',
    'plugins.setContributionEnabled',
    'plugins.updateSettings',
    'plugins.uninstall',
    'plugins.exportAudit',
    'plugins.getDistributionState',
    'plugins.openView',
    'plugins.setViewBounds',
    'plugins.setViewZoom',
    'plugins.closeView',
    'plugins.focusView',
    'plugins.viewBridge',
    'plugins.onViewHostCommand',
    'plugins.onChanged',
    'plugins.onOperationProgress',
    'codexCli.openLoginTerminal',
    'workspaceFs.readFileBase64',
    // Legacy policy write with no authority check; the store's setPolicy stays
    // for the executor and stream paths, but no renderer channel reaches it.
    'tools.setPermission',
    // Sweep S8: the piped line terminal is retired; workspacePty.* is the only
    // Workspace IDE terminal bridge.
    'workspaceTerminal.start',
    'workspaceTerminal.write',
    'workspaceTerminal.signal',
    'workspaceTerminal.kill',
    'workspaceTerminal.onData',
    'workspaceTerminal.onExit',
  ];
  for (const methodPath of retired) {
    assert.equal(Object.hasOwn(JENNY_SHELL_BRIDGE_DESCRIPTORS, methodPath), false, methodPath);
  }
});

test('preload-internal channels register in main but never reach the page bridge', () => {
  const internalChannels = Object.values(JENNY_PRELOAD_INTERNAL_DESCRIPTORS).map((descriptor) => descriptor.channel);
  const publicChannels = Object.values(JENNY_SHELL_BRIDGE_DESCRIPTORS).map((descriptor) => descriptor.channel).filter(Boolean);
  for (const [methodPath, descriptor] of Object.entries(JENNY_PRELOAD_INTERNAL_DESCRIPTORS)) {
    assert.equal(descriptor.kind, 'invoke');
    assert.equal(JENNY_SHELL_BRIDGE_DESCRIPTORS[methodPath], undefined);
    assert.equal(getBridgeChannel(methodPath, 'invoke'), descriptor.channel);
    assert.equal(listBridgeMethodPaths().includes(methodPath), false);
  }
  for (const channel of internalChannels) assert.equal(publicChannels.includes(channel), false, channel);

  const invoked = [];
  const bridge = createJennyShellBridge({ ipcRenderer: { invoke: (channel) => { invoked.push(channel); }, send() {}, on() {}, removeListener() {} } });
  assert.equal(bridge.attachments.prepareDroppedPaths, undefined);
  assert.equal(typeof bridge.attachments.prepareDroppedFiles, 'function');
  assert.equal(JENNY_SHELL_BRIDGE_DESCRIPTORS['attachments.prepareDroppedFiles'].kind, 'local');

  const registered = registerIpcInvokeHandlers({ handle() {} }, { 'attachments.prepareDroppedPaths': () => null });
  assert.deepEqual(registered, ['attachments:prepare-dropped-paths']);
});

test('Settings memory page descriptors pin the W4 invoke channels', () => {
  const expected = {
    'memory.listArchived': 'memory:list-archived',
    'memory.restore': 'memory:restore',
    'memory.erase': 'memory:erase',
    'memory.clearForgotten': 'memory:clear-forgotten',
    'memory.listOperations': 'memory:list-operations',
    'memory.setAlwaysOn': 'memory:set-always-on',
    'memory.exportMarkdown': 'memory:export-markdown',
    'memory.openContextFile': 'memory:open-context-file',
  };
  for (const [methodPath, channel] of Object.entries(expected)) {
    assert.deepEqual(JENNY_SHELL_BRIDGE_DESCRIPTORS[methodPath], { kind: 'invoke', channel }, methodPath);
  }
});

test('primaryChat descriptors pin the twenty invoke channels and the two subscriptions', () => {
  const invoke = {
    getState: 'primary-chat:get-state',
    activity: 'primary-chat:activity',
    permissions: 'primary-chat:permissions',
    pause: 'primary-chat:pause',
    resume: 'primary-chat:resume',
    grantLaunch: 'primary-chat:grant-launch',
    revokeLaunch: 'primary-chat:revoke-launch',
    addRule: 'primary-chat:add-rule', revokeRule: 'primary-chat:revoke-rule',
    reset: 'primary-chat:reset',
    forgetPreview: 'primary-chat:forget-preview',
    undoSettingChange: 'primary-chat:undo-setting-change',
    undoChatChange: 'primary-chat:undo-chat-change',
    getFullAuto: 'primary-chat:get-full-auto',
    armFullAuto: 'primary-chat:arm-full-auto',
    disarmFullAuto: 'primary-chat:disarm-full-auto', setModels: 'primary-chat:set-models', heldChecks: 'primary-chat:held-checks',
    runHeldCheck: 'primary-chat:run-held-check', skipHeldCheck: 'primary-chat:skip-held-check',
  };
  for (const [method, channel] of Object.entries(invoke)) {
    assert.deepEqual(JENNY_SHELL_BRIDGE_DESCRIPTORS[`primaryChat.${method}`], { kind: 'invoke', channel }, method);
  }
  assert.deepEqual(JENNY_SHELL_BRIDGE_DESCRIPTORS['primaryChat.onChanged'], { kind: 'subscribe', channel: 'primary-chat:changed' });
  assert.deepEqual(JENNY_SHELL_BRIDGE_DESCRIPTORS['primaryChat.onCheckHeld'], { kind: 'subscribe', channel: 'primary-chat:check-held' });
  assert.equal(Object.keys(JENNY_SHELL_BRIDGE_DESCRIPTORS).filter((key) => key.startsWith('primaryChat.')).length, 22);
});

test('row 94 descriptor pins the sessions changed subscription', () => {
  assert.deepEqual(JENNY_SHELL_BRIDGE_DESCRIPTORS['sessions.onChanged'], { kind: 'subscribe', channel: 'sessions:changed' });
});

test('row 88 descriptors pin the settings change broadcasts and the appearance relay', () => {
  const expected = {
    'chatUi.onChanged': { kind: 'subscribe', channel: 'chat-ui:changed' },
    'windowUi.onChanged': { kind: 'subscribe', channel: 'window-ui:changed' },
    'workspaceIde.onPreferencesChanged': { kind: 'subscribe', channel: 'workspace-ide:preferences-changed' },
    'appearance.onRelayRequest': { kind: 'subscribe', channel: 'appearance:relay-request' },
    'appearance.respondRelay': { kind: 'invoke', channel: 'appearance:relay-respond' },
  };
  for (const [method, descriptor] of Object.entries(expected)) {
    assert.deepEqual(JENNY_SHELL_BRIDGE_DESCRIPTORS[method], descriptor, method);
  }
  assert.deepEqual(Object.keys(JENNY_SHELL_BRIDGE_DESCRIPTORS).filter((key) => key.startsWith('appearance.')).sort(),
    ['appearance.onRelayRequest', 'appearance.respondRelay']);
});

test('apiProviders descriptors pin the twelve invoke channels and the changed subscription (row 78)', () => {
  const invoke = {
    getState: 'api-providers:get-state',
    addInstance: 'api-providers:add-instance',
    removeInstance: 'api-providers:remove-instance',
    renameInstance: 'api-providers:rename-instance',
    setKey: 'api-providers:set-key',
    clearKey: 'api-providers:clear-key',
    discover: 'api-providers:discover',
    setModelEnabled: 'api-providers:set-model-enabled', setModelPin: 'api-providers:set-model-pin',
    setCacheTtl: 'api-providers:set-cache-ttl', setCredit: 'api-providers:set-credit',
    acknowledgeNotice: 'api-providers:acknowledge-notice',
  };
  for (const [method, channel] of Object.entries(invoke)) {
    assert.deepEqual(JENNY_SHELL_BRIDGE_DESCRIPTORS[`apiProviders.${method}`], { kind: 'invoke', channel }, method);
  }
  assert.deepEqual(JENNY_SHELL_BRIDGE_DESCRIPTORS['apiProviders.onChanged'], { kind: 'subscribe', channel: 'api-providers:changed' });
  const keys = Object.keys(JENNY_SHELL_BRIDGE_DESCRIPTORS).filter((key) => key.startsWith('apiProviders.'));
  assert.equal(keys.length, 13);
  assert.equal(keys.some((key) => /get-?key|readKey/i.test(key)), false);
});

test('backgroundJobs descriptors pin the snapshot, kill, output-tail, clear-finished, restore-finished and changed channels', () => {
  const expected = {
    'backgroundJobs.getState': { kind: 'invoke', channel: 'background-jobs:get-state' },
    'backgroundJobs.kill': { kind: 'invoke', channel: 'background-jobs:kill' },
    'backgroundJobs.readOutput': { kind: 'invoke', channel: 'background-jobs:read-output' },
    'backgroundJobs.clearFinished': { kind: 'invoke', channel: 'background-jobs:clear-finished' }, 'backgroundJobs.restoreFinished': { kind: 'invoke', channel: 'background-jobs:restore-finished' },
    'backgroundJobs.onChanged': { kind: 'subscribe', channel: 'background-jobs:changed' },
  };
  for (const [method, descriptor] of Object.entries(expected)) {
    assert.deepEqual(JENNY_SHELL_BRIDGE_DESCRIPTORS[method], descriptor, method);
  }
  assert.deepEqual(Object.keys(JENNY_SHELL_BRIDGE_DESCRIPTORS).filter((key) => key.startsWith('backgroundJobs.')).sort(),
    Object.keys(expected).sort());
});
