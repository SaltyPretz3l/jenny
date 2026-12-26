'use strict';

const { assertRuntimeContinuationProtocol, supportsRuntimeContinuationProtocol } = require('../session-runtime/inference-protocol');
const { createManagedContinuationBoundary } = require('./runtime-continuation-managed');
const { captureRuntimeContinuationHistory } = require('./runtime-continuation-history');
const { applyCompactionSnapshotToHistory } = require('./session-compaction-snapshot');
const { turnProtocolClient } = require('./turn-stack-slot');
const { prepareResumedHistory, resolveTurnAttachmentBudget } = require('./managed-sidecar-chat-helpers');

// `speakers`: the host's names for the conversation's project (team-speakers.js), or null.
function prepareManagedCheckpointHistory(service, runtimeContinuation, { speakers = null, sessionSummary = null, turnService = service } = {}) {
  const hydration = runtimeContinuation?.resumeHydration;
  if (!hydration) return null;
  const view = hydration.historyView();
  const compactedHistory = view.compactionSnapshot
    ? applyCompactionSnapshotToHistory(view.compactionSnapshot, view.canonicalHistoryMessages)
    : { applied: false, messages: view.canonicalHistoryMessages };
  if (view.compactionSnapshot && !compactedHistory.applied) throw new Error('runtime_resume_compaction_unavailable');
  return { ...view, compactedHistory,
    preparedMessages: hydration.buildMessages({ hydrateHistory: messages => prepareResumedHistory(service, { messages }), speakers,
      attachmentBudget: resolveTurnAttachmentBudget(turnService, sessionSummary) }) };
}

// Negotiated after sidecar readiness and before dispatch. Legacy initial sends
// retain their existing behavior; a checkpoint resume never falls back to a new
// generation when the paired receiver cannot consume its saved tool batch.
function createManagedContinuationSend({ service, runtimeContinuation, gateway, collector, executionAuthority,
  canonicalSessionMessages, narrowedHistory, compactedHistory, sessionSummary, traceId, controller,
  turnService = service } = {}) {
  if (!runtimeContinuation) return null;
  const protocolClient = () => turnProtocolClient(service, turnService);
  if (!supportsRuntimeContinuationProtocol(protocolClient())) {
    if (runtimeContinuation.resumeHydration) assertRuntimeContinuationProtocol(protocolClient());
    return null;
  }
  if (collector?.canonicalPrimary !== true || gateway?.enableContinuation?.() !== true) {
    throw new Error('runtime_continuation_canonical_protocol_required');
  }
  const assertProtocol = () => assertRuntimeContinuationProtocol(protocolClient());
  const fields = { continuation_context: runtimeContinuation.context };
  if (runtimeContinuation.resumeHydration) {
    fields.runtime_continuation_resume = runtimeContinuation.resumeHydration.buildResumeFields({
      work: runtimeContinuation.getCurrentWork(), context: runtimeContinuation.context,
    });
    // The resumed attempt has a new authority binding, so the answer is recorded on it too.
    const grant = service.approvedCallGrants?.take(fields.runtime_continuation_resume.checkpoint_ref.checkpoint_id);
    if (grant && service.sessionExecutionAuthority.noteApproved(executionAuthority, {
      operationId: grant.call.call_id, toolName: grant.call.tool_id, arguments: grant.input })) {
      fields.runtime_continuation_resume.approved_call = grant.call;
    }
  }
  function bindFrame(frameFit) {
    if (frameFit.outcome.fitsBudget !== true || (runtimeContinuation.resumeHydration
      && frameFit.outcome.historyScopeFallback !== null)) throw new Error('runtime_continuation_frame_unavailable');
    const historySelector = runtimeContinuation.resumeHydration?.historyView().historySelector
      || captureRuntimeContinuationHistory({ canonicalSessionMessages, narrowedHistory,
        compactedHistory, sessionSummary, frameOutcome: frameFit.outcome });
    const boundary = createManagedContinuationBoundary({ ...runtimeContinuation, assertProtocol, gateway,
      collector, historySelector, traceId, signal: controller?.signal, dependencyRuntime: service.sessionRuntime,
      approvedCallGrants: service.approvedCallGrants,
      onPublicationFailure: details => service._emitServiceLog?.('WARN', 'session_runtime.continuation_publication_failed', {
        ...details, sessionId: collector.sessionId, streamId: runtimeContinuation.context.source_attempt.stream_id,
      }) });
    if (controller) controller._runtimeDecisionControl = boundary.decisionControl;
    return boundary;
  }
  return Object.freeze({ fields, bindFrame, assertProtocol });
}

module.exports = { prepareManagedCheckpointHistory, createManagedContinuationSend };
