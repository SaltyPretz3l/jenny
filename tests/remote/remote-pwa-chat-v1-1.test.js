'use strict';

// The phone's chat room v1.1 upgrades (row 229): inline Next-Step cards, read-only desktop proposal previews,
// settled-block Markdown streaming + live thinking, Quick Steer chips + Stop-to-Steer swap, the Changes button,
// photo thumbnails + lightbox, voice duration pills and code Copy; and row 277's message box, header and greeting.
// new-test-file: covers new renderer modules views/chat-cards.js and views/chat-messages.js and keeps remote-pwa-chat.test.js under 600 lines.

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const { createRemoteState } = require('../../renderer/remote/remote-state');
const { jt } = require('../../renderer/remote/remote-i18n');
const { createChatRoomView } = require('../../renderer/remote/views/chat-room-view');

const SESSION = 'sess_one';
const ROW = { session_id: SESSION, title: 'Tax notes', run_mode: 'ask', model: 'mock-v1', is_running: false, waiting_count: 0 };

const settle = () => new Promise((resolve) => { setTimeout(resolve, 5); });
const msg = (id, role, text, extra = {}) => ({ message_id: id, role, created_at: '2026-12-09T10:00:00Z', text, ...extra });
const toolRow = (id, callId, name, status, summary, diff) => msg(id, 'assistant', '', { tool_calls: [{ call_id: callId, tool_name: name, status, summary, ...(diff ? { diff } : {}) }] });

function snapshot(overrides = {}) {
  return {
    boot_epoch: 'b1',
    cursor: 1,
    session: { ...ROW },
    messages: [msg('m1', 'user', 'Fix the rounding.'), msg('m2', 'assistant', 'Done.')],
    has_more: false,
    active_turn: null,
    pending: { approvals: [], questions: [], parked: [] },
    preferences: { model: 'mock-v1', run_mode: 'ask', plan_mode: false },
    ...overrides,
  };
}

const running = (extra = {}) => snapshot({
  active_turn: { stream_id: 'st1', turn_id: 't1', state: 'streaming', started_at: '' },
  work: { work_id: 'work_1', revision: 7, state: 'running' },
  messages: [msg('m1', 'user', 'Fix the rounding.')],
  ...extra,
});

function rig({ snap = snapshot(), handlers = {}, env = { deltaRenderMs: 0 } } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="host"></div></body>');
  const doc = dom.window.document;
  const state = createRemoteState({ storage: { getItem: () => null, setItem() {}, removeItem() {} } });
  state.set({
    phase: 'ready',
    session: { transport: 'loopback_https', capabilities: {} },
    bootstrap: { models: [{ id: 'mock-v1', label: 'Mock one', available: true }] },
    sessions: [ROW],
    inbox: [],
    connection: 'open',
  });
  const world = { snap, calls: [] };
  const transport = {
    async command(operation, params) {
      world.calls.push({ operation, params });
      if (handlers[operation]) return handlers[operation](params, world);
      if (operation === 'sessions.snapshot') return JSON.parse(JSON.stringify(world.snap));
      if (operation === 'chat.send') return { stream_id: 'st1', turn_id: 't1', session_id: SESSION };
      return {};
    },
    async upload() { return { asset_id: `rasset_${'a'.repeat(20)}`, kind: 'image', name: 'x.png', size: 1 }; },
  };
  const headers = [];
  const navCalls = [];
  const nav = { go: (...args) => navCalls.push(args), back() {}, setHeader: (h) => headers.push(h), refresh: async () => {} };
  const host = doc.getElementById('host');
  const view = createChatRoomView({ state, transport, nav, jt, env });
  const q = (selector) => host.querySelector(selector);
  const all = (selector) => [...host.querySelectorAll(selector)];
  const type = (text) => {
    const control = q('[data-role="field"] .inv-text-field-control');
    control.value = text;
    control.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    return control;
  };
  const event = (kind, data = {}, sessionId = SESSION) => view.onEvent({ type: kind, session_id: sessionId, data: { event_type: kind, session_id: sessionId, ...data } });
  return {
    dom, doc, state, world, host, view, headers, navCalls, q, all, type, event,
    ops: () => world.calls.filter((call) => call.operation !== 'sessions.snapshot').map((call) => [call.operation, call.params]),
    async mount() { view.mount(host, { session_id: SESSION }); await settle(); return this; },
  };
}

test('v1.1: inline Next-Step card sends chat.send on tap, shows receipt, rolls back on error, and read-only proposals stay non-actionable', async () => {
  const nextStep = {
    call_id: 'call_ns1',
    recap: 'Reviewed both HTML demos.',
    question: 'What next?',
    actions: [
      { id: 'fix', label: 'Fix CSS tokens', message: 'Please fix the CSS tokens.' },
      { id: 'summary', label: 'Write a summary', message: 'Summarize the findings.' },
    ],
    state: 'live',
    picked: -1,
  };
  const snapWithNs = snapshot({
    messages: [
      msg('m1', 'user', 'Check the demos'),
      msg('m2', 'assistant', 'Done checking.'),
      { ...toolRow('t_ns', 'call_ns1', 'suggest_next_step', 'completed', 'Next step'), next_step: nextStep },
    ],
    proposals: [
      { kind: 'git', decision_state: 'pending', title: 'Commit changes', detail: '3 files staged' },
      { kind: 'session', decision_state: 'accepted', title: 'Old completed session', detail: 'already ran' },
      { kind: 'session', decision_state: 'expired', title: 'Expired session', detail: 'too old' },
    ],
  });
  const r = await rig({ snap: snapWithNs }).mount();
  const card = r.q('[data-role="next-step"]');
  assert.ok(card);
  assert.equal(card.getAttribute('data-state'), 'live');
  const btns = r.all('[data-action="next-step-action"]');
  assert.equal(btns.length, 2);
  assert.equal(btns[0].textContent, 'Fix CSS tokens');

  // Only live pending proposals render (settled/expired ones stay hidden), with zero action buttons.
  const proposals = r.all('[data-role="proposal-preview"]');
  assert.equal(proposals.length, 1);
  assert.match(proposals[0].textContent, /Commit changes/);
  assert.match(proposals[0].textContent, /Open on desktop/);
  assert.equal(proposals[0].querySelectorAll('button').length, 0);

  // Clicking a Next-Step pill dispatches chat.send and shows the receipt.
  btns[0].click();
  await settle();
  assert.deepEqual(r.ops().at(-1), ['chat.send', { session_id: SESSION, text: 'Please fix the CSS tokens.' }]);

  // Failure rolls back the optimistic picked state back to live buttons.
  const failRig = await rig({
    snap: snapWithNs,
    handlers: { 'chat.send': () => { const e = new Error('fail'); e.reason = 'network'; throw e; } },
  }).mount();
  failRig.q('[data-action="next-step-action"]').click();
  await settle();
  assert.equal(failRig.q('[data-role="next-step"]').getAttribute('data-state'), 'live');
  assert.equal(failRig.all('[data-action="next-step-action"]').length, 2);
});

test('v1.1: settled Markdown blocks stay frozen during streaming, thinking streams into the sheet, and keyed messages survive completion', async () => {
  const r = await rig({ snap: running() }).mount();
  const userMsgBefore = r.q('[data-msg-id="m1"]');
  const workSlotBefore = r.q('[data-role="work-slot"]');
  const cardsSlotBefore = r.q('[data-role="cards"]');

  // Stream thinking delta first and verify the sheet shows it live.
  r.event('delta', { stream_id: 'st1', channel: 'thinking', text: 'Checking rounding edge cases...' });
  assert.match(r.q('[data-action="work-toggle"]').textContent, /Thinking/);
  r.q('[data-action="work-toggle"]').click();
  assert.equal(r.q('[data-role="thinking"]').textContent, 'Checking rounding edge cases...');

  // Stream two paragraphs separated by a blank line -> first paragraph freezes in settled host.
  r.event('delta', { stream_id: 'st1', channel: 'text', text: 'First settled paragraph.\n\nSecond ' });
  const settledNode = r.q('[data-role="live-settled"] > *');
  assert.ok(settledNode);
  assert.equal(settledNode.textContent, 'First settled paragraph.');

  // Subsequent delta updates only tail; settled paragraph & sibling containers keep node identity.
  r.event('delta', { stream_id: 'st1', channel: 'text', text: 'streaming tail.' });
  assert.equal(r.q('[data-role="live-settled"] > *'), settledNode, 'settled block DOM node is preserved');
  assert.equal(r.q('[data-role="work-slot"]'), workSlotBefore);
  assert.equal(r.q('[data-role="cards"]'), cardsSlotBefore);
  assert.equal(r.q('[data-role="live-tail"]').textContent, 'Second streaming tail.');

  // On turn_finished, earlier message node m1 is preserved via keyed reconciliation.
  r.world.snap = snapshot({ messages: [msg('m1', 'user', 'Fix the rounding.'), msg('m2', 'assistant', 'First settled paragraph.\n\nSecond streaming tail.')] });
  r.event('turn_finished', { stream_id: 'st1', outcome: 'complete' });
  await settle();
  assert.equal(r.q('[data-msg-id="m1"]'), userMsgBefore, 'unchanged message DOM node is reused');
  assert.ok(r.q('[data-action="copy-reply"]'), 'latest assistant reply shows quiet Copy reply action');
});

test('v1.1: empty Send is disabled, Quick Steer chips send chat.steer, and Stop swaps to Steer while typing', async () => {
  const idle = await rig().mount();
  assert.equal(idle.q('[data-action="send"]').disabled, true);
  assert.equal(idle.all('[data-action="quick-steer"]').length, 0);
  idle.type('Hello');
  assert.equal(idle.q('[data-action="send"]').disabled, false);

  const r = await rig({ snap: running() }).mount();
  const chips = r.all('[data-action="quick-steer"]');
  assert.equal(chips.length, 3);
  assert.equal(r.q('[data-action="stop"]').hidden, false);
  assert.equal(r.q('[data-action="send"]').hidden, true);

  // Typing swaps Stop hidden -> Send (Steer) visible.
  r.type('Focus on tests');
  assert.equal(r.q('[data-action="stop"]').hidden, true);
  assert.equal(r.q('[data-action="send"]').hidden, false);
  r.type('');
  assert.equal(r.q('[data-action="stop"]').hidden, false);
  assert.equal(r.q('[data-action="send"]').hidden, true);

  // Tapping a Quick Steer chip sends chat.steer immediately.
  chips[0].click();
  await settle();
  assert.deepEqual(r.ops().at(-1), ['chat.steer', { session_id: SESSION, text: chips[0].textContent }]);
});

test('v1.1: the Changes button opens the files screen with the chat\'s own edits', async () => {
  const diff = { path_label: 'src/math.js', unified: '--- a\n+++ b\n@@ -1 +1 @@\n-oldLine()\n+newLine()', added: 1, removed: 1, truncated: false };
  const own = [{ path_label: 'src/math.js', added: 1, removed: 1, edits: 2, diff }];
  const r = await rig({ snap: snapshot({ session_changes: own }) }).mount();
  const head = r.headers.at(-1);
  assert.ok(head.trailing, 'Changes button provided to header');
  // The switch is not known to be on, so the number is the chat's own.
  assert.equal(head.trailing.getAttribute('aria-label'), 'Changes, 1 file');
  assert.equal(head.trailing.querySelector('.rp-count').textContent, '1');
  head.trailing.click();
  assert.deepEqual(r.navCalls, [['files', {
    session_id: SESSION, tab: 'changes', name: '', own, backTo: { route: 'chat', params: { session_id: SESSION } },
  }]]);
  assert.equal(r.q('[data-role="sheet"]'), null);
});

test('row 277: the header names the project and nothing else', async () => {
  const general = await rig().mount();
  assert.equal(general.headers.at(-1).sub, '');
  assert.equal(general.headers.at(-1).onSub, undefined);
  const r = rig({ snap: snapshot({ session: { ...ROW, project_id: 'p1' } }) });
  r.state.set({ bootstrap: { models: [], projects: [{ project_id: 'p1', name: 'Bike shop site' }] } });
  await r.mount();
  assert.equal(r.headers.at(-1).sub, 'Bike shop site');
});

test('row 277: the message box holds the field and its tools, with the model and the mode one tap away', async () => {
  const r = await rig().mount();
  const box = r.q('[data-role="field"]');
  assert.ok(box.querySelector('textarea'));
  assert.deepEqual(
    [...box.querySelectorAll('button')].filter((node) => !node.hidden).map((node) => node.getAttribute('data-action')),
    ['plus', 'model', 'mode', 'mic', 'send'],
  );
  const model = box.querySelector('[data-action="model"]');
  const mode = box.querySelector('[data-action="mode"]');
  assert.equal(model.textContent, 'Mock one');
  assert.equal(model.getAttribute('aria-label'), 'Model: Mock one');
  assert.equal(mode.textContent, '', 'Ask is not said on screen');
  assert.equal(mode.getAttribute('aria-label'), 'Mode: Ask');

  mode.click();
  assert.equal(r.q('[data-mode="ask"]').getAttribute('aria-pressed'), 'true');
  r.q('[data-mode="plan"]').click();
  await settle();
  assert.deepEqual(r.ops().at(-1), ['sessions.preferences', { session_id: SESSION, run_mode: 'plan' }]);
  assert.equal(box.querySelector('[data-action="mode"]'), mode);
  assert.equal(mode.textContent, 'Plan');
  assert.equal(mode.getAttribute('aria-label'), 'Mode: Plan');

  model.click();
  assert.equal(r.q('[data-model="mock-v1"]').getAttribute('aria-pressed'), 'true');
  r.q('[data-model=""]').click();
  await settle();
  assert.equal(model.textContent, 'Default');

  r.state.set({ connection: 'reconnecting' });
  assert.equal(model.disabled, true);
  assert.equal(mode.disabled, true);
});

test('row 277: an empty chat greets by the phone\'s clock, until something is sent', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const hours = [[5, 'Good morning'], [11, 'Good morning'], [12, 'Good afternoon'], [17, 'Good afternoon'], [18, 'Good evening'], [4, 'Good evening']];
  for (const [hour, greeting] of hours) {
    t.mock.timers.setTime(new Date(2026, 11, 24, hour).getTime());
    const r = await rig({ snap: snapshot({ messages: [] }) }).mount();
    const hello = r.q('[data-role="hello"]');
    assert.equal(hello.querySelector('h2').textContent, greeting, `at ${hour}`);
    assert.equal(hello.querySelector('p').textContent, 'What should we work on?');
    assert.ok(hello.querySelector('img.rp-jenny--big'));
    assert.equal(r.q('[data-role="field"] textarea').placeholder, 'Ask anything, or start a job');
    r.view.unmount();
  }
  const r = await rig({ snap: snapshot({ messages: [] }), handlers: { 'chat.send': () => new Promise(() => {}) } }).mount();
  r.type('Hello');
  r.q('[data-action="send"]').click();
  assert.equal(r.q('[data-role="hello"]'), null, 'it goes the moment something is sent');
  assert.notEqual(r.q('[data-role="field"] textarea').placeholder, 'Ask anything, or start a job');
  for (const snap of [snapshot(), running({ messages: [] })]) {
    const busy = await rig({ snap }).mount();
    assert.equal(busy.q('[data-role="hello"]'), null);
    busy.view.unmount();
  }
});

test('v1.1: photo thumbnails open lightbox, voice pills show duration, and fenced code blocks expose Copy button', async () => {
  const r = await rig({
    snap: snapshot({
      messages: [
        msg('m1', 'user', 'See screenshot', {
          attachments: [
            { kind: 'image', name: 'bug.png', attachment_id: 'att_img_1' },
            { kind: 'audio', name: 'voice.wav', duration_ms: 12000 },
          ],
        }),
        msg('m2', 'assistant', '```js\nconst x = 1;\n```'),
      ],
    }),
  }).mount();
  const thumb = r.q('img[data-remote-thumb="1"]');
  assert.ok(thumb);
  assert.match(thumb.getAttribute('src'), /\/api\/remote\/v1\/sessions\/sess_one\/assets\/att_img_1$/);
  r.q('[data-action="open-photo"]').click();
  assert.ok(r.q('[data-role="lightbox"]'));
  r.q('[data-action="close-lightbox"]').click();
  assert.equal(r.q('[data-role="lightbox"]'), null);

  const voicePill = r.q('[data-role="voice-pill"]');
  assert.ok(voicePill);
  assert.match(voicePill.textContent, /0:12/);

  const codeWrap = r.q('.rp-codewrap');
  assert.ok(codeWrap);
  assert.match(codeWrap.querySelector('.rp-codehead').textContent, /js/);
  assert.ok(codeWrap.querySelector('[data-action="copy-code"]'));
});

test('v1.1: inline approval card visibly explains why Allow once is disabled when can_allow is false', async () => {
  const dom = new JSDOM('<!doctype html><body><div id="host"></div></body>');
  const doc = dom.window.document;
  const state = createRemoteState({ storage: { getItem: () => null, setItem() {}, removeItem() {} } });
  const item = {
    kind: 'approval',
    session_id: SESSION,
    session_title: 'Jenny',
    approval_id: 'ap_desk',
    stream_id: 'st1',
    call_id: 'c1',
    decision_revision: 'dec_abcdefghijklmnopqrst',
    input_digest: 'ab'.repeat(32),
    tool_name: 'session_message',
    summary: 'Send message to chat',
    is_plan: false,
    can_allow: false,
    diff: null,
  };
  state.set({
    phase: 'ready',
    session: { transport: 'loopback_https', capabilities: {} },
    bootstrap: { models: [] },
    sessions: [ROW],
    inbox: [item],
    connection: 'open',
  });
  const host = doc.getElementById('host');
  const view = createChatRoomView({
    state,
    transport: { async command() { return snapshot(); } },
    nav: { go() {}, back() {}, setHeader() {}, refresh: async () => {} },
    jt,
    env: { deltaRenderMs: 0 },
  });
  view.mount(host, { session_id: SESSION });
  await settle();
  assert.equal(host.querySelector('[data-action="allow-once"]').disabled, true);
  assert.equal(host.querySelector('[data-action="deny"]').disabled, false);
  assert.match(host.querySelector('[data-role="allow-on-pc"]').textContent, /only be allowed on your PC/i);
  view.unmount();
});

test('the box shows the model without how it was packed, unless two differ only in that', async () => {
  const name = 'muse-glimmer-1.5-30b-ud-q4_k_xl';
  const r = rig({ snap: snapshot({ preferences: { model: name, run_mode: 'ask' } }) });
  r.state.set({ bootstrap: { models: [{ id: name, label: name }, { id: 'qwq-32b', label: 'qwq-32b' }] } });
  await r.mount();
  const model = r.q('[data-action="model"]');
  assert.equal(model.textContent, 'muse-glimmer-1.5-30b');
  assert.equal(model.getAttribute('aria-label'), `Model: ${name}`);
  r.state.set({ bootstrap: { models: [{ id: name, label: name }, { id: 'b', label: 'muse-glimmer-1.5-30b-q8_0' }] } });
  r.type('x');
  assert.equal(model.textContent, name);
});

const STORED = 'assistant_st1_seg0';
const liveText = (r) => r.all('[data-role="live"] p').map((node) => node.textContent);
const say = (r, text) => r.event('delta', { stream_id: 'st1', channel: 'text', text });
const step = (r, status) => r.event('tool_changed', { stream_id: 'st1', call_id: 'c1', tool_name: 'jenny_status', status });

test('text after a step starts a paragraph of its own, and news of the same step does not split it', async () => {
  const r = await rig({ snap: running() }).mount();
  say(r, 'I will look.');
  step(r, 'running');
  step(r, 'completed');
  say(r, 'Got the');
  step(r, 'completed');
  say(r, ' first five.');
  assert.deepEqual(liveText(r), ['I will look.', 'Got the first five.']);
});

test('a piece the PC has stored is shown once when the chat is read again in the middle of a turn', async () => {
  const r = await rig({ snap: running() }).mount();
  const said = () => r.all('[data-from="jenny"], [data-role="live"]').map((node) => node.textContent.trim());
  say(r, 'Same.');
  step(r, 'running');
  say(r, 'Same.');
  r.world.snap = running({
    messages: [msg('m1', 'user', 'Fix the rounding.'), msg(STORED, 'assistant', 'Same.'), msg('m3', 'user', 'Be brief.')],
  });
  for (let i = 0; i < 2; i += 1) {
    r.event('steer_changed', { stream_id: 'st1' });
    await settle();
    assert.deepEqual(said(), ['Same.', 'Same.'], 'one stored, one live, also after a second reading');
  }
  say(r, 'Next.');
  assert.deepEqual(liveText(r), ['Same.', 'Next.'], 'what she writes after a steer is its own paragraph');
});
