const test = require('node:test');
const assert = require('node:assert/strict');

const { createHarness } = require('./helpers/renderer-stream-handler-harness');

// Owner decision 2026-09-15: a current-session error restores the queued head
// to the composer; only background sessions drain their outbox on error.

test('a current-session error restores the queued head to the composer and does not dispatch it', async (t) => {
  let queued = { sessionId: 'session-1', prompt: 'restore me' };
  const restores = [];
  const dispatches = [];
  const harness = createHarness({
    callbackOverrides: {
      getQueuedSend: () => queued,
      restoreQueuedSendDraft(sessionId) {
        restores.push(sessionId);
        queued = null;
      },
      async dispatchQueuedSendForSession(sessionId) {
        dispatches.push(sessionId);
        return { sessionId };
      },
    },
  });
  t.after(() => harness.restore());

  await harness.emit({ type: 'started', sessionId: 'session-1', streamId: 'stream-current-error' });
  await harness.emit({
    type: 'error',
    sessionId: 'session-1',
    streamId: 'stream-current-error',
    message: 'provider failed',
  });

  assert.deepEqual(restores, ['session-1']);
  assert.deepEqual(dispatches, []);
});

test('a background-session error dispatches the queued head', async (t) => {
  let queued = { sessionId: 'session-2', prompt: 'send me' };
  const restores = [];
  const dispatches = [];
  const harness = createHarness({
    callbackOverrides: {
      getQueuedSend: (sessionId) => (sessionId === 'session-2' ? queued : null),
      restoreQueuedSendDraft: (sessionId) => restores.push(sessionId),
      async dispatchQueuedSendForSession(sessionId) {
        dispatches.push(sessionId);
        queued = null;
        return { sessionId };
      },
    },
  });
  t.after(() => harness.restore());

  await harness.emit({ type: 'started', sessionId: 'session-2', streamId: 'stream-background-error' });
  await harness.emit({
    type: 'error',
    sessionId: 'session-2',
    streamId: 'stream-background-error',
    message: 'provider failed',
  });

  assert.deepEqual(restores, []);
  assert.deepEqual(dispatches, ['session-2']);
});

test('a reply that pauses for the person leaves the chat idle, keeps its queue and takes the stored rows', async (t) => {
  const sent = [];
  const queued = { sessionId: 'session-1', prompt: 'after the answer' };
  const harness = createHarness({
    callbackOverrides: {
      getQueuedSend: () => queued,
      restoreQueuedSendDraft: () => sent.push('restored'),
      async dispatchQueuedSendForSession() { sent.push('dispatched'); return null; },
    },
  });
  t.after(() => harness.restore());
  const stored = [{ id: 'user_1', role: 'user', content: 'Write it.' },
    { id: 'tool_use_call_1', role: 'assistant', kind: 'tool_use', status: 'pending_approval' }];
  global.window.jennyShell.sessions.getMessages = async () => ({ data: stored, turn_events: [], turn_event_log_version: 3 });
  const { state, multiStreamController: streams } = harness;
  const reply = { sessionId: 'session-1', streamId: 'stream-asked', turnId: 'turn-1' };
  await harness.emit({ ...reply, type: 'started' });
  await harness.emit({ ...reply, type: 'delta', content: 'I will write it.', aggregate: 'I will write it.' });
  assert.equal(state.pendingStreams.has('stream-asked'), true);
  assert.equal(streams.isSessionStreaming('session-1'), true);

  await harness.emit({ ...reply, type: 'runtime_paused' });
  assert.equal(state.pendingStreams.has('stream-asked'), false);
  assert.equal(streams.isSessionStreaming('session-1'), false);
  assert.equal(state.ui.chatSendLifecycleBySession.has('session-1'), false);
  assert.deepEqual(state.messagesBySession.get('session-1'), stored);
  assert.deepEqual(sent, []);
  assert.deepEqual(harness.calls.toasts, []);

  // The answer carries the turn on, on a new stream.
  await harness.emit({ ...reply, streamId: 'stream-resumed', type: 'started' });
  await harness.emit({ ...reply, streamId: 'stream-resumed', type: 'delta', content: 'Done.', aggregate: 'Done.' });
  assert.equal(streams.getStreamIdForSession('session-1'), 'stream-resumed');
  assert.equal(state.messagesBySession.get('session-1').at(-1).content, 'Done.');
});

test('a pause whose rows cannot be read still ends the stream and leaves no bubble open', async (t) => {
  const harness = createHarness();
  t.after(() => harness.restore());
  global.window.jennyShell.sessions.getMessages = async () => { throw new Error('unreadable'); };
  const reply = { sessionId: 'session-1', streamId: 'stream-asked', turnId: 'turn-1' };
  await harness.emit({ ...reply, type: 'started' });
  await harness.emit({ ...reply, type: 'delta', content: 'I will write it.', aggregate: 'I will write it.' });
  await harness.emit({ ...reply, type: 'runtime_paused' });
  const [row] = harness.state.messagesBySession.get('session-1');
  assert.deepEqual([row.content, row.status], ['I will write it.', 'complete']);
  assert.equal(harness.multiStreamController.isSessionStreaming('session-1'), false);
});

test('a reply stopped while it waited ends as stopped in its own turn, and a background chat sends what it queued', async (t) => {
  const sent = [];
  const harness = createHarness({
    callbackOverrides: {
      getQueuedSend: () => ({ sessionId: 'session-2', prompt: 'next' }),
      async dispatchQueuedSendForSession(sessionId) { sent.push(sessionId); return null; },
    },
  });
  t.after(() => harness.restore());
  const reply = { sessionId: 'session-2', streamId: 'stream-asked', turnId: 'turn-1' };
  const stored = [{ id: 'user_1', role: 'user', content: 'Write it.' },
    { id: 'tool_use_call_1', role: 'assistant', kind: 'tool_use', tool_call: { call_id: 'call_1', parent_stream_id: 'stream-asked' } }];
  global.window.jennyShell.sessions.getMessages = async () => ({ data: stored });
  await harness.emit({ ...reply, type: 'started' });
  await harness.emit({ ...reply, type: 'runtime_paused' });
  assert.deepEqual(sent, []);
  await harness.emit({ ...reply, type: 'error', terminal_status: 'cancelled', message: 'Stream cancelled.' });
  const rows = harness.state.messagesBySession.get('session-2');
  assert.deepEqual(rows.slice(0, 2), stored, 'the waiting step keeps its own state');
  assert.deepEqual(rows.slice(2).map((row) => [row.turn_id, row.terminal_status]), [['turn-1', 'cancelled']]);
  assert.deepEqual(sent, ['session-2']);
  assert.deepEqual(harness.calls.toasts, []);
});

test('a message sent while a paused chat reads its rows again is not lost', async (t) => {
  const harness = createHarness();
  t.after(() => harness.restore());
  const typed = [{ id: 'user_1', role: 'user', content: 'Write it.' }, { id: 'user_2', role: 'user', content: 'And this.' }];
  global.window.jennyShell.sessions.getMessages = async () => {
    harness.state.messagesBySession.set('session-1', typed);
    return { data: typed.slice(0, 1) };
  };
  const reply = { sessionId: 'session-1', streamId: 'stream-asked', turnId: 'turn-1' };
  await harness.emit({ ...reply, type: 'started' });
  await harness.emit({ ...reply, type: 'runtime_paused' });
  assert.deepEqual(harness.state.messagesBySession.get('session-1'), typed);
});
