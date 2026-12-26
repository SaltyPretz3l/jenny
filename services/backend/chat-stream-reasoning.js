const { budgetAttachmentEntries } = require('../attachment-service');
const { formatBudgetedAttachmentBlocks } = require('../attachment-metadata');
const { estimateMessagesTokens } = require('./context-budget-trimmer');
const { createReasoningEntry } = require('./backend-service-utils');
const {
  buildInteractiveQuestionBatchTranscript,
  buildInteractiveRoundRecapTranscript,
} = require('./interactive-session-utils');
const {
  sanitizeGrowingReasoningTail,
  sanitizePersistedReasoningText,
} = require('./chat-stream-reasoning-sanitize');
const { projectUserSkillInvocation, withSkillCommand } = require('./chat-skill-command-projection');
const { projectUserImagePromptPin, withImagePromptPin } = require('./image-prompt-pin');
const { currentImageIdNote, projectUserAttachmentNote } = require('./chat-attachment-history-note');
const { validateEnvelope } = require('./session-message-envelope');
const { localIsoDateFromTimestamp } = require('./session-normalizers');
const { validateHandoffRow } = require('./session-handoff-context');
const { isContextRow, selectContextHistoryMessages, selectRecentTurnGroups } = require('./chat-history-scope');
const { stubBoardBlocks } = require('../boards/board-fence');
const { arrangeTeamRows, currentPromptText, isSentTeamRow, isTeamRow, markTeamRow, speakerText } = require('./team-speakers');

const MAX_PERSISTED_REASONING_ENTRIES = 40;
const MAX_PERSISTED_REASONING_CHARS = 48_000;

function serializeMessageContent(content) {
  return String(content || '').trim();
}

function buildPromptWithAttachments(prompt, attachments, budgetOptions) {
  const basePrompt = serializeMessageContent(prompt);
  const blocks = formatBudgetedAttachmentBlocks(budgetAttachmentEntries(attachments, budgetOptions));
  return blocks ? `${basePrompt}\n\nAttached files:\n${blocks}`.trim() : basePrompt;
}

function normalizeReasoningSentence(value) {
  const collapsed = String(value || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!collapsed) {
    return '';
  }

  const sentenceMatch = collapsed.match(/^(.+?[.!?])(?:\s|$)/);
  const sentence = sentenceMatch ? sentenceMatch[1] : collapsed;
  return sentence.length > 220 ? `${sentence.slice(0, 217).trim()}...` : sentence;
}

function collectReasoningTexts(source, bucket) {
  if (!source) {
    return;
  }

  if (typeof source === 'string') {
    const normalized = normalizeReasoningSentence(source);
    if (normalized) {
      bucket.push(normalized);
    }
    return;
  }

  if (Array.isArray(source)) {
    for (const item of source) {
      collectReasoningTexts(item, bucket);
    }
    return;
  }

  if (typeof source !== 'object') {
    return;
  }

  collectReasoningTexts(source.summary, bucket);
  collectReasoningTexts(source.text, bucket);
  collectReasoningTexts(source.content, bucket);
  collectReasoningTexts(source.reasoning, bucket);
  collectReasoningTexts(source.entries, bucket);
  collectReasoningTexts(source.reasoning_summary, bucket);
  collectReasoningTexts(source.reasoning_text, bucket);
  collectReasoningTexts(source.reasoning_content, bucket);
  collectReasoningTexts(source.reasoning_details, bucket);
}

function extractProviderReasoningDelta(payload, timestamp = new Date().toISOString()) {
  const choices = Array.isArray(payload && payload.choices) ? payload.choices : [];
  const delta = choices[0] && choices[0].delta ? choices[0].delta : null;
  if (!delta) {
    return null;
  }

  const collected = [];
  collectReasoningTexts(delta.reasoning, collected);
  collectReasoningTexts(delta.reasoning_summary, collected);
  collectReasoningTexts(delta.reasoning_text, collected);
  collectReasoningTexts(delta.reasoning_content, collected);
  collectReasoningTexts(delta.reasoning_details, collected);

  const deduped = [];
  const seen = new Set();
  for (const text of collected) {
    if (!text || seen.has(text)) {
      continue;
    }
    seen.add(text);
    deduped.push(text);
  }

  if (!deduped.length) {
    return null;
  }

  return {
    source: 'provider',
    entriesDelta: deduped.map((text, index) => createReasoningEntry(text, index, timestamp)),
  };
}

function mergeReasoningEntries(existingEntries, incomingEntries) {
  const merged = [];
  const indexById = new Map();
  const combined = []
    .concat(Array.isArray(existingEntries) ? existingEntries : [])
    .concat(Array.isArray(incomingEntries) ? incomingEntries : []);

  for (const item of combined) {
    if (!item || !item.text) {
      continue;
    }
    const entry = {
      id: String(item.id || `reasoning_${merged.length}`),
      text: String(item.text || '').trim(),
      timestamp: String(item.timestamp || ''),
    };
    if (item.thinkingId != null && String(item.thinkingId || '')) {
      entry.thinkingId = String(item.thinkingId || '');
    }
    if (!entry.text) {
      continue;
    }
    const existingIndex = indexById.get(entry.id);
    if (Number.isInteger(existingIndex)) {
      merged[existingIndex] = entry;
      continue;
    }
    const duplicateIndex = merged.findIndex(
      (existingEntry) =>
        existingEntry.text === entry.text
        && existingEntry.timestamp === entry.timestamp
        && String(existingEntry.thinkingId || '') === String(entry.thinkingId || '')
    );
    if (duplicateIndex !== -1) {
      continue;
    }
    indexById.set(entry.id, merged.length);
    merged.push(entry);
  }

  return merged;
}

function truncateReasoningText(text, remainingChars) {
  if (text.length <= remainingChars) {
    return { text, truncated: false };
  }
  let keptLimit = remainingChars;
  while (keptLimit > 0) {
    const keptText = text.slice(0, keptLimit).trimEnd();
    const omittedChars = text.length - keptText.length;
    const marker = `\n\n_[reasoning truncated - ${omittedChars} more characters not stored]_`;
    const nextKeptLimit = remainingChars - marker.length;
    if (nextKeptLimit < 0) return { text: '', truncated: true };
    if (keptText.length <= nextKeptLimit) return { text: `${keptText}${marker}`, truncated: true };
    keptLimit = nextKeptLimit;
  }
  return { text: '', truncated: true };
}

function unchangedReasoningResult(entries, rawText, sanitizedTailText, truncated = false) {
  return { entries, entry: null, truncated, rawText, sanitizedTailText };
}

function appendPersistedReasoningEntry(
  existingEntries,
  incomingText,
  timestamp = new Date().toISOString(),
  options = {}
) {
  const currentEntries = Array.isArray(existingEntries) ? existingEntries.slice() : [];
  const settings = options && typeof options === 'object' ? options : {};
  const maxTotalChars = Number.isInteger(settings.maxTotalChars) && settings.maxTotalChars > 0 ? settings.maxTotalChars : MAX_PERSISTED_REASONING_CHARS;
  const coalesceTail = settings.coalesceTail === true;
  const lastEntry = currentEntries[currentEntries.length - 1] || null;
  // Optional caller-maintained raw accumulation for the tail entry: sanitizing
  // trims the trailing edge, so joining on the SANITIZED tail destroyed every
  // chunk-final newline ("sequentially:\n" + "1. Create" -> "sequentially:1.
  // Create"). When the caller threads the raw text back in, the join happens
  // at the true chunk boundary and only the final result is sanitized.
  const rawTailText = typeof settings.rawTailText === 'string' ? settings.rawTailText : '';
  const sanitizedTailText = typeof settings.sanitizedTailText === 'string'
    ? settings.sanitizedTailText : String(lastEntry?.text || '');
  // Post-cap early-out must measure against the tail's SHARE of the budget,
  // not the whole cap: earlier entries (checkpoint phases) consume
  // priorEntriesChars of it, and thresholding on the whole cap left a
  // priorEntriesChars-wide window where every delta re-sanitized the full
  // tail and re-emitted a churning truncation marker.
  const priorEntriesChars = coalesceTail && lastEntry
    ? currentEntries
        .slice(0, -1)
        .reduce((sum, entry) => sum + String(entry?.text || '').length, 0)
    : 0;
  if (coalesceTail && lastEntry && priorEntriesChars + rawTailText.length >= maxTotalChars) {
    return unchangedReasoningResult(currentEntries, rawTailText, sanitizedTailText, true);
  }
  const baseText = coalesceTail && lastEntry ? (rawTailText || String(lastEntry.text || '')) : '';
  const combinedInput = coalesceTail ? `${baseText}${String(incomingText || '')}` : incomingText;
  const combinedRawText = String(combinedInput || '').length > maxTotalChars
    ? String(combinedInput || '').slice(0, maxTotalChars)
    : String(combinedInput || '');
  const canSanitizeIncrementally = coalesceTail
    && lastEntry
    && rawTailText.length > 0
    // combinedInput is constructed from rawTailText here; avoid rescanning the full tail.
    && String(combinedInput || '').length > rawTailText.length
    && !String(lastEntry.text || '').includes('_[reasoning truncated - ');
  const sanitizedText = canSanitizeIncrementally
    ? sanitizeGrowingReasoningTail(
        rawTailText, String(combinedInput || '').slice(rawTailText.length), sanitizedTailText
      )
    : sanitizePersistedReasoningText(combinedInput).text;
  if (!sanitizedText) {
    return unchangedReasoningResult(currentEntries, coalesceTail ? combinedRawText : rawTailText, sanitizedText);
  }
  if (!coalesceTail && currentEntries.length >= MAX_PERSISTED_REASONING_ENTRIES) {
    return unchangedReasoningResult(currentEntries, rawTailText, sanitizedTailText, true);
  }
  const charBudgetBase = coalesceTail && lastEntry
    ? priorEntriesChars
    : currentEntries.reduce((sum, entry) => sum + String(entry?.text || '').length, 0);
  const nextEntryCount = coalesceTail && lastEntry ? currentEntries.length : currentEntries.length + 1;
  if (nextEntryCount > MAX_PERSISTED_REASONING_ENTRIES) {
    return unchangedReasoningResult(currentEntries, rawTailText, sanitizedTailText, true);
  }
  const remainingChars = maxTotalChars - charBudgetBase;
  const truncatedResult = truncateReasoningText(sanitizedText, remainingChars);
  const { text, truncated } = truncatedResult;
  if (!text) {
    return unchangedReasoningResult(currentEntries, rawTailText, sanitizedTailText, truncated);
  }
  if (coalesceTail && lastEntry && String(lastEntry.text || '').trim() === text) {
    return unchangedReasoningResult(currentEntries, combinedRawText, sanitizedText, truncated);
  }
  if (!coalesceTail && currentEntries.some((entry) => String(entry?.text || '').trim() === text)) {
    return unchangedReasoningResult(currentEntries, rawTailText, sanitizedText, truncated);
  }
  const thinkingId = String(settings.thinkingId || '');
  const entry = coalesceTail && lastEntry
    ? {
        ...lastEntry,
        text,
        timestamp: timestamp || lastEntry.timestamp || new Date().toISOString(),
        thinkingId: thinkingId || lastEntry.thinkingId || '',
      }
    : createReasoningEntry(text, currentEntries.length, timestamp, thinkingId);
  const nextEntries = coalesceTail && lastEntry
    ? currentEntries.slice(0, -1).concat(entry)
    : currentEntries.concat(entry);
  return { entries: nextEntries, entry, truncated, rawText: combinedRawText, sanitizedTailText: sanitizedText };
}

// Preserve tool pairing when a historical call exceeds the sidecar row budget.
// Leave room for folded assistant text and the JSON envelope. Storage stays intact.
function historyArguments(tc) {
  const args = typeof tc.model_input_json === 'string' && tc.model_input_json.length
    ? tc.model_input_json : tc.input_json || JSON.stringify(tc.input || {});
  return Buffer.byteLength(JSON.stringify(args), 'utf8') > 1024 * 1024
    ? '{"_omitted":"Historical tool input exceeded the message size limit"}' : args;
}

function convertToolUseToProviderMessage(message) {
  const tc = message.tool_call;
  if (!tc || !tc.call_id || !tc.tool_name) {
    return null;
  }
  return {
    role: 'assistant',
    content: null,
    tool_calls: [
      {
        id: tc.call_id,
        type: 'function',
        function: {
          name: tc.tool_name,
          arguments: historyArguments(tc),
        },
      },
    ],
  };
}

function isHarnessSnapshotToolResult(toolResult) {
  if (!toolResult || typeof toolResult !== 'object' || Array.isArray(toolResult)) {
    return false;
  }
  if (String(toolResult.tool_name || '').trim() === 'inspect_harness') {
    return true;
  }
  const metadata = toolResult.metadata;
  return (
    metadata
    && typeof metadata === 'object'
    && !Array.isArray(metadata)
    && String(metadata.result_kind || '').trim() === 'harness_snapshot'
  );
}

function summarizeHistoricalToolResult(message) {
  const toolResult = message && typeof message === 'object' ? message.tool_result : null;
  const summary = String(toolResult?.summary || toolResult?.tool_name || message?.content || '').trim();
  if (isHarnessSnapshotToolResult(toolResult)) {
    return (
      `${summary || 'Harness snapshot'} completed in a prior turn. `
      + 'Use jenny_status for a current report.'
    );
  }
  return String(toolResult?.output_text || serializeMessageContent(message.content)).trim();
}

function convertToolResultToProviderMessage(message) {
  const tr = message.tool_result;
  if (!tr || !tr.call_id) {
    return null;
  }
  const providerMessage = {
    role: 'tool',
    tool_call_id: tr.call_id,
    content: summarizeHistoricalToolResult(message),
    tool_envelope: { v: 1 },
  };
  const name = String(tr.tool_name || '').trim();
  if (name) {
    providerMessage.name = name;
  }
  if (tr.is_error === true) {
    providerMessage.is_error = true;
  }
  const errorCode = typeof tr.error_code === 'string' ? tr.error_code.trim() : '';
  if (errorCode) {
    providerMessage.error_code = errorCode;
  }
  const metadata = tr.metadata;
  if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
    for (const key of [
      'failure_class',
      'effects',
      'precondition_id',
      'remediation',
      'failed_phase',
      'phase_timings_json',
      'trace_id',
      'idempotency_key',
    ]) {
      const value = typeof metadata[key] === 'string' ? metadata[key].trim() : '';
      if (value) {
        providerMessage.tool_envelope[key] = value;
      }
    }
  }
  // elapsed_ms comes ONLY from persisted metadata (the same source the
  // in-turn envelope reads), never from Electron-measured duration_ms —
  // sourcing them differently would make history framing drift from what the
  // model saw in-turn for the same result.
  const elapsedMs = Number(
    metadata && typeof metadata === 'object' && !Array.isArray(metadata)
      ? metadata.elapsed_ms
      : NaN
  );
  if (Number.isFinite(elapsedMs) && elapsedMs >= 0) {
    providerMessage.tool_envelope.elapsed_ms = elapsedMs;
  }
  // What the in-turn envelope showed (the user approved the card; the app tool refused),
  // and the local date the call ran: history rows carry no time otherwise.
  if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
    if (metadata.approval === 'approved') providerMessage.tool_envelope.approval = 'approved';
    // The shell probe's observed facts, so a replayed row frames like the live one.
    if (typeof metadata.workspace_changed === 'boolean') {
      providerMessage.tool_envelope.workspace_changed = metadata.workspace_changed;
    }
    if (typeof metadata.git_head_moved_to === 'string'
      && /^[0-9a-f]{7,64}$/.test(metadata.git_head_moved_to)) {
      providerMessage.tool_envelope.git_head_moved_to = metadata.git_head_moved_to;
    }
    if (metadata.status === 'refused' && tr.is_error !== true) {
      const reason = typeof metadata.reason === 'string' ? metadata.reason.trim() : '';
      providerMessage.tool_envelope.refused_reason = reason || 'refused';
    }
  }
  const ranOn = localIsoDateFromTimestamp(message.timestamp); // the sidecar's current_date calendar
  if (ranOn) providerMessage.tool_envelope.ran_on = ranOn;
  return providerMessage;
}

function convertQuestionBatchToProviderMessage(message) {
  const content = buildInteractiveQuestionBatchTranscript(message?.interactive_batch);
  if (!content) {
    return null;
  }
  return {
    role: 'assistant',
    content,
  };
}

function convertInteractiveRoundRecapToProviderMessage(message) {
  const content = buildInteractiveRoundRecapTranscript(message?.interactive_round_recap);
  if (!content) {
    return null;
  }
  return {
    role: 'user',
    content,
  };
}

// A canonical session_message / session_handoff row, unchanged, only when the caller says the
// sidecar negotiated that context kind (`options.sessionMessages` / `options.sessionHandoff`
// === true; fail closed by default; a caller that only states sessionMessages, the trusted
// checkpoint resume, keeps handoff rows too). Receipts and malformed rows never go on the wire.
function isWireSessionMessage(message, options) {
  if (message.kind === 'session_handoff') {
    return (options.sessionHandoff ?? options.sessionMessages) === true && Boolean(validateHandoffRow(message));
  }
  if (options.sessionMessages !== true || message.kind !== 'session_message') return false;
  const envelope = validateEnvelope(message.session_message);
  return Boolean(envelope) && message.content === envelope.body;
}

// The model-facing history is the whole session (row 230 R2: no History scope setting), so the
// preferences argument no longer shapes it and is kept only for the callers that still pass it.
// `options.historyScopeFallback` ('recent' | 'fresh') is the send's own narrowing: the frame-budget
// fallback, a resumed checkpoint's recorded scope, or the lean debug option.
function buildPreparedContextHistory(messages, _contextPreferences, options = {}) {
  const contextHistory = selectContextHistoryMessages(messages, options.historyScopeFallback);
  const preparedMessages = [...contextHistory]
    .filter((message) => {
      if (isContextRow(message)) return isWireSessionMessage(message, options);
      if (!isSentTeamRow(message)) return false;
      const kind = String(message.kind || '');
      if (
        kind === 'proactive_suggestion'
        || kind === 'memory_note'
        || kind === 'system_notice' // a timeline receipt (background jobs), never model context
      ) {
        return false;
      }
      if (kind === 'tool_use' || kind === 'tool_result') {
        return true;
      }
      return message.role === 'user' || message.role === 'assistant' || message.role === 'system';
    })
    .map((message) => {
      if (isContextRow(message)) {
        return message.kind === 'session_handoff'
          ? { role: 'context', kind: 'session_handoff', content: message.content, session_handoff: message.session_handoff }
          : { role: 'context', kind: 'session_message', content: message.content, session_message: message.session_message };
      }
      const kind = String(message.kind || '');
      if (kind === 'tool_use') {
        return convertToolUseToProviderMessage(message);
      }
      if (kind === 'tool_result') {
        return convertToolResultToProviderMessage(message);
      }
      if (kind === 'question_batch') {
        return convertQuestionBatchToProviderMessage(message);
      }
      if (kind === 'interactive_round_recap') {
        return convertInteractiveRoundRecapToProviderMessage(message);
      }
      // Row 150: a `board` block in an earlier reply goes to no model, on any page (board-fence.js).
      const content = serializeMessageContent(message.content);
      // Row 223: a teammate message, and an earlier prompt in a team conversation, carry their speaker (team-speakers.js).
      if (kind === 'team_message') return markTeamRow({ role: 'user', content: speakerText(message, content, options.speakers) });
      const spoken = message.role === 'user' ? speakerText(message, content, options.speakers) : content;
      return {
        role: message.role,
        content: projectUserAttachmentNote(message, projectUserImagePromptPin(message,
          projectUserSkillInvocation(message, message.role === 'assistant' ? stubBoardBlocks(content) : spoken))),
      };
    })
    .filter((message) => {
      if (!message) return false;
      if (message.tool_calls) return true;
      if (message.role === 'tool') return true;
      return Boolean(message.content);
    });

  // Fold a text-only assistant message into the following tool_calls
  // assistant message.  With text segmentation, the store may contain
  // [text_seg, tool_use, ...] which maps to two consecutive assistant
  // messages.  Merging them produces the standard single-turn format:
  // {role: 'assistant', content: '...', tool_calls: [...]}.
  const folded = [];
  for (const msg of preparedMessages) {
    const prev = folded[folded.length - 1];
    if (
      prev
      && prev.role === 'assistant'
      && !prev.tool_calls
      && typeof prev.content === 'string'
      && msg.role === 'assistant'
      && msg.tool_calls
      && Buffer.byteLength(JSON.stringify(msg)) + Buffer.byteLength(JSON.stringify(prev.content)) <= 1_310_720
    ) {
      folded[folded.length - 1] = { ...msg, content: prev.content };
    } else {
      folded.push(msg);
    }
  }

  return arrangeTeamRows(folded);
}

function buildPreparedMessages(messages, prompt, options = {}) {
  const folded = buildPreparedContextHistory(messages, null, {
    sessionMessages: options.sessionMessages, sessionHandoff: options.sessionHandoff, speakers: options.speakers,
    historyScopeFallback: options.historyScopeFallback,
  });
  const content = withImagePromptPin(
    withSkillCommand(currentPromptText(serializeMessageContent(prompt), options.speakers), options.skillInvocation),
    options.imagePromptPin,
  );
  const budget = options.attachmentBudget && typeof options.attachmentBudget === 'object'
    ? { historyTokens: estimateMessagesTokens(folded) + estimateMessagesTokens([{ role: 'user', content }]), ...options.attachmentBudget }
    : undefined;
  const withFiles = buildPromptWithAttachments(content, options.attachments, budget);
  const imageNote = currentImageIdNote(options.imageAttachments);
  const current = { role: 'user', content: imageNote ? (withFiles ? `${withFiles}\n\n${imageNote}` : imageNote) : withFiles };
  // Row 223: teammate messages just before the prompt join it, so the roles still alternate.
  const last = folded[folded.length - 1];
  if (isTeamRow(last) && typeof last.content === 'string' && typeof current.content === 'string') {
    folded[folded.length - 1] = { role: 'user', content: `${last.content}\n\n${current.content}` };
  } else {
    folded.push(current);
  }

  return folded;
}

// Checkpoint publication can precede the tool boundary that materializes an
// assistant row. Project its canonical text events without persisting a second
// transcript or exposing reasoning as assistant speech.
function buildPreparedContinuationPrefix(messages, events) {
  const rows = Array.isArray(messages) ? messages : [];
  const textEvents = (Array.isArray(events) ? events : []).filter(event =>
    event.kind === 'assistant_text_segment' && typeof event.payload?.text === 'string'
      && event.payload.text.trim());
  if (!textEvents.length) return buildPreparedContextHistory(rows, null);
  const usedRows = new Set();
  const projected = [];
  const parts = new Map();
  for (const event of textEvents) {
    const ids = new Set([event.primary_message_id, ...(event.source_message_ids || [])].filter(Boolean));
    const segment = event.payload.segment_id;
    const row = rows.find(item => item.role === 'assistant' && (ids.has(item.id)
      || (segment && item.visible_segments?.some(part => part.segment_id === segment))));
    if (row) {
      if (!usedRows.has(row.id)) {
        projected.push(...buildPreparedContextHistory([row], null));
        usedRows.add(row.id);
      }
      continue;
    }
    const key = event.payload.canonical_part_id || segment || event.event_id;
    const message = { role: 'assistant', content: stubBoardBlocks(event.payload.text.trim()) };
    if (parts.has(key)) projected[parts.get(key)] = message;
    else { parts.set(key, projected.length); projected.push(message); }
  }
  const unmatched = buildPreparedContextHistory(rows.filter(row => !usedRows.has(row.id)), null);
  if (unmatched.length) throw new Error('runtime_resume_prefix_order_unavailable');
  return projected;
}

module.exports = {
  buildPreparedContextHistory,
  buildPreparedContinuationPrefix,
  buildPromptWithAttachments,
  buildPreparedMessages,
  convertToolUseToProviderMessage,
  convertToolResultToProviderMessage,
  extractProviderReasoningDelta,
  mergeReasoningEntries,
  appendPersistedReasoningEntry,
  normalizeReasoningSentence,
  sanitizePersistedReasoningText,
  selectContextHistoryMessages,
  selectRecentTurnGroups,
  serializeMessageContent,
};
