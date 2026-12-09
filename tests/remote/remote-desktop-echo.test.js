'use strict';

// A phone-started turn tells the open desktop chat to re-read its rows once
// the prompt is stored (row 229 R1.5).

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');

const { createDesktopEcho } = require('../../services/remote/remote-desktop-echo');
const { sessionsChangedPayload } = require('../../services/primary-chat-contract');

function setup() {
  const backend = new EventEmitter();
  const pushed = [];
  backend.emitSessionsChanged = (event) => pushed.push(event);
  const echo = createDesktopEcho({ backendService: backend });
  return { backend, pushed, echo };
}

test('the first event after started announces the chat once, with messages_changed', () => {
  const { backend, pushed, echo } = setup();
  echo.start();
  echo.noteTurn({ sessionId: 'chat_a', streamId: 'st1' });
  backend.emit('chat-stream', { type: 'started', streamId: 'st1', sessionId: 'chat_a' });
  assert.deepEqual(pushed, [], 'the prompt row is not stored yet at started');
  backend.emit('chat-stream', { type: 'delta', streamId: 'st1', sessionId: 'chat_a', content: 'hi' });
  backend.emit('chat-stream', { type: 'delta', streamId: 'st1', sessionId: 'chat_a', content: 'again' });
  backend.emit('chat-stream', { type: 'complete', streamId: 'st1', sessionId: 'chat_a' });
  assert.deepEqual(pushed, [{ session_ids: ['chat_a'], messages_changed: true }]);
  assert.equal(echo.pending(), 0);
});

test('turns the desktop started itself, and other streams, announce nothing', () => {
  const { backend, pushed, echo } = setup();
  echo.start();
  echo.noteTurn({ sessionId: 'chat_a', streamId: 'st1' });
  backend.emit('chat-stream', { type: 'delta', streamId: 'desktop_stream', sessionId: 'chat_a' });
  backend.emit('chat-stream', { type: 'delta', streamId: 'other', sessionId: 'chat_b' });
  backend.emit('chat-stream', null);
  backend.emit('chat-stream', 'x');
  assert.deepEqual(pushed, []);
  assert.equal(echo.pending(), 1);
});

test('a send that returned no stream id is matched by its chat', () => {
  const { backend, pushed, echo } = setup();
  echo.start();
  echo.noteTurn({ sessionId: 'chat_a', streamId: '' });
  backend.emit('chat-stream', { type: 'started', streamId: 'st9', sessionId: 'chat_a' });
  backend.emit('chat-stream', { type: 'tool_use', streamId: 'st9', sessionId: 'chat_a' });
  backend.emit('chat-stream', { type: 'delta', streamId: 'st9', sessionId: 'chat_a' });
  assert.deepEqual(pushed, [{ session_ids: ['chat_a'], messages_changed: true }]);
});

test('nothing is tracked before start or after stop, the table is bounded, and a failing push is swallowed', () => {
  const { backend, pushed, echo } = setup();
  echo.noteTurn({ sessionId: 'chat_a', streamId: 'st1' });
  assert.equal(echo.pending(), 0);
  echo.start();
  echo.start();
  assert.equal(backend.listenerCount('chat-stream'), 1);
  for (let i = 0; i < 100; i += 1) echo.noteTurn({ sessionId: `chat_${i}`, streamId: `st_${i}` });
  for (let i = 0; i < 100; i += 1) echo.noteTurn({ sessionId: `late_${i}` });
  echo.noteTurn({});
  echo.noteTurn({ sessionId: 7, streamId: 'x' });
  assert.equal(echo.pending(), 64);
  backend.emitSessionsChanged = () => { throw new Error('window gone'); };
  assert.equal(backend.emit('chat-stream', { type: 'delta', streamId: 'st_99', sessionId: 'chat_99' }), true);
  assert.equal(echo.pending(), 63);
  echo.stop();
  assert.equal(backend.listenerCount('chat-stream'), 0);
  assert.equal(echo.pending(), 0);
  assert.deepEqual(pushed, []);
  assert.throws(() => createDesktopEcho({}), TypeError);
});

test('the desktop push carries messages_changed only when asked', () => {
  assert.deepEqual(sessionsChangedPayload({ session_ids: ['a'], messages_changed: true }),
    { session_ids: ['a'], reason: 'primary_chat_manage', messages_changed: true });
  assert.deepEqual(sessionsChangedPayload({ session_ids: ['a'] }), { session_ids: ['a'], reason: 'primary_chat_manage' });
  assert.deepEqual(sessionsChangedPayload({ session_ids: ['a'], messages_changed: 'yes', projects_changed: true }),
    { session_ids: ['a'], reason: 'primary_chat_manage', projects_changed: true });
  assert.equal(sessionsChangedPayload({ session_ids: [], messages_changed: true }), null);
});
