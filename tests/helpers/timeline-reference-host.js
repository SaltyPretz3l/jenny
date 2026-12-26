'use strict';

// The main-process side of a timeline reference recording: the real BackendService with the desktop
// feature flags, its real session store and session runtime in a temporary profile, the real
// chat-stream bridge, and the real IPC handlers the page calls. Only the sidecar is scripted.

const fs = require('node:fs');
const path = require('node:path');

const { BackendService } = require('../../services/backend/backend-service');
const { createChatStreamBridge } = require('../../services/chat-stream-bridge');
const { buildFeatureFlags } = require('../../services/feature-flags');
const { registerChatStreamIpcHandlers, registerChatUserQuestionIpcHandlers } = require('../../services/main/ipc-registration/chat-ipc');
const { registerSessionIpcHandlers } = require('../../services/main/ipc-registration/sessions-ipc');
const { registerToolIpcHandlers } = require('../../services/main/ipc-registration/tools-ipc');
const { registerSessionRuntimeIpcHandlers } = require('../../services/main/session-runtime-ipc-registration');
const { ShellConfigService } = require('../../services/shell-config-service');
const { createDefaultRegistry, ToolExecutor, ToolPermissionStore } = require('../../services/tools');
const { desktopRegistryOptions } = require('../../services/tools/desktop-registry-options');
const { createFakeIpcMain } = require('./fake-ipc-main');
const { createFakeSafeStorage } = require('./fake-safe-storage');
const { markManagedSidecarReady } = require('./managed-sidecar-chat-lifecycle-helpers');
const { createQueuedTimerController } = require('./streaming-ipc-measure');
const { createScriptedSidecar } = require('./timeline-reference-sidecar');

const REPO_ROOT = path.resolve(__dirname, '../..');
const ALLOW_ALL = { authorize: () => true };
const MODEL = 'replay-model';
const ENGINE = 'replay';

function registerPageIpc(backend, configService, permissionStore, toolExecutor) {
  const ipcMain = createFakeIpcMain();
  registerSessionIpcHandlers(ipcMain, {
    backendService: backend, shellConfigService: configService, startDeferredServices() {}, workspaceAuthorization: ALLOW_ALL,
  });
  registerToolIpcHandlers(ipcMain, {
    backendService: backend, toolExecutor, toolPermissionStore: permissionStore, ipcAuthorization: ALLOW_ALL,
  });
  registerChatStreamIpcHandlers(ipcMain, {
    backendService: backend, shellConfigService: configService, log() {}, ipcAuthorization: ALLOW_ALL,
  });
  registerChatUserQuestionIpcHandlers(ipcMain, { backendService: backend, workspaceAuthorization: ALLOW_ALL });
  registerSessionRuntimeIpcHandlers(ipcMain, {
    applicationService: backend.projectApplicationService,
    runtimeApplicationService: backend.runtimeApplicationService, authorization: ALLOW_ALL,
  });
  return ipcMain;
}

async function openTimelineHost({ profile, hooks }) {
  const host = { payloads: [], queue: [], vanished: [] };

  async function start(directory) {
    const featureFlags = buildFeatureFlags({});
    const configService = new ShellConfigService({ userDataPath: directory });
    const permissionStore = new ToolPermissionStore(path.join(directory, 'tool-permissions.json'));
    const toolExecutor = new ToolExecutor({
      registry: createDefaultRegistry(desktopRegistryOptions(featureFlags)), permissionStore, configService, logger() {},
    });
    const backend = new BackendService({
      userDataPath: directory, repoRoot: REPO_ROOT, pythonExecutable: process.execPath, defaultModel: MODEL,
      preferredEngineType: ENGINE, configService, safeStorage: createFakeSafeStorage(), isSafeStorageReady: () => true,
      toolPermissionStore: permissionStore, toolExecutor, featureFlags,
      // The sidecar's process id is made up, so nothing may ever be asked to end it.
      killProcessTreeImpl: async () => ({ terminated: true }),
    });
    markManagedSidecarReady(backend);
    // What a finished model load leaves behind.
    backend.currentModel = MODEL;
    backend.currentEngineType = ENGINE;
    const timers = createQueuedTimerController();
    const bridge = createChatStreamBridge({
      sendBridgeEvent: (_channel, payload) => { host.payloads.push(payload); host.queue.push(payload); },
      setCoalesceTimer: timers.setTimer, clearCoalesceTimer: timers.clearTimer,
    });
    backend.on('chat-stream', (event) => bridge.handleEvent(event));
    const sidecar = await createScriptedSidecar({
      ...hooks,
      flushDeltas: async () => { timers.drainAll(); await hooks.settle(); },
      pendingApproval: (callId) => [...backend.pendingToolApprovals.values()].some((entry) => entry.callId === callId),
      pendingQuestion: (callId) => [...backend.pendingUserQuestions.values()].some((entry) => entry.callId === callId),
    });
    backend.sidecarClient = sidecar.client;
    const ipcMain = registerPageIpc(backend, configService, permissionStore, toolExecutor);
    Object.assign(host, { backend, ipcMain, queueTurn: sidecar.queueTurn, sidecar: sidecar.client });
  }

  await start(profile);
  return Object.assign(host, {
    /* An app that vanished: its files are copied as they are, and a new backend starts on the copy, so
     * the recovery code meets a turn nobody ended. */
    async restartFromDisk() {
      const vanished = host.backend;
      const copy = path.join(profile, 'restarted');
      for (const entry of fs.readdirSync(profile)) {
        fs.cpSync(path.join(profile, entry), path.join(copy, entry), { recursive: true });
      }
      await start(copy);
      host.vanished.push(vanished);
    },
    dispose() { for (const backend of [host.backend, ...host.vanished]) backend.dispose(); },
  });
}

module.exports = { MODEL, openTimelineHost };
