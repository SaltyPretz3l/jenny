'use strict';

// Messages that wait for a reply to end, and what can be done with one message (row 277, Wave 2): the queue line and
// its sheet, the More button, long press, edit, new reply and branch.
// new-test-file: the chat test files are at the 600-line cap, and this is a new surface of the chat screen.

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

// The sheets of one chat belong to other files; here only that the chat opens and closes them is of interest.
const opened = [];
function stub(name, exports) {
  const id = require.resolve(`../../renderer/remote/views/${name}`);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
stub('chat-actions', {
  createChatActions: () => ({
    open(doc, host, session, extras) { opened.push({ name: 'actions', session, extras }); },
    close() { opened.push({ name: 'actions-closed' }); },
  }),
});
stub('chat-how', { openChatHow: (doc, host, options) => { opened.push({ name: 'how', options }); return () => opened.push({ name: 'how-closed' }); } });
stub('chat-work', { openChatWork: (doc, host, options) => { opened.push({ name: 'work', options }); return () => opened.push({ name: 'work-closed' }); } });

const { createRemoteState } = require('../../renderer/remote/remote-state');
const { jt } = require('../../renderer/remote/remote-i18n');
const { createChatRoomView } = require('../../renderer/remote/views/chat-room-view');

const SESSION = 'sess_one';
const ROW = { session_id: SESSION, title: 'Tax notes', run_mode: 'ask', model: 'mock-v1' };
const HOSTILE = '<img src=x onerror=alert(1)>';

const settle = () => new Promise((resolve) => { setTimeout(resolve, 5); });
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const msg = (id, role, text, extra = {}) => ({ message_id: id, role, created_at: '2026-12-09T10:00:00Z', text, plain: true, ...extra });
const waiting = (id, text, extra = {}) => ({ work_id: id, revision: 1, state: 'waiting', text, can_edit: true, ...extra });

const conversation = () => [
  msg('m1', 'user', 'Fix the rounding.'),
  msg('m2', 'assistant', 'Done.'),
  msg('m3', 'user', 'And the totals.'),
  msg('m4', 'assistant', 'Totals fixed.'),
];

function snapshot(overrides = {}) {
  return {
    session: { ...ROW },
    messages: conversation(),
    has_more: false,
    active_turn: null,
    queue: [],
    preferences: { model: 'mock-v1', run_mode: 'ask' },
    ...overrides,
  };
}

const running = (extra = {}) => snapshot({
  active_turn: { stream_id: 'st1', turn_id: 't1', state: 'streaming', started_at: '' },
  work: { work_id: 'work_1', revision: 7, state: 'running' },
  ...extra,
});

const refusal = (reason, detail) => Object.assign(new Error(reason), { reason, detail });

async function rig({ snap = snapshot(), full = true, handlers = {} } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="host"></div></body>', { pretendToBeVisual: true });
  const doc = dom.window.document;
  const state = createRemoteState({ storage: { getItem: () => null, setItem() {}, removeItem() {} } });
  state.set({
    phase: 'ready', session: { capabilities: {} }, bootstrap: { models: [] }, sessions: [ROW], connection: 'open',
    full: full ? { state: 'on' } : null,
  });
  const world = { snap, calls: [], gone: [], headers: [], copied: [] };
  Object.defineProperty(dom.window.navigator, 'clipboard', { value: { writeText: async (text) => { world.copied.push(text); } }, configurable: true });
  let uploads = 0;
  // What the next upload waits for.
  const gate = { wait: null };
  const transport = {
    async command(operation, params) {
      world.calls.push({ operation, params });
      if (handlers[operation]) return handlers[operation](params, world);
      if (operation === 'sessions.snapshot') return JSON.parse(JSON.stringify(world.snap));
      if (['chat.send', 'chat.edit', 'chat.regenerate'].includes(operation)) return { stream_id: 'st2', turn_id: 't2', session_id: SESSION };
      return {};
    },
    async upload(args) {
      await gate.wait;
      uploads += 1;
      return { asset_id: `rasset_${'a'.repeat(16)}${uploads}`, kind: args.kind, name: args.name };
    },
  };
  const nav = {
    go: (...args) => { world.gone.push(args); }, back() {}, refresh: async () => {},
    // What the shell does with a header: its trailing part goes on screen.
    setHeader: (header) => {
      world.headers.push(header);
      const place = doc.getElementById('trailing') || doc.body.appendChild(Object.assign(doc.createElement('div'), { id: 'trailing' }));
      if (place.firstChild !== (header.trailing || null)) place.replaceChildren(...(header.trailing ? [header.trailing] : []));
    },
  };
  const host = doc.getElementById('host');
  const view = createChatRoomView({ state, transport, nav, jt, env: { deltaRenderMs: 0 } });
  const q = (selector) => doc.querySelector(selector);
  const all = (selector) => [...doc.querySelectorAll(selector)];
  const field = () => q('[data-role="field"] .inv-text-field-control');
  const type = (text, control = field()) => {
    control.value = text;
    control.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  };
  const click = async (selector) => {
    const node = q(selector);
    assert.ok(node, `${selector} is on screen`);
    node.click();
    await settle();
  };
  const push = async (next) => {
    world.snap = next;
    view.onEvent({ type: 'sessions_changed', session_id: '', data: { session_ids: [SESSION] } });
    await settle();
  };
  const photo = async () => {
    q('[data-action="plus"]').click();
    q('[data-row="photo"]').click();
    const input = q('input[type="file"][data-pick="photo"]');
    const file = new dom.window.File([new Uint8Array([0x89, 0x50])], 'IMG_1.png', { type: 'image/png' });
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    input.dispatchEvent(new dom.window.Event('change'));
    await settle();
  };
  const bubble = (text) => all('[data-from="you"]').find((node) => node.textContent === text);
  const press = (node, type_, at = { clientX: 10, clientY: 10 }) => node.dispatchEvent(new dom.window.MouseEvent(type_, { bubbles: true, cancelable: true, button: 0, ...at }));
  const menu = async (text) => { press(bubble(text), 'pointerdown', { button: 2 }); press(bubble(text), 'contextmenu'); await settle(); };
  const sent = (operation) => world.calls.filter((call) => call.operation === operation).map((call) => call.params);
  const problem = () => q('[data-role="field-error"]').textContent;
  view.mount(host, { session_id: SESSION });
  await settle();
  // Picks a file or records nothing: the chooser of the Add sheet.
  const attach = async (row, name, type_) => {
    q('[data-action="plus"]').click();
    q(`[data-row="${row}"]`).click();
    const input = q(`input[type="file"][data-pick="${row}"]`);
    Object.defineProperty(input, 'files', { value: [new dom.window.File([new Uint8Array([0x61])], name, { type: type_ })], configurable: true });
    input.dispatchEvent(new dom.window.Event('change'));
    await settle();
  };
  return { dom, doc, state, world, view, gate, attach, q, all, field, type, click, push, photo, bubble, press, menu, sent, problem };
}

// ---- waiting messages ----

test('while a reply runs, text can wait for it instead of steering it', async () => {
  const r = await rig({ snap: running(), full: false });
  assert.equal(r.q('[data-action="queue-send"]').hidden, true, 'nothing typed');
  r.type('Then run the tests');
  assert.equal(r.q('[data-action="queue-send"]').hidden, false);
  assert.equal(r.q('[data-action="queue-send"]').getAttribute('aria-label'), 'Send when she is done');
  assert.equal(r.q('[data-action="send"]').getAttribute('aria-label'), 'Steer');
  await r.click('[data-action="queue-send"]');
  assert.deepEqual(r.sent('chat.queue_add'), [{ session_id: SESSION, text: 'Then run the tests' }]);
  assert.equal(r.field().value, '');
});

test('a waiting message takes its attachments with it', async () => {
  const r = await rig({ snap: running() });
  await r.photo();
  r.type('Look at this after');
  await r.click('[data-action="queue-send"]');
  assert.equal(r.sent('chat.queue_add')[0].attachment_ids.length, 1);
  assert.equal(r.all('.rp-chip').length, 0);
});

test('a full queue keeps the text and its attachments and says why', async () => {
  const r = await rig({ snap: running(), handlers: { 'chat.queue_add': () => { throw refusal('invalid_request', 'queue_full'); } } });
  await r.photo();
  r.type('One more');
  await r.click('[data-action="queue-send"]');
  assert.equal(r.field().value, 'One more');
  assert.equal(r.all('.rp-chip').length, 1);
  assert.equal(r.problem(), '20 messages are waiting already.');
});

test('a file sent while she works waits in the queue; a picture still steers (JB-485)', async () => {
  const r = await rig({ snap: running() });
  await r.attach('file', 'notes.txt', 'text/plain');
  r.type('Read this');
  assert.equal(r.q('[data-action="send"]').getAttribute('aria-label'), 'Send when she is done');
  await r.click('[data-action="send"]');
  assert.deepEqual(r.sent('chat.steer'), []);
  assert.equal(r.sent('chat.queue_add')[0].attachment_ids.length, 1);
  assert.equal(r.all('.rp-chip').length, 0);
  await r.photo();
  r.type('This one now');
  await r.click('[data-action="send"]');
  assert.equal(r.sent('chat.steer')[0].attachment_ids.length, 1);
});

test('a refused steer keeps the attachment and says why (JB-485)', async () => {
  const r = await rig({ snap: running(), handlers: { 'chat.steer': () => { throw refusal('invalid_request', 'steer_images_only'); } } });
  await r.photo();
  r.type('Look');
  await r.click('[data-action="send"]');
  assert.equal(r.all('.rp-chip').length, 1);
  assert.equal(r.problem(), 'Only pictures can go with a change of course. Send it when she is done.');
  assert.equal(r.field().value, 'Look');
});

test('after a refusal that used up the upload, the file is sent up again (JB-485)', async () => {
  let full = true;
  const r = await rig({ snap: running(), handlers: { 'chat.queue_add': () => { if (full) throw refusal('invalid_request', 'queue_full'); return {}; } } });
  await r.attach('file', 'notes.txt', 'text/plain');
  r.type('One more');
  await r.click('[data-action="queue-send"]');
  full = false;
  await r.click('[data-action="queue-send"]');
  const [first, second] = r.sent('chat.queue_add').map((params) => params.attachment_ids[0]);
  assert.notEqual(second, first);
  assert.equal(r.all('.rp-chip').length, 0);
});

test('a steer takes away only what it sent: a file added meanwhile stays (JB-520)', async () => {
  let taken = null;
  const r = await rig({ snap: running(), handlers: { 'chat.steer': () => new Promise((resolve) => { taken = resolve; }) } });
  await r.photo();
  r.type('Look');
  await r.click('[data-action="send"]');
  await r.photo();
  let release = null;
  r.gate.wait = new Promise((resolve) => { release = resolve; });
  await r.photo();
  taken({});
  await settle();
  assert.equal(r.all('.rp-chip').length, 2, 'one ready and one on its way up');
  release();
  await settle();
  assert.equal(r.all('.rp-chip:not([aria-busy])').length, 2);
});

test('Ctrl+Enter sends nothing while a file uploads or a word is being composed (JB-521)', async () => {
  const r = await rig();
  const key = (extra) => r.field().dispatchEvent(new r.dom.window.KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true, ...extra }));
  r.type('Hello');
  key({ isComposing: true });
  key({ keyCode: 229 });
  let release = null;
  r.gate.wait = new Promise((resolve) => { release = resolve; });
  await r.photo();
  key({});
  await settle();
  assert.deepEqual(r.sent('chat.send'), []);
  release();
  await settle();
  key({});
  await settle();
  assert.equal(r.sent('chat.send')[0].attachment_ids.length, 1);
});

test('a send that needs Full control says so, not that only the PC can answer (JB-522)', async () => {
  const r = await rig({ handlers: { 'chat.send': () => { throw refusal('desktop_only', 'full_off'); } } });
  r.type('Hello');
  await r.click('[data-action="send"]');
  assert.equal(r.problem(), 'Needs Full control, which you turn on at your PC.');
});

test('a send that finds her busy offers both ways', async () => {
  const r = await rig({ handlers: { 'chat.send': () => { throw refusal('session_busy'); } } });
  r.type('Hello');
  await r.click('[data-action="send"]');
  assert.ok(r.q('[data-action="steer-offer"]'));
  await r.click('[data-action="queue-offer"]');
  assert.deepEqual(r.sent('chat.queue_add'), [{ session_id: SESSION, text: 'Hello' }]);
});

test('the waiting line and its sheet follow the snapshot, and hostile text stays text', async () => {
  const r = await rig({ snap: running(), full: false });
  assert.equal(r.q('[data-role="queue-line"]').hidden, true);
  await r.push(running({ queue: [waiting('w1', HOSTILE)] }));
  assert.match(r.q('[data-role="queue-line"]').textContent, /1 message waiting/);
  assert.ok(r.q('[data-role="queue-line"]').textContent.includes(HOSTILE));
  await r.click('[data-role="queue-line"]');
  assert.match(r.q('[data-role="sheet"]').textContent, /They are sent one by one, also after you press Stop\./);
  const first = r.q('[data-work-id="w1"]');
  await r.push(running({ queue: [waiting('w1', HOSTILE), waiting('w2', 'Second')] }));
  assert.match(r.q('[data-role="queue-line"]').textContent, /2 messages waiting/);
  assert.equal(r.all('[data-work-id]').length, 2);
  assert.equal(r.q('[data-work-id="w1"]'), first, 'an unchanged one keeps its node');
  assert.equal(r.all('img').length, 0);
  await r.push(running({ queue: [{ ...waiting('w3', ''), files: ['cat.png', HOSTILE] }] }));
  for (const where of ['[data-role="queue-line"]', '[data-work-id="w3"]']) assert.ok(r.q(where).textContent.includes(`Attached: cat.png, ${HOSTILE}`), where);
  assert.equal(r.all('img').length, 0);
  await r.push(running());
  assert.equal(r.q('[data-role="sheet"]:not([data-leaving] *)'), null);
  assert.equal(r.q('[data-role="queue-line"]').hidden, true);
});

test('a waiting message can be edited, taken back, or sent now after a restart', async () => {
  const queue = [waiting('w1', 'First'), waiting('w2', 'Second', { state: 'paused', revision: 4, can_edit: false })];
  const r = await rig({ snap: snapshot({ queue }) });
  await r.click('[data-role="queue-line"]');
  const [first, second] = r.all('[data-work-id]');
  assert.equal(second.querySelector('[data-action="queue-edit"]'), null);
  assert.ok(second.querySelector('[data-action="queue-remove"]'), 'any of them can be taken back');
  assert.match(second.textContent, /Waiting since Jenny was restarted/);
  first.querySelector('[data-action="queue-edit"]').click();
  r.type('First, changed', first.querySelector('textarea'));
  r.state.set({ connection: 'reconnecting' });
  assert.equal(first.querySelector('[data-action="queue-save"]').disabled, true);
  r.state.set({ connection: 'open' });
  await settle();
  assert.equal(first.querySelector('textarea').value, 'First, changed', 'a brief drop keeps what was typed');
  first.querySelector('[data-action="queue-save"]').click();
  await settle();
  assert.deepEqual(r.sent('chat.queue_edit'), [{ session_id: SESSION, work_id: 'w1', expected_revision: 1, text: 'First, changed' }]);
  const reads = r.sent('sessions.snapshot').length;
  first.querySelector('[data-action="queue-remove"]').click();
  await settle();
  assert.deepEqual(r.sent('chat.queue_remove'), [{ session_id: SESSION, work_id: 'w1', expected_revision: 1 }]);
  assert.ok(r.sent('sessions.snapshot').length > reads, 'read again');
  second.querySelector('[data-action="queue-resume"]').click();
  await settle();
  assert.deepEqual(r.sent('chat.resume'), [{ session_id: SESSION, work_id: 'w2', expected_revision: 4 }]);
});

test('one that had already started says so, also once none are left', async () => {
  const handlers = { 'chat.queue_remove': (params, world) => { world.snap = running(); throw refusal('stale_approval'); } };
  const r = await rig({ snap: running({ queue: [waiting('w1', 'First')] }), handlers });
  await r.click('[data-role="queue-line"]');
  await r.click('[data-action="queue-remove"]');
  assert.equal(r.q('[data-role="queue-line"]').hidden, true);
  assert.equal(r.problem(), 'She has started on that one.');
});

// ---- one message ----

test('without Full control nothing is new on a message or in the header', async () => {
  const r = await rig({ full: false });
  assert.equal(r.q('[data-action="chat-options"]'), null);
  assert.equal(r.q('[data-action="msg-more"]'), null);
  await r.menu('Fix the rounding.');
  assert.equal(r.q('[data-role="sheet"]'), null);
});

test('the More button opens the chat options, and they lead to how she works and to the jobs', async () => {
  opened.length = 0;
  const r = await rig();
  assert.equal(r.q('[data-action="chat-options"]').getAttribute('aria-label'), 'Chat options');
  await r.click('[data-action="chat-options"]');
  const actions = opened.find((entry) => entry.name === 'actions');
  assert.equal(actions.session.session_id, SESSION);
  actions.extras.how();
  assert.equal(opened.at(-1).name, 'how');
  assert.equal(opened.at(-1).options.busy(), false);
  opened.at(-1).options.onPreferences({ model: 'other', run_mode: 'ask' });
  assert.equal(opened.at(-1).name, 'how');
  actions.extras.work();
  assert.ok(opened.some((entry) => entry.name === 'how-closed'));
  assert.equal(opened.at(-1).name, 'work');
  r.view.unmount();
  assert.ok(opened.some((entry) => entry.name === 'work-closed'));
});

test('a long press opens one message, and moving the finger does not', async () => {
  const r = await rig();
  const node = r.bubble('Fix the rounding.');
  r.press(node, 'pointerdown');
  r.press(node, 'pointermove', { clientX: 10, clientY: 40 });
  await sleep(550);
  assert.equal(r.q('[data-role="sheet"]'), null);
  r.press(node, 'pointerdown');
  r.press(node, 'pointerup');
  await sleep(550);
  assert.equal(r.q('[data-role="sheet"]'), null);
  r.press(node, 'pointerdown');
  await sleep(550);
  assert.ok(r.q('[data-role="sheet"]'));
});

test('the choices depend on whose message it is, and a row the PC does not mark has none', async () => {
  const messages = [...conversation(), msg('m5', 'user', 'A steer', { plain: false }), msg('m6', 'user', 'Long one', { truncated: true })];
  const r = await rig({ snap: snapshot({ messages }) });
  const choices = () => r.all('[data-role="sheet"]:not([data-leaving] *) [data-choice]').map((node) => node.getAttribute('data-choice'));
  await r.menu('A steer');
  assert.deepEqual(choices(), []);
  await r.menu('Fix the rounding.');
  assert.deepEqual(choices(), ['copy', 'edit', 'branch', 'bookmark']);
  await r.click('[data-choice="copy"]');
  assert.deepEqual(r.world.copied, ['Fix the rounding.']);
  await r.menu('Long one');
  assert.deepEqual(choices(), ['copy', 'branch', 'bookmark']);
  await r.click('[data-action="sheet-close"]');
  await r.click('[data-action="msg-more"]');
  assert.deepEqual(choices(), ['copy', 'regenerate', 'branch', 'bookmark']);
});

test('while a reply runs only Copy can be used', async () => {
  const r = await rig();
  await r.menu('Fix the rounding.');
  await r.push(running());
  assert.equal(r.q('[data-choice="copy"]').disabled, false);
  assert.equal(r.q('[data-choice="edit"]').disabled, true);
  assert.equal(r.q('[data-choice="branch"]').disabled, true);
  assert.match(r.q('[data-choice="edit"]').textContent, /Jenny is still working here\./);
});

test('editing a message starts a reply, and what came after leaves the screen', async () => {
  const handlers = {
    'chat.edit': (params, world) => {
      world.snap = running({ messages: [msg('m1', 'user', params.text)] });
      return { stream_id: 'st2', turn_id: 't2', session_id: SESSION };
    },
  };
  const r = await rig({ handlers });
  await r.menu('Fix the rounding.');
  await r.click('[data-choice="edit"]');
  assert.match(r.q('[data-role="sheet"]:not([data-leaving] *)').textContent, /Everything after this message is replaced\./);
  const control = r.q('[data-role="edit-message"] textarea');
  assert.equal(control.value, 'Fix the rounding.');
  r.type('Fix the rounding properly.', control);
  await r.click('[data-action="edit-send"]');
  assert.deepEqual(r.sent('chat.edit'), [{ session_id: SESSION, message_id: 'm1', text: 'Fix the rounding properly.' }]);
  assert.deepEqual(r.all('[data-msg-id]').map((node) => node.getAttribute('data-msg-id')), ['m1']);
  assert.ok(r.bubble('Fix the rounding properly.'));
  assert.ok(r.q('[data-action="stop"]'), 'a turn is running');
});

test('an open editor cannot send while a reply runs', async () => {
  const r = await rig();
  await r.menu('Fix the rounding.');
  await r.click('[data-choice="edit"]');
  await r.push(running());
  assert.equal(r.q('[data-action="edit-send"]').disabled, true);
});

test('a new reply replaces the latest one', async () => {
  const handlers = {
    'chat.regenerate': (params, world) => {
      world.snap = running({ messages: conversation().slice(0, 3) });
      return { stream_id: 'st2', turn_id: 't2', session_id: SESSION };
    },
  };
  const r = await rig({ handlers });
  await r.click('[data-action="msg-more"]');
  await r.click('[data-choice="regenerate"]');
  assert.deepEqual(r.sent('chat.regenerate'), [{ session_id: SESSION }]);
  assert.equal(r.q('[data-msg-id="m4"]'), null);
});

test('a complete page drops the earlier rows the PC no longer has', async () => {
  const r = await rig({ snap: snapshot({ has_more: true }) });
  await r.push(snapshot({ messages: conversation().slice(2) }));
  assert.equal(r.q('[data-msg-id="m1"]'), null);
});

test('a refusal is worded, and a closed check says nothing', async () => {
  let error = refusal('invalid_request', 'cannot_edit');
  const r = await rig({ handlers: { 'chat.edit': () => { throw error; }, 'chats.branch': () => { throw refusal('invalid_request', 'cannot_branch'); } } });
  await r.menu('Fix the rounding.');
  await r.click('[data-choice="edit"]');
  await r.click('[data-action="edit-send"]');
  const note = () => r.q('[data-role="edit-message"] [role="status"]').textContent;
  assert.equal(note(), 'This message cannot be edited.');
  error = refusal('check_needed');
  await r.click('[data-action="edit-send"]');
  assert.equal(note(), '');
  await r.click('[data-action="sheet-close"]');
  await r.menu('Fix the rounding.');
  await r.click('[data-choice="branch"]');
  assert.equal(r.problem(), 'A new chat cannot start from here.');
});

test('branching opens the new chat', async () => {
  const session = { session_id: 'sess_new', title: HOSTILE };
  const r = await rig({ handlers: { 'chats.branch': () => ({ session }) } });
  await r.menu('And the totals.');
  await r.click('[data-choice="branch"]');
  assert.deepEqual(r.sent('chats.branch'), [{ session_id: SESSION, message_id: 'm3' }]);
  assert.deepEqual(r.world.gone, [['chat', { session_id: 'sess_new' }]]);
  assert.deepEqual(r.state.get().sessions.map((row) => row.session_id), ['sess_new', SESSION]);
});
