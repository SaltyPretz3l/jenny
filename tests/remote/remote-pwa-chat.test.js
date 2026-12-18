'use strict';

// The phone's chat room (row 229, phone C6 and C7): messages, Markdown, streaming with snapshot repair, the quiet
// work line, cards in the chat and the message field with send, steer, stop, pause and resume.
// new-test-file: a new renderer view (views/chat-room-view.js, remote-markdown.js) with no earlier test file.

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const { createApp } = require('../../renderer/remote/app');
const { createRemoteState, PREF_OPEN_ON, PREF_LAST_STOP } = require('../../renderer/remote/remote-state');
const { jt } = require('../../renderer/remote/remote-i18n');
const { createChatRoomView } = require('../../renderer/remote/views/chat-room-view');
const { renderMarkdown } = require('../../renderer/remote/remote-markdown');

const SESSION = 'sess_one';
const DIGEST = 'ab'.repeat(32);
const REV = 'dec_abcdefghijklmnopqrst';
const ROW = { session_id: SESSION, title: 'Tax notes', run_mode: 'ask', model: 'mock-v1', is_running: false, waiting_count: 0 };
const APPROVAL = {
  kind: 'approval', session_id: SESSION, session_title: 'Tax notes', approval_id: 'ap1', stream_id: 'st1', call_id: 'c1', decision_revision: REV,
  input_digest: DIGEST, tool_name: 'run_command', summary: 'npm test -- totals', is_plan: false, can_allow: true, diff: null,
  exact: { fields: [{ name: 'command', text: 'npm test -- totals' }], complete: true },
};
const QUESTION = {
  kind: 'question', session_id: SESSION, session_title: 'Tax notes', question_ref: 'q1', stream_id: 'st1', call_id: 'c4',
  questions: [{ id: 'qa', prompt: 'Which year?', options: [{ id: '2025', label: '2025' }] }],
};

const settle = () => new Promise((resolve) => { setTimeout(resolve, 5); });
const msg = (id, role, text, extra = {}) => ({ message_id: id, role, created_at: '2026-12-09T10:00:00Z', text, ...extra });
const toolRow = (id, callId, name, status, summary, diff) => msg(id, 'assistant', '', { tool_calls: [{ call_id: callId, tool_name: name, status, summary, ...(diff ? { diff } : {}) }] });

function snapshot(overrides = {}) {
  return {
    boot_epoch: 'b1',
    cursor: 1,
    session: { ...ROW },
    messages: [msg('m1', 'user', 'Fix the rounding.'), msg('m2', 'assistant', 'Done. **All 14 tests pass.**\n\n```\nround(a + b)\n```')],
    has_more: false,
    active_turn: null,
    pending: { approvals: [], questions: [], parked: [] },
    preferences: { model: 'mock-v1', run_mode: 'ask', plan_mode: false },
    ...overrides,
  };
}

function memoryStorage() {
  const data = new Map();
  return { writes: [], getItem: (key) => (data.has(key) ? data.get(key) : null), setItem(key, value) { this.writes.push(key); data.set(key, String(value)); }, removeItem() {} };
}

// Redraw on every delta unless a test asks for the page's real pace.
function rig({ snap = snapshot(), inbox = [], handlers = {}, env = { deltaRenderMs: 0 } } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="host"></div></body>');
  const doc = dom.window.document;
  const state = createRemoteState({ storage: memoryStorage() });
  state.set({
    phase: 'ready', session: { transport: 'loopback_https', capabilities: {} }, bootstrap: { models: [{ id: 'mock-v1', label: 'Mock one', available: true }] }, sessions: [ROW], inbox, connection: 'open',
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
  const nav = {
    go: (...args) => navCalls.push(['go', ...args]), back: () => navCalls.push(['back']), setHeader: (h) => headers.push(h), refresh: async () => {},
  };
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
  const reads = () => world.calls.filter((call) => call.operation === 'sessions.snapshot').length;
  return {
    dom, doc, state, world, host, view, headers, navCalls, q, all, type, event, reads,
    ops: () => world.calls.filter((call) => call.operation !== 'sessions.snapshot').map((call) => [call.operation, call.params]),
    async mount() { view.mount(host, { session_id: SESSION }); await settle(); return this; },
  };
}

const running = (extra = {}) => snapshot({
  active_turn: { stream_id: 'st1', turn_id: 't1', state: 'streaming', started_at: '' },
  work: { work_id: 'work_1', revision: 7, state: 'running' },
  messages: [msg('m1', 'user', 'Fix the rounding.')],
  ...extra,
});

// ---- messages ----

test('the snapshot is read with limit 30 and renders the person in a bubble and Jenny as Markdown', async () => {
  const r = await rig().mount();
  assert.deepEqual(r.world.calls[0], { operation: 'sessions.snapshot', params: { session_id: SESSION, limit: 30 } });
  const [you, jenny] = r.all('[data-role="msg"]');
  assert.equal(you.getAttribute('data-from'), 'you');
  assert.equal(you.textContent, 'Fix the rounding.');
  assert.equal(jenny.getAttribute('data-from'), 'jenny');
  assert.equal(jenny.querySelector('strong').textContent, 'All 14 tests pass.');
  assert.equal(jenny.querySelector('pre code').textContent.trim(), 'round(a + b)');
  const head = r.headers.at(-1);
  assert.equal(head.title, 'Tax notes');
  assert.equal(head.sub, 'Mock one · Ask');
  assert.equal(typeof head.onSub, 'function');
});

test('Earlier messages pages back with before_message_id and keeps what is shown', async () => {
  const older = [msg('m0', 'user', 'First question')];
  const r = rig({ snap: snapshot({ has_more: true }), handlers: { 'sessions.snapshot': (params, world) => (params.before_message_id ? { ...snapshot({ messages: older, has_more: false }) } : world.snap) } });
  await r.mount();
  r.q('[data-action="earlier"]').click();
  await settle();
  assert.deepEqual(r.world.calls.at(-1).params, { session_id: SESSION, limit: 30, before_message_id: 'm1' });
  assert.deepEqual(r.all('[data-role="msg"]').map((node) => node.textContent.slice(0, 5)), ['First', 'Fix t', 'Done.']);
  assert.equal(r.q('[data-action="earlier"]'), null, 'no more pages');
});

// ---- streaming and repair ----

test('token deltas for the open chat stream into the live reply and the final snapshot replaces them', async () => {
  const r = await rig({ snap: running() }).mount();
  r.event('delta', { stream_id: 'st1', channel: 'text', text: 'Hel' });
  r.event('delta', { stream_id: 'st1', channel: 'text', text: 'lo **there**' });
  assert.equal(r.q('[data-role="live"]').textContent, 'Hello there');
  assert.equal(r.q('[data-role="live"] strong').textContent, 'there');
  r.event('delta', { stream_id: 'st1', channel: 'text', text: 'x' }, 'sess_other');
  assert.equal(r.q('[data-role="live"]').textContent, 'Hello there', 'another chat is ignored');
  r.world.snap = snapshot({ messages: [msg('m1', 'user', 'Fix the rounding.'), msg('m2', 'assistant', 'Hello there, final.')] });
  r.event('turn_finished', { stream_id: 'st1', outcome: 'complete' });
  await settle();
  assert.equal(r.q('[data-role="live"]'), null);
  assert.equal(r.all('[data-from="jenny"]').at(-1).textContent, 'Hello there, final.');
});

test('R5.2 review: a burst of deltas redraws the live reply once at the start and once after the pause, not per token', async () => {
  const r = await rig({ snap: running(), env: { deltaRenderMs: 40 } }).mount();
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  r.event('delta', { stream_id: 'st1', channel: 'text', text: 'one ' });
  assert.equal(r.q('[data-role="live"]').textContent, 'one ');
  for (const word of ['two ', 'three ', 'four']) r.event('delta', { stream_id: 'st1', channel: 'text', text: word });
  assert.equal(r.q('[data-role="live"]').textContent, 'one ', 'not redrawn per delta');
  await new Promise((resolve) => { setTimeout(resolve, 80); });
  assert.equal(r.q('[data-role="live"]').textContent, 'one two three four');
});

test('a gap, an out-of-order delta, a new stream or a resync re-reads the snapshot instead of guessing', async () => {
  const cases = [
    ['a sequence gap', (r) => { r.event('delta', { stream_id: 'st1', channel: 'text', text: 'a', seq: 1 }); r.event('delta', { stream_id: 'st1', channel: 'text', text: 'c', seq: 3 }); }],
    ['an out-of-order delta', (r) => { r.event('delta', { stream_id: 'st1', channel: 'text', text: 'b', seq: 2 }); r.event('delta', { stream_id: 'st1', channel: 'text', text: 'a', seq: 1 }); }],
    ['a delta from another stream', (r) => { r.event('delta', { stream_id: 'st1', channel: 'text', text: 'a' }); r.event('delta', { stream_id: 'st9', channel: 'text', text: 'b' }); }],
    ['resync_required', (r) => { r.event('delta', { stream_id: 'st1', channel: 'text', text: 'a' }); r.view.onEvent({ type: 'resync_required', session_id: '', data: { reason: 'reconnected' } }); }],
  ];
  for (const [label, drive] of cases) {
    const r = await rig({ snap: running() }).mount();
    const before = r.reads();
    drive(r);
    await settle();
    assert.ok(r.reads() > before, `${label} re-read the snapshot`);
  }
});

test('a reconnect re-reads the snapshot', async () => {
  const r = await rig({ snap: running() }).mount();
  const before = r.reads();
  r.state.set({ connection: 'reconnecting' });
  r.state.set({ connection: 'open' });
  await settle();
  assert.ok(r.reads() > before);
});

test('every completion re-reads the snapshot, because a delta carries no position the page could check', async () => {
  const r = await rig({ snap: running() }).mount();
  const before = r.reads();
  r.event('delta', { stream_id: 'st1', channel: 'text', text: 'ok' });
  r.event('turn_finished', { stream_id: 'st1', outcome: 'complete' });
  await settle();
  assert.equal(r.reads(), before + 1);
});

test('a delta dropped from the lossy lane is repaired: after turn_finished the text shown is the snapshot\'s', async () => {
  const r = await rig({ snap: running() }).mount();
  r.event('delta', { stream_id: 'st1', channel: 'text', text: 'The answer ' });
  // The middle delta ('is ') never reaches the page.
  r.event('delta', { stream_id: 'st1', channel: 'text', text: 'forty-two.' });
  assert.equal(r.q('[data-role="live"]').textContent, 'The answer forty-two.');
  r.world.snap = snapshot({ messages: [msg('m1', 'user', 'Fix the rounding.'), msg('m2', 'assistant', 'The answer is forty-two.')] });
  r.event('turn_finished', { stream_id: 'st1', outcome: 'complete' });
  await settle();
  assert.equal(r.q('[data-role="live"]'), null);
  assert.equal(r.all('[data-from="jenny"]').at(-1).textContent, 'The answer is forty-two.');
});

// ---- the message field ----

test('Send sends the text, clears the field and shows the running state', async () => {
  const r = await rig().mount();
  assert.equal(r.q('[data-role="field"] .inv-text-field-control').placeholder, 'Message Jenny');
  assert.ok(r.q('[data-action="mic"]'));
  r.type('  Run the tests  ');
  r.world.snap = running();
  r.q('[data-action="send"]').click();
  await settle();
  assert.deepEqual(r.ops(), [['chat.send', { session_id: SESSION, text: 'Run the tests' }]]);
  assert.equal(r.q('[data-role="field"] .inv-text-field-control').value, '');
  assert.equal(r.q('[data-role="field"] .inv-text-field-control').placeholder, 'Steer Jenny…');
});

test('a send the PC refused after taking the attachments clears their chips; a busy refusal (before it took them) and a network failure keep them', async () => {
  for (const [reason, chipsLeft] of [['session_busy', 1], ['not_reachable', 0], ['network', 1]]) {
    const r = await rig({ handlers: { 'chat.send': () => { const e = new Error(reason); e.reason = reason; throw e; } } }).mount();
    r.q('[data-action="plus"]').click();
    r.q('[data-row="photo"]').click();
    const input = r.q('input[type="file"][data-pick="photo"]');
    const { File, Event } = r.dom.window;
    Object.defineProperty(input, 'files', { value: [new File([new Uint8Array([0x89, 0x50])], 'IMG_1.png', { type: 'image/png' })], configurable: true });
    input.dispatchEvent(new Event('change'));
    await settle();
    assert.equal(r.all('[data-action="chip-remove"]').length, 1, reason);
    r.type('look');
    r.q('[data-action="send"]').click();
    await settle();
    assert.equal(r.all('[data-action="chip-remove"]').length, chipsLeft, reason);
  }
});

test('session_busy keeps the text, switches to running and offers to send it as a steer', async () => {
  const r = await rig({ handlers: { 'chat.send': () => { const e = new Error('busy'); e.reason = 'session_busy'; throw e; } } }).mount();
  r.type('Change of plan');
  r.world.snap = running();
  r.q('[data-action="send"]').click();
  await settle();
  assert.equal(r.q('[data-role="field"] .inv-text-field-control').value, 'Change of plan');
  assert.ok(r.q('[data-action="stop"]'), 'the running state shows Stop');
  assert.match(r.q('[data-role="field-error"]').textContent, /already working/i);
  r.q('[data-action="steer-offer"]').click();
  await settle();
  assert.deepEqual(r.ops().at(-1), ['chat.steer', { session_id: SESSION, text: 'Change of plan' }]);
});

test('while Jenny works the field shows Stop instead of the microphone and Send steers', async () => {
  const r = await rig({ snap: running() }).mount();
  assert.equal(r.q('[data-action="mic"]'), null);
  assert.ok(r.q('[data-action="stop"]'));
  r.type('Use round-half-even');
  r.q('[data-action="send"]').click();
  await settle();
  assert.deepEqual(r.ops(), [['chat.steer', { session_id: SESSION, text: 'Use round-half-even' }]]);
  assert.equal(r.q('[data-role="field"] .inv-text-field-control').value, '');
});

test('a refusal never loses the typed text and is said once, plainly, under the field', async () => {
  const r = await rig({ handlers: { 'chat.send': () => { const e = new Error('big'); e.reason = 'payload_too_large'; throw e; } } }).mount();
  r.type('A very long message');
  r.q('[data-action="send"]').click();
  await settle();
  assert.equal(r.q('[data-role="field"] .inv-text-field-control').value, 'A very long message');
  assert.equal(r.all('[data-role="field-error"]').length, 1);
  assert.match(r.q('[data-role="field-error"]').textContent, /too long/i);
});

test('Stop, Pause and Resume send the right operations with the work id and revision, and a stale revision re-reads', async () => {
  const r = await rig({ snap: running() }).mount();
  r.q('[data-action="stop"]').click();
  await settle();
  assert.deepEqual(r.ops().at(-1), ['chat.stop', { session_id: SESSION, stream_id: 'st1' }]);
  r.q('[data-action="pause"]').click();
  await settle();
  assert.deepEqual(r.ops().at(-1), ['chat.pause', { session_id: SESSION, work_id: 'work_1', expected_revision: 7 }]);
  r.world.snap = running({ work: { work_id: 'work_1', revision: 8, state: 'paused' } });
  r.event('turn_started', { stream_id: 'st1' });
  await settle();
  assert.equal(r.q('[data-action="stop"]'), null);
  assert.equal(r.q('[data-action="pause"]'), null);
  const before = r.reads();
  r.q('[data-action="resume"]').click();
  await settle();
  assert.deepEqual(r.ops().at(-1), ['chat.resume', { session_id: SESSION, work_id: 'work_1', expected_revision: 8 }]);
  const stale = await rig({ snap: running(), handlers: { 'chat.pause': () => { const e = new Error('stale'); e.reason = 'stale_approval'; throw e; } } }).mount();
  const staleBefore = stale.reads();
  stale.q('[data-action="pause"]').click();
  await settle();
  assert.ok(stale.reads() > staleBefore, 'a stale revision re-reads the snapshot');
  assert.ok(before >= 1);
});

test('a paused turn the desktop no longer holds (active_turn null) still shows Paused and a working Resume; Send stays a new message', async () => {
  const paused = (extra = {}) => snapshot({ active_turn: null, work: { work_id: 'work_1', revision: 8, state: 'paused', resumable: true, ...extra } });
  const r = await rig({ snap: paused() }).mount();
  assert.match(r.q('[data-role="work"]').textContent, /Paused/);
  assert.equal(r.q('[data-action="mic"]'), null);
  assert.equal(r.q('[data-action="stop"]'), null);
  assert.equal(r.q('[data-action="resume"]').disabled, false);
  r.q('[data-action="resume"]').click();
  await settle();
  assert.deepEqual(r.ops().at(-1), ['chat.resume', { session_id: SESSION, work_id: 'work_1', expected_revision: 8 }]);
  r.type('and then?');
  r.q('[data-action="send"]').click();
  await settle();
  assert.equal(r.ops().at(-1)[0], 'chat.send');
  const stuck = await rig({ snap: paused({ resumable: false }) }).mount();
  assert.equal(stuck.q('[data-action="resume"]'), null, 'a paused run the desktop says cannot resume offers no Resume');
  assert.equal(stuck.q('[data-role="work"]'), null);
  const noId = await rig({ snap: paused({ work_id: undefined }) }).mount();
  assert.equal(noId.q('[data-action="resume"]').disabled, true);
});

test('without a work id in the snapshot Pause is disabled and says why', async () => {
  const r = await rig({ snap: running({ work: undefined }) }).mount();
  const pause = r.q('[data-action="pause"]');
  assert.equal(pause.disabled, true);
  assert.ok(pause.getAttribute('aria-description'));
});

test('a lost connection disables Send and + while keeping the field editable for drafting', async () => {
  const r = await rig().mount();
  r.state.set({ connection: 'reconnecting' });
  const control = r.q('[data-role="field"] .inv-text-field-control');
  assert.equal(control.disabled, false);
  assert.match(control.placeholder, /Reconnecting/);
  assert.equal(r.q('[data-action="send"]').disabled, true);
  assert.equal(r.q('[data-action="plus"]').disabled, true);
  r.type('draft while offline');
  assert.equal(r.q('[data-action="send"]').disabled, true);
  r.state.set({ connection: 'open' });
  assert.equal(r.q('[data-action="plus"]').disabled, false);
  assert.equal(r.q('[data-action="send"]').disabled, false);
});

test('the + button opens the sheet', async () => {
  const r = await rig().mount();
  r.q('[data-action="plus"]').click();
  assert.ok(r.q('[data-role="sheet"]'));
  assert.equal(r.all('[data-row]').length, 5);
});

// ---- the work line ----

test('the work line shows the count and current step while working, unfolds to steps and folds to "n steps" after', async () => {
  const diff = { path_label: 'totals.js', unified: '--- a\n+++ b\n@@ -1 +1 @@\n-x\n+y', added: 1, removed: 1, truncated: false };
  const steps = [msg('m1', 'user', 'Fix it'), toolRow('t1', 'c1', 'read_file', 'completed', 'totals.js'), toolRow('t2', 'c2', 'edit_file', 'completed', 'totals.js', diff), toolRow('t3', 'c3', 'run_command', 'running', 'npm test')];
  const r = await rig({ snap: running({ messages: steps }) }).mount();
  const toggle = r.q('[data-action="work-toggle"]');
  assert.equal(toggle.textContent.trim(), 'Working · 3 steps · npm test');
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(r.all('[data-role="step"]').length, 0);
  toggle.click();
  assert.equal(r.all('[data-role="step"]').length, 3);
  assert.ok(r.q('[data-role="steps"] .rp-code'), 'an edit shows its diff in the mono face');
  r.event('tool_changed', { stream_id: 'st1', call_id: 'c4', tool_name: 'write_file', status: 'running' });
  assert.match(r.q('[data-action="work-toggle"]').textContent, /Working · 4 steps/);
  r.world.snap = snapshot({ messages: [...steps, msg('m9', 'assistant', 'Done.')] });
  r.event('turn_finished', { stream_id: 'st1', outcome: 'complete' });
  await settle();
  const folded = r.q('[data-action="work-toggle"]');
  assert.equal(folded.textContent.trim(), '3 steps');
  assert.equal(r.all('[data-role="step"]').length, 0);
  folded.click();
  assert.equal(r.all('[data-role="step"]').length, 3);
  assert.equal(r.q('[data-action="pause"]'), null, 'no Pause once the turn is over');
});

// ---- cards in the chat ----

test('a live approval for this chat is a card with the exact command and sends the bound digest on Allow once', async () => {
  const other = { ...APPROVAL, approval_id: 'ap2', session_id: 'sess_other' };
  const r = await rig({ inbox: [APPROVAL, other] }).mount();
  const cards = r.all('[data-role="cards"] [data-item-key]');
  assert.equal(cards.length, 1, 'only this chat');
  assert.match(cards[0].textContent, /Run a command/);
  assert.match(cards[0].textContent, /npm test -- totals/);
  r.q('[data-action="allow-once"]').click();
  await settle();
  assert.deepEqual(r.ops().at(-1), ['approval.resolve', {
    session_id: SESSION, stream_id: 'st1', approval_id: 'ap1', call_id: 'c1', decision_revision: REV, input_digest: DIGEST, decision: 'approve_once',
  }]);
  assert.equal(r.all('[data-item-key]').length, 0, 'answered, so the card is gone');
});

test('a card answered elsewhere says so, and leaves when the pending list changes', async () => {
  const r = await rig({ inbox: [APPROVAL], handlers: { 'approval.resolve': () => { const e = new Error('stale'); e.reason = 'stale_approval'; throw e; } } }).mount();
  r.q('[data-action="deny"]').click();
  await settle();
  assert.match(r.q('[data-role="cards"]').textContent, /Answered on your PC\./);
  assert.equal(r.all('[data-item-key]').length, 0);
  const again = await rig({ inbox: [APPROVAL] }).mount();
  again.state.set({ inbox: [] });
  assert.equal(again.all('[data-item-key]').length, 0);
});

test('a question card opens its screen', async () => {
  const r = await rig({ inbox: [QUESTION] }).mount();
  const card = r.q('[data-item-key] button.rp-row');
  assert.match(card.textContent, /question/i);
  card.click();
  assert.deepEqual(r.navCalls.at(-1), ['go', 'question', { key: 'question:q1' }]);
  assert.equal(r.q('[data-action="allow-once"]'), null);
});

// ---- leaving ----

test('session_gone and unmount stop everything: events are ignored and no request follows', async () => {
  const r = await rig({ snap: running() }).mount();
  r.event('session_gone', {});
  r.view.unmount();
  const calls = r.world.calls.length;
  r.event('delta', { stream_id: 'st1', channel: 'text', text: 'late' });
  r.event('turn_finished', { stream_id: 'st1' });
  r.state.set({ connection: 'reconnecting' });
  r.state.set({ connection: 'open' });
  await settle();
  assert.equal(r.world.calls.length, calls);
  assert.equal(r.host.textContent, '');
});

// ---- Markdown safety ----

test('hostile Markdown is inert: no script, no on* attribute, no javascript: link, no remote image', () => {
  const dom = new JSDOM('<!doctype html><body></body>');
  const text = [
    '<img src=x onerror=alert(1)>', '', '<script>alert(2)</script>', '', '[x](javascript:alert(1)) [ok](https://example.com/a) [m](mailto:a@b.c)', '',
    '![remote](https://evil.example/p.png)', '', '<a href="https://example.com" onclick="alert(3)">raw</a>', '', '[rel](/relative/path)',
  ].join('\n');
  const fragment = renderMarkdown(dom.window.document, text);
  const box = dom.window.document.createElement('div');
  box.appendChild(fragment);
  assert.equal(box.querySelector('script'), null);
  assert.equal(box.querySelector('img'), null);
  for (const node of box.querySelectorAll('*')) {
    for (const attr of node.attributes) assert.doesNotMatch(attr.name, /^on/i, attr.name);
  }
  const links = [...box.querySelectorAll('a')];
  for (const link of links) assert.doesNotMatch(link.getAttribute('href') || '', /^(javascript|mailto):/i);
  const ok = links.find((link) => link.textContent === 'ok');
  assert.equal(ok.getAttribute('href'), 'https://example.com/a');
  assert.equal(ok.getAttribute('target'), '_blank');
  assert.equal(ok.getAttribute('rel'), 'noopener noreferrer');
  assert.equal(links.find((link) => link.textContent === 'x').hasAttribute('href'), false);
  assert.equal(links.find((link) => link.textContent === 'rel').hasAttribute('href'), false);
  assert.match(box.textContent, /<img src=x onerror=alert\(1\)>/, 'the markup is shown as text');
  assert.match(box.textContent, /remote/);
});

// ---- through the real shell ----

class FakeEventSource {
  constructor(url) { this.url = url; this.readyState = 1; this.listeners = new Map(); FakeEventSource.last = this; }

  addEventListener(type, fn) { this.listeners.set(type, fn); }

  close() { this.readyState = 2; }

  frame(data, id = 'boot1:1') { this.listeners.get('jenny')({ data: JSON.stringify(data), lastEventId: id }); }
}

function reply(status, body) { return { ok: status < 300, status, headers: { get: () => null }, json: async () => body }; }

function shell({ hostile = false, openOn = null } = {}) {
  const dom = new JSDOM('<!doctype html><html><body><main id="app"></main></body></html>');
  const storage = memoryStorage();
  if (openOn) storage.setItem(PREF_OPEN_ON, openOn);
  storage.writes.length = 0;
  const calls = [];
  const messages = hostile
    ? [msg('m1', 'user', '<script>alert(1)</script> & <b>me</b>'), msg('m2', 'assistant', '<img src=x onerror=alert(1)>\n\n[x](javascript:alert(1))')]
    : [msg('m1', 'user', 'Hi'), msg('m2', 'assistant', 'Hello')];
  const handlers = {
    'remote.bootstrap': () => ({ boot_epoch: 'boot1', cursor: 1, projects: [], models: [], active_runs: [], inbox_counts: {}, teams_summary: [] }),
    'sessions.list': () => ({ sessions: [ROW], next_cursor: null }),
    'inbox.list': () => ({ items: [] }),
    'sessions.snapshot': () => snapshot({ messages }),
    'chat.send': () => ({ stream_id: 'st1', turn_id: 't1', session_id: SESSION }),
  };
  const fetchImpl = async (url, init = {}) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    if (url.endsWith('/session')) {
      return reply(200, {
        ok: true, csrf_token: 'c', device: { device_id: 'rdev_A', label: 'iPhone' }, boot_epoch: 'boot1', capabilities: { transport: 'loopback_https' },
      });
    }
    calls.push(body.operation);
    return reply(200, { ok: true, request_id: body.request_id, data: await handlers[body.operation](body.params) });
  };
  const app = createApp({
    document: dom.window.document,
    location: { hash: '', pathname: '/', search: '', hostname: 'pc.example' },
    history: { replaceState() {} },
    fetchImpl,
    EventSourceImpl: FakeEventSource,
    storage,
    navigator: { userAgent: 'iPhone' },
    env: {},
    views: { chat: createChatRoomView },
  });
  return { dom, doc: dom.window.document, app, storage, calls, text: () => dom.window.document.getElementById('app').textContent };
}

test('opening a chat does not change the opening stop or write anything to storage', async () => {
  const w = shell({ openOn: 'chats' });
  await w.app.start();
  await settle();
  const writesBefore = [...w.storage.writes];
  assert.equal(w.app.state.lastStop(), 'chats');
  w.doc.querySelector('[data-session-id]').click();
  await settle();
  assert.ok(w.doc.querySelector('[data-role="messages"]'), 'the chat room is open');
  assert.equal(w.app.state.lastStop(), 'chats');
  assert.deepEqual(w.storage.writes, writesBefore);
  const input = w.doc.querySelector('[data-role="field"] .inv-text-field-control');
  input.value = 'a private message';
  input.dispatchEvent(new w.dom.window.Event('input', { bubbles: true }));
  w.doc.querySelector('[data-action="send"]').click();
  await settle();
  assert.deepEqual([...new Set(w.storage.writes)].filter((key) => ![PREF_OPEN_ON, PREF_LAST_STOP].includes(key)), []);
  assert.equal(w.storage.writes.some((key) => /private|message|chat/i.test(key)), false);
});

test('session_gone closes the open chat to the Chats list with one line and stops its requests', async () => {
  const w = shell();
  await w.app.start();
  await settle();
  w.doc.querySelector('[data-session-id]').click();
  await settle();
  FakeEventSource.last.frame({ event_type: 'session_gone', session_id: SESSION });
  await settle();
  assert.equal(w.doc.querySelector('[data-role="messages"]'), null);
  assert.match(w.text(), /That chat is no longer available on this phone\./);
  const snapshots = w.calls.filter((operation) => operation === 'sessions.snapshot').length;
  FakeEventSource.last.frame({ event_type: 'turn_finished', session_id: SESSION, stream_id: 'st1' });
  await settle();
  assert.equal(w.calls.filter((operation) => operation === 'sessions.snapshot').length, snapshots);
});

test('hostile message text in a real chat room is text, and the page keeps no chat text', async () => {
  const w = shell({ hostile: true });
  await w.app.start();
  await settle();
  w.doc.querySelector('[data-session-id]').click();
  await settle();
  const room = w.doc.querySelector('[data-role="messages"]');
  assert.equal(room.querySelector('script'), null);
  assert.equal(room.querySelector('img'), null);
  assert.equal(room.querySelector('b'), null);
  for (const node of w.doc.querySelectorAll('*')) for (const attr of node.attributes) assert.doesNotMatch(attr.name, /^on/i);
  assert.equal(w.doc.querySelector('a[href^="javascript"]'), null);
  assert.match(room.textContent, /<script>alert\(1\)<\/script> & <b>me<\/b>/);
  assert.deepEqual([...new Set(w.storage.writes)].filter((key) => ![PREF_OPEN_ON, PREF_LAST_STOP].includes(key)), []);
});

test('composer shows a quiet desktop-only notice when Browser or Computer is enabled on Desktop', async () => {
  const none = await rig({ snap: snapshot({ session: { ...ROW, desktop_only_tools: [] } }) }).mount();
  assert.equal(none.q('[data-role="desktop-only-tools"]').textContent, '');

  const browser = await rig({ snap: snapshot({ session: { ...ROW, desktop_only_tools: ['browser_use'] } }) }).mount();
  assert.equal(browser.q('[data-role="desktop-only-tools"]').textContent, 'Browser runs on Desktop only. Send from your PC to use it.');

  const computer = await rig({ snap: snapshot({ session: { ...ROW, desktop_only_tools: ['computer_use'] } }) }).mount();
  assert.equal(computer.q('[data-role="desktop-only-tools"]').textContent, 'Computer runs on Desktop only. Send from your PC to use it.');

  const both = await rig({ snap: snapshot({ session: { ...ROW, desktop_only_tools: ['computer_use', 'browser_use'] } }) }).mount();
  assert.equal(both.q('[data-role="desktop-only-tools"]').textContent, 'Browser and Computer run on Desktop only. Send from your PC to use them.');
});
