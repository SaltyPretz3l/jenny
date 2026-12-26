(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSendFlowHelpers = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const sendOutboxModule = (typeof globalThis !== 'undefined' && globalThis.rendererSendOutbox)
    || (typeof require === 'function' ? require('./renderer-send-outbox') : null);
  if (!sendOutboxModule || typeof sendOutboxModule.getOrCreateSendOutbox !== 'function') {
    throw new Error('renderer-send-outbox must load before renderer-send-flow-helpers');
  }
  const { getOrCreateSendOutbox } = sendOutboxModule;
  const UNSAFE_JSON_CLONE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

  function clipSessionTitle(value) {
    const normalized = String(value || '').replace(/\s+/g, ' ').trim();
    if (!normalized) {
      return 'New Chat';
    }
    return normalized.length > 80 ? `${normalized.slice(0, 77).trim()}...` : normalized;
  }

  function createOptimisticSessionId() {
    return `session_local_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;
  }

  function createTraceToken() {
    return `trace_${Date.now()}_${Math.random().toString(16).slice(2, 14)}`;
  }

  function cloneJsonLike(value, seen = new WeakSet()) {
    if (!value || typeof value !== 'object') return value;
    if (seen.has(value)) return null;
    seen.add(value);

    let clone;
    if (Array.isArray(value)) {
      clone = value.map((entry) => cloneJsonLike(entry, seen));
    } else {
      clone = {};
      for (const [key, entry] of Object.entries(value)) {
        if (UNSAFE_JSON_CLONE_KEYS.has(key)) continue;
        clone[key] = cloneJsonLike(entry, seen);
      }
    }
    seen.delete(value);
    return clone;
  }

  function cloneQueuedAttachments(entries) {
    return cloneJsonLike(Array.isArray(entries) ? entries : []);
  }

  function buildOptimisticAttachmentMetadata(entries) {
    return (Array.isArray(entries) ? entries : []).map((entry) =>
      String(entry?.kind || '').trim() === 'image'
        ? {
            id: entry.id,
            kind: 'image',
            displayName: entry.displayName,
            mimeType: entry.mimeType,
            sizeBytes: entry.sizeBytes,
            width: entry.width,
            height: entry.height,
            assetPath: entry.assetPath,
            sourceKind: entry.sourceKind,
          }
        : String(entry?.kind || '').trim() === 'video'
          ? {
              id: entry.id,
              kind: 'video',
              displayName: entry.displayName,
              mimeType: entry.mimeType,
              sizeBytes: entry.sizeBytes,
              durationMs: entry.durationMs,
              width: entry.width,
              height: entry.height,
              stillCount: entry.stillCount,
              hasSound: entry.hasSound,
              assetPath: entry.assetPath,
              sourceKind: entry.sourceKind,
            }
        : String(entry?.kind || '').trim() === 'audio'
          ? {
              id: entry.id,
              kind: 'audio',
              displayName: entry.displayName,
              mimeType: entry.mimeType,
              sizeBytes: entry.sizeBytes,
              durationMs: entry.durationMs,
              assetPath: entry.assetPath,
              sourceKind: entry.sourceKind,
              transcriptText: entry.transcriptText,
              transcriptStatus: entry.transcriptStatus,
              transcriptLanguage: entry.transcriptLanguage,
            }
        : {
            id: entry.id,
            kind: 'text',
            displayName: entry.displayName,
            promptName: entry.promptName,
            extension: entry.extension,
            sizeBytes: entry.sizeBytes,
            truncated: Boolean(entry.truncated || entry.budgetTruncated),
          }
    );
  }

  function buildDurableFailureMessage(error, sessionId, createNormalizedMessage) {
    const candidate = error && typeof error === 'object' ? error : {};
    const errorCode = String(candidate.error_code || candidate.code || '').trim() || 'CMP-CHAT-0002';
    const retryable = candidate.retryable !== false;
    const category = String(candidate.category || 'transport').trim() || 'transport';
    const normalizedSessionId = String(sessionId || '').trim();
    const extra = {
      id: `assistant_failed_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`,
      status: 'error',
        stream_error: String(candidate.message || error || jt('error.chat.streamFailed', 'Chat stream failed.')),
      error_code: errorCode,
      retryable,
      category,
      session_id: normalizedSessionId,
      finalizedAt: new Date().toISOString(),
      reasoning: { source: 'none', entries: [] },
    };
    if (typeof createNormalizedMessage === 'function') {
      return createNormalizedMessage('assistant', '', extra);
    }
    return { role: 'assistant', content: '', ...extra };
  }

  function buildSendFailureMetadata(error, { restoredToComposer = false, failedPayloadId = '' } = {}) {
    const candidate = error && typeof error === 'object' ? error : {};
    const errorCode = String(candidate.error_code || candidate.code || '').trim() || 'CMP-CHAT-0002';
    const retryable = candidate.retryable !== false;
    const category = String(candidate.category || 'transport').trim() || 'transport';
    return {
      state: 'failed',
      reason: 'start_stream_rejected',
      error_code: errorCode,
      category,
      retryable,
      restored_to_composer: restoredToComposer === true,
      payload_id: String(failedPayloadId || '').trim(),
      failed_at: new Date().toISOString(),
    };
  }

  function getQueuedSendFromState(state, sessionId) {
    const normalizedSessionId = String(sessionId || '').trim();
    return normalizedSessionId ? getOrCreateSendOutbox(state).peek(normalizedSessionId) : null;
  }

  function clearQueuedSendInState(state, sessionId, entry = null) {
    const normalizedSessionId = String(sessionId || '').trim();
    if (!normalizedSessionId) {
      return false;
    }
    const outbox = getOrCreateSendOutbox(state);
    if (entry) return outbox.remove(entry);
    outbox.clearSession(normalizedSessionId);
    return true;
  }

  function stashQueuedSendInState(state, sessionId, payload) {
    const normalizedSessionId = String(sessionId || '').trim();
    if (!normalizedSessionId || !payload) {
      return null;
    }
    return getOrCreateSendOutbox(state).enqueue(normalizedSessionId, {
      prompt: String(payload.prompt || ''),
      attachments: cloneQueuedAttachments(payload.attachments),
      runtimePreferences: payload.runtimePreferences ? cloneJsonLike(payload.runtimePreferences) : null,
      createdAt: Number(payload.createdAt || Date.now()),
      source: String(payload.source || '').trim() || 'send_controller',
      meta: payload.meta && typeof payload.meta === 'object' ? cloneJsonLike(payload.meta) : {},
      status: String(payload.status || 'capturing_context'),
      sourceRevision: Number(payload.sourceRevision) || 0,
      targetSessionIncarnation: String(payload.targetSessionIncarnation || ''),
    });
  }

  function annotateUserSendFailureInStore({ getSessionMessages, setSessionMessages }, sessionId, messageId, metadata) {
    const normalizedSessionId = String(sessionId || '').trim();
    const normalizedMessageId = String(messageId || '').trim();
    if (!normalizedSessionId || !normalizedMessageId || !metadata) {
      return false;
    }
    const messages = getSessionMessages(normalizedSessionId);
    let changed = false;
    const nextMessages = messages.map((message) => {
      if (String(message?.id || '').trim() !== normalizedMessageId) {
        return message;
      }
      changed = true;
      return {
        ...message,
        send_failure: { ...metadata },
      };
    });
    if (changed) {
      setSessionMessages(normalizedSessionId, nextMessages, `session_${normalizedSessionId}`);
    }
    return changed;
  }

  // Rewrite an optimistic user message's id to the backend's deterministic
  // persisted id (`user_<streamId>`) once it is known, so terminal hydration
  // reconciles the bubble by id instead of treating the random `user_local_*`
  // copy as a brand-new row and re-appending it at the tail (the duplicate
  // user-bubble bug). Mirrors the assistant bubble, which already keys off
  // `assistant_<streamId>`. Renames in place to preserve canonical position.
  //
  // This by-id rename is the PRIMARY dedup path; the content-keyed multiset in
  // mergeTerminalHydratedMessages (renderer-stream-handler-terminal.js) is the
  // fallback for when this never ran (e.g. a missing streamId). The two must stay
  // in parity. On a post-adoption failure the caller reassigns
  // optimisticUserMessageId to the renamed id so annotateUserSendFailureInStore
  // (its companion below, keyed on the same id) still targets this row — see the
  // renderer-send-utils.js success block.
  function adoptPersistedUserMessageId({ getSessionMessages, setSessionMessages }, sessionId, optimisticId, persistedId) {
    const normalizedSessionId = String(sessionId || '').trim();
    const normalizedOptimisticId = String(optimisticId || '').trim();
    const normalizedPersistedId = String(persistedId || '').trim();
    if (
      !normalizedSessionId
      || !normalizedOptimisticId
      || !normalizedPersistedId
      || normalizedOptimisticId === normalizedPersistedId
    ) {
      return false;
    }
    const messages = getSessionMessages(normalizedSessionId);
    if (!Array.isArray(messages) || !messages.length) {
      return false;
    }
    const optimisticIndex = messages.findIndex(
      (message) => String(message?.id || '').trim() === normalizedOptimisticId
    );
    if (optimisticIndex === -1) {
      return false;
    }
    const persistedAlreadyPresent = messages.some(
      (message) => String(message?.id || '').trim() === normalizedPersistedId
    );
    let nextMessages;
    if (persistedAlreadyPresent) {
      // Late hydration already landed the persisted twin — drop the optimistic
      // copy instead of renaming so we never create two rows with the same id.
      nextMessages = messages.filter((_message, index) => index !== optimisticIndex);
    } else {
      nextMessages = messages.map((message, index) => {
        if (index !== optimisticIndex) {
          return message;
        }
        return {
          ...message,
          id: normalizedPersistedId,
          // Mirror the backend's deterministic persisted shape, which sets both
          // id and client_message_id to user_<streamId>. No renderer code reads
          // client_message_id today; it is kept consistent so the renamed bubble
          // is a faithful preview of the row terminal hydration replaces it with.
          client_message_id: normalizedPersistedId,
        };
      });
    }
    setSessionMessages(normalizedSessionId, nextMessages, `session_${normalizedSessionId}`);
    return true;
  }

  function summarizeDurableFailurePreview(prompt, failureMessage) {
    const promptPreview = String(prompt || '').trim().slice(0, 160);
    if (promptPreview) {
      return promptPreview;
    }
    return String(failureMessage?.stream_error || '').trim().slice(0, 160);
  }

  // Copied assistant text drops the model's [web:N] markers (copying numbers and sources is deferred).
  function stripCopyMarkers(text, _featureFlags, role) {
    if (role !== 'assistant') return text;
    return (globalThis.rendererCitationChipsUtils || require('./renderer-citation-chips-utils')).stripCitationMarkers(text);
  }

  function resolveMessageCopyText(message, featureFlags) {
    if (!message) return '';
    const segments = Array.isArray(message.visible_segments) ? message.visible_segments : [];
    if (segments.length) {
      const joined = segments
        .map((segment) => String(segment && segment.text || ''))
        .filter((text) => text.length > 0)
        .join('');
      if (joined) {
        return stripCopyMarkers(joined, featureFlags, message.role);
      }
    }
    return stripCopyMarkers(String(message.content || ''), featureFlags, message.role);
  }

  // isDockApprovalSteerActive is injected because send admission and queued dispatch must use the same predicate.
  function createSendQueueGuards(deps = {}) {
    const state = deps.state;
    const multiStreamController = deps.multiStreamController || null;
    const isSessionStreaming = typeof deps.isSessionStreaming === 'function'
      ? deps.isSessionStreaming
      : () => false;
    const hasPendingToolApprovalForSession = typeof deps.hasPendingToolApprovalForSession === 'function'
      ? deps.hasPendingToolApprovalForSession
      : () => false;
    const getPendingQuestionBatch = typeof deps.getPendingQuestionBatch === 'function'
      ? deps.getPendingQuestionBatch
      : () => null;
    const isDockApprovalSteerActive = typeof deps.isDockApprovalSteerActive === 'function'
      ? deps.isDockApprovalSteerActive
      : () => false;
    const chatInput = deps.chatInput;
    const syncComposerInputHeight = typeof deps.syncComposerInputHeight === 'function'
      ? deps.syncComposerInputHeight
      : () => {};
    const syncComposerVisualState = typeof deps.syncComposerVisualState === 'function'
      ? deps.syncComposerVisualState
      : () => {};
    const renderComposerState = typeof deps.renderComposerState === 'function'
      ? deps.renderComposerState
      : () => {};
    const renderMessages = typeof deps.renderMessages === 'function'
      ? deps.renderMessages
      : () => {};

    function isSessionBusy(sessionId) {
      const normalizedSessionId = String(sessionId || '').trim();
      if (!normalizedSessionId) {
        return false;
      }
      if (multiStreamController) {
        // isSessionSendBusy folds streaming + preflight + terminal-post-work
        // into one predicate so every gating site agrees on what "busy" means.
        return multiStreamController.isSessionSendBusy(normalizedSessionId);
      }
      return isSessionStreaming(normalizedSessionId);
    }

    function park(queuedSend) {
      getOrCreateSendOutbox(state).replace(queuedSend, { status: 'needs_review' });
      renderComposerState();
      renderMessages();
    }

    function restoreQueuedSendDraft(sessionId) {
      const queuedSend = getQueuedSendFromState(state, sessionId);
      if (!queuedSend) {
        return null;
      }
      // W2-2b: the session's own queue (pane 0's live array, or another pane's record).
      const sessionQueue = globalThis.rendererComposerSessionState || require('./renderer-composer-session-state');
      const hasNewerComposerWork = Boolean(String(chatInput?.value || '').trim())
        || sessionQueue.getQueuedAttachments(state, sessionId).length > 0
        || Boolean(deps.getImageEditDraftController?.()?.snapshot(sessionId));
      if (hasNewerComposerWork) {
        park(queuedSend);
        return null;
      }
      const imageEdit = queuedSend.meta?.imageEditSnapshot;
      if (imageEdit?.sessionId === sessionId) deps.getImageEditDraftController?.()?.restore(imageEdit);
      chatInput.value = String(queuedSend.prompt || '');
      sessionQueue.setQueuedAttachments(state, sessionId, cloneQueuedAttachments(queuedSend.attachments));
      clearQueuedSendInState(state, sessionId, queuedSend);
      // UIUX-006: a queued-send restore writes straight to the live
      // composer/queue, bypassing the normal capture-on-input path — sync the
      // session-owned record immediately so a later switch away from this
      // session doesn't clobber the just-restored draft with whatever the
      // record last held (or leave it stale relative to the live composer).
      globalThis.rendererComposerSessionStateController?.captureActive(sessionId, 'queued_restore');
      syncComposerInputHeight();
      syncComposerVisualState();
      renderComposerState();
      renderMessages();
      return queuedSend;
    }

    // JB-258: the Stop of a chat the user has left cannot restore its queued follow-up into the live composer,
    // which belongs to another chat; it parks the entry as needs_review instead, so it waits in that chat's queue
    // and is never sent by the next turn's drain. `expectedId` limits it to the entry queued when Stop was pressed.
    // JB-281: the follow-ups queued behind it are parked too: the user is not looking at that chat, so the cancelled
    // turn's terminal must not drain the second one in the head's place.
    function parkQueuedSend(sessionId, expectedId = null) {
      const queuedSend = getQueuedSendFromState(state, sessionId);
      if (!queuedSend || (expectedId && queuedSend.id !== expectedId)) return null;
      if (queuedSend.status !== 'needs_review') park(queuedSend);
      for (const entry of getOrCreateSendOutbox(state).list(sessionId)) {
        if (entry.id !== queuedSend.id && !['needs_review', 'sent', 'taken'].includes(entry.status)) park(entry);
      }
      return queuedSend;
    }

    function canQueueForSession(sessionId) {
      const normalizedSessionId = String(sessionId || '').trim();
      // Derive eligibility from isSessionBusy (streaming | preflight |
      // terminal-post-work) rather than re-enumerating states here — the
      // divergence between this and isSessionBusy is what let sends escape the
      // queue during post-work (and be silently dropped during preflight).
      return Boolean(
        normalizedSessionId
        && isSessionBusy(normalizedSessionId)
        && (!hasPendingToolApprovalForSession(normalizedSessionId) || isDockApprovalSteerActive())
        && !getPendingQuestionBatch()
      );
    }

    return { isSessionBusy, restoreQueuedSendDraft, parkQueuedSend, canQueueForSession };
  }

  function reconcileAcceptedRegenerate(payload = {}, callbacks = {}) {
    const sessionId = String(payload.sessionId || '').trim();
    const sourceMessageId = String(payload.sourceMessageId || '').trim();
    const targetMessageId = String(payload.targetMessageId || '').trim();
    const authoritativeUserMessageId = String(
      payload.startResult?.identity?.userMessageId || ''
    ).trim();
    const currentMessages = [
      ...(callbacks.getSessionMessages?.(sessionId) || []),
    ];
    const sourceIndex = currentMessages.findIndex(
      (message) => String(message?.id || '').trim() === sourceMessageId
        && String(message?.role || '').trim() === 'user'
    );
    const targetIndex = currentMessages.findIndex(
      (message) => String(message?.id || '').trim() === targetMessageId
    );
    if (
      !sessionId
      || !sourceMessageId
      || authoritativeUserMessageId !== sourceMessageId
      || sourceIndex < 0
      || targetIndex <= sourceIndex
    ) {
      callbacks.appendClientLog?.('WARN', 'chat.regenerate_reconcile_skipped', {
        sessionId: sessionId.slice(0, 30),
        sourceMessageId: sourceMessageId.slice(0, 60),
        targetMessageId: targetMessageId.slice(0, 60),
        reason: authoritativeUserMessageId !== sourceMessageId
          ? 'identity_mismatch'
          : sourceIndex < 0
            ? 'source_missing'
            : 'target_missing_or_stale',
      });
      return false;
    }

    // Mirrors the store's re-anchor (session-turn-events.js resolveReanchoredHistory): a row that
    // belongs to no turn moves above the reused prompt instead of landing inside the new turn.
    const isOffTurn = (message) => String(message?.kind || '') === 'memory_note';
    const tail = currentMessages.slice(sourceIndex + 1);
    const nextMessages = [
      ...currentMessages.slice(0, sourceIndex),
      ...tail.filter(isOffTurn),
      currentMessages[sourceIndex],
      ...(payload.failureRetry === true ? tail.filter((message) => !isOffTurn(message)) : []),
    ];
    callbacks.clearProjectionContextCacheForSession?.(sessionId);
    callbacks.setSessionMessages?.(sessionId, nextMessages, `session_${sessionId}`);
    callbacks.patchSessionSummary?.(sessionId, {
      message_count: nextMessages.length,
      last_message_preview: String(nextMessages[nextMessages.length - 1]?.content || '').slice(0, 160),
      updated_at: new Date().toISOString(),
    });
    callbacks.renderAll?.();
    callbacks.appendClientLog?.('INFO', 'chat.regenerate_superseded_turn', {
      sessionId: sessionId.slice(0, 30),
      sourceMessageId: sourceMessageId.slice(0, 60),
      targetMessageId: targetMessageId.slice(0, 60),
      removedMessageCount: currentMessages.length - nextMessages.length,
    });
    return true;
  }

  // ask_user (row 157): the question card waiting in this session's live turn,
  // read like the session list's "Input needed" (renderer-multi-stream-utils.js).
  function findPendingUserQuestionRef(messages, activeStreamId) {
    const streamId = String(activeStreamId || '').trim();
    if (!streamId || !Array.isArray(messages)) return '';
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message?.role === 'user') break;
      const tool = message?.kind === 'tool_use' ? message.tool_call : null;
      if (tool?.tool_name === 'ask_user' && tool.status === 'pending_user_input'
        && tool.parent_stream_id === streamId && !tool.user_questions_stale && !tool.user_questions_withdrawn) {
        const questionRef = String(tool.question_ref || '').trim();
        if (questionRef) return questionRef;
      }
    }
    return '';
  }

  // A message typed while the card waits answers it in the user's own words.
  // Resolves true only when the waiter took it; otherwise the send goes on as usual.
  // With clicked picks on the card (`answers`) the typed text rides along as a note instead.
  const QUESTION_REPLY_MAX_CHARS = 2000; // ask-user-tool.js LIMITS.reply, LIMITS.note
  async function replyToPendingUserQuestions({ questionRef, reply, chat, answers }) {
    const text = String(reply || '').trim();
    const picked = (Array.isArray(answers) ? answers : []).some((entry) => String((Array.isArray(entry?.value) ? entry.value.join('') : entry?.value) || entry?.other || '').trim());
    if (!String(questionRef || '').trim() || (!text && !picked) || text.length > QUESTION_REPLY_MAX_CHARS
      || typeof chat?.answerUserQuestions !== 'function') return false;
    try {
      const payload = picked ? { answers, ...(text ? { note: text } : {}) } : { reply: text };
      return (await chat.answerUserQuestions(questionRef, payload)) === true;
    } catch (_error) {
      return false;
    }
  }

  // The live card in this pane (a pane root or the document): its picks so far, read through the
  // card's own collectors (renderer-user-questions-actions.js). A busy or missing card reads as no picks.
  function readActiveUserQuestionDraft(scope, questionRef) {
    const none = { block: null, answers: [], pickCount: 0 };
    const ref = String(questionRef || '').trim();
    if (!ref || typeof scope?.querySelector !== 'function') return none;
    let block;
    try {
      block = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? scope.querySelector(`.user-questions-block[data-question-ref="${CSS.escape(ref)}"]`)
        : Array.from(scope.querySelectorAll('.user-questions-block')).find((node) => node.getAttribute('data-question-ref') === ref) || null;
    } catch (_error) {
      return none;
    }
    if (!block || block.getAttribute('aria-busy') === 'true') return none;
    const actions = globalThis.rendererUserQuestionsActions
      || (typeof require === 'function' ? tryRequire('./renderer-user-questions-actions') : null);
    if (typeof actions?.collectUserQuestionAnswers !== 'function' || typeof actions?.countUserQuestionPicks !== 'function') return none;
    try {
      const answers = actions.collectUserQuestionAnswers(block);
      return { block, answers: Array.isArray(answers) ? answers : [], pickCount: Number(actions.countUserQuestionPicks(block)) || 0 };
    } catch (_error) {
      return none;
    }
  }
  // The card is locked while its answers are in flight (the card's own toggle).
  function setUserQuestionsDraftBusy(block, busy) {
    const actions = globalThis.rendererUserQuestionsActions
      || (typeof require === 'function' ? tryRequire('./renderer-user-questions-actions') : null);
    actions?.setUserQuestionsBlockBusy?.(block, busy);
  }
  function tryRequire(path) {
    try { return require(path); } catch (_error) { return null; }
  }

  // The default placeholder is kept while swapped out; anything that rewrites it
  // meanwhile (a locale or mode change) wins on restore.
  // Waiting with picks: the typed text is a note on them, not an answer of its own.
  function syncQuestionReplyPlaceholder(input, waiting, pickCount = 0) {
    if (!input?.dataset) return;
    const own = jt('chat.questions.composerPlaceholder', 'Or answer in your own words…');
    const note = jt('chat.questions.composerNotePlaceholder', 'Add a note to your answers…');
    const text = waiting && pickCount > 0 ? note : own;
    const swapped = Object.prototype.hasOwnProperty.call(input.dataset, 'questionReplyDefault');
    if (waiting) {
      if (!swapped) input.dataset.questionReplyDefault = input.placeholder || '';
      else if (input.placeholder !== own && input.placeholder !== note) input.dataset.questionReplyDefault = input.placeholder || '';
      if (input.placeholder !== text) input.placeholder = text;
    } else if (swapped) {
      if (input.placeholder === own || input.placeholder === note) input.placeholder = input.dataset.questionReplyDefault || '';
      delete input.dataset.questionReplyDefault;
    }
  }

  return {
    adoptPersistedUserMessageId,
    annotateUserSendFailureInStore,
    buildDurableFailureMessage,
    buildOptimisticAttachmentMetadata,
    buildSendFailureMetadata,
    clearQueuedSendInState,
    cloneJsonLike,
    cloneQueuedAttachments,
    clipSessionTitle,
    createOptimisticSessionId,
    createSendQueueGuards,
    createTraceToken,
    findPendingUserQuestionRef,
    getQueuedSendFromState,
    getOrCreateSendOutbox,
    QUESTION_REPLY_MAX_CHARS,
    readActiveUserQuestionDraft,
    reconcileAcceptedRegenerate,
    replyToPendingUserQuestions,
    resolveMessageCopyText,
    setUserQuestionsDraftBusy,
    stashQueuedSendInState,
    summarizeDurableFailurePreview,
    syncQuestionReplyPlaceholder,
  };
});
