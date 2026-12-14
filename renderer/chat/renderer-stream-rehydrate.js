(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./renderer-turn-reducer'),
      require('../../shared/renderer-turn-normalization-utils'),
      require('./renderer-stream-terminal-state')
    );
    return;
  }
  root.rendererStreamRehydrate = factory(
    root.rendererTurnReducer || {},
    root.rendererTurnNormalizationUtils || {},
    root.rendererStreamTerminalState || {}
  );
})(typeof globalThis !== 'undefined' ? globalThis : this, function (turnReducerUtils, turnNormalizationUtils, terminalStateUtils) {
  'use strict';

  const { createTurnReducerState, applyTurnStreamEvent, sealTurnRows } = turnReducerUtils || {};
  const normalizeId = typeof turnNormalizationUtils.normalizeId === 'function'
    ? turnNormalizationUtils.normalizeId
    : function fallbackNormalizeId(value) { return String(value || '').trim(); };
  const cloneSortKey = typeof turnNormalizationUtils.cloneSortKey === 'function'
    ? turnNormalizationUtils.cloneSortKey
    : function fallbackCloneSortKey(value) {
      const v = Array.isArray(value) ? value : [0, 0, 0];
      return [Number(v[0]) || 0, Number(v[1]) || 0, Number(v[2]) || 0];
      };
  const sortKeyCompare = turnNormalizationUtils.sortKeyCompare;
  function traceEventCompare(left, right) {
    const hasLeftKey = Array.isArray(left && left.sort_key) && left.sort_key.length >= 3;
    const hasRightKey = Array.isArray(right && right.sort_key) && right.sort_key.length >= 3;
    if (hasLeftKey && hasRightKey) {
      const byKey = sortKeyCompare(left.sort_key, right.sort_key);
      if (byKey !== 0) return byKey;
    }
    const rawLeftSeq = left && left.event_seq;
    const rawRightSeq = right && right.event_seq;
    const leftSeq = rawLeftSeq != null && rawLeftSeq !== '' ? Number(rawLeftSeq) : NaN;
    const rightSeq = rawRightSeq != null && rawRightSeq !== '' ? Number(rawRightSeq) : NaN;
    const hasLeftSeq = Number.isInteger(leftSeq) && leftSeq >= 0;
    const hasRightSeq = Number.isInteger(rightSeq) && rightSeq >= 0;
    if (hasLeftSeq && hasRightSeq && leftSeq !== rightSeq) {
      return leftSeq - rightSeq;
    }
    return sortKeyCompare(left && left.sort_key, right && right.sort_key);
  }
  const resolveTerminalPresentation = terminalStateUtils.resolveTerminalPresentation;
  if (typeof resolveTerminalPresentation !== 'function') {
    throw new Error('renderer-stream-terminal-state must load before renderer-stream-rehydrate');
  }

  const REPLAYABLE_KINDS = new Set([
    'started',
    'reasoning_phase',
    'assistant_text_segment',
    'tool_use',
    'tool_executing',
    'tool_result',
    'approval_requested',
    'user_questions_requested',
    'approval_resolved',
    'stream_reset',
    'complete',
    'error',
    // Everything below became replayable on 2026-08-25, when
    // canonical_renderer_projection went default-on and this replay became the
    // PRODUCER of hydrated rows rather than a side-channel for live state.
    //
    // The list is an allow-list, and shapePersistedEventForReducer returns null
    // for anything outside it. That was harmless while the turn-row projector
    // built the hydrated rows -- these kinds simply were not the fold's business.
    // Under delegation the same silence deletes rows: every one of these kinds
    // renders, and the fold learned to build all of them in Wave 3a.
    'user_prompt',
    'attachment_cluster',
    'assistant_error',
    'system_notice',
    'source_citations',
    'agent_progress',
    'slash_output',
    'interactive_batch',
    'interactive_recap',
    'proactive_suggestion',
    'plan_object',
    // The canonical fold is now the reconcile-time producer of the plan row.
    'plan_document',
    'plan_proposal',
  ]);

  // Kinds that are not the assistant speaking. shapePersistedEventForReducer
  // mirrors primary_message_id onto primary_assistant_message_id, and the fold
  // latches the first one it sees as the turn's assistant message -- so without
  // this the user's own message id becomes the turn's assistant id, because
  // user_prompt is the first event of every turn.
  const NON_ASSISTANT_KINDS = new Set(['user_prompt', 'attachment_cluster']);

  // A persisted turn_failed/turn_cancelled is stored as `assistant_error`
  // (PERSISTED_KIND_BY_TYPE in services/backend/canonical-turn-event.js). It used
  // to be remapped here onto the reducer's terminal `error` kind, which stamps
  // turn.status and builds NO row -- correct while the historical error row was
  // the projector's to build, and a silent row deletion the moment the fold became
  // the producer under canonical_renderer_projection. The remap took the terminal
  // error card off the timeline; tests/renderer-chat-terminal-error-card.test.js
  // caught it.
  //
  // `assistant_error` now replays as itself: the fold builds the system_notice row
  // AND stamps the terminal status, so the turn still settles into Needs-Recovery
  // instead of limbo (empty status -> phantom "Writing"/"Thinking";
  // session-persistence audit #2) without the row going missing.
  const REHYDRATE_KIND_REMAP = Object.freeze({});

  // The backend session summary's `active_turn` is the authoritative "a turn is
  // genuinely in flight" signal for gating live-state rehydration: setActiveTurn
  // and clearActiveTurn always persist, so a settled turn has active_turn === null
  // while an interrupted (orphaned) turn still carries it. New records carry
  // logical turn_id separately; legacy records fall back to stream/request. Returns the
  // in-flight turn_id, or '' when nothing is in flight.
  function resolveInFlightTurnId(activeTurn) {
    if (!activeTurn || typeof activeTurn !== 'object' || Array.isArray(activeTurn)) {
      return '';
    }
    return normalizeId(activeTurn.turn_id) || normalizeId(activeTurn.turnId)
      || normalizeId(activeTurn.stream_id || activeTurn.streamId)
      || normalizeId(activeTurn.request_id || activeTurn.requestId);
  }

  // Forward the backend summary's `activeTurn` onto a rehydrate-options object
  // ONLY when the source payload actually carries the key. This is the single
  // definition of the opt-in-by-key-presence gate contract (see the gate in
  // rehydrateSessionLiveState): a stored `activeTurn: null` opts into the
  // settled-skip, while a payload that never set the key keeps the legacy
  // replay-everything behavior used by the reopen bridge
  // (renderer-stream-handler-lifecycle.js).
  function withActiveTurnForwarded(baseOptions, source) {
    return source && Object.prototype.hasOwnProperty.call(source, 'activeTurn')
      ? { ...baseOptions, activeTurn: source.activeTurn }
      : baseOptions;
  }

  function shapePersistedEventForReducer(persistedEvent, ordinal) {
    if (!persistedEvent || typeof persistedEvent !== 'object' || Array.isArray(persistedEvent)) {
      return null;
    }
    const rawKind = normalizeId(persistedEvent.kind);
    const kind = REHYDRATE_KIND_REMAP[rawKind] || rawKind;
    if (!kind || !REPLAYABLE_KINDS.has(kind)) {
      return null;
    }
    const turnId = normalizeId(persistedEvent.turn_id || persistedEvent.turnId);
    if (!turnId) {
      return null;
    }
    const sourceMessageIds = Array.isArray(persistedEvent.source_message_ids)
      ? persistedEvent.source_message_ids.map((value) => normalizeId(value)).filter(Boolean)
      : [];
    const payload = persistedEvent.payload && typeof persistedEvent.payload === 'object' && !Array.isArray(persistedEvent.payload)
      ? persistedEvent.payload
      : {};
    const event = {
      event_id: normalizeId(persistedEvent.event_id) || `${turnId}:${kind}:${ordinal}`,
      turn_id: turnId,
      kind,
      primary_message_id: normalizeId(persistedEvent.primary_message_id),
      primary_assistant_message_id: NON_ASSISTANT_KINDS.has(kind)
        ? ''
        : normalizeId(persistedEvent.primary_message_id),
      source_message_ids: sourceMessageIds,
      sort_key: Array.isArray(persistedEvent.sort_key) && persistedEvent.sort_key.length >= 3
        ? cloneSortKey(persistedEvent.sort_key)
        : cloneSortKey([ordinal, 0, 0]),
      payload,
    };
    if (persistedEvent.phase_id) {
      event.phase_id = normalizeId(persistedEvent.phase_id);
    }
    if (persistedEvent.tool_call_id) {
      event.tool_call_id = normalizeId(persistedEvent.tool_call_id);
    }
    if (persistedEvent.status) {
      event.status = normalizeId(persistedEvent.status);
    }
    if (persistedEvent.assistant_phase) {
      event.assistant_phase = normalizeId(persistedEvent.assistant_phase);
    }
    if (persistedEvent.segment_group_index != null && Number.isInteger(Number(persistedEvent.segment_group_index))) {
      event.segment_group_index = Math.max(0, Math.floor(Number(persistedEvent.segment_group_index)));
    }
    // assistant_error joins the terminal kinds because the fold now reads
    // event.terminal_status off it to settle the turn -- the job the remap onto
    // `error` used to do before that remap started deleting the error row.
    if (kind === 'complete' || kind === 'error' || kind === 'assistant_error') {
      const rawTerminalStatus = persistedEvent.terminal_status
        || payload.terminal_status
        || payload.terminalStatus
        || payload.recovery_class;
      // assistant_error's own name is not a canonical terminal status, so it
      // falls back to `error` -- the status the remap onto the `error` kind used
      // to produce. Without this a payload with no terminal_status settles as
      // 'unknown' and the deck never reaches Needs-Recovery.
      event.terminal_status = resolveTerminalPresentation(rawTerminalStatus, {
        fallbackStatus: kind === 'assistant_error' ? 'error' : kind,
      }).status;
    }
    return event;
  }

  function replayPersistedEvents(reducerState, persistedEvents, options = {}) {
    if (!reducerState || typeof applyTurnStreamEvent !== 'function') {
      return reducerState;
    }
    const appendClientLog = typeof options.appendClientLog === 'function'
      ? options.appendClientLog
      : () => {};
    const sessionId = normalizeId(options.sessionId);
    const list = Array.isArray(persistedEvents) ? persistedEvents : [];
    for (let index = 0; index < list.length; index += 1) {
      try {
        const reducerEvent = shapePersistedEventForReducer(list[index], index);
        if (!reducerEvent) {
          continue;
        }
        const turn = reducerState.turns_by_id?.[reducerEvent.turn_id];
        const ignoredBefore = turn?.ignored_terminal_event_count || 0;
        applyTurnStreamEvent(reducerState, reducerEvent);
        const updatedTurn = reducerState.turns_by_id?.[reducerEvent.turn_id];
        if (updatedTurn?.ignored_terminal_event_count > ignoredBefore) {
          appendClientLog('WARN', 'stream.rehydrate_terminal_ignored', {
            sessionId: sessionId.slice(0, 30),
            turnId: reducerEvent.turn_id.slice(0, 30),
            reason: updatedTurn.last_ignored_terminal_reason,
          });
        }
      } catch (error) {
        let kind;
        try {
          kind = normalizeId(list[index]?.kind);
        } catch (_kindError) {
          kind = '';
        }
        try {
          appendClientLog('WARN', 'stream.rehydrate_event_failed', {
            sessionId: sessionId.slice(0, 30),
            eventIndex: index,
            kind,
            message: String(error?.message || error).slice(0, 200),
          });
        } catch (_logError) { /* best effort */ }
      }
    }
    return reducerState;
  }

  function rehydrateSessionLiveState(options = {}) {
    const {
      sessionId,
      turnEvents,
      liveStateStore,
      appendClientLog = () => {},
    } = options;
    const normalizedSessionId = normalizeId(sessionId);
    if (!normalizedSessionId) {
      return null;
    }
    if (typeof createTurnReducerState !== 'function') {
      return null;
    }
    const events = Array.isArray(turnEvents) ? turnEvents : [];
    if (!events.length) {
      return null;
    }
    // Gate live seeding on a genuinely in-flight turn. Replaying a settled
    // session's persisted turn_events[] leaves the reducer's active_turn_id on
    // the last completed turn (empty status), which the Active Turn V2 deck
    // renders as a phantom "Writing"/"Thinking" on reopen (session-persistence
    // audit #2). Callers pass the backend summary's `activeTurn` to opt in;
    // direct callers that omit the key keep the legacy replay-everything behavior
    // (historical row projection is unaffected — persisted rows render on their
    // own path).
    if (Object.prototype.hasOwnProperty.call(options, 'activeTurn')) {
      const inFlightTurnId = resolveInFlightTurnId(options.activeTurn);
      const hasInFlightTurn = Boolean(inFlightTurnId)
        && events.some((event) => normalizeId(event && (event.turn_id || event.turnId)) === inFlightTurnId);
      if (!hasInFlightTurn) {
        try {
          appendClientLog('DEBUG', 'stream.rehydrate_skipped_settled', {
            sessionId: normalizedSessionId.slice(0, 30),
            eventCount: events.length,
            inFlight: Boolean(inFlightTurnId),
          });
        } catch (_logError) { /* best effort */ }
        return null;
      }
    }
    let reducerState;
    try {
      // Thread the DC1 deterministic-row_id opt-in so a reopen-seeded live turn
      // stamps the same row_ids as the hydrated projection it reconciles against.
      reducerState = createTurnReducerState({ deterministicRowId: options.deterministicRowId === true });
      replayPersistedEvents(reducerState, events, {
        sessionId: normalizedSessionId,
        appendClientLog,
      });
      const inFlightTurnId = resolveInFlightTurnId(options.activeTurn);
      const inFlightStreamId = normalizeId(options.activeTurn?.stream_id || options.activeTurn?.streamId)
        || normalizeId(options.activeTurn?.request_id || options.activeTurn?.requestId);
      if (inFlightTurnId && inFlightStreamId && reducerState.turns_by_id?.[inFlightTurnId]) {
        reducerState.turns_by_id[inFlightTurnId].stream_id = inFlightStreamId;
      }
    } catch (error) {
      try {
        appendClientLog('WARN', 'stream.rehydrate_failed', {
          sessionId: normalizedSessionId.slice(0, 30),
          message: String(error?.message || error).slice(0, 200),
          eventCount: events.length,
        });
      } catch (_logError) { /* best effort */ }
      return null;
    }
    if (liveStateStore && typeof liveStateStore.set === 'function') {
      liveStateStore.set(normalizedSessionId, reducerState);
    }
    try {
      appendClientLog('DEBUG', 'stream.rehydrate_completed', {
        sessionId: normalizedSessionId.slice(0, 30),
        eventCount: events.length,
        turnCount: reducerState.turns_by_id
          ? Object.keys(reducerState.turns_by_id).length
          : 0,
      });
    } catch (_logError) { /* best effort */ }
    return reducerState;
  }

  const DIRECT_RENDER_OWNER_ROW_KINDS = new Set([
    'user_bubble',
    'assistant_text',
    'tool_step',
    'tool_call',
    'tool_result',
    'approval_gap',
    'system_notice',
    'agent_progress',
    'batch',
    'recap',
    'suggestion',
    'slash_output',
    'attachment',
    'plan_object',
    'plan_document',
    'plan_proposal',
  ]);

  function assignRenderMessageIds(rows) {
    const sourceRows = Array.isArray(rows) ? rows : [];
    const directOwners = sourceRows.map((row) => {
      if (!row || typeof row !== 'object') return '';
      return DIRECT_RENDER_OWNER_ROW_KINDS.has(normalizeId(row.kind))
        ? normalizeId(row.primary_message_id)
        : '';
    });
    const nextOwners = new Array(sourceRows.length);
    let nextOwner = '';
    for (let index = sourceRows.length - 1; index >= 0; index -= 1) {
      nextOwners[index] = nextOwner;
      if (directOwners[index]) {
        nextOwner = directOwners[index];
      }
    }
    let previousOwner = '';
    for (let index = 0; index < sourceRows.length; index += 1) {
      const row = sourceRows[index];
      if (!row || typeof row !== 'object') continue;
      const directOwner = directOwners[index];
      if (directOwner) {
        row.render_message_id = directOwner;
        previousOwner = directOwner;
        continue;
      }
      row.render_message_id = nextOwners[index] || previousOwner || normalizeId(row.primary_message_id);
    }
    return sourceRows;
  }

  let cachedViewModelFactory = undefined;
  function resolveViewModelFactory() {
    if (cachedViewModelFactory !== undefined) {
      return cachedViewModelFactory;
    }
    const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};
    if (globalRef.rendererTurnViewModel && typeof globalRef.rendererTurnViewModel.buildTurnViewModel === 'function') {
      cachedViewModelFactory = globalRef.rendererTurnViewModel.buildTurnViewModel;
      return cachedViewModelFactory;
    }
    if (typeof require === 'function') {
      try {
        const mod = require('./renderer-turn-view-model');
        cachedViewModelFactory = mod && typeof mod.buildTurnViewModel === 'function' ? mod.buildTurnViewModel : null;
        return cachedViewModelFactory;
      } catch (_error) {
        cachedViewModelFactory = null;
        return cachedViewModelFactory;
      }
    }
    cachedViewModelFactory = null;
    return cachedViewModelFactory;
  }

  function applyViewModelEnrichments(rows, viewModel) {
    if (!Array.isArray(rows) || !viewModel || !Array.isArray(viewModel.toolCalls)) {
      return;
    }
    const toolCallByCallId = new Map();
    for (const toolCall of viewModel.toolCalls) {
      const callId = normalizeId(toolCall && toolCall.toolCallId);
      if (callId) toolCallByCallId.set(callId, toolCall);
    }
    if (!toolCallByCallId.size) return;
    for (const row of rows) {
      if (!row || !row.payload) continue;
      const kind = row.kind;
      if (kind === 'approval_gap') {
        const call = toolCallByCallId.get(normalizeId(row.tool_call_id || row.payload.tool_call_id));
        if (call && call.state === 'interrupted' && row.payload.state !== 'resolved') {
          row.payload.state = 'interrupted';
        }
        continue;
      }
      if (kind !== 'tool_step' && kind !== 'tool_call' && kind !== 'tool_result') continue;
      const callId = normalizeId(row.tool_call_id || (row.payload && row.payload.tool_call_id));
      if (!callId) continue;
      const canonical = toolCallByCallId.get(callId);
      if (!canonical) continue;
      const rawTerminal = normalizeId(canonical.rawTerminal);
      if (rawTerminal && !Object.prototype.hasOwnProperty.call(row.payload, 'raw_terminal')) {
        row.payload.raw_terminal = rawTerminal;
      }
      if (
        (kind === 'tool_step' || kind === 'tool_call')
        && canonical.state
        && canonical.state !== row.payload.state
      ) {
        row.payload.state = canonical.state;
      }
    }
  }

  function projectPersistedEventsWithReducer(persistedEvents, options = {}) {
    if (typeof createTurnReducerState !== 'function' || typeof applyTurnStreamEvent !== 'function') {
      return null;
    }
    const reducerState = createTurnReducerState({
      deterministicRowId: options.deterministicRowId === true,
      replaying: true,
    });
    const orderedEvents = Array.isArray(persistedEvents)
      ? persistedEvents.slice().sort(traceEventCompare)
      : [];
    replayPersistedEvents(reducerState, orderedEvents, options);
    const requestedTurnId = normalizeId(options.turnId || options.turn_id);
    const turnsById = reducerState && reducerState.turns_by_id ? reducerState.turns_by_id : {};
    const activeTurnId = normalizeId(reducerState.active_turn_id);
    const resolvedTurnId = requestedTurnId && turnsById[requestedTurnId]
      ? requestedTurnId
      : activeTurnId || Object.keys(turnsById)[0] || '';
    const turn = resolvedTurnId ? turnsById[resolvedTurnId] : null;
    if (!turn) {
      return null;
    }
    // Stamp plan approval_variant on exit_plan_mode approval_gap rows when a
    // pending plan_document row exists for the same tool call (in persisted logs
    // the plan_document event often follows approval_requested).
    const pendingPlanCallIds = new Set();
    for (const row of Array.isArray(turn.rows) ? turn.rows : []) {
      if (row && row.kind === 'plan_document' && row.payload && row.payload.state === 'pending') {
        const planCallId = normalizeId(row.payload.tool_call_id || row.tool_call_id);
        if (planCallId) pendingPlanCallIds.add(planCallId);
      }
    }
    if (pendingPlanCallIds.size > 0) {
      for (const row of Array.isArray(turn.rows) ? turn.rows : []) {
        if (row && row.kind === 'approval_gap' && row.payload && !row.payload.approval_variant) {
          const callId = normalizeId(row.tool_call_id || row.payload.tool_call_id);
          if (callId && pendingPlanCallIds.has(callId) && normalizeId(row.payload.tool_name) === 'exit_plan_mode') {
            row.payload.approval_variant = 'plan';
          }
        }
      }
    }
    // This entry point projects a COMPLETE persisted log, unlike
    // rehydrateSessionLiveState above, which restores live state for a turn that
    // may still be streaming. Only here can the fold conclude that a tool left
    // running never got a result -- so only here is it sealed.
    if (options.seal !== false && typeof sealTurnRows === 'function') {
      sealTurnRows(turn, { sealPendingApprovals: options.sealPendingApprovals !== false });
    }
    const rawRows = Array.isArray(turn.rows) ? turn.rows.slice() : [];
    const rows = options.assignRenderMessageIds === true
      ? assignRenderMessageIds(rawRows)
      : rawRows;
    return {
      state: reducerState,
      turn,
      rows,
      viewModel: null,
    };
  }

  // Unified persisted-turn projection: folds turn.events through the canonical
  // reducer and builds/applies the turn view-model in one pass. Cold-reopen
  // callers default `sealPendingApprovals` to false so genuinely pending/parked
  // approvals survive reload while `applyViewModelEnrichments` still seals
  // mismatched or post-error approvals to `interrupted`.
  function projectTurn(turn, options = {}) {
    const opts = options || {};
    const events = Array.isArray(turn && turn.events) ? turn.events : [];
    const projection = projectPersistedEventsWithReducer(events, {
      sessionId: opts.sessionId,
      turnId: normalizeId(turn && turn.turn_id),
      deterministicRowId: opts.deterministicRowId === true,
      seal: opts.seal !== false,
      sealPendingApprovals: opts.sealPendingApprovals === true,
      assignRenderMessageIds: opts.assignRenderMessageIds !== false,
      appendClientLog: opts.appendClientLog,
    });
    const rows = projection && Array.isArray(projection.rows) ? projection.rows : [];
    const build = resolveViewModelFactory();
    let viewModel = null;
    if (typeof build === 'function') {
      viewModel = build(turn, {
        messageById: opts.messageById || null,
        toolMessageIdsByCallId: opts.toolMessageIdsByCallId || null,
      });
      applyViewModelEnrichments(rows, viewModel);
    }
    return { rows, viewModel };
  }

  function projectTurnRows(persistedEvents, options = {}) {
    const opts = options || {};
    const projection = projectPersistedEventsWithReducer(persistedEvents, {
      sessionId: opts.sessionId,
      turnId: opts.turnId || opts.turn_id,
      deterministicRowId: opts.deterministicRowId === true,
      seal: opts.seal !== false,
      sealPendingApprovals: opts.sealPendingApprovals === true,
      assignRenderMessageIds: opts.assignRenderMessageIds !== false,
      appendClientLog: opts.appendClientLog,
    });
    return projection && Array.isArray(projection.rows) ? projection.rows : [];
  }

  return Object.freeze({
    rehydrateSessionLiveState,
    projectPersistedEventsWithReducer,
    projectTurn,
    projectTurnRows,
    assignRenderMessageIds,
    applyViewModelEnrichments,
    shapePersistedEventForReducer,
    replayPersistedEvents,
    resolveInFlightTurnId,
    withActiveTurnForwarded,
    REPLAYABLE_KINDS,
  });
});
