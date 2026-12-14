// new-test-file: per-chat reading position and the 2026-12-11 latch fixes are a new
// coordinator surface, and renderer-chat-scroll-coordinator.test.js sits at its 600-line cap.
//
// Owner report (2026-12-11): switching away from a chat and back lost the reader's
// place and opened at the bottom. Plan item 4: a deliberate compaction expand or
// collapse must not be undone by an anchor restore, a reader already at the bottom
// is never pulled back up, and a reader scrolling to the bottom across a slow frame
// or a scrollbar release still counts as the reader (so follow re-latches).
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createSessionPositionMemory } = require('../renderer/chat/chat-scroll-utils');
const { createChatScrollCoordinator } = require('../renderer/chat/renderer-chat-scroll-coordinator');
const { createSessionLifecycleController } = require('../renderer/shell/renderer-session-lifecycle-utils');

function createDom() {
  const view = { scrollTop: 0, scrollHeight: 4000, clientHeight: 400, entries: [] };
  const entryFor = (id, documentTop, height = 200) => ({
    id,
    documentTop,
    height,
    getAttribute(name) { return name === 'data-message-id' ? this.id : null; },
    getBoundingClientRect() {
      const top = this.documentTop - view.scrollTop;
      return { top, bottom: top + this.height, height: this.height };
    },
  });
  const scrollContainer = {
    get scrollTop() { return view.scrollTop; },
    set scrollTop(value) { view.scrollTop = Math.max(0, Math.min(value, view.scrollHeight - view.clientHeight)); },
    get scrollHeight() { return view.scrollHeight; },
    get clientHeight() { return view.clientHeight; },
    clientWidth: 800,
    getBoundingClientRect() { return { top: 0, bottom: 400, height: 400 }; },
  };
  const timelineContainer = {
    querySelectorAll: (selector) => (selector === '.chat-entry[data-message-id]' ? view.entries : []),
  };
  const showTranscript = (prefix, count = 20) => {
    view.entries = Array.from({ length: count }, (_, index) => entryFor(`${prefix}${index}`, index * 200));
    view.scrollHeight = count * 200;
  };
  return { view, entryFor, scrollContainer, timelineContainer, showTranscript };
}

function createHarness() {
  let clock = 1000;
  const frames = [];
  const listeners = new Map();
  const snapshots = [];
  const dom = createDom();
  dom.scrollContainer.addEventListener = (type, handler) => {
    if (!listeners.has(type)) listeners.set(type, new Set());
    listeners.get(type).add(handler);
  };
  dom.scrollContainer.removeEventListener = (type, handler) => { listeners.get(type)?.delete(handler); };
  const state = { currentSessionId: 'A', ui: { followLatest: false }, messagesBySession: new Map([['A', messagesOf('a')], ['B', messagesOf('b')]]) };
  const followState = { get: () => state.ui.followLatest, set: (value) => { state.ui.followLatest = value; } };
  const coordinator = createChatScrollCoordinator({
    state,
    followState,
    scrollContainer: dom.scrollContainer,
    timelineContainer: dom.timelineContainer,
    window: { performance: { now: () => clock } },
    requestFrame(callback) { frames.push(callback); return frames.length; },
    cancelFrame() {},
  });
  coordinator.setViewportController({ syncThreadScrollState: (snapshot) => snapshots.push(snapshot) });
  coordinator.attach();
  const runFrames = (limit = 10) => {
    for (let count = 0; frames.length && count < limit; count += 1) { clock += 16; frames.shift()(clock); }
  };
  const dispatch = (type, event = {}) => {
    for (const handler of [...(listeners.get(type) || [])]) handler({ target: dom.scrollContainer, ...event });
  };
  return {
    coordinator, dom, state, snapshots, runFrames, dispatch,
    advance(ms) { clock += ms; },
    runOneFrameAt(ms) { clock += ms; frames.shift()(clock); },
  };
}

const messagesOf = (prefix, count = 20) => Array.from({ length: count }, (_, index) => ({ id: `${prefix}${index}` }));
const detachedIn = (prefix) => ({ messages: messagesOf(prefix), detached: true });

test('the position memory restores an entry, waits for it, and gives up on the latest', () => {
  let clock = 0;
  const memory = createSessionPositionMemory({ now: () => clock, timeoutMs: 100 });
  const dom = createDom();
  dom.showTranscript('a');
  dom.view.scrollTop = 1050; // entry a5 (top 1000) sits 50 px above the viewport top
  assert.equal(memory.remember('A', dom.scrollContainer, dom.timelineContainer, detachedIn('a')), true);
  assert.equal(memory.remember('', dom.scrollContainer, dom.timelineContainer, detachedIn('a')), false);

  const writes = [];
  const write = (top, found) => writes.push({ top, found });
  assert.equal(memory.arm('A'), true);
  dom.showTranscript('b');
  dom.view.scrollTop = 0;
  assert.equal(memory.apply(dom.scrollContainer, dom.timelineContainer, write), 'waiting');
  dom.showTranscript('a');
  assert.equal(memory.apply(dom.scrollContainer, dom.timelineContainer, write), 'restored');
  assert.deepEqual(writes, [{ top: 1050, found: true }]);
  assert.equal(memory.arm('A'), false, 'a restored position is spent');

  memory.remember('A', dom.scrollContainer, dom.timelineContainer, detachedIn('a'));
  memory.arm('A');
  dom.showTranscript('c');
  clock = 500;
  assert.equal(memory.apply(dom.scrollContainer, dom.timelineContainer, write), 'expired');
  assert.deepEqual(writes.at(-1), { top: dom.view.scrollHeight, found: false }, 'a miss lands on the latest');

  dom.showTranscript('a');
  memory.remember('A', dom.scrollContainer, dom.timelineContainer, detachedIn('a'));
  memory.remember('A', dom.scrollContainer, dom.timelineContainer, { messages: messagesOf('a'), detached: false });
  assert.equal(memory.arm('A'), false, 'a reader at the latest forgets the chat');
});

test('the position memory only records the chat whose transcript is on screen', () => {
  const memory = createSessionPositionMemory();
  const dom = createDom();
  dom.showTranscript('a');
  dom.view.scrollTop = 1050;
  assert.equal(memory.remember('B', dom.scrollContainer, dom.timelineContainer, detachedIn('b')), false);
  assert.equal(memory.arm('B'), false, "A's rows are never stored under B");
  // B was remembered earlier; a fast A -> B -> C switch leaves A on screen when B is left.
  dom.showTranscript('b');
  memory.remember('B', dom.scrollContainer, dom.timelineContainer, detachedIn('b'));
  dom.showTranscript('a');
  assert.equal(memory.remember('B', dom.scrollContainer, dom.timelineContainer, { messages: messagesOf('b'), detached: false }), false);
  assert.equal(memory.arm('B'), true, "B's earlier position survives a switch that never rendered B");
});

test('the position memory keeps at most 32 chats, oldest out first', () => {
  const memory = createSessionPositionMemory();
  const dom = createDom();
  dom.showTranscript('a');
  dom.view.scrollTop = 600;
  for (let index = 0; index < 33; index += 1) memory.remember(`s${index}`, dom.scrollContainer, dom.timelineContainer, detachedIn('a'));
  assert.equal(memory.size(), 32);
  assert.equal(memory.arm('s0'), false);
  assert.equal(memory.arm('s32'), true);
});

test('switching away from a chat and back lands where the reader was', () => {
  const harness = createHarness();
  const { coordinator, dom, state } = harness;
  dom.showTranscript('a');
  dom.view.scrollTop = 1050;
  harness.runFrames();

  // Leave chat A for chat B. The workspace snapshot points currentSessionId at B before
  // openSession remembers A (activateWorkspaceSession), while A is still on screen.
  state.currentSessionId = 'B';
  assert.equal(coordinator.rememberSessionPosition('A'), true);
  assert.equal(coordinator.armSessionRestore('B'), false, 'B was never left mid-history');
  state.ui.followLatest = true;
  dom.showTranscript('b');
  dom.view.scrollTop = dom.view.scrollHeight - dom.view.clientHeight;
  harness.runFrames();

  // Back to A: the old transcript is still on screen for a frame, then A renders.
  state.currentSessionId = 'A';
  assert.equal(coordinator.rememberSessionPosition('B'), false, 'a reader at the latest is not remembered');
  assert.equal(coordinator.armSessionRestore('A'), true);
  state.ui.followLatest = false;
  harness.runFrames(2);
  assert.equal(coordinator.restoreReaderAnchor(), 'session_pending', 'no stale anchor restore while waiting');
  dom.showTranscript('a');
  dom.view.scrollTop = 0;
  harness.runFrames(1);
  assert.equal(dom.view.scrollTop, 1050);
  assert.equal(state.ui.followLatest, false);
  coordinator.dispose();
});

test('reader input cancels a pending chat restore', () => {
  const harness = createHarness();
  const { coordinator, dom, state } = harness;
  dom.showTranscript('a');
  dom.view.scrollTop = 1050;
  harness.runFrames();
  coordinator.rememberSessionPosition('A');
  state.currentSessionId = 'B';
  dom.showTranscript('b');
  state.currentSessionId = 'A';
  assert.equal(coordinator.armSessionRestore('A'), true);
  harness.dispatch('wheel', { ctrlKey: false });
  dom.showTranscript('a');
  dom.view.scrollTop = 300;
  harness.runFrames();
  assert.equal(dom.view.scrollTop, 300, 'the reader took over before the transcript arrived');
  coordinator.dispose();
});

test('a deliberate compaction collapse is not undone by an anchor restore', () => {
  const run = (noteToggle) => {
    const harness = createHarness();
    const { coordinator, dom } = harness;
    dom.showTranscript('a');
    dom.view.scrollTop = 1050;
    harness.runFrames(); // anchor on a5 (50 px above the top)
    // The reader collapses a long body above: everything below it moves up 800 px.
    dom.view.entries.forEach((entry) => { if (entry.id !== 'a0') entry.documentTop -= 800; });
    dom.view.scrollHeight -= 800;
    if (noteToggle) coordinator.noteIntentionalLayoutChange();
    coordinator.restoreReaderAnchor();
    const top = dom.view.scrollTop;
    coordinator.dispose();
    return top;
  };
  assert.equal(run(false), 250, 'without the note the stale anchor drags the view after the row');
  assert.equal(run(true), 1050, 'with the note the reader stays where the collapse left them');
});

test('a reader the layout left at the bottom is not pulled back up', () => {
  const harness = createHarness();
  const { coordinator, dom } = harness;
  dom.showTranscript('a');
  dom.view.scrollTop = 1050;
  harness.runFrames();
  harness.advance(1000);
  // Content above shrank; the view now sits at the bottom of the shorter transcript.
  dom.view.entries.forEach((entry) => { entry.documentTop -= 400; });
  dom.view.scrollHeight = 1450;
  assert.equal(coordinator.restoreReaderAnchor(), 'near_bottom');
  assert.equal(dom.view.scrollTop, 1050);
  coordinator.dispose();
});

test('a scroll seen during reader intent still counts when its frame runs late', () => {
  const harness = createHarness();
  const { dom } = harness;
  dom.showTranscript('a');
  dom.view.scrollTop = 1000;
  harness.runFrames();
  harness.dispatch('wheel', { ctrlKey: false });
  dom.view.scrollTop = 1200;
  harness.advance(100);
  harness.dispatch('scroll');
  harness.runOneFrameAt(400); // a slow frame: past the 180 ms intent window
  assert.equal(harness.snapshots.at(-1).userInitiated, true);
});

test('a downward arrival at the bottom right after a scrollbar release is the reader', () => {
  const harness = createHarness();
  const { dom } = harness;
  dom.showTranscript('a');
  dom.view.scrollTop = 1000;
  harness.runFrames();
  harness.dispatch('pointerdown', { isPrimary: true, pointerType: 'mouse' });
  harness.dispatch('pointerup');
  harness.advance(500);
  dom.view.scrollTop = dom.view.scrollHeight - dom.view.clientHeight;
  harness.dispatch('scroll');
  harness.runOneFrameAt(16);
  assert.equal(harness.snapshots.at(-1).userInitiated, true);

  // Without recent input the same move is not credited to the reader.
  const quiet = createHarness();
  quiet.dom.showTranscript('a');
  quiet.dom.view.scrollTop = 1000;
  quiet.runFrames();
  quiet.advance(5000);
  quiet.dom.view.scrollTop = quiet.dom.view.scrollHeight - quiet.dom.view.clientHeight;
  quiet.dispatch('scroll');
  quiet.runOneFrameAt(16);
  assert.equal(quiet.snapshots.at(-1).userInitiated, false);
});

test('a chat left mid-history reopens where the reader was, not at the bottom (2026-12-11)', async () => {
  const calls = [];
  const state = { currentSessionId: 'session-a', sessionMessageAccessOrder: new Map(), pendingToolApprovals: new Map(), messagesBySession: new Map() };
  const controller = createSessionLifecycleController({
    state,
    sessionCacheController: { async evictColdSessionCaches() {} },
    thinkingController: { resumeAutoScroll() {} },
    callbacks: {
      setFollowLatest(value) { calls.push(['follow', value]); },
      rememberSessionScroll(id) { calls.push(['remember', id, state.currentSessionId]); return true; },
      armSessionScrollRestore(id) { calls.push(['arm', id]); return id === 'session-b'; },
    },
    jennyShell: { sessions: { async getMessages() { return { data: [], turn_events: [] }; } }, chat: { async getActiveTurnState() { return null; } } },
  });
  await controller.openSession('session-b', { silent: true });
  await controller.openSession('session-c', { silent: true });
  assert.deepEqual(calls, [
    ['remember', 'session-a', 'session-a'], ['arm', 'session-b'], ['follow', false],
    ['remember', 'session-b', 'session-b'], ['arm', 'session-c'], ['follow', true],
  ]);
});
