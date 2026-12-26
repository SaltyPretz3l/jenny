'use strict';

// What Jenny is doing in the phone's chat (row 277, owner's pick D4 A): one quiet line with her activity sprite, and
// the sheet it opens, which follows the turn and stays after it.
// new-test-file: a new renderer view (views/chat-activity.js); remote-pwa-chat.test.js and remote-pwa-chat-live.test.js
// are at the 600-line cap.

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const { createRemoteState } = require('../../renderer/remote/remote-state');
const { jt } = require('../../renderer/remote/remote-i18n');
const { createChatRoomView } = require('../../renderer/remote/views/chat-room-view');

const SESSION = 'sess_one';
const ROW = { session_id: SESSION, title: 'Tax notes', run_mode: 'ask', model: 'mock-v1', is_running: false, waiting_count: 0 };
const DIFF = { path_label: 'totals.js', unified: '--- a\n+++ b\n@@ -1 +1 @@\n-x\n+y', added: 1, removed: 1, truncated: false };

const settle = () => new Promise((resolve) => { setTimeout(resolve, 5); });
const msg = (id, role, text, extra = {}) => ({ message_id: id, role, created_at: '2026-12-09T10:00:00Z', text, ...extra });
const call = (callId, name, status, summary, diff) => ({ call_id: callId, tool_name: name, status, summary, ...(diff ? { diff } : {}) });
const toolRow = (id, ...args) => msg(id, 'assistant', '', { tool_calls: [call(...args)] });

function snapshot(overrides = {}) {
  return {
    session: { ...ROW },
    messages: [msg('m1', 'user', 'Fix the rounding.'), msg('m2', 'assistant', 'Done.')],
    has_more: false,
    active_turn: null,
    preferences: { model: 'mock-v1', run_mode: 'ask' },
    ...overrides,
  };
}

const running = (extra = {}) => snapshot({
  active_turn: { stream_id: 'st1', turn_id: 't1', state: 'streaming', started_at: '' },
  work: { work_id: 'work_1', revision: 7, state: 'running' },
  messages: [msg('m1', 'user', 'Fix the rounding.')],
  ...extra,
});

async function rig(snap) {
  // The sheet lies beside the shell, not inside the screen, so the page needs its .rp-app box.
  const dom = new JSDOM('<!doctype html><body><div class="rp-app"><div id="host"></div></div></body>');
  const doc = dom.window.document;
  const state = createRemoteState({ storage: { getItem: () => null, setItem() {}, removeItem() {} } });
  state.set({ bootstrap: { models: [] }, sessions: [ROW], inbox: [], connection: 'open' });
  const world = { snap };
  const transport = { async command(operation) { return operation === 'sessions.snapshot' ? JSON.parse(JSON.stringify(world.snap)) : {}; } };
  const nav = { go() {}, back() {}, setHeader() {}, refresh: async () => {} };
  const view = createChatRoomView({ state, transport, nav, jt, env: { deltaRenderMs: 0 } });
  view.mount(doc.getElementById('host'), { session_id: SESSION });
  await settle();
  const q = (selector) => doc.querySelector(selector);
  const all = (selector) => [...doc.querySelectorAll(selector)];
  const event = (kind, data = {}) => view.onEvent({ type: kind, session_id: SESSION, data: { stream_id: 'st1', ...data } });
  return {
    dom, doc, world, view, q, all, event,
    tool: (callId, name, status) => event('tool_changed', { call_id: callId, tool_name: name, status }),
    delta: (channel, text) => event('delta', { channel, text }),
    line: () => q('[data-role="work-slot"] [data-action="work-toggle"]'),
    async finish(next) { world.snap = next; event('turn_finished', { outcome: 'complete' }); await settle(); },
  };
}

const words = (node) => node.querySelector('.rp-work__label').textContent;
const shape = (node) => node.querySelector('.chat-sprite-dot').getAttribute('data-activity');
const steps = (r) => r.all('[data-role="sheet"] [data-role="step"]');
const stepWords = (node) => node.querySelector('.rp-timeline__words').textContent;

test('the live line says only what is happening now, on one sprite that changes its shape', async () => {
  const r = await rig(running());
  const line = r.line();
  assert.equal(line.getAttribute('aria-haspopup'), 'dialog');
  const sprite = line.querySelector('.rp-sprite');
  const now = (label, activity) => {
    assert.equal(r.line(), line);
    assert.equal(line.querySelector('.rp-sprite'), sprite, 'the sprite is never rebuilt');
    assert.equal(words(line), label);
    assert.equal(shape(line), activity);
  };
  now('Working', 'think');
  r.delta('thinking', 'Hmm.');
  now('Thinking', 'think');
  r.tool('c1', 'read_file', 'running');
  now('read file', 'search');
  r.tool('c2', 'run_command', 'pending_approval');
  now('run command', 'approve');
  r.tool('c2', 'run_command', 'completed');
  r.tool('c1', 'read_file', 'completed');
  r.delta('text', 'Here');
  now('Writing', 'write');
  r.world.snap = running({ active_turn: null, work: { work_id: 'work_1', revision: 8, state: 'paused' } });
  r.event('turn_started');
  await settle();
  now('Paused', 'wait');
});

test('a finished turn\'s line counts its steps beside a quiet icon for the last one, and a thought has none', async () => {
  for (const [name, iconName] of [['run_command', 'terminal'], ['edit_file', 'pen'], ['grep_files', 'search'], ['ask_user', 'check']]) {
    const r = await rig(snapshot({ messages: [msg('m1', 'user', 'Go'), toolRow('t1', 'c1', name, 'completed', 'it'), msg('m2', 'assistant', 'Done.')] }));
    const line = r.q('[data-action="work-toggle"]');
    assert.equal(words(line), '1 step');
    assert.equal(line.querySelector('.rp-sprite'), null);
    assert.ok(line.querySelector(`[data-rp-icon="${iconName}"]`), `${name} shows ${iconName}`);
    assert.equal(r.q('[data-action="pause"]'), null);
  }
  const thought = await rig(snapshot({ messages: [msg('m1', 'user', 'Go'), msg('m2', 'assistant', 'Done.', { thinking: 'Weighing it.' })] }));
  const line = thought.q('[data-action="work-toggle"]');
  assert.equal(words(line), 'Thought');
  assert.equal(line.querySelector('[data-rp-icon]:not([data-rp-icon="chevRight"])'), null);
  line.click();
  const item = thought.q('[data-role="sheet"] [data-role="thought"]');
  assert.equal(item.querySelector('[data-action="step-toggle"]').getAttribute('aria-expanded'), 'true', 'open when it is alone');
  assert.equal(item.querySelector('[data-role="thinking"]').textContent, 'Weighing it.');
});

test('the sheet follows the live turn: steps are added, change in place, and what was opened stays open', async () => {
  const messages = [msg('m1', 'user', 'Fix it'), toolRow('t1', 'c1', 'read_file', 'completed', 'cart.js'),
    toolRow('t2', 'c2', 'edit_file', 'completed', 'deposit.js', DIFF), toolRow('t3', 'c3', 'edit_file', 'completed', 'totals.js', DIFF),
    toolRow('t4', 'c4', 'run_command', 'running', 'npm test')];
  const r = await rig(running({ messages }));
  r.delta('thinking', 'Round once.');
  r.line().click();
  const sheet = r.q('[data-role="sheet"]');
  assert.equal(sheet.getAttribute('aria-label'), 'What Jenny did');
  assert.equal(sheet.querySelector('ol[data-role="steps"] > li').getAttribute('data-role'), 'thought', 'the thinking comes first');
  const thought = sheet.querySelector('[data-role="thought"] [data-action="step-toggle"]');
  assert.equal(thought.getAttribute('aria-expanded'), 'false', 'closed when there are steps');
  assert.deepEqual(steps(r).map(stepWords), ['cart.js', 'deposit.js', 'totals.js', 'npm test']);
  const [read, first, last, run] = steps(r);
  assert.equal(read.querySelector('button'), null, 'nothing more to show');
  assert.ok(read.querySelector('[data-rp-icon="search"]'));
  assert.equal(first.querySelector('button').getAttribute('aria-expanded'), 'false');
  assert.equal(last.querySelector('button').getAttribute('aria-expanded'), 'true', 'the last edit starts open');
  assert.ok(last.querySelector('[data-role="diff"]'));
  assert.equal(run.querySelector('.chat-sprite-dot').getAttribute('data-activity'), 'run');
  first.querySelector('button').click();
  const diff = first.querySelector('[data-role="diff"]');
  assert.ok(diff);

  r.tool('c4', 'run_command', 'error');
  r.tool('c5', 'write_file', 'running');
  assert.equal(steps(r).length, 5);
  assert.equal(steps(r)[1], first);
  assert.equal(steps(r)[3], run);
  assert.equal(run.querySelector('.rp-timeline__status').textContent, 'error');
  assert.equal(run.querySelector('.chat-sprite-dot'), null);
  assert.equal(steps(r)[4].querySelector('.chat-sprite-dot').getAttribute('data-activity'), 'make');
  assert.equal(first.querySelector('button').getAttribute('aria-expanded'), 'true');
  assert.equal(first.querySelector('[data-role="diff"]'), diff);
  first.querySelector('button').click();
  assert.equal(first.querySelector('button').getAttribute('aria-expanded'), 'false');
});

test('a reader at the bottom of the sheet stays there, and one further up is left alone', async () => {
  const r = await rig(running());
  r.tool('c1', 'read_file', 'running');
  r.line().click();
  const panel = r.q('[data-role="sheet"]');
  Object.defineProperty(panel, 'scrollHeight', { get: () => 400 + 100 * steps(r).length });
  Object.defineProperty(panel, 'clientHeight', { value: 400 });
  panel.scrollTop = 100;
  r.tool('c2', 'read_file', 'running');
  assert.equal(panel.scrollTop, 600);
  panel.scrollTop = 0;
  r.tool('c3', 'read_file', 'running');
  assert.equal(panel.scrollTop, 0);
});

test('the sheet stays after the turn with the finished steps, and goes with its chat', async () => {
  const r = await rig(running());
  r.tool('c1', 'edit_file', 'running');
  r.line().click();
  const sheet = r.q('[data-role="sheet"]');
  const [step] = steps(r);
  assert.equal(step.querySelector('button'), null);
  await r.finish(snapshot({
    messages: [msg('m1', 'user', 'Fix the rounding.'), toolRow('t1', 'c1', 'edit_file', 'completed', 'totals.js', DIFF), msg('m2', 'assistant', 'Done.')],
  }));
  assert.equal(r.line(), null);
  assert.equal(r.q('[data-role="sheet"]'), sheet);
  assert.equal(steps(r)[0], step);
  assert.equal(stepWords(step), 'totals.js');
  assert.equal(step.querySelector('.chat-sprite-dot'), null);
  assert.equal(step.querySelector('button').getAttribute('aria-expanded'), 'true');
  r.view.unmount();
  assert.equal(r.q('[data-role="sheet"]'), null);

  const gone = await rig(running());
  gone.line().click();
  assert.match(gone.q('[data-role="sheet"]').textContent, /Waiting for model output…/);
  gone.event('session_gone');
  assert.equal(gone.q('[data-role="sheet"]'), null);
});

test('a sheet opened on one turn stays with it when the next turn begins first', async () => {
  const r = await rig(running());
  r.delta('thinking', 'Round once.');
  r.tool('c1', 'read_file', 'completed');
  r.line().click();
  assert.equal(steps(r).length, 1);
  r.event('delta', { stream_id: 'st2', channel: 'thinking', text: 'Something else.' });
  r.event('tool_changed', { stream_id: 'st2', call_id: 'c9', tool_name: 'run_command', status: 'running' });
  assert.deepEqual(steps(r).map(stepWords), ['read file']);
  assert.doesNotMatch(r.q('[data-role="sheet"]').textContent, /Something else/);
});

test('a thought that grows is added to in place, and closing a finished turn\'s sheet leaves the focus on its line', async () => {
  const r = await rig(running());
  r.delta('thinking', 'Round');
  r.line().focus();
  r.line().click();
  const thought = r.q('[data-role="thinking"]');
  const words1 = thought.firstChild;
  r.delta('thinking', ' once.');
  assert.equal(thought.textContent, 'Round once.');
  assert.equal(thought.firstChild, words1);
  await r.finish(snapshot({
    messages: [msg('m1', 'user', 'Go'), toolRow('t1', 'c1', 'read_file', 'completed', 'a.js'), msg('m2', 'assistant', 'Done.')],
  }));
  r.q('[data-action="sheet-close"]').click();
  assert.equal(r.doc.activeElement, r.q('#host [data-action="work-toggle"]'));
});
