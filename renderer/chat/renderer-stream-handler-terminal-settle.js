/* renderer/chat/renderer-stream-handler-terminal-settle.js – terminal settle wrappers around the raw complete/error handlers (UMD) */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererStreamHandlerTerminalSettle = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /* Extracted verbatim from renderer-stream-handler.js (file-size ceiling):
     the pre-terminal settle sequence that must run before the raw complete /
     error handlers render, plus the per-stream cleanup that must run after. */

  function createTerminalSettleHandlers(deps) {
    const {
      getChatTimeline = () => null,
      state,
      normalizeId = (value) => String(value == null ? '' : value).trim(),
      isCurrentSession = () => false,
      appendClientLog = () => {},
      settleVisibleStreamAffordances = () => ({ cleared: false, roots: 0 }),
      settleUnfinishedReasoningPhases = () => 0,
      applyLiveTurnPayload = () => {},
      flushPendingStreamCommit = () => {},
      clearTerminalStreamState = () => {},
      dropReasoningStream = () => {},
      rawHandleComplete = async () => ({ buffered: false, terminal: false }),
      rawHandleError = async () => ({ buffered: false, terminal: false }),
      rawHandleQuestionBatch = async () => ({ buffered: false, terminal: false }),
      settleQuestionBatchRowModel = () => {},
      dismissToast,
      chatStreamToastSource,
      // Desktop notifications: told about every settled terminal, after cleanup.
      onTerminal = () => {},
      // A reply paused for the person's answer.
      messageStatus = {},
      getSessionMessages = () => [],
      setSessionMessages = () => {},
      setSessionTurnEventState = () => {},
      clearSessionLiveTurnState = () => false,
      clearChatSendLifecycle = () => false,
      resetThinkingIndicator = () => {},
      isSessionStreaming = () => false,
      queueSessionRender = () => {},
      loadMessages = async () => null,
      dispatchQueuedSendForSession = async () => null,
    } = deps || {};
    const pausedStreams = new Map(); // session id -> its last stream that paused for the person

    function cleanupTerminalStreamState(streamId) {
      clearTerminalStreamState(streamId);
      dropReasoningStream(streamId);
    }

    // The raw handlers finalize the stream (state.pendingStreams loses it), so
    // the stream's message id is read BEFORE they run and handed to onTerminal.
    function readTerminalMessageId(payload) {
      try {
        const streamId = normalizeId(payload?.streamId);
        return streamId ? normalizeId(state?.pendingStreams?.get?.(streamId)) : '';
      } catch (_error) {
        return '';
      }
    }

    function notifyTerminal(kind, payload, result, messageId) {
      try {
        onTerminal({ kind, payload, result, messageId });
      } catch (error) {
        appendClientLog('WARN', 'stream.terminal_notify_failed', {
          streamId: String(payload?.streamId || '').slice(0, 30),
          message: String(error?.message || error || '').slice(0, 200),
        });
      }
    }

    function settleTerminalStreamAffordances(payload) {
      const chatTimeline = getChatTimeline();
      if (!chatTimeline) {
        return { cleared: false, roots: 0 };
      }
      try {
        const sessionId = normalizeId(payload?.sessionId);
        const streamId = normalizeId(payload?.streamId);
        const messageId = streamId ? state.pendingStreams.get(streamId) : '';
        if (!streamId && !messageId && !isCurrentSession(sessionId)) {
          return { cleared: false, roots: 0 };
        }
        return settleVisibleStreamAffordances({
          chatTimeline,
          sessionId,
          streamId,
          messageId,
        });
      } catch (error) {
        appendClientLog('WARN', 'stream.visible_affordance_settle_failed', {
          streamId: String(payload?.streamId || '').slice(0, 30),
          sessionId: String(payload?.sessionId || '').slice(0, 30),
          message: String(error?.message || error || '').slice(0, 200),
        });
        return { cleared: false, roots: 0, failed: true };
      }
    }

    function settleTerminalReasoningPhases(payload) {
      try {
        return settleUnfinishedReasoningPhases(payload);
      } catch (error) {
        appendClientLog('WARN', 'stream.reasoning_phase_terminal_settle_failed', {
          streamId: String(payload?.streamId || '').slice(0, 30),
          sessionId: String(payload?.sessionId || '').slice(0, 30),
          message: String(error?.message || error || '').slice(0, 200),
        });
        return 0;
      }
    }

    async function handleComplete(payload) {
      // Drain any rAF-batched delta before the terminal status flip; otherwise
      // a staged STREAMING patch can fire after rawHandleComplete writes
      // COMPLETE and revert .chat-bubble-streaming, leaving the caret on.
      try { flushPendingStreamCommit(payload?.streamId); } catch (_e) { /* defensive */ }
      // Stamp the live turn's terminal status BEFORE the raw handler renders:
      // the reducer's complete/error branch exists so the Active Turn deck can
      // settle and so the live overlay stops serving pre-terminal rows, but
      // nothing fed terminal events to it — the deck froze on its last live
      // state and the overlay clobbered the canonical error row.
      settleTerminalReasoningPhases(payload);
      try { applyLiveTurnPayload(payload); } catch (_e) { /* defensive */ }
      settleTerminalStreamAffordances(payload);
      const terminalMessageId = readTerminalMessageId(payload);
      const shownBefore = Date.now();
      let result;
      try {
        result = await rawHandleComplete(payload);
        // Only a complete the handler settled clears the session's error toast
        // (a stale or unknown stream's complete, terminal false, is not a
        // recovery), and only a toast shown before this complete began: the
        // handler dispatches a queued send, which may already have failed.
        if (result?.terminal && typeof dismissToast === 'function' && chatStreamToastSource) {
          dismissToast(`${chatStreamToastSource}:${String(payload?.sessionId || payload?.streamId || 'active')}`, { shownBefore });
        }
        return result;
      } finally {
        cleanupTerminalStreamState(payload?.streamId);
        notifyTerminal('complete', payload, result, terminalMessageId);
      }
    }

    async function handleError(payload) {
      try { flushPendingStreamCommit(payload?.streamId); } catch (_e) { /* defensive */ }
      settleTerminalReasoningPhases(payload);
      try { applyLiveTurnPayload(payload); } catch (_e) { /* defensive */ }
      settleTerminalStreamAffordances(payload);
      const terminalMessageId = readTerminalMessageId(payload);
      let result;
      try {
        result = await rawHandleError(payload);
        // Stopped or discarded while it was paused: its stream ended at the pause, so the handler took this for a late
        // terminal and left the queue to a live turn. There is none.
        const sessionId = normalizeId(payload?.sessionId);
        const wasPaused = pausedStreams.get(sessionId) === normalizeId(payload?.streamId) && pausedStreams.delete(sessionId);
        if (wasPaused && !isCurrentSession(sessionId) && !isSessionStreaming(sessionId)) {
          await dispatchQueuedSendForSession(sessionId, { preserveCurrentSessionOnDispatch: true, streamId: payload.streamId });
        }
        return result;
      } finally {
        cleanupTerminalStreamState(payload?.streamId);
        notifyTerminal('error', payload, result, terminalMessageId);
      }
    }

    // A question batch ends the turn as complete does: the live turn is stamped
    // terminal and its open reasoning settles before the card renders.
    async function handleQuestionBatch(payload, callOptions) {
      try { flushPendingStreamCommit(payload?.streamId); } catch (_e) { /* defensive */ }
      settleTerminalReasoningPhases(payload);
      try { applyLiveTurnPayload({ ...payload, type: 'complete', status: 'complete' }); } catch (_e) { /* defensive */ }
      settleTerminalStreamAffordances(payload);
      try {
        const result = await rawHandleQuestionBatch(payload, callOptions);
        if (result?.terminal) {
          try { settleQuestionBatchRowModel(payload); } catch (_e) { /* defensive */ }
        }
        return result;
      } finally {
        cleanupTerminalStreamState(payload?.streamId);
      }
    }

    // A reply paused for the person's answer carries on later, on a new stream. This one is over but its turn is not:
    // no terminal, no notification, no queued send. The chat is then what a reopened chat with that pause is.
    async function handleRuntimePaused(payload) {
      const sessionId = normalizeId(payload?.sessionId);
      const streamId = normalizeId(payload?.streamId);
      if (!sessionId || !streamId) return { buffered: false, terminal: false };
      try { flushPendingStreamCommit(streamId); } catch (_e) { /* defensive */ }
      settleTerminalReasoningPhases(payload);
      settleTerminalStreamAffordances(payload);
      const rows = getSessionMessages(sessionId) || [];
      const isOpen = (row) => normalizeId(row?.streamId) === streamId && row.status === messageStatus.STREAMING;
      if (rows.some(isOpen)) {
        setSessionMessages(sessionId, rows.map((row) => (isOpen(row)
          ? { ...row, status: messageStatus.COMPLETE, agent_status: null, agent_status_steps: [] } : row)), `session_${sessionId}`);
      }
      resetThinkingIndicator(sessionId, streamId);
      cleanupTerminalStreamState(streamId);
      pausedStreams.set(sessionId, streamId);
      void state?.runtimeSendController?.refreshSessionRows?.(sessionId, { fresh: true }); // what the card and the strip read
      // A newer reply of this chat owns its lifecycle and its rows.
      if (!isSessionStreaming(sessionId)) {
        clearChatSendLifecycle(sessionId);
        const turnClock = state?.turnClockBySession?.get(sessionId);
        if (turnClock && turnClock.endedAt == null) turnClock.endedAt = Date.now();
        const held = getSessionMessages(sessionId);
        const stored = await Promise.resolve().then(() => loadMessages(sessionId)).catch(() => null);
        if (Array.isArray(stored?.data) && stored.data.length > 0 && getSessionMessages(sessionId) === held) { // else: something was sent meanwhile
          setSessionMessages(sessionId, stored.data, `session_${sessionId}`);
          setSessionTurnEventState(sessionId, {
            turnEventLogVersion: Number(stored.turn_event_log_version || 0),
            turnEvents: Array.isArray(stored.turn_events) ? stored.turn_events : [],
            activeTurn: null,
          });
          clearSessionLiveTurnState(sessionId);
        }
      }
      queueSessionRender(sessionId, { messages: true, header: true, composer: true, composerStatus: true, sessions: true });
      return { buffered: false, terminal: true };
    }

    return { handleComplete, handleError, handleQuestionBatch, handleRuntimePaused };
  }

  return { createTerminalSettleHandlers };
});
