'use strict';

// Split view W1-4c, LOAD-BEARING (W1_SPEC §3, addendum §8.3): a stream into
// the non-focused pane's session re-renders THAT pane only.
//
// Part A pins the render-frame routing in renderer-stream-handler-runtime.js:
// one rAF latch, `messages`/`composer` keyed per session and routed through
// the pane composition's `renderSessionPane(sessionId, kind)`; no router (or a
// one-pane composition answering `undefined`) is exactly the pre-split path.
// Part B drives the real shell (jsdom harness): two mounted panes, deltas into
// pane 1's session while pane 0 is focused; pane 0's timeline is byte-identical
// and exactly one pipeline render runs per delta.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createStreamHandlerRuntime } = require('../renderer/chat/renderer-stream-handler-runtime.js');

function withManualFrames(t) {
  const saved = {
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
  };
  const frames = [];
  globalThis.requestAnimationFrame = (callback) => { frames.push(callback); return frames.length; };
  globalThis.cancelAnimationFrame = () => {};
  t.after(() => {
    globalThis.requestAnimationFrame = saved.requestAnimationFrame;
    globalThis.cancelAnimationFrame = saved.cancelAnimationFrame;
  });
  return {
    frames,
    runFrames() {
      while (frames.length) frames.shift()(0);
    },
  };
}

function createRoutedRuntime(t, { router, visible = ['session-a', 'session-b'], current = 'session-a' } = {}) {
  const calls = [];
  const state = {
    currentSessionId: current,
    ui: { activeView: 'chat' },
    pendingStreams: new Map(),
    pendingToolApprovals: new Map(),
    toolCallsByStream: new Map(),
    messagesBySession: new Map(),
    streamThinkingStatusByStream: new Map(),
  };
  const options = {
    state,
    renderAll: () => calls.push(['renderAll']),
    renderHeader: () => calls.push(['renderHeader']),
    renderMessages: () => calls.push(['renderMessages']),
    renderComposerState: () => calls.push(['renderComposerState']),
    renderComposerStatusNotice: () => calls.push(['renderComposerStatusNotice']),
    renderWorkspaceChrome: () => calls.push(['renderWorkspaceChrome']),
    isCurrentSession: (id) => id === state.currentSessionId,
    isVisibleChatSession: (id) => visible.includes(id),
    markHiddenRenderableEvent: (event) => calls.push(['hidden', event.sessionId]),
  };
  if (router !== undefined) {
    options.renderSessionPane = (sessionId, kind) => {
      calls.push(['pane', sessionId, kind]);
      return router(sessionId, kind);
    };
  }
  const runtime = createStreamHandlerRuntime(options);
  t.after(() => runtime.disposeRenderQueue());
  return { runtime, calls, state };
}

test('A1: a delta into the non-focused pane routes one keyed messages render and never the global one', (t) => {
  const frames = withManualFrames(t);
  const { runtime, calls } = createRoutedRuntime(t, { router: () => true });
  runtime.queueSessionRender('session-b', { messages: true });
  runtime.queueSessionRender('session-b', { messages: true });
  assert.equal(frames.frames.length, 1, 'one latch: a second delta in the same frame schedules nothing new');
  frames.runFrames();
  const renders = calls.filter(([kind]) => kind === 'pane' || kind === 'renderMessages');
  assert.deepEqual(renders, [['pane', 'session-b', 'messages']], 'exactly one pane render, no global renderMessages');
});

test('A2: two panes streaming in one frame each get one keyed render, still one latch', (t) => {
  const frames = withManualFrames(t);
  const { runtime, calls } = createRoutedRuntime(t, { router: () => true });
  runtime.queueSessionRender('session-a', { messages: true, composer: true });
  runtime.queueSessionRender('session-b', { messages: true });
  assert.equal(frames.frames.length, 1);
  frames.runFrames();
  assert.deepEqual(
    calls.filter(([kind]) => kind === 'pane'),
    [['pane', 'session-a', 'messages'], ['pane', 'session-b', 'messages'], ['pane', 'session-a', 'composer']],
    'messages keyed renders drain at the messages position, composer ones at the composer position'
  );
  assert.equal(calls.some(([kind]) => kind === 'renderMessages' || kind === 'renderComposerState'), false);
});

test('A3: a router answering undefined (one pane) falls back to the global render once', (t) => {
  const frames = withManualFrames(t);
  const { runtime, calls } = createRoutedRuntime(t, { router: () => undefined });
  runtime.queueSessionRender('session-a', { messages: true, composer: true });
  runtime.queueSessionRender('session-a', { messages: true });
  frames.runFrames();
  assert.deepEqual(
    calls.filter(([kind]) => kind !== 'renderWorkspaceChrome'),
    [['pane', 'session-a', 'messages'], ['renderMessages'], ['pane', 'session-a', 'composer'], ['renderComposerState']]
  );
});

test('A4: a session the frame finds in no pane takes the hidden catch-up path', (t) => {
  const frames = withManualFrames(t);
  const { runtime, calls } = createRoutedRuntime(t, { router: () => false });
  runtime.queueSessionRender('session-b', { messages: true });
  frames.runFrames();
  assert.deepEqual(
    calls.filter(([kind]) => kind !== 'renderWorkspaceChrome'),
    [['pane', 'session-b', 'messages'], ['hidden', 'session-b']]
  );
});

test('A5: without a router the frame is exactly the pre-split flat queue', (t) => {
  const frames = withManualFrames(t);
  const { runtime, calls } = createRoutedRuntime(t, {});
  runtime.queueSessionRender('session-a', { header: true, messages: true, composer: true });
  frames.runFrames();
  assert.deepEqual(calls, [['renderWorkspaceChrome'], ['renderHeader'], ['renderMessages'], ['renderComposerState']]);
});

test('A6: a full render wins over keyed renders queued in the same frame', (t) => {
  const frames = withManualFrames(t);
  const { runtime, calls } = createRoutedRuntime(t, { router: () => true });
  runtime.queueSessionRender('session-b', { messages: true });
  runtime.queueRender({ full: true });
  frames.runFrames();
  assert.deepEqual(calls, [['renderAll']]);
});

test('A7: a session-tagged queueRender (the delta commit, thinking and phase paths) is keyed like queueSessionRender', (t) => {
  const frames = withManualFrames(t);
  const { runtime, calls } = createRoutedRuntime(t, { router: () => true });
  runtime.queueRender({ messages: true }, { sessionId: 'session-b' });
  runtime.queueRender({ messages: true }, { sessionId: 'session-b' });
  frames.runFrames();
  assert.deepEqual(calls, [['pane', 'session-b', 'messages']]);
});

test('A8: an untagged queueRender keeps the flat global flag', (t) => {
  const frames = withManualFrames(t);
  const { runtime, calls } = createRoutedRuntime(t, { router: () => true });
  runtime.queueRender({ messages: true });
  frames.runFrames();
  assert.deepEqual(calls, [['renderMessages']]);
});

/* ── Part B: the real shell, two panes ── */

const { loadRendererApp, waitForUi } = require('./helpers/renderer-shell-harness');

function buildSummary(id, title) {
  return {
    id,
    title,
    session_type: 'chat',
    conversation_mode: 'chat',
    preferred_model: 'gpt-test',
    reasoning_effort: 'default',
    plan_mode: false,
    pinned: false,
    archived_at: null,
    context_preferences: { history_scope: 'session', include_personality: true, include_memory: true },
    linked_session_ids: [],
    interactive_round_count: 0,
    interactive_sequence_state: 'idle',
    pending_question_batch: null,
    updated_at: new Date().toISOString(),
  };
}

function transcript(sessionId, text) {
  return [
    { id: `user_${sessionId}`, role: 'user', content: `Question for ${text}`, status: 'complete' },
    { id: `assistant_${sessionId}`, role: 'assistant', content: `Answer from ${text}.`, status: 'complete', finalizedAt: new Date().toISOString() },
  ];
}

async function openTwoPanes(t, extraShell = {}) {
  const app = await loadRendererApp({ shell: {
    sessions: [buildSummary('session-a', 'Alpha'), buildSummary('session-b', 'Beta')],
    workspaceState: { activeSessionId: 'session-a', openSessionIds: ['session-a', 'session-b'] },
    sessionMessagePayloads: {
      'session-a': { data: transcript('session-a', 'pane zero') },
      'session-b': { data: transcript('session-b', 'pane one') },
    },
    ...extraShell,
  } });
  t.after(() => app.dispose());
  const { window } = app;
  const doc = window.document;
  await waitForUi(window, 150);
  const tab = doc.querySelector('.workspace-rail-tab[data-session-id="session-b"]');
  assert.ok(tab, 'precondition: session-b is an open rail tab');
  tab.dispatchEvent(new window.MouseEvent('contextmenu', { clientX: 5, clientY: 5, bubbles: true }));
  const openBeside = [...doc.querySelectorAll('.workspace-tab-context-menu-item')].find((item) => item.textContent === 'Open beside');
  assert.ok(openBeside, 'the tab menu offers Open beside');
  openBeside.click();
  await waitForUi(window, 150);
  const composition = window.rendererAppPaneComposition.getPaneComposition();
  const pane1 = composition.getPane(1);
  assert.ok(pane1, 'pane 1 is mounted');
  return { app, window, doc, composition, pane1 };
}

test('B1: two panes from the tab menu: pane 1 shows its own transcript, pane 0 keeps focus and its own', async (t) => {
  const { window, doc, pane1 } = await openTwoPanes(t);
  const chatView = doc.getElementById('chatView');
  assert.equal(chatView.dataset.paneCount, '2');
  assert.equal(window.__rendererState.currentSessionId, 'session-a', 'focus stays on pane 0');
  assert.match(doc.getElementById('chatTimeline').textContent, /Answer from pane zero/);
  assert.doesNotMatch(doc.getElementById('chatTimeline').textContent, /pane one/);
  assert.match(pane1.dom.chatTimeline.textContent, /Answer from pane one/);
  assert.doesNotMatch(pane1.dom.chatTimeline.textContent, /pane zero/);
});

test('B2 (LOAD-BEARING): a stream into pane 1 while pane 0 is focused leaves pane 0 byte-identical, one render per delta', async (t) => {
  const { window, doc, pane1, composition } = await openTwoPanes(t, {
    chat: {
      async startStream(payload) {
        return { sessionId: payload.sessionId, streamId: 'stream-b' };
      },
    },
  });
  const shell = window.jennyShell;
  // Send from pane 1's own composer: the send goes to pane 1's session.
  pane1.dom.chatInput.value = 'stream into the side pane';
  pane1.dom.chatInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  pane1.sendButton.click();
  await waitForUi(window, 60);
  const chatCalls = shell.__state.chatCalls;
  assert.equal(chatCalls.length, 1, 'one send');
  assert.equal(chatCalls[0].sessionId, 'session-b', "pane 1's composer sends to pane 1's session");
  assert.equal(window.__rendererState.currentSessionId, 'session-a', 'the send did not move focus');

  const emit = (payload) => shell.__emitChat({ sessionId: 'session-b', streamId: 'stream-b', ...payload });
  await emit({ type: 'started' });
  await waitForUi(window, 30);

  const pane0Timeline = doc.getElementById('chatTimeline');
  const before = pane0Timeline.innerHTML;
  const mutations = [];
  const observer = new window.MutationObserver((records) => mutations.push(...records));
  observer.observe(pane0Timeline, { childList: true, subtree: true, attributes: true, characterData: true });
  t.after(() => observer.disconnect());

  const pipeline = composition.getPane(1).pipeline;
  const renderMessages = pipeline.renderMessages;
  let pane1Renders = 0;
  pipeline.renderMessages = (...args) => { pane1Renders += 1; return renderMessages(...args); };

  const routed = [];
  const originalRoute = composition.renderSessionPane;
  composition.renderSessionPane = (...args) => { const r = originalRoute(...args); routed.push([...args, r]); return r; };
  const deltas = ['First words. ', 'Second words. ', 'Third words.'];
  let aggregate = '';
  for (const piece of deltas) {
    aggregate += piece;
    await emit({ type: 'delta', content: piece, aggregate });
    // Past the 50 ms stream-commit coalescing window, so each delta commits
    // (and renders) on its own frame.
    await waitForUi(window, 90);
  }

  assert.equal(pane0Timeline.innerHTML, before, "pane 0's timeline is byte-identical across the pane-1 stream");
  assert.deepEqual(mutations, [], 'pane 0 was not touched at all');
  assert.equal(pane1Renders, deltas.length, 'exactly one pane-1 render per delta');
  assert.deepEqual(routed, deltas.map(() => ['session-b', 'messages', true]), 'every delta frame routed to pane 1 only');
  assert.match(pane1.dom.chatTimeline.textContent, /First words\. Second words\. Third words\./, 'pane 1 shows the stream');
  assert.equal(pane1.stopButton.classList.contains('hidden'), false, "pane 1's Stop shows while its session streams");
});

test('B3: closing pane 1 returns the chat view to the exact one-pane DOM', async (t) => {
  const app = await loadRendererApp({ shell: {
    sessions: [buildSummary('session-a', 'Alpha'), buildSummary('session-b', 'Beta')],
    workspaceState: { activeSessionId: 'session-a', openSessionIds: ['session-a', 'session-b'] },
    sessionMessagePayloads: { 'session-a': { data: transcript('session-a', 'pane zero') }, 'session-b': { data: transcript('session-b', 'pane one') } },
  } });
  t.after(() => app.dispose());
  const { window } = app;
  const doc = window.document;
  await waitForUi(window, 150);
  const chatView = doc.getElementById('chatView');
  const shape = () => [...chatView.children].map((child) => [child.tagName, child.id, child.className, child.getAttribute('data-pane-focused'), child.hidden]);
  const oneAttrs = () => [chatView.dataset.paneCount, chatView.style.getPropertyValue('--chat-pane-a')];
  const before = { shape: shape(), attrs: oneAttrs() };

  const composition = window.rendererAppPaneComposition.getPaneComposition();
  assert.equal(composition.toggleSplit(), true, 'the chord opens the most recent other tab beside');
  await waitForUi(window, 100);
  assert.equal(chatView.dataset.paneCount, '2');
  assert.equal(composition.toggleSplit(), true, 'the chord closes the non-focused pane 1');
  await waitForUi(window, 100);
  assert.deepEqual(shape(), before.shape, '#chatView children are exactly the one-pane set again');
  assert.deepEqual(oneAttrs(), before.attrs, 'pane count, split tracks are back to one-pane values');
  assert.equal(window.__rendererState.currentSessionId, 'session-a');
  assert.match(doc.getElementById('chatTimeline').textContent, /Answer from pane zero/);
});

// Pane 0 owns the one thinking indicator and #chatInput. A turn in pane 1's
// chat drives neither: its terminal does not take the caret into pane 0's
// composer and its events do not start, complete or reset pane 0's indicator.
test('C1: a pane-1 turn leaves pane 0\'s thinking indicator and composer focus alone', async (t) => {
  const { createHarness } = require('./helpers/renderer-stream-handler-harness');
  const savedVisibility = globalThis.rendererPaneVisibilityUtils;
  globalThis.rendererPaneVisibilityUtils = {
    isSessionVisibleInAnyPane: (_state, id) => id === 'session-1' || id === 'session-2',
    isSessionVisibleInPane: (_state, id, paneIndex) => (paneIndex === 0 ? id === 'session-1' : id === 'session-2'),
  };
  let focusCount = 0;
  const harness = createHarness({ domOverrides: { chatInput: { focus() { focusCount += 1; } } } });
  t.after(() => { harness.restore(); globalThis.rendererPaneVisibilityUtils = savedVisibility; });
  const base = { sessionId: 'session-2', streamId: 'stream-pane-1' };
  await harness.emit({ type: 'started', ...base });
  await harness.emit({ type: 'delta', ...base, content: 'Side pane answer.', aggregate: 'Side pane answer.' });
  await harness.emit({ type: 'complete', ...base, content: 'Side pane answer.' });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(harness.calls.indicator, [], 'pane 0\'s indicator saw nothing of pane 1\'s turn');
  assert.equal(focusCount, 0, 'pane 0\'s composer did not take the caret');
});

test('C2: one pane, a turn that ends while another field has the caret does not take it', async (t) => {
  const { createHarness } = require('./helpers/renderer-stream-handler-harness');
  let focusCount = 0;
  const otherField = { tagName: 'INPUT' };
  const chatInput = { focus() { focusCount += 1; }, ownerDocument: { activeElement: otherField } };
  const harness = createHarness({ domOverrides: { chatInput } });
  t.after(() => harness.restore());
  const base = { sessionId: 'session-1', streamId: 'stream-one-pane' };
  await harness.emit({ type: 'started', ...base });
  await harness.emit({ type: 'complete', ...base, content: 'Done.' });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(focusCount, 0, 'the other field keeps the caret');
  chatInput.ownerDocument.activeElement = null;
  await harness.emit({ type: 'started', sessionId: 'session-1', streamId: 'stream-one-pane-2' });
  await harness.emit({ type: 'complete', sessionId: 'session-1', streamId: 'stream-one-pane-2', content: 'Done.' });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(focusCount, 1, 'with nothing else focused the composer still takes the caret');
});

/* ── Part D: queued sends from pane 1 (JB-505) ── */

const { deferred } = require('./helpers/deferred');

function sessionRuntimeStub(overrides = {}) {
  const works = new Map();
  const calls = { submits: [], snapshots: [], cancels: [] };
  const bridge = {
    async submit(payload) {
      calls.submits.push(payload);
      const early = await overrides.submit?.(payload, calls.submits.length);
      if (early) return early;
      const index = works.size + 1;
      const work = { work_id: `work_${index}`, turn_id: `turn_${index}`, session_id: payload.session_id, status: 'pending', revision: 1, submission_sequence: index };
      works.set(work.work_id, work);
      return { ok: true, ...work };
    },
    async getWork({ work_id: id }) { return { ok: true, work: works.get(id) }; },
    async getSnapshot({ session_id: id }) {
      calls.snapshots.push(id);
      return { ok: true, work: [...works.values()].filter((work) => work.session_id === id && work.status !== 'cancelled'), next_cursor: null };
    },
    async cancel({ work_id: id }) {
      calls.cancels.push(id);
      return (await overrides.cancel?.(works.get(id))) || { ok: true, status: 'cancelled', cleanup_confirmed: true };
    },
    async resume() { return { ok: true }; },
    async pause() { return { ok: true, status: 'requested' }; },
  };
  return { bridge, calls, works };
}

async function openDurablePanes(t, overrides) {
  const runtime = sessionRuntimeStub(overrides);
  const panes = await openTwoPanes(t, { sessionRuntime: runtime.bridge });
  const state = panes.window.__rendererState;
  state.features.featureFlags = { ...state.features.featureFlags, session_runtime: true };
  const sendFrom = async (input, button, text) => {
    input.value = text;
    input.dispatchEvent(new panes.window.Event('input', { bubbles: true }));
    button.click();
    await waitForUi(panes.window, 30);
  };
  return { ...panes, ...runtime, state,
    sendB: (text) => sendFrom(panes.composition.getPane(1).dom.chatInput, panes.composition.getPane(1).sendButton, text),
    sendA: (text) => sendFrom(panes.doc.getElementById('chatInput'), panes.doc.getElementById('sendButton'), text) };
}

test('JB-505: a send from pane 1 is held by the one controller the stream, the queue and the reloads ask', async (t) => {
  const { app, window, composition, state, calls, sendB } = await openDurablePanes(t);
  const sends = state.runtimeSendController;
  await sendB('first from the side pane');
  assert.equal(calls.submits[0].session_id, 'session-b');
  assert.equal(state.runtimeSendController, sends, 'mounting and sending leave the one controller in place');
  assert.equal(sends.listPending('session-b').length, 1);
  const pane1 = composition.getPane(1);
  assert.equal(pane1.queuedNotice.hidden, true, 'a send that starts at once is not queued');
  assert.equal(sends.mergePending('session-b', []).length, 1, 'a reload keeps the waiting row');

  // The live admission adopts the row, registers the stream and starts the turn clock.
  await app.shell.__emitChat({ type: 'started', sessionId: 'session-b', streamId: 'stream_1', turnId: 'turn_1', runtimeAdmission: {
    work_id: 'work_1', turn_id: 'turn_1', session_id: 'session-b', stream_id: 'stream_1', user_message_id: 'canonical_user_1',
    idempotency_key: calls.submits[0].idempotency_key } });
  await waitForUi(window, 30);
  assert.equal(sends.listPending('session-b').length, 0);
  assert.ok(state.messagesBySession.get('session-b').some((message) => message.id === 'canonical_user_1'));
  assert.equal(state.turnClockBySession.get('session-b')?.endedAt, null, 'the turn clock runs');

  await sendB('second waits its turn');
  assert.equal(pane1.queuedNotice.textContent, '1 queued');
  // Up in the empty box takes it back.
  pane1.dom.chatInput.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
  await waitForUi(window, 30);
  assert.deepEqual(calls.cancels, ['work_2']);
  assert.equal(pane1.dom.chatInput.value, 'second waits its turn');
  assert.equal(pane1.queuedNotice.hidden, true);
});

test('JB-505: a waiting send outlives its pane, and both chats on screen are polled', async (t) => {
  const { window, composition, state, calls, sendA, sendB } = await openDurablePanes(t);
  await sendA('from pane 0');
  await sendB('from pane 1');
  calls.snapshots.length = 0;
  await state.runtimeSendController.refreshPending();
  assert.deepEqual([...calls.snapshots].sort(), ['session-a', 'session-b'], 'each pane\'s queue is read');
  assert.equal(composition.toggleSplit(), true, 'precondition: pane 1 closes');
  await waitForUi(window, 60);
  assert.equal(composition.getPane(1), null);
  const waiting = (id) => Array.from(state.runtimeSendController.listPending(id), (row) => row.prompt);
  assert.deepEqual(waiting('session-b'), ['from pane 1']);
  assert.deepEqual(waiting('session-a'), ['from pane 0']);
  calls.snapshots.length = 0;
  await state.runtimeSendController.refreshPending();
  assert.deepEqual(calls.snapshots, ['session-a'], 'a closed pane is polled no more');
  assert.equal(state.runtimeSendController.listPending('session-b').length, 1, 'and its send is still tracked');
});

test('JB-505: a send still on its way when its pane closes is tracked when accepted and handed back when refused', async (t) => {
  const answers = [deferred(), deferred()];
  const { window, composition, state, sendB } = await openDurablePanes(t, { submit: (_payload, nth) => answers[nth - 1].promise });
  await sendB('accepted after the close');
  composition.toggleSplit();
  await waitForUi(window, 60);
  answers[0].resolve(null);
  await waitForUi(window, 30);
  const [row] = state.runtimeSendController.listPending('session-b');
  assert.deepEqual([row?.prompt, row?.workId], ['accepted after the close', 'work_1']);

  assert.equal(composition.toggleSplit(), true, 'session-b opens beside again');
  await waitForUi(window, 60);
  await sendB('refused after the close');
  composition.toggleSplit();
  await waitForUi(window, 60);
  answers[1].resolve({ ok: false, acceptance: 'rejected', error: { code: 'CMP-RUNTIME-0006', reason: 'revision_conflict' } });
  await waitForUi(window, 30);
  assert.equal(state.runtimeSendController.listPending('session-b').length, 1);
  assert.equal(composition.toggleSplit(), true);
  await waitForUi(window, 60);
  assert.equal(composition.getPane(1).dom.chatInput.value, 'refused after the close', 'the words come back to their own chat');
});

test('JB-507: a take-back that ends after its chat moved to the other pane lands in that pane, never in the chat now shown', async (t) => {
  const gate = deferred();
  const { window, doc, state, composition, sendB } = await openDurablePanes(t, { cancel: () => gate.promise });
  await sendB('goes with its chat');
  const [row] = state.runtimeSendController.listPending('session-b');
  assert.ok(row, 'precondition: the send waits');
  // A second one behind it is a queued message, which Up takes back.
  await sendB('second goes too');
  const input = composition.getPane(1).dom.chatInput;
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
  await waitForUi(window, 20);
  composition.getDropTarget().onDrop('session-a', 'right'); // the panes trade chats
  await waitForUi(window, 60);
  assert.equal(state.panes.panes[0].sessionId, 'session-b', 'precondition: swapped');
  const zero = doc.getElementById('chatInput');
  zero.value = 'typed since';
  zero.dispatchEvent(new window.Event('input', { bubbles: true }));
  gate.resolve({ ok: true, status: 'cancelled', cleanup_confirmed: true });
  await waitForUi(window, 40);
  assert.equal(zero.value, 'second goes too\ntyped since', 'both texts are kept, in the box of their own chat');
  assert.equal(composition.getPane(1).dom.chatInput.value, '', 'the chat now in pane 1 gets nothing');
});

test('JB-507: one pane, Withdraw answered after a switch leaves the chat now open alone and keeps both texts in its own', async (t) => {
  const gate = deferred();
  const { window, doc, state, composition, sendA } = await openDurablePanes(t, { cancel: () => gate.promise });
  assert.equal(composition.toggleSplit(), true, 'one pane');
  await waitForUi(window, 60);
  await sendA('starts');
  await sendA('waits behind it');
  const box = doc.getElementById('chatInput');
  box.value = 'already typed here';
  box.dispatchEvent(new window.Event('input', { bubbles: true }));
  await waitForUi(window, 20);
  doc.querySelector('#chatTimeline .queued-send-meta__action--withdraw').click();
  await waitForUi(window, 20);
  await state.harness.agentActions.openSession('session-b');
  await waitForUi(window, 40);
  gate.resolve({ ok: true, status: 'cancelled', cleanup_confirmed: true });
  await waitForUi(window, 40);
  assert.equal(state.currentSessionId, 'session-b');
  assert.equal(box.value, '', 'chat B\'s box');
  await state.harness.agentActions.openSession('session-a');
  await waitForUi(window, 40);
  assert.equal(box.value, 'waits behind it\nalready typed here');
});

test('JB-505: a send refused after the panes traded chats comes back in its own chat\'s box, from either pane', async (t) => {
  for (const from of ['B', 'A']) {
    const answer = deferred();
    const { window, doc, state, composition, sendA, sendB } = await openDurablePanes(t, { submit: () => answer.promise });
    await (from === 'B' ? sendB : sendA)('refused after the swap');
    composition.getDropTarget().onDrop('session-a', 'right');
    await waitForUi(window, 60);
    assert.equal(state.panes.panes[1].sessionId, 'session-a', 'precondition: swapped');
    // The person is in the pane that now shows the chat that sent.
    const box = { B: doc.getElementById('chatInput'), A: composition.getPane(1).dom.chatInput };
    box[from].dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
    await waitForUi(window, 20);
    answer.resolve({ ok: false, acceptance: 'rejected', error: { code: 'CMP-RUNTIME-0006', reason: 'revision_conflict' } });
    await waitForUi(window, 40);
    assert.equal(box[from].value, 'refused after the swap', `sent from ${from}`);
    assert.equal(box[from === 'A' ? 'B' : 'A'].value, '', 'the other chat gets nothing');
  }
});
