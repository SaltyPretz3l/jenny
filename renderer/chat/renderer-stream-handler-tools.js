(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('../../shared/renderer-turn-normalization-utils'),
      require('./renderer-stream-text-cursor'),
      require('./renderer-stream-handler-reducer-wiring')
    );
    return;
  }
  root.rendererStreamHandlerTools = factory(
    root.rendererTurnNormalizationUtils || {},
    root.rendererStreamTextCursor || {},
    root.rendererStreamHandlerReducerWiring || {}
  );
})(typeof globalThis !== 'undefined' ? globalThis : this, function (turnNormalizationUtils, streamTextCursor, segmentIdentityUtils) {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const {
    extractToolCallId,
    normalizeGeneratedArtifact,
    normalizeTrustedAttachmentRefs,
  } = turnNormalizationUtils;
  const { beginSegment } = streamTextCursor;

  // One live turn per session (session turn actor): an approval filed under
  // another stream of this session can no longer be answered. A runtime pause
  // suspends it main-side, and Resume re-offers the same call id under a new
  // approval id, so a leftover entry would answer with a dead id. Shared with
  // the live-events handler (a new stream supersedes the same way).
  function pruneSupersededApprovals(approvals, sessionId, liveStreamId) {
    const session = String(sessionId || '').trim();
    const live = String(liveStreamId || '').trim();
    if (!approvals?.entries || !session || !live) return 0;
    let pruned = 0;
    for (const [key, approval] of [...approvals.entries()]) {
      const streamId = String(approval?.streamId || '').trim();
      if (String(approval?.sessionId || '').trim() === session && streamId && streamId !== live) {
        approvals.delete(key);
        pruned += 1;
      }
    }
    return pruned;
  }

  const STRUCTURAL_RESULT_TOOL_NAMES = new Set([
    'ask_user',
    'bash',
    'run_command',
    'python_execute',
    'mermaid_generate',
    'monitor',
    // task_board results keep the full re-render path (the retired spawn strip is gone; the board itself refreshes on notifyMutation).
    'task_board',
    // The notes row (Open / Undo) likewise.
    'project_notes',
    // And the memory chip (Undo).
    'memory',
    // And the proposal cards (Commit / Test first / Run).
    'propose_git_action',
    'propose_command', 'propose_helper_merge',
    'propose_session',
    'complete_session_handoff',
    // And the next-step card (its buttons come from the result metadata).
    'suggest_next_step',
    'web_search', 'wiki_search', 'wiki_read',
    // And the review findings list (Fix / Show in diff).
    'report_findings',
  ]);

  // A result that ran without a refusal; any other approval state (denied,
  // timed_out, cancelled, a plan decision) re-renders the row.
  const PATCHABLE_RESULT_APPROVAL_STATES = new Set(['auto', 'approved', 'not_required']);

  function markUserQuestionsStale(sessionId, questionRef, options = {}) {
    const normalizedSessionId = String(sessionId || '').trim();
    const normalizedQuestionRef = String(questionRef || '').trim();
    const getSessionMessages = options.getSessionMessages || (() => []);
    const setSessionMessages = options.setSessionMessages || (() => {});
    if (!normalizedSessionId || !normalizedQuestionRef) return false;
    const messages = [...getSessionMessages(normalizedSessionId)];
    const index = messages.findIndex((message) => {
      const toolCall = message?.tool_call;
      return message?.kind === 'tool_use' && toolCall?.tool_name === 'ask_user'
        && toolCall?.status === 'pending_user_input'
        && String(toolCall?.question_ref || '').trim() === normalizedQuestionRef;
    });
    if (index < 0) return false;
    const staleState = { user_questions_result_kind: 'user_questions_stale', user_questions_stale: true };
    messages[index] = {
      ...messages[index],
      ...staleState,
      tool_call: { ...messages[index].tool_call, status: 'completed', ...staleState },
    };
    setSessionMessages(normalizedSessionId, messages, `session_${normalizedSessionId}`);
    return true;
  }

  function createStreamToolHandlers(options = {}) {
    const {
      state,
      appendClientLog = () => {},
      syncThinkingIndicatorMode = () => {},
      streamSegmentState,
      getSessionMessages = () => [],
      setSessionMessages = () => {},
      createNormalizedMessage = (_role, _content, extra = {}) => ({ ...extra }),
      releaseApprovalToastSessions = () => {},
      clearSessionComposerNotice = () => {},
      patchSessionSummary = () => {},
      queueSessionRender = () => {},
      scheduleLiveToolPatch = () => false,
      showApprovalToast = () => {},
      isCurrentSession = () => false,
      isRowModelEnabled = () => false,
      applyLiveTurnPayload = () => null,
      noteTimelineMessageCreated = () => false,
      invalidateProjectionStateForSession = () => 0,
      MESSAGE_STATUS = {},
      // Background Effects v3 S5 W1b: tool-start impulse, fired on every live
      // tool_use event whose status is 'running' (the same gate the
      // tool_executing reducer event uses).
      publishToolStartImpulse = () => {},
      // W2-1 live output tail: ephemeral DOM-patch callbacks — no row-model,
      // no session-store, no journaling. See renderer-stream-tool-live-tail.js.
      applyToolLiveOutputChunk = () => false,
      settleToolLiveOutput = () => {},
      // The session whose timeline the tail patches (pane 0 in split view).
      isToolLiveOutputSession = isCurrentSession,
      // A chat on screen in any pane shows its own Allow/Deny card: it is not a background chat.
      isVisibleChatSession = isCurrentSession,
    } = options;

    function normalizeApprovalId(payload, callId) {
      return String(payload && payload.approvalId || '').trim()
        || String(payload && payload.approval_id || '').trim()
        || String(callId || '').trim();
    }

    function resolvePayloadTurnId(payload) {
      return String(payload?.turnId || '').trim() || String(payload?.turn_id || '').trim();
    }

    function buildToolUseMessageId(payload, callId) {
      return String(payload && payload.toolUseMessageId || '').trim()
        || String(payload && payload.tool_use_message_id || '').trim()
        || (payload && payload.streamId ? `tool_use_${payload.streamId}_${callId}` : `tool_use_${callId}`);
    }

    function buildToolResultMessageId(payload, callId) {
      return String(payload && payload.toolResultMessageId || '').trim()
        || String(payload && payload.tool_result_message_id || '').trim()
        || (payload && payload.streamId ? `tool_result_${payload.streamId}_${callId}` : `tool_result_${callId}`);
    }

    function getToolMessageStreamId(message, kind) {
      if (kind === 'tool_use') {
        return String(message?.tool_call?.parent_stream_id || '').trim();
      }
      return String(message?.tool_result?.parent_stream_id || '').trim();
    }

    function getToolMessageCallId(message, kind) {
      if (kind === 'tool_use') {
        return String(message?.tool_call?.call_id || '').trim();
      }
      return String(message?.tool_result?.call_id || '').trim();
    }

    function findToolMessageIndex(messages, { kind, callId, streamId, preferredId = '' }) {
      const list = Array.isArray(messages) ? messages : [];
      const normalizedKind = String(kind || '').trim();
      const normalizedCallId = String(callId || '').trim();
      const normalizedStreamId = String(streamId || '').trim();
      const normalizedPreferredId = String(preferredId || '').trim();
      // Live tool messages sit at the tail of the session: scan from the end.
      if (normalizedPreferredId) {
        const exactIndex = list.findLastIndex((message) => String(message?.id || '').trim() === normalizedPreferredId);
        if (exactIndex !== -1) {
          return exactIndex;
        }
      }
      if (!normalizedKind || !normalizedCallId) {
        return -1;
      }
      for (let index = list.length - 1; index >= 0; index -= 1) {
        const message = list[index];
        if (String(message?.kind || '').trim() !== normalizedKind) {
          continue;
        }
        const candidateCallId = getToolMessageCallId(message, normalizedKind);
        if (candidateCallId !== normalizedCallId) {
          continue;
        }
        const candidateStreamId = getToolMessageStreamId(message, normalizedKind);
        if (normalizedStreamId && candidateStreamId !== normalizedStreamId) {
          continue;
        }
        return index;
      }
      return -1;
    }

    function hasStructuralToolResultPayload(payload, fallbackToolName = '') {
      const metadata = payload && payload.metadata && typeof payload.metadata === 'object' && !Array.isArray(payload.metadata)
        ? payload.metadata
        : {};
      const toolName = String(payload?.toolName || payload?.tool_name || fallbackToolName).trim().toLowerCase();
      const approvalState = String(payload?.approvalState ?? payload?.approval_state ?? '').trim().toLowerCase();
      // A failed, refused or timed-out result gains its failure line, error
      // chip, retry and Error section only through a render.
      if (payload?.isError === true || payload?.is_error === true
        || (approvalState && !PATCHABLE_RESULT_APPROVAL_STATES.has(approvalState))) {
        return true;
      }
      return (
        Array.isArray(payload?.generatedArtifacts) && payload.generatedArtifacts.length > 0
      ) || (
        Array.isArray(payload?.generated_artifacts) && payload.generated_artifacts.length > 0
      ) || Boolean(
        STRUCTURAL_RESULT_TOOL_NAMES.has(toolName)
        || metadata.diff
        || (Array.isArray(metadata.diffs) && metadata.diffs.length > 0)
        || metadata.monitor
        // A subagent report swaps the row's live summary for the terminal one.
        || metadata.subagent_batch_report
        || metadata.subagent_report
        || (Array.isArray(metadata.generated_artifacts) && metadata.generated_artifacts.length > 0)
        || (Array.isArray(metadata.generatedArtifacts) && metadata.generatedArtifacts.length > 0)
        || metadata.stdout !== undefined
        || metadata.stderr !== undefined
        || metadata.exitCode != null
        || metadata.exit_code != null
        || metadata.timedOut
        || metadata.timed_out
        || metadata.killed
      );
    }

    // Tool, approval and question events queue no `sessions` render: they
    // change no summary field a sidebar row renders from (title, preview,
    // time, unread, outbox), only a runtime dot, which the runtime chrome pass
    // queueSessionRender adds repaints (and patches collapsed chips with).
    function queueToolSessionRender(payload, eventType, flags, options = {}) {
      let livePatchAccepted = false;
      if (options.allowLivePatch !== false) {
        try { livePatchAccepted = scheduleLiveToolPatch(payload, { eventType }) === true; } catch (_error) { /* patch is best-effort */ }
      }
      queueSessionRender(payload.sessionId, {
        ...flags,
        messages: livePatchAccepted ? false : flags.messages === true,
      });
      return livePatchAccepted;
    }

    function finishAssistantSegment(payload) {
      const segState = streamSegmentState.get(payload.streamId);
      if (!segState) return;
      const pendingId = state.pendingStreams.get(payload.streamId);
      const pendingMessages = [...getSessionMessages(payload.sessionId)];
      const pendingIndex = pendingId ? pendingMessages.findIndex((message) => message.id === pendingId) : -1;
      const pendingMessage = pendingMessages[pendingIndex];
      const hasContent = Boolean(String(pendingMessage?.content || '').trim());
      const entries = Array.isArray(pendingMessage?.reasoning?.entries) ? pendingMessage.reasoning.entries : [];
      const hasReasoning = entries.some((entry) => String(entry?.text || '').trim());
      const consumesSegment = hasContent || hasReasoning;
      if (pendingIndex !== -1) {
        if (hasContent || (isRowModelEnabled(payload.sessionId) && hasReasoning)) {
          pendingMessages[pendingIndex] = { ...pendingMessage, status: MESSAGE_STATUS.COMPLETE, finalizedAt: new Date().toISOString() };
        } else {
          pendingMessages.splice(pendingIndex, 1);
        }
        setSessionMessages(payload.sessionId, pendingMessages, `session_${payload.sessionId}`);
      }
      state.pendingStreams.delete(payload.streamId);
      state.streamDeltaKindByStream?.delete(String(payload.streamId || '').trim());
      const rawNextId = payload.next_assistant_message_id ?? payload.nextAssistantMessageId;
      const identity = segmentIdentityUtils.resolveAssistantSegmentIdentity?.(payload.streamId, rawNextId);
      if (rawNextId != null && !identity && !segState.invalidAssistantIdentityReported) {
        segState.invalidAssistantIdentityReported = true;
        appendClientLog('WARN', 'stream.assistant_segment_identity_invalid', { boundary: 'tool' });
      }
      segState.segmentIndex = identity ? identity.segmentIndex : (Number(segState.segmentIndex) || 0) + (consumesSegment ? 1 : 0);
      segState.authoritativeAssistantMessageId = identity?.messageId || '';
      segState.authoritativeAssistantSegmentIndex = identity ? identity.segmentIndex : null;
      // Keep the aggregate cursor boundary even when no persisted segment was consumed.
      beginSegment(segState);
    }

    async function handleToolUse(payload) {
      syncThinkingIndicatorMode(payload.sessionId, 'tool-use');
      const callId = extractToolCallId(payload);
      const logicalTurnId = resolvePayloadTurnId(payload);
      const approvalId = normalizeApprovalId(payload, callId);
      const toolUseMessageId = buildToolUseMessageId(payload, callId);
      const policyScope = String(payload.policyScope || payload.policy_scope || '').trim();
      const policyConsequence = String(payload.policyConsequence || payload.policy_consequence || '').trim();
      const reason = String(payload.reason || '').trim();
      const oneOffOnly = payload.oneOffOnly === true || payload.one_off_only === true;
      applyLiveTurnPayload(payload, {
        primaryToolMessageId: toolUseMessageId,
      });
      const streamTools = state.toolCallsByStream.get(payload.streamId) || [];
      const existingToolEntry = streamTools.find((tool) => tool.callId === callId);
      const boundaryAccepted = existingToolEntry?.segmentBoundaryApplied !== true
        && String(payload.status || 'running') !== 'pending_approval';
      if (boundaryAccepted) finishAssistantSegment(payload);
      const summary = String(payload.summary || '');
      const status = String(payload.status || 'running');
      if (status === 'running') {
        publishToolStartImpulse({ sessionId: payload.sessionId, streamId: payload.streamId, timeStamp: payload.timeStamp });
      }
      const input = payload.input && typeof payload.input === 'object' ? payload.input : {};
      if (existingToolEntry) {
        existingToolEntry.toolName = String(payload.toolName || existingToolEntry.toolName || '');
        existingToolEntry.status = status;
        existingToolEntry.input = Object.keys(input).length > 0 ? input : existingToolEntry.input;
        existingToolEntry.summary = summary || existingToolEntry.summary;
        if (boundaryAccepted) existingToolEntry.segmentBoundaryApplied = true;
      } else {
        streamTools.push({ callId, toolName: String(payload.toolName || ''), status, input, summary, segmentBoundaryApplied: boundaryAccepted });
      }
      state.toolCallsByStream.set(payload.streamId, streamTools);
      const activeMessages = [...getSessionMessages(payload.sessionId)];
      const toolUseIndex = findToolMessageIndex(activeMessages, {
        kind: 'tool_use',
        callId,
        streamId: payload.streamId,
        preferredId: toolUseMessageId,
      });
      let createdToolUseMessage = null;
      if (toolUseIndex !== -1) {
        const currentToolCall = activeMessages[toolUseIndex].tool_call || {};
        const nextInput = Object.keys(input).length > 0
          ? input
          : (
            currentToolCall.input
            && typeof currentToolCall.input === 'object'
            ? currentToolCall.input
            : {}
          );
        activeMessages[toolUseIndex] = {
          ...activeMessages[toolUseIndex],
          ...(logicalTurnId ? { turn_id: logicalTurnId } : {}),
          content: summary || activeMessages[toolUseIndex].content,
          tool_call: {
            ...currentToolCall,
            call_id: callId,
            approval_id: String(payload.approvalId || payload.approval_id || currentToolCall.approval_id || '').trim(),
            ...(policyScope ? { policy_scope: policyScope } : {}),
            ...(policyConsequence ? { policy_consequence: policyConsequence } : {}),
            ...(reason ? { reason } : {}),
            ...(oneOffOnly ? { one_off_only: true } : {}),
            tool_name: String(payload.toolName || currentToolCall.tool_name || ''),
            input: nextInput,
            input_json: JSON.stringify(nextInput),
            summary: summary || String(currentToolCall.summary || ''),
            status,
            parent_stream_id: payload.streamId,
          },
        };
      } else {
        const toolUseMessage = createNormalizedMessage('assistant', summary, {
          id: toolUseMessageId,
          kind: 'tool_use',
          ...(logicalTurnId ? { turn_id: logicalTurnId } : {}),
          tool_call: {
            call_id: callId,
            approval_id: String(payload.approvalId || payload.approval_id || '').trim(),
            ...(policyScope ? { policy_scope: policyScope } : {}),
            ...(policyConsequence ? { policy_consequence: policyConsequence } : {}),
            ...(reason ? { reason } : {}),
            ...(oneOffOnly ? { one_off_only: true } : {}),
            tool_name: String(payload.toolName || ''),
            input,
            input_json: JSON.stringify(input),
            summary,
            status,
            parent_stream_id: payload.streamId,
          },
          status: MESSAGE_STATUS.COMPLETE,
          finalizedAt: new Date().toISOString(),
        });
        createdToolUseMessage = toolUseMessage;
        activeMessages.push(toolUseMessage);
      }
      setSessionMessages(payload.sessionId, activeMessages, `session_${payload.sessionId}`);
      if (createdToolUseMessage) {
        try {
          noteTimelineMessageCreated({
            sessionId: payload.sessionId,
            messageId: createdToolUseMessage.id,
            role: createdToolUseMessage.role,
            kind: createdToolUseMessage.kind,
            visible: true,
          });
        } catch (_error) { /* best-effort */ }
      }
      if (status !== 'pending_approval') {
        state.pendingToolApprovals.delete(approvalId);
        state.pendingToolApprovals.delete(callId);
        releaseApprovalToastSessions([payload.sessionId]);
      }
      queueToolSessionRender(payload, 'tool_use', {
        messages: true,
        composerStatus: true,
        composer: true,
        header: true,
      }, {
        allowLivePatch: !createdToolUseMessage,
      });
      return { buffered: false, terminal: false };
    }

    // Main suspended this approval for a runtime pause: the waiter is gone, but
    // the persisted tool row stays pending for the checkpoint, so only the live
    // approval entry and its toast leave.
    function withdrawApproval(payload) {
      state.pendingToolApprovals.delete(normalizeApprovalId(payload, extractToolCallId(payload)));
      releaseApprovalToastSessions([payload.sessionId]);
      queueToolSessionRender(payload, 'tool_approval_withdrawn', {
        header: true,
        composerStatus: true,
      }, { allowLivePatch: false });
      return { buffered: false, terminal: false };
    }

    async function handleApprovalNeeded(payload) {
      if (payload.type === 'tool_approval_withdrawn') return withdrawApproval(payload);
      const callId = extractToolCallId(payload);
      const logicalTurnId = resolvePayloadTurnId(payload);
      const approvalId = normalizeApprovalId(payload, callId);
      const toolUseMessageId = buildToolUseMessageId(payload, callId);
      const policyScope = String(payload.policyScope || payload.policy_scope || '').trim();
      const policyConsequence = String(payload.policyConsequence || payload.policy_consequence || '').trim();
      const reason = String(payload.reason || '').trim();
      const oneOffOnly = payload.oneOffOnly === true || payload.one_off_only === true;
      applyLiveTurnPayload(payload, {
        primaryToolMessageId: toolUseMessageId,
      });
      if (pruneSupersededApprovals(state.pendingToolApprovals, payload.sessionId, payload.streamId) > 0) {
        releaseApprovalToastSessions([payload.sessionId]);
      }
      state.pendingToolApprovals.set(approvalId, {
        approvalId,
        callId,
        toolName: String(payload.toolName || ''),
        input: payload.input,
        streamId: payload.streamId,
        sessionId: payload.sessionId,
        summary: String(payload.summary || ''),
        policyScope,
        policyConsequence,
        oneOffOnly,
        ...(reason ? { reason } : {}),
        ...(payload.session_stop_approval && typeof payload.session_stop_approval === 'object'
          ? { sessionStopApproval: payload.session_stop_approval } : {}),
        ...(payload.settings_change_approval && typeof payload.settings_change_approval === 'object'
          ? { settingsChangeApproval: payload.settings_change_approval } : {}),
        ...(payload.schedule_change_approval && typeof payload.schedule_change_approval === 'object'
          ? { scheduleChangeApproval: payload.schedule_change_approval } : {}),
        // Only the live request (or, on a reopen, the backend's live waiter) carries the exact
        // command/write presentation; the card reads it from here (resolveApprovalCardState).
        ...(payload.exact_approval && typeof payload.exact_approval === 'object' && !Array.isArray(payload.exact_approval)
          ? { exactApproval: payload.exact_approval } : {}),
        // Likewise what a command card's Always allow covers (row 103).
        ...(payload.alwaysAllowScope && typeof payload.alwaysAllowScope === 'object' && !Array.isArray(payload.alwaysAllowScope)
          ? { alwaysAllowScope: payload.alwaysAllowScope } : {}),
        ...(payload.rememberOffer === 'linked_children' ? { rememberOffer: 'linked_children' } : {}), // row 87 C1
        // The same step's later edits this card may allow with its own (row 166 D10): live only, like the exact text.
        ...(payload.round_approval && typeof payload.round_approval === 'object' && !Array.isArray(payload.round_approval)
          ? { roundApproval: payload.round_approval } : {}),
      });
      const activeMessages = [...getSessionMessages(payload.sessionId)];
      const toolUseIndex = findToolMessageIndex(activeMessages, {
        kind: 'tool_use',
        callId,
        streamId: payload.streamId,
        preferredId: toolUseMessageId,
      });
      if (toolUseIndex !== -1) {
        activeMessages[toolUseIndex] = {
          ...activeMessages[toolUseIndex],
          ...(logicalTurnId ? { turn_id: logicalTurnId } : {}),
          tool_call: {
            ...activeMessages[toolUseIndex].tool_call,
            status: 'pending_approval',
            ...(policyScope ? { policy_scope: policyScope } : {}),
            ...(policyConsequence ? { policy_consequence: policyConsequence } : {}),
            ...(reason ? { reason } : {}),
            ...(oneOffOnly ? { one_off_only: true } : {}),
          },
        };
      } else {
        // The approval event can win the race against the tool_use commit
        // (consecutive stream events with no render between them). Without a
        // message carrying pending_approval the structure signature never
        // changes, the queued render is a cache-hit no-op, and the Allow/Deny
        // block never surfaces — create the tool_use message here instead of
        // silently skipping.
        const approvalInput = payload.input && typeof payload.input === 'object' ? payload.input : {};
        const approvalSummary = String(payload.summary || '');
        activeMessages.push(createNormalizedMessage('assistant', approvalSummary, {
          id: toolUseMessageId,
          kind: 'tool_use',
          ...(logicalTurnId ? { turn_id: logicalTurnId } : {}),
          tool_call: {
            call_id: callId,
            approval_id: approvalId,
            tool_name: String(payload.toolName || ''),
            input: approvalInput,
            input_json: JSON.stringify(approvalInput),
            summary: approvalSummary,
            ...(policyScope ? { policy_scope: policyScope } : {}),
            ...(policyConsequence ? { policy_consequence: policyConsequence } : {}),
            ...(reason ? { reason } : {}),
            ...(oneOffOnly ? { one_off_only: true } : {}),
            status: 'pending_approval',
            parent_stream_id: payload.streamId,
          },
          status: MESSAGE_STATUS.COMPLETE,
          finalizedAt: new Date().toISOString(),
        }));
      }
      if (payload.planDocument && typeof payload.planDocument === 'object') {
        const planDocument = {
          ...payload.planDocument,
          approval_id: approvalId,
          tool_call_id: callId,
          state: 'pending',
          parent_stream_id: payload.streamId,
        };
        const planMessageId = `plan_document_${String(planDocument.plan_id || callId)}`;
        const existingPlanIndex = activeMessages.findIndex((message) => message.id === planMessageId);
        const planMessage = createNormalizedMessage('assistant', String(planDocument.title || jt('chat.planDocument.defaultTitle', 'Implementation plan')), {
          id: planMessageId,
          kind: 'plan_document',
          ...(logicalTurnId ? { turn_id: logicalTurnId } : {}),
          plan_document: planDocument,
          status: MESSAGE_STATUS.COMPLETE,
          // Rebuilds must not slide a divider-eligible node's timeline position.
          ...(existingPlanIndex >= 0 && activeMessages[existingPlanIndex].timestamp
            ? { timestamp: activeMessages[existingPlanIndex].timestamp }
            : {}),
          finalizedAt: new Date().toISOString(),
        });
        if (existingPlanIndex >= 0) activeMessages[existingPlanIndex] = planMessage;
        else activeMessages.push(planMessage);
      }
      // One store write for the tool row and its plan document.
      setSessionMessages(payload.sessionId, activeMessages, `session_${payload.sessionId}`);
      if (!isCurrentSession(payload.sessionId) && !isVisibleChatSession(payload.sessionId)) {
        showApprovalToast(payload.sessionId);
      }
      // A pending tool_use can already have projected an approval-shaped row
      // before the explicit approval record becomes renderer authority. The
      // row fingerprint then stays unchanged even though its controls must be
      // rebuilt. Persist a full-render invalidation before queuing so a dropped
      // or coalesced frame self-heals on the next render.
      invalidateProjectionStateForSession(payload.sessionId);
      queueToolSessionRender(payload, 'tool_approval_needed', {
        messages: true,
        composerStatus: true,
        composer: true,
        header: true,
      }, {
        allowLivePatch: false,
      });
      return { buffered: false, terminal: false };
    }

    // Main suspended these questions for a runtime pause: the waiter is gone, but
    // the tool row stays pending for the checkpoint, so only the chat's "Input
    // needed" attention for that exact question ref leaves (Resume re-offers
    // the questions under a new ref on a new stream).
    function withdrawUserQuestions(payload) {
      const callId = extractToolCallId(payload);
      const questionRef = String(payload.questionRef || payload.question_ref || '').trim();
      const messages = [...getSessionMessages(payload.sessionId)];
      const index = questionRef ? messages.findIndex((message) => message?.kind === 'tool_use'
        && message.tool_call?.status === 'pending_user_input' && message.tool_call.call_id === callId
        && String(message.tool_call.question_ref || '').trim() === questionRef) : -1;
      if (index === -1) return { buffered: false, terminal: false };
      messages[index] = { ...messages[index], tool_call: { ...messages[index].tool_call, user_questions_withdrawn: true } };
      setSessionMessages(payload.sessionId, messages, `session_${payload.sessionId}`);
      queueToolSessionRender(payload, 'user_questions_withdrawn', {
        header: true,
        composerStatus: true,
      }, { allowLivePatch: false });
      return { buffered: false, terminal: false };
    }

    async function handleUserQuestionsRequested(payload) {
      if (payload.type === 'user_questions_withdrawn') return withdrawUserQuestions(payload);
      const callId = extractToolCallId(payload);
      const logicalTurnId = resolvePayloadTurnId(payload);
      const toolUseMessageId = buildToolUseMessageId(payload, callId);
      const questionRef = String(payload.questionRef || payload.question_ref || '').trim();
      const questions = Array.isArray(payload.questions)
        ? payload.questions.map((question) => ({
            ...(question && typeof question === 'object' && !Array.isArray(question) ? question : {}),
            ...(Array.isArray(question?.options) ? { options: [...question.options] } : {}),
          }))
        : [];
      applyLiveTurnPayload(payload, { primaryToolMessageId: toolUseMessageId });
      const activeMessages = [...getSessionMessages(payload.sessionId)];
      const toolUseIndex = findToolMessageIndex(activeMessages, {
        kind: 'tool_use', callId, streamId: payload.streamId, preferredId: toolUseMessageId,
      });
      if (toolUseIndex !== -1) {
        // A fresh offer is answerable again, even on a row a pause withdrew.
        const { user_questions_withdrawn: _withdrawn, ...toolCall } = activeMessages[toolUseIndex].tool_call || {};
        activeMessages[toolUseIndex] = {
          ...activeMessages[toolUseIndex],
          ...(logicalTurnId ? { turn_id: logicalTurnId } : {}),
          tool_call: {
            ...toolCall,
            status: 'pending_user_input',
            user_questions: questions,
            question_ref: questionRef,
          },
        };
      } else {
        // The question request can win the race against the tool_use commit
        // (consecutive stream events with no render between them). Without a
        // message carrying pending_user_input the structure signature never
        // changes, the queued render is a cache-hit no-op, and the question
        // card never surfaces, so create the tool_use message here.
        const input = payload.input && typeof payload.input === 'object' && !Array.isArray(payload.input)
          ? payload.input : { questions };
        const summary = String(payload.summary || '');
        activeMessages.push(createNormalizedMessage('assistant', summary, {
          id: toolUseMessageId,
          kind: 'tool_use',
          ...(logicalTurnId ? { turn_id: logicalTurnId } : {}),
          tool_call: {
            call_id: callId,
            tool_name: String(payload.toolName || 'ask_user'),
            input,
            input_json: JSON.stringify(input),
            summary,
            status: 'pending_user_input',
            user_questions: questions,
            question_ref: questionRef,
            parent_stream_id: payload.streamId,
          },
          status: MESSAGE_STATUS.COMPLETE,
          finalizedAt: new Date().toISOString(),
        }));
      }
      setSessionMessages(payload.sessionId, activeMessages, `session_${payload.sessionId}`);
      invalidateProjectionStateForSession(payload.sessionId);
      queueToolSessionRender(payload, 'user_questions_requested', {
        messages: true,
        composerStatus: true,
        composer: true,
        header: true,
      }, { allowLivePatch: false });
      return { buffered: false, terminal: false };
    }

    async function handleToolOutputChunk(payload) {
      // W2-1: live tail for the running tool row. Only the visible session's
      // DOM is patched; chunks for other sessions are simply dropped — the
      // final tool_result carries the authoritative output everywhere.
      if (!isToolLiveOutputSession(payload.sessionId)) {
        return { buffered: false, terminal: false };
      }
      try {
        applyToolLiveOutputChunk(payload);
      } catch (_error) {
        // A broken tail must never disturb the stream pipeline.
      }
      return { buffered: false, terminal: false };
    }

    async function handleToolResult(payload) {
      const callId = extractToolCallId(payload);
      const logicalTurnId = resolvePayloadTurnId(payload);
      const approvalId = normalizeApprovalId(payload, callId);
      try {
        // W2-1: the settled row owns its Output panel — remove the live tail.
        settleToolLiveOutput({ sessionId: payload.sessionId, streamId: payload.streamId, callId });
      } catch (_error) { /* ephemeral UI only */ }
      const toolUseMessageId = buildToolUseMessageId(payload, callId);
      const toolResultMessageId = buildToolResultMessageId(payload, callId);
      applyLiveTurnPayload(payload, {
        primaryToolMessageId: toolUseMessageId,
        toolResultMessageId,
      });
      state.pendingToolApprovals.delete(approvalId);
      state.pendingToolApprovals.delete(callId);
      releaseApprovalToastSessions([payload.sessionId]);
      const streamTools = state.toolCallsByStream.get(payload.streamId) || [];
      const input = payload.input && typeof payload.input === 'object' ? payload.input : {};
      const toolEntry = streamTools.find((tool) => tool.callId === callId);
      const fallbackToolName = String(toolEntry?.toolName || '').trim();
      if (toolEntry) {
        toolEntry.status = payload.approvalState === 'denied' ? 'denied' : (payload.isError ? 'error' : 'completed');
        if (Object.keys(input).length > 0) {
          toolEntry.input = input;
        }
      }
      const activeMessages = [...getSessionMessages(payload.sessionId)];
      const toolUseIndex = findToolMessageIndex(activeMessages, {
        kind: 'tool_use',
        callId,
        streamId: payload.streamId,
        preferredId: toolUseMessageId,
      });
      if (toolUseIndex !== -1) {
        const nextToolCallInput = Object.keys(input).length > 0
          ? input
          : (
            activeMessages[toolUseIndex].tool_call?.input
            && typeof activeMessages[toolUseIndex].tool_call.input === 'object'
            ? activeMessages[toolUseIndex].tool_call.input
            : {}
          );
        activeMessages[toolUseIndex] = {
          ...activeMessages[toolUseIndex],
          ...(logicalTurnId ? { turn_id: logicalTurnId } : {}),
          tool_call: {
            ...activeMessages[toolUseIndex].tool_call,
            input: nextToolCallInput,
            input_json: JSON.stringify(nextToolCallInput),
            status: payload.approvalState === 'denied' ? 'denied' : (payload.isError ? 'error' : 'completed'),
            approval_state: String(payload.approvalState || 'auto'),
            duration_ms: payload.durationMs || 0,
          },
        };
      }
      const toolResultMessage = createNormalizedMessage('tool', String(payload.summary || ''), {
        id: toolResultMessageId,
        kind: 'tool_result',
        ...(logicalTurnId ? { turn_id: logicalTurnId } : {}),
        tool_result: {
          call_id: callId,
          tool_name: String(payload.toolName || ''),
          output_text: String(payload.content || ''),
          summary: String(payload.summary || ''),
          is_error: Boolean(payload.isError),
          error_code: String(payload.errorCode || ''),
          // exit_code is the sidecar shell tool's wire key; exitCode the older shape.
          exit_code: payload.metadata && (payload.metadata.exitCode ?? payload.metadata.exit_code) != null
            ? Number(payload.metadata.exitCode ?? payload.metadata.exit_code)
            : null,
          duration_ms: payload.durationMs || 0,
          parent_stream_id: payload.streamId,
          generated_artifacts: Array.isArray(payload.generatedArtifacts)
            ? payload.generatedArtifacts.map(normalizeGeneratedArtifact).filter(Boolean)
            : [],
          trusted_attachment_refs: normalizeTrustedAttachmentRefs(payload.trustedAttachments),
          metadata: payload.metadata && typeof payload.metadata === 'object' && !Array.isArray(payload.metadata)
            ? { ...payload.metadata } : {},
        },
        status: MESSAGE_STATUS.COMPLETE,
        finalizedAt: new Date().toISOString(),
      });
      const toolResultIndex = findToolMessageIndex(activeMessages, {
        kind: 'tool_result',
        callId,
        streamId: payload.streamId,
        preferredId: toolResultMessage.id,
      });
      if (toolResultIndex !== -1) {
        activeMessages[toolResultIndex] = {
          ...activeMessages[toolResultIndex],
          ...toolResultMessage,
          timestamp: activeMessages[toolResultIndex].timestamp || toolResultMessage.timestamp,
          id: activeMessages[toolResultIndex].id || toolResultMessage.id,
        };
      } else {
        activeMessages.push(toolResultMessage);
      }
      const resultToolName = String(payload.toolName || fallbackToolName || '').trim();
      if (resultToolName === 'exit_plan_mode' && payload.metadata?.result_kind === 'plan_mode_transition') {
        const decision = String(payload.metadata.plan_decision || (payload.isError ? 'abandoned' : '')).trim();
        for (let index = activeMessages.length - 1; index >= 0; index -= 1) {
          const message = activeMessages[index];
          if (message?.kind !== 'plan_document'
            || String(message?.plan_document?.tool_call_id || '') !== callId) continue;
          activeMessages[index] = {
            ...message,
            plan_document: {
              ...message.plan_document,
              state: decision || 'abandoned',
              feedback: String(payload.metadata.plan_feedback || '').slice(0, 800),
            },
            finalizedAt: new Date().toISOString(),
          };
          break;
        }
      }
      if (
        resultToolName === 'exit_plan_mode'
        && payload.isError !== true
        && payload.metadata?.plan_mode_cleared === true
      ) {
        const restoredRunMode = payload.metadata.run_mode_restored === 'auto' ? 'auto' : 'ask';
        patchSessionSummary(payload.sessionId, {
          plan_mode: false,
          run_mode: restoredRunMode,
        });
      }
      // Follow the rendererTaskSessionActions globalThis precedent for optional task-board coordination.
      if (payload.metadata?.result_kind === 'task_board' && payload.isError !== true) {
        globalThis.rendererTaskBoard?.notifyMutation?.();
      }
      setSessionMessages(payload.sessionId, activeMessages, `session_${payload.sessionId}`);
      if (resultToolName.toLowerCase() === 'todo_write' && !turnNormalizationUtils.unchangedChecklist(payload.content)) {
        try {
          globalThis.rendererTaskRailActions?.refreshChecklist?.({ sessionId: payload.sessionId });
        } catch (_error) { /* optional task-rail affordance only */ }
        try {
          globalThis.rendererSessionRail?.refreshChecklist?.(payload.sessionId);
        } catch (_error) { /* optional Session rail repaint only */ }
      }
      clearSessionComposerNotice(payload.sessionId);
      queueToolSessionRender(payload, 'tool_result', {
        messages: true,
        composerStatus: true,
        composer: true,
        header: true,
      }, {
        allowLivePatch: !hasStructuralToolResultPayload(payload, fallbackToolName),
      });
      return { buffered: false, terminal: false };
    }

    // Row 180: a steer read at a step closes the reply segment and lands as a user bubble.
    async function handleUserSteer(payload) {
      const message = payload && payload.message && typeof payload.message === 'object' ? payload.message : null;
      const messageId = String(message && message.id || '').trim();
      if (!message || !messageId || message.role !== 'user') return { buffered: false, terminal: false };
      const turnId = resolvePayloadTurnId(payload) || String(payload.streamId || '').trim();
      applyLiveTurnPayload(payload);
      finishAssistantSegment(payload);
      const activeMessages = [...getSessionMessages(payload.sessionId)];
      if (!activeMessages.some((entry) => entry && entry.id === messageId)) {
        const created = createNormalizedMessage('user', String(message.content || ''), {
          ...message,
          id: messageId,
          kind: 'steer',
          ...(turnId ? { turn_id: turnId } : {}),
          attachments: Array.isArray(message.attachments) ? message.attachments : [],
          status: MESSAGE_STATUS.COMPLETE,
          finalizedAt: message.finalizedAt || new Date().toISOString(),
        });
        activeMessages.push(created);
        setSessionMessages(payload.sessionId, activeMessages, `session_${payload.sessionId}`);
        try {
          noteTimelineMessageCreated({
            sessionId: payload.sessionId, messageId, role: 'user', kind: 'steer', visible: true,
          });
        } catch (_error) { /* best-effort */ }
      }
      try {
        state.sendSteerController?.handleUserSteer?.(payload);
      } catch (_error) { /* a queue-card failure never disturbs the transcript */ }
      queueToolSessionRender(payload, 'user_steer', {
        messages: true,
        composerStatus: true,
        composer: true,
      }, { allowLivePatch: false });
      return { buffered: false, terminal: false };
    }

    // A job receipt closes the open reply segment first; the failed-hook line (row 244) follows the whole reply.
    async function handleBackgroundJobNotice(payload) {
      const message = payload && payload.message;
      const messageId = String(message && message.id || '').trim();
      if (!messageId || !Array.isArray(message.project_hook_notice?.failures || message.background_job_notice?.jobs)) return { buffered: false, terminal: false };
      applyLiveTurnPayload(payload);
      if (payload.type !== 'project_hook_notice') finishAssistantSegment(payload);
      const known = getSessionMessages(payload.sessionId);
      if (!known.some((entry) => entry && entry.id === messageId)) {
        setSessionMessages(payload.sessionId, [...known, createNormalizedMessage('system', '', { ...message, status: MESSAGE_STATUS.COMPLETE })], `session_${payload.sessionId}`);
      }
      queueToolSessionRender(payload, payload.type, { messages: true }, { allowLivePatch: false });
      return { buffered: false, terminal: false };
    }

    async function handleUserSteerReleased(payload) {
      try {
        state.sendSteerController?.handleReleased?.(payload);
      } catch (_error) { /* the queue keeps its own state */ }
      return { buffered: false, terminal: false };
    }

    return {
      handleToolUse,
      handleApprovalNeeded,
      handleUserQuestionsRequested,
      handleToolOutputChunk,
      handleToolResult,
      handleUserSteer, handleUserSteerReleased, handleBackgroundJobNotice,
    };
  }

  return { createStreamToolHandlers, markUserQuestionsStale, pruneSupersededApprovals };
});
