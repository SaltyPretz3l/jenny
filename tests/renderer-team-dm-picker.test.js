'use strict';

// new-test-file: tests/renderer-team-dm.test.js is at the 600-line cap; these are the New message picker's audit cases
// (D1 to D6 of docs/plans/TEAM_UI_UX_AUDIT_2026-12-14.md): the selected tick, the permanent host line and the live hint, the
// combobox keys, the frozen picks while Start is out, and where the focus goes when the view closes.
//
// Through the real tab, view, picker, channels module and inventory over the harness bridge (tests/helpers/team-settings-harness.js).
// This member is Dot (memberTeam). Sizes of controls (the 24 px remove target) and colours need a layout engine: those stay
// real-app checks (see the slice report).

const assert = require('node:assert/strict');
const test = require('node:test');

const { dmChannelId } = require('../services/host/team-chat-schema');
const {
  OTHER, ME, DOT, MAYA, CHAN, flush, memberTeam, harness, layout, chatChannel, chatMember, message, overview, key, heldAnswers,
} = require('./helpers/team-settings-harness');

const LENA = 'member_lena';
const NORTH = 'member_alexn';
const SOUTH = 'member_alexs';
const PEOPLE = [chatMember(ME, 'Olive Owner', { role: 'owner' }), chatMember(DOT, 'Dot'), chatMember(MAYA, 'Maya', { state: 'away' }),
  chatMember(LENA, 'Lena', { state: 'offline', last_seen_at: '2026-11-11T07:00:00.000Z' }),
  chatMember(SOUTH, 'Alex Morgan South'), chatMember(NORTH, 'Alex Morgan North')];
const dmRow = (id, participants) => chatChannel({ channel_id: id, kind: 'dm', participants: [...participants].sort() });
const STANDING = 'The team’s host can read direct messages.';
const SEVERAL = 'Several people match. Use the arrow keys to choose one.';

async function openDm({ channels = [chatChannel()], members = PEOPLE, answers = {} } = {}) {
  const h = harness({ show: false, teams: [memberTeam()], answers: {
    chatOverview: overview({ channels, members }),
    chatHistory: { ok: true, messages: [message(1)], has_more: false },
    chatSearch: { ok: true, matches: [], next_cursor: null },
    ...answers,
  } });
  layout(h);
  h.cleanups.push(h.chat.use());
  h.showTab();
  await flush();
  return h;
}
const toField = (h) => h.view.q('.team-to__field .inv-text-field-control');
const active = (h) => h.window.document.activeElement;
const hintOf = (h) => h.view.q('.team-pick__hint');
const hostLine = (h) => h.view.q('.team-pick__host');
const chips = (h) => h.view.qa('.team-to__chip > span').map((el) => el.textContent);
const headName = (h) => h.view.q('[data-team-region="head"] .team-head__name');
const startButton = (h) => h.view.q('[data-dm="start"]');
const plus = (h) => h.view.q('[data-team-tab-action="dm-new"]');
async function openNew(h) { plus(h).focus(); plus(h).click(); await flush(); }
function typeTo(h, text) {
  toField(h).value = text;
  toField(h).dispatchEvent(new h.window.Event('input', { bubbles: true }));
}
const pick = (h, id) => h.view.q(`[data-dm-pick="${id}"]`).click();

test('D1: a picked row shows a stroked, unfilled tick in the current colour, and keeps its option semantics', async (t) => {
  const h = await openDm();
  t.after(h.restore);
  await openNew(h);
  pick(h, LENA);
  const row = h.view.q(`[data-dm-pick="${LENA}"]`);
  assert.equal(row.getAttribute('role'), 'option');
  assert.equal(row.getAttribute('aria-selected'), 'true');
  const svg = row.querySelector('.team-pick__tick svg');
  assert.ok(svg, 'a tick is drawn');
  assert.equal(svg.getAttribute('fill'), 'none', 'not the default black fill');
  assert.equal(svg.getAttribute('stroke'), 'currentColor');
  assert.equal(Number(svg.getAttribute('stroke-width')) >= 2, true);
  assert.equal(svg.getAttribute('stroke-linecap'), 'round');
  assert.equal(svg.getAttribute('stroke-linejoin'), 'round');
  assert.equal(h.view.q(`[data-dm-pick="${MAYA}"]`).getAttribute('aria-selected'), 'false');
  assert.equal(h.view.q(`[data-dm-pick="${MAYA}"] .team-pick__tick svg`), null, 'an unpicked row has none');
});

test('D2: each chip has a labelled remove button; a long name keeps its full text in a title; Backspace still removes', async (t) => {
  const long = 'Alexandria Montgomery-Featherstonehaugh the Third of Westmoreland';
  const h = await openDm({ members: [...PEOPLE, chatMember('member_long', long)] });
  t.after(h.restore);
  await openNew(h);
  pick(h, LENA);
  pick(h, 'member_long');
  const buttons = h.view.qa('.team-to__chip [data-dm-unpick]');
  assert.deepEqual(buttons.map((b) => b.getAttribute('aria-label')), ['Remove Lena', `Remove ${long}`]);
  assert.equal(h.view.qa('.team-to__chip > span')[1].getAttribute('title'), long);
  key(h, toField(h), 'Backspace');
  assert.deepEqual(chips(h), ['Lena']);
  h.view.q('[data-dm-unpick]').click();
  assert.deepEqual(chips(h), []);
});

test('D3: the host line is permanent; the live hint carries only selection feedback, also for an existing pair and group', async (t) => {
  const pair = dmRow(dmChannelId([DOT, LENA]), [DOT, LENA]);
  const group = dmRow(dmChannelId([DOT, MAYA, ME]), [DOT, MAYA, ME]);
  const h = await openDm({ channels: [chatChannel(), pair, group] });
  t.after(h.restore);
  await openNew(h);
  assert.equal(hintOf(h).getAttribute('aria-live'), 'polite');
  assert.equal(hostLine(h).textContent, STANDING);
  assert.equal(hintOf(h).textContent, 'Pick one person or several.');
  pick(h, MAYA);
  assert.equal(hostLine(h).textContent, STANDING, 'one new recipient');
  assert.equal(hintOf(h).closest('.team-pick__host'), null);
  assert.equal(hintOf(h).textContent.includes('host'), false, 'the hint never carries the host sentence');
  pick(h, LENA);
  assert.equal(hostLine(h).textContent, STANDING, 'two people with no conversation yet');
  pick(h, LENA);
  pick(h, ME);
  assert.equal(hintOf(h).textContent, 'You already have this conversation. Start opens it.', 'an existing group');
  assert.equal(hostLine(h).textContent, STANDING, 'the host line is still there');
  pick(h, MAYA);
  pick(h, ME);
  pick(h, LENA);
  assert.equal(hintOf(h).textContent, 'You already have this conversation. Start opens it.', 'an existing pair');
  assert.equal(hostLine(h).textContent, STANDING);
  assert.equal(h.view.qa('.team-pick__host').length, 1);
  assert.ok(h.view.q('.team-pick__limit').textContent.includes('chat storage is full'), 'the storage line stays');
});

test('D3: at the limit the hint says so and the host line stays', async (t) => {
  const many = Array.from({ length: 7 }, (_, i) => chatMember(`member_p${i}`, `Pat ${i}`));
  const h = await openDm({ members: [...PEOPLE, ...many] });
  t.after(h.restore);
  await openNew(h);
  for (let i = 0; i < 7; i += 1) pick(h, `member_p${i}`);
  assert.equal(hintOf(h).textContent, 'You can pick up to 7 people.');
  assert.equal(hostLine(h).textContent, STANDING);
});

test('D5: the To field is a combobox: arrows move an active option, Enter picks it, typing resets it', async (t) => {
  const h = await openDm();
  t.after(h.restore);
  await openNew(h);
  const field = toField(h);
  assert.equal(field.getAttribute('role'), 'combobox');
  assert.equal(field.getAttribute('aria-controls'), h.view.q('.team-pick').id);
  assert.equal(field.hasAttribute('aria-activedescendant'), false);
  typeTo(h, 'alex');
  const names = () => h.view.qa('.team-pick__row .team-row__name').map((el) => el.textContent);
  assert.deepEqual(names(), ['Alex Morgan North', 'Alex Morgan South'], 'sorted by name whatever the order they arrived in');
  key(h, field, 'ArrowDown');
  const idOf = (member) => h.view.q(`[data-dm-pick="${member}"]`).id;
  assert.equal(field.getAttribute('aria-activedescendant'), idOf(NORTH));
  assert.ok(idOf(NORTH).length > 0);
  key(h, field, 'ArrowDown');
  assert.equal(field.getAttribute('aria-activedescendant'), idOf(SOUTH));
  assert.equal(h.view.q(`[data-dm-pick="${SOUTH}"]`).classList.contains('is-active'), true, 'a visible highlight');
  assert.equal(h.view.q(`[data-dm-pick="${NORTH}"]`).classList.contains('is-active'), false);
  assert.equal(active(h), field, 'the real focus stays in the field');
  key(h, field, 'ArrowUp');
  assert.equal(field.getAttribute('aria-activedescendant'), idOf(NORTH));
  key(h, field, 'ArrowDown');
  typeTo(h, 'alex m');
  assert.equal(field.hasAttribute('aria-activedescendant'), false, 'typing resets the active option');
  key(h, field, 'ArrowDown');
  key(h, field, 'ArrowDown');
  key(h, field, 'Enter');
  assert.deepEqual(chips(h), ['Alex Morgan South'], 'Enter picks the active option, not the first');
  assert.equal(field.value, '');
});

test('D5: with no active option one match is picked, several are not and the hint says to use the arrow keys', async (t) => {
  const h = await openDm({ answers: { chatDmOpen: { ok: false, error: { code: 'CMP-TEAM-0009', reason: 'team_chat_dm_members_invalid' } } } });
  t.after(h.restore);
  await openNew(h);
  const field = toField(h);
  typeTo(h, 'alex');
  const first = key(h, field, 'Enter');
  assert.equal(first.defaultPrevented, true);
  assert.deepEqual(chips(h), [], 'several matches pick nothing');
  assert.equal(field.value, 'alex', 'the query stays');
  assert.equal(hintOf(h).textContent, SEVERAL);
  key(h, field, 'Enter');
  assert.deepEqual(chips(h), [], 'a second Enter still picks nothing');
  assert.equal(startButton(h).disabled, true, 'and nothing started');
  assert.equal(h.sent('chatDmOpen').length, 0);
  typeTo(h, 'alex morgan s');
  assert.equal(hintOf(h).textContent, 'Pick one person or several.', 'typing clears the message');
  key(h, field, 'Enter');
  assert.deepEqual(chips(h), ['Alex Morgan South'], 'exactly one match is picked');
  typeTo(h, 'alex');
  key(h, field, 'Enter');
  assert.equal(hintOf(h).textContent, SEVERAL, 'with a pick already made, several matches still need a choice');
  assert.deepEqual(chips(h), ['Alex Morgan South']);
  typeTo(h, 'zz');
  key(h, field, 'Enter');
  assert.deepEqual(chips(h), ['Alex Morgan South'], 'no match: nothing happens');
  typeTo(h, '');
  key(h, field, 'Enter');
  await flush();
  assert.equal(h.sent('chatDmOpen').length, 1, 'an empty query still starts');
});

test('D6: while Start is out the picks are frozen; Cancel and Esc still close', async (t) => {
  const gate = heldAnswers({ ok: false, error: { code: 'CMP-TEAM-0009', reason: 'team_chat_dm_members_invalid' } });
  const h = await openDm({ answers: { chatDmOpen: gate.answer } });
  t.after(h.restore);
  await openNew(h);
  pick(h, NORTH);
  startButton(h).click();
  await flush();
  const field = toField(h);
  assert.equal(field.readOnly, true);
  assert.equal(field.getAttribute('aria-busy'), 'true');
  assert.equal(active(h), field, 'the focus is on the field, not on a disabled control');
  assert.equal(h.view.q('.team-to__chip [data-dm-unpick]').disabled, true);
  assert.equal(h.view.qa('.team-pick__row').every((row) => row.disabled), true, 'rows are disabled, not hidden');
  assert.equal(hintOf(h).textContent, 'Starting the conversation…');
  key(h, field, 'Backspace');
  field.value = 'south';
  field.dispatchEvent(new h.window.Event('input', { bubbles: true }));
  key(h, field, 'Enter');
  key(h, field, 'ArrowDown');
  h.view.q('.team-to__chip [data-dm-unpick]').click();
  assert.deepEqual(chips(h), ['Alex Morgan North'], 'nothing changed the picks');
  assert.equal(h.sent('chatDmOpen').length, 1, 'and Enter started nothing more');
  assert.deepEqual(gate.calls.map((c) => c.member_ids), [[NORTH]]);
  // The refusal makes everything editable again, shows the sentence and puts the focus in the field.
  gate.release();
  await flush();
  assert.equal(field.readOnly, false);
  assert.equal(field.hasAttribute('aria-busy'), false);
  assert.equal(h.view.q('.team-pick__error').textContent, 'Someone you picked is no longer on the team. Pick again.');
  assert.equal(active(h), field);
  assert.equal(h.view.q('.team-to__chip [data-dm-unpick]').disabled, false);
  field.value = ''; // (a real read-only field takes no typing; the test typed into it directly)
  key(h, field, 'Backspace');
  assert.deepEqual(chips(h), [], 'the picks can change again');
});

test('D6: Esc and Cancel close the view while Start is out', async (t) => {
  for (const closer of ['escape', 'cancel']) {
    const gate = heldAnswers({ ok: true, channel_id: dmChannelId([DOT, LENA]) });
    const h = await openDm({ answers: { chatDmOpen: gate.answer } });
    await openNew(h);
    pick(h, LENA);
    startButton(h).click();
    await flush();
    if (closer === 'escape') key(h, toField(h), 'Escape'); else h.view.q('[data-dm="cancel"]').click();
    await flush();
    assert.equal(h.view.q('[data-team-region="picker"]'), null, closer);
    assert.equal(headName(h).textContent, '#team');
    h.restore();
  }
  t.diagnostic('two closers checked');
});

test('D6: an answer that arrives after the picker was closed and opened again moves nothing', async (t) => {
  const gate = heldAnswers({ ok: true, channel_id: dmChannelId([DOT, LENA]) });
  const h = await openDm({ answers: { chatDmOpen: gate.answer } });
  t.after(h.restore);
  await openNew(h);
  pick(h, LENA);
  startButton(h).click();
  await flush();
  h.view.q('[data-dm="cancel"]').click();
  await flush();
  await openNew(h);
  assert.equal(headName(h).textContent, 'New message');
  assert.deepEqual(chips(h), [], 'the new session starts empty');
  gate.release();
  await flush();
  assert.equal(headName(h).textContent, 'New message', 'the first session\'s answer does not navigate the second');
  assert.ok(h.view.q('[data-team-region="picker"]'));
  // The same session still navigates when its own answer arrives.
  pick(h, LENA);
  startButton(h).click();
  await flush();
  gate.release();
  await flush();
  assert.equal(headName(h).textContent, 'Lena');
});

test('D4: Esc, the close button and Cancel return the focus to the control that opened New message, with or without picks', async (t) => {
  for (const [how, picks] of [['escape', false], ['escape', true], ['close', false], ['close', true], ['cancel', false], ['cancel', true]]) {
    const h = await openDm();
    await openNew(h);
    if (picks) pick(h, LENA);
    if (how === 'escape') key(h, toField(h), 'Escape');
    else if (how === 'close') h.view.q('[data-team-tab-action="dm-close"]').click();
    else h.view.q('[data-dm="cancel"]').click();
    await flush();
    const label = `${how} ${picks ? 'with' : 'without'} picks`;
    assert.equal(active(h), plus(h), label);
    assert.notEqual(active(h), h.window.document.body, label);
    h.restore();
  }
  t.diagnostic('six closes checked');
});

test('D4: when the opener is gone or not shown the focus goes to the Direct messages heading, never the page', async (t) => {
  const h = await openDm();
  t.after(h.restore);
  const proto = h.window.HTMLElement.prototype;
  proto.checkVisibility = function checkVisibility() { return this.dataset.teamTabAction !== 'dm-new'; };
  t.after(() => { delete proto.checkVisibility; });
  await openNew(h);
  key(h, toField(h), 'Escape');
  await flush();
  const toggle = h.view.q('[data-team-tab-action="section-fold"][data-section="directs"]');
  assert.ok(toggle);
  assert.equal(active(h), toggle);
});

test('D4: a Start that succeeds still lands on the conversation\'s composer', async (t) => {
  const h = await openDm({ answers: { chatDmOpen: { ok: true, channel_id: dmChannelId([DOT, LENA]) } } });
  t.after(h.restore);
  await openNew(h);
  pick(h, LENA);
  startButton(h).click();
  await flush();
  assert.equal(active(h), h.view.q('.team-composer__input'));
});

test('D4: New channel returns the focus to its plus on Esc and Cancel too', async (t) => {
  for (const how of ['escape', 'cancel']) {
    const h = await openDm();
    const add = () => h.view.q('[data-team-tab-action="channel-new"]');
    add().focus();
    add().click();
    await flush();
    assert.ok(h.view.q('[data-chan-form]'), 'the New channel view is open');
    if (how === 'escape') key(h, h.view.q('[data-chan-form] input, [data-chan-form] .inv-text-field-control') || active(h), 'Escape');
    else h.view.q('[data-chan-form="cancel"]').click();
    await flush();
    assert.equal(active(h), add(), how);
    h.restore();
  }
  t.diagnostic('two closers checked');
});

test('D6: a Start answer does not navigate after the view went New message -> New channel -> New message; a thrown Start frees the picks', async (t) => {
  const gate = heldAnswers({ ok: true, channel_id: dmChannelId([DOT, LENA]) });
  const h = await openDm({ answers: { chatDmOpen: gate.answer } });
  t.after(h.restore);
  await openNew(h);
  pick(h, LENA);
  startButton(h).click();
  await flush();
  h.view.q('[data-team-tab-action="channel-new"]').click();
  await flush();
  assert.ok(h.view.q('[data-chan-form]'), 'New channel is shown');
  await openNew(h);
  gate.release();
  await flush();
  assert.equal(headName(h).textContent, 'New message', 'the earlier session\'s answer moves nothing');

  const thrown = await openDm({ answers: { chatDmOpen: () => { throw new Error('gone'); } } });
  t.after(thrown.restore);
  await openNew(thrown);
  pick(thrown, LENA);
  startButton(thrown).click();
  await flush();
  await flush();
  assert.equal(toField(thrown).readOnly, false, 'the picks are editable again');
  assert.equal(startButton(thrown).disabled, false);
});
