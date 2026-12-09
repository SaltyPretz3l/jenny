'use strict';

const { resolveSessionToolDenyList } = require('./backend-service-utils');
const { randomUUID } = require('node:crypto');
const { API_VERSION } = require('./sidecar-client');
const { buildPreparedContextHistory } = require('./chat-stream-reasoning');
const { applyCompactionSnapshotToHistory, isCompactionSnapshotEnabled } = require('./session-compaction-snapshot');
const { normalizeContextPreferences } = require('./context-preferences');
const { contextCalibrationSendField, toolTrimSendFields } = require('./session-context-usage');
const { isPrimaryChatTurn, primaryChatRoleFields } = require('./chat-send-optional-fields');
const { withDirectoryToolGate } = require('./session-directory-tool-gate');
const { withPrimarySettingsToolGate } = require('./primary-settings-tool-gate');
const { withRunViewToolGate } = require('./run-view-tool-gate');
const { withComputerToolGate } = require('./computer-use-tool-gate');
const { withLspToolGate } = require('./lsp-tool-gate');
const { composeProfileOverviewContextBlock } = require('./profile-overview-block');
const { buildMemoryPolicy } = require('./backend-memory');
const { getConfiguredCompactionTuning } = require('./managed-sidecar-config-readers');

const unavailable = (reason) => ({ status: 'unavailable', reason });
const inFlight = new WeakMap(); // service -> Map(sessionId -> { key, promise })

// The saved auto-compact ratios (row 206 C26): a ratio set live changes the key, so a call made before it is not joined.
function savedRatios(service) {
  try {
    return getConfiguredCompactionTuning(service)?.ratioByModel || {};
  } catch (_error) {
    return {};
  }
}

// What a preview depends on: callers asking with equal inputs share one sidecar call.
function previewInputsKey(service, session) {
  // A saved compaction or a moved trim mark changes the next send without a new message (row 230 audit L4).
  return JSON.stringify([session.project_id, session.updated_at, session.messages?.length || 0,
    session.run_mode, session.preferred_model, session.context_preferences, savedRatios(service),
    session.compaction_snapshot?.created_at || '', session.context_usage?.tool_trim_mark || '']);
}

// Ephemeral, content-free projection. No chat admission, inference or session writes.
function previewContext(service, sessionId) {
  let session;
  try {
    session = service.sessionStore?.peekSession?.(sessionId);
  } catch (_error) {
    return Promise.resolve(unavailable('preview_unavailable'));
  }
  if (!session) return Promise.resolve(unavailable('session_not_found'));
  if (!inFlight.has(service)) inFlight.set(service, new Map());
  const pending = inFlight.get(service);
  const key = previewInputsKey(service, session);
  const joined = pending.get(sessionId);
  if (joined?.key === key) return joined.promise;
  const promise = runPreview(service, sessionId, session).finally(() => {
    if (pending.get(sessionId)?.promise === promise) pending.delete(sessionId);
  });
  pending.set(sessionId, { key, promise });
  return promise;
}

async function runPreview(service, sessionId, session) {
  let binding;
  try {
    if (!service.sidecarClient?.process || !service.sessionExecutionAuthority) return unavailable('backend_not_ready');
    const preferences = normalizeContextPreferences(session.context_preferences);
    const requestId = randomUUID();
    binding = service.sessionExecutionAuthority.captureSession(sessionId, { requestId, mode: 'assist' });
    const executionContext = service.sessionExecutionAuthority.toExecutionContext(binding);
    const snapshot = isCompactionSnapshotEnabled(service.featureFlags, session.compaction_snapshot) ? session.compaction_snapshot : null;
    const substituted = applyCompactionSnapshotToHistory(snapshot, session.messages || []);
    const messages = buildPreparedContextHistory(substituted?.applied ? substituted.messages : session.messages || [], preferences);
    const contextBlocks = [];
    if (preferences.include_personality !== false && service.personalityWorkspace?.getCompiledContext) {
      const compiled = await service.personalityWorkspace.getCompiledContext({ projectId: executionContext.project_id, ensure: false });
      if (compiled) contextBlocks.push({ kind: 'personality', content: String(compiled) });
    }
    // Row 69: mirror the primary chat's role overlay and profile overview block.
    const overview = isPrimaryChatTurn(service, session) ? await composeProfileOverviewContextBlock(service, sessionId) : null;
    if (overview) contextBlocks.push(overview);
    // Row 206 C24: the policy chat.send builds (same builder, same inputs), so the sidecar counts the always-on memories.
    // The recap candidates (recent_chats) are left out: they are not always-on memories. No policy, no key (null is refused).
    const memoryPolicy = buildMemoryPolicy(service, { includeMemory: preferences.include_memory !== false,
      memoryOptOut: preferences.memory_opt_out === true, projectId: executionContext.project_id });
    const params = {
      accept_version: API_VERSION, session_id: sessionId, request_id: requestId,
      execution_context: executionContext, messages, context_blocks: contextBlocks,
      run_mode: session.run_mode || 'ask', session_start_date: session.session_start_date || null,
      preferred_model: session.preferred_model || null,
      ...contextCalibrationSendField(session), ...toolTrimSendFields(session, { withIdle: false }), ...primaryChatRoleFields(service, session), ...(memoryPolicy ? { memory_policy: memoryPolicy } : {}),
      // Mirrors the turn's session-directory, settings and run-view tool gates so the ring does not count schemas the turn hides.
      tool_preferences: withLspToolGate(service, { sessionId, session }, withComputerToolGate(service, withRunViewToolGate(service, { sessionId, session }, withPrimarySettingsToolGate(service, { sessionId, session },
        withDirectoryToolGate(service, { sessionId, session }, { disabled_tools: resolveSessionToolDenyList(session, service.currentStatus?.tools_status) }))))),
    };
    if (Buffer.byteLength(JSON.stringify(params), 'utf8') > 8 * 1024 * 1024) return unavailable('preview_too_large');
    const result = await service.sidecarClient.request('context.preview', params, { timeoutMs: 5000 });
    service.sessionExecutionAuthority.requireCurrent(binding);
    return result?.status === 'estimated' ? { ...result, sampled_at: new Date().toISOString() } : unavailable(result?.reason || 'preview_unavailable');
  } catch (_error) {
    return unavailable('preview_unavailable');
  } finally {
    if (binding) service.sessionExecutionAuthority.close(binding);
  }
}

/* The reply of the IPC method chat.getNextTurnContextSummary (the composer ring's feed): the shared next-send estimate. */
async function nextTurnContextSummary(service, sessionId) {
  return { preview: await previewContext(service, sessionId) };
}

// What the next chat.send adds to the history: the preview's total less its messages (system prompt,
// tools, instructions). Compact now sizes the tail it keeps with it (row 230 audit M6); null when
// the preview is unavailable, and the sidecar then holds back a conservative share.
async function nextRequestOverheadTokens(service, sessionId) {
  try {
    const preview = await previewContext(service, sessionId);
    const used = Number(preview?.used_tokens);
    const messages = Number(preview?.breakdown?.messages);
    if (preview?.status !== 'estimated' || !Number.isFinite(used) || !Number.isFinite(messages)) return null;
    return Math.max(0, Math.round(used - messages));
  } catch (_error) {
    return null;
  }
}

module.exports = { previewContext, previewInputsKey, nextTurnContextSummary, nextRequestOverheadTokens };
