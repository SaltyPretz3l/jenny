'use strict';

const { randomUUID } = require('node:crypto');
const { t } = require('../i18n-main');
const { scopedToolAvailability } = require('./request-tool-availability');
const { allowsPlanArtifact } = require('../tools/plan-artifact-policy');
const { COMMIT_ONLY_RULES } = require('../tools/project-tool-rules');

const { builtinExecutionDescriptor } = require('./execution-tool-descriptors');
const { evaluatePolicy, requiresFreshApproval } = require('../tools/tool-policy-evaluator');
const { effectiveSideEffecting } = require('../tools/tool-policy-actions');
const { ALWAYS_ON_TOOL_NAMES } = require('../tools/tool-surface-families');
const { PROJECT_ERROR_CODES, RUNTIME_ERROR_CODES, TOOL_ERROR_CODES } = require('./error-codes');
const { normalizeHandoffPreparation } = require('./session-handoff-context');
const grants = require('./read-only-command-grant');
const { isToolAvailableDuringSessionLockdown } = require('./session-lockdown-gate');
const { normalizeKnowledgeRoots } = require('./execution-config-snapshot');
const { HelperWorktreeAuthority } = require('./helper-worktree-authority');
const { prepareSessionWorktreeTransition } = require('./worktree-transition-authority');
const { grantedOperation } = require('./command-overlay');

const EXECUTION_CONTEXT_SCHEMA_VERSION = 1;
const SIDECAR_API_VERSION = '2026-10-15';
const MAX_EXECUTION_CONTEXT_BYTES = 5 * 1024 * 1024;
const MAX_POLICY_SNAPSHOT_BYTES = 4 * 1024 * 1024;
const MAX_RUNTIME_OPERATION_BYTES = 1024 * 1024;
const MAX_CORRELATION_CHARS = 128;
const MAX_OPERATION_CHARS = 256;
const MAX_ROOT_PATH_CHARS = 4096;
const EMPTY_SKILLS_CONFIG = Object.freeze({
  skills_bundled_root: null,
  skills_user_root: null,
  skills_project_root: null,
  skills_bundled_enabled: false,
  skills_user_enabled: false,
  skills_project_enabled: false,
  skills_disabled_ids: Object.freeze([]),
  skills_auto_index: 'auto',
});
const SKILLS_CONFIG_KEYS = Object.freeze(Object.keys(EMPTY_SKILLS_CONFIG).sort());

const bindingStates = new WeakMap();

const { isPlainObject: isPlainRecord } = require('../value-utils');

function cloneJson(value, label, maxBytes) {
  let serialized;
  try {
    serialized = JSON.stringify(value);
  } catch (error) {
    throw new Error(`${label} is not JSON serializable.`, { cause: error });
  }
  if (typeof serialized !== 'string' || Buffer.byteLength(serialized, 'utf8') > maxBytes) {
    throw new Error(`${label} exceeds its encoded size limit.`);
  }
  return JSON.parse(serialized);
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}

function boundedToken(value, maxChars) {
  const token = typeof value === 'string' ? value.trim() : '';
  // eslint-disable-next-line no-control-regex -- correlation tokens reject JSON control bytes.
  return token && token.length <= maxChars && !/[\u0000-\u001f\u007f]/u.test(token)
    ? token
    : '';
}

function authoritiesMatch(left, right) {
  return Boolean(left && right
    && left.project_id === right.project_id
    && left.root_path === right.root_path
    && left.root_id === right.root_id
    && left.root_revision === right.root_revision
    && left.device_id === right.device_id
    && left.inode === right.inode);
}

function resolveCurrentRunState(projectAuthority, sessionId, nonPlanMode, nonPlanReadOnly) {
  const session = projectAuthority?._sessionStore?.getSessionSummary?.(sessionId);
  if (!session) return null;
  let runMode = String(session.run_mode || '').trim().toLowerCase();
  let planMode = session.plan_mode === true || runMode === 'plan';
  // Row 257 Wave 4: a writing helper never runs in a higher mode than its chat has now, whatever it started with.
  const parentId = session.session_type === 'helper' && session.helper_meta?.write ? session.helper_meta.parent_session_id : '';
  const parent = parentId ? projectAuthority._sessionStore.getSessionSummary(parentId) : null;
  if (parentId) {
    const parentMode = String(parent?.run_mode || 'ask').trim().toLowerCase();
    if (parent?.plan_mode === true || parentMode === 'plan') planMode = true;
    else if (runMode !== parentMode && (parentMode === 'propose' || runMode === 'auto')) runMode = parentMode;
  }
  // Propose (row 35) is read-only: suggestions are recorded, never written.
  return { mode: planMode ? 'plan' : nonPlanMode,
    readOnly: nonPlanReadOnly || planMode || runMode === 'propose', runMode };
}

function normalizeCapturedAuthority(value) {
  if (!isPlainRecord(value)) throw new Error('Captured project authority is invalid.');
  const projectId = boundedToken(value.project_id, MAX_CORRELATION_CHARS);
  const rootPath = value.root_path === null ? null
    : typeof value.root_path === 'string' ? value.root_path.trim() : '';
  const rootId = value.root_id === null ? null
    : boundedToken(value.root_id, MAX_CORRELATION_CHARS);
  const deviceId = value.device_id === null ? null
    : boundedToken(value.device_id, MAX_CORRELATION_CHARS);
  const inode = value.inode === null ? null
    : boundedToken(value.inode, MAX_CORRELATION_CHARS);
  const rootRevision = value.root_revision;
  if (!projectId || (rootPath !== null && (!rootPath || rootPath.length > MAX_ROOT_PATH_CHARS))
    || !Number.isSafeInteger(rootRevision) || rootRevision < 0
    || (rootPath === null && (rootId !== null || deviceId !== null || inode !== null))
    || (rootPath !== null && !rootId)
    || ((deviceId === null) !== (inode === null))) {
    throw new Error('Captured project authority fields are invalid.');
  }
  return deepFreeze({
    project_id: projectId,
    root_path: rootPath,
    root_id: rootId,
    root_revision: rootRevision,
    device_id: deviceId,
    inode,
  });
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isPlainRecord(value)) {
    return `{${Object.keys(value).sort().map((key) => (
      `${JSON.stringify(key)}:${canonicalJson(value[key])}`
    )).join(',')}}`;
  }
  return JSON.stringify(value);
}

function operationSignature(toolName, args) {
  return `${toolName}\n${canonicalJson(args)}`;
}

function rejected(operationId, code, reason, message) {
  return {
    schema_version: EXECUTION_CONTEXT_SCHEMA_VERSION,
    status: 'rejected',
    operation_id: boundedToken(operationId, MAX_OPERATION_CHARS),
    error: { code, reason, message },
  };
}

function validateRuntimeOperation(params) {
  const envelope = isPlainRecord(params) ? grants.readOperationEnvelope(params) : { ok: false };
  if (!envelope.ok) {
    return { ok: false, reason: 'invalid_schema', message: t('error.runtime.operationSchema', 'Runtime operation has an invalid schema.') };
  }
  const requestId = boundedToken(params.request_id, MAX_CORRELATION_CHARS);
  const sessionId = boundedToken(params.session_id, MAX_CORRELATION_CHARS);
  const authorityRevision = boundedToken(params.authority_revision, MAX_CORRELATION_CHARS);
  const operationId = boundedToken(params.operation_id, MAX_OPERATION_CHARS);
  const toolName = boundedToken(params.tool_name, MAX_OPERATION_CHARS);
  if (params.api_version !== SIDECAR_API_VERSION
    || params.schema_version !== EXECUTION_CONTEXT_SCHEMA_VERSION || params.phase !== 'check'
    || !requestId || !sessionId || !authorityRevision || !operationId || !toolName
    || !isPlainRecord(params.arguments)) {
    return { ok: false, reason: 'invalid_schema', message: t('error.runtime.operationFields', 'Runtime operation fields are invalid.') };
  }
  try {
    const args = cloneJson(params.arguments, 'Runtime operation', MAX_RUNTIME_OPERATION_BYTES);
    if (Buffer.byteLength(JSON.stringify({ ...params, arguments: args }), 'utf8')
      > MAX_RUNTIME_OPERATION_BYTES) {
      throw new Error('Runtime operation exceeds its encoded size limit.');
    }
    return { ok: true, requestId, sessionId, authorityRevision, operationId, toolName, args, grant: envelope.grant };
  } catch (error) {
    return { ok: false, reason: 'payload_too_large', message: error.message };
  }
}

function normalizeSkillsConfig(config) {
  const source = config || EMPTY_SKILLS_CONFIG;
  if (!isPlainRecord(source)
    || Object.keys(source).sort().join('\0') !== SKILLS_CONFIG_KEYS.join('\0')) {
    throw new Error('Skills configuration has an invalid schema.');
  }
  const roots = ['skills_bundled_root', 'skills_user_root', 'skills_project_root'];
  const flags = ['skills_bundled_enabled', 'skills_user_enabled', 'skills_project_enabled'];
  if (roots.some((key) => source[key] !== null
    && (typeof source[key] !== 'string' || !source[key] || source[key].length > MAX_ROOT_PATH_CHARS))
    || flags.some((key) => typeof source[key] !== 'boolean')
    || !['auto', 'on', 'off'].includes(source.skills_auto_index)
    || !Array.isArray(source.skills_disabled_ids)
    || source.skills_disabled_ids.length > 512
    || source.skills_disabled_ids.some((value) => !boundedToken(value, MAX_OPERATION_CHARS))) {
    throw new Error('Skills configuration fields are invalid.');
  }
  return {
    skills_bundled_root: source.skills_bundled_root,
    skills_user_root: source.skills_user_root,
    skills_project_root: source.skills_project_root,
    skills_bundled_enabled: source.skills_bundled_enabled,
    skills_user_enabled: source.skills_user_enabled,
    skills_project_enabled: source.skills_project_enabled,
    skills_disabled_ids: [...source.skills_disabled_ids],
    skills_auto_index: source.skills_auto_index,
  };
}

function getTrustedExecutionBinding(binding) {
  const state = bindingStates.get(binding);
  return state && !state.closed ? state.trustedContext : null;
}

// Grow-only for the binding's life; always-on tools are never disabled.
function addLiveDisabledTools(state, toolNames) {
  let changed = false;
  for (const value of Array.isArray(toolNames) ? toolNames : []) {
    if (state.liveDisabledTools.size >= 512) break;
    const name = boundedToken(value, MAX_OPERATION_CHARS);
    if (!name || ALWAYS_ON_TOOL_NAMES.includes(name) || state.liveDisabledTools.has(name)) continue;
    state.liveDisabledTools.add(name);
    changed = true;
  }
  return changed;
}

// Taken away after the turn began: by a switch, or by offline lockdown, which also refuses every tool it has no entry
// for (MCP, plugins), so it cannot be a list of names (JB-435).
function isTakenAway(state, toolName) {
  return state.liveDisabledTools.has(toolName) || !isToolAvailableDuringSessionLockdown(toolName, state.lockedDown);
}

class SessionExecutionAuthority {
  constructor({
    projectAuthority,
    permissionStore,
    knowledgeService,
    skillsService = null,
    generalScratchService = null,
    resolveProjectWorkspaceServices,
    resolveSessionDisabledTools = null,
    isSessionLockedDown = () => false,
    resolveExternalToolDescriptor = null,
    isReadOnlyCommandsEnabled = null,
    resolveWorktreeService = null, logger = null, resolveCommandOverlay = null, resolveTerminalRule = null,
    randomUUID: createUUID = randomUUID,
  } = {}) {
    if (!projectAuthority || typeof projectAuthority.captureSession !== 'function'
      || typeof projectAuthority.requireCurrent !== 'function') {
      throw new TypeError('SessionExecutionAuthority requires project authority.');
    }
    if (!permissionStore || typeof permissionStore.getSnapshot !== 'function') {
      throw new TypeError('SessionExecutionAuthority requires a permission store.');
    }
    if (!knowledgeService || typeof knowledgeService.getSidecarConfig !== 'function') {
      throw new TypeError('SessionExecutionAuthority requires a knowledge service.');
    }
    if (typeof resolveProjectWorkspaceServices !== 'function') {
      throw new TypeError('SessionExecutionAuthority requires scoped workspace services.');
    }
    this._projectAuthority = projectAuthority;
    this._permissionStore = permissionStore;
    this._knowledgeService = knowledgeService;
    this._skillsService = skillsService;
    this._generalScratch = generalScratchService || null;
    this._resolveProjectWorkspaceServices = resolveProjectWorkspaceServices;
    this._createUUID = createUUID;
    this._resolveSessionDisabledTools = resolveSessionDisabledTools;
    this._resolveExternalToolDescriptor = typeof resolveExternalToolDescriptor === 'function'
      ? resolveExternalToolDescriptor : null;
    this._readOnlyCommandsEnabled = typeof isReadOnlyCommandsEnabled === 'function' ? isReadOnlyCommandsEnabled : () => false;
    this._sessionBindings = new Map();
    this._isSessionLockedDown = isSessionLockedDown;
    this._resolveCommandOverlay = resolveCommandOverlay; // row 224: the project environment for a command
    this._resolveTerminalRule = resolveTerminalRule; // JB-502: (sessionId, args) -> the rule where terminal_run would run
    this._helperWorktrees = new HelperWorktreeAuthority({ resolveWorktreeService: resolveWorktreeService || undefined, logger });
  }

  _executionDescriptor(toolName) {
    const builtin = builtinExecutionDescriptor(toolName);
    if (builtin || !this._resolveExternalToolDescriptor) return builtin;
    try {
      const external = this._resolveExternalToolDescriptor(toolName);
      return external && typeof external === 'object' && external.name === toolName
        && external.source_kind === 'mcp' ? external : undefined;
    } catch (_error) {
      return undefined;
    }
  }

  // `commitOnly`: the turn a pressed Commit card started; its prompt promises no push, and here that is kept.
  policySnapshot(authority, commitOnly) {
    const snapshot = this._permissionStore.getSnapshot(authority);
    return commitOnly ? { ...snapshot, rules: [...COMMIT_ONLY_RULES, ...(snapshot?.rules || [])] } : snapshot;
  }

  captureSession(sessionId, {
    requestId, signal = null, mode = '', readOnly = false, toolPreferences = null,
    approvalMode = 'prompt', handoffPreparation = null, callGate = null, keepsNotes = false, commitOnly = false,
  } = {}) {
    const normalizedSessionId = boundedToken(sessionId, MAX_CORRELATION_CHARS);
    const normalizedRequestId = boundedToken(requestId, MAX_CORRELATION_CHARS);
    if (!normalizedSessionId || !normalizedRequestId) {
      throw new Error('Session and request identity are required for execution authority.');
    }
    // The handoff-only preparation turn (cp5a): the application-authored {proposal_id, attempt_id}
    // is recorded once at capture; a present but malformed value fails the capture closed.
    const preparation = handoffPreparation == null ? null : normalizeHandoffPreparation(handoffPreparation);
    if (handoffPreparation != null && !preparation) throw new Error('Session handoff preparation is invalid.');
    const authority = normalizeCapturedAuthority(
      this._projectAuthority.captureSession(normalizedSessionId)
    );
    const authorityRevision = boundedToken(this._createUUID(), MAX_CORRELATION_CHARS);
    if (!authorityRevision) throw new Error('Execution authority revision is invalid.');
    const policySnapshot = deepFreeze(cloneJson(
      this.policySnapshot(authority, commitOnly), 'Tool policy snapshot', MAX_POLICY_SNAPSHOT_BYTES
    ));
    const knowledgeConfig = this._knowledgeService.getSidecarConfig({ projectId: authority.project_id });
    const knowledgeRoots = deepFreeze(authority.root_path ? normalizeKnowledgeRoots(knowledgeConfig) : []);
    const normalizedSkills = normalizeSkillsConfig(this._skillsService?.getSidecarConfig?.({ authority }));
    if (!authority.root_path) {
      normalizedSkills.skills_project_root = null;
      normalizedSkills.skills_project_enabled = false;
    }
    const skillsConfig = deepFreeze(cloneJson(normalizedSkills, 'Skills configuration', 256 * 1024));
    const services = this._resolveProjectWorkspaceServices(authority, { sessionId: normalizedSessionId });
    if (!services || typeof services !== 'object' || Array.isArray(services)) {
      throw new Error('Scoped project workspace services are unavailable.');
    }
    const requestedMode = String(mode || '').trim().slice(0, 40);
    const nonPlanMode = requestedMode === 'plan' ? 'assist' : requestedMode;
    const runState = resolveCurrentRunState(this._projectAuthority, normalizedSessionId,
      nonPlanMode, readOnly === true);
    const capturedMode = runState?.mode || requestedMode;
    const capturedPropose = runState?.runMode === 'propose';
    const capturedReadOnly = readOnly === true || capturedMode === 'plan' || capturedPropose;
    const allowed = this._generalScratch;
    const generalScratchEligible = !authority.root_path && Boolean(allowed?.isEligibleGeneralSession?.(normalizedSessionId));
    const plannedScratchRoot = generalScratchEligible ? (allowed?.plannedScratchDir?.(normalizedSessionId) || null) : null;
    const executionContext = deepFreeze({
      schema_version: EXECUTION_CONTEXT_SCHEMA_VERSION,
      authority_revision: authorityRevision,
      ...authority,
      ...(plannedScratchRoot ? { general_scratch_root: plannedScratchRoot } : {}),
      tool_policy_snapshot: policySnapshot,
      knowledge_roots: knowledgeRoots,
      skills_config: skillsConfig,
    });
    if (Buffer.byteLength(JSON.stringify(executionContext), 'utf8') > MAX_EXECUTION_CONTEXT_BYTES) {
      throw new Error('Execution context exceeds its encoded size limit.');
    }
    const binding = Object.freeze({});
    const frozenServices = Object.freeze({ ...services });
    const trustedContext = Object.freeze({
      get authority() { return bindingStates.get(binding)?.authority || authority; },
      get services() { return bindingStates.get(binding)?.services || frozenServices; },
      sessionId: normalizedSessionId,
      requestId: normalizedRequestId,
      get authorityRevision() { return bindingStates.get(binding)?.authorityRevision || authorityRevision; },
      handoffPreparation: preparation
        ? Object.freeze({ proposalId: preparation.proposal_id, attemptId: preparation.attempt_id }) : null,
      get mode() { return bindingStates.get(binding)?.mode || capturedMode; },
      get readOnly() { return bindingStates.get(binding)?.readOnly ?? capturedReadOnly; },
      get autoRun() { return bindingStates.get(binding)?.autoRun === true; },
      capturedAutoRun: approvalMode === 'auto_run', // fixed at capture; autoRun follows an Ask -> Auto flip
      assertCurrent: () => this.requireCurrent(binding),
      describeToolAvailability: (status) => {
        this.requireCurrent(binding);
        const state = bindingStates.get(binding);
        return scopedToolAvailability(status, { ...state, liveDisabledTools: { has: (name) => isTakenAway(state, name) } },
          (name) => this._executionDescriptor(name));
      },
    });
    bindingStates.set(binding, {
      authority, services: frozenServices,
      generalScratchEligible,
      generalScratchToolAllowed: (name) => Boolean(allowed?.isToolAllowedInScratch?.(name)),
      approved: new Map(), autoRun: approvalMode === 'auto_run',
      capturedRunMode: runState?.runMode || '', authorityRevision, binding, closed: false,
      initialDisabledTools: new Set(), liveDisabledTools: new Set(), lockedDown: this._isSessionLockedDown(normalizedSessionId) === true, executionContext, mode: capturedMode, nonPlanMode,
      planApprovals: new Map(), readOnlyCommandGrants: new Map(), nonPlanReadOnly: readOnly === true,
      proposeMode: capturedPropose, readOnly: capturedReadOnly, requestId: normalizedRequestId,
      sessionId: normalizedSessionId, signal,
      toolPreferences: isPlainRecord(toolPreferences) ? cloneJson(toolPreferences, 'Tool preferences', 64 * 1024) : null,
      trustedContext, callGate, keepsNotes, commitOnly,
    });
    if (!this._sessionBindings.has(normalizedSessionId)) {
      this._sessionBindings.set(normalizedSessionId, new Set());
    }
    this._sessionBindings.get(normalizedSessionId).add(binding);
    // A turn captures further bindings after it starts (stream, resume after a
    // pause, replacement). Each starts from the chat's current switches, so a
    // tool switched off mid-turn stays off for the rest of that turn.
    let currentlyDisabled = [];
    try { currentlyDisabled = this._resolveSessionDisabledTools?.(normalizedSessionId) || []; }
    catch (_error) { /* the request's captured preferences still apply */ }
    const capturedState = bindingStates.get(binding);
    for (const name of currentlyDisabled) if (typeof name === 'string' && name) capturedState.initialDisabledTools.add(name);
    addLiveDisabledTools(capturedState, currentlyDisabled);
    return binding;
  }

  disableToolsForSession(sessionId, toolNames) {
    const bindings = this._sessionBindings.get(sessionId);
    if (!bindings || !Array.isArray(toolNames) || !toolNames.length) return 0;
    let updated = 0;
    for (const binding of bindings) {
      const state = bindingStates.get(binding);
      if (!state || state.closed) continue;
      if (addLiveDisabledTools(state, toolNames)) updated += 1;
    }
    return updated;
  }

  // Offline lockdown went on for this chat: its running turns lose every tool lockdown refuses. A binding made later
  // reads the chat as it is then (isSessionLockedDown).
  lockDownSession(sessionId) {
    for (const binding of this._sessionBindings.get(sessionId) || []) bindingStates.get(binding).lockedDown = true;
  }

  // Force local went on: no running turn, whatever its chat, may call these from here on.
  disableToolsInRunningTurns(toolNames) {
    for (const sessionId of this._sessionBindings.keys()) this.disableToolsForSession(sessionId, toolNames);
  }

  // The user switched this tool (or the network) off after the turn began, so asking about a call of it would be pointless.
  isToolSwitchedOff(binding, toolName) {
    const state = bindingStates.get(binding);
    return Boolean(state && !state.closed && isTakenAway(state, toolName));
  }

  // Whether any live binding for `sessionId` was captured with any of `toolNames` enabled, even if switched off since (JB-731).
  hasLiveTurnWithTools(sessionId, toolNames) {
    const bindings = this._sessionBindings.get(sessionId);
    if (!bindings || !Array.isArray(toolNames) || !toolNames.length) return false;
    for (const binding of bindings) {
      const state = bindingStates.get(binding);
      if (!state || state.closed) continue;
      // Non-tool bindings (e.g. command_proposal or read-only inference with toolPreferences: null) do not run PC tools.
      const disabled = state.toolPreferences?.disabled_tools;
      const allowlist = Array.isArray(state.toolPreferences?.enabled_tools) && state.toolPreferences.enabled_tools.length
        ? state.toolPreferences.enabled_tools : null;
      for (const name of toolNames) {
        if (state.initialDisabledTools.has(name)) continue;
        if (allowlist && !allowlist.includes(name)) continue;
        if (!Array.isArray(disabled) || !disabled.includes(name)) return true;
      }
    }
    return false;
  }

  // Row 252: does an "Ask before" rule from Settings cover this call? Then only the person answers its card.
  needsFreshApproval(binding, toolName, args) {
    const state = bindingStates.get(binding);
    if (!state || state.closed) return false;
    try {
      // The Jenny chat has no project, but its terminal may run in one: that project's rules count (JB-502).
      if (toolName === 'terminal_run' && this._resolveTerminalRule?.(state.sessionId, args)) return true;
      return requiresFreshApproval(evaluatePolicy({ descriptor: this._executionDescriptor(toolName) || { name: toolName },
        args, mode: state.mode, snapshot: this.policySnapshot(state.authority, state.commitOnly) }));
    } catch (_error) {
      return true;
    }
  }

  // JB-502: what one project's own command rules say about a call, whichever chat makes it: 'deny', 'ask' or ''.
  projectCommandRule(project, toolName, args) {
    const rules = this._permissionStore.projectToolRules?.policyRules(
      { project_id: project.id, root_id: project.root_id, root_path: project.root_path }) || [];
    const policy = evaluatePolicy({ descriptor: this._executionDescriptor(toolName) || { name: toolName }, args,
      snapshot: { version: 1, legacy_policies: {}, rules } });
    if (policy.stage === 'user_deny') return 'deny';
    return requiresFreshApproval(policy) ? 'ask' : '';
  }

  toExecutionContext(binding) {
    const state = bindingStates.get(binding);
    if (!state || state.closed) throw new Error('Execution authority is unavailable.');
    return state.executionContext;
  }

  _assertRunStateCurrent(state) {
    const currentRunState = resolveCurrentRunState(this._projectAuthority, state.sessionId,
      state.nonPlanMode, state.nonPlanReadOnly);
    if (currentRunState && (currentRunState.mode !== state.mode
      || (currentRunState.readOnly && !state.readOnly)
      || (currentRunState.runMode === 'propose') !== state.proposeMode
      || (state.autoRun && currentRunState.runMode !== 'auto'))) {
      // Coded so the terminal classifier can name the user's own mode flip
      // (calm card, retry alone) instead of the generic retry copy.
      throw Object.assign(
        new Error('The run mode changed while this request was running, so the reply stopped.'),
        { code: 'run_mode_changed', retryable: true }
      );
    }
    // Follow an observed Ask -> Auto flip (the sidecar already stopped asking); a request
    // captured while already Auto keeps its prompt approvals (2026-10-31 session review).
    const flippedToAuto = currentRunState?.runMode === 'auto' && state.capturedRunMode !== 'auto';
    if (flippedToAuto && !state.autoRun && !state.readOnly) state.autoRun = true;
  }

  requireCurrent(binding) {
    const state = bindingStates.get(binding);
    if (!state || state.closed || state.signal?.aborted) {
      throw new Error('Execution authority is cancelled or unavailable.');
    }
    const sessionAuthority = this._projectAuthority.captureSession(state.sessionId);
    if (!authoritiesMatch(sessionAuthority, state.authority)) {
      throw new Error('Session project authority changed during the request.');
    }
    this._projectAuthority.requireCurrent(state.authority, { captured: sessionAuthority });
    this._assertRunStateCurrent(state);
    return state.authority;
  }

  currentRootPath(binding) { const s = bindingStates.get(binding); return String(s?.authority?.root_path || s?.generalScratchRoot || ''); } // no IO; follows worktree/scratch
  noteApproved(binding, { operationId, toolName, arguments: args, decision } = {}) {
    const state = bindingStates.get(binding);
    this.requireCurrent(binding);
    const normalizedOperationId = boundedToken(operationId, MAX_OPERATION_CHARS);
    const normalizedToolName = boundedToken(toolName, MAX_OPERATION_CHARS);
    if (!state || !normalizedOperationId || !normalizedToolName || !isPlainRecord(args)) return false;
    state.approved.set(normalizedOperationId, operationSignature(normalizedToolName, args));
    if (normalizedToolName === 'exit_plan_mode' && ['approved', 'approved_auto'].includes(decision)) {
      state.planApprovals.set(normalizedOperationId, decision);
    }
    return true;
  }

  preparePlanExit(binding, { operationId, arguments: args, decision } = {}) {
    const state = bindingStates.get(binding);
    const assertApproved = (checkCurrent = true) => {
      if (checkCurrent) this.requireCurrent(binding);
      if (state.mode !== 'plan' || state.nonPlanReadOnly
        || state.planApprovals.get(operationId) !== decision
        || !['approved', 'approved_auto'].includes(decision)
        || state.approved.get(operationId) !== operationSignature('exit_plan_mode', args)) {
        throw new Error('Plan exit requires the exact approved operation and writable authority.');
      }
    };
    assertApproved();
    return (restoredMode = decision === 'approved_auto' ? 'auto' : 'ask') => {
      assertApproved(false);
      const previousAutoRun = state.autoRun;
      state.mode = state.nonPlanMode;
      state.readOnly = false;
      state.autoRun = restoredMode === 'auto';
      try { this.requireCurrent(binding); } catch (error) {
        state.mode = 'plan'; state.readOnly = true; state.autoRun = previousAutoRun;
        throw error;
      }
      state.planApprovals.delete(operationId);
    };
  }

  // Row 237: per-chat worktree root switch on this live binding (worktree-transition-authority.js).
  prepareWorktreeTransition(binding, options) {
    const state = bindingStates.get(binding);
    return prepareSessionWorktreeTransition(this, state, options, {
      requireCurrent: () => this.requireCurrent(binding),
      assertRunStateCurrent: () => this._assertRunStateCurrent(state),
      operationSignature, normalizeCapturedAuthority,
      cloneJson, deepFreeze, normalizeSkillsConfig, boundedToken,
      limits: { schemaVersion: EXECUTION_CONTEXT_SCHEMA_VERSION, maxPolicySnapshotBytes: MAX_POLICY_SNAPSHOT_BYTES,
        maxExecutionContextBytes: MAX_EXECUTION_CONTEXT_BYTES, maxCorrelationChars: MAX_CORRELATION_CHARS },
    });
  }

  // Row 184 W3: issue or settle a writing helper's worktree on this binding (helper-worktree-authority.js).
  // `mayWrite`: the owner's "Let helpers edit files" switch (Wave 4); off, no new one is issued.
  handleHelperWorktree(binding, params, mayWrite = true) {
    if (!mayWrite && params?.action === 'create') {
      return rejected(params.operation_id, TOOL_ERROR_CODES.POLICY_DENIED, 'helper_worktree_refused', 'The owner turned off helpers that edit files.');
    }
    return this._helperWorktrees.handle(bindingStates.get(binding), params, () => this.requireCurrent(binding));
  }

  checkRuntimeOperation(binding, params) {
    const validation = validateRuntimeOperation(params);
    const operationId = validation.ok ? validation.operationId : params?.operation_id;
    if (!validation.ok) {
      return rejected(operationId, RUNTIME_ERROR_CODES.ADMISSION_REJECTED, validation.reason, validation.message);
    }
    const state = bindingStates.get(binding);
    if (!state || state.closed || state.signal?.aborted
      || validation.requestId !== state.requestId
      || validation.sessionId !== state.sessionId
      || validation.authorityRevision !== state.authorityRevision) {
      return rejected(validation.operationId, RUNTIME_ERROR_CODES.ADMISSION_REJECTED, 'authority_mismatch',
        'Runtime operation authority does not match the active request.');
    }
    try {
      this.requireCurrent(binding);
    } catch (error) {
      return rejected(validation.operationId, PROJECT_ERROR_CODES.STALE, 'project_authority_stale',
        String(error?.message || error || 'Project authority is stale.').slice(0, 300));
    }
    // A handoff preparation turn may only call complete_session_handoff, which runs through the
    // Electron tool bridge; it is never a runtime resource operation.
    if (state.trustedContext.handoffPreparation) {
      return rejected(validation.operationId, TOOL_ERROR_CODES.POLICY_DENIED, 'handoff_preparation_only',
        'This turn may only complete the session handoff.');
    }
    const signature = operationSignature(validation.toolName, validation.args);
    const roGrant = grants.readOnlyCommandGrantApplies(validation, this._readOnlyCommandsEnabled(),
      state.readOnlyCommandGrants.get(validation.operationId) === signature);
    const descriptor = this._executionDescriptor(validation.toolName);
    const effectiveRootPath = state.authority.root_path
      || (descriptor?.workspace_required && state.generalScratchEligible && state.generalScratchToolAllowed(validation.toolName)
        ? (state.generalScratchRoot || (state.generalScratchRoot = this._generalScratch?.resolveToolRoot?.(state.sessionId, validation.toolName) || null))
        : null);
    if (!descriptor || (descriptor.workspace_required && !effectiveRootPath)) {
      return rejected(validation.operationId, TOOL_ERROR_CODES.DISABLED, 'tool_unavailable',
        'The tool is unavailable for this captured project authority.');
    }
    if ((descriptor.plan_mode_only && state.mode !== 'plan')
      || (descriptor.propose_mode_only && state.proposeMode !== true)
      || (state.readOnly && !roGrant && effectiveSideEffecting(descriptor, validation.args)
        && !(state.mode === 'plan' && !state.nonPlanReadOnly
          && allowsPlanArtifact(descriptor, validation.args))
        // Row 257 Wave 5: a specialist's own notes are not the project's.
        && !(state.keepsNotes && descriptor.name === 'memory'))) {
      return rejected(validation.operationId, TOOL_ERROR_CODES.POLICY_DENIED, 'read_only',
        'The tool operation is unavailable in the captured read-only mode.');
    }
    const preferences = state.toolPreferences;
    const allowlist = Array.isArray(preferences?.enabled_tools) && preferences.enabled_tools.length ? preferences.enabled_tools : null; // handoff prep, row 86 digests
    if ((Array.isArray(preferences?.disabled_tools) && preferences.disabled_tools.includes(validation.toolName))
      || (allowlist && !allowlist.includes(validation.toolName)) || isTakenAway(state, validation.toolName)) {
      return rejected(validation.operationId, TOOL_ERROR_CODES.POLICY_DENIED, 'tool_disabled',
        'The tool is disabled for this request.');
    }
    // Rows 257 Wave 5 and 286: what the owner may have changed since this helper started.
    const gated = state.callGate ? state.callGate(validation.toolName, validation.args) : '';
    if (gated) return rejected(validation.operationId, TOOL_ERROR_CODES.POLICY_DENIED, 'helper_refused', gated);
    let snapshot;
    try {
      snapshot = this.policySnapshot(state.authority, state.commitOnly);
    } catch (_error) {
      return rejected(validation.operationId, TOOL_ERROR_CODES.POLICY_DENIED, 'policy_unavailable',
        'Current tool policy is unavailable.');
    }
    const policy = evaluatePolicy({
      descriptor,
      args: validation.args,
      mode: state.mode,
      snapshot,
    });
    const approvedSignature = state.approved.get(validation.operationId);
    const approved = approvedSignature === signature;
    // The trusted run grant covers ordinary asks; Python still applies its
    // mandatory destructive/interactive gates before this final authority check.
    const ordinaryAutoRun = state.autoRun && !descriptor.plan_mode_only && !descriptor.propose_mode_only;
    const planArtifactDefault = state.mode === 'plan' && !state.nonPlanReadOnly
      && allowsPlanArtifact(descriptor, validation.args)
      && policy.stage === 'tool_default' && policy.matched_rule_id === null;
    const roAsk = roGrant && grants.admitsPolicyAsk(policy, snapshot);
    // Row 252: "Ask before" in Settings takes only a recorded answer to this exact call.
    const covered = approved || (!requiresFreshApproval(policy) && (ordinaryAutoRun || planArtifactDefault || roAsk));
    if (policy.decision !== 'auto' && !(policy.decision === 'ask' && covered)) {
      return rejected(validation.operationId, TOOL_ERROR_CODES.POLICY_DENIED, 'policy_rejected',
        'The user\'s tool permissions do not allow this call and it was not approved. Do not repeat it: use a tool that is allowed, or tell the user which permission it needs.');
    }
    if (roGrant) state.readOnlyCommandGrants.set(validation.operationId, signature);
    return grantedOperation({ schemaVersion: EXECUTION_CONTEXT_SCHEMA_VERSION, operationId: validation.operationId,
      toolName: validation.toolName, rootPath: effectiveRootPath,
      resolveOverlay: (root) => this._resolveCommandOverlay?.(root, state.sessionId) });
  }

  close(binding) {
    const state = bindingStates.get(binding);
    if (!state) return false;
    state.closed = true;
    state.liveDisabledTools.clear();
    const bindings = this._sessionBindings.get(state.sessionId);
    bindings?.delete(binding);
    if (!bindings?.size) this._sessionBindings.delete(state.sessionId);
    state.approved.clear();
    state.planApprovals.clear();
    state.readOnlyCommandGrants.clear();
    void this._helperWorktrees.releaseAll(state);
    return true;
  }
}

module.exports = {
  EXECUTION_CONTEXT_SCHEMA_VERSION,
  MAX_EXECUTION_CONTEXT_BYTES,
  MAX_POLICY_SNAPSHOT_BYTES,
  MAX_RUNTIME_OPERATION_BYTES,
  SessionExecutionAuthority,
  getTrustedExecutionBinding,
  validateRuntimeOperation,
};
