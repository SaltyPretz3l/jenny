const { defaultDecisions, fileAccessHandlers } = require('./file-access-ipc');
const { registerIpcInvokeHandlers } = require('../../ipc-contract');
const { normalizeRuntimeToolStatusMap } = require('../../ipc-validation-helpers');
const { normalizeToolName } = require('../../tools/tool-permission-store');
const { surfaceFamilyForTool, connectionIdForTool } = require('../../tools/tool-surface-families');
const { DEFAULT_TOOL_DEFAULTS } = require('../../tools/tool-policy-evaluator');
const { isToolAvailableDuringSessionLockdown } = require('../../backend/session-lockdown-gate');
const { markAcceptedPlanApproved } = require('../../backend/plan-document-events');
const { PARKED_APPROVAL_ERROR_CODES } = require('../../backend/error-codes');
const { isBackendRuntimeReady } = require('../../backend/backend-observed-status');

// Tools domain IPC: the tool catalog (registry tools joined to the sidecar's
// runtime availability), tool-call approve/deny, accepted-plan build, and the
// saved approval rules.

const TOOL_RUNTIME_NOT_READY_REASON = 'Managed sidecar is not ready yet.';
const TOOL_STATUS_MISSING_REASON = 'Tool availability has not been reported yet.';
const CONFIG_DISABLED_REASON = 'config disabled';
const KNOWLEDGE_TOOL_NAMES = new Set(['knowledge_search', 'knowledge_view', 'knowledge_exec']);

function resolveProjectKnowledgeEnabled(backendService, options) {
  const knowledgeService = backendService?.knowledgeService;
  if (!knowledgeService || typeof knowledgeService.getSidecarConfig !== 'function') {
    return null;
  }
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const sessionId = typeof opts.sessionId === 'string' ? opts.sessionId.trim() : '';
  let resolvedProjectId = '';
  if (sessionId && typeof backendService?.projectAuthority?.captureSession === 'function') {
    try {
      const authority = backendService.projectAuthority.captureSession(sessionId);
      if (authority && typeof authority.project_id === 'string' && authority.project_id.trim()) {
        resolvedProjectId = authority.project_id.trim();
      }
    } catch (_error) {
      // Unsaved draft or unknown session: fall back to explicit projectId or General.
    }
  }
  if (!resolvedProjectId && typeof opts.projectId === 'string' && opts.projectId.trim()) {
    resolvedProjectId = opts.projectId.trim();
  }
  try {
    const config = resolvedProjectId
      ? knowledgeService.getSidecarConfig({ projectId: resolvedProjectId })
      : knowledgeService.getSidecarConfig();
    return config?.tools_knowledge_enabled === true;
  } catch (_error) {
    return null;
  }
}

function applyProjectKnowledgeStatus(name, runtimeStatus, projectKnowledgeEnabled) {
  if (projectKnowledgeEnabled === null || !KNOWLEDGE_TOOL_NAMES.has(name)) {
    return runtimeStatus;
  }
  const status = runtimeStatus && typeof runtimeStatus === 'object' ? runtimeStatus : { name };
  if (projectKnowledgeEnabled) {
    if (status.available !== true && status.reason === CONFIG_DISABLED_REASON) {
      return { ...status, name, available: true, reason: '' };
    }
    return runtimeStatus;
  }
  if (status.available === true) {
    return unavailableRuntimeStatus(name, status, CONFIG_DISABLED_REASON);
  }
  return runtimeStatus;
}

function getBackendStatusSnapshot(backendService) {
  try {
    if (backendService && typeof backendService.getBackendStatus === 'function') {
      return backendService.getBackendStatus() || null;
    }
    if (
      backendService
      && backendService.sidecarManager
      && typeof backendService.sidecarManager.getStatus === 'function'
    ) {
      return backendService.sidecarManager.getStatus() || null;
    }
  } catch (_error) {
    return null;
  }
  return null;
}

function unavailableRuntimeStatus(name, runtimeStatus, reason) {
  const status = runtimeStatus && typeof runtimeStatus === 'object' ? runtimeStatus : {};
  return {
    ...status,
    name,
    available: false,
    reason,
  };
}

function getToolListUnavailableReason(backendService, toolsStatus) {
  const status = getBackendStatusSnapshot(backendService);
  const phase = String(status?.phase || '').trim().toLowerCase();
  if (phase && !isBackendRuntimeReady(status)) {
    return TOOL_RUNTIME_NOT_READY_REASON;
  }
  if (!Object.keys(toolsStatus).length) {
    return TOOL_STATUS_MISSING_REASON;
  }
  return '';
}

const { projectToolRuleHandlers } = require('./project-tool-rules-ipc');

function normalizeToolListEntry(tool, runtimeStatus) {
  const name = String(tool?.name || runtimeStatus?.name || '').trim();
  if (!name) {
    return null;
  }
  const status = runtimeStatus && typeof runtimeStatus === 'object' ? runtimeStatus : null;
  const toolFamily = status?.toolFamily || '';
  const sideEffecting = typeof status?.sideEffecting === 'boolean'
    ? status.sideEffecting : tool?.readOnly === false;
  return {
    name,
    description: String(tool?.description || '').trim(),
    readOnly: tool?.readOnly === true,
    category: String(tool?.category || status?.toolFamily || 'builtin').trim() || 'builtin',
    available: status ? status.available === true : true,
    reason: status && typeof status.reason === 'string' ? status.reason : '',
    toolFamily,
    sourceKind: status?.sourceKind || '',
    serverName: status?.serverName || '',
    connectionId: status?.connectionId || connectionIdForTool(name, {
      source_kind: status?.sourceKind, server_name: status?.serverName,
    }),
    sideEffecting,
    surfaceFamily: surfaceFamilyForTool(name, toolFamily),
    approvalDefault: DEFAULT_TOOL_DEFAULTS[name] || (sideEffecting ? 'ask' : 'auto'),
    lockdownAvailable: isToolAvailableDuringSessionLockdown(name, true),
  };
}

// Live-push a permission-store change into the running sidecar config (same
// path the approval card's "Always allow" checkbox uses).
function pushToolPermissionUpdate(backendService) {
  if (backendService && typeof backendService.refreshManagedConfig === 'function') {
    Promise.resolve(backendService.refreshManagedConfig('tool_permission_updated')).catch(
      () => null
    );
  }
}

const explainUnavailable = () => ({ ok: false, reason: 'feature_disabled' });
const parkedUnavailable = () => ({ ok: false, code: PARKED_APPROVAL_ERROR_CODES.UNAVAILABLE, reason: 'unavailable' });

function registerToolIpcHandlers(ipcMainLike, {
  backendService,
  toolExecutor,
  toolPermissionStore,
  mcpDiscoveryService = null,
  ipcAuthorization,
  pickFile = null,
}) {
  registerIpcInvokeHandlers(ipcMainLike, {
    'tools.list': (_, options = {}) => {
      const toolsStatus = normalizeRuntimeToolStatusMap(
        backendService && backendService.currentStatus
          ? backendService.currentStatus.tools_status
          : null
      );
      const unavailableReason = getToolListUnavailableReason(backendService, toolsStatus);
      const projectKnowledgeEnabled = unavailableReason
        ? null
        : resolveProjectKnowledgeEnabled(backendService, options);
      const registeredStatusKeys = new Set();
      const registryTools = toolExecutor && toolExecutor.registry
        && typeof toolExecutor.registry.getAllTools === 'function'
        ? toolExecutor.registry.getAllTools()
        : [];
      const entries = [];
      for (const tool of registryTools) {
        const statusKey = normalizeToolName(tool.name);
        registeredStatusKeys.add(statusKey);
        const runtimeStatus = unavailableReason
          ? unavailableRuntimeStatus(statusKey, toolsStatus[statusKey], unavailableReason)
          : applyProjectKnowledgeStatus(statusKey, toolsStatus[statusKey], projectKnowledgeEnabled);
        const entry = normalizeToolListEntry(tool, runtimeStatus);
        if (entry) {
          entries.push(entry);
        }
      }
      for (const [name, status] of Object.entries(toolsStatus)) {
        if (registeredStatusKeys.has(name)) {
          continue;
        }
        const runtimeStatus = unavailableReason
          ? unavailableRuntimeStatus(name, status, unavailableReason)
          : applyProjectKnowledgeStatus(name, { ...status, name }, projectKnowledgeEnabled);
        const entry = normalizeToolListEntry({ name }, runtimeStatus);
        if (entry) {
          entries.push(entry);
        }
      }
      return entries;
    },
    'tools.approve': (_, callId, options) => Boolean(
      backendService && backendService.approveToolCall(callId, options)
    ),
    // Accepted-not-built plan -> approved, so the renderer's follow-up send
    // carries it as the approved plan. Refuses unless latest, accepted, idle.
    'tools.buildAcceptedPlan': (_, sessionId, planId) => (backendService
      ? markAcceptedPlanApproved({ service: backendService, sessionId, planId })
      : { ok: false, reason: 'unavailable' }),
    // Only the chat travels with a Deny: guidance is a team host's to give.
    'tools.deny': (_, callId, options) => Boolean(backendService && backendService.denyToolCall(callId,
      typeof options?.sessionId === 'string' ? { sessionId: options.sessionId } : undefined)),
    'tools.getPermissions': () => {
      // saved = the user's own decisions (Settings > Permissions > Saved rules), with each
      // tool's default so Remove can say what really happens next (row 252).
      const saved = toolPermissionStore.listStoredDecisions();
      return { policies: toolPermissionStore.getAllPolicies(), saved: { ...saved, default_decisions: defaultDecisions(saved) },
      blanket_auto_approve_retired: toolPermissionStore.consumeBlanketRuleRetiredNotice() };
    },
    'tools.clearPermission': (_, name) => {
      const result = toolPermissionStore.clearPolicy(name);
      pushToolPermissionUpdate(backendService);
      return result;
    },
    'tools.removePermissionRule': (_, ruleId) => {
      const result = toolPermissionStore.removeRule(ruleId);
      pushToolPermissionUpdate(backendService);
      return result;
    },
    // Row 186: approval requests that wait for the owner. Only the two named fields cross into the backend.
    'tools.listParked': () => (typeof backendService?.listParkedApprovals === 'function'
      ? backendService.listParkedApprovals() : parkedUnavailable()),
    'tools.answerParked': (_, answer) => (typeof backendService?.answerParkedApproval === 'function'
      ? backendService.answerParkedApproval({ parked_id: answer?.parked_id, decision: answer?.decision })
      : parkedUnavailable()),
    // Row 289: only the request's id crosses; the service finds the request itself.
    'tools.explainApproval': (_, request) => backendService?.approvalExplainService?.explain(request?.ref) ?? explainUnavailable(),
    'tools.cancelApprovalExplain': (_, request) => backendService?.approvalExplainService?.cancel(request?.ref) ?? explainUnavailable(),
    'tools.approvalExplainStatus': (_, request) => backendService?.approvalExplainService?.status(request?.ref) ?? explainUnavailable(),
    // Row 252: file access rules, Settings only.
    ...fileAccessHandlers({ toolPermissionStore, backendService, pickFile }),
    ...projectToolRuleHandlers({ toolPermissionStore, backendService, mcpDiscoveryService,
      onSaved: () => pushToolPermissionUpdate(backendService) }),
  }, ipcAuthorization);
}

module.exports = {
  normalizeToolListEntry,
  registerToolIpcHandlers,
};
