const test = require('node:test');
const assert = require('node:assert/strict');

const { createHarness } = require('./helpers/renderer-stream-handler-buffering-harness');

test('unsaved question batches remain inert until a durable retry rehydrates them', async (t) => {
  const interactiveDrafts = [];
  const summaryPatches = [];
  const harness = createHarness({
    callbackOverrides: {
      ensureInteractiveDraft: (...args) => interactiveDrafts.push(args),
      patchSessionSummary: (...args) => summaryPatches.push(args),
    },
  });
  t.after(() => harness.restore());

  await harness.emit({ type: 'started', sessionId: 'session-1', streamId: 'stream-qb-unsaved' });
  await harness.emit({
    type: 'question_batch', sessionId: 'session-1', streamId: 'stream-qb-unsaved',
    durability: {
      state: 'unsaved', reason: 'write_failed', scope: 'assistant', artifact_id: 'repair-qb',
    },
    batch: {
      batch_id: 'batch-unsaved', round_index: 1, intro_text: 'Answer one question',
      questions: [{ id: 'q1', prompt: 'Pick one', options: [{ id: 'a', label: 'A' }] }],
    },
  });

  const questionBatch = (harness.state.messagesBySession.get('session-1') || [])
    .find((message) => message.kind === 'question_batch');
  assert.equal(questionBatch.durability.artifact_id, 'repair-qb');
  assert.deepEqual(interactiveDrafts, []);
  assert.deepEqual(summaryPatches, []);
  assert.equal(harness.multiStreamController.getStreamIdForSession('session-1'), null);
});

test('a user-denied terminal logs stream.handle_error at INFO, a failure at ERROR', async (t) => {
  const logs = [];
  const harness = createHarness({
    callbackOverrides: {
      appendClientLog: (level, event, details) => logs.push({ level, event, details }),
    },
  });
  t.after(() => harness.restore());

  await harness.emit({ type: 'started', sessionId: 'session-1', streamId: 'stream-denied' });
  await harness.emit({
    type: 'error', sessionId: 'session-1', streamId: 'stream-denied',
    message: 'User rejected approval for write_file', terminal_status: 'denied',
  });
  await harness.emit({ type: 'started', sessionId: 'session-1', streamId: 'stream-failed' });
  await harness.emit({ type: 'error', sessionId: 'session-1', streamId: 'stream-failed', message: 'boom' });

  const entries = logs.filter((entry) => entry.event === 'stream.handle_error');
  assert.deepEqual(entries.map((entry) => [entry.details.streamId, entry.level, entry.details.terminalStatus]), [
    ['stream-denied', 'INFO', 'denied'], ['stream-failed', 'ERROR', undefined],
  ]);
});

// A question batch ends the turn like `complete`: the live turn is stamped
// terminal and its open Thinking row settles, so no spinner stays beside the card.
test('a question batch settles the live turn the way complete does', async (t) => {
  const { createHarness: createRowModelHarness } = require('./helpers/renderer-stream-handler-harness');
  const harness = createRowModelHarness();
  t.after(() => harness.restore());
  harness.state.ui.chatTimelineRowModelBySession = new Map([['session-qb', true]]);
  const base = { sessionId: 'session-qb', streamId: 'stream-qb' };
  await harness.emit({ type: 'started', ...base });
  await harness.emit({ type: 'phase_started', ...base, phaseId: 'phase-r1', phaseKind: 'reasoning', thinkingId: 'think-1' });
  await harness.emit({ type: 'delta', ...base, content: '', aggregate: '', thinkingId: 'think-1',
    reasoning: { source: 'provider', entriesDelta: [{ id: 'r1', text: 'Which file?', thinkingId: 'think-1' }] } });
  await harness.emit({
    type: 'question_batch', ...base,
    batch: { batch_id: 'batch-1', round_index: 1, intro_text: 'One question',
      questions: [{ id: 'q1', prompt: 'Pick one', options: [{ id: 'a', label: 'A' }] }] },
  });
  const liveState = harness.state.ui.chatTimelineLiveStateBySession?.get('session-qb');
  // Reconciled like a completed turn: no provisional turn is left to overlay.
  assert.equal(liveState?.turns_by_id?.['stream-qb'], undefined, 'the provisional turn is settled');
});

test('a model that fails to load toasts one plain sentence; the engine text stays on the bubble and in the log', async (t) => {
  const logs = [];
  const harness = createHarness({
    callbackOverrides: { appendClientLog: (level, event, details) => logs.push({ level, event, details }) },
  });
  t.after(() => harness.restore());
  const raw = 'Model "gone-model:latest" is unavailable: OpenAI-compatible engine failed to initialize: [CMP-AI-0002] not reachable';

  await harness.emit({ type: 'started', sessionId: 'session-1', streamId: 'stream-gone' });
  await harness.emit({ type: 'error', sessionId: 'session-1', streamId: 'stream-gone', message: raw });

  assert.deepEqual(harness.calls.toasts.map((toast) => toast.message), ['gone-model:latest could not be loaded.']);
  assert.equal(harness.state.messagesBySession.get('session-1').find((m) => m.stream_error).stream_error, raw);
  assert.ok(logs.some((entry) => entry.event === 'stream.handle_error' && entry.details.message === raw));
});

test('a refused engine argument toasts the plain sentence that names it, not the engine\'s code', async (t) => {
  const harness = createHarness();
  t.after(() => harness.restore());
  const message = 'Could not start llama-server for "qwen": llama_server_bad_argument:--nope';
  await harness.emit({ type: 'started', sessionId: 'session-1', streamId: 'stream-arg' });
  await harness.emit({ type: 'error', sessionId: 'session-1', streamId: 'stream-arg', message });
  assert.deepEqual(harness.calls.toasts.map((toast) => toast.message),
    ['Could not start qwen: its llama-server build does not know --nope. Change Extra arguments in Tune.']);
});

test('a load failure is titled "Model did not start" and never toasts the engine code', async (t) => {
  const toasted = async (message) => {
    const harness = createHarness();
    t.after(() => harness.restore());
    await harness.emit({ type: 'started', sessionId: 'session-1', streamId: 'stream-load' });
    await harness.emit({ type: 'error', sessionId: 'session-1', streamId: 'stream-load', message });
    return [harness.calls.toasts[0].message, harness.calls.toasts[0].options.title];
  };
  const title = 'Model did not start';
  assert.deepEqual(await toasted('llama-server is unavailable: llama_server_readiness_timeout'), ['The model could not be loaded.', title]);
  assert.deepEqual(await toasted('llama-server is unavailable: crashed'), ['The model could not be loaded.', title]);
  assert.deepEqual(await toasted('Model "qwen" is unavailable: llama_server_binary_not_found'),
    ['Could not start qwen: no llama-server build was found. Choose a build in Tune.', title]);
  assert.deepEqual(await toasted('NInfer is unavailable: Not enough GPU memory.'), ['NInfer is unavailable: Not enough GPU memory.', title]);
  assert.deepEqual(await toasted('The reply stopped.'), ['The reply stopped.', 'Streaming Error']);
});
