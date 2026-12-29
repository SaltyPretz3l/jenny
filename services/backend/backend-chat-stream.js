const {
  CANCEL_REASON_SESSION_DELETE,
  CANCEL_REASON_USER,
  buildTerminalErrorPayload,
  createCancellationError,
  enrichTerminalErrorPayloadForEmit,
  resolveTerminalRouting,
  streamErrorDetailsFromAbortSignal,
} = require('./chat-stream-terminal-utils');
const { resolveModel } = require('./backend-chat-model-resolution');
const {
  buildCompactionSnapshotFromResult,
  compactionSummaryExcerpt,
  fingerprintCompactionPrefix,
  isCompactionSnapshotEnabled,
} = require('./session-compaction-snapshot');
const { buildCompactPayload } = require('./backend-compact-payload');
const { withoutDebugResults } = require('./debug-read-tool-gate');
const { nextRequestOverheadTokens } = require('./context-preview');
const { contextCalibrationSendField } = require('./session-context-usage');
const { teamSpeakersFor } = require('./team-speakers');
const { GUIDED_DENY_SCOPE } = require('./chat-stream-tool-approval');
const { isBusyRefusal, requestRuntimeInference } = require('./backend-runtime-inference');
const { SECOND_SLOT, countPrimaryStreams, chooseStackSlot, createTurnView, engineOfModel } = require('./turn-stack-slot');
const { ensureSecondStack } = require('./second-model-stack');
const { resolveForcedLocalRoute } = require('./local-engine-requests');
const { assertTeamModelUsable, liveTeamSelection } = require('./team-engine-models');
const { NEVER_PERSIST_ALWAYS_ALLOW } = require('../tools/tool-permission-store');
const { CHAT_PYTHON_SCOPE, isPythonRequest, noteChatPythonGrant } = require('./chat-python-grant-gate');
const { PLAN_DECISIONS } = require('../tools/builtin/exit-plan-mode-tool');
const {
  LOCKDOWN_REMOTE_ENGINE,
  assertSessionLockdownAllowsEngine,
  ensureForceLocalServes,
  isSessionOfflineLockdownActive,
  openAiCompatibleUrlFromService,
} = require('./session-lockdown-gate');

function settlePendingUserQuestionsForStream(service, streamId) {
  const normalizedStreamId = String(streamId || '').trim();
  if (!normalizedStreamId || !(service?.pendingUserQuestions instanceof Map)) return;
  for (const [questionRef, pending] of service.pendingUserQuestions.entries()) {
    if (String(pending?.streamId || '').trim() === normalizedStreamId) {
      pending.resolve({ declined: true });
      service.pendingUserQuestions.delete(questionRef);
    }
  }
}

function handleChatStreamEnd(service, event) {
  if (event?.type !== 'complete' && event?.type !== 'error') return;
  settlePendingUserQuestionsForStream(service, event.streamId);
}

function cancelChatStream(service, streamId, reason = CANCEL_REASON_USER) {
  // Record/fence the durable attempt before aborting the transport. The runtime
  // note never aborts recursively and cannot certify producer cleanup.
  let runtimeNote = null;
  try {
    runtimeNote = service.sessionRuntime?.noteStreamCancellation?.(streamId, reason);
  } catch (error) {
    // A failed intent write must not prevent the user's stop request. Runtime
    // admission remains fenced and its settlement owner retains the evidence.
    try {
      service._emitServiceLog?.('ERROR', 'session_runtime.cancellation_intent_failed', {
        reason: String(error?.code || 'runtime_cancellation_intent_failed').slice(0, 128),
      });
    } catch (_logError) { /* Diagnostics cannot prevent cancellation. */ }
  }
  const controller = service.activeStreams.get(streamId);
  if (!controller) {
    // A paused turn has no controller: the runtime's accepted cancel is the
    // stop, and its settlement ends the live presentation (HB-034).
    return runtimeNote?.paused === true && runtimeNote.status !== 'rejected'
      && runtimeNote.persisted !== false;
  }
  const cancelError = createCancellationError(reason);
  controller.abort(cancelError);
  service.activeStreams.delete(streamId);
  service.subagentControl?.invalidateStream?.(streamId, reason);
  for (const [callId, pending] of service.pendingToolApprovals.entries()) {
    if (pending.streamId === streamId) {
      pending.resolve(false, 'cancelled');
      service.pendingToolApprovals.delete(callId);
    }
  }
  settlePendingUserQuestionsForStream(service, streamId);
  if (typeof service._emitServiceLog === 'function') {
    service._emitServiceLog('INFO', 'chat.stream_abort_requested', {
      streamId,
      traceId: String(controller.traceId || '').trim(),
      cancelReason: cancelError.cancel_reason,
      cancel_reason: cancelError.cancel_reason,
    });
  }
  // The stream is already aborted via controller.abort(). The managed
  // sidecar's generator detects the interrupted read and cleans up.
  // A full restart is reserved for genuine failures (timeout, crash) —
  // not routine user cancellation.  If the sidecar becomes unresponsive
  // after cancel, the next chat.send or auto-reconnect will handle it.
  return true;
}

// Pre-request half of compaction and /handoff (backend-handoff.js): sidecar guard,
// model bring-up, lockdown gate, and the history the next chat.send would carry
// (backend-compact-payload.js). Refusals log WARN `logEvent`; accessor errors throw.
async function prepareSessionHistoryRequest(service, sessionId, { logEvent = 'chat.compact_now_result' } = {}) {
  const normalizedSessionId = String(sessionId || '').trim();
  const refuse = (reason, fields = {}) => {
    service._emitServiceLog('WARN', logEvent, { sessionId: normalizedSessionId, reason, ...fields });
    return { ok: false, reason, ...fields };
  };
  const fail = (reason, detail = '') => refuse(reason, { detail });
  if (!service.sidecarClient || service.sidecarManager?.getStatus()?.phase !== 'ready') {
    return refuse('sidecar_unavailable');
  }
  // Canonical history source (JCA-003): the SAME store chat.send assembles
  // its prompt from, so the persisted boundary (count + last message id)
  // addresses messages the next send will actually see.
  // A locked session's transcript must not be summarised by a remote engine;
  // the lockdown gate covers compaction and handoff as well as chat.send.
  const session = service.sessionStore.getSession?.(normalizedSessionId) || null;
  // Read again after every wait below: it may go on while a route or model is made ready (JB-682).
  const lockedNow = () => isSessionOfflineLockdownActive(
    service.featureFlags, service.sessionStore.getSession?.(normalizedSessionId) || session
  );
  // The summary is sized and written by the engine's active model, so bring
  // up the model the chat's next send would use first (CMC-4 / F22): Force
  // local inference overrides the chat's pick, a locked chat never loads a
  // model here, and no switch happens under another chat's live reply.
  let target = { model: String(session?.preferred_model || '').trim(), engineType: '' };
  try {
    target = (await resolveForcedLocalRoute(service)) || target;
  } catch (error) {
    return fail('model_unavailable', String(error?.message || error || '').slice(0, 300));
  }
  const secondEngine = lockedNow() ? '' : secondStackEngine(service, target);
  if (secondEngine) {
    // Row 212: a cloud chat's own model beside the loaded one, which stays loaded.
    for (const stream of service.activeStreams?.values?.() || []) {
      if (stream?.stackSlot === SECOND_SLOT && stream.turnView?.currentModel !== target.model) return fail('session_busy');
    }
    try {
      await ensureSecondStack(service, {
        engineType: secondEngine, model: target.model, ids: { sessionId: normalizedSessionId },
      });
    } catch (error) {
      return fail('model_unavailable', String(error?.message || error || '').slice(0, 300));
    }
    if (lockedNow()) return refuse('session_offline_lockdown'); // the second stack is always a cloud one
    return { ok: true, ...sessionHistoryPayload(service, normalizedSessionId, session, createTurnView(service, { engineType: secondEngine, model: target.model })), stack: { engineType: secondEngine, model: target.model } };
  }
  if (target.model && target.model !== service.currentModel && !lockedNow()
    && typeof service._resolveModel === 'function') {
    if (countPrimaryStreams(service.activeStreams) > 0) return fail('session_busy');
    try {
      await service._resolveModel(target.model, target.engineType);
    } catch (error) {
      return fail('model_unavailable', String(error?.message || error || '').slice(0, 300));
    }
  }
  try {
    assertSessionLockdownAllowsEngine({
      active: lockedNow(),
      engineType: service.currentEngineType,
      openAiCompatibleApiUrl: openAiCompatibleUrlFromService(service),
      model: service.currentModel,
    });
  } catch (_lockdownError) {
    return refuse('session_offline_lockdown');
  }
  try {
    await ensureForceLocalServes(service, { engineType: service.currentEngineType, model: service.currentModel });
  } catch (error) {
    return fail('model_unavailable', String(error.message));
  }
  // A loaded team model carries a chat's text off this PC: only for the chat that chose it, and only
  // while it is still usable (the same check resolveModel makes on every send).
  const teamSelection = liveTeamSelection(service);
  if (teamSelection && target.model !== teamSelection.id) return refuse('team_engine_other_chat');
  if (teamSelection) {
    try { assertTeamModelUsable(service, target.model); } catch (error) { return refuse(String(error.reason)); }
  }
  return { ok: true, ...sessionHistoryPayload(service, normalizedSessionId, session) };
}

// The engine of a chat whose own model would run on the second stack, or ''. Only the runtime can name a slot.
function secondStackEngine(service, target) {
  if (!target.model || !service.sessionRuntime) return '';
  const engineType = target.engineType || engineOfModel(service, target.model);
  return chooseStackSlot(service, { engineType, model: target.model }) === SECOND_SLOT ? engineType : '';
}

// `engine`: whose model reads it, the second stack's or the loaded one (row 282: debugger values stay on this PC).
function sessionHistoryPayload(service, sessionId, session, engine = service) {
  const rawMessages = service.sessionStore.getSessionMessages(sessionId);
  const canonicalMessages = Array.isArray(rawMessages) ? rawMessages : [];
  const persistedSnapshot = session?.compaction_snapshot || null;
  const payload = buildCompactPayload(canonicalMessages, {
    snapshot: isCompactionSnapshotEnabled(service.featureFlags, persistedSnapshot) ? persistedSnapshot : null,
    speakers: teamSpeakersFor(service, session?.project_id),
  });
  payload.messages = withoutDebugResults(engine, payload.messages);
  return { session, canonicalMessages, messages: payload.messages, payload };
}

// Manual/on-demand compaction (Settings "Compact now"): forwards the prepared
// history to the sidecar's chat.compact RPC, so it summarizes what the meter and
// the next request count, and on success persists the replacement messages as the
// session's Electron-owned compaction snapshot (JCA-003) the next chat.send
// substitutes for the summarized prefix. Never throws; resolves { status, ... }.
async function compactContextNow(service, sessionId) {
  const normalizedSessionId = String(sessionId || '').trim();
  service._emitServiceLog('INFO', 'chat.compact_now_requested', {
    sessionId: normalizedSessionId,
  });
  // Guards live inside the try so the never-throws contract is structural,
  // not dependent on these accessors never throwing.
  try {
    const prepared = await prepareSessionHistoryRequest(service, normalizedSessionId);
    if (!prepared.ok) return { status: 'error', reason: prepared.reason };
    const { canonicalMessages, messages, payload } = prepared;
    const boundaryMessage = canonicalMessages[canonicalMessages.length - 1] || null;
    // The boundary (count, last-id) compatibility check cannot see an in-place
    // edit that preserves ids and count, so fingerprint the exact history sent
    // to the sidecar and refuse to persist if it changed mid-summarization.
    const historyFingerprint = fingerprintCompactionPrefix(canonicalMessages);
    const consumeResult = (result) => {
      const resultStatus = String(result?.status || '').trim();
      let snapshotPersisted = false;
      if (resultStatus === 'ok' && result?.compacted === true) {
        const postCompactionMessages = service.sessionStore.getSessionMessages(normalizedSessionId);
        const prefixUnchanged = fingerprintCompactionPrefix(
          (Array.isArray(postCompactionMessages) ? postCompactionMessages : [])
            .slice(0, canonicalMessages.length)
        ) === historyFingerprint;
        const snapshot = prefixUnchanged
          ? buildCompactionSnapshotFromResult(result, {
            boundaryMessageId: String(boundaryMessage?.id || ''),
            boundaryMessageCount: canonicalMessages.length,
            canonicalMessages,
            payload,
          })
          : null;
        snapshotPersisted = Boolean(
          snapshot
          && service.sessionStore.setCompactionSnapshot(normalizedSessionId, snapshot)
        );
        service._emitServiceLog(
          snapshotPersisted ? 'INFO' : 'WARN',
          'chat.compaction_snapshot_persisted',
          {
            sessionId: normalizedSessionId,
            persisted: snapshotPersisted,
            prefix_unchanged: prefixUnchanged,
            strategy: String(result?.strategy || '').trim(),
            boundary_message_count: canonicalMessages.length,
          }
        );
      }
      service._emitServiceLog(
        resultStatus === 'ok' ? 'INFO' : 'WARN',
        'chat.compact_now_result',
        {
          sessionId: normalizedSessionId,
          status: resultStatus,
          reason: String(result?.reason || '').trim(),
          snapshot_persisted: snapshotPersisted,
          summary_source_dropped_messages: Math.max(0, Number(result?.summary_source_dropped_messages || 0) || 0),
          payload_message_count: messages.length,
        }
      );
      if (!result || typeof result !== 'object') {
        return result;
      }
      // The compacted replacement history lives in the session store; the
      // renderer status line only needs the outcome, so keep `messages` off the
      // IPC payload and report whether future turns will actually use it.
      const { messages: _compactedMessages, ...renderableResult } = result;
      // The saved summary's text rides back once, for this session's divider tray (row 230 audit
      // M2); the session summary never carries it.
      const excerpt = snapshotPersisted
        ? compactionSummaryExcerpt(service.sessionStore.getSession?.(normalizedSessionId)?.compaction_snapshot)
        : '';
      return resultStatus === 'ok'
        ? { ...renderableResult, snapshot_persisted: snapshotPersisted, ...(excerpt ? { summary_excerpt: excerpt } : {}) }
        : renderableResult;
    };
    // The tail it keeps is sized for the request the next turn sends (row 230 audit M6).
    const overhead = await nextRequestOverheadTokens(service, normalizedSessionId);
    return await requestRuntimeInference(service, 'chat.compact', {
      accept_version: '2026-10-15', session_id: normalizedSessionId, messages,
      ...contextCalibrationSendField(service.sessionStore.getSession?.(normalizedSessionId)),
      ...(overhead === null ? {} : { fixed_overhead_tokens: overhead }),
      // A history larger than one summariser request is folded in up to four
      // model passes (sidecar compaction_passes.py), so this outlasts two slow ones.
    }, { sessionId: normalizedSessionId, timeoutMs: 300_000, consumeResult, stack: prepared.stack });
  } catch (error) {
    // A reply that started after the check above: nothing failed, it only has to wait.
    if (isBusyRefusal(error)) return { status: 'error', reason: 'session_busy' };
    if (error?.reason === LOCKDOWN_REMOTE_ENGINE) return { status: 'error', reason: 'session_offline_lockdown' };
    service._emitServiceLog('WARN', 'chat.compact_now_result', {
      sessionId: normalizedSessionId,
      reason: 'compaction_failed',
      detail: String(error?.message || error || '').slice(0, 300),
    });
    return {
      status: 'error',
      reason: 'compaction_failed',
      detail: String(error?.message || error || '').slice(0, 300),
    };
  }
}

// `sessionId`: the chat the answered card is in. A bare call id is that chat's only, since local engines
// use the same ones again (`call_0`) in every chat (JB-688).
function resolvePendingApprovalEntry(service, approvalRef, sessionId = '') {
  const normalizedRef = String(approvalRef || '').trim();
  if (!normalizedRef || !(service?.pendingToolApprovals instanceof Map)) {
    return null;
  }
  const exact = service.pendingToolApprovals.get(normalizedRef);
  if (exact) {
    return { key: normalizedRef, pending: exact };
  }
  const chat = typeof sessionId === 'string' ? sessionId.trim() : '';
  const matches = [];
  for (const [key, pending] of service.pendingToolApprovals.entries()) {
    if (
      String(pending?.approvalId || '').trim() === normalizedRef
      || (pending?.requireExactRef !== true && String(pending?.callId || '').trim() === normalizedRef
        && (!chat || String(pending?.sessionId || '').trim() === chat))
    ) {
      matches.push({ key, pending });
    }
  }
  return matches.length === 1 ? matches[0] : null;
}

function alwaysAllowApplies(pending, options = {}) {
  if (options?.alwaysAllow !== true
    || pending?.oneOffOnly === true || pending?.one_off_only === true) {
    return false;
  }
  const toolName = String(pending?.toolName || '').trim();
  // D1 (session review 2026-11-17): Python's Always is a grant for this chat, never a persisted policy
  // (the sidecar asks for every Python run regardless, so a persisted one would never be honoured).
  if (isPythonRequest(toolName, pending?.toolInput)) return false;
  return Boolean(toolName) && !NEVER_PERSIST_ALWAYS_ALLOW.has(toolName);
}

function scopedGrantLogFields(grant) {
  if (grant?.scope === 'path') return { pathPrefix: grant.pathPrefix };
  if (grant?.scope === 'command_prefix') return { commandPrefix: grant.commandPrefix };
  // The exact text is the user's command; the log records only its length.
  if (grant?.scope === 'command_exact') return { commandExactChars: String(grant.commandExact || '').length };
  return null;
}

// Returns true only when the always-allow grant reached the permission store.
function maybeApplyAlwaysAllowPolicy(service, pending, options = {}) {
  if (!alwaysAllowApplies(pending, options)) {
    return false;
  }
  const toolName = String(pending?.toolName || '').trim();
  const permissionStore = service?.toolPermissionStore || service?.toolExecutor?._permissionStore || null;
  let policyUpdated = false;
  if (permissionStore && (
    typeof permissionStore.grantAlwaysAllow === 'function'
    || typeof permissionStore.setPolicy === 'function'
  )) {
    try {
      const authority = pending?.executionAuthority
        ? service.sessionExecutionAuthority.requireCurrent(pending.executionAuthority)
        : undefined;
      // Path-bearing calls persist an exact path-prefix grant for this tool, and a command its
      // program + subcommand or exact text (row 103; a chained command throws and resolves once).
      // Other calls without a declared path target retain the whole-tool policy.
      if (typeof permissionStore.grantAlwaysAllow === 'function') {
        const grant = permissionStore.grantAlwaysAllow(toolName, pending?.toolInput, authority);
        const scopeFields = scopedGrantLogFields(grant);
        if (scopeFields && typeof service?._emitServiceLog === 'function') {
          service._emitServiceLog('INFO', 'tool_permission.always_allow_scoped', {
            toolName,
            ...scopeFields,
            ruleId: grant.ruleId,
          });
        }
      } else {
        permissionStore.setPolicy(toolName, 'auto', authority);
      }
      policyUpdated = true;
    } catch (error) {
      if (typeof service?._emitServiceLog === 'function') {
        service._emitServiceLog('WARN', 'tool_permission.always_allow_update_failed', {
          toolName,
          message: String(error?.message || error || '').slice(0, 500),
        });
      }
    }
  }
  if (policyUpdated) requestPermissionConfigRefresh(service);
  return policyUpdated;
}

// A managed-sidecar refresh reinitializes the router mid-turn, so an admitted
// turn's approval resume would rebuild a different prompt and preempt with
// approval_plan_drift (real-app X1). The grant above is already persisted; the
// refresh waits until every admitted stream's run settles, then flushes once.
const PERMISSION_REFRESH_REASON = 'tool_permission_updated';
const PERMISSION_REFRESH_POLL_MS = 250;

function hasActiveChatStreams(service) {
  return Number(service?.activeStreams?.size) > 0;
}

function flushPermissionConfigRefresh(service) {
  service._deferredPermissionRefresh = null;
  // Shutdown drains the streams this refresh waited on; reinitializing the
  // sidecar then would race the runtime stop. The grant is already persisted
  // and the next launch reads it.
  if (service._stopping || service._disposed) return;
  try {
    Promise.resolve(service.refreshManagedConfig(PERMISSION_REFRESH_REASON)).catch(() => null);
  } catch (_error) { /* refreshManagedConfig logs its own failure. */ }
}

function requestPermissionConfigRefresh(service) {
  if (typeof service?.refreshManagedConfig !== 'function') return;
  if (!hasActiveChatStreams(service)) {
    flushPermissionConfigRefresh(service);
    return;
  }
  service._emitServiceLog?.('INFO', 'tool_permission.config_refresh_deferred', {
    reason: PERMISSION_REFRESH_REASON,
    activeStreams: service.activeStreams.size,
  });
  if (!service._deferredPermissionRefresh) {
    service._deferredPermissionRefresh = { watching: false, settledRuns: new WeakSet() };
  }
  watchDeferredPermissionRefresh(service);
}

function watchDeferredPermissionRefresh(service) {
  const state = service._deferredPermissionRefresh;
  if (!state || state.watching) return;
  if (!hasActiveChatStreams(service)) {
    flushPermissionConfigRefresh(service);
    return;
  }
  // Wait on each admitted run's settlement (its finally path releases the
  // controller). A run that already settled but stays registered (a paused
  // continuation) or has no run promise falls back to a bounded poll.
  const runs = [...service.activeStreams.values()]
    .map((controller) => controller?._pendingPromise)
    .filter((run) => run && typeof run.then === 'function' && !state.settledRuns.has(run));
  state.watching = true;
  const next = runs.length > 0
    ? Promise.allSettled(runs).then(() => runs.forEach((run) => state.settledRuns.add(run)))
    : new Promise((resolve) => {
      const timer = setTimeout(resolve, PERMISSION_REFRESH_POLL_MS);
      timer.unref?.();
    });
  next.then(() => {
    state.watching = false;
    if (service._deferredPermissionRefresh === state) watchDeferredPermissionRefresh(service);
  });
}

function approveToolCall(service, approvalRef, options = {}) {
  const entry = resolvePendingApprovalEntry(service, approvalRef, options?.sessionId);
  if (!entry) {
    return false;
  }
  try {
    if (entry.pending.executionAuthority) {
      service.sessionExecutionAuthority.requireCurrent(entry.pending.executionAuthority);
    }
  } catch (error) {
    entry.pending.resolve(false, 'cancelled');
    service.pendingToolApprovals.delete(entry.key);
    service?._emitServiceLog?.('WARN', 'tool_permission.approval_authority_stale', {
      approvalId: String(entry.pending.approvalId || approvalRef || ''),
      toolName: String(entry.pending.toolName || ''),
      message: String(error?.message || error || '').slice(0, 500),
    });
    return false;
  }
  // The always-allow grant lands before the waiter settles so the resolution
  // records `always` only when the policy really persisted; a grant failure
  // only logs and the approval resolves `once`. The waiter is asked first whether
  // it will run the call: one it is about to refuse grants nothing (JB-683).
  const requestedDecision = String(options?.decision || 'approved').trim();
  if (!PLAN_DECISIONS.includes(requestedDecision)) {
    // Fail closed: an unrecognized decision denies instead of executing.
    service?._emitServiceLog?.('WARN', 'tool_permission.unknown_decision_denied', {
      approvalId: String(entry.pending.approvalId || approvalRef || ''),
      toolName: String(entry.pending.toolName || ''),
      decision: requestedDecision.slice(0, 40),
    });
    entry.pending.resolve(false, 'denied');
    service.pendingToolApprovals.delete(entry.key);
    return true;
  }
  const decision = requestedDecision;
  const runs = typeof entry.pending.wouldRun !== 'function' || entry.pending.wouldRun(decision) === true;
  const feedback = String(options?.feedback || '').trim().slice(0, 800);
  // Recorded on the resolution so the chat's receipt can say "Always allowed"
  // (HB-038 H2) only for a grant that persisted.
  let granted = false;
  try {
    granted = runs && maybeApplyAlwaysAllowPolicy(service, entry.pending, options) === true;
  } catch (error) {
    if (typeof service?._emitServiceLog === 'function') {
      service._emitServiceLog('WARN', 'tool_permission.always_allow_apply_failed', {
        approvalId: String(entry?.pending?.approvalId || approvalRef || ''),
        toolName: String(entry?.pending?.toolName || ''),
        message: String(error?.message || error || ''),
      });
    }
  }
  // Row 87 D6: the card's "Always allow for chats Jenny started" answer, exactly; the waiter honours it only on its own offer.
  const remember = options?.remember === 'linked_children' ? ['linked_children'] : [];
  // D10: "Allow all" on a card that offered a round of edits; the waiter honours it only on its own offer.
  const round = options?.round === true && Array.isArray(entry.pending.roundOffer) && entry.pending.roundOffer.length > 0;
  // D1: "Always for this chat" on a Python card records an in-memory grant for this chat and root.
  const chatPython = runs && options?.alwaysAllow === true && noteChatPythonGrant(service, {
    toolName: entry.pending.toolName, input: entry.pending.toolInput, sessionId: entry.pending.sessionId,
    executionAuthority: entry.pending.executionAuthority, oneOffOnly: entry.pending.oneOffOnly === true,
  });
  const scope = granted ? 'always' : (chatPython ? CHAT_PYTHON_SCOPE : (round ? 'round' : 'once'));
  entry.pending.resolve(true, decision, feedback, options?.plan, scope, ...remember);
  service.pendingToolApprovals.delete(entry.key);
  return true;
}

// Row 223 Phase 5: `guidance` (a team host's Deny with guidance, already bounded and labelled by the host) reaches the
// waiter as its feedback with the 'guided' scope: the waiter hands it to the model as the call's result and the turn
// goes on (chat-stream-tool-approval.js). Without it a Deny ends the turn as before.
function denyToolCall(service, approvalRef, { guidance, sessionId } = {}) {
  const entry = resolvePendingApprovalEntry(service, approvalRef, sessionId);
  if (!entry) {
    return false;
  }
  if (typeof guidance === 'string' && guidance) entry.pending.resolve(false, 'denied', guidance, null, GUIDED_DENY_SCOPE);
  else entry.pending.resolve(false, 'denied');
  service.pendingToolApprovals.delete(entry.key);
  return true;
}

function resolvePendingQuestionEntry(service, questionRef) {
  const normalizedRef = String(questionRef || '').trim();
  if (!normalizedRef || !(service?.pendingUserQuestions instanceof Map)) {
    return null;
  }
  const exact = service.pendingUserQuestions.get(normalizedRef);
  if (exact) return { key: normalizedRef, pending: exact };
  const matches = [];
  for (const [key, pending] of service.pendingUserQuestions.entries()) {
    if (
      String(pending?.questionRef || '').trim() === normalizedRef
      || String(pending?.questionId || '').trim() === normalizedRef
      || (pending?.requireExactRef !== true && String(pending?.callId || '').trim() === normalizedRef)
    ) {
      matches.push({ key, pending });
    }
  }
  return matches.length === 1 ? matches[0] : null;
}

function hasPendingUserQuestions(service, questionRef) {
  return Boolean(resolvePendingQuestionEntry(service, questionRef));
}

function answerUserQuestions(service, questionRef, payload = {}) {
  const entry = resolvePendingQuestionEntry(service, questionRef);
  if (!entry) return false;
  const resolution = payload && typeof payload === 'object' && !Array.isArray(payload)
    ? payload
    : {};
  entry.pending.resolve(resolution);
  service.pendingUserQuestions.delete(entry.key);
  return true;
}

function declineUserQuestions(service, questionRef) {
  const entry = resolvePendingQuestionEntry(service, questionRef);
  if (!entry) return false;
  entry.pending.resolve({ declined: true });
  service.pendingUserQuestions.delete(entry.key);
  return true;
}

module.exports = {
  hasActiveChatStreams,
  resolveModel,
  cancelChatStream,
  compactContextNow,
  prepareSessionHistoryRequest,
  approveToolCall,
  denyToolCall,
  handleChatStreamEnd,
  hasPendingUserQuestions,
  answerUserQuestions,
  declineUserQuestions,
};
