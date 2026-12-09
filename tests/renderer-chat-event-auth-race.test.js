'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const asyncFence = require('../renderer/shared/async-fence');

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function createMapState() {
  return {
    auth: { authenticated: false },
    backendReadyLoadHandled: false,
    sessions: [],
    currentSessionId: '',
    messagesBySession: new Map(),
    turnEventsBySession: new Map(),
    sessionMessageAccessOrder: new Map(),
    pendingStreams: new Map(),
    streamThinkingStatusByStream: new Map(),
    toolCallsByStream: new Map(),
    pendingToolApprovals: new Map(),
    queuedSendBySession: new Map(),
    sendOutboxBySession: new Map(),
    interactiveDraftsBySession: new Map(),
    ui: {
      activeView: 'chat',
      chatSendLifecycleBySession: new Map(),
      chatSendFailuresBySession: new Map(),
      interactiveRecapExpandedBySession: new Map(),
    },
    memoryManager: {
      memories: [], draftsById: new Map(), pendingActionById: new Map(),
    },
  };
}

function buildHarness(t) {
  const dom = new JSDOM('<!doctype html><body></body>');
  const listeners = {};
  const noopSubscription = () => () => {};
  dom.window.jennyShell = {
    system: { onStats: noopSubscription },
    diagnostics: { logs: { onEntry: noopSubscription } },
    backend: { onStatus(listener) { listeners.backend = listener; return () => {}; } },
    auth: {
      getState: async () => ({ authenticated: true }),
      onState(listener) { listeners.auth = listener; return () => {}; },
    },
  };
  const bindingStub = {
    createTranscriptEventBindings: () => ({ bindTranscriptEvents() {}, dispose() {} }),
    createSettingsEventBindings: () => ({ bindSettingsEvents() {} }),
    bindComposerContextMenu() {},
    bindInteractiveComposerEvents() {},
  };
  const context = {
    console,
    AbortController: dom.window.AbortController,
    document: dom.window.document,
    window: dom.window,
    rendererAsyncFence: asyncFence,
    rendererChatEventTranscriptBindings: bindingStub,
    rendererChatEventSettingsBindings: bindingStub,
    rendererChatEventInteractiveBindings: bindingStub,
    rendererChatBackendRecoveryUtils: { recoverInflightSendsForUnusableBackend() {} },
    rendererRenderPipelineThreadStateUtils: { clearThreadBranchCollapseState() {} },
    rendererEnterKeydownUtils: require('../renderer/chat/renderer-enter-keydown-utils'),
    rendererChatCtrlWheelGate: require('../renderer/chat/renderer-chat-ctrl-wheel-gate'),
  };
  context.globalThis = context;
  context.rendererChatWayfinderUtils = require('../renderer/chat/renderer-chat-wayfinder-utils');
  // renderer-chat-event-utils.js resolves its split siblings from the same browser-shaped context.
  for (const sibling of ['renderer-chat-tool-row-toggles.js', 'renderer-chat-shell-subscriptions.js']) {
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'renderer', 'chat', sibling), 'utf8'), context);
  }
  const source = fs.readFileSync(
    path.join(__dirname, '..', 'renderer/chat/renderer-chat-event-utils.js'),
    'utf8'
  );
  vm.runInNewContext(source, context, { filename: 'renderer-chat-event-utils.js' });

  const load = deferred();
  const calls = { snapshots: 0, memories: 0, renders: 0, toolInventory: 0, sessions: 0 };
  const element = dom.window.document.createElement('div');
  const callbackDefaults = new Proxy({
    setActivityChangeListener() {},
    loadSessions: () => { calls.sessions += 1; return load.promise; },
    refreshSnapshots: async () => { calls.snapshots += 1; },
    refreshApprovedMemories: async () => { calls.memories += 1; },
    refreshComposerToolToggles: async () => { calls.toolInventory += 1; },
    renderAll: () => { calls.renders += 1; },
  }, {
    get(target, property) {
      if (property in target) return target[property];
      return () => {};
    },
  });
  const state = createMapState();
  const controller = context.rendererChatEventUtils.createChatEventBindings({
    state,
    constants: {
      TOAST_SOURCE: { memory: 'memory', chatStream: 'chat' },
      ACTIVITY_SCOPE: {},
    },
    dom: new Proxy({}, { get: () => element }),
    callbacks: callbackDefaults,
    controllers: {
      thinkingController: { prune() {}, resumeAutoScroll() {} },
      toastActionHandlers: new Map(),
      timelineVirtualizer: null,
      chatScrollCoordinator: { attach: () => () => {} },
      messageEditController: null,
      messageBranchController: null,
      selectionController: null,
      bulkActionsController: null,
      unreadOrientationController: null,
    },
  });
  controller.bind();
  t.after(() => controller.dispose());
  return { calls, controller, listeners, load, state };
}

test('a later logout invalidates an older authenticated refresh', async (t) => {
  const harness = buildHarness(t);
  const loginRefresh = harness.listeners.auth({ authenticated: true });
  await Promise.resolve();

  await harness.listeners.auth({ authenticated: false });
  assert.equal(harness.calls.renders, 1, 'logout renders the cleared state once');
  harness.load.resolve();
  await loginRefresh;

  assert.equal(harness.calls.snapshots, 0);
  assert.equal(harness.calls.memories, 0);
  assert.equal(harness.calls.renders, 1);
  assert.equal(harness.state.auth.authenticated, false);
});

test('dispose invalidates an authenticated refresh that is still awaiting sessions', async (t) => {
  const harness = buildHarness(t);
  const loginRefresh = harness.listeners.auth({ authenticated: true });
  await Promise.resolve();

  harness.controller.dispose();
  harness.load.resolve();
  await loginRefresh;

  assert.equal(harness.calls.snapshots, 0);
  assert.equal(harness.calls.memories, 0);
  assert.equal(harness.calls.renders, 0);
});

// Live re-check 2026-09-27: after an app restart the composer's Tools row was
// missing in both panes. The row is built from tools.list, whose composer
// categories (web, terminal, Python, files) come from the sidecar's
// tools_status; the only boot read ran before the sidecar was ready, so it saw
// no category and the row stayed empty until a features change. Every ready
// status (boot, and each re-initialize after a workspace-root switch) must
// re-read the tool inventory.
test('a ready backend status re-reads the composer tool inventory', async (t) => {
  const harness = buildHarness(t);

  await harness.listeners.backend({ phase: 'sidecar_spawned' });
  await harness.listeners.backend({ phase: 'model_loading' });
  assert.equal(harness.calls.toolInventory, 0, 'no tool inventory exists before ready');

  const ready = harness.listeners.backend({ phase: 'ready' });
  assert.equal(harness.calls.toolInventory, 1, 'ready re-reads the inventory without waiting on sessions');
  harness.load.resolve();
  await ready;

  await harness.listeners.backend({ phase: 'ready' });
  assert.equal(harness.calls.toolInventory, 2, 'a later ready (re-initialize) reads it again');
});

// Startup review 2026-11-29 (C1): a second ready status that arrived while the
// first was still loading sessions superseded it before refreshSnapshots() and
// then skipped the load itself on the dedupe guard, so status and the model
// list stayed empty until an unrelated refresh.
test('a second ready status during the session load still refreshes the snapshots once', async (t) => {
  const harness = buildHarness(t);

  const first = harness.listeners.backend({ phase: 'ready' });
  await new Promise(setImmediate);
  const second = harness.listeners.backend({ phase: 'ready' });
  await new Promise(setImmediate);
  harness.load.resolve();
  await Promise.all([first, second]);

  assert.equal(harness.calls.snapshots, 1, 'the load the first ready began runs to its snapshot refresh');
  assert.equal(harness.calls.memories, 1, 'only the current ready carries on past the load');
  assert.equal(harness.calls.renders, 1);
});

test('a status that leaves ready during the session load drops the rest of that load', async (t) => {
  const harness = buildHarness(t);

  const first = harness.listeners.backend({ phase: 'ready' });
  await new Promise(setImmediate);
  await harness.listeners.backend({ phase: 'retrying' });
  harness.load.resolve();
  await first;

  assert.equal(harness.calls.snapshots, 0);
  assert.equal(harness.state.backendReadyLoadHandled, false, 'the next ready loads again');
});

// P3/D7: a model switch (or a settings refresh, or an unload) is not a new boot:
// the session list and the approved memories did not change, so a ready push
// stamped with a non-boot transition_kind must not reload them once they are loaded.
for (const kind of ['model_change', 'config_refresh', 'unload', '']) {
  test(`a ${kind || 'kindless'} ready push after the boot one skips the session and memory reload`, async (t) => {
    const harness = buildHarness(t);
    harness.load.resolve();
    await harness.listeners.backend({ phase: 'ready', transition_kind: 'boot' });
    await harness.listeners.backend(kind ? { phase: 'ready', transition_kind: kind } : { phase: 'ready' });
    assert.equal(harness.calls.sessions, 1, 'only the boot ready loaded the sessions');
    assert.equal(harness.calls.memories, 1, 'only the boot ready loaded the memories');
    assert.equal(harness.calls.renders, 2, 'the status still renders');
  });
}

// The boot ready can be replaced by a model change before it is pushed: the first ready loads the
// lists whatever its kind.
test('a model_change ready push that is the first ready loads sessions and memories', async (t) => {
  const harness = buildHarness(t);
  harness.load.resolve();
  await harness.listeners.backend({ phase: 'ready', transition_kind: 'model_change' });
  assert.equal(harness.calls.sessions, 1);
  assert.equal(harness.calls.memories, 1);
});

for (const payload of [
  { phase: 'ready', transition_kind: 'boot' },
  { phase: 'ready', transition_kind: 'reconnect' },
  { phase: 'ready' },
]) {
  test(`a ready push (${payload.transition_kind || 'no transition_kind'}) reloads sessions and memories`, async (t) => {
    const harness = buildHarness(t);
    harness.load.resolve();
    await harness.listeners.backend(payload);
    assert.equal(harness.calls.sessions, 1);
    assert.equal(harness.calls.snapshots, 1);
    assert.equal(harness.calls.memories, 1);
  });
}
