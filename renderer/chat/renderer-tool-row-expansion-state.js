/* renderer/chat/renderer-tool-row-expansion-state.js holds the minimal tool
 * rows' user expand/collapse overrides, their lazy detail-body contexts, and
 * the bounded live-turn settled-row markup memo (Row 239 F2).
 * renderer-turn-row-tool-render-utils.js creates one expansion store when it
 * loads and re-exports its functions; renderer-turn-row-list-utils.js creates
 * one live-turn memo per list builder. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererToolRowExpansionState = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function fallbackNormalizeId(value) {
    return String(value || '').trim();
  }

  // Resolved per call: tests install a global after this module loads; in the
  // app tool-call-utils is always loaded first (index.html order).
  function sharedToolCallUtils() {
    return (typeof globalThis !== 'undefined' && globalThis.toolCallUtils) || require('./tool-call-utils');
  }

  function createToolRowExpansionState() {
    // User expand/collapse overrides per composite tool-row key, module-scoped so they
    // survive the per-delta full re-renders of the streaming pipeline (same
    // pattern as the legacy transcript tool-call store). Bounded FIFO so a
    // long session cannot grow it without bound.
    const TOOL_ROW_EXPANSION_CAP = 500;
    const _toolRowExpansionOverrides = new Map();
    const _toolDetailContexts = new Map();
    let _resetEpoch = 0;

    function registerToolDetailContext(rowKey, detailBodyBuilder, detailModel) {
      const key = fallbackNormalizeId(rowKey);
      if (!key || !detailBodyBuilder || typeof detailBodyBuilder.buildDetailBodyMarkup !== 'function') return;
      if (_toolDetailContexts.has(key)) _toolDetailContexts.delete(key);
      _toolDetailContexts.set(key, { detailBodyBuilder, detailModel });
      while (_toolDetailContexts.size > TOOL_ROW_EXPANSION_CAP) {
        _toolDetailContexts.delete(_toolDetailContexts.keys().next().value);
      }
    }

    function materializeToolRowDetails(rowKey) {
      const key = fallbackNormalizeId(rowKey);
      const context = _toolDetailContexts.get(key);
      if (!context) return { ok: false, reason: 'missing_render_context', markup: '' };
      try {
        const markup = context.detailBodyBuilder.buildDetailBodyMarkup({
          ...context.detailModel,
          expandFileDiffsByDefault: getToolRowExpansion(key) === true,
        });
        _toolDetailContexts.delete(key);
        return {
          ok: true,
          reason: '',
          markup,
        };
      } catch (_error) {
        return { ok: false, reason: 'detail_build_failed', markup: '' };
      }
    }

    // A row drawn without a body to open (a Team turn's quiet step line) keeps no lazy details.
    function forgetToolRowDetails(rowKey) {
      _toolDetailContexts.delete(fallbackNormalizeId(rowKey));
    }

    function setToolRowExpansion(rowKey, expanded) {
      const key = fallbackNormalizeId(rowKey);
      if (!key) {
        return;
      }
      if (_toolRowExpansionOverrides.has(key)) {
        _toolRowExpansionOverrides.delete(key);
      }
      _toolRowExpansionOverrides.set(key, expanded === true);
      while (_toolRowExpansionOverrides.size > TOOL_ROW_EXPANSION_CAP) {
        const oldestKey = _toolRowExpansionOverrides.keys().next().value;
        _toolRowExpansionOverrides.delete(oldestKey);
      }
    }

    function getToolRowExpansion(rowKey) {
      const key = fallbackNormalizeId(rowKey);
      return _toolRowExpansionOverrides.has(key)
        ? _toolRowExpansionOverrides.get(key)
        : undefined;
    }

    function hasToolRowExpansionOverrides() {
      return _toolRowExpansionOverrides.size > 0;
    }

    function getToolRowExpansionResetEpoch() {
      return _resetEpoch;
    }

    function clearToolRowExpansionOverrides() {
      _toolRowExpansionOverrides.clear();
      _toolDetailContexts.clear();
      _resetEpoch += 1;
    }

    // Transcript view switch: drop one session's overrides (row keys start with
    // `session=<enc>|`, tool-call-utils buildToolRowKey) and keep the lazy detail
    // contexts, which another pane may still materialize from.
    function clearToolRowExpansionOverridesForSession(sessionId) {
      const normalized = fallbackNormalizeId(sessionId);
      if (!normalized) return;
      const prefix = sharedToolCallUtils().toolRowKeySessionPrefix(normalized);
      for (const key of Array.from(_toolRowExpansionOverrides.keys())) {
        if (key.startsWith(prefix)) _toolRowExpansionOverrides.delete(key);
      }
    }

    return {
      registerToolDetailContext,
      materializeToolRowDetails,
      forgetToolRowDetails,
      setToolRowExpansion,
      getToolRowExpansion,
      hasToolRowExpansionOverrides,
      getToolRowExpansionResetEpoch,
      clearToolRowExpansionOverrides,
      clearToolRowExpansionOverridesForSession,
    };
  }

  // Row 239 F2: live-turn settled-row wrapper memo bounds and eligibility sets.
  const MAX_LIVE_TURN_MEMOS = 4;
  const MAX_ROWS_PER_TURN_MEMO = 4096;
  const SETTLED_TOOL_STATES = new Set([
    'completed', 'succeeded', 'errored', 'error', 'failed',
    'denied', 'cancelled', 'canceled', 'blocked',
    'timed_out', 'timeout', 'abandoned', 'interrupted',
  ]);
  const NON_SETTLED_CALL_STATES = new Set([
    'awaiting_approval', 'pending_approval', 'pending_user_input',
  ]);
  // Tools whose markup reads live external stores, scans messages, or scans turnRows.
  const UNCACHEABLE_TOOL_NAMES = new Set([
    'ask_user', 'propose_git_action', 'propose_command', 'propose_session', 'propose_helper_merge',
    'suggest_next_step', 'delegate', 'subagent_run', 'subagent_batch',
    'exit_plan_mode', 'mermaid_generate', 'report_findings', 'image_generate',
  ]);
  // Result kinds whose inline block reads live external state (clock, calendar bindings, undo journals).
  const UNCACHEABLE_RESULT_KINDS = new Set(['home', 'memory', 'project_notes']);

  function asPlainObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  }

  function resolveToolRenderUtils() {
    return (typeof globalThis !== 'undefined' && globalThis.rendererTurnRowToolRenderUtils)
      || (typeof require === 'function' ? require('./renderer-turn-row-tool-render-utils') : null);
  }

  function createSettledTurnRowMemo(deps) {
    const {
      normalizeId, buildRowId, isStreamingRow, leadsIntoDecision, buildRowWrapperMarkup, resolveToolCallUtils,
    } = deps;
    const liveTurnRowMemos = new Map(); // turnId -> { sessionId, rows: Map<rowId, memoEntry> }, dropped on settle

    function sourceMessageIdsSignature(row) {
      const ids = row && row.source_message_ids;
      if (!Array.isArray(ids) || !ids.length) return '';
      return ids.length === 1 ? normalizeId(ids[0]) : ids.map(normalizeId).join(',');
    }

    function resolveTurnMemo(renderOptions, sourceRows) {
      const turnId = normalizeId(renderOptions.turnId || (sourceRows[0] && sourceRows[0].turn_id));
      if (!turnId) return null;
      if (renderOptions.turnLive === true) {
        const sessionId = normalizeId(renderOptions.sessionId);
        const existing = liveTurnRowMemos.get(turnId);
        if (existing) {
          liveTurnRowMemos.delete(turnId);
          existing.sessionId = sessionId;
          liveTurnRowMemos.set(turnId, existing);
          return existing.rows;
        }
        if (sessionId) {
          for (const [cachedTurnId, entry] of Array.from(liveTurnRowMemos.entries())) {
            if (entry.sessionId === sessionId) liveTurnRowMemos.delete(cachedTurnId);
          }
        }
        while (liveTurnRowMemos.size >= MAX_LIVE_TURN_MEMOS) {
          liveTurnRowMemos.delete(liveTurnRowMemos.keys().next().value);
        }
        const rowsMap = new Map();
        liveTurnRowMemos.set(turnId, { sessionId, rows: rowsMap });
        return rowsMap;
      }
      if (renderOptions.turnLive === false) {
        liveTurnRowMemos.delete(turnId);
        return null;
      }
      // Surgical single-row streaming patches omit turnLive while passing streaming ids; do not evict the live turn's memo.
      if (renderOptions.isStreaming === true
        || normalizeId(renderOptions.streamingRowId)
        || normalizeId(renderOptions.streamingMessageId)) {
        return null;
      }
      liveTurnRowMemos.delete(turnId);
      return null;
    }

    function buildSharedRenderKey(renderOptions, toolRenderUtils) {
      const resetEpoch = typeof toolRenderUtils?.getToolRowExpansionResetEpoch === 'function'
        ? toolRenderUtils.getToolRowExpansionResetEpoch() : '';
      const localeTag = typeof globalThis !== 'undefined' && typeof globalThis.jennyI18n?.tag === 'function'
        ? String(globalThis.jennyI18n.tag() || '') : '';
      return [
        normalizeId(renderOptions.sessionId), normalizeId(renderOptions.transcriptView),
        normalizeId(renderOptions.mode), renderOptions.allowPathChips === true ? '1' : '0',
        renderOptions.forceMaterializeToolDetails === true ? '1' : '0',
        renderOptions.skipLazyDetailRegistration === true ? '1' : '0',
        normalizeId(renderOptions.retryMessageId), localeTag, String(resetEpoch),
      ].join('\x1f');
    }

    function scanTurnMemoMeta(sourceRows, resultCandidates) {
      const approvalGapByCallId = new Map();
      let hasSourceCitations = false;
      let hasDiscardAnchor = false;
      const note = (row) => {
        if (!row) return;
        const kind = normalizeId(row.kind);
        const payload = asPlainObject(row.payload);
        if (payload && payload.discard_anchor === true) hasDiscardAnchor = true;
        if (kind === 'system_notice' && payload && normalizeId(payload.subkind).toLowerCase() === 'source_citations') {
          hasSourceCitations = true;
        } else if (kind === 'approval_gap') {
          const callId = normalizeId((payload && payload.tool_call_id) || row.tool_call_id);
          if (callId && !approvalGapByCallId.has(callId)) {
            const sig = payload && payload.state === 'resolved' && normalizeId(payload.approval_variant) !== 'plan'
              ? `${normalizeId(payload.decision)}|${normalizeId(payload.approval_scope)}`
              : '';
            approvalGapByCallId.set(callId, sig);
          }
        }
      };
      // Scan sourceRows first so approvalGapByCallId matches buildApprovalNoteMarkup precedence (siblingRows before turnRows).
      for (const row of sourceRows) note(row);
      if (resultCandidates !== sourceRows) {
        for (const row of resultCandidates) note(row);
      }
      return { approvalGapByCallId, hasSourceCitations, hasDiscardAnchor };
    }

    function beginTurnRender(renderOptions, sourceRows, resultCandidates, messageById) {
      const turnMemo = resolveTurnMemo(renderOptions, sourceRows);
      if (!turnMemo) return null;
      const scanMeta = scanTurnMemoMeta(sourceRows, resultCandidates);
      const toolRenderUtils = resolveToolRenderUtils();
      const hasExpansionOverrides = typeof toolRenderUtils?.hasToolRowExpansionOverrides === 'function'
        ? toolRenderUtils.hasToolRowExpansionOverrides()
        : Boolean(toolRenderUtils && typeof toolRenderUtils.getToolRowExpansion === 'function');
      return {
        turnMemo,
        sharedKey: buildSharedRenderKey(renderOptions, toolRenderUtils),
        messageById,
        approvalGapByCallId: scanMeta.approvalGapByCallId,
        hasSourceCitations: scanMeta.hasSourceCitations,
        hasDiscardAnchor: scanMeta.hasDiscardAnchor,
        hasExpansionOverrides,
        getToolRowExpansion: toolRenderUtils && typeof toolRenderUtils.getToolRowExpansion === 'function'
          ? toolRenderUtils.getToolRowExpansion : null,
        toolCallUtils: hasExpansionOverrides ? resolveToolCallUtils() : null,
      };
    }

    function readCachedToolEntry(entry, toolCallUtils, compute) {
      if (entry._toolEntry && entry._toolEntryUtils === toolCallUtils) return entry._toolEntry;
      const memoEntry = entry._memoEntry;
      if (memoEntry && memoEntry.toolEntry && memoEntry.toolEntryUtils === toolCallUtils) {
        entry._toolEntry = memoEntry.toolEntry;
        entry._toolEntryUtils = toolCallUtils;
        return memoEntry.toolEntry;
      }
      const result = compute();
      entry._toolEntry = result;
      entry._toolEntryUtils = toolCallUtils;
      if (memoEntry) {
        memoEntry.toolEntry = result;
        memoEntry.toolEntryUtils = toolCallUtils;
      }
      return result;
    }

    function renderRow(row, messages, rowOptions, memoCtx) {
      const kind = normalizeId(row && row.kind);
      if ((kind !== 'tool_call' && kind !== 'assistant_text') || isStreamingRow(row, rowOptions)) {
        return { markup: buildRowWrapperMarkup(row, messages, rowOptions), memoEntry: null };
      }
      const payload = asPlainObject(row && row.payload) || {};
      const rowId = buildRowId(row);
      const turnMemo = memoCtx.turnMemo;
      const firstSourceEventId = normalizeId(Array.isArray(row && row.source_events) ? row.source_events[0] : '');
      const primaryMessageId = normalizeId(row && row.primary_message_id);
      const renderMessageId = normalizeId(row && (row.render_message_id || row.primary_message_id));
      const srcMsgIdsSig = sourceMessageIdsSignature(row);

      if (kind === 'assistant_text') {
        const text = String(payload.text || '');
        const sourceMessage = primaryMessageId ? (memoCtx.messageById?.get?.(primaryMessageId) || null) : null;
        if (payload.discard_hidden === true || payload.discard_anchor === true
          || memoCtx.hasSourceCitations || memoCtx.hasDiscardAnchor
          || text.includes('![') || /<img\b/i.test(text)
          || (sourceMessage && ((Array.isArray(sourceMessage.attachments) && sourceMessage.attachments.length > 0)
            || sourceMessage.resumable_stop
            || (sourceMessage.discarded_drafts && Number(sourceMessage.discarded_drafts.count) > 0)))) {
          return { markup: buildRowWrapperMarkup(row, messages, rowOptions), memoEntry: null };
        }
        const assistantPhase = normalizeId(row && row.assistant_phase);
        const leadIn = assistantPhase !== 'final_answer' && leadsIntoDecision(rowOptions.siblingRows, rowOptions.rowIndex) ? '1' : '0';
        const key = `${String(row.projection_fingerprint || '')}\x1f${firstSourceEventId}\x1f${primaryMessageId}\x1f${renderMessageId}\x1f${srcMsgIdsSig}\x1f${assistantPhase}\x1f${leadIn}`;
        const hit = turnMemo.get(rowId);
        if (hit && hit.kind === 'assistant_text' && hit.sharedKey === memoCtx.sharedKey
          && hit.key === key && hit.text === text && hit.sourceMessage === sourceMessage) {
          return { markup: hit.markup, memoEntry: null };
        }
        const markup = buildRowWrapperMarkup(row, messages, rowOptions);
        if (!/<img\b/i.test(markup) && (turnMemo.size < MAX_ROWS_PER_TURN_MEMO || turnMemo.has(rowId))) {
          turnMemo.set(rowId, { kind: 'assistant_text', sharedKey: memoCtx.sharedKey, key, text, sourceMessage, markup });
        }
        return { markup, memoEntry: null };
      }

      // Settled tool_call row.
      const toolName = normalizeId(payload.tool_name);
      const callState = normalizeId(payload.state || payload.status).toLowerCase();
      if (UNCACHEABLE_TOOL_NAMES.has(toolName) || NON_SETTLED_CALL_STATES.has(callState)) {
        return { markup: buildRowWrapperMarkup(row, messages, rowOptions), memoEntry: null };
      }
      const pairedResultRow = rowOptions.pairedToolResultRow || null;
      const resultPayload = asPlainObject(pairedResultRow && pairedResultRow.payload);
      if (!resultPayload) {
        if (!SETTLED_TOOL_STATES.has(callState)) {
          return { markup: buildRowWrapperMarkup(row, messages, rowOptions), memoEntry: null };
        }
      } else {
        const resultState = normalizeId(resultPayload.state || resultPayload.status).toLowerCase();
        if ((resultState && !SETTLED_TOOL_STATES.has(resultState))
          || ((resultPayload.is_error === true || resultPayload.result_is_error === true)
            && normalizeId(resultPayload.error_code) === 'CMP-LOOP-0016')) {
          return { markup: buildRowWrapperMarkup(row, messages, rowOptions), memoEntry: null };
        }
      }
      const resultMessageId = normalizeId(pairedResultRow && pairedResultRow.primary_message_id);
      const resultMessage = resultMessageId ? (memoCtx.messageById?.get?.(resultMessageId) || null) : null;
      const canonicalMeta = asPlainObject(resultMessage && resultMessage.tool_result && resultMessage.tool_result.metadata);
      const resultMeta = asPlainObject(resultPayload && resultPayload.metadata);
      const resultKind = normalizeId((resultMeta && resultMeta.result_kind) || (canonicalMeta && canonicalMeta.result_kind));
      const generatedArtifacts = resultPayload && Array.isArray(resultPayload.generated_artifacts)
        ? resultPayload.generated_artifacts : null;
      const hasImageArtifact = Boolean(generatedArtifacts && generatedArtifacts.some(
        (artifact) => normalizeId(artifact && artifact.artifact_kind).toLowerCase() === 'image'
      ));
      const hasUncacheableResultExtras = hasImageArtifact
        || (resultPayload && Array.isArray(resultPayload.promoted_observations) && resultPayload.promoted_observations.length > 0)
        || (resultPayload && Array.isArray(resultPayload.trusted_attachment_refs) && resultPayload.trusted_attachment_refs.length > 0);
      if ((resultKind && UNCACHEABLE_RESULT_KINDS.has(resultKind)) || hasUncacheableResultExtras) {
        return { markup: buildRowWrapperMarkup(row, messages, rowOptions), memoEntry: null };
      }

      const toolCallId = normalizeId(payload.tool_call_id || row.tool_call_id);
      const rawRowId = normalizeId(row.row_id);
      const approvalGapSig = memoCtx.approvalGapByCallId.size && toolCallId ? (memoCtx.approvalGapByCallId.get(toolCallId) || '') : '';
      const hit = turnMemo.get(rowId);
      const hitMatchesRowKeyParts = Boolean(hit && hit.kind === 'tool_call' && hit.sharedKey === memoCtx.sharedKey
        && hit.primaryMessageId === primaryMessageId && hit.rawRowId === rawRowId && hit.toolCallId === toolCallId);
      let toolRowKey = '';
      let expansionToken = 'u';
      if (memoCtx.hasExpansionOverrides) {
        toolRowKey = hitMatchesRowKeyParts && hit.toolRowKey
          ? hit.toolRowKey
          : (memoCtx.toolCallUtils && typeof memoCtx.toolCallUtils.buildToolRowKey === 'function'
            ? memoCtx.toolCallUtils.buildToolRowKey({
              sessionId: rowOptions.sessionId, turnId: row.turn_id, rowId: row.row_id,
              messageId: row.primary_message_id, callId: toolCallId,
            })
            : (rawRowId || toolCallId));
        const override = memoCtx.getToolRowExpansion ? memoCtx.getToolRowExpansion(toolRowKey) : undefined;
        expansionToken = override === undefined ? 'u' : (override ? '1' : '0');
      } else if (hitMatchesRowKeyParts) {
        toolRowKey = hit.toolRowKey;
      }

      const rowFp = String(row.projection_fingerprint || '');
      const pairedFp = pairedResultRow ? String(pairedResultRow.projection_fingerprint || '') : '';
      const canonicalFingerprinted = Boolean(rowFp) && !row._dedup_source
        && (!pairedResultRow || (Boolean(pairedFp) && !pairedResultRow._dedup_source));
      const approvalRequested = Array.isArray(payload.approval_requests) && payload.approval_requests.length > 0 ? '1' : '0';
      const runningStartedAtMs = Number(payload.running_started_at_ms) || 0;
      const resultIsError = resultPayload && (resultPayload.is_error === true || resultPayload.result_is_error === true) ? '1' : '0';
      const key = [
        rowFp, pairedFp, firstSourceEventId, primaryMessageId, renderMessageId, srcMsgIdsSig,
        toolCallId, toolName, String(payload.tool_display_name || ''), callState,
        approvalRequested, String(runningStartedAtMs), approvalGapSig, expansionToken,
        pairedResultRow ? normalizeId(pairedResultRow.row_id) : '', resultMessageId,
        resultPayload ? normalizeId(resultPayload.state || resultPayload.status) : '',
        resultPayload ? resultIsError : '',
        resultPayload ? String(resultPayload.duration_ms ?? '') : '',
        resultPayload ? String(resultPayload.exit_code ?? '') : '',
        resultPayload ? String(resultPayload.error_code || '') : '',
      ].join('\x1f');

      const inputJson = canonicalFingerprinted ? '' : String(payload.input_json || '');
      const inputRef = canonicalFingerprinted ? null : asPlainObject(payload.input);
      const summary = canonicalFingerprinted ? '' : `${String(payload.summary || '')}\x1f${String(payload.input_summary || payload.inputSummary || '')}\x1f${String(payload.prompt || '')}\x1f${String(row.summary || '')}\x1f${String(row.label || '')}`;
      const outputText = canonicalFingerprinted ? '' : String(resultPayload && resultPayload.output_text || '');
      const resultSummary = canonicalFingerprinted ? '' : String(resultPayload && (resultPayload.result_summary || resultPayload.summary) || '');
      const artifactsRef = canonicalFingerprinted ? null : generatedArtifacts;

      if (hit && hit.kind === 'tool_call' && hit.sharedKey === memoCtx.sharedKey && hit.key === key
        && hit.resultMessage === resultMessage && hit.canonicalMeta === canonicalMeta
        && (canonicalFingerprinted || (
          hit.inputJson === inputJson && hit.inputRef === inputRef && hit.summary === summary
          && hit.outputText === outputText && hit.resultSummary === resultSummary
          && hit.resultMeta === resultMeta && hit.artifactsRef === artifactsRef
        ))) {
        if (toolRowKey && !hit.toolRowKey) hit.toolRowKey = toolRowKey;
        return { markup: hit.markup, memoEntry: hit };
      }

      const markup = buildRowWrapperMarkup(row, messages, rowOptions);
      const nextEntry = {
        kind: 'tool_call', sharedKey: memoCtx.sharedKey, key, primaryMessageId, rawRowId, toolCallId, toolRowKey,
        resultMessage, canonicalMeta, inputJson, inputRef, summary, outputText, resultSummary,
        resultMeta: canonicalFingerprinted ? null : resultMeta, artifactsRef,
        markup, toolEntry: null, toolEntryUtils: null,
      };
      if (turnMemo.size < MAX_ROWS_PER_TURN_MEMO || turnMemo.has(rowId)) {
        turnMemo.set(rowId, nextEntry);
      }
      return { markup, memoEntry: nextEntry };
    }

    return { beginTurnRender, renderRow, readCachedToolEntry };
  }

  return { createToolRowExpansionState, createSettledTurnRowMemo };
});
