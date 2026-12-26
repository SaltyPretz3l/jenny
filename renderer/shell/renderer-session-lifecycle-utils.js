(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSessionLifecycleUtils = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {

  // A running delegation's per-child state lives on a renderer-only message
  // that a chat refetch replaces. Main keeps each child's latest lifecycle on
  // the live active turn; these frames put it back through normal dispatch.
  // A call whose report already landed renders from that report instead.
  function buildDelegateRestorePayloads(snapshot, sessionId, streamId, messages) {
    const children = Array.isArray(snapshot?.delegate_children) ? snapshot.delegate_children : [];
    if (!streamId || !children.length) return [];
    const settledCalls = new Set((Array.isArray(messages) ? messages : [])
      .map((message) => String(message?.tool_result?.call_id || '').trim()).filter(Boolean));
    const turnId = String(snapshot.turn_id || streamId).trim();
    return children
      .filter((child) => !settledCalls.has(child.tool_call_id))
      .sort((left, right) => (Number(left.updated_at_ms) || 0) - (Number(right.updated_at_ms) || 0))
      .map((child) => ({
        type: 'agent_status', restored: true, sessionId, streamId, turnId,
        taskType: 'sub_agent', taskId: child.task_id, source: child.source, status: child.status,
        summary: child.summary, agentId: child.agent_id, toolCallId: child.tool_call_id,
        childTaskId: child.child_task_id, childAgentId: child.child_agent_id,
        childOrdinal: child.ordinal, childCount: child.count, childLabel: child.label,
        childTerminal: child.child_terminal === true, childSuccess: child.child_success === true,
        model: child.model, provider: child.provider, reasoningEffort: child.reasoning_effort,
        attemptId: child.attempt_id, helperId: child.helper_id, childMode: child.mode, routeBound: child.route_bound,
        usage: child.usage, terminalReason: child.terminal_reason,
        startedAt: child.started_at_ms, updatedAt: child.updated_at_ms,
      }));
  }

  // A switch back to a chat that is still streaming refetches main's copy,
  // which holds the turn's assistant rows only as they settle. This renderer's
  // streaming rows for that live stream (text, thinking, phases) are newer: keep
  // them, or the thinking stays blank until the next thinking delta re-merges it.
  function keepLiveStreamingMessages(previous, loaded, liveStreamId) {
    const streamId = String(liveStreamId || '').trim();
    const rows = Array.isArray(loaded) ? loaded : [];
    if (!streamId || !Array.isArray(previous)) return loaded;
    const live = previous.filter((message) => message && message.role === 'assistant'
      && message.status === 'streaming' && String(message.streamId || '').trim() === streamId);
    if (!live.length) return loaded;
    const merged = rows.slice();
    for (const message of live) {
      const index = merged.findIndex((row) => row && row.id === message.id);
      if (index !== -1) merged[index] = { ...merged[index], ...message };
      else merged.push(message);
    }
    return merged;
  }

  function createSessionLifecycleController(deps) {
    const { state } = deps;
    // F37: a sessions.list() response older than one already applied is stale.
    // Only an applied (successful) newer list supersedes, so a failed newer
    // refresh does not discard a good older one.
    let sessionListSeq = 0;
    let appliedSessionListSeq = 0;
    const sessionCacheController = deps.sessionCacheController || {};
    const thinkingController = deps.thinkingController || {};
    const jennyShell = deps.jennyShell || {};
    const syncRuntimeDraftFromActiveSession = deps.callbacks?.syncRuntimeDraftFromActiveSession || (() => {});
    const resetAttachmentQueue = deps.callbacks?.resetAttachmentQueue || (() => {});
    const clearActiveFileContext = deps.callbacks?.clearActiveFileContext
      || (() => globalThis.rendererIdeActiveFileContext?.clearPending?.());
    const renderAll = deps.callbacks?.renderAll || (() => {});
    const renderSessions = deps.callbacks?.renderSessions || (() => {});
    const renderHeader = deps.callbacks?.renderHeader || (() => {});
    const renderMessages = deps.callbacks?.renderMessages || (() => {});
    const renderComposerState = deps.callbacks?.renderComposerState || (() => {});
    const { setFollowLatest = () => {}, rememberSessionScroll = () => false, armSessionScrollRestore = () => false } = deps.callbacks || {};
    const appendClientLog = deps.callbacks?.appendClientLog || (() => {});
    const patchSessionSummary = deps.callbacks?.patchSessionSummary || (() => {});
    const upsertSessionSummary = deps.callbacks?.upsertSessionSummary || (() => {});
    const removeSessionState = deps.callbacks?.removeSessionState || (() => {});
    const normalizeContextPreferences = deps.callbacks?.normalizeContextPreferences || ((v) => v || {});
    const clearStalePendingQuestionBatch = deps.callbacks?.clearStalePendingQuestionBatch || (async () => {});
    const getPendingQuestionBatch = deps.callbacks?.getPendingQuestionBatch || (() => null);
    const clearInteractiveDraft = deps.callbacks?.clearInteractiveDraft || (() => {});
    const getSessionMessages = deps.callbacks?.getSessionMessages || (() => []);
    const setSessionMessages = deps.callbacks?.setSessionMessages || (() => {});
    const setSessionTurnEventState = deps.callbacks?.setSessionTurnEventState || (() => {});
    const rehydrateLiveTurnState = typeof deps.callbacks?.rehydrateLiveTurnState === 'function'
      ? deps.callbacks.rehydrateLiveTurnState
      : () => null;
    const clearComposerStatusNotice = deps.callbacks?.clearComposerStatusNotice || (() => {});
    const resetArtifactsState = deps.callbacks?.resetArtifactsState || (() => {});
    const pruneSessionArtifacts = deps.callbacks?.pruneSessionArtifacts || (() => {});
    const evictPretextArticlePredictions = deps.callbacks?.evictPretextArticlePredictions || (() => {});
    const maybeAutoTitleSession = deps.callbacks?.maybeAutoTitleSession || (() => {});
    const prepareChatDockSessionTransition = deps.callbacks?.prepareChatDockSessionTransition || (() => false);

    const getMultiStreamController = deps.getMultiStreamController || (() => null);
    const getActiveSession = deps.callbacks?.getActiveSession || (() => null);

    function clearPendingApprovalsForSession(sessionId) {
      const normalizedSessionId = String(sessionId || '').trim();
      if (!normalizedSessionId) {
        return;
      }
      for (const [callId, approval] of [...state.pendingToolApprovals.entries()]) {
        if (String(approval?.sessionId || '').trim() === normalizedSessionId) {
          state.pendingToolApprovals.delete(callId);
        }
      }
    }

    async function rehydrateActiveTurnWaits(sessionId) {
      const normalizedSessionId = String(sessionId || '').trim();
      if (!normalizedSessionId || typeof jennyShell.chat?.getActiveTurnState !== 'function') {
        return null;
      }
      let snapshot;
      try {
        snapshot = await jennyShell.chat.getActiveTurnState(normalizedSessionId);
      } catch (_error) {
        appendClientLog('WARN', 'chat.active_turn_rehydrate_failed', {
          sessionId: normalizedSessionId,
          reason: 'transport_failed',
        });
        return null;
      }
      if (snapshot !== null && (typeof snapshot !== 'object' || Array.isArray(snapshot))) {
        appendClientLog('WARN', 'chat.active_turn_rehydrate_failed', {
          sessionId: normalizedSessionId,
          reason: 'invalid_snapshot',
        });
        return null;
      }
      clearPendingApprovalsForSession(normalizedSessionId);
      const pendingApproval =
        snapshot && typeof snapshot === 'object' && snapshot.pending_approval && typeof snapshot.pending_approval === 'object'
          ? snapshot.pending_approval
          : null;
      if (!pendingApproval) {
        // A live ask_user request has no approval record, but still owns a
        // stream. Restore that identity so current-turn attention can be read.
        const streamId = String(snapshot?.stream_id || snapshot?.request_id || '').trim();
        // A switch back to a chat whose stream this renderer still holds: the
        // stream's own state is intact, and replaying 'started' would reset it.
        const alreadyLive = Boolean(streamId)
          && String(getMultiStreamController()?.getStreamIdForSession?.(normalizedSessionId) || '').trim() === streamId;
        if (streamId) getMultiStreamController()?.registerStream?.(normalizedSessionId, streamId);
        // A reload dropped the live user_questions_requested event; replay the
        // questions main still waits on so their card comes back.
        const pendingQuestions = streamId && !alreadyLive && Array.isArray(snapshot?.pending_user_questions)
          ? snapshot.pending_user_questions : [];
        const turnId = String(snapshot?.turn_id || streamId).trim();
        if (pendingQuestions.length) {
          rehydrateLiveTurnState(normalizedSessionId, {
            // started first: main persists the turn's assistant rows only as they
            // settle, so an early reload has no assistant row to hold the card (F16).
            pendingPayloads: [{ type: 'started', streamId, turnId, sessionId: normalizedSessionId },
              ...pendingQuestions.map((pending) => ({
              type: 'user_questions_requested',
              streamId,
              turnId,
              sessionId: normalizedSessionId,
              callId: pending.call_id,
              questionId: pending.question_id,
              questionRef: pending.question_ref,
              toolName: pending.tool_name || 'ask_user',
              questions: Array.isArray(pending.questions) ? pending.questions : [],
              input: { questions: Array.isArray(pending.questions) ? pending.questions : [] },
              status: 'pending_user_input',
              resultKind: 'user_questions',
            }))],
          });
        }
        return snapshot;
      }
      const callId = String(pendingApproval.call_id || '').trim();
      if (!callId) {
        return snapshot;
      }
      const findPendingToolUseMessage = (messages) => (Array.isArray(messages) ? messages : []).find((message) =>
        String(message?.kind || '').trim() === 'tool_use'
        && String(message?.tool_call?.call_id || '').trim() === callId
        && String(message?.tool_call?.status || '').trim() === 'pending_approval'
      );
      const readSessionMessages = () =>
        state.messagesBySession instanceof Map
          ? state.messagesBySession.get(normalizedSessionId) || []
          : [];
      let toolUseMessage = findPendingToolUseMessage(readSessionMessages());
      if (!toolUseMessage && typeof jennyShell.sessions?.getMessages === 'function') {
        const persistedPayload = await jennyShell.sessions.getMessages(normalizedSessionId).catch(() => null);
        const persistedMessages = Array.isArray(persistedPayload?.data) ? persistedPayload.data : [];
        if (persistedMessages.length) {
          setSessionMessages(normalizedSessionId, persistedMessages, `session_${normalizedSessionId}`);
          setSessionTurnEventState(normalizedSessionId, {
            turnEventLogVersion: Number(persistedPayload?.turn_event_log_version || 0),
            turnEvents: Array.isArray(persistedPayload?.turn_events) ? persistedPayload.turn_events : [],
            activeTurn: persistedPayload?.active_turn ?? null,
          });
          rehydrateLiveTurnState(normalizedSessionId);
          toolUseMessage = findPendingToolUseMessage(readSessionMessages());
        }
      }
      if (!toolUseMessage) {
        return snapshot;
      }
      const streamId = String(snapshot?.stream_id || snapshot?.request_id || toolUseMessage.tool_call?.parent_stream_id || '').trim();
      const approvalId = String(
        pendingApproval.approval_id
        || pendingApproval.approvalId
        || toolUseMessage.tool_call?.approval_id
        || ''
      ).trim() || callId;
      const rehydratedReason = String(pendingApproval.reason || toolUseMessage.tool_call?.reason || '').trim();
      state.pendingToolApprovals.set(approvalId, {
        approvalId,
        callId,
        toolName: String(pendingApproval.tool_name || toolUseMessage.tool_call?.tool_name || '').trim(),
        input:
          toolUseMessage.tool_call?.input && typeof toolUseMessage.tool_call.input === 'object'
            ? { ...toolUseMessage.tool_call.input }
            : {},
        streamId,
        sessionId: normalizedSessionId,
        // Restored from the persisted turn, not asked just now: the desktop
        // notifier never toasts a wait the person already has on screen.
        rehydrated: true,
        summary: String(pendingApproval.summary || toolUseMessage.tool_call?.summary || '').trim(),
        // The same policy fields the live producer carries, read off the
        // persisted approval and tool call, so a rehydrated approval renders
        // (and withholds "Always allow") exactly like a live one.
        policyScope: String(pendingApproval.policy_scope || toolUseMessage.tool_call?.policy_scope || '').trim(),
        policyConsequence: String(pendingApproval.policy_consequence || toolUseMessage.tool_call?.policy_consequence || '').trim(),
        ...(rehydratedReason ? { reason: rehydratedReason } : {}),
        oneOffOnly: pendingApproval.one_off_only === true || pendingApproval.oneOffOnly === true
          || toolUseMessage.tool_call?.one_off_only === true || toolUseMessage.tool_call?.oneOffOnly === true,
        // The exact command/write presentation the live waiter still holds; the persisted row only
        // has the clipped snapshot, so without this a reopened chat's card could only Deny.
        ...(pendingApproval.exact_approval && typeof pendingApproval.exact_approval === 'object'
          && !Array.isArray(pendingApproval.exact_approval)
          ? { exactApproval: pendingApproval.exact_approval } : {}),
        // And what a command card's Always allow covers (row 103).
        ...(pendingApproval.always_allow_scope && typeof pendingApproval.always_allow_scope === 'object'
          && !Array.isArray(pendingApproval.always_allow_scope)
          ? { alwaysAllowScope: pendingApproval.always_allow_scope } : {}),
        ...(pendingApproval.remember_offer === 'linked_children' ? { rememberOffer: 'linked_children' } : {}), // row 87 C1
        // The same step's later edits this card may allow with its own (row 166 D10): live only, like the exact text.
        ...(pendingApproval.round_approval && typeof pendingApproval.round_approval === 'object' && !Array.isArray(pendingApproval.round_approval)
          ? { roundApproval: pendingApproval.round_approval } : {}),
      });
      const multiStreamController = getMultiStreamController();
      if (streamId) {
        multiStreamController?.registerStream?.(normalizedSessionId, streamId);
      }
      return snapshot;
    }

    // Delegate rows go last: the approval path above can refetch the chat, and
    // a refetch replaces the renderer-only message that holds them.
    async function rehydrateActiveTurnState(sessionId) {
      const snapshot = await rehydrateActiveTurnWaits(sessionId);
      const normalizedSessionId = String(sessionId || '').trim();
      const delegatePayloads = buildDelegateRestorePayloads(snapshot, normalizedSessionId,
        String(snapshot?.stream_id || snapshot?.request_id || '').trim(),
        state.messagesBySession?.get?.(normalizedSessionId));
      if (delegatePayloads.length) {
        rehydrateLiveTurnState(normalizedSessionId, { pendingPayloads: delegatePayloads, skipSeed: true });
      }
      return snapshot;
    }

    async function reconcileSessionCaches() {
      const validSessionIds = new Set(
        state.sessions.map((session) => String(session?.id || '').trim()).filter(Boolean)
      );
      const staleSessionIds = new Set();
      const noteComposerV2SessionKeys = (sessionMap) => {
        if (!sessionMap || typeof sessionMap.keys !== 'function') {
          return;
        }
        for (const sessionId of sessionMap.keys()) {
          const normalizedSessionId = String(sessionId || '').trim();
          if (normalizedSessionId && !validSessionIds.has(normalizedSessionId)) {
            staleSessionIds.add(normalizedSessionId);
          }
        }
      };
      for (const sessionId of state.messagesBySession.keys()) {
        if (!validSessionIds.has(sessionId)) {
          staleSessionIds.add(sessionId);
        }
      }
      for (const sessionId of state.interactiveDraftsBySession.keys()) {
        if (!validSessionIds.has(sessionId)) {
          staleSessionIds.add(sessionId);
        }
      }
      if (state.turnEventsBySession instanceof Map) {
        for (const sessionId of state.turnEventsBySession.keys()) {
          if (!validSessionIds.has(sessionId)) {
            staleSessionIds.add(sessionId);
          }
        }
      }
      if (state.composerSessionState instanceof Map) {
        for (const sessionId of state.composerSessionState.keys()) {
          if (!validSessionIds.has(sessionId)) {
            staleSessionIds.add(sessionId);
          }
        }
      }
      const composerV2 = state.ui?.composerV2;
      if (composerV2 && typeof composerV2 === 'object') {
        noteComposerV2SessionKeys(composerV2.draftsBySession);
        noteComposerV2SessionKeys(composerV2.lifecycleBySession);
        noteComposerV2SessionKeys(composerV2.modeListeners);
      }
      for (const approval of state.pendingToolApprovals.values()) {
        const approvalSessionId = String(approval?.sessionId || '').trim();
        if (approvalSessionId && !validSessionIds.has(approvalSessionId)) {
          staleSessionIds.add(approvalSessionId);
        }
      }
      for (const sessionId of staleSessionIds) {
        await sessionCacheController.clearSessionStreamState(sessionId);
        removeSessionState(sessionId);
        state.sessionMessageAccessOrder?.delete(sessionId);
      }
      if (staleSessionIds.size > 0) {
        evictPretextArticlePredictions();
      }
      pruneSessionArtifacts([...validSessionIds]);
      const currentSessionId = String(state.currentSessionId || '').trim();
      if (currentSessionId && !validSessionIds.has(currentSessionId)) {
        state.currentSessionId = state.sessions[0]?.id || '';
      } else if (!currentSessionId && state.sessions[0]) {
        state.currentSessionId = state.sessions[0].id;
      }
    }

    // Filter sessions.list snapshots against recent-delete tombstones so a pre-delete
    // response cannot resurrect a deleted id; IDs are never reused and the TTL bounds retention.
    const DELETED_SESSION_TOMBSTONE_TTL_MS = 5 * 60 * 1000;
    function isRecentlyDeletedSession(sessionId) {
      const tombstones = state.recentlyDeletedSessionIds;
      if (!(tombstones instanceof Map) || !tombstones.size) {
        return false;
      }
      const deletedAt = tombstones.get(sessionId);
      if (deletedAt === undefined) {
        return false;
      }
      if (Date.now() - Number(deletedAt) > DELETED_SESSION_TOMBSTONE_TTL_MS) {
        tombstones.delete(sessionId);
        return false;
      }
      return true;
    }

    async function refreshSessionSummaries(preferredSessionId = '', options = {}) {
      if (!state.auth.authenticated) {
        await loadSessions(preferredSessionId, options);
        return { currentSessionId: String(state.currentSessionId || '').trim(), validSessionIds: new Set() };
      }

      const listSeq = ++sessionListSeq;
      const staleResult = () => ({
        currentSessionId: String(state.currentSessionId || '').trim(),
        validSessionIds: new Set(
          state.sessions.map((session) => String(session?.id || '').trim()).filter(Boolean)
        ),
      });
      const payload = await jennyShell.sessions.list();
      if (listSeq < appliedSessionListSeq) return staleResult();
      appliedSessionListSeq = listSeq;
      const listedSessions = (Array.isArray(payload.data) ? payload.data : [])
        .filter((session) => !isRecentlyDeletedSession(String(session?.id || '').trim()));
      const preservedOptimisticSessions = state.sessions.filter((session) =>
        session?.optimistic_local === true
        && !listedSessions.some(
          (listedSession) => String(listedSession?.id || '').trim() === String(session?.id || '').trim()
        )
      );
      state.sessions = [...preservedOptimisticSessions, ...listedSessions];
      state.sessionsRevision = (state.sessionsRevision || 0) + 1;
      state.sessionListLoaded = true; // workspace restore validates tabs against this list
      await reconcileSessionCaches();
      await sessionCacheController.evictColdSessionCaches();
      if (listSeq < appliedSessionListSeq) return staleResult();

      const validSessionIds = new Set(
        state.sessions.map((session) => String(session?.id || '').trim()).filter(Boolean)
      );
      const currentSessionId = String(state.currentSessionId || '').trim();
      const normalizedPreferredSessionId = String(preferredSessionId || '').trim();
      const preserveCurrentSession = options.preserveCurrentSession === true;

      if (preserveCurrentSession && currentSessionId && validSessionIds.has(currentSessionId)) {
        // Keep the current session bound while background work refreshes metadata.
      } else if (normalizedPreferredSessionId && validSessionIds.has(normalizedPreferredSessionId)) {
        state.currentSessionId = normalizedPreferredSessionId;
      } else if (currentSessionId && validSessionIds.has(currentSessionId)) {
        state.currentSessionId = currentSessionId;
      } else {
        state.currentSessionId = state.sessions[0]?.id || '';
      }

      if (state.currentSessionId) {
        syncRuntimeDraftFromActiveSession();
      }

      return { currentSessionId: String(state.currentSessionId || '').trim(), validSessionIds };
    }

    async function loadSessions(preferredSessionId = '', options = {}) {
      if (!state.auth.authenticated) {
        const multiStreamController = getMultiStreamController();
        state.sessions = [];
        state.sessionsRevision = (state.sessionsRevision || 0) + 1;
        state.sessionListLoaded = false;
        state.currentSessionId = '';
        state.messagesBySession.clear();
        state.turnEventsBySession?.clear?.();
        state.sessionMessageAccessOrder.clear();
        state.pendingStreams.clear();
        state.streamThinkingStatusByStream.clear();
        state.streamDeltaKindByStream?.clear?.();
        state.toolCallsByStream.clear();
        state.pendingToolApprovals.clear();
        state.queuedSendBySession?.clear?.();
        state.turnClockBySession?.clear?.();
        state.sendOutboxController?.clearAll?.();
        state.sendOutboxBySession?.clear?.();
        state.ui?.chatSendLifecycleBySession?.clear?.();
        state.ui?.chatSendFailuresBySession?.clear?.();
        const composerV2 = state.ui?.composerV2;
        if (composerV2 && typeof composerV2 === 'object') {
          composerV2.draftsBySession?.clear?.();
          composerV2.lifecycleBySession?.clear?.();
        }
        multiStreamController?.dispose?.();
        state.activeStreamId = '';
        state.activeStreamSessionId = '';
        state.sendPreflight = null;
        state.runtimeDraft = {
          preferredModel: '',
          reasoningEffort: 'default',
          runMode: state.defaultRunMode || 'ask',
          planMode: false,
          contextPreferences: normalizeContextPreferences({}),
        };
        state.sendReceiptController?.clearFailedPayloads?.();
        globalThis.rendererComposerSessionStateController?.clearAll?.();
        resetAttachmentQueue();
        clearActiveFileContext();
        state.interactiveDraftsBySession.clear();
        if (typeof resetArtifactsState === 'function') resetArtifactsState();
        renderAll();
        return;
      }
      await refreshSessionSummaries(preferredSessionId, {
        preserveCurrentSession: options.preserveCurrentSession === true,
      });

      const skipOpenCurrent = Boolean(options.skipOpenCurrent);
      let openedCurrent = false;
      if (state.currentSessionId && !skipOpenCurrent && !state.messagesBySession.has(state.currentSessionId)) {
        // The list is ready before the conversation: paint it first.
        renderSessions();
        globalThis.__jennyStartupAudit?.markOnce?.('session-list-painted', { sessionCount: state.sessions.length });
        await openSession(state.currentSessionId, { silent: true });
        openedCurrent = true;
      }
      // openSession already cleared the stale batch and rehydrated the active turn; only a cached chat needs it here.
      if (!openedCurrent && state.currentSessionId && state.messagesBySession.has(state.currentSessionId)) {
        await clearStalePendingQuestionBatch(state.currentSessionId);
        await rehydrateActiveTurnState(state.currentSessionId);
      }

      if (state.currentSessionId) syncRuntimeDraftFromActiveSession();
      renderAll();
      globalThis.__jennyStartupAudit?.markOnce?.('session-list-painted', { sessionCount: state.sessions.length });
      if (state.messagesBySession.has(state.currentSessionId)) globalThis.__jennyStartupAudit?.markOnce?.('last-chat-restored', { sessionId: state.currentSessionId, messageCount: state.messagesBySession.get(state.currentSessionId)?.length || 0 });
    }

    const isLocalDraft = (session) => session?.local_draft === true && session?.optimistic_local === true;
    async function loadSessionRows(sessionId, idle = false) {
      const held = getSessionMessages(sessionId);
      const payload = await jennyShell.sessions.getMessages(sessionId);
      if (idle && (getSessionMessages(sessionId) !== held || getMultiStreamController()?.isSessionStreaming?.(sessionId))) return;
      const liveStreamId = getMultiStreamController()?.getStreamIdForSession?.(sessionId);
      setSessionMessages(sessionId, keepLiveStreamingMessages(getSessionMessages(sessionId), payload.data || [], liveStreamId), `session_${sessionId}`);
      setSessionTurnEventState(sessionId, {
        turnEventLogVersion: Number(payload?.turn_event_log_version || 0),
        turnEvents: Array.isArray(payload?.turn_events) ? payload.turn_events : [],
        activeTurn: payload?.active_turn ?? null,
      });
    }
    // Row 229: a turn started outside this window stored its prompt row. Re-read a chat whose rows are cached, and nothing else.
    const reloadsInFlight = new Map();
    // `idle` reads after any read under way, and leaves a chat that streams or moved on meanwhile alone.
    function reloadSessionMessages(sessionId, { idle = false } = {}) {
      const id = String(sessionId || '').trim();
      const summary = (state.sessions || []).find((session) => session?.id === id) || (state.currentSessionId === id ? getActiveSession() : null);
      if (!id || !state.messagesBySession?.has?.(id) || isLocalDraft(summary)) return Promise.resolve(false);
      if (idle && reloadsInFlight.has(id)) return reloadsInFlight.get(id).then(() => reloadSessionMessages(id, { idle }));
      if (!reloadsInFlight.has(id)) {
        const painted = () => { if (state.currentSessionId === id) renderMessages(); return true; };
        reloadsInFlight.set(id, loadSessionRows(id, idle).then(painted, () => false).finally(() => { reloadsInFlight.delete(id); }));
      }
      return reloadsInFlight.get(id);
    }

    // Successful hydration returns true; operational failures throw.
    async function openSession(sessionId, { silent = false, outgoingSessionId: outgoingId } = {}) {
      evictPretextArticlePredictions();
      if (!silent) {
        globalThis.rendererNavigationIntent?.getOrCreateNavigationIntentOwner?.(state)?.noteUserNavigation?.();
      }
      // UIUX-006: #chatInput and state.attachments.queued are global
      // singletons. Capture the OUTGOING session's draft (by its id,
      // captured BEFORE currentSessionId flips — never re-read afterward)
      // so its text/selection/attachments survive the switch instead of
      // being silently overwritten/released; restoreForSession then owns
      // clearing/repopulating the composer for the incoming session in
      // place of the old unconditional resetAttachmentQueue() call.
      const outgoingSessionId = String((outgoingId ?? state.currentSessionId) || '').trim();
      const composerSessionState = globalThis.rendererComposerSessionStateController || null;
      const incomingSessionId = String(sessionId || '').trim();
      if (composerSessionState && outgoingSessionId && outgoingSessionId !== incomingSessionId) {
        composerSessionState.captureActive(outgoingSessionId, 'session_switch');
      }
      if (outgoingSessionId) rememberSessionScroll(outgoingSessionId); // while its transcript is still on screen
      if (outgoingSessionId && outgoingSessionId !== incomingSessionId) prepareChatDockSessionTransition(outgoingSessionId, incomingSessionId);
      state.currentSessionId = sessionId;
      state.sessionMessageAccessOrder?.delete(sessionId);
      state.sessionMessageAccessOrder?.set(sessionId, Date.now());
      clearComposerStatusNotice();
      // A failed save belonged to the chat that was open.
      if (outgoingSessionId !== incomingSessionId) globalThis.activityUtils?.clearFailedActivities?.(['composer.', 'settings.']);
      syncRuntimeDraftFromActiveSession();
      // A session another pane already shows lands there (the layout moves
      // focus to it after this runs), even while pane 0 is still focused.
      const splitPanes = Array.isArray(state.panes?.panes) && state.panes.panes.length > 1 ? state.panes.panes : null;
      const heldByOtherPane = Boolean(splitPanes) && splitPanes.some((entry, paneId) => paneId > 0
        && String((entry && typeof entry === 'object' ? entry.sessionId : entry) || '').trim() === incomingSessionId);
      const landsInPaneZero = !splitPanes || (!heldByOtherPane && state.panes.focusedPaneId === 0);
      if (composerSessionState) {
        // A cache-miss refresh (loadSessions calling
        // openSession(state.currentSessionId, ...) to refetch messages)
        // reaches here with outgoing === incoming: the user never left this
        // session, so #chatInput's live text/selection and
        // state.attachments.queued are already correct. Restoring anyway
        // would stomp the live DOM with a stale/empty record (nothing
        // captured it, since captureActive above is skipped for the same
        // reason) and pointlessly bump the record generation, invalidating
        // any attachment token that began during this same session.
        // Split view W2-2b: #chatInput and the live queue are pane 0's. A switch
        // that lands in another pane (that pane is focused) leaves them alone;
        // that pane renders its session's record queue itself.
        if (landsInPaneZero && (outgoingSessionId !== incomingSessionId || composerSessionState.has?.(incomingSessionId) === false)) {
          composerSessionState.restoreForSession(incomingSessionId);
        }
      } else {
        resetAttachmentQueue();
      }
      clearActiveFileContext();
      // Pane 0's follow intent and reasoning pauses (another pane re-latches its own); a
      // chat left mid-history reopens where the reader was, otherwise at the latest.
      if (landsInPaneZero) {
        thinkingController.resumeAutoScroll();
        setFollowLatest(!armSessionScrollRestore(incomingSessionId));
      }
      if (!isLocalDraft(getActiveSession())) {
        await loadSessionRows(sessionId);
        rehydrateLiveTurnState(sessionId);
        // Lazy auto-title backfill (W9): untitled sessions with history get a
        // derived title now that their messages are loaded. Fire-and-forget —
        // the controller patches the summary and re-renders when it lands.
        maybeAutoTitleSession(sessionId);
      }
      state.sessionMessageAccessOrder?.delete(sessionId);
      state.sessionMessageAccessOrder?.set(sessionId, Date.now());
      await sessionCacheController.evictColdSessionCaches();
      await clearStalePendingQuestionBatch(sessionId);
      await rehydrateActiveTurnState(sessionId);
      if (!getPendingQuestionBatch(getActiveSession())) {
        clearInteractiveDraft(sessionId);
      }
      if (!silent) {
        renderAll();
      }
      return true;
    }

    return {
      reconcileSessionCaches,
      refreshSessionSummaries,
      loadSessions,
      openSession,
      reloadSessionMessages,
    };
  }

  return { createSessionLifecycleController };
});
