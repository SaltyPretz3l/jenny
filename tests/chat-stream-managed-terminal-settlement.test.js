'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  settleManagedAssistantCompletion,
  settleManagedFailureTerminal,
  settleManagedQuestionBatch,
  supportsManagedTerminalCoordinator,
} = require('../services/backend/chat-stream-managed-terminal-settlement');
const {
  createManagedChatStreamRuntime,
} = require('../services/backend/chat-stream-managed-runtime');

function context() {
  const captured = [];
  const order = [];
  const retargetCalls = [];
  const identity = {
    sessionId: 'session_1', sessionIncarnation: 'inc_1', generation: 1,
    turnId: 'turn_1', streamId: 'stream_1', userMessageId: 'user_1',
  };
  const store = { getSessionMessages: () => [], commitTerminal() {} };
  const service = { terminalCoordinator: { async settle(request) {
    order.push('settle');
    captured.push(request);
    return { ok: true, visibleTerminal: true, durableTerminal: true };
  } } };
  const slice = { phases: [], visibleSegments: [], toolSteps: [] };
  // Reasoning-ownership spy: the recording-layer retarget must run before the
  // coordinator serializes the turn events, so both the call shape and the
  // ordering relative to settle are observable here.
  const turnEventCollector = {
    retargetCapturedEvents(turnId, options) {
      order.push('retarget');
      retargetCalls.push({ turnId, ...options });
      return 1;
    },
  };
  return {
    captured,
    order,
    retargetCalls,
    slice,
    ctx: {
      service, turnLease: { identity, store }, streamId: 'stream_1', resolvedSessionId: 'session_1',
      assistantBaseMessageId: 'assistant_stream_1', assistantText: 'Before. After.',
      currentSegmentText: 'After.', textSegmentIndex: 1, hasPersistedSegments: true,
      persistedTextSegmentIds: ['assistant_stream_1_seg0'], segmentPersistRefused: false,
      refusedTextSegments: [],
      reasoningEntries: [], model: 'local', normalizedPreferences: {},
      normalizedInteractiveResponse: null, exchangeTitle: '', eventBase: { streamId: 'stream_1' },
      turnUsage: null, unfinishedToolRepairs: [], turnEventCollector,
      transcriptCollector: { slice, completeCurrentPhase() {}, resetSlice() {} },
      visibleCompletionEmitted: false, terminalPersistRefused: false,
      visibleAssistantMessageId: 'assistant_stream_1_seg0', onVisibleCompletion() {},
      streamSawBatch: false, userMessagePersisted: true,
      terminalCoordinatorHandled: false,
    },
  };
}

test('managed segmented completion commits only the tail and keeps repair content non-duplicating', async () => {
  const { captured, ctx } = context();
  assert.equal(supportsManagedTerminalCoordinator(ctx), true);
  const settled = await settleManagedAssistantCompletion(ctx);
  assert.equal(settled.handled, true);
  assert.equal(captured[0].messages.length, 1);
  assert.equal(captured[0].messages[0].content, 'After.');
  assert.equal(captured[0].terminal.repairMessage.content, 'After.');
  assert.equal(ctx.terminalCoordinatorHandled, true);
});

test('managed completion persists and emits a resumable stop when present', async () => {
  const { captured, ctx } = context();
  ctx.resumableStop = 'context_budget';

  await settleManagedAssistantCompletion(ctx);

  assert.equal(captured[0].messages[0].resumable_stop, 'context_budget');
  assert.equal(captured[0].terminal.rendererPayload.resumableStop, 'context_budget');
  assert.equal('context_compactions' in captured[0].messages[0], false, 'no compaction keys unless one happened');
});

test('managed completion persists the collected context compactions on the assistant message', async () => {
  const { captured, ctx, slice } = context();
  slice.contextCompactions = [
    { strategy: 'macro', phase: 'preflight', tokensBefore: 9000, tokensAfter: 3000, summaryExcerpt: 'first' },
    { strategy: 'micro', phase: 'tool_loop', tokensBefore: 8000, tokensAfter: 5000, summaryExcerpt: 'second' },
  ];

  await settleManagedAssistantCompletion(ctx);

  const message = captured[0].messages[0];
  assert.deepEqual(message.context_compactions, slice.contextCompactions);
  assert.deepEqual(message.context_compacted, slice.contextCompactions[1]);
  assert.notEqual(message.context_compactions, slice.contextCompactions, 'cloned, not shared');
});

test('managed completion omits resumable stop fields when absent', async () => {
  const { captured, ctx } = context();

  await settleManagedAssistantCompletion(ctx);

  assert.equal(Object.hasOwn(captured[0].messages[0], 'resumable_stop'), false);
  assert.equal(Object.hasOwn(captured[0].terminal.rendererPayload, 'resumableStop'), false);
});

test('non-coordinator completion emits resumableStop only when chat.done carries it', async () => {
  for (const [suffix, resumableStop] of [
    ['present', 'max_iterations'],
    ['absent', null],
  ]) {
    const emittedEvents = [];
    const persistedMessages = [];
    const service = {
      featureFlags: {},
      emit(eventName, payload) {
        emittedEvents.push({ eventName, payload });
      },
      _emitServiceLog() {},
      renameSession: async () => null,
      sessionStore: {
        appendMessage(_sessionId, message) {
          persistedMessages.push(message);
          return message;
        },
        setSessionPreferences() {},
        getActiveTurn() { return null; },
        setActiveTurn() {},
        touchActiveTurn() {},
        clearActiveTurn() {},
        getSessionMessages() { return []; },
      },
    };
    const runtime = createManagedChatStreamRuntime({
      service,
      resolvedSessionId: `session_${suffix}`,
      streamId: `stream_${suffix}`,
      normalizedPreferences: {},
      normalizedInteractiveResponse: null,
      normalizedAttachments: [],
      transcriptPrompt: 'Prompt',
      userMessageId: `user_${suffix}`,
    });
    const notificationDeps = { toolContext: {}, handleToolNotification() {} };
    runtime.handleNotification({
      method: 'chat.token',
      params: { delta: 'Done.' },
    }, notificationDeps);
    runtime.handleNotification({
      method: 'chat.done',
      params: {
        stop_reason: 'end_turn',
        ...(resumableStop ? { resumable_stop: resumableStop } : {}),
      },
    }, notificationDeps);

    await runtime.settleTerminalResult({ status: 'completed' });

    const complete = emittedEvents.find(
      (entry) => entry.eventName === 'chat-stream' && entry.payload?.type === 'complete'
    );
    assert.ok(complete);
    if (resumableStop) {
      assert.equal(complete.payload.resumableStop, resumableStop);
      assert.equal(persistedMessages[0].resumable_stop, resumableStop);
    } else {
      assert.equal(Object.hasOwn(complete.payload, 'resumableStop'), false);
      assert.equal(Object.hasOwn(persistedMessages[0], 'resumable_stop'), false);
    }
  }
});

function resumableStopRuntimeService(persistedMessages, emittedEvents) {
  return {
    featureFlags: {},
    emit(eventName, payload) { emittedEvents.push({ eventName, payload }); },
    _emitServiceLog() {},
    renameSession: async () => null,
    sessionStore: {
      appendMessage(_sessionId, message) { persistedMessages.push(message); return message; },
      setSessionPreferences() {},
      getActiveTurn() { return null; },
      setActiveTurn() {},
      touchActiveTurn() {},
      clearActiveTurn() {},
      getSessionMessages() { return []; },
    },
  };
}

// A tool-cap turn ran tools by definition, so its text was already flushed at a
// tool boundary and the FINAL slice is persisted by persistCurrentTextSegment --
// not by buildAssistantCompletionTerminalMutation. Without the finalize-only
// carry the button paints live and vanishes on reload.
test('non-coordinator segmented completion still persists resumable_stop on the final slice', async () => {
  const emittedEvents = [];
  const persistedMessages = [];
  const runtime = createManagedChatStreamRuntime({
    service: resumableStopRuntimeService(persistedMessages, emittedEvents),
    resolvedSessionId: 'session_seg_stop',
    streamId: 'stream_seg_stop',
    normalizedPreferences: {},
    normalizedInteractiveResponse: null,
    normalizedAttachments: [],
    transcriptPrompt: 'Prompt',
    userMessageId: 'user_seg_stop',
  });
  const notificationDeps = { toolContext: {}, handleToolNotification() {} };

  runtime.handleNotification({ method: 'chat.token', params: { delta: 'Looking.' } }, notificationDeps);
  runtime.handleNotification({ method: 'tool.executing', params: { tool_call_id: 'call_1', tool_name: 'read_file' } }, notificationDeps);
  runtime.handleNotification({ method: 'chat.token', params: { delta: 'Reached this turn tool limit.' } }, notificationDeps);
  runtime.handleNotification({
    method: 'chat.done',
    params: { stop_reason: 'end_turn', resumable_stop: 'tool_cap' },
  }, notificationDeps);

  await runtime.settleTerminalResult({ status: 'completed' });

  const finalMessage = persistedMessages[persistedMessages.length - 1];
  assert.equal(persistedMessages.length > 1, true);
  assert.equal(finalMessage.resumable_stop, 'tool_cap');
  // Only the final slice carries it -- a boundary segment is not the turn's end.
  assert.equal(Object.hasOwn(persistedMessages[0], 'resumable_stop'), false);
});

// The coordinator path reads the detail off the runtime ctx, so this is the only
// test that fails if the ctx getter is dropped: the settlement tests above build
// ctx as a plain object literal and never touch the real closure.
test('coordinator settle reads resumable_stop through the real runtime ctx', async () => {
  const emittedEvents = [];
  const persistedMessages = [];
  const settleRequests = [];
  const service = resumableStopRuntimeService(persistedMessages, emittedEvents);
  service.terminalCoordinator = {
    async settle(request) {
      settleRequests.push(request);
      return { ok: true, visibleTerminal: true, durableTerminal: true, persistedMessageIds: [] };
    },
  };
  const runtime = createManagedChatStreamRuntime({
    service,
    resolvedSessionId: 'session_ctx_stop',
    streamId: 'stream_ctx_stop',
    normalizedPreferences: {},
    normalizedInteractiveResponse: null,
    normalizedAttachments: [],
    transcriptPrompt: 'Prompt',
    userMessageId: 'user_ctx_stop',
    turnLease: {
      identity: {
        sessionId: 'session_ctx_stop', sessionIncarnation: 'inc_1', generation: 1,
        turnId: 'turn_ctx_stop', streamId: 'stream_ctx_stop', userMessageId: 'user_ctx_stop',
      },
      store: { getSessionMessages: () => [], commitTerminal() {} },
    },
  });
  const notificationDeps = { toolContext: {}, handleToolNotification() {} };

  runtime.handleNotification({ method: 'chat.token', params: { delta: 'Done.' } }, notificationDeps);
  runtime.handleNotification({
    method: 'chat.done',
    params: { stop_reason: 'end_turn', resumable_stop: 'diminishing_returns' },
  }, notificationDeps);

  await runtime.settleTerminalResult({ status: 'completed' });

  assert.equal(settleRequests.length, 1);
  assert.equal(settleRequests[0].messages[0].resumable_stop, 'diminishing_returns');
  assert.equal(settleRequests[0].terminal.rendererPayload.resumableStop, 'diminishing_returns');
});


test('managed segment refusal commits the exact missing suffix without duplicating its durable prefix', async () => {
  const { captured, ctx } = context();
  ctx.segmentPersistRefused = true;
  ctx.textSegmentIndex = 2;
  ctx.refusedTextSegments = [{
    id: 'assistant_stream_1_seg1',
    role: 'assistant',
    content: 'Middle. ',
    timestamp: '2026-07-14T12:00:01.000Z',
    client_message_id: 'assistant_stream_1_seg1',
    model_used: 'local',
  }];

  await settleManagedAssistantCompletion(ctx);

  assert.deepEqual(
    captured[0].messages.map((message) => [message.id, message.content]),
    [
      ['assistant_stream_1_seg1', 'Middle. '],
      ['assistant_stream_1_seg2', 'After.'],
    ]
  );
  assert.equal(captured[0].terminal.repairMessage.content, 'Middle. After.');
  assert.equal(captured[0].terminal.preexistingRefusalReason, undefined);
});

test('managed segmented completion retargets the final slice reasoning onto the settled segment id', async () => {
  const { ctx, order, retargetCalls, slice } = context();
  slice.phases = [
    { phase_kind: 'text', phase_id: 'phase_t1' },
    { phase_kind: 'reasoning', phase_id: 'phase_r2' },
  ];

  await settleManagedAssistantCompletion(ctx);

  assert.deepEqual(retargetCalls, [{
    turnId: 'stream_1',
    phaseIds: ['phase_r2'],
    messageId: 'assistant_stream_1_seg1',
  }]);
  // The coordinator serializes captured events inside settle, so a retarget
  // that lands after it never reaches disk.
  assert.deepEqual(order, ['retarget', 'settle']);
});

test('managed text-less settle persists a content-less segment for trailing reasoning', async () => {
  const { captured, ctx, retargetCalls, slice } = context();
  const visibleCompletions = [];
  ctx.assistantText = 'Before the tool.';
  ctx.currentSegmentText = '';
  ctx.onVisibleCompletion = (completion) => visibleCompletions.push(completion);
  slice.phases = [{
    phase_kind: 'reasoning',
    phase_id: 'phase_r2',
    entries: [{ id: 'entry_r2', text: 'Checking the result.' }],
  }];

  await settleManagedAssistantCompletion(ctx);

  assert.equal(captured[0].messages.length, 1);
  assert.equal(captured[0].messages[0].id, 'assistant_stream_1_seg1');
  assert.equal(captured[0].messages[0].content, '');
  assert.deepEqual(captured[0].messages[0].reasoning.entries, [
    { id: 'entry_r2', text: 'Checking the result.', timestamp: '' },
  ]);
  assert.equal(captured[0].terminal.repairMessage, undefined);
  assert.deepEqual(retargetCalls, [{
    turnId: 'stream_1',
    phaseIds: ['phase_r2'],
    messageId: 'assistant_stream_1_seg1',
  }]);
  assert.equal(ctx.visibleAssistantMessageId, 'assistant_stream_1_seg1');
  assert.deepEqual(visibleCompletions, [{
    sessionId: 'session_1',
    messageId: 'assistant_stream_1_seg1',
    content: 'Before the tool.',
    model: 'local',
    usage: null,
  }]);
});

test('a non-segmented completion leaves reasoning on the base assistant id', async () => {
  const { ctx, retargetCalls, slice } = context();
  ctx.hasPersistedSegments = false;
  ctx.persistedTextSegmentIds = [];
  ctx.textSegmentIndex = 0;
  ctx.currentSegmentText = 'Whole reply.';
  ctx.assistantText = 'Whole reply.';
  ctx.visibleAssistantMessageId = '';
  slice.phases = [{ phase_kind: 'reasoning', phase_id: 'phase_r1' }];

  await settleManagedAssistantCompletion(ctx);

  assert.equal(retargetCalls.length, 0);
});

test('managed question and denied failure are coordinator-owned terminals', async () => {
  const { captured, ctx } = context();
  const batch = { batch_id: 'batch_1', round_index: 1, questions: [{ id: 'q1' }] };
  await settleManagedQuestionBatch(ctx, batch);
  assert.equal(captured[0].terminal.kind, 'question_batch');
  ctx.turnLease.terminalCoordinatorRequest = null;
  await settleManagedFailureTerminal(ctx, { message: 'denied' }, {
    status: 'denied', terminalSubcode: '', persistAssistantFailure: false,
  });
  assert.equal(captured[1].terminal.kind, 'denied');
  assert.equal(captured[1].terminal.rendererPayload.type, 'error');
  assert.deepEqual(captured[1].messages, []);
});

test('managed failure terminals preserve provider usage for history recording', async () => {
  const { captured, ctx } = context();
  ctx.turnUsage = {
    input_tokens: 12,
    output_tokens: 4,
    total_tokens: 16,
    generation_tokens: 4,
    generation_duration_ms: 250,
    time_to_first_token_ms: 80,
    estimated: false,
  };

  await settleManagedFailureTerminal(ctx, { message: 'provider failed' }, {
    status: 'error', terminalSubcode: 'CMP-PROVIDER-0001', persistAssistantFailure: false,
  });

  assert.deepEqual(captured[0].terminal.rendererPayload.usage, ctx.turnUsage);
});

test('a failed turn still names the chat from the prompt-derived title', async () => {
  // Owner session 2026-09-19: an engine stall left a 25-message chat titled
  // "New Chat" because only a successful completion carried the title.
  const persisted = context();
  persisted.ctx.exchangeTitle = 'Badge primitive for the game';
  await settleManagedFailureTerminal(persisted.ctx, { message: 'engine stalled' }, {
    status: 'runtime_error', terminalSubcode: 'CMP-LOOP-0015', persistAssistantFailure: true,
  });
  assert.equal(persisted.captured[0].title, 'Badge primitive for the game');
  assert.equal(persisted.captured[0].messages.length, 1);

  // ...and when there is nothing to persist, the title still applies.
  const bare = context();
  bare.ctx.exchangeTitle = 'Badge primitive for the game';
  await settleManagedFailureTerminal(bare.ctx, { message: 'denied' }, {
    status: 'denied', terminalSubcode: '', persistAssistantFailure: false,
  });
  assert.equal(bare.captured[0].title, 'Badge primitive for the game');
  assert.deepEqual(bare.captured[0].messages, []);

  // A name the user gave the chat while the reply ran is kept.
  const renamed = context();
  renamed.ctx.exchangeTitle = 'Badge primitive for the game';
  renamed.ctx.service.sessionStore = { getSession: () => ({ id: 'session_1', title: 'My badge' }) };
  await settleManagedFailureTerminal(renamed.ctx, { message: 'stopped' }, {
    status: 'cancelled', terminalSubcode: '', persistAssistantFailure: true,
  });
  assert.equal(renamed.captured[0].title, null);

  // No candidate (the session was already titled) stays a no-op, not ''.
  const untitled = context();
  await settleManagedFailureTerminal(untitled.ctx, { message: 'engine stalled' }, {
    status: 'runtime_error', terminalSubcode: '', persistAssistantFailure: true,
  });
  assert.equal(untitled.captured[0].title, null);
});

test('consumed mid-turn mail rides the terminal mutation ahead of the assistant row (row 70 W2a)', async () => {
  const { buildIncludedRow } = require('../services/backend/session-message-envelope');
  const { makeEnvelope } = require('./helpers/session-mail-fixtures');
  const { createMidTurnMailState } = require('../services/backend/session-mail-mid-turn');
  const consumedRow = buildIncludedRow(makeEnvelope(1), { turn_id: 'turn_1' });
  const unconsumedRow = buildIncludedRow(makeEnvelope(2), { turn_id: 'turn_1' });
  const { captured, ctx } = context();
  ctx.midTurnMail = createMidTurnMailState();
  ctx.midTurnMail.reserved.set('snap-1', { rows: [consumedRow], messageIds: [consumedRow.session_message.message_id] });
  ctx.midTurnMail.reserved.set('snap-2', { rows: [unconsumedRow], messageIds: [unconsumedRow.session_message.message_id] });
  ctx.midTurnMail.consumed.add(consumedRow.session_message.message_id);

  await settleManagedAssistantCompletion(ctx);

  assert.deepEqual(captured[0].messages.map((message) => message.id), [consumedRow.id, 'assistant_stream_1_seg1']);
  assert.equal(captured[0].messages[0].role, 'context');
  assert.equal(ctx.midTurnMail.settled, true);
  assert.equal(ctx.midTurnMail.reserved.size, 0, 'finalized after the durable settle; the unconsumed snapshot released');

  // A refused terminal persists nothing: the mail returns to queued instead.
  const refused = context();
  refused.ctx.midTurnMail = createMidTurnMailState();
  refused.ctx.midTurnMail.reserved.set('snap-3', { rows: [consumedRow], messageIds: [consumedRow.session_message.message_id] });
  refused.ctx.unfinishedToolRepairFailure = 'tool_repair_refused';
  await settleManagedAssistantCompletion(refused.ctx);
  assert.equal(refused.captured.length, 0);
  assert.equal(refused.ctx.midTurnMail.settled, true);
  assert.equal(refused.ctx.midTurnMail.reserved.size, 0);
});

test('unconsumed steered messages are released before the terminal on every settle path, with the right reason (row 180)', async () => {
  const { createUserSteerState } = require('../services/backend/user-steer-mid-turn');
  const arm = (made) => {
    const emitted = [];
    made.ctx.service.emit = (name, payload) => { made.order.push('release'); emitted.push([name, payload]); };
    made.ctx.userSteer = createUserSteerState();
    made.ctx.userSteer.reserved.set('outbox_a', { prompt: 'a', attachments: [] });
    made.ctx.userSteer.reserved.set('outbox_b', { prompt: 'b', attachments: [] });
    made.ctx.userSteer.consumed.add('outbox_b');
    return emitted;
  };
  const released = (reason) => [['chat-stream', {
    type: 'user_steer_released', streamId: 'stream_1', sessionId: 'session_1', itemIds: ['outbox_a'], reason }]];

  const success = context();
  const successEvents = arm(success);
  await settleManagedAssistantCompletion(success.ctx);
  assert.deepEqual(successEvents, released('terminal'));
  assert.deepEqual(success.order.filter((step) => step !== 'retarget'), ['release', 'settle'], 'released before the terminal commits');
  assert.equal(success.ctx.userSteer.settled, true);

  const cancelled = context();
  const cancelEvents = arm(cancelled);
  await settleManagedFailureTerminal(cancelled.ctx, { message: 'stopped' }, {
    status: 'cancelled', terminalSubcode: '', persistAssistantFailure: false,
  });
  assert.deepEqual(cancelEvents, released('cancel'));

  const failed = context();
  const failEvents = arm(failed);
  await settleManagedFailureTerminal(failed.ctx, { message: 'engine stalled' }, {
    status: 'error', terminalSubcode: '', persistAssistantFailure: false,
  });
  assert.deepEqual(failEvents, released('terminal'));

  const refused = context();
  const refusedEvents = arm(refused);
  refused.ctx.unfinishedToolRepairFailure = 'tool_repair_refused';
  await settleManagedAssistantCompletion(refused.ctx);
  assert.deepEqual(refusedEvents, released('refused'));
  assert.equal(refused.captured.length, 0);

  // Nothing unconsumed: no event, and a ctx without steering state settles as before.
  const quiet = context();
  const quietEvents = arm(quiet);
  quiet.ctx.userSteer.consumed.add('outbox_a');
  await settleManagedAssistantCompletion(quiet.ctx);
  assert.deepEqual(quietEvents, []);
});

// F5: a turn that ends with no chat.done usage still stores the latest mid-turn context reading.
function midTurnReadingContext({ stored = null, throwOnWrite = false } = {}) {
  const made = context();
  const { buildContextUsageStreamEvent } = require('../services/backend/chat-stream-usage');
  const { noteLiveContextUsage } = require('../services/backend/live-context-usage');
  made.writes = [];
  made.logs = [];
  made.ctx.service.sessionStore = {
    getSessionSummary: () => (stored ? { context_usage: stored } : null),
    setSessionContextUsage(sessionId, record) {
      if (throwOnWrite) throw new Error('disk full');
      made.writes.push({ sessionId, record });
      return true;
    },
  };
  made.ctx.service._emitServiceLog = (level, name, fields) => made.logs.push({ level, name, fields });
  noteLiveContextUsage(made.ctx.service, 'session_1', buildContextUsageStreamEvent({
    phase: 'iteration', iteration: 3, context_used_tokens: 90000, context_used_source: 'provider',
    last_request_input_tokens: 90000, context_window: 256000, compact_threshold_tokens: 120668, model: 'local',
  }).usage);
  return made;
}
const FAILED = { status: 'error', terminalSubcode: '', persistAssistantFailure: false };

test('a failed turn with no chat.done usage stores its latest mid-turn context reading', async () => {
  const { ctx, writes } = midTurnReadingContext();
  await settleManagedFailureTerminal(ctx, { message: 'preempted' }, FAILED);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].sessionId, 'session_1');
  assert.equal(writes[0].record.used_tokens, 90000);
  assert.equal(writes[0].record.reading_source, 'mid_turn');
});

test('the mid-turn fallback also covers a completion and writes nothing once chat.done usage arrived', async () => {
  const completed = midTurnReadingContext();
  await settleManagedAssistantCompletion(completed.ctx);
  assert.equal(completed.writes.length, 1);
  assert.equal(completed.writes[0].record.reading_source, 'mid_turn');

  const withUsage = midTurnReadingContext();
  withUsage.ctx.turnUsage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 };
  await settleManagedFailureTerminal(withUsage.ctx, { message: 'late' }, FAILED);
  assert.deepEqual(withUsage.writes, [], 'the chat.done record is never overwritten');

  const none = context();
  none.ctx.service.sessionStore = { setSessionContextUsage() { throw new Error('must not be called'); } };
  await settleManagedFailureTerminal(none.ctx, { message: 'no reading' }, FAILED);
});

test('a throwing context store is logged and the settlement still completes', async () => {
  const { ctx, logs, captured } = midTurnReadingContext({ throwOnWrite: true });
  const settled = await settleManagedFailureTerminal(ctx, { message: 'preempted' }, FAILED);
  assert.equal(settled.handled, true);
  assert.equal(captured.length, 1);
  assert.equal(logs.find((entry) => entry.name === 'chat.context_usage_not_persisted').fields.reason, 'persistence_exception');
});

test('an approval that ran out of time says so in plain words, not the terminal status', () => {
  const { createTerminalResultError } = require('../services/backend/chat-stream-managed-terminal-settlement');
  const { ctx } = context();
  assert.equal(createTerminalResultError(ctx, 'timeout', 'approval', '').message, 'No answer in time, so the reply stopped.');
});
