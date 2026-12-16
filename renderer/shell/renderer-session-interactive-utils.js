(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSessionInteractiveUtils = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const MAX_INTERACTIVE_ID_CHARS = 128;
  const MAX_CONTINUATION_TOKEN_TIMESTAMP_CHARS = 40;

  function normalizeStrictContinuationId(value) {
    if (typeof value !== 'string') {
      return '';
    }
    const id = value.trim();
    return id && id.length <= MAX_INTERACTIVE_ID_CHARS ? id : '';
  }

  function normalizeContinuationIssuedAt(value) {
    if (typeof value !== 'string') {
      return '';
    }
    const issuedAt = value.trim();
    if (
      !issuedAt
      || issuedAt.length > MAX_CONTINUATION_TOKEN_TIMESTAMP_CHARS
      || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(issuedAt)
    ) {
      return '';
    }
    const timestampMs = Date.parse(issuedAt);
    return Number.isFinite(timestampMs) ? new Date(timestampMs).toISOString() : '';
  }

  function normalizeQuestionBatchContinuationToken(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return null;
    }
    const tokenId = normalizeStrictContinuationId(value.token_id);
    const sessionId = normalizeStrictContinuationId(value.session_id);
    const sessionIncarnation = normalizeStrictContinuationId(value.session_incarnation);
    const batchId = normalizeStrictContinuationId(value.batch_id);
    const priorGeneration = value.prior_generation;
    const issuedAt = normalizeContinuationIssuedAt(value.issued_at);
    if (
      !tokenId
      || !sessionId
      || !sessionIncarnation
      || !batchId
      || !Number.isSafeInteger(priorGeneration)
      || priorGeneration <= 0
      || typeof value.consumed !== 'boolean'
      || !issuedAt
    ) {
      return null;
    }
    return {
      token_id: tokenId,
      session_id: sessionId,
      session_incarnation: sessionIncarnation,
      batch_id: batchId,
      prior_generation: priorGeneration,
      consumed: value.consumed,
      issued_at: issuedAt,
    };
  }

  // The interactive question-batch lifecycle of one renderer session store: batch
  // normalization, stale/orphan detection and cleanup, drafts, and answer prompts.
  // `getSessionMessages` and `resolveSessionId` come from the session manager that owns
  // the message store.
  function createInteractiveBatchController(deps) {
    const { state, resolveSessionId, getSessionMessages } = deps;
    const pendingBatchClearBySession = new Map();
    let disposed = false;

    const DEFAULT_INTERACTIVE_BATCH_ORPHAN_TIMEOUT_MS = 30 * 60 * 1000;
    const {
      INTERACTIVE_SEQUENCE_IDLE,
      INTERACTIVE_SEQUENCE_STRUCTURED_ACTIVE,
      INTERACTIVE_SEQUENCE_FALLBACK_REQUESTED,
      MAX_INTERACTIVE_ROUNDS,
      INTERACTIVE_BATCH_ORPHAN_TIMEOUT_MS = DEFAULT_INTERACTIVE_BATCH_ORPHAN_TIMEOUT_MS,
    } = deps.constants;

    const {
      isInteractiveOtherTrigger,
      getActiveSession,
      patchSessionSummary,
      appendClientLog = function noopAppendClientLog() {},
    } = deps.callbacks;

    function normalizeInteractiveSequenceState(value) {
      const token = String(value || '').trim().toLowerCase();
      if (token === INTERACTIVE_SEQUENCE_STRUCTURED_ACTIVE || token === INTERACTIVE_SEQUENCE_FALLBACK_REQUESTED) {
        return token;
      }
      return INTERACTIVE_SEQUENCE_IDLE;
    }

    function normalizePendingQuestionBatch(batch) {
      if (!batch || typeof batch !== 'object' || Array.isArray(batch)) {
        return null;
      }
      const batchId = String(batch.batch_id || '').trim();
      const introText = String(batch.intro_text || '').trim();
      const parsedRoundIndex = Number(batch.round_index || 1);
      const roundIndex = Number.isFinite(parsedRoundIndex) && parsedRoundIndex > 0
        ? Math.max(1, Math.floor(parsedRoundIndex))
        : 1;
      const questions = Array.isArray(batch.questions)
        ? batch.questions
            .map((question) => {
              if (!question || typeof question !== 'object' || Array.isArray(question)) {
                return null;
              }
              const questionId = String(question.id || '').trim();
              const prompt = String(question.prompt || '').trim();
              if (!questionId || !prompt) {
                return null;
              }
              const options = Array.isArray(question.options)
                ? question.options
                    .map((option) => {
                      if (!option || typeof option !== 'object' || Array.isArray(option)) {
                        return null;
                      }
                      const optionId = String(option.id || '').trim();
                      const label = String(option.label || '').trim();
                      return optionId && label ? { id: optionId, label } : null;
                    })
                    .filter(Boolean)
                : [];
              if (!options.length) {
                return null;
              }
              return { id: questionId, prompt, options };
            })
            .filter(Boolean)
        : [];
      if (!batchId || !questions.length) {
        return null;
      }
      const continuationToken = normalizeQuestionBatchContinuationToken(batch.continuation_token);
      return {
        batch_id: batchId,
        round_index: roundIndex,
        intro_text: introText,
        questions,
        ...(continuationToken?.batch_id === batchId
          ? { continuation_token: continuationToken }
          : {}),
      };
    }

    function getPendingQuestionBatch(session) {
      const s = session !== undefined ? session : getActiveSession();
      return normalizePendingQuestionBatch(s && s.pending_question_batch);
    }

    function getInteractiveSequenceState(session) {
      const s = session !== undefined ? session : getActiveSession();
      return normalizeInteractiveSequenceState(s && s.interactive_sequence_state);
    }

    function hasStalePendingQuestionBatch(sessionId) {
      const sid = resolveSessionId(sessionId || state.currentSessionId);
      const session = state.sessions.find((entry) => resolveSessionId(entry?.id) === sid) || null;
      const batch = getPendingQuestionBatch(session);
      if (!batch) {
        return false;
      }
      const sequenceState = getInteractiveSequenceState(session);
      if (sequenceState === INTERACTIVE_SEQUENCE_STRUCTURED_ACTIVE) {
        return false;
      }
      if (sequenceState === INTERACTIVE_SEQUENCE_FALLBACK_REQUESTED) {
        return true;
      }
      const messages = getSessionMessages(sid);
      if (!messages.length) {
        return false;
      }
      const recapForRound = messages.find(
        (message) =>
          String(message?.kind || '') === 'interactive_round_recap' &&
          Number(message?.interactive_round_recap?.round_index || 0) >= Number(batch.round_index || 0)
      );
      if (recapForRound) {
        return true;
      }
      const batchIndex = messages.findIndex(
        (message) =>
          String(message?.kind || '') === 'question_batch' &&
          String(message?.interactive_batch?.batch_id || '') === String(batch.batch_id || '')
      );
      return batchIndex !== -1 && batchIndex < messages.length - 1;
    }

    function hasOrphanedPendingQuestionBatch(sessionId) {
      const sid = resolveSessionId(sessionId || state.currentSessionId);
      const session = state.sessions.find((entry) => resolveSessionId(entry?.id) === sid) || null;
      const batch = getPendingQuestionBatch(session);
      if (!batch || !(state.interactiveDraftsBySession instanceof Map)) {
        return false;
      }
      const draft = state.interactiveDraftsBySession.get(resolveSessionId(sid));
      if (!draft || draft.parkedByEviction
        || String(draft.batchId || '').trim() !== String(batch.batch_id || '').trim()) {
        return false;
      }
      const timeoutMs = Number.isFinite(Number(INTERACTIVE_BATCH_ORPHAN_TIMEOUT_MS))
        ? Math.max(0, Number(INTERACTIVE_BATCH_ORPHAN_TIMEOUT_MS))
        : DEFAULT_INTERACTIVE_BATCH_ORPHAN_TIMEOUT_MS;
      const touchedAt = Number.isFinite(Number(draft.lastTouchedAtMs))
        ? Number(draft.lastTouchedAtMs)
        : Number(draft.createdAtMs || Date.now());
      return (Date.now() - touchedAt) >= timeoutMs;
    }

    function getSessionPreferenceSetter() {
      const windowRef = typeof window !== 'undefined' ? window : null;
      const sessionsApi = windowRef?.jennyShell?.sessions || null;
      return sessionsApi && typeof sessionsApi.setPreferences === 'function'
        ? sessionsApi.setPreferences.bind(sessionsApi)
        : null;
    }

    function logBatchPersistFailure(sessionId, eventName, reason, error) {
      const details = { sessionId, reason };
      if (error && error.name) {
        details.errorName = String(error.name).slice(0, 80);
      }
      appendClientLog('WARN', eventName, details);
    }

    async function persistClearedPendingQuestionBatch(sessionId, preferences, eventName) {
      const setPreferences = getSessionPreferenceSetter();
      if (!setPreferences) {
        logBatchPersistFailure(sessionId, eventName, 'set_preferences_unavailable');
        return false;
      }
      try {
        const persisted = await setPreferences(sessionId, preferences);
        if (disposed) return false;
        if (!persisted || typeof persisted !== 'object' || Array.isArray(persisted)) {
          logBatchPersistFailure(sessionId, eventName, 'persistence_unconfirmed');
          return false;
        }
        return true;
      } catch (error) {
        if (!disposed) logBatchPersistFailure(sessionId, eventName, 'set_preferences_failed', error);
        return false;
      }
    }

    async function performPendingQuestionBatchClear(sid) {
      const activeSession = state.sessions.find((session) => resolveSessionId(session?.id) === sid);
      const orphaned = hasOrphanedPendingQuestionBatch(sid);
      if (!activeSession || (!hasStalePendingQuestionBatch(sid) && !orphaned)) {
        return false;
      }
      const batchId = String(activeSession.pending_question_batch?.batch_id || '').trim();
      const persistFailureEvent = orphaned
        ? 'interactive.batch_orphan_persist_failed'
        : 'interactive.batch_stale_persist_failed';
      const persisted = await persistClearedPendingQuestionBatch(sid, {
        pending_question_batch: null,
        interactive_sequence_state: INTERACTIVE_SEQUENCE_IDLE,
        interactive_round_count: 0,
      }, persistFailureEvent);
      if (!persisted || disposed) return false;
      const currentSession = state.sessions.find((session) => resolveSessionId(session?.id) === sid);
      if (String(currentSession?.pending_question_batch?.batch_id || '').trim() !== batchId) {
        appendClientLog('WARN', 'interactive.batch_cleanup_result_stale', { sessionId: sid });
        return false;
      }
      patchSessionSummary(sid, {
        pending_question_batch: null,
        interactive_sequence_state: INTERACTIVE_SEQUENCE_IDLE,
        interactive_round_count: 0,
      });
      clearInteractiveDraft(sid);
      if (orphaned) {
        appendClientLog('WARN', 'interactive.batch_orphan_cleared', {
          sessionId: sid,
          batchId,
        });
      }
      return true;
    }

    function clearStalePendingQuestionBatch(sessionId) {
      const sid = resolveSessionId(sessionId || state.currentSessionId);
      if (disposed || !sid) return Promise.resolve(false);
      const pending = pendingBatchClearBySession.get(sid);
      if (pending) return pending;
      const operation = performPendingQuestionBatchClear(sid).finally(() => {
        if (pendingBatchClearBySession.get(sid) === operation) pendingBatchClearBySession.delete(sid);
      });
      pendingBatchClearBySession.set(sid, operation);
      return operation;
    }

    function dispose() {
      disposed = true;
      pendingBatchClearBySession.clear();
    }

    function clearInteractiveDraft(sessionId) {
      if (sessionId) {
        state.interactiveDraftsBySession.delete(resolveSessionId(sessionId));
      }
    }

    function ensureInteractiveDraft(batch, sessionId) {
      const normalizedBatch = normalizePendingQuestionBatch(batch);
      const key = resolveSessionId(sessionId || state.currentSessionId || '');
      if (!normalizedBatch || !key) {
        return null;
      }
      const existing = state.interactiveDraftsBySession.get(key);
      if (existing && existing.batchId === normalizedBatch.batch_id) {
        const touchedAt = Date.now();
        if (existing.parkedByEviction) { // reopened after cache eviction: the orphan clock starts again
          delete existing.parkedByEviction;
          existing.lastTouchedAtMs = touchedAt;
        }
        if (!Number.isFinite(Number(existing.createdAtMs))) {
          existing.createdAtMs = touchedAt;
        }
        if (!Number.isFinite(Number(existing.lastTouchedAtMs))) {
          existing.lastTouchedAtMs = touchedAt;
        }
        const maxIndex = Math.max(normalizedBatch.questions.length - 1, 0);
        existing.activeQuestionIndex = Math.min(
          Math.max(Number(existing.activeQuestionIndex) || 0, 0),
          maxIndex
        );
        existing.customTextByQuestionId = existing.customTextByQuestionId || {};
        existing.customModeByQuestionId = existing.customModeByQuestionId || {};
        existing.skippedByQuestionId = existing.skippedByQuestionId || {};
        return existing;
      }
      const createdAtMs = Date.now();
      const draft = {
        batchId: normalizedBatch.batch_id,
        selections: {},
        activeQuestionIndex: 0,
        customTextByQuestionId: {},
        customModeByQuestionId: {},
        skippedByQuestionId: {},
        createdAtMs,
        lastTouchedAtMs: createdAtMs,
      };
      state.interactiveDraftsBySession.set(key, draft);
      return draft;
    }

    function getInteractiveDraft(batch, sessionId) {
      const normalizedBatch = normalizePendingQuestionBatch(batch);
      const key = resolveSessionId(sessionId || state.currentSessionId || '');
      if (!normalizedBatch || !key) {
        return null;
      }
      return ensureInteractiveDraft(normalizedBatch, key);
    }

    function buildInteractiveQuestionBatchSummary(batch) {
      const normalizedBatch = normalizePendingQuestionBatch(batch);
      if (!normalizedBatch) {
        return '';
      }
      const lines = [];
      if (normalizedBatch.intro_text) {
        lines.push(normalizedBatch.intro_text);
      }
      normalizedBatch.questions.forEach((question, index) => {
        const options = question.options.map((option) => option.label).join(' / ');
        lines.push(`${index + 1}. ${question.prompt}${options ? ` (${options})` : ''}`);
      });
      return lines.join('\n').trim();
    }

    function buildInteractiveQuestionBatchVisibleText(batch) {
      return buildInteractiveQuestionBatchSummary(batch);
    }

    function shouldForceInteractiveGuardrail(batch) {
      const normalizedBatch = normalizePendingQuestionBatch(batch);
      return Boolean(normalizedBatch && Number(normalizedBatch.round_index || 0) >= MAX_INTERACTIVE_ROUNDS);
    }

    function buildInteractiveSelectedAnswers(batch, draft) {
      const normalizedBatch = normalizePendingQuestionBatch(batch);
      if (!normalizedBatch || !draft) {
        return [];
      }
      return normalizedBatch.questions
        .map((question) => {
          const optionId = String(draft.selections[question.id] || '').trim();
          if (!optionId) {
            return null;
          }
          if (isInteractiveOtherTrigger(question, optionId)) {
            const customText = String(draft.customTextByQuestionId?.[question.id] || '').trim();
            if (!customText || draft.customModeByQuestionId?.[question.id]) {
              return null;
            }
            return { question_id: question.id, option_id: '', text: customText };
          }
          return { question_id: question.id, option_id: optionId, text: '' };
        })
        .filter(Boolean);
    }

    function buildInteractiveAnswerPrompt(batch, answers, freeformText) {
      const normalizedBatch = normalizePendingQuestionBatch(batch);
      const freeform = String(freeformText || '').trim();
      if (freeform) {
        return freeform;
      }
      if (!normalizedBatch || !Array.isArray(answers) || !answers.length) {
        return '';
      }
      return normalizedBatch.questions
        .map((question) => {
          const answer = answers.find((entry) => entry.question_id === question.id);
          if (!answer) {
            return null;
          }
          const option = question.options.find((entry) => entry.id === answer.option_id);
          return String(option && option.label || answer.text || '').trim() || null;
        })
        .filter(Boolean)
        .join('\n');
    }
    return {
      normalizePendingQuestionBatch,
      getPendingQuestionBatch,
      getInteractiveSequenceState,
      hasStalePendingQuestionBatch,
      hasOrphanedPendingQuestionBatch,
      clearStalePendingQuestionBatch,
      dispose,
      clearInteractiveDraft,
      ensureInteractiveDraft,
      getInteractiveDraft,
      buildInteractiveQuestionBatchSummary,
      buildInteractiveQuestionBatchVisibleText,
      shouldForceInteractiveGuardrail,
      buildInteractiveSelectedAnswers,
      buildInteractiveAnswerPrompt,
    };
  }

  return { createInteractiveBatchController };
});
