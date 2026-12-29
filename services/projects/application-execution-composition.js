'use strict';

const path = require('node:path');
const { SessionExecutionAuthority } = require('../backend/session-execution-authority');
const { externalMcpExecutionDescriptor } = require('../backend/execution-tool-descriptors');
const { ProjectApplicationService } = require('./project-application-service');
const { GeneralScratchService } = require('./general-scratch-service');
const { GENERAL_PROJECT_ID } = require('./project-schema');
const { RuntimeApplicationService } = require('../session-runtime/application-service');
const { describeHolder } = require('../backend/managed-sidecar-model-wait');
const { ensureWorkspaceProject } = require('./workspace-project-provisioner');
const { getConfiguredToolsWorkspaceRoot } = require('../backend/managed-sidecar-config');
const { archiveProjectMemories } = require('../backend/backend-memory');
const { resolveSessionToolDenyList } = require('../backend/backend-service-utils');
const { commandOverlayFor } = require('../session-runtime/helper-commands');
const { forceLocalDeniedTools, isSessionOfflineLockdownActive } = require('../backend/session-lockdown-gate');

function isSessionBusy(service, sessionId) {
  if (service.sessionTurnActors?.hasActiveLifecycle?.(sessionId) !== false) return true;
  if (typeof service.sessionStore.listSessionRecords !== 'function') return true;
  if (service.sessionStore.listSessionRecords().some(record => record.id === sessionId
    && (record.active_turn || record.pending_question_batch))) return true;
  return Boolean(service.sessionRuntime && service.sessionRuntime.hasSessionWork?.(sessionId) !== false);
}

function initializeSessionExecutionAuthority(service) {
  service.runtimeApplicationService = new RuntimeApplicationService({ getRuntime: () => service.sessionRuntime,
    describeBlocker: sessionId => describeHolder(service, sessionId) });
  // Minimal embedded/test hosts may omit tool services. They can converse but
  // cannot acquire tool authority through a permissive legacy default.
  const permissionStore = service.toolPermissionStore || {
    getSnapshot: () => ({ version: 3, legacy_policies: {}, rules: [
      { id: 'execution-permission-store-unavailable', decision: 'deny', match: {} },
    ] }),
    getReviewState: () => ({ read_only: true, read_only_reason: 'permission_store_unavailable',
      pending_count: 0, pending: [], history: [] }),
    resolvePendingReview: () => ({ resolved: false, reason: 'permission_store_unavailable' }),
  };
  const knowledgeService = service.knowledgeService || {
    getSidecarConfig: () => ({ tools_knowledge_enabled: false, knowledge_roots: [] }),
  };
  const scratchUserDataPath = String(service.options?.userDataPath || service.configService?.userDataPath || '').trim();
  service.generalScratchService = (service.hostMode === 'server' || !scratchUserDataPath || !path.isAbsolute(scratchUserDataPath))
    ? null
    : new GeneralScratchService({
      userDataPath: scratchUserDataPath,
      getSession: (sessionId) => (
        typeof service.sessionStore.getSessionSummary === 'function'
          ? service.sessionStore.getSessionSummary(sessionId)
          : service.sessionStore.getSession(sessionId)
      ),
      projectService: service.projectService,
      assignSessionToProject: (sessionId, projectId) => (
        service.projectApplicationService?.assignSessionProject?.({
          session_id: sessionId,
          project_id: projectId,
        }) || { ok: false, reason: 'project_service_unavailable' }
      ),
      isSessionIdle: (sessionId) => !isSessionBusy(service, sessionId),
      logger: (level, event, details) => service._emitServiceLog?.(level, event, details),
    });
  service.sessionExecutionAuthority = new SessionExecutionAuthority({
    projectAuthority: service.projectAuthority,
    permissionStore,
    knowledgeService,
    skillsService: service.skillsService,
    generalScratchService: service.generalScratchService,
    resolveProjectWorkspaceServices: service.resolveProjectWorkspaceServices,
    // Row 102: live read of the host flag; the same key reaches the sidecar as feature_flags.read_only_commands.
    isReadOnlyCommandsEnabled: () => service.featureFlags?.read_only_commands !== false,
    // Row 184 W3: writing helpers get desktop worktrees only; a hosted or Team server has none.
    resolveWorktreeService: () => (service.hostMode === 'server'
      ? null : service.worktreeService || null),
    logger: (level, event, details) => service._emitServiceLog?.(level, event, details),
    // Row 224: desktop only; a hosted or Team server never hands a command a host environment.
    resolveCommandOverlay: (rootPath, sessionId) => (service.hostMode === 'server' ? null : commandOverlayFor(service, rootPath, sessionId)),
    resolveTerminalRule: (sessionId, args) => service.terminalTools?.ruleFor?.(sessionId, args), // JB-502
    resolveSessionDisabledTools: (sessionId) => [...forceLocalDeniedTools(service), ...resolveSessionToolDenyList(
      typeof service.sessionStore.getSessionSummary === 'function'
        ? service.sessionStore.getSessionSummary(sessionId)
        : service.sessionStore.getSession(sessionId),
      service.currentStatus?.tools_status
    )],
    isSessionLockedDown: (sessionId) => isSessionOfflineLockdownActive(service.featureFlags, service.sessionStore.getSessionSummary?.(sessionId)),
    resolveExternalToolDescriptor: (toolName) => externalMcpExecutionDescriptor(toolName, {
      statusEntry: service.currentStatus?.tools_status?.[toolName],
      approvedServerNames: new Set((service.mcpDiscoveryService?.getSidecarConfig?.()?.mcp_servers || [])
        .map((row) => String(row?.name || '').trim()).filter(Boolean)),
    }),
  });
  // The Workspace folder is the project: the root commit and the "use this
  // folder" affordance both resolve through this one seam.
  service.ensureWorkspaceProject = (rootPath, reason) => (
    ensureWorkspaceProject(service, rootPath, { reason })
  );
  service.projectApplicationService = new ProjectApplicationService({
    projectService: service.projectService, projectStore: service.projectStore,
    projectAuthority: service.projectAuthority, sessionStore: service.sessionStore,
    permissionStore,
    generalScratchService: service.generalScratchService,
    isSessionBusy: sessionId => isSessionBusy(service, sessionId),
    resolveWorkspaceProject: () => service.ensureWorkspaceProject(
      getConfiguredToolsWorkspaceRoot(service), 'session_adopt_workspace'
    ),
    resolveWorkspaceRoot: () => getConfiguredToolsWorkspaceRoot(service),
    // Deleting a project moves its knowledge folders to General and archives its memories.
    knowledgeService: service.knowledgeService || null,
    archiveProjectMemories: ({ project_id: projectId }) => archiveProjectMemories(service, projectId),
    projectDeleteJournal: service.projectDeleteJournal || null,
    // Agent tasks follow their chat between projects (and back on Undo).
    onSessionProjectChanged: ({ sessionId, projectId }) => {
      service.chatWorkspace?.notifyCoordinationChanged?.(sessionId);
      service.subagentControl?.invalidateSession?.(sessionId, 'project_changed');
      return service.configService?.restampAgentTasksForSession?.(sessionId, projectId);
    },
    onProjectRootChanged: (projectId) => {
      service.subagentControl?.invalidateProject?.(projectId, 'project_root_changed');
      // Row 257 1E: the project's helpers kept the old folder; their live work ends with the change.
      service.subagentControl?.cancelProjectHelpers?.(projectId, 'project_root_changed');
    },
    // A deleted project takes its note with it (nothing restores a deleted project);
    // its remaining agent tasks (rail-added, or from chats deleted earlier) move to General.
    // Each step runs on its own: a task re-stamp failure must not keep the note alive, nor the reverse.
    // The delete operation logs `failed` (the project is gone either way; cleanup covers an orphaned note file).
    onProjectDeleted: (projectId, { helperSessionIds = [] } = {}) => {
      const failed = [];
      const steps = {
        tasks: () => service.configService?.restampAgentTasksForProject?.(projectId, GENERAL_PROJECT_ID),
        notes: () => service.projectNotesService?.deleteProjectNotes?.(projectId),
        // Row 150 D13: its boards move to General. The move is queued behind each board's work and settles
        // after this returns; it logs its own failures and never rejects. Absent while project_boards is off.
        boards: () => { void service.getBoardService?.()?.moveProjectBoards?.(projectId); },
        // Row 197: a live run of the project stops and its saved run command goes. Settles after this returns.
        runView: () => { void service.runView?.onProjectDeleted?.(projectId); },
        subagents: () => {
          service.subagentControl?.invalidateProject?.(projectId, 'project_deleted');
          service.subagentControl?.cancelProjectHelpers?.(projectId, 'project_deleted', helperSessionIds);
        },
      };
      for (const [step, run] of Object.entries(steps)) {
        try {
          const result = run();
          if (result && result.ok === false) failed.push(`${step}:${String(result.reason || 'failed').slice(0, 40)}`);
        } catch (error) {
          failed.push(`${step}:${String(error?.code || error?.message || 'threw').slice(0, 40)}`);
        }
      }
      return { ok: failed.length === 0, failed };
    },
    onPermissionChanged() {
      // Live calls recheck the canonical policy through runtime.operation.
      // Reinitialization must not disturb an admitted turn or its live waiter.
      if (!service.activeStreams?.size) return service.refreshManagedConfig?.('tool_permission_updated');
    },
  });
}

module.exports = { initializeSessionExecutionAuthority, isSessionBusy };
