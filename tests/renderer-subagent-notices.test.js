'use strict';

// Row 257 1E: toasts for a background helper that finished and for a held wake. The control bridge is stubbed
// (slice B owns the events); the toast controller and store are the real ones, so closing a toast really fires
// the store's leave hook the notice pairing relies on.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createToastStore } = require('../renderer/shared/toast-utils');
const { createToastController } = require('../renderer/shell/renderer-toast-utils');
const { createSubagentNotices, finishedText, monitorOpenOn } = require('../renderer/chat/renderer-subagent-notices');

const TOAST_SOURCE = { sessionAction: 'shell.session', composerAction: 'shell.composer', shellAction: 'shell.action', memory: 'shell.memory' };

function mount(t, { monitorOpen = false, monitors = null } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="toastViewport"></div></body>');
  const previous = { window: global.window, document: global.document };
  global.window = dom.window;
  global.document = dom.window.document;
  const toastStore = createToastStore({ maxVisible: 4 });
  const controller = createToastController({
    toastStore, toastActionHandlers: new Map(), constants: { TOAST_SOURCE },
    dom: { toastViewport: dom.window.document.getElementById('toastViewport') },
  });
  const unbind = controller.installToastViewportListeners();
  const unsubscribe = toastStore.subscribe(() => controller.renderToastViewport());
  t.after(() => {
    unsubscribe(); unbind(); toastStore.dismissAll();
    global.window = previous.window; global.document = previous.document;
    dom.window.close();
  });

  const calls = { notified: [], dismissed: [], opened: [], list: [] };
  const listeners = new Set();
  const control = {
    async markNotified(request) { calls.notified.push(request); return { ok: true }; },
    async dismissNotice(request) { calls.dismissed.push(request); return { ok: true }; },
    onChanged(handler) { listeners.add(handler); return () => listeners.delete(handler); },
  };
  const windowRef = {
    jennyShell: { subagentControl: control },
    rendererSubagentHelpers: {
      openRun: (id, options) => { calls.opened.push({ id, ...options }); return true; },
      open: (options) => { calls.list.push(options); return true; },
    },
    ...(monitors ? { rendererSubagentMonitors: monitors } : {}),
  };
  const state = { messagesBySession: new Map([['chat_1', [{ id: 'm' }]]]) };
  const notices = createSubagentNotices({ windowRef, state, ...(monitors ? {} : { isMonitorOpen: () => monitorOpen }), showToastMessage: controller.showToastMessage, dismissToast: controller.dismissToast });
  assert.equal(notices.start(), true);
  const emit = (event) => [...listeners].forEach((handler) => handler(event));
  const nodes = () => [...dom.window.document.querySelectorAll('.inv-toast')];
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  return { dom, calls, emit, nodes, notices, listeners, flush, toastStore };
}

const finished = (extra = {}) => ({ kind: 'helper_finished', sessionId: 'chat_1', helperSessionId: 'h1', attemptId: 'a1', title: 'Read the docs', outcome: 'completed', ...extra });

test('a finished background helper shows one toast with Open, and marks the notice notified', async (t) => {
  const m = mount(t);
  m.emit(finished());
  m.emit(finished()); // a repeated event never toasts twice
  await m.flush();
  assert.equal(m.nodes().length, 1);
  assert.match(m.nodes()[0].textContent, /“Read the docs” finished\./);
  assert.equal(m.nodes()[0].querySelectorAll('[data-toast-action-id="open"]').length, 1);
  assert.deepEqual(m.calls.notified, [{ sessionId: 'chat_1', attemptId: 'a1' }]);
  assert.deepEqual(m.calls.dismissed, []);
});

test('Open shows that helper in the Helpers panel and does not dismiss the notice', async (t) => {
  const m = mount(t);
  m.emit(finished());
  m.nodes()[0].querySelector('[data-toast-action-id="open"]').click();
  await m.flush();
  assert.deepEqual(m.calls.opened, [{ id: '', sessionId: 'chat_1', helperSessionId: 'h1' }]);
  assert.deepEqual(m.calls.dismissed, [], 'a notice that was opened is not dismissed');
  assert.equal(m.nodes().length, 0, 'the toast closes after Open');
});

test('Open shows the Helpers list when the event names no helper', async (t) => {
  const m = mount(t);
  m.emit(finished({ helperSessionId: '', attemptId: 'a9' }));
  m.nodes()[0].querySelector('[data-toast-action-id="open"]').click();
  assert.deepEqual(m.calls.opened, []);
  assert.deepEqual(m.calls.list, [{ sessionId: 'chat_1' }]);
});

test('closing the toast without Open dismisses the notice, once, and never opens anything', async (t) => {
  const m = mount(t);
  m.emit(finished());
  m.nodes()[0].querySelector('[data-toast-dismiss]').click();
  await m.flush();
  assert.deepEqual(m.calls.dismissed, [{ sessionId: 'chat_1', attemptId: 'a1' }]);
  assert.deepEqual(m.calls.opened, []);
  assert.deepEqual(m.calls.list, []);
  assert.deepEqual(m.calls.notified, [{ sessionId: 'chat_1', attemptId: 'a1' }], 'shown then dismissed: both calls');
});

test('no toast while the Helpers monitor is open on that chat, and nothing is marked', async (t) => {
  const m = mount(t, { monitorOpen: true });
  m.emit(finished());
  await m.flush();
  assert.equal(m.nodes().length, 0);
  assert.deepEqual(m.calls.notified, []);
  assert.deepEqual(m.calls.dismissed, []);
});

// Row 257 2C (plan 1E's known limit): a monitor hosted in the IDE dock is not the Helpers panel, but it shows the result too.
test('a dock-hosted monitor on the chat suppresses the toast', async (t) => {
  const monitors = new Map([[0, { isShowing: (sessionId) => sessionId === 'chat_1' }]]);
  const m = mount(t, { monitors });
  m.emit(finished());
  await m.flush();
  assert.equal(m.nodes().length, 0);
  assert.deepEqual(m.calls.notified, [], 'nothing is marked either');
});

test('a monitor open on another chat does not suppress the toast', async (t) => {
  const monitors = new Map([[0, { isShowing: () => false }], [1, {}]]);
  const m = mount(t, { monitors });
  m.emit(finished());
  await m.flush();
  assert.equal(m.nodes().length, 1);
  assert.deepEqual(m.calls.notified, [{ sessionId: 'chat_1', attemptId: 'a1' }]);
});

test('a held wake shows its one toast; every other kind shows nothing', async (t) => {
  const m = mount(t);
  m.emit({ kind: 'wake_held', sessionId: 'chat_1', reason: 'rate_limited', count: 2 });
  m.emit({ kind: 'wake_held', sessionId: 'chat_1', reason: 'rate_limited', count: 3 });
  assert.equal(m.nodes().length, 1, 'one toast for a chat, not one per event');
  assert.match(m.nodes()[0].textContent, /Helpers finished\. Jenny will read their results with your next message\./);
  assert.equal(m.nodes()[0].querySelector('[data-toast-action-id]'), null);
  for (const kind of ['added', 'updated', 'settled', 'removed', 'messages', 'session_cleared', 'project_cleared']) m.emit({ kind, sessionId: 'chat_1', attemptId: 'x' });
  assert.equal(m.nodes().length, 1);
  assert.deepEqual(m.calls.notified, []);
});

test('the outcome picks the words, and a helper title is only ever text', async (t) => {
  assert.equal(finishedText('A', 'failed'), '“A” stopped with an error.');
  assert.equal(finishedText('A', 'cancelled'), '“A” was stopped.');
  assert.equal(finishedText('', 'completed'), '“Helper” finished.');
  assert.equal(finishedText('x\u202e\u0007y', 'completed'), '“x y” finished.', 'control and bidi characters are dropped');
  assert.equal(finishedText('z'.repeat(200), 'completed').length, 80 + '“” finished.'.length);
  const m = mount(t);
  m.emit(finished({ title: '<b>bold</b><img src=x>' }));
  assert.equal(m.nodes()[0].querySelector('b'), null);
  assert.equal(m.nodes()[0].querySelector('img'), null);
});

test('stop() leaves the channel', (t) => {
  const m = mount(t);
  assert.equal(m.listeners.size, 1);
  m.notices.stop();
  assert.equal(m.listeners.size, 0);
});

test('JB-327: deleting the chat closes its toasts; other chats and other clears leave them', async (t) => {
  const m = mount(t);
  m.emit(finished());
  m.emit(finished({ sessionId: 'chat_2', helperSessionId: 'h2', attemptId: 'a2' }));
  m.emit({ kind: 'session_cleared', sessionId: 'chat_1', reason: 'project_changed' });
  assert.equal(m.nodes().length, 2);
  m.emit({ kind: 'session_cleared', sessionId: 'chat_1', reason: 'session_deleted' });
  await m.flush();
  assert.equal(m.nodes().length, 1);
  assert.deepEqual(m.calls.dismissed, [{ sessionId: 'chat_1', attemptId: 'a1' }]);
});

test('JB-328: a Helpers panel hidden behind another view does not swallow the toast', () => {
  const state = { currentSessionId: 'chat_1', ui: { artifactReview: { enabled: true, mode: 'subagents' } } };
  const on = (shown) => monitorOpenOn(state, 'chat_1', { rendererSubagentHelpers: { isShown: () => shown } });
  assert.deepEqual([on(true), on(false)], [true, false]);
});

test('JB-326: the Helpers rail opens a helper by its own session when a pane shows its chat, else that chat\'s list', async () => {
  const { createSubagentRail, openHelperRun } = require('../renderer/features/renderer-subagent-rail');
  const dom = new JSDOM('<!doctype html><body><div id="panel"></div></body>');
  const opened = [];
  const claimed = [];
  const rail = createSubagentRail({
    state: { ui: { artifactReview: { enabled: true, mode: 'subagents' } }, currentSessionId: 'chat_1', panes: { panes: [{ sessionId: 'chat_1' }, { sessionId: 'chat_2' }] }, messagesBySession: new Map() },
    windowRef: dom.window, dom: { artifactReviewPanel: dom.window.document.getElementById('panel') }, getPanelSessionId: () => 'chat_1', getMessages: () => [],
    claimOwner: (id) => claimed.push(id), openHelper: (target) => { opened.push([target.sessionId, target.helperSessionId]); return true; },
  });
  rail.openRun('', { sessionId: 'chat_1', helperSessionId: 'h1' });
  rail.openRun('', { sessionId: 'chat_2', helperSessionId: 'h2' });
  rail.openRun('', { sessionId: 'chat_9', helperSessionId: 'h9' });
  assert.deepEqual(opened, [['chat_1', 'h1'], ['chat_2', 'h2']], 'no pane shows chat_9, so its helper has no monitor to open in');
  assert.deepEqual(claimed.slice(0, 3), ['chat_1', 'chat_2', 'chat_9']);
  let missed = 0;
  dom.window.rendererSubagentMonitors = new Map([[0, { openHelperSession: async (id) => id === 'h1' }]]);
  for (const helperSessionId of ['h1', 'pruned']) assert.equal(openHelperRun({ doc: dom.window.document, panes: [{ sessionId: 'chat_1' }], sessionId: 'chat_1', helperSessionId, onUnavailable: () => { missed += 1; } }), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(missed, 1, 'a helper that cannot be read sends the owner to the list');
  rail.dispose();
  dom.window.close();
});
