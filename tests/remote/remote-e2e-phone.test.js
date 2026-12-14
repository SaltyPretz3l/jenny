'use strict';

// The phone's chat room against the real Remote Control server over real loopback sockets (row 229, phone C6 to C8):
// the page's own transport module pairs, reads a snapshot, sends a prompt, receives stream events and answers an
// approval with the digest it was shown.
// new-test-file: the phone page's client driven end to end over real sockets; remote-e2e.test.js drives the server with hand-made requests.

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const { createHttpTransport } = require('../../renderer/remote/remote-transport-http');
const { createRemoteState } = require('../../renderer/remote/remote-state');
const { jt } = require('../../renderer/remote/remote-i18n');
const { createChatRoomView } = require('../../renderer/remote/views/chat-room-view');
const {
  setup, pairingToken, createPhoneNetwork, waitUntil,
} = require('./helpers/remote-e2e-rig');

async function phoneRoom(t, ctx, sessionId) {
  const network = createPhoneNetwork(ctx.port);
  const transport = createHttpTransport({ fetchImpl: network.fetchImpl, EventSourceImpl: network.EventSourceImpl });
  const session = await transport.pair({ token: await pairingToken(ctx), device_label: 'Phone' });
  const dom = new JSDOM('<!doctype html><body><div id="host"></div></body>');
  const doc = dom.window.document;
  const state = createRemoteState({ storage: { getItem: () => null, setItem() {}, removeItem() {} } });
  state.set({ phase: 'ready', session, connection: 'open' });
  const inbox = await transport.command('inbox.list', {});
  state.set({ inbox: inbox.items });
  const bootstrap = await transport.command('remote.bootstrap', {});
  state.set({ bootstrap });
  const nav = { go() {}, back() {}, setHeader() {}, refresh: async () => {} };
  const view = createChatRoomView({ state, transport, nav, jt, env: {} });
  let open = false;
  // The shell's part: keep the waiting list fresh when something changes, and hand every event to the open chat.
  const events = transport.openEvents({
    onEvent: (event) => {
      if (event.type === 'pending_changed') void transport.command('inbox.list', {}).then((answer) => state.set({ inbox: answer.items }));
      view.onEvent(event);
    },
    onState: (value) => { open = value === 'open'; },
  });
  t.after(() => { view.unmount(); events.close(); });
  await waitUntil(() => open, 'the event stream to open');
  const host = doc.getElementById('host');
  view.mount(host, { session_id: sessionId });
  const q = (selector) => host.querySelector(selector);
  await waitUntil(() => q('[data-role="messages"]'), 'the chat room');
  return {
    transport, session, dom, host, q, view, all: (selector) => [...host.querySelectorAll(selector)],
    type(text) {
      const control = q('[data-role="field"] .inv-text-field-control');
      control.value = text;
      control.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    },
  };
}

test('the phone pairs, reads a chat, sends a prompt, streams the reply and answers an approval with the bound digest', async (t) => {
  const ctx = await setup(t);
  const sessionId = await ctx.fixture.createSession('Phone chat');
  ctx.fixture.seedMessages(sessionId, [['user', 'Earlier question'], ['assistant', 'Earlier **answer**']]);
  const phone = await phoneRoom(t, ctx, sessionId);
  assert.equal(phone.session.transport, 'loopback_https');

  // A snapshot, through the real server: the seeded messages, Markdown rendered.
  await waitUntil(() => phone.all('[data-role="msg"]').length === 2, 'the seeded messages');
  assert.equal(phone.q('[data-from="jenny"] strong').textContent, 'answer');

  // A prompt: the real turn adapter starts the stream with the stored settings.
  phone.type('Check the notes');
  phone.q('[data-action="send"]').click();
  await waitUntil(() => ctx.fixture.calls.start.length === 1, 'the turn to start');
  assert.equal(ctx.fixture.calls.start[0].prompt, 'Check the notes');
  await waitUntil(() => phone.q('[data-action="stop"]'), 'the running state');
  await waitUntil(() => phone.all('[data-from="you"]').length === 2, 'the prompt in the transcript');

  // The stream: deltas reach the live reply through the real event stream.
  ctx.fixture.emit(sessionId, { type: 'delta', channel: 'response', content: 'Hel' });
  ctx.fixture.emit(sessionId, { type: 'delta', channel: 'response', content: 'lo' });
  await waitUntil(() => phone.q('[data-role="live"]') && phone.q('[data-role="live"]').textContent === 'Hello', 'the streamed text');

  // An approval: the card appears in the chat with the exact request and its answer carries the bound digest.
  const asked = ctx.fixture.requestApproval(sessionId);
  await waitUntil(() => phone.q('[data-role="cards"] [data-item-key]'), 'the approval card');
  assert.match(phone.q('[data-role="cards"]').textContent, /Write notes\.txt|Use write file|Edit|Write/);
  phone.q('[data-action="allow-once"]').click();
  assert.equal(await asked, true);
  assert.equal(ctx.fixture.calls.approve.length, 1);
  await waitUntil(() => !phone.q('[data-role="cards"] [data-item-key]'), 'the card to go');

  // The end of the turn: the assembled text is replaced by what the PC stored.
  ctx.fixture.backend.sessionStore.appendMessage(sessionId, {
    id: 'asst_final', role: 'assistant', content: 'Hello, **final**.', timestamp: new Date().toISOString(),
  });
  ctx.fixture.settle(sessionId, ctx.fixture.streamOf(sessionId), 'complete');
  await waitUntil(() => !phone.q('[data-role="live"]') && phone.all('[data-from="jenny"]').at(-1).textContent === 'Hello, final.', 'the final reply');
  assert.ok(phone.q('[data-action="mic"]'), 'idle again');
});

test('a phone steers and stops a running turn through the real server and changes to Plan, and the + sheet has no Auto to send', async (t) => {
  const ctx = await setup(t);
  const sessionId = await ctx.fixture.createSession('Steered');
  const phone = await phoneRoom(t, ctx, sessionId);
  phone.type('Begin');
  phone.q('[data-action="send"]').click();
  await waitUntil(() => phone.q('[data-action="stop"]'), 'the running state');

  phone.type('also check the tests');
  phone.q('[data-action="send"]').click();
  await waitUntil(() => ctx.fixture.calls.steerSent.length === 1, 'the steer to reach the sidecar link');
  assert.equal(ctx.fixture.calls.steerSent[0].requestId, ctx.fixture.streamOf(sessionId));
  assert.match(ctx.fixture.calls.steerSent[0].items[0].item_id, /^outbox_remote_[0-9a-f]{24}$/);
  // The server has the steer one step before the phone has its answer; the field clears on the answer.
  await waitUntil(() => phone.q('[data-role="field"] .inv-text-field-control').value === '', 'the accepted steer to clear the field');
  assert.equal(phone.q('[data-role="field"] .inv-text-field-control').value, '', 'an accepted steer clears the field');

  phone.q('[data-action="stop"]').click();
  await waitUntil(() => ctx.fixture.calls.cancel.length === 1, 'the stop to reach the backend');
  await waitUntil(() => phone.q('[data-action="mic"]'), 'the idle field after the turn ended');

  // The + sheet: Plan is a real, allowed change; the sheet has no Auto to send.
  phone.q('[data-action="plus"]').click();
  phone.q('[data-row="mode"]').click();
  assert.equal(phone.q('[data-mode="auto"]'), null);
  phone.q('[data-mode="plan"]').click();
  await waitUntil(() => ctx.fixture.calls.preferences.some((args) => args[1] && args[1].run_mode === 'plan'), 'the mode change');
});

test('v1.1 E2E: live thinking streams into the reasoning drawer and suggest_next_step renders an actionable Next-Step card', async (t) => {
  const ctx = await setup(t);
  const sessionId = await ctx.fixture.createSession('Next step chat');
  const phone = await phoneRoom(t, ctx, sessionId);

  phone.type('Audit the demo');
  phone.q('[data-action="send"]').click();
  await waitUntil(() => ctx.fixture.calls.start.length === 1, 'turn 1 to start');

  // Stream a real reasoning delta through the real forwarder + SSE bus.
  ctx.fixture.emit(sessionId, { type: 'delta', channel: 'reasoning', reasoning: { entriesDelta: [{ text: 'Inspecting CSS layout...' }] } });
  await waitUntil(() => phone.q('[data-action="work-toggle"]') && /Thinking/.test(phone.q('[data-action="work-toggle"]').textContent), 'Thinking phase');
  phone.q('[data-action="work-toggle"]').click();
  await waitUntil(() => phone.q('[data-role="thinking"]') && phone.q('[data-role="thinking"]').textContent.includes('Inspecting CSS layout...'), 'reasoning drawer text');

  // Persist assistant reply + suggest_next_step tool_use/tool_result and settle turn 1.
  const ts = new Date().toISOString();
  ctx.fixture.backend.sessionStore.appendMessage(sessionId, {
    id: 'asst_audit', role: 'assistant', content: 'Audit complete.', timestamp: ts,
  });
  ctx.fixture.backend.sessionStore.appendMessage(sessionId, {
    id: 'tu_ns1',
    role: 'assistant',
    kind: 'tool_use',
    content: '',
    timestamp: ts,
    tool_call: { call_id: 'call_ns_e2e', tool_name: 'suggest_next_step', status: 'completed', summary: 'Next step' },
  });
  ctx.fixture.backend.sessionStore.appendMessage(sessionId, {
    id: 'tr_ns1',
    role: 'tool',
    kind: 'tool_result',
    content: '',
    timestamp: ts,
    tool_result: {
      call_id: 'call_ns_e2e',
      tool_name: 'suggest_next_step',
      is_error: false,
      metadata: {
        result_kind: 'next_step',
        schema_version: 1,
        recap: 'Found 2 CSS spacing issues.',
        question: 'Fix them now?',
        actions: [
          { label: 'Apply CSS fix', message: 'Apply the CSS spacing fixes.' },
          { label: 'Skip for now', message: 'Leave CSS as-is for now.' },
        ],
      },
    },
  });
  ctx.fixture.settle(sessionId, ctx.fixture.streamOf(sessionId), 'complete');

  // Inline Next-Step card appears below Jenny's reply; tapping primary pill triggers turn 2 with action.message.
  await waitUntil(() => phone.q('[data-role="next-step"] [data-action="next-step-action"]'), 'Next-Step card');
  assert.match(phone.q('[data-role="next-step"]').textContent, /Found 2 CSS spacing issues\./);
  phone.q('[data-action="next-step-action"]').click();
  await waitUntil(() => ctx.fixture.calls.start.length === 2, 'turn 2 triggered by Next-Step pill');
  assert.equal(ctx.fixture.calls.start[1].prompt, 'Apply the CSS spacing fixes.');
});
