/* services/backend/backend-service-chat-methods.js - BackendService methods for chat turns (start/regenerate/cancel, approvals, user questions, compaction and handoff).
 *
 * Installed on BackendService.prototype via installPrototypeMethods so the class
 * surface (and test stubs on prototypes or instances) stays unchanged.
 */
const { bindServiceDelegates } = require('../shared/install-prototype-methods');
const chatStream = require('./backend-chat-stream');
const parkedApprovals = require('./parked-approval-service');
const { generateHandoffNote } = require('./backend-handoff');
const { startManagedSidecarChatStream } = require('./managed-sidecar-chat');
const { discardUnsavedReply, retryUnsavedReply } = require('./backend-terminal-repair-actions');
const {
  assertChatTurnAdmissible, assertLinkedFirstTurnAdmissible, assertRegenerateAnchorAdmissible,
} = require('./chat-turn-admission');
const { startLocalEngineChatStream: _startLocalEngineChatStream } = require('./local-engine-requests');
const { CANCEL_REASON_USER, normalizeCancelReason } = require('./chat-stream-terminal-utils');
const { normalizeMessageAuthor } = require('./message-author');
const { getManagedActiveTurnState } = require('./backend-active-turn-state');

const chatMethods = {
  ...bindServiceDelegates({
    _resolveModel: chatStream.resolveModel,
    retryUnsavedReply,
    discardUnsavedReply,
    getActiveTurnState: getManagedActiveTurnState,
    compactContextNow: chatStream.compactContextNow,
    generateHandoffNote,
    _startManagedSidecarChatStream: startManagedSidecarChatStream,
  }, { async: true }),

  ...bindServiceDelegates({
    approveToolCall: chatStream.approveToolCall,
    denyToolCall: chatStream.denyToolCall,
    parkToolApproval: parkedApprovals.parkToolApproval,
    parkWaitingApprovals: parkedApprovals.parkWaitingCardsForStream,
    listParkedApprovals: parkedApprovals.listParkedApprovals,
    answerParkedApproval: parkedApprovals.answerParkedApproval,
    hasPendingUserQuestions: chatStream.hasPendingUserQuestions,
    answerUserQuestions: chatStream.answerUserQuestions,
    declineUserQuestions: chatStream.declineUserQuestions,
  }),

  async startChatStream(payload, options = {}) {
    const {
      sessionId, prompt, visiblePrompt, traceId, preferredModel, reasoningEffort,
      attachments, interactiveResponse, interactiveRoundCount, planMode,
      contextPreferences, activeFileContext, mentionContents, toolPreferences,
      approvalMode, debugOptions, clientTiming, skillInvocation, imagePromptPin,
      boardId, editedMessageId, failureRetry,
    } = payload || {};
    // Runtime admission owns routed GPU/provider checks when composed. Minimal
    // embedded hosts retain the legacy entry check.
    if (!this.sessionRuntime) assertChatTurnAdmissible(this, sessionId);
    assertLinkedFirstTurnAdmissible(this, sessionId);
    // Trusted option only (a team host's redo): whose turn this is. No IPC handler passes one, and a payload's own is ignored.
    const author = normalizeMessageAuthor(options.author);
    return _startLocalEngineChatStream(this, {
      sessionId, prompt, visiblePrompt, traceId, preferredModel, reasoningEffort,
      attachments, interactiveResponse, interactiveRoundCount, planMode,
      contextPreferences, activeFileContext, mentionContents, toolPreferences,
      approvalMode, debugOptions, clientTiming, skillInvocation, imagePromptPin,
      boardId, editedMessageId, failureRetry, ...(author ? { author } : {}),
    }, options);
  },

  async editAndRegenerate(payload = {}, { author, remoteDevice } = {}) {
    const sessionId = String(payload.sessionId || '').trim();
    const editedMessageId = String(payload.editedMessageId || '').trim();
    const failureRetry = payload.failureRetry === true;
    if (!sessionId || !editedMessageId) {
      throw new TypeError('Edit-and-regenerate requires sessionId and editedMessageId.');
    }
    assertRegenerateAnchorAdmissible(this, sessionId, editedMessageId);
    return this.startChatStream({ ...payload, sessionId, editedMessageId, failureRetry }, { ...(author ? { author } : {}), ...(remoteDevice === true ? { remoteDevice } : {}) });
  },

  cancelChatStream(streamId, reason) {
    return chatStream.cancelChatStream(this, streamId, normalizeCancelReason(reason, CANCEL_REASON_USER));
  },

  // Row 136 "Finish this first": the chat whose task goes first on the model.
  firstChatSession({ action, sessionId } = {}) {
    const lanes = this.sessionRuntime?.lanes;
    if (typeof lanes?.firstSession !== 'function') return { status: 'unavailable', first: null };
    let outcome = { status: 'ok' };
    try {
      if (action === 'set') outcome = lanes.setFirstSession(sessionId, { setBy: 'user' });
      else if (action === 'clear') lanes.clearFirstSession(sessionId || null);
    } catch (_error) {
      outcome = { status: 'rejected', reason: 'session_invalid' };
    }
    const first = lanes.firstSession();
    return {
      status: outcome.status,
      ...(outcome.reason ? { reason: outcome.reason } : {}),
      first: first ? { sessionId: first.session_id, setBy: first.set_by } : null,
    };
  },
};

module.exports = { chatMethods };
