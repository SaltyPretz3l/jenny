'use strict';

const {
  normalizeRuntimeToken,
  normalizeRuntimeNumber,
  buildPhaseSnapshot,
  inferStreamChannel,
  phaseMatchesChannel,
  normalizeStopReason,
  createTextSequenceGate,
} = require('./chat-stream-managed-runtime-utils');
const {
  rememberPersistedUserStream,
  hasPersistedUserStream,
} = require('./chat-stream-persisted-user-registry');
const { handleNotification: handleNotificationImpl } = require('./chat-stream-managed-runtime-notifications');
const { commitMidTurnCompactionSnapshot } = require('./compaction-midturn-snapshot');
const {
  persistCurrentTextSegment: persistCurrentTextSegmentImpl,
  discardPersistedTextSegmentsForReset: discardPersistedTextSegmentsForResetImpl,
} = require('./chat-stream-managed-runtime-segments');
const {
  derivePersistRefusalReason: derivePersistRefusalReasonImpl,
  emitDurabilityWarning: emitDurabilityWarningImpl,
} = require('./chat-stream-managed-runtime-durability');
const {
  logAndBuildActiveTurnClaimRefusedError,
  logAndBuildUserMessagePersistRefusedError,
} = require('./chat-stream-managed-runtime-admission-claim');
const {
  createManagedSessionLifecycleAdapter,
  startActiveTurn,
  persistUserTurn,
} = require('./chat-stream-session-lifecycle');
const { TranscriptPhaseCollector } = require('./chat-transcript-phase-collector');
const { STREAM_ERROR_CODES } = require('./error-codes');
const { normalizePendingQuestionBatch } = require('./message-normalization');
const {
  clearInteractiveStateOnFailure: clearInteractiveStateOnFailureImpl,
  shouldPersistFailureMessage: shouldPersistFailureMessageImpl,
  persistFailureMessage: persistFailureMessageImpl,
  clearReconnectStateOnFailure: clearReconnectStateOnFailureImpl,
  getErrorState: getErrorStateImpl,
  noteDiagnosticToolEvent: noteDiagnosticToolEventImpl,
  settleUnfinishedToolRows: settleUnfinishedToolRowsImpl,
} = require('./chat-stream-managed-runtime-failure');
const { CanonicalTurnMetrics } = require('./canonical-turn-metrics');
const { attachMidTurnMail } = require('./session-mail-mid-turn');
const { attachUserSteer } = require('./user-steer-mid-turn');
const { applicationTurnEventFields } = require('./application-turns');
const { closeReplacedRequests } = require('./parked-approval-service');
const { withServedBy } = require('./message-author');
const {
  recordNoVisibleCompletionError: recordNoVisibleCompletionErrorImpl,
  settleManagedAssistantCompletion,
  settleManagedFailureTerminal,
  settleTerminalResult: settleTerminalResultImpl,
  supportsManagedTerminalCoordinator,
} = require('./chat-stream-managed-terminal-settlement');
const {
  applyAuthoritativeTerminalText: applyAuthoritativeTerminalTextImpl,
  emitDeterministicCompletion: emitDeterministicCompletionImpl,
  logThinkingOnlyCompletion: logThinkingOnlyCompletionImpl,
  recoverToolworkOnlyCompletion: recoverToolworkOnlyCompletionImpl,
  settleLegacyAssistantCompletion,
} = require('./chat-stream-managed-runtime-completion');

function createManagedChatStreamRuntime({
  service,
  resolvedSessionId,
  streamId,
  traceId = '',
  normalizedPreferences,
  normalizedInteractiveResponse,
  normalizedAttachments,
  transcriptPrompt,
  userMessageId,
  skillInvocation = null, imagePromptPin = undefined, boardId = null, author = null, applicationTurn = '',
  reuseExistingUserMessage = false,
  failureRetry,
  exchangeTitle = '',
  onVisibleCompletion = null,
  turnEventCollector = null,
  turnMetrics = null,
  turnLease = null, runtimeAdmission = null, getSuspendedDecision = null, isUserStop = null,
}) {
  const metrics = turnMetrics && typeof turnMetrics.recordCanonicalEvent === 'function'
    ? turnMetrics
    : new CanonicalTurnMetrics();
  const adapter = createManagedSessionLifecycleAdapter(service, resolvedSessionId, turnLease);
  const append = adapter.appendMessage;
  adapter.appendMessage = (message, options) => append(withServedBy(message, ctx.servedBy), options);
  const turnId = turnLease?.identity?.turnId || streamId;
  const transcriptCollector = new TranscriptPhaseCollector({ streamId });
  const trace = String(traceId || '').trim() || streamId;
  const assistantBaseMessageId = `assistant_${streamId}`;
  const subagentStartAuthority = service?.subagentControl?.registerStream?.(streamId, resolvedSessionId) || null;
  let streamEventSequence = 1;
  const channelSequences = new Map();

  // Single mutable state object shared directly by all runtime collaborators
  // (Row 235 W2.5: replaces 50 closure lets + 122-line getter/setter proxy).
  const ctx = {
    turnId,
    subagentStartAuthority,
    getSuspendedDecision,
    isUserStop,
    service,
    adapter,
    streamId,
    resolvedSessionId,
    transcriptCollector,
    turnMetrics: metrics,
    turnEventCollector,
    assistantBaseMessageId,
    turnLease,
    onVisibleCompletion,
    exchangeTitle,
    normalizedInteractiveResponse,
    normalizedPreferences,
    appliedTextSequenceGate: createTextSequenceGate(),
    canonicalToolStartedCallIds: new Set(),
    reasoningOnlyErrorCode: STREAM_ERROR_CODES.REASONING_ONLY,
    diagnosticToolEvents: [],
    diagnosticToolNamesByCallId: new Map(),
    unfinishedToolRepairs: [],
    unfinishedToolRepairFailure: '',
    compactionDiagnostics: null, // FG-008 recorder, created at the first context.compacted
    terminalCoordinatorHandled: false,
    // `last` is the turn's latest tool result: a turn that ends on the next-step card has no closing text.
    toolResultCounts: { successful: 0, failed: 0, last: null },
    model: '',
    servedBy: '', // a team host's pool turn: the member whose PC serves it
    // Every renderer event of this stream spreads it; an app-started turn names its kind for the row 89 toasts.
    eventBase: {
      streamId, sessionId: resolvedSessionId, model: '', requestId: streamId, turnId,
      ...(runtimeAdmission ? { runtimeAdmission } : {}),
      ...applicationTurnEventFields(applicationTurn, transcriptPrompt),
      traceId: trace, trace_id: trace,
    },
    assistantText: '',
    refusedTextSegments: [],
    currentSegmentText: '',
    textSegmentIndex: 0,
    hasPersistedSegments: false,
    persistedTextSegmentIds: [],
    reasoningEntries: [],
    // A persisted segment boundary must end the current reasoning entry.
    reasoningTailBreakPending: false,
    reasoningRawTailText: '',
    thinkingStatusText: '',
    currentThinkingPhaseId: '',
    lastReasoningThinkingId: '',
    reasoningTurnEventOrdinal: 0,
    lastReasoningEventPhaseKey: '',
    currentPhaseSnapshot: null,
    questionBatch: null,
    sidecarError: '',
    sidecarErrorCode: '',
    sidecarErrorRetryable: true,
    sidecarErrorCategory: 'managed_sidecar',
    sidecarTerminalSubcode: '',
    sidecarErrorType: '',
    sidecarErrorMessage: '',
    sidecarProtocolError: null,
    sidecarDoneTerminalError: null,
    streamSawText: false,
    streamSawDone: false,
    streamSawBatch: false,
    automaticCompactionContext: null,
    terminalTextAuthoritySource: '',
    turnUsage: null,
    resumableStop: null,
    discardedDrafts: null,
    visibleCompletionEmitted: false,
    visibleCompletionPromise: null,
    visibleAssistantMessageId: assistantBaseMessageId,
    userMessagePersisted: false,
    userMessagePersistRefused: false,
    segmentPersistRefused: false,
    terminalPersistRefused: false,
    durabilityWarningEmitted: false,
    deniedTerminalHandled: false,
    latestToolContext: null,
    unfinishedToolsSettled: false,
    // Synthetic sequence counter for legacy chat.token dedup when canonical bridge is active.
    legacyTextSequence: 0,
  };

  function nextStreamSequence(explicit) {
    const candidate = normalizeRuntimeNumber(explicit);
    const expected = Number(streamEventSequence || 1);
    if (candidate != null && candidate >= expected) {
      streamEventSequence = candidate + 1;
      return candidate;
    }
    streamEventSequence = expected + 1;
    return expected;
  }

  function nextChannelSequence(channel) {
    const next = Number(channelSequences.get(channel) || 1);
    channelSequences.set(channel, next + 1);
    return next;
  }

  function fallbackPhaseForChannel(channel) {
    if (channel === 'reasoning') {
      return buildPhaseSnapshot({
        phase_id: ctx.lastReasoningThinkingId || ctx.currentThinkingPhaseId || '',
        phase_kind: 'reasoning',
        iteration: 0,
      });
    }
    if (channel === 'response') {
      return buildPhaseSnapshot({ phase_id: '', phase_kind: 'text', iteration: 0 });
    }
    return null;
  }

  function emitChatStream(payload, options = {}) {
    const commitStartedAt = Date.now();
    const channel = normalizeRuntimeToken(options.channel) || inferStreamChannel(payload);
    const explicitPhase = Object.prototype.hasOwnProperty.call(options, 'phase')
      ? options.phase
      : undefined;
    const currentPhaseForChannel = phaseMatchesChannel(ctx.currentPhaseSnapshot, channel)
      ? ctx.currentPhaseSnapshot
      : null;
    const phase = explicitPhase === null
      ? null
      : buildPhaseSnapshot(explicitPhase || payload.phase || payload)
        || currentPhaseForChannel
        || fallbackPhaseForChannel(channel);
    const sequence = nextStreamSequence(options.sequence ?? payload.sequence);
    const channelSequence = nextChannelSequence(channel);
    service.emit('chat-stream', {
      ...payload,
      sequence,
      sequenceEnd: sequence,
      channel,
      channelSequence,
      channelSequenceEnd: channelSequence,
      phase,
      emittedAtMs: Date.now(),
    });
    if (metrics && typeof metrics.recordLatency === 'function') {
      metrics.recordLatency(
        'electron_ingest_to_renderer_commit_ms',
        Math.max(Date.now() - commitStartedAt, 0)
      );
    }
  }

  function noteTurnEvent(kind, options = {}) {
    if (!turnEventCollector || typeof turnEventCollector.noteEvent !== 'function') {
      return null;
    }
    return turnEventCollector.noteEvent({ turn_id: turnId, kind, ...options });
  }

  function publishCanonicalMetricsSnapshot() {
    if (service && typeof service === 'object' && typeof metrics?.snapshot === 'function') {
      service._lastCanonicalTurnMetrics = metrics.snapshot();
    }
  }

  function recordSidecarErrorFromParams(params, defaults = {}) {
    const stopReason = normalizeStopReason(defaults.stopReason || params.stop_reason || '');
    const message = String(
      params.message
      || params.error_message
      || defaults.message
      || (stopReason ? `Chat stream ended with stop_reason ${stopReason}.` : 'Chat failed.')
    );
    ctx.sidecarError = message;
    ctx.sidecarErrorCode = String(params.error_code || params.code || defaults.errorCode || '').trim();
    ctx.sidecarErrorRetryable = params.retryable !== false && defaults.retryable !== false;
    ctx.sidecarErrorCategory = String(params.category || defaults.category || 'chat').trim() || 'chat';
    ctx.sidecarTerminalSubcode = String(
      params.terminal_subcode || defaults.terminalSubcode || stopReason || ''
    ).trim().toLowerCase();
    ctx.sidecarErrorType = String(params.error_type || defaults.errorType || '').trim();
    ctx.sidecarErrorMessage = String(params.error_message || message || '').trim();
    return {
      status: stopReason || String(defaults.status || 'runtime_error').trim() || 'runtime_error',
      terminalSubcode: ctx.sidecarTerminalSubcode,
      message,
    };
  }

  function setServedBy(memberId) {
    ctx.servedBy = memberId;
  }

  function setModel(nextModel) {
    ctx.model = String(nextModel || '').trim();
    ctx.eventBase = { ...ctx.eventBase, model: ctx.model };
  }

  function emitThinkingStatus(text, thinkingId, progress = null) {
    const nextText = String(text || '').trim();
    if (!progress && ctx.thinkingStatusText === nextText) return;
    ctx.thinkingStatusText = nextText;
    emitChatStream({
      type: 'thinking_status',
      ...(progress ? { progress } : {}),
      text: nextText,
      thinkingId: String(thinkingId || ''),
      ...ctx.eventBase,
    }, { channel: 'control' });
  }

  function persistUserMessage() {
    if (ctx.userMessagePersisted) return false;
    if (hasPersistedUserStream(service, streamId)) {
      ctx.userMessagePersisted = true;
      service._emitServiceLog('WARN', 'chat.user_message_persist_reentered', {
        sessionId: resolvedSessionId, streamId, userMessageId,
      });
      return false;
    }
    const identity = turnLease?.identity || {};
    const claimedActiveTurn = turnLease
      ? adapter.getActiveTurn()
      : startActiveTurn(adapter, {
          requestId: turnId,
          streamId,
          traceId: ctx.eventBase.traceId,
          userMessageId,
          turnId: identity.turnId || streamId,
          sessionIncarnation: identity.sessionIncarnation || '',
          generation: identity.generation,
        });
    if (
      !claimedActiveTurn
      || (turnLease && (
        claimedActiveTurn.request_id !== identity.turnId
        || claimedActiveTurn.stream_id !== identity.streamId
      ))
    ) {
      throw logAndBuildActiveTurnClaimRefusedError(service, {
        sessionId: resolvedSessionId, streamId, userMessageId,
      });
    }
    if (turnLease?.reuseExistingUserMessage === true) {
      const existing = (service.sessionStore.getSession(resolvedSessionId)?.messages || [])
        .filter((row) => row.id === userMessageId);
      if (existing.length !== 1 || existing[0].role !== 'user' || existing[0].turn_id !== identity.turnId) {
        throw logAndBuildUserMessagePersistRefusedError(service, {
          sessionId: resolvedSessionId, streamId, userMessageId, reason: 'checkpoint_user_message_changed',
        });
      }
      rememberPersistedUserStream(service, streamId);
      ctx.userMessagePersisted = true;
      return false;
    }
    const userTurnFields = {
      messageId: userMessageId,
      content: transcriptPrompt,
      attachments: normalizedAttachments,
      skill_invocation: skillInvocation,
      image_prompt_pin: imagePromptPin || null,
      board_id: boardId || null,
      author,
      ...(applicationTurn ? { application_turn: applicationTurn } : {}),
      model: ctx.model,
    };
    const persistEditedTurn = () => service.sessionStore.truncateAfterMessage(
      resolvedSessionId,
      userMessageId,
      {
        replaceMessageContent: transcriptPrompt,
        replaceMessageAttachments: normalizedAttachments,
        replaceMessageSkillInvocation: skillInvocation,
        replaceMessageImagePromptPin: imagePromptPin,
        replaceMessageTurnId: turnId,
        preserveActiveTurn: true,
        ...(failureRetry === true ? { preserveSupersededTurn: true } : {}),
      }
    );
    const persistedUserSummary = reuseExistingUserMessage
      ? (turnLease && typeof service.sessionTurnActors?.guard === 'function'
          ? service.sessionTurnActors.guard(turnLease, 'managed.edit_and_regenerate', persistEditedTurn)
          : persistEditedTurn())
      : persistUserTurn(adapter, userTurnFields);
    if (!persistedUserSummary) {
      ctx.userMessagePersistRefused = true;
      throw logAndBuildUserMessagePersistRefusedError(service, {
        sessionId: resolvedSessionId,
        streamId,
        userMessageId,
        reason: derivePersistRefusalReasonImpl(ctx),
      });
    }
    rememberPersistedUserStream(service, streamId);
    ctx.userMessagePersisted = true;
    if (reuseExistingUserMessage) closeReplacedRequests(service, resolvedSessionId);
    return true;
  }

  async function finalizeVisibleCompletion() {
    if (ctx.visibleCompletionEmitted) return true;
    const endedOnNextStepCard = ctx.toolResultCounts.last?.name === 'suggest_next_step'
      && ctx.toolResultCounts.last.success;
    if (!String(ctx.assistantText || '').trim() && !ctx.completion && !endedOnNextStepCard) {
      if (!ctx.toolResultCounts.successful) {
        if (ctx.reasoningEntries.length) logThinkingOnlyCompletionImpl(ctx);
        recordNoVisibleCompletionErrorImpl(ctx);
        return false;
      }
      recoverToolworkOnlyCompletionImpl(ctx);
      service._emitServiceLog('WARN', 'chat.toolwork_only_completion', {
        sessionId: resolvedSessionId,
        streamId,
        model: ctx.model,
        completedToolResultCount: ctx.toolResultCounts.successful,
        failedToolResultCount: ctx.toolResultCounts.failed,
        reasoningEntryCount: ctx.reasoningEntries.length,
        fallback: 'visible_message',
      });
    }
    if (supportsManagedTerminalCoordinator(ctx)) {
      const settled = await settleManagedAssistantCompletion(ctx);
      return settled.handled;
    }
    return settleLegacyAssistantCompletion(ctx);
  }

  function beginVisibleCompletionFinalization() {
    if (ctx.visibleCompletionPromise) return ctx.visibleCompletionPromise;
    if (typeof service._emitServiceLog === 'function') {
      service._emitServiceLog('DEBUG', 'chat.stream_begin_visible_completion_finalization', {
        sessionId: resolvedSessionId, streamId, model: ctx.model,
      });
    }
    ctx.visibleCompletionPromise = finalizeVisibleCompletion().catch((error) => {
      if (!ctx.sidecarProtocolError) ctx.sidecarProtocolError = error;
      service._emitServiceLog('ERROR', 'chat.visible_completion_failed', {
        sessionId: resolvedSessionId,
        streamId,
        model: ctx.model,
        message: error?.message || String(error),
      });
      if (ctx.visibleCompletionEmitted) {
        ctx.terminalPersistRefused = true;
        emitDurabilityWarningImpl(ctx, { scope: 'assistant', reason: 'write_failed' });
      }
      emitThinkingStatus('');
      return false;
    });
    return ctx.visibleCompletionPromise;
  }

  Object.assign(ctx, {
    emitChatStream,
    emitThinkingStatus,
    noteTurnEvent,
    publishCanonicalMetricsSnapshot,
    recordSidecarErrorFromParams,
    derivePersistRefusalReason: () => derivePersistRefusalReasonImpl(ctx),
    emitDurabilityWarning: (warning) => emitDurabilityWarningImpl(ctx, warning),
    persistCurrentTextSegment: (options) => persistCurrentTextSegmentImpl(ctx, options),
    discardPersistedTextSegmentsForReset: () => discardPersistedTextSegmentsForResetImpl(ctx),
    noteDiagnosticToolEvent: (args) => noteDiagnosticToolEventImpl(ctx, args),
    settleUnfinishedToolRows: (reason) => settleUnfinishedToolRowsImpl(ctx, reason),
    beginVisibleCompletionFinalization,
    applyAuthoritativeTerminalText(content, completionSource, authoritySource) {
      return applyAuthoritativeTerminalTextImpl(ctx, content, completionSource, authoritySource);
    },
  });
  attachMidTurnMail(ctx); // row 70 W2a: ctx.midTurnMail; this chat's live stream for mid-turn mail
  attachUserSteer(ctx); // row 180: ctx.userSteer; offers and withdrawals for this live stream

  return {
    adapter,
    setModel,
    setServedBy,
    setAutomaticCompactionContext(value) { ctx.automaticCompactionContext = value; },
    getEventBase: () => ({ ...ctx.eventBase }),
    persistUserMessage,
    emitThinkingStatus,
    handleNotification: (notification, deps) => handleNotificationImpl(ctx, notification, deps),
    persistToolBoundarySegment: () => persistCurrentTextSegmentImpl(ctx, { allowReasoningOnly: true, atToolBoundary: true }),
    emitDeterministicCompletion: (content) => emitDeterministicCompletionImpl(ctx, content),
    settleTerminalResult: (result) => settleTerminalResultImpl(ctx, result),
    emitQuestionBatchEvent(batch) {
      emitThinkingStatus('');
      emitChatStream({
        type: 'question_batch',
        batch: normalizePendingQuestionBatch(batch),
        ...ctx.eventBase,
      }, { channel: 'control', phase: null });
    },
    clearInteractiveStateOnFailure: () => clearInteractiveStateOnFailureImpl(ctx),
    shouldPersistFailureMessage: () => shouldPersistFailureMessageImpl(ctx),
    persistFailureMessage: (errorPayload) => persistFailureMessageImpl(ctx, errorPayload),
    settleFailureTerminal(errorPayload, terminal) {
      commitMidTurnCompactionSnapshot(ctx); // user stop, cancel, timeout and sidecar exit all end here
      return supportsManagedTerminalCoordinator(ctx)
        ? settleManagedFailureTerminal(ctx, errorPayload, terminal)
        : Promise.resolve({ handled: false, result: null });
    },
    clearReconnectStateOnFailure: () => clearReconnectStateOnFailureImpl(ctx),
    getErrorState: () => getErrorStateImpl(ctx),
    getDiagnosticToolEvents: () => ctx.diagnosticToolEvents.map((entry) => ({ ...entry })),
    getDiagnosticCompactions: () => ctx.compactionDiagnostics?.forDump() ?? null,
    isVisibleCompletionEmitted: () => ctx.visibleCompletionEmitted,
    isTerminalCoordinatorHandled: () => ctx.terminalCoordinatorHandled,
    shouldPreserveActiveTurnOnRelease: () => ctx.terminalPersistRefused,
  };
}

module.exports = {
  createManagedChatStreamRuntime,
};
