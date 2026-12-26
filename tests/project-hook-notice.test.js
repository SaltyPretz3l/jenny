'use strict';

// Row 244 (D3 A): the one saved and live line for the project hooks that failed during a reply.
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  settleManagedAssistantCompletion,
  settleManagedFailureTerminal,
  settleManagedQuestionBatch,
} = require('../services/backend/chat-stream-managed-terminal-settlement');
const { buildPreparedContextHistory } = require('../services/backend/chat-stream-reasoning');

const FAILURES = [
  { hook_id: 'format', event: 'post_tool', code: 'exit_code', count: 2 },
  { hook_id: 'notify', event: 'turn_end', code: 'timeout', count: 1 },
];

function context({ failures = FAILURES, durable = true } = {}) {
  const captured = [];
  const emitted = [];
  const taken = [];
  const order = [];
  let pending = failures;
  const identity = {
    sessionId: 'session_1', sessionIncarnation: 'inc_1', generation: 1,
    turnId: 'turn_1', streamId: 'stream_1', userMessageId: 'user_1',
  };
  const service = {
    terminalCoordinator: { async settle(request) {
      order.push('settle');
      captured.push(request);
      return { ok: durable, visibleTerminal: true, durableTerminal: durable };
    } },
    projectHookEvents: { takeFailures(sessionId) {
      taken.push(sessionId);
      const out = pending;
      pending = [];
      return out;
    } },
  };
  const ctx = {
    service, turnLease: { identity, store: { getSessionMessages: () => [], commitTerminal() {} } },
    streamId: 'stream_1', turnId: 'turn_1', resolvedSessionId: 'session_1',
    assistantBaseMessageId: 'assistant_stream_1', assistantText: 'Done.', currentSegmentText: 'Done.',
    textSegmentIndex: 0, hasPersistedSegments: false, persistedTextSegmentIds: [], refusedTextSegments: [],
    reasoningEntries: [], model: 'local', normalizedPreferences: {}, exchangeTitle: '',
    eventBase: { streamId: 'stream_1' }, unfinishedToolRepairs: [], userMessagePersisted: true,
    visibleCompletionEmitted: false, streamSawBatch: false,
    transcriptCollector: { slice: { phases: [], visibleSegments: [], toolSteps: [] }, completeCurrentPhase() {}, resetSlice() {} },
    emitChatStream(payload, options) { order.push('emit'); emitted.push({ payload, options }); },
  };
  return { ctx, captured, emitted, taken, order };
}

const noticeOf = (request) => request.messages.find((row) => row.system_notice_kind === 'project_hook_notice');

test('a settled reply with two failures saves one row and emits one event', async () => {
  const { ctx, captured, emitted, taken, order } = context();
  await settleManagedAssistantCompletion(ctx);
  assert.deepEqual(taken, ['session_1']);
  assert.deepEqual(captured[0].messages.map((row) => row.id), ['assistant_stream_1', 'hook_notice_stream_1']);
  const row = noticeOf(captured[0]);
  assert.deepEqual({ ...row, timestamp: undefined, turn_id: undefined }, {
    id: 'hook_notice_stream_1', role: 'system', kind: 'system_notice', system_notice_kind: 'project_hook_notice',
    turn_id: undefined, content: '', status: 'complete', project_hook_notice: { failures: FAILURES }, timestamp: undefined,
  });
  assert.equal(row.turn_id, 'turn_1');
  assert.equal(emitted.length, 1);
  assert.deepEqual(emitted[0].payload, {
    type: 'project_hook_notice', streamId: 'stream_1', sessionId: 'session_1', turnId: 'turn_1',
    message: emitted[0].payload.message,
  });
  assert.equal(emitted[0].payload.message.id, row.id);
  assert.deepEqual(emitted[0].options, { channel: 'control', phase: null });
  assert.deepEqual(order, ['emit', 'settle'], 'the renderer drops events after the terminal one');
  // The notice ends the message list with no content: the reply must still name the chat's preview.
  assert.equal(captured[0].preferencePatch.last_message_preview, 'Done.');
});

test('no failures, or no collector, leaves the terminal mutation as it was', async () => {
  const plain = context({ failures: [] });
  delete plain.ctx.service.projectHookEvents;
  await settleManagedAssistantCompletion(plain.ctx);
  for (const fixture of [context({ failures: [] }), (() => {
    const missing = context();
    missing.ctx.service.projectHookEvents = {};
    return missing;
  })()]) {
    await settleManagedAssistantCompletion(fixture.ctx);
    assert.deepEqual(fixture.captured[0].messages.map((row) => ({ ...row, timestamp: 0, finalizedAt: 0 })),
      plain.captured[0].messages.map((row) => ({ ...row, timestamp: 0, finalizedAt: 0 })));
    assert.deepEqual(fixture.captured[0].preferencePatch, plain.captured[0].preferencePatch);
    assert.equal(fixture.emitted.length, 0);
  }
});

test('a collector that throws never breaks the settle', async () => {
  const { ctx, captured, emitted } = context();
  ctx.service.projectHookEvents.takeFailures = () => { throw new Error('boom'); };
  await settleManagedAssistantCompletion(ctx);
  assert.equal(captured[0].messages.length, 1);
  assert.equal(emitted.length, 0);
});

test('untrusted entries are bounded and malformed ones dropped', async () => {
  const good = (index) => ({ hook_id: `h${index}`, event: 'pre_tool', code: 'lost', count: 1 });
  const { ctx, captured } = context({ failures: [
    null, 'x', { hook_id: '<img>', event: 'pre_tool', code: 'lost', count: 1 },
    { hook_id: 'a', event: 'other', code: 'lost', count: 1 },
    { hook_id: 'b', event: 'pre_tool', code: 'Not A Code', count: 1 },
    { hook_id: 'c', event: 'pre_tool', code: 'lost', count: 0.5 },
    { hook_id: 'd'.repeat(200), event: 'session_start', code: 'e'.repeat(99), count: 100000, extra: 'no' },
    { hook_id: 'zero', event: 'pre_tool', code: 'lost', count: -3 },
    ...Array.from({ length: 20 }, (_unused, index) => good(index)),
  ] });
  await settleManagedAssistantCompletion(ctx);
  const { failures } = noticeOf(captured[0]).project_hook_notice;
  assert.equal(failures.length, 8);
  assert.deepEqual(failures[0], { hook_id: 'd'.repeat(64), event: 'session_start', code: 'e'.repeat(32), count: 999 });
  assert.deepEqual(failures[1], { hook_id: 'zero', event: 'pre_tool', code: 'lost', count: 1 });
  assert.deepEqual(failures.slice(2).map((entry) => entry.hook_id), ['h0', 'h1', 'h2', 'h3', 'h4', 'h5']);
});

for (const status of ['cancelled', 'runtime_error']) {
  test(`a ${status} reply saves the row, with or without a saved assistant row`, async () => {
    for (const persistAssistantFailure of [true, false]) {
      const { ctx, captured, emitted } = context();
      await settleManagedFailureTerminal(ctx, { message: 'stopped' }, { status, persistAssistantFailure });
      const ids = captured[0].messages.map((row) => row.id);
      assert.equal(ids.at(-1), 'hook_notice_stream_1');
      assert.equal(ids.length, persistAssistantFailure ? 2 : 1);
      assert.equal(emitted.length, 1);
    }
  });
}

test('a reply that pauses or already settled takes nothing', async () => {
  const question = context();
  await settleManagedQuestionBatch(question.ctx, { batch_id: 'b', questions: [] });
  const settledAlready = context();
  settledAlready.ctx.visibleCompletionEmitted = true;
  await settleManagedFailureTerminal(settledAlready.ctx, { message: 'late' }, { status: 'runtime_error' });
  const refused = context();
  refused.ctx.unfinishedToolRepairFailure = 'tool_repair_failed';
  await settleManagedAssistantCompletion(refused.ctx);
  const uncoordinated = context();
  delete uncoordinated.ctx.service.terminalCoordinator;
  await settleManagedAssistantCompletion(uncoordinated.ctx);
  for (const fixture of [question, settledAlready, refused, uncoordinated]) {
    assert.deepEqual(fixture.taken, []);
    assert.equal(fixture.emitted.length, 0);
  }
});

test('a live emit that throws leaves the row in the mutation', async () => {
  const { ctx, captured } = context();
  ctx.emitChatStream = () => { throw new Error('closed'); };
  await settleManagedAssistantCompletion(ctx);
  assert.ok(noticeOf(captured[0]));
});

test('the saved row is never model history', () => {
  const history = buildPreparedContextHistory([
    { id: 'u', role: 'user', content: 'go' },
    { id: 'a', role: 'assistant', content: 'Done.' },
    { id: 'hook_notice_s', role: 'system', kind: 'system_notice', system_notice_kind: 'project_hook_notice',
      content: '', project_hook_notice: { failures: FAILURES } },
  ], null);
  assert.deepEqual(history.map((entry) => entry.role), ['user', 'assistant']);
});
