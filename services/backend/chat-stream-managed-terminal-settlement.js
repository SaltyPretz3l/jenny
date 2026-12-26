'use strict';

const {
  buildAssistantCompletionTerminalMutation,
  buildAssistantFailureTerminalMutation,
  buildQuestionBatchTerminalMutation,
  clearActiveTurn,
  createManagedSessionLifecycleAdapter,
  sessionTitleStillDefault,
  settleQuestionBatch,
} = require('./chat-stream-session-lifecycle');
const { settleTerminalMutation } = require('./chat-terminal-settlement-service');
const {
  applyAuthoritativeTerminalText,
  rendererCompleteContent,
} = require('./chat-stream-managed-runtime-completion');
const { settleDeniedTerminal } = require('./chat-stream-managed-runtime-denial');
const { commitMidTurnCompactionSnapshot } = require('./compaction-midturn-snapshot');
const { INTERACTIVE_ERROR_CODES, SIDECAR_TERMINAL_SUBCODES, STREAM_ERROR_CODES } = require('./error-codes');
const {
  buildTerminalMessageExtras, completionEventFields, patchLastSegmentDiscardedDrafts,
} = require('./chat-stream-discarded-drafts');
const {
  buildTerminalErrorPayload,
  enrichTerminalErrorPayloadForEmit,
  isDeniedTerminalStatus,
  resolveTerminalRouting,
} = require('./chat-stream-terminal-utils');
const {
  buildInteractiveQuestionBatchVisibleText,
  hasValidInteractiveQuestionCount,
} = require('./interactive-session-utils');
const { normalizePendingQuestionBatch } = require('./message-normalization');
const { finishTerminalReport, prepareTerminalReport } = require('./session-report-admission');
const { finishMidTurnMail, releaseMidTurnMailForStream, settleMidTurnMail } = require('./session-mail-mid-turn');
const { undrawnImagePromptFields } = require('./image-prompt-pin');
const { releaseUserSteers } = require('./user-steer-mid-turn');
const { persistMidTurnContextUsageFallback } = require('./live-context-usage');
const { attachProjectHookNotice } = require('./project-hook-notice');
const { withServedBy } = require('./message-author');

function supportsManagedTerminalCoordinator(ctx) {
  return Boolean(
    ctx?.service?.terminalCoordinator?.settle
    && ctx?.turnLease?.identity
  );
}

async function settleMutation(ctx, {
  kind,
  mutation,
  rendererPayload,
  questionBatch = null,
  repairMessage = null,
  preexistingRefusalReason = '',
  timestamp,
} = {}) {
  ctx.emitThinkingStatus?.('');
  if (ctx.unfinishedToolRepairFailure) {
    // Nothing persists on this path: mid-turn mail (row 70 W2a) returns to queued.
    releaseMidTurnMailForStream(ctx, 'terminal_refused');
    releaseUserSteers(ctx, 'refused'); // row 180: steered messages the model never took go back to the renderer
    ctx.service?.subagentControl?.invalidateStream?.(ctx.streamId, 'terminal_refused');
    ctx.terminalCoordinatorHandled = true;
    ctx.terminalPersistRefused = true;
    return {
      handled: true,
      result: {
        ok: false,
        visibleTerminal: false,
        durableTerminal: false,
        reason: ctx.unfinishedToolRepairFailure,
        persistedMessageIds: [],
        repairDurable: null,
        artifactId: null,
      },
    };
  }
  // A linked child's reserved report: the marker rides this terminal patch, the conversion follows a durable settle.
  mutation.messages = mutation.messages.map((message) => withServedBy(message, ctx.servedBy));
  const report = prepareTerminalReport(ctx, { kind, mutation, rendererPayload });
  if (report && !report.anchor && repairMessage?.role === 'assistant') repairMessage.terminal_report_message_id = report.messageId;
  // Mid-turn mail the model consumed (row 70 W2a) persists with this turn, after the rows it already
  // persisted and before the refused segments and the assistant row; finalized once durable.
  const mail = settleMidTurnMail(ctx);
  releaseUserSteers(ctx, kind === 'cancelled' ? 'cancel' : 'terminal'); // before the terminal, so the renderer re-queues first
  ctx.service?.subagentControl?.invalidateStream?.(ctx.streamId, kind === 'cancelled' ? 'cancel' : 'terminal');
  if (mail.rows.length) mutation.messages = [...mail.rows, ...mutation.messages];
  attachProjectHookNotice(ctx, { kind, mutation, timestamp }); // row 244: after the reply's own rows
  let settled;
  try {
    settled = await settleTerminalMutation(ctx.service, {
      lease: ctx.turnLease,
      rawStore: ctx.turnLease.store,
      terminal: {
        kind,
        model: ctx.model,
        timestamp,
        rendererPayload,
        ...(questionBatch ? { questionBatch } : {}),
        ...(repairMessage ? { repairMessage } : {}),
        ...(preexistingRefusalReason ? { preexistingRefusalReason } : {}),
      },
      messages: mutation.messages,
      toolRepairs: ctx.unfinishedToolRepairs,
      preferencePatch: mutation.preferencePatch,
      // The user may have renamed the chat while the reply ran.
      title: mutation.title && sessionTitleStillDefault(ctx.service.sessionStore, ctx.resolvedSessionId) ? mutation.title : null,
      turnEventCollector: ctx.turnEventCollector,
    });
  } catch (error) {
    // Unknown outcome: the reserved snapshot stays for reconcileAdmissionSnapshots to judge.
    finishMidTurnMail(ctx, { handled: true, result: null });
    throw error;
  }
  finishMidTurnMail(ctx, settled);
  if (settled.handled) {
    ctx.terminalCoordinatorHandled = true;
    ctx.terminalPersistRefused = settled.result?.durableTerminal !== true;
  }
  finishTerminalReport(ctx, report, settled);
  return settled;
}

function completionMessageShape(ctx) {
  if (ctx.hasPersistedSegments || ctx.refusedTextSegments?.length) {
    const phases = Array.isArray(ctx.transcriptCollector?.slice?.phases)
      ? ctx.transcriptCollector.slice.phases
      : [];
    const hasTrailingReasoning = phases.some(
      (phase) => String(phase?.phase_kind || '') === 'reasoning'
    );
    if (!String(ctx.currentSegmentText || '').trim() && !hasTrailingReasoning) return null;
    return {
      id: `assistant_${ctx.streamId}_seg${ctx.textSegmentIndex}`,
      content: ctx.currentSegmentText,
      reasoning: [],
    };
  }
  if (!String(ctx.assistantText || '').trim()) return null;
  return { id: ctx.assistantBaseMessageId, content: ctx.assistantText, reasoning: ctx.reasoningEntries };
}

// Ownership parity with persistCurrentTextSegment: reasoning streams before the
// segment message it lands in exists, so live capture points at the synthetic
// base assistant id. The boundary-segment path retargets onto the real id once
// the append lands; this path mints the FINAL segment id itself and must do the
// same, or the durable reasoning_phase event anchors to an id no message carries
// and the reload projection falls back to event_seq -- ordering the final
// thought BELOW the final answer.
function retargetSettledSliceReasoning(ctx, messageId) {
  const collector = ctx.turnEventCollector;
  const targetId = String(messageId || '').trim();
  if (!targetId || typeof collector?.retargetCapturedEvents !== 'function') return 0;
  // A non-segmented completion already owns its reasoning. Returning early keeps
  // it a true no-op: retargetCapturedEvents SEALS an event before it checks for
  // a same-id target, and sealing correctly-owned events buys nothing.
  if (targetId === ctx.assistantBaseMessageId) return 0;
  const phases = Array.isArray(ctx.transcriptCollector?.slice?.phases)
    ? ctx.transcriptCollector.slice.phases
    : [];
  const phaseIds = phases
    .filter((phase) => String(phase?.phase_kind || '') === 'reasoning')
    .map((phase) => String(phase?.phase_id || ''))
    .filter(Boolean);
  if (!phaseIds.length) return 0;
  return collector.retargetCapturedEvents(ctx.turnId || ctx.streamId, { phaseIds, messageId: targetId });
}

// F5: a turn that settles with no chat.done usage keeps its latest mid-turn context reading. A no-op
// when chat.done usage arrived; it never breaks settlement.
function storeMidTurnContextFallback(ctx) {
  try {
    persistMidTurnContextUsageFallback(ctx);
  } catch (_error) {
    // The stored reading is a best-effort seed; the ring keeps working from live state.
  }
}

async function settleManagedAssistantCompletion(ctx) {
  ctx.settleUnfinishedToolRows?.('terminal_complete');
  const timestamp = new Date().toISOString();
  ctx.transcriptCollector.completeCurrentPhase({}, timestamp);
  const assistant = completionMessageShape(ctx);
  // Must precede settleMutation: settleTerminalMutation serializes the captured
  // events (flushJournalEvents + buildFinalizedTurnEvents) BEFORE it calls
  // coordinator.settle, so a retarget after it never reaches disk. Both the
  // message and the events go to that one settle, so they land or fail together.
  if (assistant) retargetSettledSliceReasoning(ctx, assistant.id);
  // The receipt renders under an assistant text row, so it only rides on a
  // message that has text (a reasoning-only final slice does not qualify).
  const finalHasText = Boolean(String(assistant?.content || '').trim());
  const mutation = buildAssistantCompletionTerminalMutation({
    messageId: assistant?.id || ctx.assistantBaseMessageId,
    content: assistant?.content || '',
    reasoningEntries: assistant?.reasoning || [],
    parentStreamId: ctx.streamId,
    phases: ctx.transcriptCollector.slice.phases,
    visibleSegments: ctx.transcriptCollector.slice.visibleSegments,
    toolSteps: ctx.transcriptCollector.slice.toolSteps,
    contextCompactions: ctx.transcriptCollector.slice.contextCompactions,
    model: ctx.model,
    normalizedPreferences: ctx.normalizedPreferences,
    normalizedInteractiveResponse: ctx.normalizedInteractiveResponse,
    exchangeTitle: ctx.exchangeTitle,
    resumableStop: ctx.resumableStop,
    completion: ctx.completion,
    discardedDrafts: finalHasText ? ctx.discardedDrafts : null,
    timestamp,
    includeAssistantMessage: Boolean(assistant),
  });
  const refusedSegments = Array.isArray(ctx.refusedTextSegments)
    ? ctx.refusedTextSegments.map((message) => ({ ...message }))
    : [];
  if (refusedSegments.length) mutation.messages = [...refusedSegments, ...mutation.messages];
  // No text-bearing final message: the receipt rides on the last refused text
  // segment this settle commits, or is patched onto the last saved one.
  const refusedCarrier = finalHasText ? null
    : [...refusedSegments].reverse().find((message) => String(message?.content || '').trim()) || null;
  if (refusedCarrier) Object.assign(refusedCarrier, buildTerminalMessageExtras({ discardedDrafts: ctx.discardedDrafts, completion: ctx.completion }));
  const canonicalAssistant = mutation.messages.find((message) => message.id === assistant?.id)
    || mutation.messages[mutation.messages.length - 1]
    || null;
  const repairContent = mutation.messages.map((message) => String(message?.content || '')).join('');
  const repairMessage = canonicalAssistant && repairContent.trim()
    ? { ...canonicalAssistant, content: repairContent }
    : null;
  const settled = await settleMutation(ctx, {
    kind: 'complete',
    mutation,
    timestamp,
    repairMessage,
    rendererPayload: {
      type: 'complete',
      content: rendererCompleteContent(ctx),
      ...(ctx.turnUsage ? { usage: ctx.turnUsage } : {}),
      ...(ctx.resumableStop ? { resumableStop: ctx.resumableStop } : {}),
      ...completionEventFields(ctx.completion),
      ...(ctx.discardedDrafts ? { discardedDrafts: ctx.discardedDrafts } : {}),
      ...undrawnImagePromptFields(ctx.service, ctx.resolvedSessionId, ctx.turnLease?.identity),
      ...ctx.eventBase,
    },
  });
  storeMidTurnContextFallback(ctx);
  if (settled.handled) {
    if (assistant) ctx.visibleAssistantMessageId = assistant.id;
    if (!finalHasText && !refusedCarrier && settled.result?.durableTerminal === true) {
      patchLastSegmentDiscardedDrafts(ctx.service?.sessionStore, ctx.resolvedSessionId, ctx.persistedTextSegmentIds, ctx.discardedDrafts, ctx.completion);
    }
    ctx.visibleCompletionEmitted = settled.result?.visibleTerminal === true;
    ctx.transcriptCollector.resetSlice();
    if (ctx.visibleCompletionEmitted) ctx.onVisibleCompletion?.({
      sessionId: ctx.resolvedSessionId,
      messageId: ctx.visibleAssistantMessageId,
      content: ctx.assistantText,
      model: ctx.model,
      usage: ctx.turnUsage,
    });
  }
  return settled;
}

async function settleManagedQuestionBatch(ctx, questionBatch) {
  const timestamp = new Date().toISOString();
  const mutation = buildQuestionBatchTerminalMutation({
    messageId: `question_batch_${ctx.streamId}`,
    content: buildInteractiveQuestionBatchVisibleText(questionBatch),
    questionBatch,
    model: ctx.model,
    exchangeTitle: ctx.exchangeTitle,
    timestamp,
  });
  const settled = await settleMutation(ctx, {
    kind: 'question_batch', mutation, questionBatch, timestamp,
    rendererPayload: { type: 'question_batch', batch: questionBatch, ...ctx.eventBase },
  });
  const effectiveBatch = ctx.turnLease?.terminalCoordinatorRequest?.terminal?.questionBatch;
  return { ...settled, questionBatch: effectiveBatch || questionBatch };
}

async function settleManagedFailureTerminal(ctx, errorPayload, terminal) {
  ctx.settleUnfinishedToolRows?.(`terminal_${terminal?.status || 'error'}`);
  const timestamp = new Date().toISOString();
  const shouldPersist = ctx.userMessagePersisted
    && !ctx.visibleCompletionEmitted
    && !ctx.streamSawBatch
    && terminal?.persistAssistantFailure;
  const mutation = shouldPersist
    ? buildAssistantFailureTerminalMutation({
        messageId: ctx.assistantBaseMessageId,
        content: ctx.currentSegmentText,
        errorPayload,
        reasoningEntries: ctx.reasoningEntries,
        parentStreamId: ctx.streamId,
        phases: ctx.transcriptCollector.slice.phases,
        visibleSegments: ctx.transcriptCollector.slice.visibleSegments,
        toolSteps: ctx.transcriptCollector.slice.toolSteps,
        contextCompactions: ctx.transcriptCollector.slice.contextCompactions,
        model: ctx.model,
        terminalStatus: terminal.status,
        terminalSubcode: terminal.terminalSubcode,
        exchangeTitle: ctx.exchangeTitle,
        timestamp,
      })
    // Nothing to persist, but the prompt-derived title still applies: the turn
    // reached a terminal, and the user's own words named the chat.
    : {
        messages: [],
        preferencePatch: {},
        title: String(ctx.exchangeTitle || '').trim() || null,
      };
  const canonicalAssistant = mutation.messages[0] || null;
  const repairMessage = canonicalAssistant && String(ctx.assistantText || '').trim()
    ? { ...canonicalAssistant, content: ctx.assistantText }
    : null;
  const normalizedPayload = buildTerminalErrorPayload(errorPayload, terminal?.status);
  const settled = await settleMutation(ctx, {
    kind: terminal?.status,
    mutation,
    timestamp,
    repairMessage,
    rendererPayload: {
      type: 'error',
      ...(ctx.turnUsage ? { usage: ctx.turnUsage } : {}),
      ...enrichTerminalErrorPayloadForEmit(normalizedPayload, {
        terminalStatus: terminal?.status,
        terminalSubcode: terminal?.terminalSubcode,
      }),
      ...ctx.eventBase,
    },
  });
  storeMidTurnContextFallback(ctx);
  if (settled.handled) ctx.transcriptCollector.resetSlice();
  return settled;
}

function createTerminalResultError(ctx, status, terminalSubcode, message, errorCode = ctx.sidecarErrorCode) {
  const normalizedStatus = String(status || '').trim().toLowerCase() || 'runtime_error';
  const normalizedSubcode = String(terminalSubcode || '').trim().toLowerCase();
  const defaultMessage = normalizedStatus === 'timeout' && normalizedSubcode === 'turn'
    ? 'Jenny reached the local turn working-time limit before it finished.'
    : normalizedStatus === 'timeout' && normalizedSubcode === SIDECAR_TERMINAL_SUBCODES.APPROVAL_TIMEOUT
      ? 'No answer in time, so the reply stopped.'
      : `Turn settled with terminal status ${normalizedStatus}.`;
  const error = new Error(String(message || '').trim() || defaultMessage);
  error.category = ctx.sidecarErrorCategory || 'chat';
  error.status = normalizedStatus;
  if (errorCode) {
    error.error_code = errorCode;
    error.code = errorCode;
  }
  if (normalizedSubcode) error.terminal_subcode = normalizedSubcode;
  error.retryable = ctx.sidecarErrorRetryable !== false;
  return error;
}

function recordNoVisibleCompletionError(ctx) {
  const message = 'Model returned no visible assistant text. The model may have only produced reasoning without a response.';
  ctx.sidecarError = ctx.sidecarError || message;
  if (ctx.reasoningEntries.length && !ctx.sidecarErrorCode) {
    ctx.sidecarErrorCode = STREAM_ERROR_CODES.REASONING_ONLY;
    ctx.sidecarErrorRetryable = false;
    ctx.sidecarErrorCategory = 'managed_sidecar';
    ctx.sidecarErrorType = 'reasoning_only_completion';
    ctx.sidecarErrorMessage = message;
  }
  return message;
}

async function settleTerminalResult(ctx, result) {
  const {
    service, adapter, resolvedSessionId, streamId, turnId, turnLease,
    normalizedPreferences, exchangeTitle,
  } = ctx;
  ctx.settleUnfinishedToolRows('terminal_result');
  commitMidTurnCompactionSnapshot(ctx);
  if (ctx.visibleCompletionPromise) await ctx.visibleCompletionPromise;
  if (ctx.sidecarProtocolError) throw ctx.sidecarProtocolError;
  if (ctx.sidecarDoneTerminalError) {
    throw createTerminalResultError(
      ctx,
      ctx.sidecarDoneTerminalError.status,
      ctx.sidecarDoneTerminalError.terminalSubcode,
      ctx.sidecarDoneTerminalError.message
    );
  }
  const terminal = resolveTerminalRouting({
    status: result.status,
    terminalSubcode: result.terminal_subcode,
    visibleCompletionEmitted: ctx.visibleCompletionEmitted,
  });
  const toolObservations = Array.isArray(result.tool_observations) ? result.tool_observations : [];
  const terminalCause = [...toolObservations].reverse().find(
    (observation) => String(observation?.error_code || '').trim()
  );
  const terminalErrorCode = ctx.sidecarErrorCode
    || String(result.error_code || terminalCause?.error_code || '').trim();
  if (terminal.logOnlyLateFailure) {
    return { status: terminal.status, terminalSubcode: terminal.terminalSubcode, lateFailure: true };
  }
  storeMidTurnContextFallback(ctx);
  if (terminal.completed) {
    applyAuthoritativeTerminalText(ctx, result.response_text, result.completion_source, 'rpc_result');
    if (ctx.visibleCompletionEmitted) {
      return { status: terminal.status, coordinated: ctx.terminalCoordinatorHandled };
    }
    const finalized = await ctx.beginVisibleCompletionFinalization();
    if (ctx.sidecarProtocolError) throw ctx.sidecarProtocolError;
    if (!finalized) throw new Error(recordNoVisibleCompletionError(ctx));
    return { status: terminal.status, coordinated: ctx.terminalCoordinatorHandled };
  }
  if (terminal.denialSilent || isDeniedTerminalStatus(result.status)) {
    ctx.emitThinkingStatus('');
    if (!ctx.deniedTerminalHandled) {
      ctx.deniedTerminalHandled = true;
      if (supportsManagedTerminalCoordinator(ctx)) {
        await settleManagedFailureTerminal(ctx, {
          message: ctx.sidecarError || 'The request was denied.',
          ...(terminalErrorCode ? { error_code: terminalErrorCode } : {}),
          category: 'denied',
          status: 'denied',
          retryable: false,
        }, terminal);
        return { status: terminal.status, coordinated: ctx.terminalCoordinatorHandled };
      }
      settleDeniedTerminal({
        turnId,
        clearActiveTurn,
        adapter,
        streamId,
        sidecarError: ctx.sidecarError,
        sidecarErrorCode: terminalErrorCode,
        emitChatStream: ctx.emitChatStream,
        eventBase: ctx.eventBase,
      });
    }
    return { status: terminal.status, coordinated: ctx.terminalCoordinatorHandled };
  }
  if (terminal.settleQuestionBatch) {
    const normalizedBatch = normalizePendingQuestionBatch(ctx.questionBatch);
    if (!normalizedBatch || !hasValidInteractiveQuestionCount(normalizedBatch)) {
      throw createTerminalResultError(
        ctx,
        terminal.status,
        terminal.terminalSubcode,
        ctx.sidecarError || `${INTERACTIVE_ERROR_CODES.INVALID_BATCH_PAYLOAD} Interactive protocol error: invalid question batch payload.`
      );
    }
    if (supportsManagedTerminalCoordinator(ctx) && !ctx.visibleCompletionEmitted) {
      const settled = await settleManagedQuestionBatch(ctx, normalizedBatch);
      ctx.questionBatch = settled.questionBatch;
      return { status: terminal.status, questionBatch: ctx.questionBatch, coordinated: settled.handled === true };
    }
    ctx.questionBatch = !ctx.visibleCompletionEmitted && turnLease
      && typeof service.sessionTurnActors?.attachContinuationToken === 'function'
      ? service.sessionTurnActors.attachContinuationToken(turnLease, normalizedBatch)
      : normalizedBatch;
    const questionBatchAdapter = ctx.visibleCompletionEmitted
      ? createManagedSessionLifecycleAdapter(service, resolvedSessionId)
      : adapter;
    await settleQuestionBatch(questionBatchAdapter, {
      messageId: `question_batch_${streamId}`,
      content: buildInteractiveQuestionBatchVisibleText(ctx.questionBatch),
      questionBatch: ctx.questionBatch,
      model: ctx.model,
      requestId: turnId,
      streamId,
      normalizedPreferences,
      exchangeTitle,
    });
    return { status: terminal.status, questionBatch: ctx.questionBatch };
  }
  throw createTerminalResultError(
    ctx,
    terminal.status,
    terminal.terminalSubcode,
    ctx.sidecarError || (
      String(result.status || '').trim().toLowerCase() === 'awaiting_approval'
        ? 'The turn stopped while another tool approval was pending.'
        : ''
    ),
    terminalErrorCode
  );
}

module.exports = {
  createTerminalResultError,
  recordNoVisibleCompletionError,
  settleManagedAssistantCompletion,
  settleManagedFailureTerminal,
  settleManagedQuestionBatch,
  settleTerminalResult,
  supportsManagedTerminalCoordinator,
};
