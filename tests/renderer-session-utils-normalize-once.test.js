'use strict';

// new-test-file: renderer-session-utils.test.js is at its 600-line cap; this file pins the normalize-once contract of setSessionMessages (Row 236 W2.2).
const test = require('node:test');
const assert = require('node:assert/strict');

const chatMessageUtils = require('../renderer/chat/chat-message-utils');
const { createSessionManager } = require('../renderer/shell/renderer-session-utils');

const SESSION_ID = 'session-normalize-once';

function buildMessages(count) {
  const messages = [];
  for (let index = 0; index < count; index += 1) {
    messages.push({
      id: `message_${index}`,
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `Message ${index}`,
      timestamp: new Date(Date.UTC(2026, 11, 10, 9, 0, index)).toISOString(),
      status: 'complete',
    });
  }
  return messages;
}

function createManager(options = {}) {
  const calls = { normalized: 0 };
  const state = {
    sessions: [{ id: SESSION_ID }],
    messagesBySession: new Map(),
    sessionMessageAccessOrder: new Map(),
    currentSessionId: SESSION_ID,
  };
  const normalizeChatMessage = (message, normalizeOptions) => {
    calls.normalized += 1;
    return chatMessageUtils.normalizeChatMessage(message, normalizeOptions);
  };
  const manager = createSessionManager({
    state,
    freezeNormalizedMessages: options.freeze === true,
    constants: {},
    callbacks: {
      normalizeChatMessage,
      // The list normalizer the app injects, counted through the same single-message path.
      normalizeChatMessages: (messages, listOptions) => (Array.isArray(messages)
        ? messages.map((message, index) => normalizeChatMessage(message, { ...listOptions, fallbackIndex: index }))
        : []),
      getActiveSession: () => state.sessions[0],
    },
  });
  return { calls, state, manager };
}

test('a second commit of the same 1,000 messages normalizes none of them', () => {
  const { calls, state, manager } = createManager();
  manager.setSessionMessages(SESSION_ID, buildMessages(1000));
  assert.equal(calls.normalized, 1000, 'the first commit normalizes every message once');
  const stored = state.messagesBySession.get(SESSION_ID);
  assert.equal(stored.length, 1000);

  calls.normalized = 0;
  manager.setSessionMessages(SESSION_ID, stored);
  assert.equal(calls.normalized, 0, 'an unchanged stored message is not normalized again');
  const second = state.messagesBySession.get(SESSION_ID);
  assert.notEqual(second, stored, 'the commit still stores a new array');
  assert.equal(second.every((message, index) => message === stored[index]), true, 'and keeps the same message objects');
});

test('a changed message is normalized again, its unchanged neighbours are not', () => {
  const { calls, state, manager } = createManager();
  manager.setSessionMessages(SESSION_ID, buildMessages(50));
  const stored = state.messagesBySession.get(SESSION_ID);
  calls.normalized = 0;

  const edited = stored.slice();
  edited[7] = { ...stored[7], content: 'Edited text' };
  edited.push({ id: 'message_new', role: 'user', content: 'Appended', timestamp: '2026-12-10T10:00:00.000Z' });
  manager.setSessionMessages(SESSION_ID, edited);

  assert.equal(calls.normalized, 2, 'only the edited copy and the appended message are normalized');
  const next = state.messagesBySession.get(SESSION_ID);
  assert.equal(next[7].content, 'Edited text');
  assert.equal(next[7].id, 'message_7');
  assert.equal(next[6], stored[6]);
});

test('a message created through createNormalizedMessage is not normalized again on commit', () => {
  const { calls, manager, state } = createManager();
  const created = manager.createNormalizedMessage('user', 'hello', { id: 'user_created' });
  assert.equal(calls.normalized, 1);
  manager.setSessionMessages(SESSION_ID, [created]);
  assert.equal(calls.normalized, 1);
  assert.equal(state.messagesBySession.get(SESSION_ID)[0], created);
});

test('a stored message is frozen when the manager is told to freeze, so an in-place writer fails loudly', () => {
  const { state, manager } = createManager({ freeze: true });
  manager.setSessionMessages(SESSION_ID, buildMessages(3));
  const stored = state.messagesBySession.get(SESSION_ID);
  assert.equal(Object.isFrozen(stored[0]), true);
  assert.throws(() => { stored[0].content = 'changed in place'; }, TypeError);
  // Copy-on-write is the supported way to change a message.
  manager.setSessionMessages(SESSION_ID, [{ ...stored[0], content: 'copied' }, stored[1], stored[2]]);
  assert.equal(state.messagesBySession.get(SESSION_ID)[0].content, 'copied');
});

test('a host that injects only the list normalizer keeps normalizing every message', () => {
  const state = { sessions: [{ id: SESSION_ID }], messagesBySession: new Map(), sessionMessageAccessOrder: new Map() };
  let listCalls = 0;
  const manager = createSessionManager({
    state,
    constants: {},
    callbacks: {
      normalizeChatMessages(messages) { listCalls += 1; return messages.map((message) => ({ ...message })); },
      getActiveSession: () => state.sessions[0],
    },
  });
  manager.setSessionMessages(SESSION_ID, buildMessages(3));
  manager.setSessionMessages(SESSION_ID, state.messagesBySession.get(SESSION_ID));
  assert.equal(listCalls, 2);
});
