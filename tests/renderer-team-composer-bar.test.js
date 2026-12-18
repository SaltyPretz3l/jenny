'use strict';

// new-test-file: a new surface (renderer/team/renderer-team-composer-bar.js: the channel composer's left/right groups, footer rule,
// Ask Jenny sparkle and the @Jenny cue; audit C1, C2, 4a C5, X8). tests/renderer-team-composer.test.js (592 lines) is at its cap.
// Real composer over the harness window; the host side is faked here as in tests/renderer-team-channel-controls.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const barModule = require('../renderer/team/renderer-team-composer-bar');
const { OTHER, CHAN, DOT, harness, type } = require('./helpers/team-settings-harness');

const PEOPLE = { member_me: 'Olive', member_maya: 'Maya', member_dot: 'Dot' };
const ctxOf = (over = {}) => ({ me: 'member_me', canWrite: true, kind: 'team', project: null, direct: false, channelName: 'team', channelId: CHAN, teamId: OTHER,
  nameOf: (id) => PEOPLE[id] || 'Former member', knownName: (id) => (id === 'jenny' ? 'Jenny' : PEOPLE[id] || ''),
  author: (a) => ({ name: PEOPLE[a.member_id] || 'Former member', initial: '' }), conversationTitleOf: () => '', openConversation: async () => true,
  online: true, state: 'online', locked: false, archived: false, ownerName: '', channelTitle: '#team', othersOf: () => null,
  people: [{ member_id: 'member_me', display_name: 'Olive' }, { member_id: 'member_maya', display_name: 'Maya' }], ...over });
const POOL = { nodes: [{ node_id: 'node_AAAAAAAAAAAAAAAA', member_id: DOT, label: 'Tower', online: true, paused: false, busy_slots: 0, slots: 1,
  models: [{ name: 'qwen3:14b', thinking: true }] }], team_model: 'qwen3:14b', automatic_model: null };
const JENNY = { model: null, reasoning_effort: null, read_files: true };
const DM = { direct: true, kind: 'dm', channelId: 'dm_x', channelTitle: 'Maya', othersOf: () => ['member_maya'] };

function boxWith(t, h, { ctx = ctxOf(), threadRootId = null } = {}) {
  const root = h.window.document.createElement('div');
  h.window.document.body.append(root);
  const row = { channel_id: ctx.channelId, kind: ctx.kind, jenny: JENNY, jenny_log: [] };
  const writes = { call: async () => ({ ok: true, text: '' }), post: async () => ({ ok: true, entry_id: 'out_1' }) };
  const composer = require('../renderer/team/renderer-team-composer').createComposer({ root, chat: { typing: () => [], channel: () => row }, teamId: OTHER, channelId: ctx.channelId,
    ctx: () => ctx, writes, threadRootId, listen: () => () => {}, pool: () => POOL });
  t.after(() => composer.dispose());
  const q = (selector) => root.querySelector(selector);
  return { root, q, input: () => q('.team-composer__input'), ask: () => q('[data-team-composer="ask"]'), send: () => q('[data-team-composer="send"]'),
    box: () => q('.team-composer'), foot: () => q('.team-composer__meta-foot'), hint: () => q('.team-composer__hint') };
}
const env = (t) => { const h = harness({ show: false }); t.after(h.restore); return h; };
// What a group holds, in order: each control by its data key, the divider, or the chip it is.
const kinds = (group) => [...group.querySelectorAll('[data-team-composer], .team-composer__sep, .team-conv-ctl')].map((el) => el.dataset.teamComposer
  || (el.classList.contains('team-composer__sep') ? 'sep' : el.classList.contains('team-conv-ctl--tools') ? 'tools' : 'model'));
const labelOf = (button) => button.querySelector('.team-composer__btn-label').textContent;

// ------------------------------------------------------------------ the groups and the footer

test('a channel bar is a left group (insert icons, divider, Tools) and a right group (model, Ask Jenny, Send); the hint is the footer under the box', (t) => {
  const b = boxWith(t, env(t));
  const bar = b.q('.team-composer__bar');
  assert.deepEqual([...bar.children].map((el) => el.className), ['team-composer__left-group', 'team-composer__right-group']);
  assert.deepEqual(kinds(bar.children[0]), ['mention', 'refs', 'code', 'attach', 'sep', 'tools']);
  assert.deepEqual(kinds(bar.children[1]), ['model', 'ask', 'send']);
  assert.equal(b.q('.team-composer__sep').getAttribute('aria-hidden'), 'true');
  assert.equal(bar.querySelector('.team-composer__hint'), null, 'the hint is not in the bar');
  assert.equal(b.box().contains(b.foot()), false, 'the footer is under the box, not in it');
  assert.equal(b.box().nextElementSibling, b.foot());
  assert.equal(b.hint().parentElement, b.foot());
  assert.equal(b.hint().getAttribute('role'), 'status');
  assert.equal(b.hint().classList.contains('team-composer__foot-rule'), true);
  assert.equal(b.hint().textContent, 'Enter sends · Ctrl+Enter asks Jenny', 'the full rule, in the DOM and so in the accessible description');
});

test('a direct conversation keeps the groups with no divider and no Jenny chips, and its footer says what it always did', (t) => {
  const b = boxWith(t, env(t), { ctx: ctxOf(DM) });
  const bar = b.q('.team-composer__bar');
  assert.deepEqual(kinds(bar.children[0]), ['mention', 'refs', 'code', 'attach']);
  assert.deepEqual(kinds(bar.children[1]), ['send']);
  assert.equal(b.q('.team-composer__sep'), null);
  assert.equal(b.ask(), null);
  assert.equal(b.hint().textContent, 'Markdown · Enter to send');
  assert.equal(b.box().nextElementSibling, b.foot());
  assert.equal(labelOf(b.send()), 'Send');
});

test('a thread column composer has the same groups and a footer under its box', (t) => {
  const b = boxWith(t, env(t), { threadRootId: 'msg_root' });
  assert.deepEqual(kinds(b.q('.team-composer__right-group')), ['model', 'ask', 'send']);
  assert.equal(b.box().nextElementSibling, b.foot());
  assert.equal(b.root.querySelectorAll('.team-composer__hint').length, 1);
});

test('one hint per composer: its id is its own, the text area is described by it, and redraws never add a second status line', (t) => {
  const h = env(t);
  const one = boxWith(t, h);
  const two = boxWith(t, h);
  assert.notEqual(one.hint().id, two.hint().id);
  assert.ok(one.hint().id);
  assert.equal(one.input().getAttribute('aria-describedby'), one.hint().id);
  for (const text of ['a', '@jenny a', 'a', '@jenny', '']) type(h, text, one.input());
  assert.equal(one.root.querySelectorAll('.team-composer__hint').length, 1);
  assert.equal(one.root.querySelectorAll('.team-composer__meta-foot').length, 1);
  assert.equal(one.foot().querySelectorAll('[role="status"]').length, 1, 'the footer holds one status line: the hint');
  assert.equal(one.box().querySelectorAll('[role="status"]:not([hidden])').length, one.box().querySelectorAll('.team-staged__live').length, 'the box holds no status line of its own beyond the attachments\' live note');
});

// ------------------------------------------------------------------ Ask Jenny, the sparkle and the cue

test('Ask Jenny is a tinted button with a sparkle and a label child', (t) => {
  const b = boxWith(t, env(t));
  assert.equal(b.ask().classList.contains('team-ask-btn'), true);
  assert.equal(b.ask().querySelectorAll('.team-ask-btn__icon svg').length, 1);
  assert.equal(labelOf(b.ask()), 'Ask Jenny');
  assert.equal(b.ask().textContent.trim(), 'Ask Jenny');
});

test('a draft that asks Jenny marks the box and turns Send into a primary Ask Jenny with one sparkle, however often the destination changes', (t) => {
  const h = env(t);
  const b = boxWith(t, h);
  const input = b.input();
  const send = b.send();
  assert.equal(b.box().classList.contains('team-composer--asking'), false);
  for (let round = 0; round < 3; round += 1) {
    type(h, 'hello @Jenny', input);
    assert.equal(b.box().classList.contains('team-composer--asking'), true, 'round ' + round);
    assert.equal(b.box().dataset.askingJenny, 'true');
    assert.equal(b.send(), send, 'the same Send button, redrawn in place');
    assert.equal(send.classList.contains('team-ask-primary'), true);
    assert.equal(send.querySelectorAll('.team-ask-btn__icon svg').length, 1, 'one sparkle');
    assert.equal(labelOf(send), 'Ask Jenny');
    assert.equal(b.ask(), null, 'the separate button goes');
    assert.equal(b.hint().textContent, 'Enter asks Jenny');
    type(h, 'hello', input);
    assert.equal(b.box().classList.contains('team-composer--asking'), false);
    assert.equal(b.box().hasAttribute('data-asking-jenny'), false);
    assert.equal(send.classList.contains('team-ask-primary'), false);
    assert.equal(send.querySelector('.team-ask-btn__icon'), null);
    assert.equal(labelOf(send), 'Send');
    assert.equal(b.ask().querySelectorAll('.team-ask-btn__icon svg').length, 1, 'Ask Jenny is back with its sparkle');
  }
  assert.equal(b.input(), input, 'the text area is never replaced');
});

test('a token typed where she cannot be asked (a direct conversation) shows no cue', (t) => {
  const h = env(t);
  const b = boxWith(t, h, { ctx: ctxOf(DM) });
  type(h, 'hi @Jenny', b.input());
  assert.equal(b.box().classList.contains('team-composer--asking'), false);
  assert.equal(labelOf(b.send()), 'Send');
});

// ------------------------------------------------------------------ the bar module

test('the bar module: slots go in each group on their own, with no hint in the document; asking is set in place', (t) => {
  const h = env(t);
  const root = h.window.document.createElement('div');
  h.window.document.body.append(root);
  root.innerHTML = '<p class="team-composer__scope"></p><div class="team-composer"><div class="team-composer__bar">'
    + barModule.groupsHtml('<button data-team-composer="mention"></button>', '<button data-team-composer="send"><span class="team-composer__btn-label">Send</span></button>') + '</div></div>';
  const bar = barModule.createBar(root);
  bar.ensureSlots(true);
  bar.ensureSlots(true);
  assert.deepEqual(kinds(root.querySelector('.team-composer__left-group')), ['mention', 'sep']);
  assert.equal(root.querySelectorAll('[data-team-box]').length, 4);
  assert.equal(root.querySelector('.team-composer__right-group').firstElementChild.dataset.teamBox, 'model');
  bar.drawSlot('tools', '<b id="x">1</b>');
  bar.drawSlot('tools', '<b id="x">1</b>');
  assert.equal(root.querySelectorAll('#x').length, 1);
  const send = root.querySelector('[data-team-composer="send"]');
  for (let n = 0; n < 3; n += 1) { bar.setSend(send, 'Ask Jenny', true); bar.setSend(send, 'Send', false); }
  bar.setSend(send, 'Ask Jenny', true);
  assert.equal(send.querySelectorAll('.team-ask-btn__icon').length, 1);
  assert.equal(labelOf(send), 'Ask Jenny');
  bar.ensureSlots(false);
  assert.equal(root.querySelector('.team-composer__sep'), null);
  assert.equal(root.querySelectorAll('[data-team-box]').length, 0);
});

test('channel composer popovers patch in place on Thinking changes and @ mention arrows update selection in place and scroll into view', async (t) => {
  const h = env(t);
  const b = boxWith(t, h);
  const pill = b.q('[id$="teamConvModelPill"]');
  pill.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  const pop = b.q('.composer-model-popover');
  const seg = pop.querySelector('[data-inv-segmented="teamPrefEffort"]');
  const high = seg.querySelector('[data-value="high"]');
  high.focus();
  high.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(b.q('.composer-model-popover'), pop, 'channel Model popover stays mounted in place');
  assert.equal(b.q('[data-inv-segmented="teamPrefEffort"]'), seg, 'channel Thinking control stays mounted in place');
  assert.equal(h.window.document.activeElement, high, 'focus stays on the Thinking option');

  // Channel @ mention menu keeps its option nodes on ArrowDown and calls scrollIntoView.
  b.q('[data-team-composer="mention"]').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  const opts = [...b.q('.team-menu--mention').querySelectorAll('[role="option"]')];
  assert.ok(opts.length >= 2);
  let scrolled = null;
  opts.forEach((el) => { el.scrollIntoView = (arg) => { scrolled = { el, arg }; }; });
  b.input().dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
  const after = [...b.q('.team-menu--mention').querySelectorAll('[role="option"]')];
  assert.equal(after[1], opts[1], 'ArrowDown updates aria-selected in place without replacing option nodes');
  assert.equal(after[1].getAttribute('aria-selected'), 'true');
  assert.deepEqual(scrolled, { el: opts[1], arg: { block: 'nearest' } });
});
