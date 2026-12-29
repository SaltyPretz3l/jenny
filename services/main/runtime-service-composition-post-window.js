const path = require('path');

// Row 236 W1.3, phase 2 of 2. Every main-process service module other than the
// pre-window core loads here, inside the function, so none of them is read
// before the window exists. main.js calls this synchronously at the start of the
// navigation-commit callback, right before createBackendService() and
// registerIpcHandlers(), which take direct references to what it returns.
// (Renderer IPC is held until that callback returns.)
const { createStatsVisibilityPause } = require('./runtime-service-composition-visibility');
const { localOnlyReader } = require('../ollama-local-only-gate');

function createPostWindowRuntimeServices({
  core,
  app,
  powerMonitor,
  shell,
  rootDir,
  processRef = process,
  getBackendService = () => null,
  getCurrentSystemStatsPayload = () => null,
  refreshGpuMemorySample = async () => null,
  probeSetupReadiness = async () => ({}),
  sendBridgeEvent = () => {},
  getMainWindow = () => null,
  getLlamaServerManager = () => null,
  getNinferManager = () => null,
  getStrataManager = () => null,
  getWindowExitGuard = () => null,
  log = () => {},
} = {}) {
  const { shellConfigService, windowVisibility } = core || {};
  if (!shellConfigService || !windowVisibility) {
    throw new Error('createPostWindowRuntimeServices needs the pre-window core services: run createPreWindowCoreServices first.');
  }
  const { AttachmentAssetStore } = require('../attachment-asset-store');
  const { ArtifactWorkspaceService } = require('../artifact-workspace-service');
  const { AutomationService } = require('../automation-service');
  const { BrowserSessionService } = require('../browser-session-service');
  const { UsageHistoryService } = require('../usage-history-service');
  const { createApiProviderPriceResolver } = require('../backend/api-provider-spend');
  const { isFeatureEnabledByDefault } = require('../feature-flags');
  const { buildEffectiveFeatureFlags: buildEffectiveFeatureFlagsWithDeps } = require('../feature-settings-service');
  const { McpDiscoveryService } = require('../mcp-discovery-service');
  const { PersonalityWorkspaceService } = require('../personality-workspace-service');
  const { SetupService } = require('../setup-service');
  const { OllamaInstallService } = require('../ollama-install-service');
  const { ReaInstallService } = require('../rea-install-service');
  const { isToolsWorktreeEnabled } = require('../shell-config-state');
  const { SystemStatsMonitor } = require('../system-stats');
  const { createDefaultRegistry, ToolPathPolicy, ToolPermissionStore, ToolExecutor } = require('../tools');
  const { desktopRegistryOptions } = require('../tools/desktop-registry-options');
  const { UpdateService } = require('../update-service');
  const { createGitHubReleaseClient } = require('../github-release-client');
  const { createWorkspaceIdeSnapshotStore } = require('../workspace-ide-snapshot-store');
  const { WorkspacePresentationService } = require('../workspace-presentation-service');
  const { WorktreeService } = require('../worktree-service');
  const { WorktreeRegistryService, defaultRegistryPath } = require('../worktree-registry-service');
  const { createDesktopNotifier, isRuntimeChildSession } = require('./desktop-notifier');
  const { isHelperSession } = require('../backend/session-type');
  const { createReminderNotifier } = require('./reminder-notifier');
  const { createUnattendedGuard } = require('./unattended-guard');
  const {
    STATS_WATCHED_INTERVAL_MS, createLocalGenerationSync, createStatsWatchCadence,
  } = require('./stats-watch-cadence');
  // app.getPath('userData') is stable for this composition pass.
  const userDataPath = app.getPath('userData');

  const updateService = new UpdateService({
    app,
    storePath: path.join(userDataPath, 'update-state.json'),
    logger: log,
    // Electron's network stack, not Node's fetch: it follows the system proxy
    // and certificate store, where Node's connects directly and is refused
    // behind a proxy. Same fixed URL, no credentials, redirects still rejected.
    releaseClient: createGitHubReleaseClient({
      fetchImpl: (url, init) => require('electron').net.fetch(url, init),
    }),
  });
  updateService.on('changed', (state) => {
    sendBridgeEvent('updates.onChanged', state);
  });
  // The window exit guard is registered with the IPC handlers, after this pass.
  updateService.authorizeQuit = () => getWindowExitGuard()?.authorizeNextQuit?.();
  updateService.revokeQuitAuthorization = () => getWindowExitGuard()?.revokeQuitAuthorization?.();

  function buildEffectiveFeatureFlags() {
    return buildEffectiveFeatureFlagsWithDeps({
      shellConfigService,
      env: processRef.env,
    });
  }

  const skillsService = new (require('../skills-service').SkillsService)({
    configService: shellConfigService,
    bundledRoot: path.join(rootDir, 'skills'),
    openPathImpl: (targetPath) => shell.openPath(targetPath),
    featureEnabled: isFeatureEnabledByDefault(processRef.env.JENNY_ENABLE_SKILLS_SURFACES, true),
    userDataPath,
    isSaveSkillEnabled: () => buildEffectiveFeatureFlags().save_skill !== false,
    logger: log,
  });
  // knowledge_layer (default-off, internal): user-folder "knowledge roots"
  // registry. Inert unless the flag is on AND the user registers a folder.
  // The flag is read live off buildEffectiveFeatureFlags (config + env), and
  // add/remove push the updated roots through the managed-sidecar config
  // channel via the backend service (which does not exist yet at this
  // composition pass, hence the getBackendService accessor — same pattern as
  // the tool executor's refreshManagedConfig above).
  const knowledgeService = new (require('../knowledge-service').KnowledgeService)({
    userDataPath: userDataPath,
    featureFlagProvider: buildEffectiveFeatureFlags,
    logger: log,
    refreshManagedConfig: async (reason) => {
      const backendService = getBackendService();
      if (!backendService || typeof backendService.refreshManagedConfig !== 'function') {
        return null;
      }
      return backendService.refreshManagedConfig(reason);
    },
  });
  const mcpDiscoveryService = new McpDiscoveryService({
    userDataPath: userDataPath,
    openPathImpl: (targetPath) => shell.openPath(targetPath),
    confirmStdio: require('./mcp-stdio-confirm').createMcpStdioConfirm({
      dialogImpl: require('electron').dialog, getMainWindow, log,
    }),
  });
  const isLocalOnly = localOnlyReader(() => shellConfigService);
  const reaInstallService = new ReaInstallService({
    manifest: require('../../config/rea-install-manifest.json'),
    userDataPath, discovery: mcpDiscoveryService, skillsService, logger: log, isLocalOnly,
  });
  // Repairs an install killed part-way; installs start from a user action, so this waits for the window.
  setImmediate(() => {
    try {
      reaInstallService.reconcile();
    } catch (_error) {
      log('WARN', 'rea_install.reconcile_failed', { reason: 'staging_cleanup_failed' });
    }
  });
  reaInstallService.on('install-progress', (payload) => {
    sendBridgeEvent('mcpDiscovery.onReaInstallProgress', payload);
  });
  let toolExecutor = null;
  const getOwnedOllamaPid = () => {
    const manager = getBackendService()?.ollamaManager;
    return manager?._getOwnedPid?.(manager?._readOwnedState?.()) || 0;
  };
  const setupService = new SetupService({
    getOwnedOllamaPid,
    isLocalOnly,
    getBackendService, // a pull starts Ollama on demand through it
    configService: shellConfigService,
    getLlamaServerManager,
    getManagedServerManagers: () => [getNinferManager(), getStrataManager()],
    readinessProvider: probeSetupReadiness,
    refreshManagedConfig: async (reason) => {
      const backendService = getBackendService();
      if (!backendService || typeof backendService.refreshManagedConfig !== 'function') {
        throw new Error('Managed sidecar service is unavailable.');
      }
      const refreshed = await backendService.refreshManagedConfig(reason);
      if (refreshed == null) {
        throw new Error('Managed sidecar service is not ready to apply endpoint settings.');
      }
      return refreshed;
    },
    workspaceRootCoordinatorProvider: () => (
      getBackendService()?.workspaceRootCoordinator || null
    ),
    mcpToolsDiscoveredProvider: () => {
      const backendService = getBackendService();
      const toolsStatus = backendService && backendService.currentStatus
        ? backendService.currentStatus.tools_status
        : {};
      const registryTools = toolExecutor?.registry?.getAllTools?.() || [];
      const runtimeStatus = toolsStatus && typeof toolsStatus === 'object' ? toolsStatus : {};
      return registryTools.some((tool) => String(tool?.name || '').trim().startsWith('mcp__'))
        || Object.keys(runtimeStatus).some((name) => String(name || '').trim().startsWith('mcp__'));
    },
    logger: log,
  });
  setupService.on('model-pull-progress', (payload) => {
    sendBridgeEvent('setup.onModelPullProgress', payload);
  });
  const ollamaInstallService = new OllamaInstallService({
    manifest: require('../../config/ollama-install-manifest.json'),
    isLocalOnly,
    detectImpl: (args) => setupService.detectOllama(args),
    releaseOwnedImpl: async () => {
      const manager = getBackendService()?.ollamaManager;
      if (!getOwnedOllamaPid() || typeof manager?.stop !== 'function') return false;
      await manager.stop({ scope: 'app_owned' });
      return true;
    },
    restartImpl: async () => {
      const manager = getBackendService()?.ollamaManager;
      if (!manager || typeof manager.stop !== 'function' || typeof manager.start !== 'function') {
        return { ok: false, reason: 'ollama_manager_unavailable' };
      }
      await manager.stop({ scope: 'any_local' });
      const started = await manager.start();
      const running = Boolean(started?.started || started?.external)
        || (typeof manager._isRunning === 'function' && await manager._isRunning());
      return { ok: running, running, ...(running ? {} : { reason: 'engine_not_running' }) };
    },
    logger: log,
  });
  // Repairs a Linux archive publish a previous run was killed in the middle of.
  // Installs start from a user action, so this runs after the window commits.
  setImmediate(() => {
    try {
      ollamaInstallService.reconcileArchiveInstall();
    } catch (error) {
      log('WARN', 'ollama_install.reconcile_failed', { reason: String(error?.message || error) });
    }
  });
  ollamaInstallService.on('install-progress', (payload) => {
    sendBridgeEvent('setup.onOllamaInstallProgress', payload);
  });
  // DEV-ONLY: manual onboarding walkthrough with faked download/install/pull.
  // No-op unless JENNY_ONBOARDING_DEMO=1 (scripts/dev/run-onboarding-demo.js).
  if (processRef.env?.JENNY_ONBOARDING_DEMO) {
    const onboardingDemo = require('../dev/onboarding-demo-fixtures');
    if (onboardingDemo.isOnboardingDemo(processRef.env)) {
      onboardingDemo.applyOnboardingDemo({ setupService, ollamaInstallService });
    }
  }
  const attachmentAssetStore = new AttachmentAssetStore({
    rootDir: path.join(userDataPath, 'attachments'),
  });
  const personalityWorkspace = new PersonalityWorkspaceService({
    userDataPath: userDataPath,
    openPathImpl: (targetPath) => shell.openPath(targetPath),
    logger: log,
    // A project chat's Notes slot is its project-notes page (row 58 W1 S5).
    projectNotesProvider: () => getBackendService()?.projectNotesService,
  });
  const artifactService = new ArtifactWorkspaceService({
    configService: shellConfigService,
    projectAuthorityProvider: () => getBackendService()?.projectAuthority,
    // A General chat with no folder saves artifacts in its own scratch folder (desktop only).
    generalScratchProvider: () => getBackendService()?.generalScratchService,
    sessionMessageReader: async (sessionId) => {
      const backendService = getBackendService();
      if (!backendService || typeof backendService.getSessionMessages !== 'function') {
        return [];
      }
      const result = await backendService.getSessionMessages(sessionId).catch(() => null);
      return Array.isArray(result?.data) ? result.data : [];
    },
    openPathImpl: (targetPath) => shell.openPath(targetPath),
    showItemInFolderImpl: (targetPath) => shell.showItemInFolder(targetPath),
    logger: log,
  });
  const worktreeService = new WorktreeService({
    registryService: new WorktreeRegistryService(defaultRegistryPath(userDataPath), {
      logger: log,
    }),
    logger: log,
  });
  const automationService = new AutomationService({
    userDataPath: userDataPath,
    configService: shellConfigService,
    logger: log,
  });
  const workspacePresentationService = new WorkspacePresentationService({
    sendBridgeEvent,
    getUiWorkspaceRoot: () => shellConfigService.getToolsWorkspaceRoot(),
    projectAuthorityProvider: () => getBackendService()?.projectAuthority,
    isRendererAvailable: () => {
      const win = getMainWindow?.();
      return !!win && !win.isDestroyed();
    },
    logger: log,
  });
  const browserSessionService = new BrowserSessionService({ browserWindowFactory: (options) => new (require('electron').BrowserWindow)(options), logger: log });
  // Row 114: the model-driven browser; its modules and Electron's view classes load on first use.
  const browserUse = require('./browser-use-composition').createLazyBrowserUse({
    getMainWindow, sendBridgeEvent, getBackendService, logger: log, getSafetyMode: () => shellConfigService.getState()?.safetyMode,
    // Row 227: the "Show action cues" switch, one app-wide setting.
    getActionCues: () => shellConfigService.getChatUiState()?.browserUseActionCues !== false,
    persistActionCues: (enabled) => shellConfigService.updateChatUiSettings({ browserUseActionCues: enabled === true }),
    // Row 285: the local ports only the owner may use in the browser.
    loadLockedPorts: () => shellConfigService.getState()?.browserUseLockedPorts,
    saveLockedPorts: (ports) => shellConfigService.updateBrowserUseLockedPorts(ports),
  });
  // Row 196 / Row 258: the computer tool; its modules load on first use and it shares the Live tab's helper.
  const computerUse = require('./computer-use-composition').createLazyComputerUse({
    getRunView: () => getBackendService()?.runView,
    getBackendService,
    getMaxStepsPerTurn: () => shellConfigService.getState()?.computerUseMaxStepsPerTurn ?? null,
    userDataPath,
    log,
  });
  // NOTE: worktreeService is injected into BackendService at construction time
  // (see backend-service-wiring.js) rather than wired here -- the backend service
  // does not exist yet during this composition pass, so a post-hoc assignment guard
  // would always be falsy and silently leave worktree status unpopulated.
  const systemStats = new SystemStatsMonitor({
    // 2s keeps CPU/RAM near real-time (cheap OS reads) while watched; the watch
    // cadence below drops to 15s when nothing shows them and reads the card only
    // while a readout watches or a local model writes (2026-11-23).
    intervalMs: STATS_WATCHED_INTERVAL_MS,
    powerMonitor,
  });
  const unattendedGuard = createUnattendedGuard({
    powerMonitor,
    getBackendService,
    getThresholdMinutes: () => Number(
      shellConfigService?.getChatUiState?.()?.unattendedGuardMinutes
    ),
    isEnabled: () => buildEffectiveFeatureFlags().unattended_guard === true,
    // Row 196: never starts computer use; null unless its service runs a watch.
    getRealInputAgeMs: () => getBackendService()?.toolExecutor?.computerUse?.peek?.()?.lastRealInputAgeMs?.() ?? null,
    sendBridgeEvent,
    log,
  });
  // Started here rather than from main.js: the tick is inert until a backend
  // with live streams exists, and main.js sits at its line cap. Attached to
  // systemStats because the shutdown path only holds systemStats through a
  // main.js accessor; runtime-stop reads it back from there.
  unattendedGuard.start();
  systemStats.unattendedGuard = unattendedGuard;
  const reminderNotifier = createReminderNotifier({
    getShellConfigService: () => shellConfigService, isAppMuted: () => browserUse.isAppMuted(),
    getMainWindow,
    notificationFactory: (options) => new (require('electron').Notification)(options),
    isSupported: () => require('electron').Notification.isSupported(),
    isEnabled: () => buildEffectiveFeatureFlags().desktop_notifications === true,
    sendBridgeEvent, powerMonitor, // row 85: a due Jenny check goes to the Jenny chat (primary-scheduled-check.js), a paused one-off waits
    log, onJennyTurnDue: (...args) => getBackendService()?.primaryScheduledChecks?.onDue?.(...args) ?? { handled: false }, holdJennyTurn: (reminder) => getBackendService()?.primaryScheduledChecks?.holds?.(reminder) === true,
    onRemindersPersisted: () => getBackendService()?.homeAssistantService?.announceReminders?.(),
  });
  reminderNotifier.start();
  systemStats.reminderNotifier = reminderNotifier;
  shellConfigService.reminderNotifier = reminderNotifier;
  // Desktop toasts for renderer-detected replies/failures/permissions/
  // questions. start() registers the notifications.notify send channel here
  // (main.js is at its line cap); runtime-stop stops it via systemStats.
  const desktopNotifier = createDesktopNotifier({
    getShellConfigService: () => shellConfigService, isAppMuted: () => browserUse.isAppMuted(),
    getMainWindow,
    notificationFactory: (options) => new (require('electron').Notification)(options),
    isSupported: () => require('electron').Notification.isSupported(),
    ipcMainLike: require('electron').ipcMain,
    sendBridgeEvent,
    log, isPrimarySession: (sessionId) => getBackendService()?.primaryChatControls?.isPrimary?.(sessionId) === true, // row 89 quiet hours
    isEnabled: () => buildEffectiveFeatureFlags().desktop_notifications === true,
    isChildSession: (sessionId) => isRuntimeChildSession(getBackendService()?.sessionRuntime, sessionId, { sessionStore: getBackendService()?.sessionStore })
      || isHelperSession(getBackendService()?.sessionStore?.peekSessionSummary?.(sessionId)), // row 257: a helper is muted like a child
  });
  desktopNotifier.start();
  systemStats.desktopNotifier = desktopNotifier;

  let syncGeneration = () => {};
  systemStats.on('stats', (stats, { resume = false } = {}) => {
    sendBridgeEvent('system.onStats', getCurrentSystemStatsPayload(stats));
    syncGeneration();
    // A watcher or a generation that just arrived forces one read; later ticks take the throttled one.
    if (systemStats.watchCadence.isWanted()) void refreshGpuMemorySample(resume ? { force: true } : undefined).catch(() => null);
  });
  // Nothing on screen, nothing sampled: main.js hands the window's visibility
  // (main-window-composition's hide/minimize/show/restore) to this pause.
  systemStats.visibilityPause = createStatsVisibilityPause(systemStats, (visible) => skillsService.setWindowVisible(visible));
  windowVisibility.subscribe((visible) => systemStats.visibilityPause.setVisible(visible));
  // A window already hidden when these services are built starts them paused.
  if (!windowVisibility.isVisible()) systemStats.visibilityPause.setVisible(false);
  // Renderer watchers (system.setStatsWatch) pick the tick rate.
  systemStats.watchCadence = createStatsWatchCadence(systemStats);
  syncGeneration = createLocalGenerationSync({ getBackendService, cadence: systemStats.watchCadence });

  const toolPathPolicy = new ToolPathPolicy({
    fs: require('fs/promises'),
    path: require('path'),
    logger: log,
  });
  // Row 214 S6: a command's always-allow applies only where it was given (host, isolated copy or synced).
  const { commandProtection, syncedModeAllowed } = require('../shell-config-command-sandbox');
  const syncedAllowed = syncedModeAllowed(processRef.env);
  const toolPermissionStore = new ToolPermissionStore(
    path.join(userDataPath, 'tool-permissions.json'),
    { logger: log, currentProtection: () => commandProtection(shellConfigService.getCommandSandbox(), { syncedAllowed }) }
  );
  // Row 252: desktop only. Files outside a project's folder that Settings allowed that project to read.
  const { FileAccessRuleStore } = require('../tools/file-access-rules');
  toolPermissionStore.fileAccessRules = new FileAccessRuleStore(path.join(userDataPath, 'file-access-rules.json'), {
    logger: log, userDataPath, appDataPath: process.env.APPDATA || process.env.XDG_CONFIG_HOME,
    localAppDataPath: process.env.LOCALAPPDATA,
  });
  const { ProjectToolRuleStore } = require('../tools/project-tool-rules');
  toolPermissionStore.projectToolRules = new ProjectToolRuleStore(path.join(userDataPath, 'project-tool-rules.json'), {
    logger: log, protection: () => commandProtection(shellConfigService.getCommandSandbox(), { syncedAllowed }),
    mcpServers: () => mcpDiscoveryService.policyServers(), onChange: () => toolPermissionStore.notifyChange(),
  });
  mcpDiscoveryService.onToolsReReviewed = (toolNamePrefix) => toolPermissionStore.forgetToolGrants(toolNamePrefix);
  // Preserve a retired per-type inspect deny by disabling the folded capability.
  if (toolPermissionStore.consumeRetiredInspectDenyNotice()) {
    try {
      shellConfigService.updateFeatureSettings({ tools: { richFiles: false } });
    } catch (error) {
      log('WARN', 'permissions.retired_inspect_migration_persist_failed', { code: error?.code });
    }
  }

  // One state read and one flag build per registry: this runs before the
  // window on every launch and again on each feature or worktree toggle.
  function createToolRegistryForCurrentConfig() {
    const flags = buildEffectiveFeatureFlags();
    return createDefaultRegistry(desktopRegistryOptions(flags, {
      worktreeEnabled: isToolsWorktreeEnabled(shellConfigService.getState()),
    }));
  }

  // Pre-change snapshots captured fail-open on the write/edit tool path; the
  // Workspace IDE reads them back via workspaceFs.readPreChange for diffs.
  const workspaceIdeSnapshotStore = createWorkspaceIdeSnapshotStore({
    rootDir: path.join(userDataPath, 'workspace-snapshots'),
    logger: log,
  });

  // The session directory reads the backend's stores, so it is built on first tool use (row 69).
  let sessionDirectory = null;
  const createSessionDirectory = () => require('../session-directory-service').createSessionDirectoryService({
    sessionStore: () => getBackendService()?.sessionStore, projectService: () => getBackendService()?.projectService,
    runtime: () => getBackendService()?.runtimeApplicationService, configService: () => shellConfigService,
    projectNotesService: () => getBackendService()?.projectNotesService,
    chatWorkspaceService: () => getBackendService()?.chatWorkspace,
    pendingApprovals: () => getBackendService()?.pendingToolApprovals,
    visibleChat: () => require('../backend/memory-reflection-eligibility').visibleChatPredicate(getBackendService()),
    cancelChatStream: (streamId, reason) => getBackendService()?.cancelChatStream?.(streamId, reason) === true,
    primaryChatEnabled: () => require('../backend/primary-session').primaryChatEnabled(buildEffectiveFeatureFlags()),
    waitNotices: () => getBackendService()?.sessionRuntime?.waitNotices, log, // row 100 P2 waiting_for
  });
  const toolRegistry = createToolRegistryForCurrentConfig();
  toolExecutor = new ToolExecutor({
    registry: toolRegistry,
    permissionStore: toolPermissionStore,
    pathPolicy: toolPathPolicy,
    logger: log,
    artifactService,
    worktreeService,
    automationService,
    workspacePresentationService,
    browserSessionService, browserUse, computerUse,
    // Home is constructed alongside the calendar service in
    // backend-service-wiring, which runs AFTER this composition pass — hence a
    // live getter, the same reason refreshManagedConfig below uses one.
    homeAssistantService: () => getBackendService()?.homeAssistantService || null,
    projectNotesService: () => getBackendService()?.projectNotesService || null,
    sessionDirectoryService: () => (sessionDirectory ||= createSessionDirectory()), primarySettingsService: () => getBackendService()?.primarySettings || null, primaryChatManageService: () => getBackendService()?.primaryChatManage || null, primaryChatPlacementService: () => getBackendService()?.primaryChatPlacement || null, appViewService: () => getBackendService()?.appView || null, primaryChatExportService: () => getBackendService()?.primaryChatExport || null, terminalToolsService: () => getBackendService()?.terminalTools || null, primaryScheduleService: () => getBackendService()?.primarySchedules || null, // rows 88 / 94 / 94 P2 / 85
    configService: shellConfigService,
    refreshManagedConfig: async (reason) => {
      const backendService = getBackendService();
      if (!backendService || typeof backendService.refreshManagedConfig !== 'function') {
        throw new Error('Managed sidecar service is unavailable.');
      }
      return backendService.refreshManagedConfig(reason);
    },
  });

  let usageHistory;
  try {
    usageHistory = new UsageHistoryService({
      userDataPath: userDataPath,
      logger: log,
      priceForModel: createApiProviderPriceResolver(() => shellConfigService.getState()),
    });
  } catch (_err) {
    usageHistory = null;
  }

  function refreshElectronToolRegistry() {
    if (!toolExecutor) {
      return;
    }
    toolExecutor.registry = createToolRegistryForCurrentConfig();
  }

  return {
    ...core,
    attachmentAssetStore,
    artifactService,
    automationService,
    browserSessionService,
    buildEffectiveFeatureFlags,
    usageHistory,
    knowledgeService,
    mcpDiscoveryService,
    personalityWorkspace,
    refreshElectronToolRegistry,
    ollamaInstallService,
    reaInstallService,
    setupService,
    skillsService,
    systemStats,
    reminderNotifier,
    desktopNotifier,
    unattendedGuard,
    toolExecutor,
    toolPermissionStore,
    updateService,
    workspaceIdeSnapshotStore,
    workspacePresentationService,
    worktreeService,
  };
}

module.exports = { createPostWindowRuntimeServices };
