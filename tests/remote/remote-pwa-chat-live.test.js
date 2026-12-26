'use strict';

// How the phone's chat room behaves while things change under the reader: cards and the work line keep their nodes,
// a sent message shows at once, unsent text is kept, attachments show before they are up, and new streamed text fades
// in without rewriting what is already there (row 229).
// new-test-file: live-update, sending and streaming behaviour; remote-pwa-chat.test.js is near the 600-line cap.

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const { createRemoteState } = require('../../renderer/remote/remote-state');
const { jt } = require('../../renderer/remote/remote-i18n');
const { createChatRoomView } = require('../../renderer/remote/views/chat-room-view');

const drafts = () => require('../../renderer/remote/views/chat-drafts');

const SESSION = 'sess_one';
const OTHER = 'sess_two';
const ROW = { session_id: SESSION, title: 'Tax notes', run_mode: 'ask', model: 'mock-v1', is_running: false, waiting_count: 0 };
const APPROVAL = {
  kind: 'approval', session_id: SESSION, session_title: 'Tax notes', approval_id: 'ap1', stream_id: 'st1', call_id: 'c1',
  decision_revision: 'dec_abcdefghijklmnopqrst', input_digest: 'ab'.repeat(32), tool_name: 'run_command', summary: 'npm test',
  is_plan: false, can_allow: true, diff: null, exact: { fields: [{ name: 'command', text: 'npm test' }], complete: true },
};

const settle = () => new Promise((resolve) => { setTimeout(resolve, 5); });
const msg = (id, role, text, extra = {}) => ({ message_id: id, role, created_at: '2026-12-09T10:00:00Z', text, ...extra });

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

// A promise the test settles when it wants to.
function gate() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const refusal = (reason) => { const error = new Error(reason); error.reason = reason; return error; };

function rig({
  snap = snapshot(), inbox = [], handlers = {}, upload, motion = false, sessionId = SESSION,
} = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="host"></div></body>', { pretendToBeVisual: true });
  const doc = dom.window.document;
  const runs = [];
  if (motion) {
    dom.window.Element.prototype.animate = function play(frames, options) {
      const run = { node: this, frames, options, cancel() {} };
      runs.push(run);
      return run;
    };
  }
  const state = createRemoteState({ storage: { getItem: () => null, setItem() {}, removeItem() {} } });
  state.set({
    phase: 'ready', session: { transport: 'loopback_https', capabilities: {} }, bootstrap: { models: [] }, sessions: [ROW], inbox, connection: 'open',
  });
  const world = { snap, calls: [], uploads: [] };
  const transport = {
    async command(operation, params) {
      world.calls.push({ operation, params });
      if (handlers[operation]) return handlers[operation](params, world);
      if (operation === 'sessions.snapshot') return JSON.parse(JSON.stringify(world.snap));
      if (operation === 'chat.send') return { stream_id: 'st1', turn_id: 't1', session_id: sessionId };
      return {};
    },
    async upload(args) {
      world.uploads.push(args);
      return upload ? upload(args) : { asset_id: `rasset_${'a'.repeat(16)}${world.uploads.length}`, kind: args.kind, name: args.name };
    },
  };
  const nav = { go() {}, back() {}, setHeader() {}, refresh: async () => {} };
  const host = doc.getElementById('host');
  let view = createChatRoomView({ state, transport, nav, jt, env: { deltaRenderMs: 0 } });
  const q = (selector) => host.querySelector(selector);
  const all = (selector) => [...host.querySelectorAll(selector)];
  const field = () => q('[data-role="field"] .inv-text-field-control');
  const type = (text) => {
    field().value = text;
    field().dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  };
  const event = (kind, data = {}) => view.onEvent({ type: kind, session_id: sessionId, data: { event_type: kind, session_id: sessionId, ...data } });
  const delta = (text, extra = {}) => event('delta', { stream_id: 'st1', channel: 'text', text, ...extra });
  const pick = (name, file) => {
    q('[data-action="plus"]').click();
    q(`[data-row="${name}"]`).click();
    const input = q(`input[type="file"][data-pick="${name}"]`);
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    input.dispatchEvent(new dom.window.Event('change'));
  };
  const photo = () => new dom.window.File([new Uint8Array([0x89, 0x50])], 'IMG_1.png', { type: 'image/png' });
  return {
    dom, doc, state, world, host, runs, q, all, field, type, event, delta, pick, photo,
    ops: () => world.calls.filter((call) => call.operation !== 'sessions.snapshot').map((call) => [call.operation, call.params]),
    async mount(id = sessionId) { view.mount(host, { session_id: id }); await settle(); return this; },
    async remount(id) {
      view.unmount();
      view = createChatRoomView({ state, transport, nav, jt, env: { deltaRenderMs: 0 } });
      view.mount(host, { session_id: id });
      await settle();
    },
  };
}

const entered = (r, selector) => r.runs.filter((run) => run.node.matches && run.node.matches(selector));

test('an approval card and its Allow button stay the same nodes while the reply streams', async () => {
  const r = await rig({ snap: running(), inbox: [APPROVAL] }).mount();
  const card = r.q('[data-item-key]');
  const allow = r.q('[data-action="allow-once"]');
  r.delta('Working on it ');
  assert.equal(r.q('[data-item-key]'), card);
  assert.equal(r.q('[data-action="allow-once"]'), allow);
  allow.click();
  await settle();
  assert.equal(r.ops().at(-1)[0], 'approval.resolve');
});

test('a pressed answer is marked busy while it is sent, and nothing else is rebuilt', async () => {
  const sent = gate();
  const r = await rig({ inbox: [APPROVAL], handlers: { 'approval.resolve': () => sent.promise } }).mount();
  const card = r.q('[data-item-key]');
  r.q('[data-action="allow-once"]').click();
  assert.equal(r.q('[data-item-key]'), card);
  assert.equal(r.q('[data-action="allow-once"]').getAttribute('aria-busy'), 'true');
  assert.equal(r.q('[data-action="deny"]').disabled, true);
  sent.resolve({});
  await settle();
});

test('an answered card says what this phone sent before it closes', async () => {
  const r = await rig({ inbox: [APPROVAL], motion: true }).mount();
  r.q('[data-action="allow-once"]').click();
  await settle();
  assert.match(r.q('[data-item-key] [data-role="receipt"]').textContent, /Allowed once/);
  assert.equal(r.q('[data-item-key]').getAttribute('data-leaving'), 'true');
});

test('the live work line is one node, with its toggle, for the whole turn', async () => {
  const r = await rig({ snap: running() }).mount();
  const line = r.q('[data-role="work-slot"] [data-role="work"]');
  const toggle = line.querySelector('[data-action="work-toggle"]');
  r.delta('Thinking it over ');
  r.event('tool_changed', { stream_id: 'st1', call_id: 'c2', tool_name: 'read_file', status: 'running' });
  assert.equal(r.q('[data-role="work-slot"] [data-role="work"]'), line);
  assert.equal(line.querySelector('[data-action="work-toggle"]'), toggle);
  assert.match(toggle.textContent, /read file/);
  toggle.click();
  const steps = () => r.all('[data-role="sheet"] [data-role="step"]');
  assert.equal(steps().length, 1);
  const [step] = steps();
  r.event('tool_changed', { stream_id: 'st1', call_id: 'c3', tool_name: 'run_command', status: 'running' });
  assert.equal(steps().length, 2);
  assert.equal(steps()[0], step, 'an unchanged step keeps its node');
});

test('a sent message is in the conversation before the send is answered, and only once when the real row arrives', async () => {
  const sent = gate();
  const r = await rig({ handlers: { 'chat.send': () => sent.promise } }).mount();
  r.type('Run the tests');
  r.q('[data-action="send"]').click();
  const bubble = r.q('[data-role="msg"][data-pending="true"]');
  assert.ok(bubble, 'the bubble is there in the same frame as the tap');
  assert.equal(bubble.getAttribute('data-from'), 'you');
  assert.equal(bubble.textContent, 'Run the tests');
  assert.equal(r.field().value, '');
  assert.match(r.q('[data-role="work-slot"]').textContent, /Working/);
  r.world.snap = running({ messages: [...snapshot().messages, msg('m3', 'user', 'Run the tests')] });
  sent.resolve({ stream_id: 'st1' });
  await settle();
  assert.equal(r.all('[data-pending="true"]').length, 0);
  assert.equal(r.all('[data-from="you"]').filter((node) => node.textContent === 'Run the tests').length, 1);
});

test('a failed send removes the bubble and gives the text back', async () => {
  const sent = gate();
  const r = await rig({ handlers: { 'chat.send': () => sent.promise } }).mount();
  r.type('Run the tests');
  r.q('[data-action="send"]').click();
  assert.equal(r.field().value, '');
  sent.reject(refusal('not_reachable'));
  await settle();
  assert.equal(r.all('[data-pending="true"]').length, 0);
  assert.equal(r.field().value, 'Run the tests');
});

test('text typed while a send fails is kept after the returned text', async () => {
  const sent = gate();
  const r = await rig({ handlers: { 'chat.send': () => sent.promise } }).mount();
  r.type('first');
  r.q('[data-action="send"]').click();
  r.type('second');
  sent.reject(refusal('not_reachable'));
  await settle();
  assert.equal(r.field().value, 'first\nsecond');
});

test('unsent text comes back to its chat, not to another, and is gone after sign out', async () => {
  drafts().clearChatDrafts();
  const r = await rig().mount();
  r.type('half a thought');
  await r.remount(OTHER);
  assert.equal(r.field().value, '');
  await r.remount(SESSION);
  assert.equal(r.field().value, 'half a thought');
  await r.remount(OTHER);
  drafts().clearChatDrafts();
  await r.remount(SESSION);
  assert.equal(r.field().value, '');
});

test('a chat that is gone forgets its unsent text, and sending forgets it too', async () => {
  drafts().clearChatDrafts();
  const gone = await rig().mount();
  gone.type('never mind');
  gone.event('session_gone');
  await gone.remount(SESSION);
  assert.equal(gone.field().value, '');
  const sent = await rig().mount();
  sent.type('go');
  sent.q('[data-action="send"]').click();
  await settle();
  await sent.remount(SESSION);
  assert.equal(sent.field().value, '');
});

test('text a send could not deliver comes back even to a chat that was left and opened again, with why', async () => {
  drafts().clearChatDrafts();
  const sent = gate();
  const r = await rig({ handlers: { 'chat.send': () => sent.promise } }).mount();
  r.type('important');
  r.q('[data-action="send"]').click();
  await r.remount(SESSION);
  assert.equal(r.field().value, '');
  r.type('and more');
  sent.reject(refusal('network'));
  await settle();
  assert.equal(r.field().value, 'important\nand more');
  assert.match(r.q('[data-role="field-error"]').textContent, /Could not reach your PC/);
});

test('a steer on its way is not a draft: taken it is gone, refused it waits in its chat', async () => {
  for (const [end, kept] of [[(steer) => steer.resolve({}), ''], [(steer) => steer.reject(refusal('network')), 'use tabs']]) {
    drafts().clearChatDrafts();
    const steer = gate();
    const r = await rig({ snap: running(), handlers: { 'chat.steer': () => steer.promise } }).mount();
    r.type('use tabs');
    r.q('[data-action="send"]').click();
    await r.remount(OTHER);
    end(steer);
    await settle();
    await r.remount(SESSION);
    assert.equal(r.field().value, kept);
  }
});

test('a message sent before the chat was read keeps its bubble until the conversation holds it', async () => {
  const first = gate();
  let reads = 0;
  const r = rig({ handlers: { 'sessions.snapshot': (_params, world) => { reads += 1; return reads === 1 ? first.promise : JSON.parse(JSON.stringify(world.snap)); }, 'chat.send': () => new Promise(() => {}) } });
  await r.mount();
  r.type('hello');
  r.q('[data-action="send"]').click();
  first.resolve(snapshot());
  await settle();
  assert.equal(r.all('[data-role="pending-msg"]').length, 1, 'the older question is not mistaken for it');
  r.world.snap = snapshot({ messages: [...snapshot().messages, msg('m3', 'user', 'hello')] });
  r.event('turn_started', { stream_id: 'st1' });
  await settle();
  assert.equal(r.all('[data-role="pending-msg"]').length, 0);
});

test('a message that is in the conversation is not given back when only its answer is lost', async () => {
  const sent = gate();
  const r = await rig({ handlers: { 'chat.send': () => sent.promise } }).mount();
  r.type('once');
  r.q('[data-action="send"]').click();
  r.world.snap = snapshot({ messages: [...snapshot().messages, msg('m3', 'user', 'once')] });
  r.event('turn_started', { stream_id: 'st1' });
  await settle();
  sent.reject(refusal('network'));
  await settle();
  assert.equal(r.field().value, '');
  assert.equal(r.q('[data-role="field-error"]').textContent, '');
  assert.equal(r.all('[data-from="you"]').filter((node) => node.textContent === 'once').length, 1);
});

test('a photo chip is there and busy before the upload answers, and Send waits for it', async () => {
  const up = gate();
  const r = await rig({ upload: () => up.promise }).mount();
  r.pick('photo', r.photo());
  const chip = r.q('[data-role="chip"]');
  assert.ok(chip, 'the chip is there at once');
  assert.equal(chip.getAttribute('aria-busy'), 'true');
  assert.match(chip.textContent, /IMG_1\.png/);
  r.type('look');
  assert.equal(r.q('[data-action="send"]').disabled, true);
  await settle();
  up.resolve({ asset_id: 'rasset_done', name: 'IMG_1.png' });
  await settle();
  assert.equal(r.q('[data-role="chip"]'), chip, 'the same chip');
  assert.equal(chip.getAttribute('aria-busy'), null);
  assert.equal(r.q('[data-action="send"]').disabled, false);
});

test('a chip removed while it uploads never becomes an attachment', async () => {
  const up = gate();
  const r = await rig({ upload: () => up.promise }).mount();
  r.pick('photo', r.photo());
  await settle();
  r.q('[data-action="chip-remove"]').click();
  up.resolve({ asset_id: 'rasset_late', name: 'IMG_1.png' });
  await settle();
  assert.equal(r.all('[data-role="chip"]').length, 0);
  r.type('just words');
  r.q('[data-action="send"]').click();
  await settle();
  assert.deepEqual(r.ops().at(-1), ['chat.send', { session_id: SESSION, text: 'just words' }]);
});

test('a failed upload closes its chip', async () => {
  const up = gate();
  const r = await rig({ upload: () => up.promise }).mount();
  r.pick('photo', r.photo());
  await settle();
  up.reject(refusal('payload_too_large'));
  await settle();
  assert.equal(r.all('[data-role="chip"]').length, 0);
  assert.match(r.q('[data-role="field-error"]').textContent, /too big/i);
});

test('a failed send with attachments gives the chips back when the PC never took them', async () => {
  const sent = gate();
  const r = await rig({ handlers: { 'chat.send': () => sent.promise } }).mount();
  r.pick('photo', r.photo());
  await settle();
  r.type('look');
  r.q('[data-action="send"]').click();
  assert.equal(r.all('[data-role="chip"]').length, 0, 'the chips moved into the bubble');
  assert.match(r.q('[data-pending="true"]').parentNode.textContent, /look/);
  sent.reject(refusal('network'));
  await settle();
  assert.equal(r.all('[data-role="chip"]').length, 1);
});

test('the side buttons are the same nodes through keystrokes', async () => {
  const r = await rig({ snap: running() }).mount();
  const stop = r.q('[data-action="stop"]');
  const send = r.q('[data-action="send"]');
  r.type('a');
  r.type('ab');
  r.type('');
  assert.equal(r.q('[data-action="stop"]'), stop);
  assert.equal(r.q('[data-action="send"]'), send);
  assert.equal(stop.hidden, false);
  assert.equal(send.hidden, true);
});

test('only the newly arrived text fades in, and never inside a code block', async () => {
  const r = await rig({ snap: running() }).mount();
  r.delta('Hello');
  assert.deepEqual(r.all('.rp-new').map((node) => node.textContent), ['Hello']);
  r.delta(' world');
  assert.equal(r.q('[data-role="live"]').textContent, 'Hello world');
  assert.ok(r.all('.rp-new').every((node) => node.textContent.length <= 6), 'only the latest arrivals are wrapped');
  assert.equal(r.all('.rp-new').at(-1).textContent, ' world');
  assert.match(r.all('.rp-new')[0].style.animationDelay, /^-?\d+ms$/);
  r.delta('\n\n```\nconst total = 1;\n');
  r.delta('const more = 2;\n```\n\nAfter the code.');
  assert.equal(r.all('pre .rp-new').length, 0);
  assert.equal(r.q('.rp-stream-fade'), null);
});

test('reduced motion wraps nothing', async () => {
  const r = rig({ snap: running() });
  r.dom.window.matchMedia = () => ({ matches: true });
  await r.mount();
  r.delta('Hello');
  assert.equal(r.q('.rp-new'), null);
});

test('row 277: text the PC took back leaves the screen at once, and the reply goes on after it', async () => {
  const r = await rig({ snap: running() }).mount();
  r.delta('A first try');
  assert.match(r.q('[data-role="live"]').textContent, /A first try/);
  r.event('draft_discarded', { stream_id: 'st1' });
  await settle();
  assert.doesNotMatch(r.doc.body.textContent, /A first try/);
  r.delta('The real answer');
  assert.match(r.q('[data-role="live"]').textContent, /^\s*The real answer\s*$/);
});

test('messages animate only when they arrive after the first load, and never in the reply swap', async () => {
  const r = await rig({ snap: snapshot(), motion: true }).mount();
  assert.equal(entered(r, '[data-msg-id]').length, 0, 'the first load fades the list, not each message');
  r.world.snap = snapshot({ messages: [...snapshot().messages, msg('m3', 'user', 'From the PC')] });
  r.event('message_changed');
  await settle();
  assert.equal(entered(r, '[data-msg-id="m3"]').length, 1);
  r.runs.length = 0;
  const asked = r.world.snap.messages;
  r.world.snap = running({ messages: asked });
  r.event('turn_started', { stream_id: 'st1' });
  await settle();
  r.delta('The answer');
  assert.ok(r.q('[data-role="live"]'), 'the reply is streaming');
  r.world.snap = snapshot({ messages: [...asked, msg('m4', 'assistant', 'The answer.')] });
  r.event('turn_finished', { stream_id: 'st1' });
  await settle();
  assert.equal(entered(r, '[data-msg-id="m4"]').length, 0, 'the real reply takes the live one\'s place in one frame');
  assert.equal(r.q('[data-role="live"]'), null);
});

test('a sent bubble rises in, and the real row takes its place without moving', async () => {
  const r = await rig({ motion: true }).mount();
  r.type('Go');
  r.runs.length = 0;
  r.q('[data-action="send"]').click();
  assert.equal(entered(r, '[data-role="pending-msg"]').length, 1);
  r.world.snap = running({ messages: [...snapshot().messages, msg('m3', 'user', 'Go')] });
  await settle();
  assert.equal(entered(r, '[data-msg-id="m3"]').length, 0);
  assert.equal(r.q('[data-role="pending-msg"]'), null);
});

test('Earlier messages stays busy while it loads and the button is one node', async () => {
  const older = gate();
  const r = await rig({ snap: snapshot({ has_more: true }), handlers: { 'sessions.snapshot': (params, world) => (params.before_message_id ? older.promise : world.snap) } }).mount();
  const more = r.q('[data-action="earlier"]');
  more.click();
  assert.equal(r.q('[data-action="earlier"]'), more);
  assert.equal(more.getAttribute('aria-busy'), 'true');
  older.resolve(snapshot({ messages: [msg('m0', 'user', 'First')], has_more: false }));
  await settle();
  assert.equal(r.q('[data-action="earlier"]'), null);
});

test('the photo viewer closes on a long drag down and springs back from a short one', async () => {
  const snap = snapshot({ messages: [msg('m1', 'user', 'See', { attachments: [{ kind: 'image', name: 'bug.png', attachment_id: 'att_1' }] })] });
  const r = await rig({ snap }).mount();
  const touch = (node, kind, y) => {
    const event = new r.dom.window.Event(kind, { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'touches', { value: kind === 'touchend' ? [] : [{ clientX: 100, clientY: y }] });
    node.dispatchEvent(event);
  };
  const open = () => { r.q('[data-action="open-photo"]').click(); return r.q('[data-role="lightbox"]'); };
  Object.defineProperty(r.dom.window, 'innerHeight', { value: 800, configurable: true });
  const short = open();
  touch(short, 'touchstart', 100);
  touch(short, 'touchmove', 220);
  touch(short, 'touchend', 220);
  assert.equal(r.q('[data-role="lightbox"]'), short);
  touch(short, 'touchstart', 100);
  touch(short, 'touchmove', 340);
  touch(short, 'touchend', 340);
  assert.equal(r.q('[data-role="lightbox"]'), null);
});

test('Copy says so with the check icon and goes back', async () => {
  const r = await rig({ snap: snapshot({ messages: [msg('m1', 'user', 'x'), msg('m2', 'assistant', '```js\nconst a = 1;\n```')] }) }).mount();
  r.dom.window.navigator.clipboard = undefined;
  r.doc.execCommand = () => true;
  const copy = r.q('[data-action="copy-code"]');
  copy.click();
  await settle();
  assert.ok(copy.querySelector('[data-rp-icon="check"]'));
  assert.match(copy.textContent, /Copied/);
  await new Promise((resolve) => { setTimeout(resolve, 1300); });
  assert.ok(copy.querySelector('[data-rp-icon="copy"]'));
});

// ---- the way into the project's files ----

const OWN = [{ path_label: 'src/math.js', added: 1, removed: 1, edits: 1, diff: { path_label: 'src/math.js', unified: '@@ -1 +1 @@\n-a\n+b' } }];
const PROJECT = { project_id: 'p1', name: 'Bike shop site' };

// The chat room with the PC's files switch as the test says, and what its header last offered.
async function withFiles({ own = [], changes, on = true, snap = {} } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="host"></div></body>');
  const state = createRemoteState({ storage: { getItem: () => null, setItem() {}, removeItem() {} } });
  state.set({ sessions: [ROW], bootstrap: { models: [], projects: [PROJECT], capabilities: { files: on } } });
  const world = { asked: 0, headers: [], opened: [], snap: snapshot({ session: { ...ROW, project_id: 'p1' }, session_changes: own, ...snap }) };
  const transport = {
    async command(operation) {
      if (operation === 'sessions.snapshot') return JSON.parse(JSON.stringify(world.snap));
      if (operation !== 'files.changes') return {};
      world.asked += 1;
      return changes(world.asked);
    },
  };
  const view = createChatRoomView({
    state, transport, jt, env: { deltaRenderMs: 0 },
    nav: { go: (...args) => world.opened.push(args), back() {}, setHeader: (header) => world.headers.push(header), refresh: async () => {} },
  });
  view.mount(dom.window.document.getElementById('host'), { session_id: SESSION });
  await settle();
  const button = () => world.headers.at(-1).trailing || null;
  const event = (kind) => view.onEvent({ type: kind, session_id: SESSION, data: { stream_id: 'st1' } });
  return { world, view, button, event };
}

const said = (w) => w.button().getAttribute('aria-label');
const filesList = (count, extra = {}) => ({ files: Array.from({ length: count }, (_, i) => ({ path: `f${i}`, in_chat: true })), truncated: false, ...extra });

test('Changes has no number until the PC answers, then every changed file of the project', async () => {
  const answer = gate();
  const w = await withFiles({ own: OWN, changes: () => answer.promise });
  assert.equal(said(w), 'Changes');
  answer.resolve(filesList(3));
  await settle();
  assert.equal(said(w), 'Changes, 3 files');
  assert.equal(w.button().querySelector('.rp-count').textContent, '3');
  assert.ok(w.button().querySelector('[data-rp-icon="diff"]'));
  w.button().click();
  assert.deepEqual(w.world.opened, [['files', {
    session_id: SESSION, tab: 'changes', name: 'Bike shop site', own: OWN, backTo: { route: 'chat', params: { session_id: SESSION } },
  }]]);
  const capped = await withFiles({ own: OWN, changes: () => filesList(200, { truncated: true }) });
  assert.equal(said(capped), 'Changes, 200+ files');
  assert.equal(capped.button().querySelector('.rp-count').textContent, '200+');
});

test('a chat that edited nothing offers Files once the PC answers, and a chat with no folder offers nothing', async () => {
  const answer = gate();
  const w = await withFiles({ changes: () => answer.promise });
  assert.equal(w.button(), null);
  answer.resolve(filesList(0));
  await settle();
  assert.equal(said(w), 'Files');
  assert.ok(w.button().querySelector('[data-rp-icon="folder"]'));
  assert.equal(w.button().querySelector('.rp-count'), null);
  w.button().click();
  assert.equal(w.world.opened[0][1].tab, 'all');
  for (const own of [[], OWN]) {
    const none = await withFiles({ own, changes: () => ({ files: [], truncated: false, git: false, folder: false }) });
    assert.equal(none.button(), null);
  }
});

test('with the switch off on the PC the button is there only for the chat\'s own edits, with its own number', async () => {
  const off = await withFiles({ own: OWN, on: false, changes: () => filesList(9) });
  assert.equal(said(off), 'Changes, 1 file');
  assert.equal(off.world.asked, 0);
  assert.equal((await withFiles({ on: false, changes: () => filesList(9) })).button(), null);
  const refused = await withFiles({ changes: () => { throw Object.assign(refusal('desktop_only'), { detail: 'files_off' }); } });
  assert.equal(refused.button(), null);
});

test('the PC is asked after a turn finishes, never while one runs and never twice at once', async () => {
  const busy = await withFiles({ changes: () => filesList(1), snap: { active_turn: running().active_turn, work: running().work } });
  assert.equal(busy.world.asked, 0, 'not while the turn streams');
  busy.world.snap = { ...busy.world.snap, active_turn: null, work: null };
  busy.event('turn_finished');
  await settle();
  assert.equal(busy.world.asked, 1);
  const answers = [gate(), gate()];
  const w = await withFiles({ changes: (nth) => answers[nth - 1].promise });
  w.event('turn_finished');
  await settle();
  assert.equal(w.world.asked, 1, 'the first is still on its way');
  answers[0].resolve(filesList(1));
  await settle();
  assert.equal(w.world.asked, 2);
  answers[1].resolve(filesList(2));
  await settle();
  assert.equal(said(w), 'Files');
});
