'use strict';

// new-test-file: renderer-send-utils.test.js is past its line cap; this file counts the sessions.list() IPC a whole send costs (Row 236 W2.2).
const test = require('node:test');
const assert = require('node:assert/strict');

const { loadRendererTestApp, waitForUi } = require('./helpers/renderer-shell-harness');

// Each send gets its own stream id (the default stub reuses one, and a repeated terminal event is dropped).
function chatOptions() {
  let streams = 0;
  return {
    chat: {
      async startStream(payload, { state }) {
        const sessionId = payload.sessionId || 'session-post-send';
        if (!state.sessions.some((session) => session.id === sessionId)) {
          state.sessions = [{
            id: sessionId,
            title: 'Post send',
            conversation_mode: 'chat',
            preferred_model: 'gpt-test',
            reasoning_effort: 'default',
            interactive_round_count: 0,
            interactive_sequence_state: 'idle',
            pending_question_batch: null,
            updated_at: new Date().toISOString(),
          }, ...state.sessions];
        }
        streams += 1;
        return { sessionId, streamId: `stream-post-send-${streams}` };
      },
    },
  };
}

async function sendAndSettle(window, prompt, streamId) {
  const doc = window.document;
  const input = doc.getElementById('chatInput');
  input.value = prompt;
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  doc.getElementById('sendButton').click();
  await waitForUi(window, 80);
  const sessionId = window.__rendererState.currentSessionId;
  await window.jennyShell.__emitChat({ type: 'done', sessionId, streamId, content: 'Done.' });
  await waitForUi(window, 80);
  return sessionId;
}

function countListCalls(window) {
  const sessions = window.jennyShell.sessions;
  const original = sessions.list.bind(sessions);
  const counter = { calls: 0 };
  sessions.list = async (...args) => {
    counter.calls += 1;
    return original(...args);
  };
  return counter;
}

test('a send in an existing chat costs one sessions.list(), at the end of the turn', async (t) => {
  const { window } = await loadRendererTestApp(t, { shell: chatOptions() });
  const firstSessionId = await sendAndSettle(window, 'First message', 'stream-post-send-1');
  assert.ok(firstSessionId, 'the first send created a chat');
  const counter = countListCalls(window);

  const sessionId = await sendAndSettle(window, 'Second message', 'stream-post-send-2');

  assert.equal(sessionId, firstSessionId, 'the second send stayed in the same chat');
  assert.equal(counter.calls, 1, 'one sessions.list() for the whole send, not one at accept and one at the end');
});

test('the accepted send moves its chat to the top of the list without asking main', async (t) => {
  const { window } = await loadRendererTestApp(t, { shell: chatOptions() });
  const state = window.__rendererState;
  const sessionId = await sendAndSettle(window, 'First message', 'stream-post-send-1');
  const older = '2020-01-01T00:00:00.000Z';
  state.sessions = state.sessions.map((session) => (session.id === sessionId ? { ...session, updated_at: older } : session));
  const counter = countListCalls(window);

  const input = window.document.getElementById('chatInput');
  input.value = 'Second message';
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  window.document.getElementById('sendButton').click();
  await waitForUi(window, 80);

  assert.equal(counter.calls, 0, 'nothing asked main while the turn runs');
  const summary = state.sessions.find((session) => session.id === sessionId);
  assert.ok(Date.parse(summary.updated_at) > Date.parse(older), 'the summary is updated in place');
  assert.equal(summary.optimistic_local === true, false);
});

test('a send that creates its chat still reconciles the optimistic summary with main', async (t) => {
  const { window } = await loadRendererTestApp(t, { shell: chatOptions() });
  const counter = countListCalls(window);
  const input = window.document.getElementById('chatInput');
  input.value = 'Start a chat';
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  window.document.getElementById('sendButton').click();
  await waitForUi(window, 80);

  assert.ok(counter.calls >= 1, 'a chat the renderer has not reconciled yet is listed once accepted');
  const summary = window.__rendererState.sessions.find((session) => session.id === window.__rendererState.currentSessionId);
  assert.ok(summary);
  assert.notEqual(summary.optimistic_local, true);
});
