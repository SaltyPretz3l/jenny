// The request stage of startManagedSidecarChatStream (managed-sidecar-chat.js):
// engine readiness, chat.send payload shaping, then frame fitting, transport
// options, the runtime-operation handler and the provider-auth-retrying send.
const { applyRuntimeChildSendFields } = require('../session-runtime/child-capabilities');
const { helperBatchUnavailable } = require('../session-runtime/helper-batch');
const { buildPreparedMessages } = require('./chat-stream-reasoning');
const { teamSpeakersFor } = require('./team-speakers');
const { withoutDebugResults } = require('./debug-read-tool-gate');
const { API_VERSION } = require('./sidecar-client');
const { buildRequestReasoningEffortField } = require('./backend-managed-reasoning');
const {
  waitForToolApproval,
  handleToolNotification,
} = require('./chat-stream-tool-handling');
const { inferencePerformanceRequestField } = require('../performance/provider-identity');
const {
  ensureManagedEngineNotFallbackForChat,
  ensureManagedLlamaServerReadyForChat,
  ensureManagedNinferReadyForChat,
  ensureManagedOllamaReadyForChat,
  ensureManagedStrataReadyForChat,
  ensureManagedSidecarReadyForChat,
  waitForManagedInitialization,
} = require('./managed-sidecar-chat-reconnect');
const { noteRuntimeInferenceSettlement } = require('./managed-sidecar-terminal-cleanup');
const { invalidateOllamaLiveness, withOllamaLivenessCache } = require('./ollama-lazy-start');
const { buildManagedSidecarChatSendOptions } = require('./electron-tool-bridge');
const { withExternalReadGrant } = require('./external-read-grant');
const {
  createTurnEffectProbe,
  sendManagedChatWithProviderAuthRetry,
} = require('./provider-auth-turn-retry');
const {
  fitChatSendParamsToFrameBudgetWithOutcome,
  projectCanonicalSessionMessagesForSend,
} = require('./chat-send-frame-budget');
const {
  buildMediaAttachmentSendParams,
  buildAutomaticCompactionSendContext,
  emitManagedHistoryScopeNarrowing,
  resolveTurnAttachmentBudget,
} = require('./managed-sidecar-chat-helpers');
const { createModelWaitClock, createModelWaitNotice } = require('./managed-sidecar-model-wait');
const { computeInterruptedTurnReceipts } = require('./interrupted-turn-receipts');
const { buildChatSendOptionalFields } = require('./chat-send-optional-fields');
const { assertForceLocalServes } = require('./session-lockdown-gate');
const { retainRuntimeSettlementHandler } = require('./sidecar-client-request-rpc');
const {
  assertRuntimeOperationsProtocol, assertRuntimeBudgetProtocol,
} = require('../session-runtime/inference-protocol');
const { createManagedContinuationSend } = require('./managed-sidecar-continuation');
const { acquireTurnRoute } = require('./turn-route');
const { turnProtocolClient } = require('./turn-stack-slot');
const { helpersMayWrite } = require('./helper-worktree-service');
const { handleToolHook } = require('./project-tool-hooks');
// Idle watchdog + absolute backstop are engine-keyed (cloud engines get wider
// ceilings than local ones) — see resolveChatStreamCeilings in
// managed-sidecar-chat-helpers.js for the values and rationale.
const CHAT_STREAM_REQUEST_SETTLE_GRACE_MS = 1_000;

async function ensureManagedEnginesReadyForChat(service, {
  engineType, sessionId: resolvedSessionId, streamId, traceId: requestTraceId, second = false,
}) {
  if (second) {
    // Row 212: a cloud model beside the loaded one needs the sidecar only. The loaded model's engine is another
    // chat's; if the sidecar restarts here, the send finds the second stack empty and loads it again.
    await ensureManagedSidecarReadyForChat(service, { sessionId: resolvedSessionId, streamId, traceId: requestTraceId });
    return;
  }
  await ensureManagedLlamaServerReadyForChat(service, {
    engineType,
    sessionId: resolvedSessionId,
    streamId,
    traceId: requestTraceId,
  });
  await ensureManagedNinferReadyForChat(service, {
    engineType,
    sessionId: resolvedSessionId,
    streamId,
    traceId: requestTraceId,
  });
  await ensureManagedStrataReadyForChat(service, {
    engineType, sessionId: resolvedSessionId, streamId, traceId: requestTraceId,
  });
  await ensureManagedSidecarReadyForChat(service, {
    sessionId: resolvedSessionId,
    streamId,
    traceId: requestTraceId,
  });
  // A healthy Ollama answer holds for 5 s (ollama-lazy-start.js): not one /api/tags probe per turn.
  await withOllamaLivenessCache(service, engineType, () => ensureManagedOllamaReadyForChat(service, {
    engineType,
    sessionId: resolvedSessionId,
    streamId,
    traceId: requestTraceId,
  }));
  await ensureManagedEngineNotFallbackForChat(service, {
    sessionId: resolvedSessionId,
    streamId,
    traceId: requestTraceId,
  });
}

function buildManagedChatSendParams(service, {
  resolvedSessionId, requestId, turnId, requestTraceId, promotionLogger, lockdownRequest,
  sessionSummary, sessionMessages, normalizedPreferences, toolContext, safetyPolicy, activeTurnLease,
  sessionStartDate, effectiveMode, normalizedInteractiveResponse, preparedMessages, canonicalSessionMessages,
  exchangeTitle, requestedModel, requestedEngine, imageAttachments, audioAttachments, videoAttachments, memoryPolicy, contextBlocks,
  requestToolPreferences, sessionHandoffPreparation, requestApprovalMode, engineType, normalizedDebugOptions,
  skillInvocation, executionAuthority, turnStack,
}) {
  // W7: attach a truthful per-tool ledger for a hard-interrupted prior turn
  // (surviving journal partition), so the model gets ground truth over its
  // own last narration. null on every clean or approval-paused turn.
  const interruptedTurnReceipts = computeInterruptedTurnReceipts({
    journal: service.turnEventJournal,
    sessionId: resolvedSessionId,
    currentTurnId: requestId,
    logger: promotionLogger,
  });
  const chatSendParams = {
    subagent_routing: require('../subagent-routing-settings').normalizeSubagentRouting(
      service.configService?.getState?.()?.subagentRouting
    ),
    accept_version: API_VERSION, ...turnStack.sendFields,
    request_id: requestId, logical_turn_id: turnId,
    trace_id: requestTraceId,
    session_id: resolvedSessionId,
    session_offline_lockdown: lockdownRequest.active,
    // Workspace active use, approved plan, propose mode, primary role (row 69), safety policy.
    ...buildChatSendOptionalFields(service, { sessionId: resolvedSessionId, sessionSummary, sessionMessages,
      planMode: normalizedPreferences.plan_mode, workspaceRoot: toolContext.workspaceRoot, safetyPolicy, turnService: turnStack.view }),
    session_incarnation: activeTurnLease.identity.sessionIncarnation,
    generation: activeTurnLease.identity.generation,
    session_start_date: sessionStartDate,
    mode: effectiveMode,
    interactive_response: normalizedInteractiveResponse,
    interactive_round_count: normalizedPreferences.interactive_round_count,
    messages: preparedMessages,
    canonical_session_messages: projectCanonicalSessionMessagesForSend(canonicalSessionMessages), // Wire-only: keep local full for transcript queries, recall, compaction, and telemetry.
    session_title: String(sessionSummary?.title || exchangeTitle || '').trim(),
    ...buildRequestReasoningEffortField(turnStack.view, normalizedPreferences.reasoning_effort, requestedModel, requestedEngine),
    ...buildMediaAttachmentSendParams(imageAttachments, audioAttachments, videoAttachments),
    ...(interruptedTurnReceipts ? { interrupted_turn_receipts: interruptedTurnReceipts } : {}),
    memory_policy: memoryPolicy, ...require('./session-context-usage').contextCalibrationSendField(sessionSummary),
    ...require('./session-context-usage').toolTrimSendFields(sessionSummary),
    ...(contextBlocks?.length ? { context_blocks: contextBlocks } : {}),
    ...(requestToolPreferences ? { tool_preferences: requestToolPreferences } : {}), ...(sessionHandoffPreparation ? { handoff_preparation: sessionHandoffPreparation } : {}),
    approval_mode: requestApprovalMode,
    ...inferencePerformanceRequestField(service, { engineType, sessionId: resolvedSessionId, requestId }),
    ...(normalizedDebugOptions ? { debug_options: normalizedDebugOptions } : {}), ...(skillInvocation ? { skill_invocation: skillInvocation } : {}),
    execution_context: service.sessionExecutionAuthority.toExecutionContext(executionAuthority),
  };
  return chatSendParams;
}

async function sendManagedChatTurnRequest(service, {
  controller, runtime, runtimeContinuation, runtimeOperationGateway, runtimeBudgetRequired,
  runtimeAssertCurrent, runtimeOnInferenceSettlement, turnEventCollector, chatSendParams,
  executionAuthority, checkpointHistory, canonicalSessionMessages, compactedHistory, preparedHistoryMessages,
  narrowedHistory, sessionSummary, prompt, textAttachments, imageAttachments, skillInvocation, imagePromptPin, wireKinds,
  resolvedSessionId, streamId, requestId, requestTraceId, userMessageId, toolContext, normalizedPreferences,
  streamWatchdog, activeTurnLease, engineType, author = null, turnStack,
}) {
  // A turn on the second stack does not wait for the loaded model: its own is ready (turnStack.resolve).
  if (!turnStack.second) await waitForManagedInitialization(service, controller.signal);
  // A host's turn route (turn-route.js) puts its opaque token on this send and is released on
  // every exit below. Without one nothing is awaited and the params are unchanged.
  const turnRoute = service.turnRoute
    ? await acquireTurnRoute(service, { params: chatSendParams, sessionSummary, author, signal: controller.signal })
    : null;
  if (turnRoute?.servedBy) runtime.setServedBy(turnRoute.servedBy);
  let sent = false;
  // Row 136: waiting for the model behind another chat stops this turn's clocks, as a wait on the person does.
  const suspend = () => {
    const resumeTransport = service.sidecarClient?.suspendRequestTimeout?.(requestId);
    const resumeWatchdog = streamWatchdog.pauseForModelWait();
    return () => { resumeTransport?.(); resumeWatchdog(); };
  };
  const modelWait = createModelWaitClock({ suspend, ...createModelWaitNotice(service, runtime, runtimeOperationGateway) });
  try {
    const continuationSend = createManagedContinuationSend({ service, runtimeContinuation, controller,
      gateway: runtimeOperationGateway, collector: turnEventCollector, executionAuthority, canonicalSessionMessages,
      narrowedHistory, compactedHistory, sessionSummary, traceId: requestTraceId, turnService: turnStack.view });
    // Row 244: names the tool-call events this chat's project has an owner hook for.
    Object.assign(chatSendParams, await service.projectHookEvents?.tools?.sendFields(resolvedSessionId));
    applyRuntimeChildSendFields(chatSendParams, executionAuthority, runtimeOperationGateway, continuationSend, runtimeBudgetRequired);
    // Frame fitting trims canonical history first, then whole history rounds.
    const frameFit = fitChatSendParamsToFrameBudgetWithOutcome(chatSendParams, {
      rebuildMessages: checkpointHistory ? undefined : (historyScopeFallback) => withoutDebugResults(turnStack.view, buildPreparedMessages(preparedHistoryMessages, prompt, {
        attachments: textAttachments, imageAttachments, skillInvocation, imagePromptPin, ...wireKinds,
        attachmentBudget: resolveTurnAttachmentBudget(turnStack.view, sessionSummary),
        historyScopeFallback,
        speakers: teamSpeakersFor(service, sessionSummary?.project_id),
      })),
      // The helper reports an irreducible frame at ERROR.
      log: (level, event, payload) => service._emitServiceLog(level, event, {
        sessionId: resolvedSessionId,
        streamId,
        traceId: requestTraceId,
        ...payload,
      }),
    });
    const boundedChatSendParams = frameFit.params;
    const continuationBoundary = continuationSend?.bindFrame(frameFit);
    runtime.setAutomaticCompactionContext(buildAutomaticCompactionSendContext({
      narrowedHistory,
      featureFlags: service.featureFlags,
      frameOutcome: frameFit.outcome,
      canonicalSessionMessages,
      userMessageId,
    }));
    emitManagedHistoryScopeNarrowing(service, frameFit.outcome, runtime.getEventBase());
    // Request-time auth retry remains legal only before any turn effect.
    const turnEffectProbe = createTurnEffectProbe();
    const chatSendOptions = () => buildManagedSidecarChatSendOptions({
        service, controller, streamId, resolvedSessionId, requestId, requestTraceId,
        runtime, toolContext, handleToolNotification, waitForToolApproval,
        turnEventCollector, normalizedPreferences,
        noteStreamActivity: streamWatchdog.noteActivity,
        pauseStreamIdleTimer: streamWatchdog.pauseForApproval,
        onNotificationObserved: turnEffectProbe.note,
        onApprovalObserved: turnEffectProbe.noteApproval,
        executionAuthority, turnIdentity: activeTurnLease.identity,
        restoredTurn: Boolean(runtimeContinuation?.resumeHydration),
        priorComputerSteps: runtimeContinuation?.resumeHydration?.priorComputerSteps,
        // The idle watchdog handles progress; transport follows the absolute cap.
        timeoutMs: streamWatchdog.getCeilings().absoluteTimeoutMs
          + CHAT_STREAM_REQUEST_SETTLE_GRACE_MS,
    });
    // Row 252: a granted read of a file outside the folder carries its file access rule's grant.
    const runtimeOperationHandler = withExternalReadGrant((params) => {
      if (params?.kind === 'continuation' && continuationBoundary) return continuationBoundary.handleOperation(params);
      if (params?.kind === 'helper_worktree') return service.sessionExecutionAuthority.handleHelperWorktree(executionAuthority, params, helpersMayWrite(service));
      if (params?.kind === 'helper_batch') return runtimeOperationGateway?.children?.batch ? runtimeOperationGateway.children.batch(params) : helperBatchUnavailable(params);
      if (params?.kind === 'tool_hook') {
        return handleToolHook(service, params, { sessionId: resolvedSessionId, requestId, signal: controller.signal, suspend });
      }
      const result = ['inference', 'tool'].includes(params?.kind) && runtimeOperationGateway
        ? runtimeOperationGateway.handle(params)
        : service.sessionExecutionAuthority.checkRuntimeOperation(executionAuthority, params);
      return noteRuntimeInferenceSettlement(params, modelWait.note(params, result), runtimeOnInferenceSettlement);
    }, () => ({
      rules: service.hostMode === 'server' ? null : service.toolPermissionStore?.fileAccessRules || null,
      captureProject: (projectId) => service.projectAuthority.captureProject(projectId),
      sessionAuthority: () => service.sessionExecutionAuthority.requireCurrent(executionAuthority),
      log: service._emitServiceLog?.bind(service),
    }));
    const assertTurnProtocol = () => (runtimeBudgetRequired ? assertRuntimeBudgetProtocol : assertRuntimeOperationsProtocol)(
      turnProtocolClient(service, turnStack.view));
    if (runtimeOperationGateway) {
      assertTurnProtocol();
      controller._runtimeSettlementUnregister = retainRuntimeSettlementHandler(service.sidecarClient,
        requestId, runtimeOperationHandler);
    }
    runtimeAssertCurrent?.();
    const providerOptions = () => ({
      ...chatSendOptions(),
      onRuntimeOperation: runtimeOperationHandler,
    });
    const result = await sendManagedChatWithProviderAuthRetry({
      service, engineType, runtime, controller, probe: turnEffectProbe, turnStack,
      params: boundedChatSendParams,
      options: providerOptions(),
      assertBeforeSend: () => {
        runtimeAssertCurrent?.(); continuationSend?.assertProtocol();
        if (runtimeOperationGateway) assertTurnProtocol();
        if (!turnStack.second) assertForceLocalServes(service, { engineType, model: service.currentModel }); // its server may have gone while the turn was prepared
        setImmediate(() => service.backgroundJobWake?.onTurnStarted?.(resolvedSessionId)); // after this frame, before the first step
      },
      log: service._emitServiceLog.bind(service),
      ids: { sessionId: resolvedSessionId, streamId, traceId: requestTraceId },
    });
    sent = true;
    return { result, boundedChatSendParams, continuationBoundary };
  } catch (error) {
    // A transport error on an Ollama turn: the next turn probes the daemon again.
    if (String(engineType || '').trim().toLowerCase() === 'ollama') invalidateOllamaLiveness(service.ollamaManager);
    throw error;
  } finally {
    modelWait.close();
    turnRoute?.release({ ok: sent });
  }
}

module.exports = {
  buildManagedChatSendParams,
  ensureManagedEnginesReadyForChat,
  sendManagedChatTurnRequest,
};
