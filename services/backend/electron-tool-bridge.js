'use strict';

const path = require('path');
const { executeHostedRunCommand, noteHostedRunCommandApproval } = require('./hosted-command-bridge');

const { TOOL_ERROR_CODES } = require('./error-codes');
const { FORBIDDEN_STORAGE_KEYS } = require('./tool-result-metadata-bounds');
const { getTrustedExecutionBinding } = require('./session-execution-authority');
const { withQuestionWithdrawal } = require('./runtime-decision-control');
const { emitToolProgress } = require('./chat-stream-tool-progress');
const { MID_TOOL_CONSENT_TOOLS } = require('../tools/mid-tool-consent');
const { MANIFEST_TOOLS } = require('../tools/tool-manifest-index');
const {
  resolveTurnImagePrompt, claimPinnedRender, releasePinnedRender,
} = require('./image-prompt-pin');

const MAX_BRIDGE_METADATA_DEPTH = 6;
const MAX_BRIDGE_METADATA_ITEMS = 100;
const MAX_BRIDGE_METADATA_STRING_LENGTH = 20_000;
const SENSITIVE_METADATA_VALUE_PATTERN = /\b(?:bearer\s+[a-z0-9._~+/=-]{12,}|sk-[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9_]{20,})\b/i;

const ELECTRON_BRIDGE_TOOL_NAMES = new Set(
  MANIFEST_TOOLS.filter((entry) => entry.owner === 'electron').map((entry) => entry.name),
);

function normalizeBridgeArguments(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {};
}

function normalizeArtifactDimension(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : 0;
}

function normalizeArtifactText(value) {
  return sanitizeBridgeMetadataString(value).trim();
}

function normalizeArtifactDisplayPath(value) {
  const raw = String(value || '').trim();
  if (SENSITIVE_METADATA_VALUE_PATTERN.test(raw)) return '';
  return raw.length > MAX_BRIDGE_METADATA_STRING_LENGTH
    ? raw.slice(0, MAX_BRIDGE_METADATA_STRING_LENGTH)
    : raw;
}

function containsUnsafePathFragment(value) {
  if (!value || typeof value !== 'string') return true;
  return value.includes('..') || value.includes('\0');
}

function isSafeDisplayPath(value) {
  const normalized = String(value || '').trim().replace(/\\/g, '/');
  if (!normalized || containsUnsafePathFragment(normalized)) return false;
  if (/^[a-z][a-z0-9+.-]*:/iu.test(normalized)) return false;
  if (normalized.startsWith('/') || normalized.startsWith('//')) return false;
  return true;
}

function normalizeGeneratedArtifacts(value) {
  return Array.isArray(value)
    ? value
      .filter((entry) => entry && typeof entry === 'object' && !Array.isArray(entry))
      .map((entry) => {
        const artifactKind = normalizeArtifactText(entry.artifact_kind);
        return {
          artifact_id: normalizeArtifactText(entry.artifact_id),
          artifact_kind: artifactKind,
          title: normalizeArtifactText(entry.title),
          file_name: normalizeArtifactText(entry.file_name),
          display_path: normalizeArtifactDisplayPath(entry.display_path),
          language: normalizeArtifactText(entry.language),
          mime_type: normalizeArtifactText(entry.mime_type || entry.mimeType),
          width: normalizeArtifactDimension(entry.width),
          height: normalizeArtifactDimension(entry.height),
          editable: artifactKind === 'image' ? false : entry.editable === true,
          status: normalizeArtifactText(entry.status || 'available') || 'available',
        };
      })
      .filter((entry) => (
        entry.artifact_id
        && entry.title
        && entry.file_name
        && isSafeDisplayPath(entry.display_path)
      ))
    : [];
}

function normalizeLocalGeneratedArtifacts(value) {
  return Array.isArray(value)
    ? value
      .filter((entry) => entry && typeof entry === 'object' && !Array.isArray(entry))
      .map((entry) => ({
        ...entry,
        artifact_id: String(entry.artifact_id || '').trim(),
        display_path: String(entry.display_path || '').trim(),
        absolute_path: String(entry.absolute_path || '').trim(),
      }))
      .filter((entry) => (
        entry.artifact_id
        && entry.display_path
        && entry.absolute_path
        && isSafeDisplayPath(entry.display_path)
        && !containsUnsafePathFragment(entry.absolute_path)
      ))
    : [];
}

// Matched per key segment (snake_case, kebab-case or camelCase), so `files`,
// `file_count`, `locale`, `max_tokens` and `cache_key` survive while
// `file_path`, `local_path`, `access_token`, `api_key` and `local_trusted` drop.
const SENSITIVE_METADATA_KEY_SEGMENTS = new Set([
  'absolute', 'path', 'paths', 'token', 'secret', 'secrets', 'password', 'passwords',
  'passwd', 'credential', 'credentials', 'apikey', 'trusted',
]);
const SENSITIVE_KEY_QUALIFIERS = new Set(['api', 'access', 'private', 'secret', 'auth', 'session']);
function isSensitiveMetadataKey(key) {
  const segments = String(key || '')
    .replace(/([a-z0-9])([A-Z])/gu, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(Boolean);
  if (segments.length === 1 && segments[0] === 'key') return true;
  return segments.some((segment, index) => SENSITIVE_METADATA_KEY_SEGMENTS.has(segment)
    || (segment === 'key' && index > 0 && SENSITIVE_KEY_QUALIFIERS.has(segments[index - 1])));
}

function sanitizeBridgeMetadataString(value) {
  const raw = String(value || '');
  if (SENSITIVE_METADATA_VALUE_PATTERN.test(raw)) {
    return '[redacted]';
  }
  return raw.length > MAX_BRIDGE_METADATA_STRING_LENGTH
    ? raw.slice(0, MAX_BRIDGE_METADATA_STRING_LENGTH)
    : raw;
}

function sanitizeBridgeMetadataValue(value, depth = 0) {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  if (typeof value === 'string') {
    return sanitizeBridgeMetadataString(value);
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'bigint') {
    return String(value);
  }
  if (depth >= MAX_BRIDGE_METADATA_DEPTH) {
    return '[truncated]';
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, MAX_BRIDGE_METADATA_ITEMS)
      .map((entry) => sanitizeBridgeMetadataValue(entry, depth + 1))
      .filter((entry) => entry !== undefined);
  }
  if (value && typeof value === 'object') {
    const sanitized = {};
    let entryCount = 0;
    for (const key in value) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      if (entryCount >= MAX_BRIDGE_METADATA_ITEMS) break;
      entryCount += 1;
      if (isForbiddenMetadataKey(key) || isSensitiveMetadataKey(key)) {
        continue;
      }
      const rawValue = value[key];
      const cleaned = sanitizeBridgeMetadataValue(rawValue, depth + 1);
      if (cleaned !== undefined) {
        sanitized[key] = cleaned;
      }
    }
    return sanitized;
  }
  return undefined;
}

// The stored-metadata prototype keys plus payloads the bridge never forwards.
const FORBIDDEN_BRIDGE_METADATA_KEYS = new Set([
  ...FORBIDDEN_STORAGE_KEYS, 'preview_image', 'previewImage', 'data_base64', 'trusted_attachments',
  'worktree_root_transition', 'worktreeRootTransition',
]);

function isForbiddenMetadataKey(key) {
  return FORBIDDEN_BRIDGE_METADATA_KEYS.has(key);
}

function sanitizeBridgeMetadata(value) {
  const metadata = value && typeof value === 'object' && !Array.isArray(value)
    ? value
    : {};
  const sanitized = {};
  let entryCount = 0;
  for (const [key, rawValue] of Object.entries(metadata)) {
    if (entryCount >= MAX_BRIDGE_METADATA_ITEMS) break;
    entryCount += 1;
    if (key === 'generatedArtifacts' || key === 'generated_artifacts'
      || isForbiddenMetadataKey(key) || isSensitiveMetadataKey(key)) {
      continue;
    }
    const cleaned = sanitizeBridgeMetadataValue(rawValue, 0);
    if (cleaned !== undefined) {
      sanitized[key] = cleaned;
    }
  }
  return sanitized;
}

function rememberLocalGeneratedArtifacts(service, { streamId, callId, artifacts }) {
  const normalizedStreamId = String(streamId || '').trim();
  const normalizedCallId = String(callId || '').trim();
  const list = normalizeLocalGeneratedArtifacts(artifacts);
  if (!service || !normalizedCallId || !list.length) {
    return;
  }
  if (!(service._electronToolGeneratedArtifactsByCall instanceof Map)) {
    service._electronToolGeneratedArtifactsByCall = new Map();
  }
  const key = `${normalizedStreamId}|${normalizedCallId}`;
  service._electronToolGeneratedArtifactsByCall.set(key, list);
  while (service._electronToolGeneratedArtifactsByCall.size > 100) {
    const oldest = service._electronToolGeneratedArtifactsByCall.keys().next().value;
    if (!oldest) break;
    service._electronToolGeneratedArtifactsByCall.delete(oldest);
  }
}

function resolveConfiguredWorkspaceRoot(service) {
  try {
    // Narrow getter per tool call (no whole-config clone); getState for duck-typed config services.
    const config = service?.configService;
    const root = typeof config?.getToolsWorkspaceRoot === 'function'
      ? config.getToolsWorkspaceRoot()
      : config?.getState?.()?.toolsWorkspaceRoot;
    const workspaceRoot = typeof root === 'string' ? root.trim() : '';
    return workspaceRoot ? path.resolve(workspaceRoot) : '';
  } catch (error) {
    service?._emitServiceLog?.('WARN', 'electron_tool_bridge.workspace_root_lookup_failed', {
      message: error?.message || String(error),
    });
    return '';
  }
}

function bridgeFailure(toolName, output, errorCode = TOOL_ERROR_CODES.EXECUTION_FAILED) {
  return {
    tool_name: String(toolName || 'electron_tool').trim() || 'electron_tool',
    output: String(output || 'Electron tool bridge failed.'),
    success: false,
    content_type: 'text',
    generated_artifacts: [],
    error_code: String(errorCode || TOOL_ERROR_CODES.EXECUTION_FAILED),
    metadata: {
      result_kind: 'electron_tool_bridge',
    },
  };
}


const { executeSandboxCommand, sandboxEnabled, ALLOWED: SANDBOX_BRIDGE_TOOLS } = require('../execution/command-bridge');
const { trackSandboxBridgeRequest } = require('../execution/execution-settlement');

// A render outlives a lost sidecar transport, whose response could only be
// dropped. The owning managed request aborts it and awaits its settlement before
// terminal teardown; a result that still landed is recorded through the
// persistence path the transport can no longer reach. A completed result stays
// tracked until its tool.result is handled: a reply written just before the
// transport died never comes back as one.
function trackImageBridgeExecution(service, streamId, signal, execute, recordLate, callId) {
  service._imageBridgeExecutions ||= new Map();
  const executions = service._imageBridgeExecutions;
  const entry = { controller: new AbortController(), lost: false, callId, completed: null, recordLate };
  entry.release = () => {
    executions.get(streamId)?.delete(entry);
    if (executions.get(streamId)?.size === 0) executions.delete(streamId);
  };
  const forward = () => entry.controller.abort(signal.reason);
  signal.addEventListener('abort', forward, { once: true });
  if (signal.aborted) forward();
  if (!executions.has(streamId)) executions.set(streamId, new Set());
  executions.get(streamId).add(entry);
  entry.settled = Promise.resolve().then(() => execute(entry.controller.signal)).then((result) => {
    if (entry.lost) { recordLate(result); entry.release(); } else entry.completed = { result };
    return result;
  }, (error) => { entry.release(); throw error; }).finally(() => signal.removeEventListener('abort', forward));
  return entry.settled;
}

function imageBridgeEntries(service, streamId) {
  return [...(service?._imageBridgeExecutions?.get(streamId) || [])];
}

async function abortImageBridgeExecutions(service, streamId) {
  const entries = imageBridgeEntries(service, streamId);
  for (const entry of entries) {
    if (entry.completed) { entry.release(); entry.recordLate(entry.completed.result); continue; }
    entry.lost = true;
    entry.controller.abort();
  }
  await Promise.allSettled(entries.map((entry) => entry.settled));
}

// The request settled normally: its handled results need no loss path.
function releaseImageBridgeExecutions(service, streamId, callId = null) {
  for (const entry of imageBridgeEntries(service, streamId)) {
    if (entry.completed && (callId === null || entry.callId === callId)) entry.release();
  }
}

async function executeElectronToolRequest(
  service,
  {
    params,
    sessionId,
    streamId,
    abortSignal = null,
    executionAuthority = null,
    sandboxAuthorization = null,
    authorize = null,
    suspendTurnClocks = null,
    canonicalReadOnly = true,
    runtimeDecisionControl = null,
    logicalTurnId = null,
    sessionIncarnation = null,
    restoredTurn = false,
    priorComputerSteps = undefined,
    beforeProducer = null,
    onProgress = null,
    imagePromptPin = null,
  } = {}
) {
  const payload = params && typeof params === 'object' && !Array.isArray(params) ? params : {};
  const toolName = String(payload.tool_name || '').trim();
  const callId = String(payload.tool_call_id || '').trim() || `electron_tool_${Date.now()}`;
  const input = normalizeBridgeArguments(payload.arguments);
  const planDecision = String(payload.plan_decision || '').trim().slice(0, 40);
  const planFeedback = String(payload.plan_feedback || '').trim().slice(0, 800);
  const editedPlan = payload.edited_plan && typeof payload.edited_plan === 'object'
    && !Array.isArray(payload.edited_plan) ? payload.edited_plan : null;
  const trustedExecution = getTrustedExecutionBinding(executionAuthority);
  if (executionAuthority && !trustedExecution) {
    return bridgeFailure(toolName, 'Session execution authority is invalid or expired.',
      TOOL_ERROR_CODES.DISABLED);
  }
  try {
    trustedExecution?.assertCurrent();
  } catch (_error) {
    return bridgeFailure(toolName, 'Session execution authority is stale or cancelled.',
      TOOL_ERROR_CODES.DISABLED);
  }
  // Handoff preparation turn (row 59 cp5a, D5): the request-bound capability lets exactly one tool
  // through and lets that tool run nowhere else. The sidecar enforces the same contract.
  const preparing = Boolean(trustedExecution?.handoffPreparation);
  if (preparing !== (toolName === 'complete_session_handoff')) {
    return bridgeFailure(toolName, preparing
      ? 'Only the session handoff is available in a handoff preparation turn.'
      : 'The session handoff is available only in a handoff preparation turn.', TOOL_ERROR_CODES.DISABLED);
  }
  const scopedSessionId = trustedExecution?.sessionId
    || String(sessionId || payload.session_id || '').trim();
  const scopedStreamId = trustedExecution?.requestId
    || String(streamId || payload.request_id || '').trim();
  // Without a trusted execution authority the payload's own mode flags are not
  // believed: the request runs as Plan + read-only.
  const effectivePlanMode = trustedExecution ? trustedExecution.mode === 'plan' : true;
  const effectiveReadOnly = trustedExecution ? trustedExecution.readOnly : true;

  if (service?.hostMode === 'server' && toolName === 'run_command') {
    if (effectivePlanMode || effectiveReadOnly) {
      return bridgeFailure(toolName, 'Command execution is unavailable in read-only or plan mode.', TOOL_ERROR_CODES.DISABLED);
    }
    return executeHostedRunCommand(service, {
      input,
      sessionId: scopedSessionId,
      streamId: scopedStreamId,
      abortSignal,
      projectAuthority: trustedExecution?.authority || null,
      executionAuthority, callId, beforeProducer,
    }, { bridgeFailure, sanitizeBridgeMetadata, maxOutputChars: MAX_BRIDGE_METADATA_STRING_LENGTH });
  }

  if (sandboxEnabled(service)) {
    if (!SANDBOX_BRIDGE_TOOLS.has(toolName)) return bridgeFailure(toolName, 'This execution path is unavailable in Docker sandbox mode.', TOOL_ERROR_CODES.DISABLED);
    if (toolName === 'run_command') {
      if (!payload.tool_call_id) return bridgeFailure(toolName, 'Sandbox call identity is required.');
      return executeSandboxCommand(service, { input, sessionId: scopedSessionId,
        streamId: scopedStreamId, callId, abortSignal,
        readOnly: effectiveReadOnly, planMode: effectivePlanMode, authorize: sandboxAuthorization,
        canonicalReadOnly, projectAuthority: trustedExecution?.authority || null, executionAuthority, beforeProducer });
    }
  }
  if (service?.hostMode === 'server' && !['ask_user', 'exit_plan_mode', 'jenny_help'].includes(toolName)) {
    return bridgeFailure(toolName, 'Tool is unavailable in the hosted execution policy.', TOOL_ERROR_CODES.DISABLED);
  }

  // Row 224 C8a: __jenny_lsp_file_errors is an internal sidecar-originated op (the language
  // servers' errors for a file the agent just wrote), never model-callable. Only a
  // project-relative path is read; the project root comes from the trusted binding.
  if (toolName === '__jenny_lsp_file_errors') {
    const lspService = trustedExecution?.services?.workspaceLspService;
    const relative = typeof input.path === 'string' ? input.path : '';
    const answer = lspService && relative
      ? await lspService.fileErrors(relative, { signal: abortSignal }).catch(() => ({ status: 'unavailable', reason: 'failed' }))
      : { status: 'unavailable', reason: lspService ? 'bad_path' : 'no_project' };
    return {
      tool_name: toolName, output: JSON.stringify(answer), success: true, content_type: 'text',
      generated_artifacts: [], error_code: null, metadata: { result_kind: 'lsp_file_errors', status: String(answer?.status || '') },
    };
  }

  // __jenny_git_checkpoint is an internal sidecar-originated op (auto-checkpoint
  // before the first repo mutation of a run), never model-callable. It routes
  // straight to WorkspaceGitService.createCheckpoint and MUST bypass
  // toolExecutor.executePreApproved entirely, so no policy/plan-mode/approval
  // checks apply — hence this special-case runs before the allowlist check.
  if (toolName === '__jenny_git_checkpoint') {
    const gitService = trustedExecution
      ? trustedExecution.services.workspaceGitService
      : service?.workspaceGitService;
    if (!gitService || typeof gitService.createCheckpoint !== 'function') {
      return bridgeFailure(toolName, 'Auto-checkpoint git service unavailable.');
    }
    let result;
    try {
      result = await gitService.createCheckpoint({
        session: scopedSessionId,
        signal: abortSignal,
        // A clean tree still gets a ref: the run's restore point (row 34 S5).
        allowClean: true,
      });
    } catch (error) {
      return bridgeFailure(toolName, `Auto-checkpoint failed: ${error?.message || String(error)}`);
    }
    // `result` is always a non-null object here — createCheckpoint returns an
    // object on every path and a throw was already caught above — so no
    // `result &&` guards are needed below.
    const created = result.created === true;
    return {
      tool_name: toolName,
      output: created
        ? `checkpoint ${result.ref}`
        : `no checkpoint (${result.reason || 'skipped'})`,
      success: result.ok !== false,
      content_type: 'text',
      generated_artifacts: [],
      error_code: null,
      metadata: {
        result_kind: 'auto_checkpoint',
        created,
        ref: result.ref || '',
        sequence: result.sequence || 0,
        reason: result.reason || '',
      },
    };
  }

  if (!ELECTRON_BRIDGE_TOOL_NAMES.has(toolName)) {
    return bridgeFailure(
      toolName,
      `Electron tool bridge rejected unsupported tool "${toolName || 'unknown'}".`,
      TOOL_ERROR_CODES.UNKNOWN
    );
  }
  // A tool switched off mid-turn (e.g. Browser Use or Computer Use) cannot run even without a fresh approval card (JB-731).
  if (executionAuthority && service?.sessionExecutionAuthority?.isToolSwitchedOff?.(executionAuthority, toolName) === true) {
    return bridgeFailure(toolName, 'Tool was switched off for this chat.', TOOL_ERROR_CODES.POLICY_DENIED);
  }

  const toolExecutor = service?.toolExecutor;
  if (!toolExecutor || typeof toolExecutor.executePreApproved !== 'function') {
    return bridgeFailure(toolName, 'Electron tool bridge is unavailable.');
  }

  const workingDirectory = trustedExecution
    ? trustedExecution.authority.root_path || ''
    : resolveConfiguredWorkspaceRoot(service);
  const result = await toolExecutor.executePreApproved(
    { callId, toolName, input },
    {
      planMode: effectivePlanMode,
      readOnly: effectiveReadOnly,
      planDecision,
      planFeedback,
      planEditedPlan: editedPlan,
      sessionId: scopedSessionId,
      streamId: scopedStreamId,
      logicalTurnId,
      sessionIncarnation,
      ...(restoredTurn === true ? { restoredTurn: true } : {}),
      ...(Number.isInteger(priorComputerSteps) && priorComputerSteps >= 0 ? { priorComputerSteps } : {}),
      workingDirectory,
      backendService: service,
      abortSignal,
      executionAuthority,
      projectAuthority: trustedExecution?.authority || null,
      beforeProducer,
      ...(typeof onProgress === 'function' ? { onProgress } : {}),
      ...(toolName === 'image_generate' && imagePromptPin ? { imagePromptPin } : {}),
      ...(toolName === 'ask_user' && runtimeDecisionControl ? {
        runtimeDecisionControl: withQuestionWithdrawal(runtimeDecisionControl, service, {
          sessionId: scopedSessionId, streamId: scopedStreamId, callId, turnId: logicalTurnId,
        }),
        runtimeDecision: payload.runtime_decision,
      } : {}),
    },
    { authorize, suspendTurnClocks }
  );
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return bridgeFailure(toolName, 'Electron tool bridge returned a malformed executor result.');
  }
  if (typeof result.isError !== 'boolean') {
    return bridgeFailure(toolName, 'Electron tool bridge result omitted a valid isError flag.');
  }
  const rawMetadata = result && typeof result.metadata === 'object' && !Array.isArray(result.metadata)
    ? { ...result.metadata }
    : {};
  const generatedArtifacts = normalizeGeneratedArtifacts(rawMetadata.generatedArtifacts);
  rememberLocalGeneratedArtifacts(service, {
    streamId: scopedStreamId,
    callId,
    artifacts: rawMetadata.generatedArtifacts,
  });
  const metadata = sanitizeBridgeMetadata(rawMetadata);
  // preview_test screenshots and image_generate pictures reach a vision chat model.
  // Row 196: a computer step carries the window's picture when it has one.
  const carriesPreviewImage = toolName === 'image_generate' || toolName === 'run_view_look' || toolName === 'view_picture' || toolName === 'computer'
    || (toolName === 'browser' && (input.action === 'screenshot' || input.action === 'wait'))
    || (toolName === 'preview_test' && input.screenshot === true);
  const carriesWorktreeTransition = (toolName === 'worktree_select' || toolName === 'worktree_delete')
    && result.isError === false
    && result.worktreeRootTransition?.call_id === callId
    && result.worktreeRootTransition?.execution_context
    && typeof result.worktreeRootTransition.execution_context === 'object';

  return {
    tool_name: toolName,
    output: String(result?.content || ''),
    success: result.isError === false,
    content_type: 'text',
    generated_artifacts: generatedArtifacts,
    error_code: String(result?.errorCode || '').trim() || null,
    metadata,
    ...(carriesPreviewImage && result.isError === false
      && Buffer.isBuffer(result.previewImage?.buffer)
      && result.previewImage.buffer.length <= 2 * 1024 * 1024 ? {
        preview_image: {
          call_id: callId, mime_type: 'image/png',
          data_base64: result.previewImage.buffer.toString('base64'),
          byte_length: result.previewImage.buffer.length,
          width: result.previewImage.width, height: result.previewImage.height,
        },
      } : {}),
    ...(carriesWorktreeTransition ? {
      worktree_root_transition: {
        call_id: callId,
        execution_context: result.worktreeRootTransition.execution_context,
      },
    } : {}),
  };
}

// "Build it" on an exit_plan_mode card continues the build inside the same
// chat.send with a fresh working-time budget on the sidecar side.
function isPlanBuildApproval(params, result) {
  return params?.tool_name === 'exit_plan_mode'
    && result?.approved === true
    && ['approved', 'approved_auto'].includes(result?.decision);
}

function buildManagedSidecarChatSendOptions({
  service,
  controller,
  streamId,
  resolvedSessionId,
  requestId,
  requestTraceId,
  runtime,
  toolContext,
  handleToolNotification,
  waitForToolApproval,
  turnEventCollector,
  normalizedPreferences,
  timeoutMs,
  noteStreamActivity,
  pauseStreamIdleTimer,
  // Optional turn-effect probes (ChatGPT auth retry). Pure observers: they
  // are called before the real handlers and may never influence them.
  onNotificationObserved,
  onApprovalObserved,
  executionAuthority = null,
  turnIdentity = null,
  restoredTurn = false,
  priorComputerSteps = undefined,
  commandResourceStartToolCallId = null,
}) {
  const recordStreamActivity = typeof noteStreamActivity === 'function'
    ? noteStreamActivity
    : () => {};
  const suspendIdleWatchdog = typeof pauseStreamIdleTimer === 'function'
    ? pauseStreamIdleTimer
    : () => {};
  // The sidecar credits every approval wait to its working-time deadline and
  // gives a plan-build approval a fresh budget (request_dispatch_chat.py
  // _credit_approval_wait / _fresh_build_budget), so the chat.send transport
  // deadline follows the same clock or it fires first (dogfood HB-026).
  const suspendTransportTimeout = () => (
    typeof service.sidecarClient?.suspendRequestTimeout === 'function'
      ? service.sidecarClient.suspendRequestTimeout(requestId)
      : () => {}
  );
  async function waitForAuthorizedToolApproval(params, approvalController = controller) {
    const result = await waitForToolApproval(
      service,
      streamId,
      resolvedSessionId,
      requestId,
      params,
      approvalController,
      turnEventCollector,
      executionAuthority
    );
    const approved = result === true || result?.approved === true;
    if (!approved) return result;
    const toolInput = params?.tool_input || params?.arguments || {};
    try {
      service.sessionExecutionAuthority.requireCurrent(executionAuthority);
      service.sessionExecutionAuthority.noteApproved(executionAuthority, {
        operationId: params?.tool_call_id, toolName: params?.tool_name, arguments: toolInput,
        decision: result?.decision,
      });
      // The hosted bridge dispatches a worker command only on this record (review item 6). Row 223 Phase 6: a team host keeps the file as it was before an approved write (the port never throws).
      if (service.hostMode === 'server') { noteHostedRunCommandApproval(executionAuthority, params); await service.teamChanges?.beforeWrite?.({ sessionId: resolvedSessionId, streamId, callId: params?.tool_call_id, toolName: params?.tool_name, input: toolInput }); }
      return result;
    } catch (_error) {
      return false;
    }
  }
  // A wait on the user is not a hang: the idle watchdog and the chat.send deadline stop until it ends.
  function suspendTurnClocks() {
    const resumeIdle = suspendIdleWatchdog();
    const resumeTransport = suspendTransportTimeout();
    return () => {
      resumeTransport();
      if (typeof resumeIdle === 'function') resumeIdle();
      else recordStreamActivity();
    };
  }
  async function authorizeToolConsent(params, signal) { // a per-call signal (Stop, the user taking over) settles the card too
    const resumeClocks = suspendTurnClocks();
    try {
      onApprovalObserved?.();
      runtime.persistToolBoundarySegment?.();
      return await waitForAuthorizedToolApproval(params, signal && signal !== controller.signal
        // Its own way to end, and the turn's own answer to "is anybody there".
        ? Object.create(controller, { signal: { value: signal } }) : controller);
    } finally {
      resumeClocks();
    }
  }
  return {
    signal: controller.signal,
    timeoutMs,
    onNotification: (notification) => {
      try {
        if (controller.signal.aborted) {
          return;
        }
        // Any observable stream event (token/reasoning/tool) re-arms the idle
        // watchdog so a healthy, actively-producing turn is never timed out.
        recordStreamActivity();
        try {
          onNotificationObserved?.(notification);
        } catch (_probeError) {
          // A probe must never break a turn.
        }
        runtime.handleNotification(notification, {
          toolContext,
          handleToolNotification,
        });
        if (notification?.method === 'tool.result') {
          releaseImageBridgeExecutions(service, streamId, String(notification.params?.tool_call_id || ''));
        }
      } catch (handlerError) {
        service._emitServiceLog('ERROR', 'chat.notification_handler_error', {
          sessionId: resolvedSessionId,
          streamId,
          traceId: requestTraceId,
          method: notification?.method,
          message: handlerError?.message || String(handlerError),
        });
      }
    },
    onApprovalRequest: async (params) => {
      // A tool approval can wait on human input for a long time; that is not a
      // hang, so pause the idle watchdog for the duration and re-arm it once the
      // user responds (or the wait resolves/rejects).
      try {
        // An approval REQUEST is a turn effect regardless of its outcome.
        onApprovalObserved?.();
      } catch (_probeError) {
        // A probe must never break a turn.
      }
      // pauseForApproval hands back its own resume; only that call ends the
      // pause. recordStreamActivity() must NOT be used here -- it is the same
      // function every notification calls, so an unrelated event arriving while
      // the user decides would resume the clocks mid-decision.
      const resumeAfterApproval = suspendIdleWatchdog();
      const resumeTransportTimeout = suspendTransportTimeout();
      let freshBudget = false;
      try {
        // The approval wait appends the tool_use row at once, but the text the
        // model wrote before the call is otherwise cut only when the tool
        // starts, after the decision. Stored in that order the commentary is
        // replayed to the model after the tool result it introduced.
        try {
          runtime.persistToolBoundarySegment?.();
        } catch (segmentError) {
          service._emitServiceLog?.('WARN', 'chat.approval_segment_persist_failed', {
            sessionId: resolvedSessionId,
            streamId,
            message: segmentError?.message || String(segmentError),
          });
        }
        const result = await waitForAuthorizedToolApproval(params);
        freshBudget = isPlanBuildApproval(params, result);
        return result;
      } finally {
        resumeTransportTimeout({ freshBudget });
        if (typeof resumeAfterApproval === 'function') {
          resumeAfterApproval({ freshBudget });
        } else {
          // A watchdog stub that pauses without handing back a resume: fall back
          // rather than leave both clocks parked for the rest of the turn.
          recordStreamActivity();
        }
      }
    },
    onElectronToolRequest: require('./runtime-electron-start-gate').createElectronStartGate({
      enabled: params => (Boolean(controller._runtimeDecisionControl)
        || (typeof commandResourceStartToolCallId === 'string' && commandResourceStartToolCallId.length > 0
          && params.tool_name === 'run_command' && params.tool_call_id === commandResourceStartToolCallId))
        && params.request_id === streamId && params.session_id === resolvedSessionId
        && (ELECTRON_BRIDGE_TOOL_NAMES.has(params.tool_name) || params.tool_name === 'run_command')
        && !['ask_user', 'exit_plan_mode'].includes(params.tool_name),
      signal: controller.signal,
      execute: async (params, beforeProducer) => {
      if (sandboxEnabled(service) && params?.tool_name === 'run_command') {
        let producerAcknowledged = beforeProducer === null;
        const announceProducer = beforeProducer ? async () => {
          await beforeProducer(); producerAcknowledged = true;
        } : null;
        const resume = suspendIdleWatchdog();
        try {
          return await trackSandboxBridgeRequest(service, streamId, () => executeElectronToolRequest(service, {
            beforeProducer: announceProducer,
            params, sessionId: resolvedSessionId, streamId, abortSignal: controller.signal,
            executionAuthority,
            canonicalReadOnly: normalizedPreferences?.plan_mode !== false
              || toolContext?.readOnly === true || params?.read_only !== false,
            sandboxAuthorization: (approval, signal) => waitForAuthorizedToolApproval(
              approval, { signal: signal || controller.signal }
            ),
          }), result => {
            // The aborted sidecar transport cannot return its tool.result. Settle
            // through the existing persistence path before the terminal barrier.
            if (controller.signal.aborted && producerAcknowledged) runtime.handleNotification({ method: 'tool.result',
              params: { ...result, tool_call_id: params.tool_call_id, tool_input: params.arguments } },
            { toolContext, handleToolNotification });
          });
        } finally { if (typeof resume === 'function') resume(); }
      }
      const suspendsIdle = params?.tool_name === 'ask_user' || params?.tool_name === 'image_generate';
      if (!suspendsIdle) {
        return executeElectronToolRequest(service, {
          authorize: MID_TOOL_CONSENT_TOOLS.has(params?.tool_name) ? authorizeToolConsent : null,
          suspendTurnClocks,
          beforeProducer,
          logicalTurnId: turnIdentity?.turnId ?? null,
          sessionIncarnation: turnIdentity?.sessionIncarnation ?? null,
          restoredTurn: restoredTurn === true,
          priorComputerSteps,
          params,
          sessionId: resolvedSessionId,
          streamId,
          abortSignal: controller.signal,
          executionAuthority,
        });
      }
      // Human answers and image renders can take minutes without stream activity.
      const resumeAfterAnswers = suspendIdleWatchdog();
      const run = (abortSignal, producer = beforeProducer, onProgress = null, imagePromptPin = null) => executeElectronToolRequest(service, {
        beforeProducer: producer,
        onProgress,
        imagePromptPin,
        runtimeDecisionControl: controller._runtimeDecisionControl,
        logicalTurnId: turnEventCollector?.turnId || streamId,
        params,
        sessionId: resolvedSessionId,
        streamId,
        abortSignal,
        executionAuthority,
      });
      try {
        if (params?.tool_name !== 'image_generate') return await run(controller.signal);
        // Row 91: a /image turn draws the user's own text, read from the turn's canonical user
        // message, and draws it once.
        const imagePromptPin = resolveTurnImagePrompt(service.sessionStore, resolvedSessionId, turnIdentity);
        if (imagePromptPin && !claimPinnedRender(service, resolvedSessionId, turnIdentity)) {
          return bridgeFailure('image_generate', 'This reply already drew the user\'s image from their prompt. '
            + 'Do not draw another; briefly acknowledge the image instead.', TOOL_ERROR_CODES.DISABLED);
        }
        let producerAcknowledged = beforeProducer === null;
        const announceProducer = beforeProducer ? async () => {
          await beforeProducer(); producerAcknowledged = true;
        } : null;
        // The live render progress: an ephemeral row update, never persisted, and
        // silent once the render's own signal is cancelled.
        const reportProgress = (signal) => (progress) => {
          if (!signal.aborted) emitToolProgress(service, runtime.getEventBase(),
            { callId: String(params.tool_call_id || ''), toolName: 'image_generate', progress });
        };
        let rendered = null;
        try {
          rendered = await trackImageBridgeExecution(service, streamId, controller.signal,
            (signal) => run(signal, announceProducer, reportProgress(signal), imagePromptPin), (result) => {
              if (producerAcknowledged) runtime.handleNotification({ method: 'tool.result',
                params: { ...result, tool_call_id: params.tool_call_id, tool_input: params.arguments } },
              { toolContext, handleToolNotification });
            }, String(params.tool_call_id || ''));
        } finally {
          // A failed, cancelled or thrown render gives the turn its one image back.
          if (imagePromptPin && rendered?.success !== true) releasePinnedRender(service, resolvedSessionId, turnIdentity);
        }
        return rendered;
      } finally {
        if (typeof resumeAfterAnswers === 'function') {
          resumeAfterAnswers();
        } else {
          recordStreamActivity();
        }
      }
    } }),
    onRuntimeOperation: (params) => service.sessionExecutionAuthority
      .checkRuntimeOperation(executionAuthority, params),
  };
}

module.exports = {
  abortImageBridgeExecutions,
  releaseImageBridgeExecutions,
  buildManagedSidecarChatSendOptions,
  ELECTRON_BRIDGE_TOOL_NAMES,
  executeElectronToolRequest,
  normalizeGeneratedArtifacts,
  sanitizeBridgeMetadata,
};
