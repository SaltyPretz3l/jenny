const test = require('node:test');
const assert = require('node:assert/strict');

const {
  handleNotification,
} = require('../services/backend/chat-stream-managed-runtime-notifications');
const {
  applyCompactionSnapshotToHistory,
  fingerprintCompactionPrefix,
} = require('../services/backend/session-compaction-snapshot');
const {
  makeCtx,
  makeHandleToolNotification,
  callsOf,
} = require('./helpers/managed-runtime-notification-harness');
const {
  createManagedChatStreamRuntime,
} = require('../services/backend/chat-stream-managed-runtime');
const {
  buildAutomaticCompactionSendContext,
} = require('../services/backend/managed-sidecar-chat-helpers');

// A session's first turn: no history before the current request, so the send
// context is built from an empty canonical prefix (the real builder, not a stub).
function firstTurnCtx() {
  const history = [
    { id: 'u1', role: 'user', content: 'first question' },
    {
      id: 'a1', role: 'assistant', kind: 'tool_use', content: '',
      tool_call: { call_id: 'c1', tool_name: 'read_file', input: { path: 'a.txt' } },
    },
    {
      id: 't1', role: 'tool', kind: 'tool_result', content: 'read a.txt',
      tool_result: { call_id: 'c1', tool_name: 'read_file', output_text: 'a output' },
    },
    {
      id: 'a2', role: 'assistant', kind: 'tool_use', content: '',
      tool_call: { call_id: 'c2', tool_name: 'read_file', input: { path: 'b.txt' } },
    },
    {
      id: 't2', role: 'tool', kind: 'tool_result', content: 'read b.txt',
      tool_result: { call_id: 'c2', tool_name: 'read_file', output_text: 'b output' },
    },
    { id: 'f1', role: 'assistant', content: 'final answer' },
  ];
  const persisted = [];
  const ctx = makeCtx({
    automaticCompactionContext: buildAutomaticCompactionSendContext({
      featureFlags: { context_compaction: true },
      frameOutcome: { historyScopeFallback: null },
      canonicalSessionMessages: [],
      userMessageId: 'u1',
    }),
  });
  ctx.service.sessionStore = {
    getSessionMessages: () => history.map((message) => ({ ...message })),
    setCompactionSnapshot: (_sessionId, snapshot) => {
      persisted.push(snapshot);
      return true;
    },
  };
  return { ctx, history, persisted };
}

function automaticSummaryCtx(historyOverride = null) {
  const history = historyOverride || [
    { id: 'u1', role: 'user', content: 'old question' },
    {
      id: 'a1', role: 'assistant', kind: 'tool_use', content: '',
      tool_call: { call_id: 'c1', tool_name: 'read_file', input: { path: 'notes.txt' } },
    },
    {
      id: 't1', role: 'tool', kind: 'tool_result', content: 'read notes.txt',
      tool_result: { call_id: 'c1', tool_name: 'read_file', output_text: 'old tool output' },
    },
    { id: 'u2', role: 'user', content: 'current question' },
    {
      id: 'a2', role: 'assistant', kind: 'tool_use', content: '',
      tool_call: { call_id: 'c2', tool_name: 'read_file', input: { path: 'next.txt' } },
    },
    {
      id: 't2', role: 'tool', kind: 'tool_result', content: 'read next.txt',
      tool_result: { call_id: 'c2', tool_name: 'read_file', output_text: 'next tool output' },
    },
    {
      id: 'a3', role: 'assistant', kind: 'tool_use', content: '',
      tool_call: { call_id: 'c3', tool_name: 'read_file', input: { path: 'last.txt' } },
    },
    {
      id: 't3', role: 'tool', kind: 'tool_result', content: 'read last.txt',
      tool_result: { call_id: 'c3', tool_name: 'read_file', output_text: 'last tool output' },
    },
    { id: 'f1', role: 'assistant', content: 'final answer' },
  ];
  const persisted = [];
  const ctx = makeCtx({
    automaticCompactionContext: {
      eligible: true,
      boundaryMessageId: 't1',
      boundaryMessageCount: 3,
      boundaryFingerprint: fingerprintCompactionPrefix(history.slice(0, 3)),
      currentUserMessageId: 'u2',
    },
  });
  ctx.service.sessionStore = {
    getSessionMessages: () => history.map((message) => ({ ...message })),
    setCompactionSnapshot: (_sessionId, snapshot) => {
      persisted.push(snapshot);
      return true;
    },
  };
  return { ctx, history, persisted };
}

function createdSummaryParams(overrides = {}) {
  return {
    strategy: 'full',
    phase: 'preflight',
    summary_status: 'created',
    input_complete: true,
    tokens_before: 5000,
    tokens_after: 1000,
    summary_message: {
      role: 'system',
      content: '## Compacted Conversation Summary\nDerived conversation data.\n\nSummary.',
    },
    ...overrides,
  };
}

function toolLoopSummaryParams(overrides = {}) {
  return createdSummaryParams({
    phase: 'tool_loop',
    input_complete: false,
    covered_through_tool_call_id: 'c2',
    ...overrides,
  });
}

function dispatch(ctx, method, params) {
  handleNotification(ctx, { method, params }, {
    toolContext: {}, handleToolNotification: makeHandleToolNotification(ctx),
  });
}

test('context.compacted persists one bounded automatic summary without exposing its text', () => {
  const { ctx, persisted } = automaticSummaryCtx();
  for (let index = 0; index < 2; index += 1) {
    handleNotification(ctx, { method: 'context.compacted', params: createdSummaryParams() }, {
      toolContext: {}, handleToolNotification: makeHandleToolNotification(ctx),
    });
  }

  assert.equal(persisted.length, 1, 'duplicate notifications cannot rewrite the snapshot');
  assert.equal(persisted[0].origin, 'automatic');
  assert.equal(persisted[0].boundary_message_id, 't1');
  const payload = callsOf(ctx, 'emitChatStream')[0].payload;
  assert.equal(payload.summaryPersisted, true);
  assert.equal(Object.hasOwn(payload, 'summaryMessage'), false, 'summary text stays off renderer events');
  // Row 230 C9: the saved text with its line breaks kept, up to 8,000 chars.
  assert.equal(payload.summaryExcerpt.replace(/\s+/g, ' '),
    '## Compacted Conversation Summary Derived conversation data. Summary.');
  assert.equal(payload.summaryExcerpt.length <= 8000, true);
});

test('not-applicable compaction stays non-persisting and reaches the renderer unchanged', () => {
  const { ctx, persisted } = automaticSummaryCtx();
  handleNotification(ctx, {
    method: 'context.compacted',
    params: createdSummaryParams({
      summary_status: 'not_applicable',
      reason_code: 'summary_prefix_unavailable',
    }),
  }, {
    toolContext: {}, handleToolNotification: makeHandleToolNotification(ctx),
  });

  assert.equal(persisted.length, 0);
  const payload = callsOf(ctx, 'emitChatStream')[0].payload;
  assert.equal(payload.summaryStatus, 'not_applicable');
  assert.equal(payload.reasonCode, 'summary_prefix_unavailable');
  assert.equal(payload.summaryPersisted, false);
});

test('automatic summary persistence rejects malformed, incomplete, changed, and terminal candidates', () => {
  for (const mutate of [
    ({ params }) => { params.summary_message = { role: 'system', content: 'not a summary' }; },
    ({ params }) => { params.input_complete = false; },
    ({ history }) => { history[0].content = 'edited while summarizing'; },
    ({ history }) => { history[2].tool_result.output_text = 'poisoned replacement'; },
    ({ ctx }) => { ctx.streamSawDone = true; },
    ({ ctx }) => { ctx.sidecarError = 'cancelled'; },
  ]) {
    const fixture = automaticSummaryCtx();
    const params = createdSummaryParams();
    mutate({ ...fixture, params });
    handleNotification(fixture.ctx, { method: 'context.compacted', params }, {
      toolContext: {}, handleToolNotification: makeHandleToolNotification(fixture.ctx),
    });
    assert.equal(fixture.persisted.length, 0);
    assert.equal(callsOf(fixture.ctx, 'emitChatStream')[0].payload.summaryPersisted, false);
  }
});

test('automatic summary persistence contains store failures and emits a redacted diagnostic', () => {
  const { ctx } = automaticSummaryCtx();
  ctx.service.sessionStore.setCompactionSnapshot = () => {
    throw new Error('secret prompt and C:\\private\\path');
  };
  assert.doesNotThrow(() => handleNotification(
    ctx,
    { method: 'context.compacted', params: createdSummaryParams() },
    { toolContext: {}, handleToolNotification: makeHandleToolNotification(ctx) }
  ));
  const log = callsOf(ctx, 'serviceLog').at(-1);
  assert.equal(log.fields.reason, 'persistence_exception');
  assert.doesNotMatch(JSON.stringify(log), /secret prompt|private/);
});

test('an invalid created summary is attempted once even when the runtime repeats it', () => {
  const { ctx } = automaticSummaryCtx();
  const params = createdSummaryParams({
    summary_message: { role: 'system', content: 'malformed' },
  });
  for (let index = 0; index < 3; index += 1) {
    handleNotification(ctx, { method: 'context.compacted', params }, {
      toolContext: {}, handleToolNotification: makeHandleToolNotification(ctx),
    });
  }
  const failures = callsOf(ctx, 'serviceLog').filter(
    (entry) => entry.fields.reason === 'malformed_or_oversized_summary'
  );
  assert.equal(failures.length, 1);
});

test('mid-turn tool_loop summary stays staged while its covered result is not stored', () => {
  const { ctx, persisted } = lateStoredCtx();
  dispatch(ctx, 'context.compacted', toolLoopSummaryParams());

  assert.equal(persisted.length, 0);
  const payload = callsOf(ctx, 'emitChatStream')[0].payload;
  assert.equal(payload.summaryPersisted, false);
  assert.equal(Object.hasOwn(payload, 'summaryMessage'), false);
});

test('mid-turn snapshot commits at chat.done with the covered tool_result boundary', () => {
  const { ctx, history, persisted } = automaticSummaryCtx();
  dispatch(ctx, 'context.compacted', toolLoopSummaryParams());
  dispatch(ctx, 'chat.done', { stop_reason: 'stop' });

  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].origin, 'automatic');
  assert.deepEqual(persisted[0].messages, [
    toolLoopSummaryParams().summary_message,
    { role: 'user', content: 'current question' },
  ]);
  assert.equal(persisted[0].boundary_message_id, 't2');
  assert.equal(persisted[0].boundary_message_count, history.findIndex(({ id }) => id === 't2') + 1);
});

test('a first-turn mid-turn summary commits at chat.done (no prior history needed)', () => {
  // 2026-12-05: a 259-call first turn wrote a summary at 17:08 that was never
  // kept, so every later turn re-sent the raw ~470k history and re-compacted it.
  const { ctx, history, persisted } = firstTurnCtx();
  dispatch(ctx, 'context.compacted', toolLoopSummaryParams({ covered_through_tool_call_id: 'c1' }));
  dispatch(ctx, 'chat.done', { stop_reason: 'stop' });

  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].boundary_message_id, 't1');
  assert.equal(persisted[0].boundary_message_count, 3);
  assert.deepEqual(persisted[0].messages, [
    toolLoopSummaryParams().summary_message,
    { role: 'user', content: 'first question' },
  ]);
  // The next send replaces the covered rows and keeps everything after them.
  const next = applyCompactionSnapshotToHistory(persisted[0], [
    ...history,
    { id: 'u2', role: 'user', content: 'second question' },
  ]);
  assert.equal(next.applied, true);
  assert.deepEqual(next.messages.slice(2).map(({ id }) => id), ['a2', 't2', 'f1', 'u2']);
});

test('a first-turn preflight summary has no prefix to replace and persists nothing, silently', () => {
  const { ctx, persisted } = firstTurnCtx();
  dispatch(ctx, 'context.compacted', createdSummaryParams());

  assert.equal(persisted.length, 0);
  assert.equal(callsOf(ctx, 'emitChatStream')[0].payload.summaryPersisted, false);
  assert.equal(callsOf(ctx, 'serviceLog').length, 0, 'an empty prefix is not a persistence failure');
});

test('mid-turn commit never splits a multi-call iteration', () => {
  // Electron persists a batch as [tool_use, tool_use, tool_result, tool_result];
  // covering c2 mid-batch must pull the boundary back before both tool_use rows.
  const batched = automaticSummaryCtx().history;
  const [u1, a1, t1, u2, a2, t2, a3, t3, f1] = batched;
  const { ctx, persisted } = automaticSummaryCtx([u1, a1, t1, u2, a2, a3, t2, t3, f1]);
  dispatch(ctx, 'context.compacted', toolLoopSummaryParams({ covered_through_tool_call_id: 'c2' }));
  dispatch(ctx, 'chat.done', { stop_reason: 'stop' });

  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].boundary_message_id, 'u2');
  assert.equal(persisted[0].boundary_message_count, 4);
  assert.deepEqual(persisted[0].messages[1], { role: 'user', content: 'current question' });
});

test('mid-turn commit pairs a kept result with its nearest tool_use when an id repeats', () => {
  // Row 230 audit: with call_1 reused per iteration, the batch check pulled the cut over the whole turn.
  const [u1, a1, t1, u2, a2, t2, a3, t3, f1] = automaticSummaryCtx().history;
  const reuse = (row, key) => ({ ...row, [key]: { ...row[key], call_id: 'call_1' } });
  const turn = [reuse(a2, 'tool_call'), reuse(t2, 'tool_result'), reuse(a3, 'tool_call'), reuse(t3, 'tool_result')];
  const { ctx, persisted } = automaticSummaryCtx([u1, a1, t1, u2, ...turn, f1]);
  dispatch(ctx, 'context.compacted', toolLoopSummaryParams({ covered_through_tool_call_id: 'call_1' }));
  dispatch(ctx, 'chat.done', { stop_reason: 'stop' });
  assert.equal(persisted[0]?.boundary_message_id, 't2', 'the first iteration is covered; the second stays');
  assert.equal(persisted[0].boundary_message_count, 6);
});

test('mid-turn commit pins the task stub when the user content is not a string', () => {
  const history = automaticSummaryCtx().history;
  history[3] = { ...history[3], content: [{ type: 'text', text: 'structured' }] };
  const { ctx, persisted } = automaticSummaryCtx(history);
  dispatch(ctx, 'context.compacted', toolLoopSummaryParams());
  dispatch(ctx, 'chat.done', { stop_reason: 'stop' });

  assert.equal(persisted.length, 1);
  assert.deepEqual(persisted[0].messages[1], {
    role: 'user', content: '[Original request summarized above]',
  });
});

test('the latest staged mid-turn summary wins', () => {
  const full = automaticSummaryCtx().history;
  const stored = full.slice(0, 5);
  const { ctx, persisted } = automaticSummaryCtx(stored);
  dispatch(ctx, 'context.compacted', toolLoopSummaryParams());
  stored.push(full[5], full[6], full[7]); // t2 and t3 land; the newer candidate replaces the unsaved one
  dispatch(ctx, 'context.compacted', toolLoopSummaryParams({
    covered_through_tool_call_id: 'c3',
    summary_message: {
      role: 'system',
      content: '## Compacted Conversation Summary\nDerived conversation data.\n\nLatest summary.',
    },
  }));
  dispatch(ctx, 'chat.done', { stop_reason: 'stop' });

  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].boundary_message_id, 't3');
  assert.match(persisted[0].messages[0].content, /Latest summary/);
});

test('mid-turn snapshot is skipped when the pre-turn prefix fingerprint changed', () => {
  const { ctx, history, persisted, storeCoveredResult } = lateStoredCtx();
  dispatch(ctx, 'context.compacted', toolLoopSummaryParams());
  history[0].content = 'edited while the turn was running';
  storeCoveredResult();
  dispatch(ctx, 'chat.done', { stop_reason: 'stop' });

  assert.equal(persisted.length, 0);
  assert.equal(callsOf(ctx, 'serviceLog').at(-1).fields.reason, 'boundary_changed');
});

test('an unsuccessful stop reason still keeps a summary that was already saved', () => {
  const { ctx, persisted } = automaticSummaryCtx();
  dispatch(ctx, 'context.compacted', toolLoopSummaryParams());
  dispatch(ctx, 'chat.done', { stop_reason: 'error' });

  assert.equal(persisted.length, 1);
});

test('mid-turn snapshot is skipped when the covered call id is not in canonical history', () => {
  const { ctx, persisted } = automaticSummaryCtx();
  dispatch(ctx, 'context.compacted', toolLoopSummaryParams({
    covered_through_tool_call_id: 'missing',
  }));
  dispatch(ctx, 'chat.done', { stop_reason: 'stop' });

  assert.equal(persisted.length, 0);
  assert.equal(missingLogs(ctx).length, 1);
});

test('an oversized task prompt is replaced by the stub anchor', () => {
  const { ctx, history, persisted } = automaticSummaryCtx();
  history.find(({ id }) => id === 'u2').content = 'x'.repeat(8001);
  dispatch(ctx, 'context.compacted', toolLoopSummaryParams());
  dispatch(ctx, 'chat.done', { stop_reason: 'stop' });

  assert.equal(persisted.length, 1);
  assert.deepEqual(persisted[0].messages[1], {
    role: 'user',
    content: '[Original request summarized above]',
  });
});

// Row 230 pillar 1: a mid-turn summary is saved when its covered tool result is
// stored, and on every stream terminal, so a stopped or failed task keeps it.
function lateStoredCtx() {
  const full = automaticSummaryCtx().history;
  const stored = full.slice(0, 5); // the covered tool_result t2 is not stored yet
  const fixture = automaticSummaryCtx(stored);
  return { ...fixture, storeCoveredResult: () => stored.push(full[5]) };
}

function missingLogs(ctx) {
  return callsOf(ctx, 'serviceLog').filter((entry) => entry.fields.reason === 'covered_call_missing');
}

test('a mid-turn summary whose covered result is stored persists immediately, before any terminal', () => {
  const { ctx, persisted } = automaticSummaryCtx();
  dispatch(ctx, 'context.compacted', toolLoopSummaryParams());

  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].boundary_message_id, 't2');
  assert.equal(ctx.automaticCompactionContext.midTurn, null);
});

test('a covered result stored later commits at a non-successful chat.done', () => {
  const { ctx, persisted, storeCoveredResult } = lateStoredCtx();
  dispatch(ctx, 'context.compacted', toolLoopSummaryParams());
  assert.equal(persisted.length, 0, 'nothing to cover yet');
  assert.ok(ctx.automaticCompactionContext.midTurn, 'the candidate is kept for a retry');

  storeCoveredResult();
  dispatch(ctx, 'chat.done', { stop_reason: 'error' });
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].boundary_message_id, 't2');
});

test('a covered result stored later commits at chat.error', () => {
  const { ctx, persisted, storeCoveredResult } = lateStoredCtx();
  dispatch(ctx, 'context.compacted', toolLoopSummaryParams());
  storeCoveredResult();
  dispatch(ctx, 'chat.error', { message: 'provider failed' });

  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].boundary_message_id, 't2');
});

test('a user stop or cancel (the failure terminal) commits a staged summary', async () => {
  const { ctx, persisted, storeCoveredResult } = lateStoredCtx();
  const runtime = createManagedChatStreamRuntime({
    service: ctx.service,
    resolvedSessionId: ctx.resolvedSessionId,
    streamId: ctx.streamId,
    normalizedPreferences: { conversation_mode: 'chat', interactive_round_count: 0 },
    normalizedInteractiveResponse: null,
    normalizedAttachments: [],
    transcriptPrompt: 'Prompt',
    userMessageId: 'u2',
  });
  runtime.setAutomaticCompactionContext(ctx.automaticCompactionContext);
  runtime.handleNotification(
    { method: 'context.compacted', params: toolLoopSummaryParams() },
    { toolContext: {}, handleToolNotification() { return false; } }
  );
  assert.equal(persisted.length, 0);

  storeCoveredResult();
  await runtime.settleFailureTerminal({ message: 'Stream cancelled.', status: 'cancelled' }, {});
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].boundary_message_id, 't2');
});

test('an RPC result that arrives without chat.done commits a staged summary', async () => {
  const { ctx, persisted, storeCoveredResult } = lateStoredCtx();
  const runtime = createManagedChatStreamRuntime({
    service: ctx.service,
    resolvedSessionId: ctx.resolvedSessionId,
    streamId: ctx.streamId,
    normalizedPreferences: { conversation_mode: 'chat', interactive_round_count: 0 },
    normalizedInteractiveResponse: null,
    normalizedAttachments: [],
    transcriptPrompt: 'Prompt',
    userMessageId: 'u2',
  });
  runtime.setAutomaticCompactionContext(ctx.automaticCompactionContext);
  runtime.handleNotification(
    { method: 'context.compacted', params: toolLoopSummaryParams() },
    { toolContext: {}, handleToolNotification() { return false; } }
  );
  storeCoveredResult();
  // Whatever the terminal routing decides, the summary is saved first.
  await runtime.settleTerminalResult({ status: 'failed' }).catch(() => {});
  assert.equal(persisted.length, 1);
});

test('covered_call_missing is logged once per staged candidate across repeated attempts', () => {
  const { ctx, persisted } = lateStoredCtx();
  dispatch(ctx, 'context.compacted', toolLoopSummaryParams()); // attempt 1
  dispatch(ctx, 'chat.error', { message: 'x' }); // attempt 2
  dispatch(ctx, 'chat.done', { stop_reason: 'error' }); // attempt 3

  assert.equal(persisted.length, 0);
  assert.equal(missingLogs(ctx).length, 1);
});

test('a newer staged candidate commits over an already committed one', () => {
  const { ctx, persisted } = automaticSummaryCtx();
  dispatch(ctx, 'context.compacted', toolLoopSummaryParams());
  dispatch(ctx, 'context.compacted', toolLoopSummaryParams({ covered_through_tool_call_id: 'c3' }));

  assert.deepEqual(persisted.map((snapshot) => snapshot.boundary_message_id), ['t2', 't3']);
});

test('a boundary_changed failure clears the candidate and later terminals do not retry it', () => {
  const { ctx, history, persisted } = automaticSummaryCtx();
  history[0].content = 'edited before the summary arrived';
  dispatch(ctx, 'context.compacted', toolLoopSummaryParams());
  history[0].content = 'old question'; // restored: a retry would now succeed
  dispatch(ctx, 'chat.error', { message: 'x' });
  dispatch(ctx, 'chat.done', { stop_reason: 'error' });

  assert.equal(persisted.length, 0);
  assert.equal(ctx.automaticCompactionContext.midTurn, null);
  const reasons = callsOf(ctx, 'serviceLog').map((entry) => entry.fields.reason).filter(Boolean);
  assert.deepEqual(reasons, ['boundary_changed']);
});

test('a persisted mid-turn summary is not repeated by later terminals', () => {
  const { ctx, persisted } = automaticSummaryCtx();
  dispatch(ctx, 'context.compacted', toolLoopSummaryParams());
  dispatch(ctx, 'chat.error', { message: 'x' });
  dispatch(ctx, 'chat.done', { stop_reason: 'stop' });

  assert.equal(persisted.length, 1);
});

// FG-008: the runtime keeps every compaction for the turn diagnostics dump.
function diagnosticsRuntime(featureFlags) {
  const emitted = [];
  const service = {
    featureFlags,
    emit(_channel, payload) { emitted.push(payload); },
    _emitServiceLog() {},
    sessionStore: { getSessionMessages: () => [] },
  };
  const runtime = createManagedChatStreamRuntime({
    service,
    resolvedSessionId: 'session-compaction-diagnostics',
    streamId: 'stream-compaction-diagnostics',
    normalizedPreferences: { conversation_mode: 'chat', interactive_round_count: 0 },
    normalizedInteractiveResponse: null,
    normalizedAttachments: [],
    transcriptPrompt: 'Prompt',
    userMessageId: 'user-compaction-diagnostics',
  });
  const send = (params) => runtime.handleNotification(
    { method: 'context.compacted', params },
    { toolContext: {}, handleToolNotification() { return false; } }
  );
  return { runtime, emitted, send };
}

const WINDOW_SHAPE = [
  { role: 'system', kind: 'summary', chars: 72 },
  { role: 'user', kind: 'task_pin', chars: 16 },
  { role: 'system', kind: 'nudge', chars: 90 },
];

test('a tool_loop compaction records a diagnostics entry with text under agent_test_hooks', () => {
  const { runtime, send } = diagnosticsRuntime({ agent_test_hooks: true });
  assert.equal(runtime.getDiagnosticCompactions(), null);
  const params = toolLoopSummaryParams({ window_shape: WINDOW_SHAPE });
  send(params);

  const { entries, omitted } = runtime.getDiagnosticCompactions();
  assert.equal(omitted, 0);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].phase, 'tool_loop');
  assert.equal(entries[0].covered_through_tool_call_id, 'c2');
  assert.equal(entries[0].summary_persisted, false);
  assert.equal(entries[0].summary_text, params.summary_message.content);
  assert.equal(entries[0].summary_chars, params.summary_message.content.length);
  assert.deepEqual(entries[0].window, WINDOW_SHAPE);
});

test('without agent_test_hooks the diagnostics entry carries no summary text', () => {
  const { runtime, send } = diagnosticsRuntime({});
  send(toolLoopSummaryParams({ window_shape: WINDOW_SHAPE }));

  const [entry] = runtime.getDiagnosticCompactions().entries;
  assert.equal(Object.hasOwn(entry, 'summary_text'), false);
  assert.match(entry.summary_sha256_16, /^[0-9a-f]{16}$/);
  assert.equal(entry.summary_chars > 0, true);
});

test('the renderer-facing context_compacted event gains no diagnostics fields', () => {
  const { ctx } = automaticSummaryCtx();
  dispatch(ctx, 'context.compacted', toolLoopSummaryParams({ window_shape: WINDOW_SHAPE }));

  const payload = callsOf(ctx, 'emitChatStream')[0].payload;
  assert.deepEqual(Object.keys(payload).sort(), [
    'compactionPhase', 'droppedBytes', 'droppedMessages', 'inputComplete', 'reasonCode',
    'strategy', 'summaryExcerpt', 'summaryPersisted', 'summaryStatus', 'targetMet', 'tokensAfter',
    'summarySourceDroppedMessages', 'tokensBefore', 'type', ...Object.keys(ctx.eventBase),
  ].sort());
});
