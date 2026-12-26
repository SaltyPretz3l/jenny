const test = require('node:test');
const assert = require('node:assert/strict');

const { createSessionLifecycleController } = require('../renderer/shell/renderer-session-lifecycle-utils');

test('switching back to a streaming chat keeps its live thinking over the refetched copy', async () => {
  const { createMultiStreamController } = require('../renderer/chat/renderer-multi-stream-utils');
  const liveReasoning = { source: 'provider', entries: [{ id: 'r1', text: 'Weighing the options' }] };
  const state = { currentSessionId: 'other', sessionMessageAccessOrder: new Map(),
    pendingToolApprovals: new Map(), messagesBySession: new Map([['chat', [
      { id: 'u1', role: 'user', content: 'Hi' },
      { id: 'a_settled', role: 'assistant', content: 'Earlier', status: 'complete', streamId: 's1' },
      { id: 'a_live', role: 'assistant', content: 'Draft', status: 'streaming', streamId: 's1', reasoning: liveReasoning },
      { id: 'a_gone', role: 'assistant', content: 'Not on disk yet', status: 'streaming', streamId: 's1', reasoning: liveReasoning },
      { id: 'a_old', role: 'assistant', content: 'Old stream', status: 'streaming', streamId: 's0' },
    ]]]) };
  const multiStream = createMultiStreamController({ getState: () => state });
  multiStream.registerStream('chat', 's1');
  const controller = createSessionLifecycleController({ state,
    getMultiStreamController: () => multiStream,
    sessionCacheController: { async evictColdSessionCaches() {} },
    thinkingController: { resumeAutoScroll() {} },
    jennyShell: {
      sessions: { async getMessages() { return { data: [
        { id: 'u1', role: 'user', content: 'Hi' },
        { id: 'a_settled', role: 'assistant', content: 'Earlier, settled', status: 'complete', streamId: 's1' },
        { id: 'a_live', role: 'assistant', content: '', status: 'streaming', streamId: 's1', reasoning: { source: 'none', entries: [] } },
      ], turn_events: [] }; } },
      chat: { async getActiveTurnState() { return null; } },
    },
    callbacks: {
      getSessionMessages: (id) => state.messagesBySession.get(id) || [],
      setSessionMessages: (id, messages) => state.messagesBySession.set(id, messages),
    },
  });
  await controller.openSession('chat', { silent: true });
  const byId = new Map(state.messagesBySession.get('chat').map((message) => [message.id, message]));
  assert.deepEqual([...byId.keys()], ['u1', 'a_settled', 'a_live', 'a_gone']);
  assert.equal(byId.get('a_settled').content, 'Earlier, settled');
  assert.deepEqual(byId.get('a_live').reasoning, liveReasoning);
  assert.equal(byId.get('a_live').content, 'Draft');
  assert.deepEqual(byId.get('a_gone').reasoning, liveReasoning);
});

// Remote Control: a turn started outside this window stored its prompt row; an open chat re-reads its rows.
function createReloadHarness({ cached = true, draft = false, getMessages } = {}) {
  const reads = [];
  const painted = [];
  const sessionId = 'chat-1';
  const state = {
    currentSessionId: sessionId,
    sessions: [],
    messagesBySession: new Map(cached ? [[sessionId, [
      { id: 'u0', role: 'user', content: 'earlier' },
      { id: 'a-live', role: 'assistant', status: 'streaming', streamId: 'live', content: 'partial text' },
    ]]] : []),
    sessionMessageAccessOrder: new Map(),
    pendingToolApprovals: new Map(),
    composer: { text: 'draft in progress' },
  };
  const turnStates = [];
  const controller = createSessionLifecycleController({
    state,
    getMultiStreamController: () => ({ getStreamIdForSession: () => 'live' }),
    sessionCacheController: { async evictColdSessionCaches() {} },
    thinkingController: { resumeAutoScroll() {} },
    jennyShell: {
      sessions: {
        getMessages: getMessages || ((id) => {
          reads.push(id);
          return Promise.resolve({ data: [
            { id: 'u0', role: 'user', content: 'earlier' },
            { id: 'u1', role: 'user', content: 'from the phone' },
          ], turn_event_log_version: 3, turn_events: [], active_turn: null });
        }),
      },
    },
    callbacks: {
      getActiveSession: () => (draft ? { local_draft: true, optimistic_local: true } : { id: sessionId }),
      getSessionMessages: (id) => state.messagesBySession.get(id) || [],
      setSessionMessages: (id, rows) => state.messagesBySession.set(id, rows),
      setSessionTurnEventState: (id, value) => turnStates.push([id, value]),
      renderMessages: () => painted.push('messages'),
      renderAll: () => painted.push('all'),
    },
  });
  return { state, controller, reads, painted, turnStates, sessionId };
}

test('reloadSessionMessages stores the new user row in a cached chat and keeps its live streaming assistant row', async () => {
  const { state, controller, reads, painted, turnStates, sessionId } = createReloadHarness();
  const composerBefore = state.composer;

  assert.equal(await controller.reloadSessionMessages(sessionId), true);

  assert.deepEqual(reads, [sessionId]);
  assert.deepEqual(state.messagesBySession.get(sessionId).map((row) => row.id), ['u0', 'u1', 'a-live']);
  assert.equal(state.messagesBySession.get(sessionId)[2].content, 'partial text');
  assert.equal(turnStates.length, 1);
  assert.equal(turnStates[0][1].turnEventLogVersion, 3);
  assert.equal(state.currentSessionId, sessionId);
  assert.equal(state.composer, composerBefore);
  assert.deepEqual(painted, ['messages'], 'the shown chat repaints its transcript only');
});

test('reloadSessionMessages repaints nothing for a cached chat that is not the shown one', async () => {
  const { state, controller, painted, reads } = createReloadHarness();
  state.messagesBySession.set('chat-2', [{ id: 'x', role: 'user', content: 'other' }]);

  assert.equal(await controller.reloadSessionMessages('chat-2'), true);

  assert.deepEqual(reads, ['chat-2']);
  assert.equal(state.currentSessionId, 'chat-1');
  assert.deepEqual(painted, []);
});

test('reloadSessionMessages does not fetch a chat that was never loaded', async () => {
  const { controller, reads, state } = createReloadHarness({ cached: false });

  assert.equal(await controller.reloadSessionMessages('chat-1'), false);

  assert.deepEqual(reads, []);
  assert.equal(state.messagesBySession.has('chat-1'), false);
});

test('reloadSessionMessages does not fetch a local unsaved draft', async () => {
  const { controller, reads } = createReloadHarness({ draft: true });

  assert.equal(await controller.reloadSessionMessages('chat-1'), false);

  assert.deepEqual(reads, []);
});

test('reloadSessionMessages swallows a failed read and leaves the rows alone', async () => {
  const { state, controller, painted, sessionId } = createReloadHarness({ getMessages: () => Promise.reject(new Error('offline')) });
  const before = state.messagesBySession.get(sessionId);

  assert.equal(await controller.reloadSessionMessages(sessionId), false);

  assert.equal(state.messagesBySession.get(sessionId), before);
  assert.deepEqual(painted, []);
});

test('reloadSessionMessages shares one read between overlapping calls and reads again afterwards', async () => {
  let release;
  let calls = 0;
  const gate = new Promise((resolve) => { release = resolve; });
  const { controller, sessionId } = createReloadHarness({
    getMessages: async () => { calls += 1; await gate; return { data: [{ id: 'u1', role: 'user', content: 'x' }] }; },
  });

  const first = controller.reloadSessionMessages(sessionId);
  const second = controller.reloadSessionMessages(sessionId);
  release();
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.equal(calls, 1);

  await controller.reloadSessionMessages(sessionId);
  assert.equal(calls, 2);
});

test('an idle reload reads after one under way, and leaves a chat that moved on meanwhile alone', async () => {
  let calls = 0;
  let during = () => {};
  const { state, controller, sessionId } = createReloadHarness({
    getMessages: async () => { calls += 1; const n = calls; await null; during(); return { data: [{ id: `read${n}`, role: 'user', content: 'x' }] }; },
  });
  state.messagesBySession.set(sessionId, [{ id: 'u0', role: 'user', content: 'x' }]);
  await Promise.all([controller.reloadSessionMessages(sessionId, { idle: true }), controller.reloadSessionMessages(sessionId, { idle: true })]);
  assert.equal(calls, 2);
  assert.deepEqual(state.messagesBySession.get(sessionId).map((row) => row.id)[0], 'read2');
  const typed = [{ id: 'typed', role: 'user', content: 'new' }];
  during = () => state.messagesBySession.set(sessionId, typed);
  await controller.reloadSessionMessages(sessionId, { idle: true });
  assert.equal(state.messagesBySession.get(sessionId), typed);
});
