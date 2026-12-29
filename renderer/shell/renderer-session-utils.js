(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSessionUtils = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const interactiveUtils = globalThis.rendererSessionInteractiveUtils || require('./renderer-session-interactive-utils');
  const stateMove = globalThis.rendererSessionStateMove || require('./renderer-session-state-move');
  const { noteSessionMessageAccess } = stateMove;

  function createSessionManager(deps) {
    const { state } = deps;
    // The renderer test harness sets `__jennyTestHooks`. Under it (or an explicit dep) a normalized
    // message is frozen, so a writer that still changes one in place fails the test instead of
    // silently leaving a commit that skips the message with stale fields.
    const freezeNormalized = deps.freezeNormalizedMessages === true || Boolean(globalThis.__jennyTestHooks);
    // Messages this manager has normalized and stored. A stored message is never changed in place
    // (writers copy, `{ ...row }`), so an object found here is already normalized and unchanged:
    // setSessionMessages keeps it as it is instead of normalizing it again on every commit.
    const normalizedMessages = new WeakSet();

    const {
      normalizeChatMessage,
      normalizeChatMessages,
      isInteractiveOtherTrigger,
      getActiveSession,
      patchSessionSummary,
      rekeySessionArtifacts,
      clearProjectionContextCacheForSession = function noopClearProjectionContextCacheForSession() {},
      rekeyProjectionContextCache = function noopRekeyProjectionContextCache(_sourceSessionId, targetSessionId) {
        return String(targetSessionId || '').trim();
      },
      onRemoveSessionState = function noopOnRemoveSessionState() {},
      onRekeySessionState = function noopOnRekeySessionState(_sourceSessionId, targetSessionId) {
        return String(targetSessionId || '').trim();
      },
      notifySessionMessagesReplaced,
      appendClientLog = function noopAppendClientLog() {},
    } = deps.callbacks;

    function getMultiStreamController() {
      return globalThis.rendererMultiStreamController || null;
    }

    function resolveSessionId(sessionId) {
      const normalizedSessionId = String(sessionId || '').trim();
      return normalizedSessionId;
    }

    function getSessionMessages(sessionId) {
      const resolvedSessionId = resolveSessionId(sessionId);
      if (!resolvedSessionId) {
        return [];
      }
      noteSessionMessageAccess(state, resolvedSessionId);
      return state.messagesBySession.get(resolvedSessionId) || [];
    }

    function getTurnEventsStore() {
      if (!(state.turnEventsBySession instanceof Map)) {
        state.turnEventsBySession = new Map();
      }
      return state.turnEventsBySession;
    }

    function getSessionTurnEventState(sessionId) {
      const resolvedSessionId = resolveSessionId(sessionId);
      if (!resolvedSessionId) {
        return { turnEventLogVersion: 0, turnEvents: [] };
      }
      noteSessionMessageAccess(state, resolvedSessionId);
      return getTurnEventsStore().get(resolvedSessionId) || {
        turnEventLogVersion: 0,
        turnEvents: [],
        activeTurn: null,
      };
    }

    function setSessionTurnEventState(sessionId, payload = {}) {
      const resolvedSessionId = resolveSessionId(sessionId);
      if (!resolvedSessionId) {
        return;
      }
      // Replacing the whole turnEvents array here does NOT clear the downstream
      // projection/hydration caches (audit E1) — and does not need to. Those
      // caches are content-addressed (message fingerprints + event count + log
      // version + event_id:event_seq), and persisted events are immutable under a
      // stable event_id (append-only + dedupe-by-event_id backends), so a stale
      // cache entry survives only when its recomputed signature genuinely matches,
      // i.e. when reuse is correct. See the INVARIANT notes at the two cache-key
      // sites (renderer-render-pipeline-projection-context.js / -hydration.js).
      const turnEvents = Array.isArray(payload.turnEvents)
        ? payload.turnEvents.map((event) => (
          event && typeof event === 'object' && !Array.isArray(event) ? { ...event } : event
        ))
        : [];
      const turnEventLogVersion = Math.max(Number(payload.turnEventLogVersion || 0), 0);
      // The backend session summary's active_turn (object|null) is the gate the
      // rehydrate path consults so a settled session never re-seeds a phantom
      // Active Turn deck on reopen (session-persistence audit #2). Snapshot it so
      // later mutations of the summary can't retroactively flip the stored gate.
      const activeTurn = payload.activeTurn && typeof payload.activeTurn === 'object' && !Array.isArray(payload.activeTurn)
        ? { ...payload.activeTurn }
        : null;
      getTurnEventsStore().set(resolvedSessionId, {
        turnEventLogVersion,
        turnEvents,
        activeTurn,
      });
    }

    function isVisibleChatMessage(message) {
      return Boolean(message);
    }

    function getVisibleSessionMessages(sessionId) {
      return getSessionMessages(sessionId).filter(isVisibleChatMessage);
    }
    function normalizeOnce(message, options) {
      if (message && typeof message === 'object' && normalizedMessages.has(message)) {
        return message;
      }
      const normalized = normalizeChatMessage(message, options);
      if (normalized && typeof normalized === 'object') {
        if (freezeNormalized) Object.freeze(normalized);
        normalizedMessages.add(normalized);
      }
      return normalized;
    }

    function setSessionMessages(sessionId, messages, fallbackIdPrefix) {
      messages = state.runtimeSendController?.mergePending?.(sessionId, messages) || messages;
      const resolvedSessionId = resolveSessionId(sessionId);
      const options = { fallbackIdPrefix: fallbackIdPrefix || 'message' };
      // A host that injects only the list normalizer keeps normalizing every message.
      const normalizedList = typeof normalizeChatMessage !== 'function'
        ? normalizeChatMessages(messages, options)
        : Array.isArray(messages)
          ? messages.map((message, index) => normalizeOnce(message, { ...options, fallbackIndex: index }))
          : [];
      if (!resolvedSessionId) {
        return;
      }
      state.messagesBySession.set(resolvedSessionId, normalizedList);
      noteSessionMessageAccess(state, resolvedSessionId);
      if (typeof notifySessionMessagesReplaced === 'function') {
        notifySessionMessagesReplaced(resolvedSessionId, normalizedList);
      }
    }

    function createNormalizedMessage(role, content, extra) {
      const extraObj = extra || {};
      return normalizeOnce(
        {
          id: extraObj.id || `${role}_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
          role,
          content,
          timestamp: extraObj.timestamp || new Date().toISOString(),
          ...extraObj,
        },
        { fallbackIdPrefix: role }
      );
    }

    function getCurrentSessionMessages() {
      return getSessionMessages(state.currentSessionId);
    }

    function getCurrentVisibleMessages() {
      return getVisibleSessionMessages(state.currentSessionId);
    }

    function getTokenCountedMessages(messages) {
      const list = Array.isArray(messages) ? messages : [];
      return list.filter((message) => {
        const kind = String(message && message.kind || '');
        return kind !== 'question_batch' && kind !== 'interactive_round_recap' &&
          kind !== 'tool_use' && kind !== 'tool_result' && kind !== 'slash_command_output' && kind !== 'memory_note';
      });
    }

    function estimateTokens(messages) {
      const characters = getTokenCountedMessages(messages).reduce(
        (sum, message) => sum + String(message.content || '').length, 0
      );
      return Math.max(Math.ceil(characters / 4), 0);
    }

    function upsertSessionSummary(sessionSummary, options = {}) {
      const summary =
        sessionSummary && typeof sessionSummary === 'object' && !Array.isArray(sessionSummary)
          ? { ...sessionSummary }
          : null;
      const sessionId = String(summary?.id || '').trim();
      if (!summary || !sessionId) {
        return null;
      }
      const prepend = options.prepend !== false;
      const existingIndex = state.sessions.findIndex(
        (session) => String(session?.id || '').trim() === sessionId
      );
      state.sessionsRevision = (state.sessionsRevision || 0) + 1;
      if (existingIndex !== -1) {
        // A whole summary (it says when the chat was made) that names no bookmarks means there are none (row 278).
        state.sessions[existingIndex] = {
          ...state.sessions[existingIndex],
          ...(summary.created_at ? { bookmarks: undefined } : {}),
          ...summary,
        };
        return state.sessions[existingIndex];
      }
      if (prepend) {
        state.sessions.unshift(summary);
      } else {
        state.sessions.push(summary);
      }
      return summary;
    }

    const interactive = interactiveUtils.createInteractiveBatchController({
      state,
      constants: deps.constants,
      callbacks: { isInteractiveOtherTrigger, getActiveSession, patchSessionSummary, appendClientLog },
      resolveSessionId,
      getSessionMessages,
    });
    const { removeSessionState, rekeySessionState } = stateMove.createSessionStateMover({
      state,
      getTurnEventsStore,
      getMultiStreamController,
      callbacks: {
        clearProjectionContextCacheForSession,
        rekeyProjectionContextCache,
        onRemoveSessionState,
        onRekeySessionState,
        rekeySessionArtifacts,
      },
    });

    return {
      resolveSessionId,
      getSessionMessages,
      getSessionTurnEventState,
      getVisibleSessionMessages,
      setSessionMessages,
      setSessionTurnEventState,
      createNormalizedMessage,
      normalizePendingQuestionBatch: interactive.normalizePendingQuestionBatch,
      getPendingQuestionBatch: interactive.getPendingQuestionBatch,
      getInteractiveSequenceState: interactive.getInteractiveSequenceState,
      hasStalePendingQuestionBatch: interactive.hasStalePendingQuestionBatch,
      hasOrphanedPendingQuestionBatch: interactive.hasOrphanedPendingQuestionBatch,
      clearStalePendingQuestionBatch: interactive.clearStalePendingQuestionBatch,
      dispose: interactive.dispose,
      clearInteractiveDraft: interactive.clearInteractiveDraft,
      ensureInteractiveDraft: interactive.ensureInteractiveDraft,
      getInteractiveDraft: interactive.getInteractiveDraft,
      buildInteractiveQuestionBatchSummary: interactive.buildInteractiveQuestionBatchSummary,
      buildInteractiveQuestionBatchVisibleText: interactive.buildInteractiveQuestionBatchVisibleText,
      shouldForceInteractiveGuardrail: interactive.shouldForceInteractiveGuardrail,
      buildInteractiveSelectedAnswers: interactive.buildInteractiveSelectedAnswers,
      buildInteractiveAnswerPrompt: interactive.buildInteractiveAnswerPrompt,
      getCurrentSessionMessages,
      getCurrentVisibleMessages,
      getTokenCountedMessages,
      estimateTokens,
      upsertSessionSummary,
      removeSessionState,
      rekeySessionState,
    };
  }

  return { createSessionManager };
});
