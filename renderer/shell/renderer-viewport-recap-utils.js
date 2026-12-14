(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererViewportRecapUtils = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function createViewportRecapUtils(deps) {
    const {
      state,
      chatTimeline,
      escapeSelectorValue,
      getCurrentMessageById,
      renderMessages,
      getCurrentSessionMessages,
      isMapLike,
      isSetLike,
      buildInteractiveRecapViewModel,
    } = deps;
    // The pane's own session (split view); default is the single-pane currentSessionId.
    const getSessionId = typeof deps.getSessionId === 'function' ? deps.getSessionId : () => state.currentSessionId;

    function ensureInteractiveRecapExpandedMap() {
      if (!isMapLike(state.ui.interactiveRecapExpandedBySession)) {
        state.ui.interactiveRecapExpandedBySession = new Map();
      }
      return state.ui.interactiveRecapExpandedBySession;
    }

    function getInteractiveRecapExpandedSet(sessionId, options = {}) {
      const resolvedSessionId = String(sessionId || '').trim();
      if (!resolvedSessionId) {
        return null;
      }
      const expandedBySession = ensureInteractiveRecapExpandedMap();
      if (expandedBySession.has(resolvedSessionId)) {
        return expandedBySession.get(resolvedSessionId);
      }
      if (options.create) {
        const createdSet = new Set();
        expandedBySession.set(resolvedSessionId, createdSet);
        return createdSet;
      }
      return null;
    }

    function resolveInteractiveRecapModel(message) {
      if (!message || String(message.kind || '') !== 'interactive_round_recap') {
        return null;
      }
      if (typeof buildInteractiveRecapViewModel === 'function') {
        return buildInteractiveRecapViewModel(message);
      }
      const recap = message && message.interactive_round_recap && typeof message.interactive_round_recap === 'object'
        ? message.interactive_round_recap
        : null;
      if (!recap) {
        return null;
      }
      const items = Array.isArray(recap.items) ? recap.items : [];
      const questionSummaries = items
        .map((item, index) => {
          if (!item || typeof item !== 'object' || Array.isArray(item)) {
            return null;
          }
          const prompt = String(item.prompt || item.question || item.question_text || '').trim();
          const answerLabel = String(item.answer_label || item.answer || item.selection_label || '').trim();
          if (!prompt && !answerLabel) {
            return null;
          }
          return {
            questionId: String(item.question_id || item.id || `q${index + 1}`).trim(),
            prompt,
            answerLabel,
          };
        })
        .filter(Boolean);
      const parsedAnswerCount = Number(recap.answer_count);
      const askedCount = Number.isFinite(parsedAnswerCount) && parsedAnswerCount > 0
        ? Math.max(1, Math.floor(parsedAnswerCount))
        : questionSummaries.length;
      if (askedCount < 1 && !questionSummaries.length) {
        return null;
      }
      const turnId = String(recap.turn_id || recap.turnId || message.turn_id || message.turnId || '').trim();
      const requestId = String(
        recap.request_id || recap.requestId || message.request_id || message.requestId || message.streamId || ''
      ).trim();
      const batchId = String(recap.batch_id || recap.batchId || '').trim();
      const parsedRoundIndex = Number(recap.round_index);
      const roundIndex = Number.isFinite(parsedRoundIndex) && parsedRoundIndex > 0
        ? Math.floor(parsedRoundIndex)
        : 0;
      const keyParts = [];
      if (turnId) keyParts.push(`turn:${turnId}`);
      if (requestId) keyParts.push(`request:${requestId}`);
      if (batchId) keyParts.push(`batch:${batchId}`);
      if (roundIndex > 0) keyParts.push(`round:${roundIndex}`);
      return {
        recapId: keyParts.length
          ? `interactive-recap:${keyParts.join('|')}`
          : `interactive-recap:message:${String(message.id || '').trim()}`,
        askedCount,
        questionSummaries,
        sourceMessageRefs: [],
        isPartial: String(message.status || '').trim() === 'streaming',
      };
    }

    function findInteractiveRecapModelById(recapId, messages) {
      const targetRecapId = String(recapId || '').trim();
      if (!targetRecapId) {
        return null;
      }
      const sourceMessages = Array.isArray(messages) ? messages : [];
      for (let index = sourceMessages.length - 1; index >= 0; index -= 1) {
        const recapModel = resolveInteractiveRecapModel(sourceMessages[index]);
        if (recapModel && String(recapModel.recapId || '') === targetRecapId) {
          return recapModel;
        }
      }
      return null;
    }

    function isInteractiveRoundRecapExpanded(recapId, sessionId) {
      const expandedSet = getInteractiveRecapExpandedSet(
        String(sessionId || getSessionId() || '').trim()
      );
      if (!expandedSet) {
        return false;
      }
      return expandedSet.has(String(recapId || '').trim());
    }

    function pruneInteractiveRoundRecapExpansionState(sessionId, messages) {
      const resolvedSessionId = String(sessionId || '').trim();
      if (!resolvedSessionId) {
        return;
      }
      const expandedBySession = ensureInteractiveRecapExpandedMap();
      const expandedSet = expandedBySession.get(resolvedSessionId);
      if (!isSetLike(expandedSet) || expandedSet.size === 0) {
        return;
      }
      const sourceMessages = Array.isArray(messages) ? messages : [];
      const validRecapIds = new Set();
      for (let index = 0; index < sourceMessages.length; index += 1) {
        const recapModel = resolveInteractiveRecapModel(sourceMessages[index]);
        if (recapModel && recapModel.recapId) {
          validRecapIds.add(String(recapModel.recapId));
        }
      }
      Array.from(expandedSet).forEach((recapId) => {
        if (!validRecapIds.has(String(recapId || ''))) {
          expandedSet.delete(recapId);
        }
      });
      if (!expandedSet.size) {
        expandedBySession.delete(resolvedSessionId);
      }
    }

    function syncInteractiveRecapRows(recapId, sessionId) {
      if (!chatTimeline) {
        return false;
      }
      const normalizedRecapId = String(recapId || '').trim();
      const normalizedSessionId = String(sessionId || getSessionId() || '').trim();
      if (!normalizedRecapId || !normalizedSessionId) {
        return false;
      }
      const expanded = isInteractiveRoundRecapExpanded(normalizedRecapId, normalizedSessionId);
      const selector = `[data-interactive-recap-row][data-recap-id="${escapeSelectorValue(normalizedRecapId)}"]`;
      const rows = chatTimeline.querySelectorAll(selector);
      rows.forEach((row) => {
        row.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        row.classList.toggle('expanded', expanded);
        const recapBlock = row.closest('.interactive-recap-block');
        if (recapBlock) {
          recapBlock.classList.toggle('expanded', expanded);
        }
        const panelId = String(row.getAttribute('aria-controls') || '').trim();
        const panel = panelId
          ? document.getElementById(panelId)
          : row.parentElement?.querySelector('.interactive-recap-panel') || null;
        if (!panel) {
          return;
        }
        panel.classList.toggle('expanded', expanded);
        panel.hidden = !expanded;
      });
      return rows.length > 0;
    }

    function getSessionMessagesForRecap(sessionId) {
      const normalizedSessionId = String(sessionId || '').trim();
      if (!normalizedSessionId) {
        return [];
      }
      if (normalizedSessionId === String(getSessionId() || '').trim()) {
        return getCurrentSessionMessages();
      }
      const messagesBySession = state.messagesBySession;
      if (messagesBySession && typeof messagesBySession.get === 'function') {
        const candidate = messagesBySession.get(normalizedSessionId);
        return Array.isArray(candidate) ? candidate : [];
      }
      return [];
    }

    function findRecapSessionId(recapId, messageId) {
      const normalizedRecapId = String(recapId || '').trim();
      const normalizedMessageId = String(messageId || '').trim();
      const messagesBySession = state.messagesBySession;
      if (!messagesBySession || typeof messagesBySession.entries !== 'function') {
        return '';
      }
      for (const [sessionId, rawMessages] of messagesBySession.entries()) {
        const messages = Array.isArray(rawMessages) ? rawMessages : [];
        const found = messages.some((message) => {
          if (normalizedMessageId && String(message?.id || '').trim() === normalizedMessageId) {
            return true;
          }
          if (!normalizedRecapId || String(message?.kind || '').trim() !== 'interactive_round_recap') {
            return false;
          }
          const recapModel = resolveInteractiveRecapModel(message);
          return String(recapModel?.recapId || '').trim() === normalizedRecapId;
        });
        if (found) {
          return String(sessionId || '').trim();
        }
      }
      return '';
    }

    async function toggleInteractiveRoundRecap(target) {
      const source = target && typeof target === 'object' && !Array.isArray(target)
        ? target
        : { messageId: target };
      const recapId = String(source.recapId || '').trim();
      const messageId = String(source.messageId || '').trim();
      const resolvedSessionId = String(
        source.sessionId
        || getSessionId()
        || state.activeSessionId
        || findRecapSessionId(recapId, messageId)
        || ''
      ).trim();
      if (!resolvedSessionId) {
        return;
      }

      const currentMessages = getSessionMessagesForRecap(resolvedSessionId);
      const recapModel = recapId
        ? findInteractiveRecapModelById(recapId, currentMessages)
        : resolveInteractiveRecapModel(getCurrentMessageById(messageId));
      const resolvedRecapId = String(recapModel?.recapId || recapId || '').trim();
      if (!resolvedRecapId) {
        return;
      }

      const expandedSet = getInteractiveRecapExpandedSet(resolvedSessionId, { create: true });
      if (!expandedSet) {
        return;
      }
      if (expandedSet.has(resolvedRecapId)) {
        expandedSet.delete(resolvedRecapId);
      } else {
        expandedSet.add(resolvedRecapId);
      }
      if (!expandedSet.size) {
        ensureInteractiveRecapExpandedMap().delete(resolvedSessionId);
      }
      const syncedExistingRows = syncInteractiveRecapRows(resolvedRecapId, resolvedSessionId);
      if (!syncedExistingRows) {
        renderMessages();
      }
    }

    /* Context-compacted notice disclosure.
       Keyed by message id alone, not by session: the notice is live-only (it
       never enters a persisted message record), so an id cannot outlive the
       messages it belongs to. The flag has to live here rather than on the
       node because the timeline re-renders by innerHTML — that is what used to
       snap the old <details> shut when a second compaction landed mid-turn. */
    function ensureContextCompactionExpandedSet() {
      if (!isSetLike(state.ui.contextCompactionExpanded)) {
        state.ui.contextCompactionExpanded = new Set();
      }
      return state.ui.contextCompactionExpanded;
    }

    function isContextCompactionExpanded(messageId) {
      const resolvedMessageId = String(messageId || '').trim();
      return Boolean(resolvedMessageId && ensureContextCompactionExpandedSet().has(resolvedMessageId));
    }

    /* Immediate feedback without a full timeline re-render, mirroring
       syncInteractiveRecapRows. The state above is what the next render
       stamps back. */
    function syncContextCompactionRows(messageId, expanded) {
      if (!chatTimeline) {
        return;
      }
      // Filtered rather than selected by attribute value: message ids are
      // opaque strings with no selector-safety guarantee.
      const toggles = Array.from(chatTimeline.querySelectorAll('.context-compacted-notice-toggle'))
        .filter((node) => String(node.dataset.messageId || '').trim() === messageId);
      toggles.forEach((toggle) => {
        toggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        const bodyId = String(toggle.getAttribute('aria-controls') || '').trim();
        const body = (bodyId ? toggle.ownerDocument?.getElementById(bodyId) : null)
          || toggle.parentElement?.querySelector('.context-compacted-notice-body')
          || null;
        if (body) {
          body.hidden = !expanded;
        }
      });
    }

    function toggleContextCompactionDetails(messageId) {
      const resolvedMessageId = String(messageId || '').trim();
      if (!resolvedMessageId) {
        return;
      }
      const expandedIds = ensureContextCompactionExpandedSet();
      const expanded = !expandedIds.has(resolvedMessageId);
      if (expanded) {
        expandedIds.add(resolvedMessageId);
      } else {
        expandedIds.delete(resolvedMessageId);
      }
      syncContextCompactionRows(resolvedMessageId, expanded);
      // The height change is the reader's own: no anchor restore may undo it.
      if (typeof deps.onLayoutToggle === 'function') deps.onLayoutToggle();
    }

    return {
      isInteractiveRoundRecapExpanded,
      pruneInteractiveRoundRecapExpansionState,
      toggleInteractiveRoundRecap,
      isContextCompactionExpanded,
      toggleContextCompactionDetails,
    };
  }

  return {
    createViewportRecapUtils,
  };
});
