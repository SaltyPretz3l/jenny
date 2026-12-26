'use strict';

// new-test-file: the phone's screens for Full control's permissions (row 277, Wave 1); the chat and inbox files are at the line cap.
// Always allow, Show all, a plan built in Auto, the mode sheet's Auto, Full Auto and PC tools, and the live picture.

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const { createRemoteState } = require('../../renderer/remote/remote-state');
const { jt } = require('../../renderer/remote/remote-i18n');
const { createChatRoomView } = require('../../renderer/remote/views/chat-room-view');
const { createApprovalView, createPlanView } = require('../../renderer/remote/views/approval-view');
const { createCheckedTransport } = require('../../renderer/remote/remote-check');

const DIGEST = 'ab'.repeat(32);
const IDS = { session_id: 's1', stream_id: 'st1', approval_id: 'ap1', call_id: 'c1', decision_revision: 'dec_abcdefghijklmnopqrst', input_digest: DIGEST };
const CARD = {
  ...IDS, kind: 'approval', session_title: 'Notes', tool_name: 'run_command', summary: 'npm test', is_plan: false, can_allow: true, diff: null,
  exact: { fields: [{ name: 'command', text: 'npm test' }], complete: true }, always: { kind: 'prefix', text: 'npm test' },
};
const pages = [];
test.afterEach(() => { for (const dom of pages.splice(0)) dom.window.close(); });
const settle = () => new Promise((resolve) => { setTimeout(resolve, 5); });

function rig(create, { item = null, full = true, handlers = {} } = {}) {
  // In view, as a phone in the hand is: a hidden page asks for no picture.
  const dom = new JSDOM('<!doctype html><body><div id="host"></div></body>', { pretendToBeVisual: true });
  pages.push(dom);
  const doc = dom.window.document;
  const state = createRemoteState({ storage: { getItem: () => null, setItem() {}, removeItem() {} } });
  state.set({
    phase: 'ready', session: { transport: 'loopback_https', capabilities: {} }, bootstrap: { models: [] }, sessions: [{ session_id: 's1', title: 'Notes' }],
    inbox: item ? [item] : [], connection: 'open', full: { state: full ? 'on' : 'off' },
  });
  const calls = [];
  const transport = {
    async command(operation, params) {
      calls.push({ operation, params });
      return handlers[operation] ? handlers[operation](params) : {};
    },
  };
  const nav = { go() {}, back() {}, setHeader() {}, refresh: async () => {} };
  const host = doc.getElementById('host');
  const view = create({ state, transport, nav, jt, env: { deltaRenderMs: 0 } });
  const q = (selector) => doc.querySelector(selector);
  const mount = async (params) => { view.mount(host, params); await settle(); };
  const tap = async (selector) => { q(selector).click(); await settle(); };
  return { doc, q, calls, mount, tap, view, sent: (operation) => calls.filter((call) => call.operation === operation).map((call) => call.params) };
}

function chatRig(preferences, { session = {}, handlers = {}, active = null } = {}) {
  return rig(createChatRoomView, {
    handlers: {
      'sessions.snapshot': () => ({
        session: { session_id: 's1', title: 'Notes', run_mode: 'ask', model: '', ...session }, messages: [], has_more: false, active_turn: active,
        pending: { approvals: [], questions: [], parked: [] }, preferences: { model: '', run_mode: 'ask', ...preferences },
      }),
      ...handlers,
    },
  });
}

test('Always allow says what it covers and sends the card it was drawn from', async () => {
  const page = rig(createApprovalView, { item: CARD });
  await page.mount({ key: 'approval:ap1' });
  assert.match(page.q('[data-role="rule"]').textContent, /Commands in this project that start with npm test/);
  assert.equal(page.q('[data-role="desk-only"]'), null);
  await page.tap('[data-action="always-allow"]');
  assert.deepEqual(page.sent('approval.resolve'), [{ ...IDS, decision: 'always_allow' }]);

  const { always: _none, ...plain } = CARD;
  const other = rig(createApprovalView, { item: plain, full: false });
  await other.mount({ key: 'approval:ap1' });
  assert.equal(other.q('[data-action="always-allow"]'), null);
  assert.match(other.q('[data-role="desk-only"]').textContent, /set on the desktop/);
});

test('Show all: parts in one block, and both Allow buttons wait for the last one', async () => {
  const item = { ...CARD, can_allow: false, show_all: true, exact: { fields: [{ name: 'command', text: 'aaa' }], complete: false } };
  const parts = ['aaa<b>', 'bbb'];
  const page = rig(createApprovalView, { item, handlers: { 'approval.text': ({ part }) => ({ part, parts: 2, text: parts[part] }) } });
  await page.mount({ key: 'approval:ap1' });
  const locked = () => ['allow-once', 'always-allow'].map((id) => page.q(`[data-action="${id}"]`).disabled);
  assert.deepEqual(locked(), [true, true]);
  await page.tap('[data-action="show-all"]');
  assert.deepEqual(locked(), [true, true]);
  assert.match(page.q('[data-action="show-all"]').textContent, /2 of 2/);
  await page.tap('[data-action="show-all"]');
  assert.deepEqual(locked(), [false, false]);
  assert.equal(page.q('[data-role="whole-text"]').textContent, 'aaa<b>bbb');
  assert.equal(page.q('[data-action="show-all"]'), null);
  assert.deepEqual(page.sent('approval.text'), [{ ...IDS, part: 0 }, { ...IDS, part: 1 }]);
});

test('a plan can be built in Auto only from a phone with Full control', async () => {
  const item = { ...CARD, is_plan: true, tool_name: 'exit_plan_mode', summary: 'Do it' };
  const page = rig(createPlanView, { item });
  await page.mount({ key: 'approval:ap1' });
  await page.tap('[data-action="plan-approve-auto"]');
  assert.deepEqual([page.sent('plan.decide')[0].decision, page.sent('plan.decide')[0].input_digest], ['approve_auto', DIGEST]);
  const other = rig(createPlanView, { item, full: false });
  await other.mount({ key: 'approval:ap1' });
  assert.equal(other.q('[data-action="plan-approve-auto"]'), null);
});

test('the mode sheet: Auto, Full Auto in the Jenny chat, and the PC tools; greyed with the reason without Full control', async () => {
  const tools = { computer: { on: false, available: true }, browser: { on: false, available: false }, locked: true };
  const page = chatRig({ pc_tools: tools, full_auto: { available: true, armed: false } }, {
    session: { is_primary_jenny: true },
    handlers: { 'full_auto.arm': () => ({ preferences: { run_mode: 'auto', full_auto: { available: true, armed: true } } }), 'full_auto.disarm': () => ({ full_auto: { available: true, armed: false } }) },
  });
  await page.mount({ session_id: 's1' });
  assert.equal(page.q('[data-role="pc-line"]').hidden, true);
  await page.tap('[data-action="mode"]');
  assert.equal(page.q('[data-tool="browser"]').disabled, true);
  assert.match(page.q('[data-tool="computer"]').textContent, /Your PC is locked/);
  await page.tap('[data-tool="computer"]');
  assert.deepEqual(page.sent('sessions.preferences'), [{ session_id: 's1', tools: { computer: true } }]);
  await page.tap('[data-action="mode"]');
  await page.tap('[data-mode="full_auto"]');
  assert.deepEqual(page.sent('full_auto.arm'), [{ session_id: 's1' }]);
  assert.match(page.q('[data-role="pc-line"]').textContent, /Full Auto is on/);
  await page.tap('[data-action="full-auto-off"]');
  assert.equal(page.q('[data-role="pc-line"]').hidden, true);
  page.view.unmount();

  const plain = chatRig({ full_auto: { available: true, armed: true } }, { session: { is_primary_jenny: true, desktop_only_tools: ['browser_use'] } });
  await plain.mount({ session_id: 's1' });
  assert.equal(plain.q('[data-action="full-auto-off"]').hidden, false, 'any phone may turn it off');
  assert.equal(plain.q('[data-action="pc-look"]').hidden, true);
  await plain.tap('[data-action="mode"]');
  for (const row of ['[data-mode="auto"]', '[data-mode="full_auto"]', '[data-tool="browser"]', '[data-tool="computer"]']) {
    assert.equal(plain.q(row).disabled, true, row);
    assert.match(plain.q(row).textContent, /Needs Full control/, row);
  }
  assert.equal(plain.q('[data-tool="browser"]').getAttribute('aria-pressed'), 'true', 'it still says what the PC set');
  plain.view.unmount();
});

test('Look shows the latest picture, and Stop there stops the turn', async () => {
  const tools = { computer: { on: false, available: true }, browser: { on: true, available: true }, locked: false };
  const page = chatRig({ pc_tools: tools }, {
    active: { stream_id: 'st1', started_at: '2026-12-24T10:00:00Z' },
    handlers: { 'pc.picture': () => ({ kind: 'browser', tag: 'ab', picture: 'data:image/jpeg;base64,QUJD', locked: false }) },
  });
  await page.mount({ session_id: 's1' });
  await page.tap('[data-action="pc-look"]');
  assert.equal(page.q('.rp-pcshot').getAttribute('src'), 'data:image/jpeg;base64,QUJD');
  await page.tap('[data-action="pc-stop"]');
  assert.deepEqual(page.sent('chat.stop'), [{ session_id: 's1', stream_id: 'st1' }]);
  page.view.unmount();
});

test('a check that was closed leaves the mode as it was, with nothing said', async () => {
  const refuse = async () => { throw Object.assign(new Error('x'), { reason: 'check_needed' }); };
  const asked = [];
  const transport = createCheckedTransport({ command: refuse }, { jt, ask: async (why) => { asked.push(why); return false; } });
  await assert.rejects(transport.command('full_auto.arm', { session_id: 's1' }), { reason: 'check_needed' });
  assert.match(asked[0], /without asking you, until you turn it off/);
  // An open terminal has ended with its check, so there is nothing to allow.
  await assert.rejects(transport.command('terminal.read', {}), { reason: 'check_needed' });
  assert.equal(asked.length, 1);
  const page = chatRig({ pc_tools: { computer: { on: false, available: true }, browser: { on: false, available: true }, locked: false } }, { handlers: { 'sessions.preferences': refuse } });
  await page.mount({ session_id: 's1' });
  await page.tap('[data-action="mode"]');
  await page.tap('[data-mode="auto"]');
  assert.equal(page.q('[data-role="field-error"]').textContent, '');
  assert.equal(page.q('[data-action="mode"]').getAttribute('aria-label'), 'Mode: Ask');
  page.view.unmount();
});
