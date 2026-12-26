'use strict';

// Gate F20 (owner option A): a send held behind another chat's approval showed
// only its user bubble for minutes. A quiet line where the reply will appear
// names the chat it waits for and links to it.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { syncAdmissionWaitLine, waitText } = require('../renderer/chat/renderer-admission-wait-line');

function harness(t) {
  const dom = new JSDOM('<div id="chatTimeline"><article class="chat-entry user">Say hello in five words.</article></div>');
  t.after(() => dom.window.close());
  const timeline = dom.window.document.getElementById('chatTimeline');
  const state = {
    sessions: [{ id: 'session_a', title: 'Use the run_command' }, { id: 'session_b', title: 'Hello' }],
    pendingToolApprovals: new Map(),
  };
  const opened = [];
  const sync = (rows) => syncAdmissionWaitLine({ timeline, state, rows, onOpenChat: (id) => opened.push(id) });
  return { dom, timeline, state, opened, sync };
}

const held = (blockingSessionId = 'session_a') => [{ key: 'k1', status: 'pending', wait: { reason: 'model_busy', blockingSessionId } }];

test('a send held by a chat paused on an approval says so after the user bubble, and links to it', (t) => {
  const { timeline, state, opened, sync, dom } = harness(t);
  state.pendingToolApprovals.set('call_1', { callId: 'call_1', sessionId: 'session_a' });
  const line = sync(held());
  assert.equal(timeline.lastElementChild, line);
  assert.equal(line.getAttribute('role'), 'status');
  assert.equal(line.getAttribute('data-turn-activity-kind'), 'waiting');
  assert.equal(line.textContent, 'Waiting for another chat: "Use the run_command" is paused on your approval.');
  const link = line.querySelector('.turn-activity-wait-link');
  link.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  assert.deepEqual(opened, ['session_a']);
});

test('a chat still replying is named without the approval; an unknown chat is not linked', (t) => {
  const { sync } = harness(t);
  assert.equal(sync(held()).textContent, 'Waiting for "Use the run_command" to finish its reply.');
  const unknown = sync(held('session_gone'));
  assert.equal(unknown.textContent, 'Waiting for another chat to finish its reply.');
  assert.equal(unknown.querySelector('.turn-activity-wait-link'), null);
});

test('the line stays one node across renders, moves back to the tail, and goes when the wait ends', (t) => {
  const { timeline, sync, dom } = harness(t);
  const first = sync(held());
  const reply = dom.window.document.createElement('article');
  timeline.appendChild(reply);
  assert.equal(sync(held()), first);
  assert.equal(timeline.lastElementChild, first);
  // Admitted work is no longer pending: no wait, no line.
  assert.equal(sync([{ key: 'k1', status: 'running', wait: null }]), null);
  assert.equal(timeline.querySelector('[data-admission-wait-line]'), null);
});

test('only a wait on another chat shows here: unconfirmed cleanup stays with the strip and its Restart', (t) => {
  const { timeline, sync } = harness(t);
  assert.equal(sync([{ key: 'k1', status: 'pending', wait: { reason: 'cleanup_unconfirmed', blockingSessionId: 'session_a' } }]), null);
  assert.equal(timeline.querySelector('[data-admission-wait-line]'), null);
});

// Owner gate P3: the blocking chat's untitled placeholder ("New Chat") is no
// name at all; quoting it read as a real title. Placeholders read as untitled.
test('a blocking chat still on its placeholder title is not quoted by name', (t) => {
  const { state, sync } = harness(t);
  state.sessions = [{ id: 'session_a', title: 'New Chat' }, { id: 'session_c', title: '  ' }];
  state.pendingToolApprovals.set('call_1', { callId: 'call_1', sessionId: 'session_a' });
  const line = sync(held());
  assert.equal(line.textContent, 'Waiting for another chat that is paused on your approval.');
  assert.equal(line.querySelector('.turn-activity-wait-link'), null);
  assert.equal(waitText(state, 'session_c'), 'Waiting for another chat to finish its reply.');
  state.pendingToolApprovals.clear();
  assert.equal(waitText(state, 'session_a'), 'Waiting for another chat to finish its reply.');
});

test('the queue strip reads the same words', () => {
  const state = { sessions: [{ id: 'session_a', title: 'Draft' }], pendingToolApprovals: new Map([['c', { sessionId: 'session_a' }]]) };
  assert.equal(waitText(state, 'session_a'), 'Waiting for another chat: "Draft" is paused on your approval.');
});

test('Q13: a known blocker gets "Stop it", which stops that chat once; an unknown one has none without a handler', (t) => {
  const { timeline, state, dom } = harness(t);
  const stopped = [];
  const sync = (rows, onStopChat) => syncAdmissionWaitLine({ timeline, state, rows, onOpenChat() {}, onStopChat });
  const line = sync(held(), (id) => stopped.push(id));
  assert.equal(line.textContent, 'Waiting for "Use the run_command" to finish its reply. Stop it');
  const stop = line.querySelector('[data-wait-stop]');
  assert.ok(stop.classList.contains('turn-activity-wait-action'));
  stop.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  stop.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  assert.deepEqual(stopped, ['session_a']);
  assert.equal(stop.disabled, true);
  // An untitled blocker can still be stopped; no blocker id, no Stop.
  assert.ok(sync(held('session_gone'), () => {}).querySelector('[data-wait-stop]'));
  assert.equal(sync(held(''), () => {}).querySelector('[data-wait-stop]'), null);
  assert.equal(sync(held('session_b')).querySelector('[data-wait-stop]'), null);
});

test('row 257 1E: a disabled refusal keeps Stop helper disabled and says why', async (t) => {
  const { timeline, state, dom } = harness(t);
  let answer = { ok: false, reason: 'disabled' };
  const rows = (id) => [{ key: 'k1', status: 'pending',
    wait: { reason: 'model_busy', blockingSessionId: id, blockingHelperTitle: 'Read the modules' } }];
  const sync = (id) => syncAdmissionWaitLine({ timeline, state, rows: rows(id), onOpenChat() {}, onStopChat() {}, onStopHelper: async () => answer });
  const stop = sync('sess_child_1').querySelector('[data-wait-stop="helper"]');
  stop.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stop.disabled, true);
  assert.equal(stop.title, 'Stopping helpers is turned off.');
  assert.equal(stop.getAttribute('aria-description'), 'Stopping helpers is turned off.');
  answer = { ok: false, reason: 'not_found' };
  const other = sync('sess_child_2').querySelector('[data-wait-stop="helper"]');
  other.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(other.disabled, false, 'any other refusal can be tried again');
  assert.equal(other.hasAttribute('aria-description'), false);
});

test('row 257 1D: a hidden helper blocker is named as a helper and stopped as one, never opened as a chat', async (t) => {
  const { timeline, state, dom } = harness(t);
  const stopChat = [];
  const stopHelper = [];
  let answer = { ok: false, reason: 'unavailable' };
  const helperRows = (title) => [{ key: 'k1', status: 'pending',
    wait: { reason: 'model_busy', blockingSessionId: 'sess_child_1', blockingHelperTitle: title } }];
  const sync = (rows) => syncAdmissionWaitLine({ timeline, state, rows, onOpenChat() {},
    onStopChat: (id) => stopChat.push(id), onStopHelper: async (id) => { stopHelper.push(id); return answer; } });
  const line = sync(helperRows('Read the modules'));
  assert.equal(line.textContent, 'Waiting for "Read the modules"\'s current reply step to finish. Stop helper');
  assert.equal(line.querySelector('.turn-activity-wait-link'), null);
  const stop = line.querySelector('[data-wait-stop="helper"]');
  stop.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  assert.equal(stop.disabled, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stop.disabled, false, 'a refused stop can be tried again');
  answer = { ok: true };
  stop.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stop.disabled, true);
  assert.deepEqual(stopHelper, ['sess_child_1', 'sess_child_1']);
  assert.deepEqual(stopChat, [], 'the chat Stop path never runs on a helper');
  assert.equal(sync(helperRows('')).textContent, "Waiting for a helper's current reply step to finish. Stop helper");
  // No helper handler: no Stop at all rather than a chat Stop that cannot reach it.
  const bare = syncAdmissionWaitLine({ timeline, state, rows: helperRows('x'), onStopChat() {} });
  assert.equal(bare.querySelector('[data-wait-stop]'), null);
  assert.equal(waitText(state, 'sess_child_1', 'Read the modules'), 'Waiting for "Read the modules"\'s current reply step to finish.');
});

test('a reader at the end of the chat stays there when the line appears; one reading above is not moved', (t) => {
  for (const [top, expected] of [[580, 640], [200, 200]]) {
    const { timeline, sync } = harness(t);
    const grown = () => (timeline.querySelector('[data-admission-wait-line]') ? 640 : 600);
    Object.defineProperties(timeline, { clientHeight: { value: 20 }, scrollHeight: { get: grown } });
    timeline.scrollTop = top;
    sync(held());
    assert.equal(timeline.scrollTop, expected);
    timeline.scrollTop = 100;
    sync(held());
    assert.equal(timeline.scrollTop, 100, 'only when it first appears');
  }
});
