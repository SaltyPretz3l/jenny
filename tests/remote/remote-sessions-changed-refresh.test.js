'use strict';

// Row 229 R3.5: a paired phone starts a turn, main raises sessions.onChanged with `messageSessionIds`, and every chat
// the window shows (the open one and the second split-view pane's) re-reads its rows. This drives the real binding
// (renderer-session-unread.js bindSessionsChangedSync) into the real refresh callback of
// renderer-app-shell-bindings-controllers.js, with a fake bridge, fake panes and recorded reloads.
// new-test-file: no test drove the sessions.onChanged binding (master plan section 11 debt); the lifecycle tests hold reloadSessionMessages itself.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { bindSessionsChangedSync } = require('../../renderer/shell/renderer-session-unread');

function controllers(t) {
  const dom = new JSDOM('<!doctype html><body></body>');
  const saved = globalThis.window;
  globalThis.window = dom.window;
  const file = require.resolve('../../renderer/app/renderer-app-shell-bindings-controllers');
  delete require.cache[file];
  require(file);
  const loaded = dom.window.rendererAppShellBindingsControllers;
  t.after(() => {
    delete require.cache[file];
    if (saved === undefined) delete globalThis.window; else globalThis.window = saved;
  });
  return { loaded, window: dom.window };
}

// The bridge keeps the callback; the timer is run by hand so a test is not waiting on the sync delay.
function rig(t, { current = 'chat-a', paneSessions = null, reloadAnswer = true, goneTo = '' } = {}) {
  const { loaded, window } = controllers(t);
  const state = { currentSessionId: current, runtimeSendController: { refreshSessionRows: (id, options) => log.queues.push([id, options]) } };
  const log = { summaries: [], sessions: 0, reloads: [], paneRenders: [], header: 0, composer: 0, projects: [], opened: [], queues: [] };
  window.addEventListener('jenny:projects-changed', (event) => log.projects.push(event.detail));
  const panes = paneSessions && {
    getPaneCount: () => paneSessions.length,
    getPaneSessionId: (index) => paneSessions[index] || '',
    renderMessagesForSession: (id) => { log.paneRenders.push(id); return true; },
  };
  const refresh = loaded.createSessionsChangedRefresh({
    state, windowRef: window,
    refreshSummaries: async (id, options) => { log.summaries.push([id, options]); if (goneTo) state.currentSessionId = goneTo; },
    renderSessions: () => { log.sessions += 1; },
    reloadMessages: async (id) => { log.reloads.push(id); return reloadAnswer; },
    getPaneComposition: () => panes || null,
    openSession: (id) => { log.opened.push(id); },
    renderHeader: () => { log.header += 1; },
    renderComposerState: () => { log.composer += 1; },
  });
  let listener = null;
  const timers = [];
  const dispose = bindSessionsChangedSync({
    bridge: { onChanged: (fn) => { listener = fn; return () => { listener = null; }; } },
    refresh,
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: () => {},
  });
  t.after(dispose);
  // One push, then the sync delay elapses and the refresh settles.
  const push = async (event) => {
    listener(event);
    while (timers.length) timers.shift()();
    for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  return { log, push, state, loaded };
}

test('a phone prompt in the open chat re-reads that chat and repaints the header and composer', async (t) => {
  const r = rig(t);
  await r.push({ session_ids: ['chat-a'], messages_changed: true });
  assert.deepEqual(r.log.summaries, [['chat-a', { preserveCurrentSession: true }]]);
  assert.equal(r.log.sessions, 1);
  assert.deepEqual(r.log.reloads, ['chat-a']);
  assert.deepEqual(r.log.paneRenders, [], 'the open chat is repainted by the reload itself');
  assert.equal(r.log.header, 1);
  assert.equal(r.log.composer, 1);
});

test('a phone prompt in the second split-view pane’s chat re-reads it and repaints that pane', async (t) => {
  const r = rig(t, { paneSessions: ['chat-a', 'chat-b'] });
  await r.push({ session_ids: ['chat-b'], messages_changed: true });
  assert.deepEqual(r.log.reloads, ['chat-b']);
  assert.deepEqual(r.log.paneRenders, ['chat-b']);
  assert.equal(r.log.header, 0, 'the open chat did not change, so its header stays');
});

test('both panes’ chats in one push are each re-read; the open one is not painted twice', async (t) => {
  const r = rig(t, { paneSessions: ['chat-a', 'chat-b'] });
  await r.push({ session_ids: ['chat-a', 'chat-b'], messages_changed: true });
  assert.deepEqual([...r.log.reloads].sort(), ['chat-a', 'chat-b']);
  assert.deepEqual(r.log.paneRenders, ['chat-b']);
});

test('a chat in no pane is not read, and a reload that read nothing paints nothing', async (t) => {
  const r = rig(t, { paneSessions: ['chat-a', 'chat-b'] });
  await r.push({ session_ids: ['chat-z'], messages_changed: true });
  assert.deepEqual(r.log.reloads, []);
  assert.deepEqual(r.log.paneRenders, []);
  assert.equal(r.log.sessions, 1, 'the rail is still refreshed');

  const none = rig(t, { paneSessions: ['chat-a', 'chat-b'], reloadAnswer: false });
  await none.push({ session_ids: ['chat-b'], messages_changed: true });
  assert.deepEqual(none.log.reloads, ['chat-b']);
  assert.deepEqual(none.log.paneRenders, []);
});

test('with one pane only the open chat is read; a change that is not about messages reads nothing', async (t) => {
  const single = rig(t, { paneSessions: ['chat-a'] });
  await single.push({ session_ids: ['chat-b'], messages_changed: true });
  assert.deepEqual(single.log.reloads, []);
  const renamed = rig(t, { paneSessions: ['chat-a', 'chat-b'] });
  await renamed.push({ session_ids: ['chat-a', 'chat-b'] });
  assert.deepEqual(renamed.log.reloads, []);
  assert.equal(renamed.log.header, 1);
});

test('projectsChanged raises jenny:projects-changed once for the primary chat', async (t) => {
  const r = rig(t);
  await r.push({ session_ids: ['chat-q'], projects_changed: true });
  assert.deepEqual(r.log.projects, [{ source: 'primary_chat' }]);
  assert.deepEqual(r.log.reloads, []);
  await r.push({ session_ids: ['chat-q'] });
  assert.equal(r.log.projects.length, 1);
});

test('row 277: waiting messages a phone changed are read again for the chats on screen only', async (t) => {
  const { log, push } = rig(t, { paneSessions: ['chat-a', 'chat-b'] });
  await push({ session_ids: ['chat-a', 'chat-z'], queue_changed: true });
  assert.deepEqual(log.queues, [['chat-a', { fresh: true }]]);
  assert.deepEqual(log.opened, []);
  await push({ session_ids: ['chat-a'] });
  assert.equal(log.queues.length, 1, 'a plain change reads no queue');
});

test('row 277: when a phone deleted the chat on screen, the one the list moved on to is opened', async (t) => {
  const { log, push } = rig(t, { goneTo: 'chat-b' });
  await push({ session_ids: ['chat-a'] });
  assert.deepEqual(log.opened, ['chat-b']);
});
