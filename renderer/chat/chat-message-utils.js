(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.chatMessageUtils = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const _terminalStatusVocabulary = typeof globalThis !== 'undefined' && typeof globalThis.chatTerminalStatusVocabulary !== 'undefined'
    ? globalThis.chatTerminalStatusVocabulary
    : typeof require === 'function' ? require('./chat-terminal-status-vocabulary')
    : null;
  const { normalizeTerminalStatus, coarseRenderStatus } = _terminalStatusVocabulary;
  const _reasoningEntryMergeUtils = typeof globalThis !== 'undefined' && typeof globalThis.rendererReasoningEntryMergeUtils !== 'undefined'
    ? globalThis.rendererReasoningEntryMergeUtils
    : typeof require === 'function' ? require('./renderer-reasoning-entry-merge-utils')
    : null;
  const {
    buildReasoningEntryMergeIndexes,
    isReasoningEntryEdit,
    mergeReasoningEntriesInto,
  } = _reasoningEntryMergeUtils;

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  // Read at call time: the picker's helpers load later in the app.
  const modelNames = () => globalThis.rendererComposerModelPickerUtils || (typeof require === 'function' ? require('./renderer-composer-model-picker-utils') : null);
  const STREAMING_STATUS = 'streaming';
  const COMPLETE_STATUS = 'complete';
  const ERROR_STATUS = 'error';
  const REASONING_STATUS_NONE = 'none';
  const REASONING_STATUS_STREAMING = 'streaming';
  const REASONING_STATUS_COMPLETE = 'complete';
  const REASONING_STATUS_ERROR = 'error';
  const REASONING_SOURCE_PROVIDER = 'provider';
  const REASONING_SOURCE_NONE = 'none';
  const PHASE_KIND_REASONING = 'reasoning';

  function normalizeStatus(status) {
    const trimmed = status == null ? '' : String(status).trim();
    if (!trimmed) {
      // Legacy-hydration default: rows persisted before status was tracked
      // have no status field at all -- callers own this default, not the
      // vocabulary (normalizeTerminalStatus returns '' for absent input).
      return COMPLETE_STATUS;
    }
    // Present-but-unrecognized statuses fail closed to 'unknown' (SP-12) --
    // they no longer silently pass as 'complete'.
    return coarseRenderStatus(normalizeTerminalStatus(trimmed));
  }

  function normalizeReasoningEntry(entry, options) {
    const settings = options || {};
    const source = entry || {};
    const fallbackIndex = Number.isFinite(settings.fallbackIndex) ? settings.fallbackIndex : 0;
    const fallbackTimestamp = String(settings.timestamp || '');
    if (isReasoningEntryEdit(source)) {
      const id = String(source.id || '');
      if (!id) {
        return null;
      }
      const normalized = {
        id,
        baseLength: source.baseLength,
        baseTail: source.baseTail,
        append: source.append,
        timestamp: String(source.timestamp || fallbackTimestamp),
      };
      const thinkingId = source.thinkingId != null ? String(source.thinkingId) : '';
      if (thinkingId) {
        normalized.thinkingId = thinkingId;
      }
      return normalized;
    }
    const text = String(source.text || source.summary || source.content || '').trim();

    if (!text) {
      return null;
    }

    const normalized = {
      id: String(source.id || `reasoning_${fallbackIndex}`),
      text,
      timestamp: String(source.timestamp || fallbackTimestamp),
    };
    const thinkingId = source.thinkingId != null ? String(source.thinkingId) : '';
    if (thinkingId) {
      normalized.thinkingId = thinkingId;
    }
    return normalized;
  }

  // Use the shared ref-counted merge primitive so ID replacements keep content-key indexes synchronized.
  function mergeReasoningEntries(existingEntries, incomingEntries, options) {
    const settings = options || {};
    const sources = []
      .concat(Array.isArray(existingEntries) ? existingEntries : [])
      .concat(Array.isArray(incomingEntries) ? incomingEntries : []);

    const normalizedEntries = [];
    for (let index = 0; index < sources.length; index += 1) {
      const entry = normalizeReasoningEntry(sources[index], {
        fallbackIndex: index,
        timestamp: settings.timestamp,
      });
      if (entry) {
        normalizedEntries.push(entry);
      }
    }

    const { indexById, contentKeyCounts } = buildReasoningEntryMergeIndexes([]);
    const state = { entries: [], indexById, contentKeyCounts };
    return mergeReasoningEntriesInto(state, normalizedEntries);
  }

  function normalizeTranscriptPhase(phase, fallbackIndex, timestamp) {
    const source = phase || {};
    const rawTokensPerSecond = source.tokensPerSecond ?? source.tokens_per_second;
    const phaseId = String(source.phaseId || source.phase_id || `phase_${fallbackIndex}`);
    const phaseKind = String(source.phaseKind || source.phase_kind || '').trim();
    if (!phaseId || !phaseKind) {
      return null;
    }
    return {
      phaseId,
      phaseKind,
      iteration: Number.isFinite(Number(source.iteration))
        ? Math.max(0, Math.floor(Number(source.iteration)))
        : 0,
      thinkingId: String(source.thinkingId || source.thinking_id || ''),
      toolCallId: String(source.toolCallId || source.tool_call_id || ''),
      toolName: String(source.toolName || source.tool_name || ''),
      renderCollapsed: source.renderCollapsed === true || source.render_collapsed === true,
      summary: String(source.summary || '').trim(),
      tokensPerSecond: Number(rawTokensPerSecond) || 0,
      startedAt: String(source.startedAt || source.started_at || timestamp || ''),
      completedAt: String(source.completedAt || source.completed_at || ''),
      entries: mergeReasoningEntries([], source.entries, { timestamp }),
    };
  }

  function normalizeVisibleSegment(segment, fallbackIndex) {
    const source = segment || {};
    const segmentId = String(source.segmentId || source.segment_id || `segment_${fallbackIndex}`);
    if (!segmentId) {
      return null;
    }
    return {
      segmentId,
      phaseId: String(source.phaseId || source.phase_id || ''),
      text: String(source.text || ''),
    };
  }

  function buildVisibleSegmentContent(visibleSegments, fallbackContent) {
    const segments = Array.isArray(visibleSegments) ? visibleSegments : [];
    if (!segments.length) {
      return String(fallbackContent || '');
    }
    return segments.map((segment) => String(segment?.text || '')).join('');
  }

  function normalizeToolStep(toolStep) {
    const source = toolStep || {};
    const callId = String(source.callId || source.call_id || '').trim();
    const toolName = String(source.toolName || source.tool_name || '').trim();
    if (!callId || !toolName) {
      return null;
    }
    return {
      callId,
      toolName,
      toolUseMessageId: String(source.toolUseMessageId || source.tool_use_message_id || ''),
      toolResultMessageId: String(source.toolResultMessageId || source.tool_result_message_id || ''),
      status: String(source.status || 'completed').trim() || 'completed',
    };
  }

  function flattenReasoningEntriesFromPhases(phases, timestamp, fallbackEntries) {
    const flattened = [];
    const phaseList = Array.isArray(phases) ? phases : [];
    for (let index = 0; index < phaseList.length; index += 1) {
      const phase = phaseList[index];
      if (String(phase?.phaseKind || '') !== PHASE_KIND_REASONING) {
        continue;
      }
      flattened.push(...(Array.isArray(phase.entries) ? phase.entries : []));
    }
    const merged = mergeReasoningEntries([], flattened, { timestamp });
    if (merged.length) {
      return merged;
    }
    return mergeReasoningEntries([], fallbackEntries, { timestamp });
  }

  function normalizeReasoningPhases(legacyReasoningPhases, phases, timestamp) {
    const normalizedPhases = Array.isArray(phases)
      ? phases
          .filter((phase) => String(phase?.phaseKind || '') === PHASE_KIND_REASONING)
          .map((phase) => {
            const normalized = {
              phaseId: String(phase.phaseId || ''),
              phaseKind: PHASE_KIND_REASONING,
              iteration: Number(phase.iteration || 0) || 0,
              thinkingId: String(phase.thinkingId || ''),
              toolCallId: String(phase.toolCallId || ''),
              toolName: String(phase.toolName || ''),
              completed: Boolean(phase.completedAt || !phase.startedAt),
              renderCollapsed: phase.renderCollapsed === true,
              startedAt: String(phase.startedAt || ''),
              completedAt: String(phase.completedAt || ''),
            };
            const summary = String(phase.summary || '').trim();
            if (summary) normalized.summary = summary;
            const tokRate = Number(phase.tokensPerSecond);
            if (Number.isFinite(tokRate) && tokRate > 0) normalized.tokensPerSecond = tokRate;
            return normalized;
          })
      : [];
    if (normalizedPhases.length) {
      return normalizedPhases;
    }
    return Array.isArray(legacyReasoningPhases)
      ? legacyReasoningPhases
          .map((phase, index) => {
            const normalized = normalizeTranscriptPhase(phase, index, timestamp);
            if (!normalized || normalized.phaseKind !== PHASE_KIND_REASONING) {
              return null;
            }
            return {
              phaseId: normalized.phaseId,
              phaseKind: normalized.phaseKind,
              iteration: normalized.iteration,
              thinkingId: normalized.thinkingId,
              toolCallId: normalized.toolCallId,
              toolName: normalized.toolName,
              ...(normalized.summary ? { summary: normalized.summary } : {}),
              ...(normalized.tokensPerSecond ? { tokensPerSecond: normalized.tokensPerSecond } : {}),
              completed: Boolean(normalized.completedAt || !normalized.startedAt),
              renderCollapsed: normalized.renderCollapsed === true,
              startedAt: normalized.startedAt,
              completedAt: normalized.completedAt,
            };
          })
          .filter(Boolean)
      : [];
  }

  function normalizeReasoning(reasoning, role, messageStatus, timestamp, phases) {
    if (role !== 'assistant') {
      return {
        available: false,
        status: REASONING_STATUS_NONE,
        source: REASONING_SOURCE_NONE,
        entries: [],
      };
    }

    const entries = flattenReasoningEntriesFromPhases(
      phases,
      timestamp,
      reasoning && reasoning.entries
    );
    const source = entries.length
      ? REASONING_SOURCE_PROVIDER
      : (
        reasoning && reasoning.source === REASONING_SOURCE_PROVIDER
          ? REASONING_SOURCE_PROVIDER
          : REASONING_SOURCE_NONE
      );
    const available = source === REASONING_SOURCE_PROVIDER && entries.length > 0;
    let status = REASONING_STATUS_NONE;

    if (messageStatus === STREAMING_STATUS) {
      status = REASONING_STATUS_STREAMING;
    } else if (messageStatus === ERROR_STATUS && available) {
      status = REASONING_STATUS_ERROR;
    } else if (available) {
      status = REASONING_STATUS_COMPLETE;
    }

    return {
      available,
      status,
      source,
      entries,
    };
  }

  function normalizeInteractiveRoundRecap(recap) {
    if (!recap || typeof recap !== 'object' || Array.isArray(recap)) {
      return null;
    }

    const parsedRoundIndex = Number(recap.round_index || 1);
    const roundIndex = Number.isFinite(parsedRoundIndex) && parsedRoundIndex > 0
      ? Math.max(1, Math.floor(parsedRoundIndex))
      : 1;
    const items = Array.isArray(recap.items)
      ? recap.items
          .map((item) => {
            if (!item || typeof item !== 'object' || Array.isArray(item)) {
              return null;
            }
            const questionId = String(item.question_id || '').trim();
            const prompt = String(item.prompt || '').trim();
            const answerLabel = String(item.answer_label || '').trim();
            if (!questionId || !prompt || !answerLabel) {
              return null;
            }
            return {
              question_id: questionId,
              prompt,
              answer_label: answerLabel,
            };
          })
          .filter(Boolean)
      : [];

    if (!items.length) {
      return null;
    }

    return {
      round_index: roundIndex,
      answer_count: Math.max(1, Number(recap.answer_count) || items.length),
      items,
      collapsed: recap.collapsed !== false,
    };
  }

  function normalizeChatMessage(message, options) {
    const settings = options || {};
    const source = message || {};
    const role = String(source.role || 'assistant');
    const timestamp = String(source.timestamp || settings.timestamp || '');
    const fallbackIdPrefix = String(settings.fallbackIdPrefix || 'message');
    const fallbackIndex = Number.isFinite(settings.fallbackIndex) ? settings.fallbackIndex : 0;
    const id = String(source.id || `${fallbackIdPrefix}_${role}_${fallbackIndex}`);
    const status = normalizeStatus(source.status);
    const phases = Array.isArray(source.phases)
      ? source.phases.map((phase, index) => normalizeTranscriptPhase(phase, index, timestamp)).filter(Boolean)
      : [];
    const visibleSegments = Array.isArray(source.visible_segments)
      ? source.visible_segments.map((segment, index) => normalizeVisibleSegment(segment, index)).filter(Boolean)
      : [];
    const toolSteps = Array.isArray(source.tool_steps)
      ? source.tool_steps.map((toolStep) => normalizeToolStep(toolStep)).filter(Boolean)
      : [];
    const turnId = String(source.turn_id || '').trim() || String(source.turnId || '').trim();
    const content = buildVisibleSegmentContent(visibleSegments, source.content);
    let finalizedAt = source.finalizedAt || null;

    if (role === 'assistant') {
      finalizedAt = status === STREAMING_STATUS ? null : String(finalizedAt || '');
    } else {
      finalizedAt = finalizedAt ? String(finalizedAt) : null;
    }

    return {
      ...source,
      id,
      role,
      content,
      stream_error: source.stream_error ? String(source.stream_error) : '',
      // Preserve explicit terminal_status across re-normalization; deriving it from the coarsened status loses cancellation semantics.
      terminal_status: String(source.terminal_status || source.status || ''),
      terminal_subcode: String(source.terminal_subcode || ''),
      timestamp,
      status,
      finalizedAt,
      ...(turnId ? { turn_id: turnId } : {}),
      parent_stream_id: String(source.parent_stream_id || source.parentStreamId || ''),
      phases,
      visible_segments: visibleSegments,
      tool_steps: toolSteps,
      reasoning: normalizeReasoning(source.reasoning, role, status, timestamp, phases),
      reasoning_phases: normalizeReasoningPhases(source.reasoning_phases, phases, timestamp),
      interactive_round_recap: normalizeInteractiveRoundRecap(source.interactive_round_recap),
    };
  }

  function normalizeChatMessages(messages, options) {
    return Array.isArray(messages)
      ? messages.map((message, index) =>
          normalizeChatMessage(message, {
            ...options,
            fallbackIndex: index,
          })
        )
      : [];
  }

  function getLatestAssistantMessageId(messages) {
    if (!Array.isArray(messages)) {
      return '';
    }

    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      const kind = String(message && message.kind || '');
      if (
        message &&
        message.role === 'assistant' &&
        kind !== 'interactive_round_recap' &&
        kind !== 'slash_command_output' &&
        kind !== 'memory_note'
      ) {
        return String(message.id || '');
      }
    }

    return '';
  }

  function isValidTimestamp(value) {
    return Boolean(value) && Number.isFinite(new Date(value).valueOf());
  }

  function resolveFooterMessage(message, turnMessages, turn) {
    if (!turn) return message;
    const candidates = (turnMessages || []).filter((item) => !item.kind || item.kind === 'assistant_error');
    const latest = candidates.at(-1) || message;
    const error = candidates.findLast((item) => item.kind === 'assistant_error');
    const outcome = error || latest;
    const event = (turn.events || []).findLast((item) =>
      ['complete', 'error', 'assistant_error'].includes(item.kind)
      || ['turn_completed', 'turn_failed', 'turn_cancelled'].includes(item.type || item.payload?.canonical_event_type));
    const eventType = event?.type || event?.payload?.canonical_event_type;
    const runtimeStatus = latest.runtime_status;
    const status = ({ completed: 'complete', failed: 'error' }[runtimeStatus] || runtimeStatus)
      || event?.terminal_status || event?.payload?.terminal_status
      || ({ turn_cancelled: 'cancelled', turn_completed: 'complete', turn_failed: 'error' }[eventType] || '')
      || event?.status || (event?.kind === 'complete' ? 'complete' : event ? 'error' : '')
      || outcome.terminal_status || turn.status || outcome.status;
    const eventFinalizedAt = event && [
      event.completed_at,
      event.payload?.completed_at,
      event.ts,
    ].find(isValidTimestamp);
    return {
      ...outcome, role: 'assistant', kind: '',
      runtime_status: runtimeStatus,
      status: normalizeStatus(status), terminal_status: status,
      finalizedAt: event
        ? (eventFinalizedAt || (isValidTimestamp(outcome.finalizedAt) ? outcome.finalizedAt : ''))
        : outcome.finalizedAt,
    };
  }

  // A denial that ends a turn leaves no error row (the saved turn is only marked failed), so a reopened chat reads it from the turn's stored events:
  // a card answered Deny, with nothing the reply went on to do after it.
  function turnEndedByDenial(turn) {
    const events = Array.isArray(turn?.events) ? turn.events : [];
    const at = events.findLastIndex((e) => e.kind === 'approval_resolved' && e.payload?.approval_state === 'denied');
    return at >= 0 && events.slice(at + 1).every((e) => {
      if (e.kind === 'tool_result') return ['denied', 'cancelled'].includes(e.payload?.approval_state || e.status);
      if (e.kind === 'error') return e.terminal_status === 'denied';
      return !['assistant_text_segment', 'reasoning_phase', 'assistant_error', 'complete', 'tool_executing'].includes(e.kind);
    });
  }

  // Shared by the full and the short footer label so the two cannot drift.
  function resolveAssistantMetaParts(message, formatTime, turnMessages, turn) {
    message = resolveFooterMessage(message, turnMessages, turn);
    const kind = String(message && message.kind || '');
    if (
      !message ||
      message.role !== 'assistant' ||
      message.status === STREAMING_STATUS ||
      kind === 'question_batch' ||
      kind === 'interactive_round_recap'
    ) {
      return null;
    }

    // User stops retain coarse error status but display "Stopped"; include per-turn model provenance because a conversation may span model switches.
    const terminalStatus = String(message.terminal_status || message.recovery_class || '').trim().toLowerCase();
    // A changed run mode ended the reply on the user's own action: its card says "it stopped", so the footer does too.
    const cancelled = terminalStatus === 'cancelled' || terminalStatus === 'canceled' || message.recovery_class === 'run_mode_changed';
    const runtimeLabel = message.runtime_status === 'paused' ? jt('runtime.ui.paused', 'Paused')
      : message.runtime_status === 'pending' ? jt('setup.common.pending', 'Pending')
        : message.runtime_status === 'running' ? jt('setup.hub.running', 'Running')
          : message.runtime_status === 'needs_attention' ? jt('setup.common.needsAttention', 'Needs attention') : '';
    // A refusal the app made by policy also ends "denied"; only the user's own answer is named.
    const denied = !runtimeLabel && !cancelled && (terminalStatus === 'denied'
      ? ['', 'user_explicit'].includes(String(message.terminal_subcode || ''))
      : turnEndedByDenial(turn));
    const succeeded = !runtimeLabel && !cancelled && !denied && message.status !== ERROR_STATUS && message.status !== 'unknown';
    const prefix = runtimeLabel || (cancelled ? jt('chat.footer.stopped', 'Stopped')
      : denied ? jt('chat.footer.denied', 'Denied')
      : message.status === ERROR_STATUS ? jt('chat.footer.failed', 'Failed')
        : message.status === 'unknown' ? jt('chat.footer.statusUnknown', 'Status unknown')
          : jt('chat.footer.completed', 'Completed'));
    const terminalTime = isValidTimestamp(message.finalizedAt) ? message.finalizedAt : '';
    const fallbackTime = isValidTimestamp(message.timestamp) ? message.timestamp : '';
    const time = terminalTime || fallbackTime;
    const formattedTime = time ? String(typeof formatTime === 'function' ? formatTime(time) : time) : '';
    // A command result is the app's own text: no model produced it, so none is named (not even "unknown").
    const provenance = kind === 'slash_command_output' ? [] : (turnMessages || [message]).filter((item) => !item.kind || item.kind === 'assistant_error');
    const models = [...new Set(provenance.map((item) => String(item.model_used || '').trim()).filter(Boolean).map((id) => modelNames()?.displayModelId(id) || id))];
    // The row that says a reply was stopped names no model; the reply before it does.
    if (kind !== 'slash_command_output' && (!models.length || !cancelled && provenance.some((item) => !String(item.model_used || '').trim()))) {
      models.push(jt('chat.footer.modelUnknown', 'Model unknown'));
    }
    return { prefix, succeeded, terminalTime, formattedTime, models: models.join(', '), duration: formatTurnDuration(turnMessages || [message], terminalTime, turn) };
  }

  // Row 192: time taken, the turn's first model output to terminal time, in the steps heading's format.
  // A message is stamped when it finishes, so its phases' start times (and the turn's own events) are
  // read too: the first thought otherwise falls outside the count. The prompt event is left out: a
  // regenerated turn keeps its original prompt's time.
  function formatTurnDuration(messages, terminalTime, turn) {
    const starts = [];
    for (const item of messages) {
      starts.push(item?.timestamp);
      for (const phase of Array.isArray(item?.phases) ? item.phases : []) starts.push(phase?.started_at);
      for (const phase of Array.isArray(item?.reasoning_phases) ? item.reasoning_phases : []) starts.push(phase?.startedAt);
    }
    for (const event of Array.isArray(turn?.events) ? turn.events : []) {
      if (event?.kind !== 'user_prompt') starts.push(event?.started_at);
    }
    const elapsed = Date.parse(terminalTime) - Math.min(...starts.map((value) => Date.parse(value)).filter(Number.isFinite));
    const utils = globalThis.toolCallUtils || (typeof require === 'function' ? require('./tool-call-utils') : null);
    return elapsed > 0 ? utils?.formatToolRunDuration?.(elapsed) || '' : '';
  }

  function buildAssistantMetaLabel(message, formatTime, turnMessages, turn) {
    const parts = resolveAssistantMetaParts(message, formatTime, turnMessages, turn);
    if (!parts) return '';
    const { prefix, terminalTime, formattedTime, models, duration } = parts;
    const base = formattedTime
      ? `${prefix}${terminalTime ? '' : ' · ' + jt('chat.footer.messageTime', 'message time')} ${formattedTime}`
      : `${prefix} · ${jt('chat.footer.timeUnknown', 'time unknown')}`;
    return `${base}${models ? ` · ${models}` : ''}${duration ? ' · ' + jt('chat.footer.tookDuration', 'took {duration}', { duration }) : ''}`;
  }

  // Row 192 details line: "model · time taken · tokens · clock time"; a status other than Completed leads.
  // `timedAbove`: the reply has its "Worked for" line, so the shorter time stays in the full label only (one time per reply).
  function buildShortAssistantMetaLabel(message, formatTime, turnMessages, turn, tokensLabel, timedAbove = false) {
    const parts = resolveAssistantMetaParts(message, formatTime, turnMessages, turn);
    if (!parts) return '';
    return [parts.succeeded ? '' : parts.prefix, parts.models, timedAbove ? '' : parts.duration, tokensLabel, parts.formattedTime]
      .filter(Boolean).join(' · ');
  }

  return {
    STREAMING_STATUS,
    COMPLETE_STATUS,
    ERROR_STATUS,
    REASONING_STATUS_NONE,
    REASONING_STATUS_STREAMING,
    REASONING_STATUS_COMPLETE,
    REASONING_STATUS_ERROR,
    REASONING_SOURCE_PROVIDER,
    REASONING_SOURCE_NONE,
    normalizeChatMessage,
    normalizeChatMessages,
    normalizeReasoning,
    normalizeTranscriptPhase,
    flattenReasoningEntriesFromPhases,
    buildVisibleSegmentContent,
    normalizeReasoningEntry,
    mergeReasoningEntries,
    getLatestAssistantMessageId,
    buildAssistantMetaLabel,
    buildShortAssistantMetaLabel,
    normalizeInteractiveRoundRecap,
  };
});
