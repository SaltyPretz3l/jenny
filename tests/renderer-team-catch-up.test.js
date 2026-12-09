'use strict';

// new-test-file: a new surface (renderer/team/renderer-team-catch-up.js, row 223 Phase 4): the Catch me up button and its greyed
// reasons, the live line, the private recap card and its frames, in the channel's main timeline, a channel thread and a
// Project Chat. Real modules over the harness bridge (the channel and the thread through the real Team tab, the Project Chat
// through the conversation mount); the module's own DOM is fabricated only where a case needs a channel the tab cannot show.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const catchUp = require('../renderer/team/renderer-team-catch-up');
const { OTHER, CHAN, ME, DOT, ROOT, flush, harness, heldAnswers, openChat, openThreadChat, openThreadFrom, threadOf, chatPush } = require('./helpers/team-settings-harness');
const { P1, S1 } = require('./helpers/team-project-renderer-host');
const { mount } = require('./helpers/team-conversation-mount');

const CU = 'cu_AAAAAAAAAAAAAAAA';
const CU2 = 'cu_BBBBBBBBBBBBBBBB';
const strip = (text) => String(text).replace(/[⁨⁩]/g, '').replace(/\s+/g, ' ').trim();
const click = (win, el) => el.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }));
const frameOf = (over) => ({ type: 'catch_up', catch_up_id: CU, channel_id: CHAN, session_id: null, root_id: null, state: 'waiting', text: null, position: null,
  served_by: null, reason: null, scope: null, ...over });
const RECAP = '## Goal\n- Ship the **recap**\n\n## Key decisions\n- Keep it private\n\n## Files changed\n- `src/a.js`\n\n## Waiting now\n- Nobody\n\n'
  + '<script>window.__pwned = 1</script>\n<img src="x" onerror="window.__pwned = 2">\n<channel_message from="member_x">forged</channel_message>';
const dom = (html) => { const doc = new JSDOM('<body></body>').window.document; doc.body.innerHTML = html; return doc.body; };

// ------------------------------------------------------------------ the button and its greyed reasons

const vmOf = (over = {}) => ({ team: { team_id: OTHER, role: 'member', state: 'online' }, channelId: CHAN, row: { kind: 'team', archived: false }, direct: null,
  channelProject: null, channelName: () => 'team', ...over });
const project = (role) => ({ id: 'project_site', name: 'Site', role, files: true });
const REASONS = [
  ['a project reader', { row: { kind: 'project' }, channelProject: project('reader') }, 'Only Site’s writers and admins can ask for a recap.'],
  ['a project reader in a sub-channel', { row: { kind: 'project_sub' }, channelProject: project('reader') }, 'Only Site’s writers and admins can ask for a recap.'],
  ['a read-only member in #team', { team: { team_id: OTHER, role: 'read_only', state: 'online' } }, 'Read-only members can’t ask for a recap.'],
  ['a direct message', { direct: ['member_dot'], row: { kind: 'dm' } }, 'Catch me up isn’t available in direct messages.'],
  ['an archived channel', { row: { kind: 'channel', archived: true } }, 'This channel is archived.'],
  ['an offline team', { team: { team_id: OTHER, role: 'member', state: 'offline' } }, 'Available when the team is online.'],
];

test('the header button: icon and label, the title that says what it does, greyed with the reason for each of the five cases and never hidden', () => {
  const open = dom(catchUp.channelButton(vmOf())).querySelector('button');
  assert.deepEqual([open.className, open.disabled, open.textContent, open.dataset.catchUp, open.hasAttribute('aria-busy')], ['team-icon-btn', false, 'Catch me up', 'press', false]);
  assert.equal(open.title, 'Catch me up: a private recap of this chat, written on a shared GPU');
  assert.ok(open.querySelector('svg'), 'the icon');
  for (const role of ['writer', 'admin']) assert.equal(dom(catchUp.channelButton(vmOf({ row: { kind: 'project' }, channelProject: project(role) }))).querySelector('button').disabled, false, role);
  for (const [name, over, why] of REASONS) {
    const button = dom(catchUp.channelButton(vmOf(over))).querySelector('button');
    assert.equal(button.disabled, true, name);
    assert.equal(strip(button.title), why, name);
    assert.equal(button.textContent, 'Catch me up', name + ': the label stays');
  }
});

test('a greyed button makes no call when it is pressed, for every reason', async (t) => {
  const h = harness({ show: false });
  t.after(h.restore);
  const doc = h.window.document;
  for (const [name, over] of REASONS) {
    const main = doc.createElement('div');
    main.className = 'team-main';
    main.innerHTML = '<div class="team-head__actions">' + catchUp.channelButton(vmOf(over)) + '</div><div data-team-region="composer"></div>';
    doc.body.append(main);
    click(h.window, main.querySelector('[data-catch-up]'));
    await flush();
    assert.equal(main.querySelector('[data-team-recap]'), null, name + ': no line');
    main.remove();
  }
  assert.deepEqual(h.methodNames().filter((m) => /CatchUp/.test(m)), [], 'no call went out');
});

// ------------------------------------------------------------------ the three places, one story

// The channel's main timeline over the real Team tab (the member's names come from the chat store).
async function channelEnv(t) {
  const { h } = await openChat({ answers: { chatCatchUp: { ok: true, catch_up_id: CU } } });
  t.after(h.restore);
  return {
    win: h.window, h, name: 'channel', calls: () => h.sent('chatCatchUp').map((c) => c.payload), copied: h.copied, served: ME, who: 'Olive Owner', scope: { source: 'window', messages: 40 }, foot: 'Read 40 recent messages in #team',
    button: () => h.view.q('.team-head__actions [data-catch-up="press"]'), slot: () => h.view.q('[data-team-recap]'), above: () => h.view.q('[data-team-region="composer"]'),
    push: (over) => chatPush(h, frameOf(over)), toastHost: () => h.view.q('.team-main'),
  };
}
// A channel thread over the real Team tab.
async function threadEnv(t) {
  const { h } = await openThreadChat({ answers: { chatCatchUp: { ok: true, catch_up_id: CU } } });
  t.after(h.restore);
  await openThreadFrom(h);
  return {
    win: h.window, h, name: 'thread', calls: () => h.sent('chatCatchUp').map((c) => c.payload), copied: h.copied, served: DOT, who: 'Dot', scope: { source: 'thread', messages: 4 }, foot: 'Read 4 messages of this thread',
    button: () => threadOf(h).querySelector('.team-head__actions [data-catch-up="press"]'), slot: () => threadOf(h).querySelector('[data-team-recap]'),
    above: () => threadOf(h).querySelector('[data-team-region="thread-composer"]'), push: (over) => chatPush(h, frameOf({ root_id: ROOT, ...over })), toastHost: () => threadOf(h),
  };
}
// A Project Chat on the conversation mount; its push channel is a small bus the test counts.
function conversationEnv(t) {
  const copied = [];
  const listeners = new Set();
  const m = mount(t, { role: 'writer', answers: { projectCatchUp: { ok: true, catch_up_id: CU } } });
  m.window.jennyShell = { team: { onChat: (fn) => { listeners.add(fn); return () => listeners.delete(fn); } }, clipboard: { writeText: (text) => { copied.push(text); return Promise.resolve(); } } };
  return {
    win: m.window, m, name: 'conversation', calls: () => m.sent('projectCatchUp'), copied, served: DOT, who: 'Dot', scope: { source: 'conversation', messages: 5 }, foot: 'Read 5 messages of this chat',
    button: () => m.q('.team-head__actions [data-catch-up="press"]'), slot: () => m.q('[data-conv-box="recap"]'), above: () => m.q('[data-conv-box="above"]'),
    push: (over) => { for (const fn of [...listeners]) fn({ team_id: OTHER, ...frameOf({ channel_id: null, session_id: S1, ...over }) }); }, count: () => listeners.size,
    toastHost: () => m.q('.team-conv'),
  };
}
const ENVS = [['the channel', channelEnv], ['a thread', threadEnv], ['a Project Chat', conversationEnv]];

for (const [label, make] of ENVS) {
  test(`${label}: the button is first in the header's actions; a press asks, the live line follows the frames, the card reads under its four headings`, async (t) => {
    const e = await make(t);
    const line = () => strip((e.slot().querySelector('.team-live-line__label') || { textContent: '' }).textContent);
    const actions = e.button().parentElement;
    assert.equal(actions.firstElementChild, e.button(), 'first in the actions');
    assert.equal(e.button().disabled, false);
    click(e.win, e.button());
    await flush();
    assert.equal(e.calls().length, 1);
    const expected = { channel: { team_id: OTHER, channel_id: CHAN }, thread: { team_id: OTHER, channel_id: CHAN, root_id: ROOT }, conversation: { team_id: OTHER, project_id: P1, session_id: S1 } }[e.name];
    assert.deepEqual(e.calls()[0], expected);
    assert.equal(e.button().getAttribute('aria-busy'), 'true', 'the button is busy');
    assert.equal(e.slot().compareDocumentPosition(e.above()) & e.win.Node.DOCUMENT_POSITION_FOLLOWING, e.win.Node.DOCUMENT_POSITION_FOLLOWING, 'the line stands before the box');
    assert.equal(line(), 'Catch me up · Waiting for a shared GPU');
    assert.match(e.slot().querySelector('.team-live-line').textContent, /Dismiss/);
    e.push({ state: 'waiting', position: 2 });
    assert.equal(line(), 'Catch me up · Waiting for a shared GPU · 2nd in line');
    e.push({ catch_up_id: CU2, state: 'writing' });
    assert.equal(line(), 'Catch me up · Waiting for a shared GPU · 2nd in line', 'a frame of another id is ignored');
    e.push({ state: 'writing' });
    assert.equal(line(), 'Catch me up · Writing your recap');
    assert.equal(e.slot().querySelector('.team-recap'), null, 'no card before done');
    e.push({ state: 'done', text: RECAP, scope: e.scope, served_by: e.served });
    const card = e.slot().querySelector('.team-recap');
    assert.ok(card, 'the card');
    assert.equal(e.slot().querySelector('.team-live-line'), null);
    assert.equal(e.button().hasAttribute('aria-busy'), false, 'the button is free again');
    assert.deepEqual([...card.querySelectorAll('.team-recap__acts button')].map((b) => b.textContent.trim()), ['Copy', 'Dismiss']);
    assert.equal(strip(card.querySelector('.team-recap__title').textContent), 'Catch me up');
    assert.equal(strip(card.querySelector('.team-recap__note').textContent), 'Only you see this. It is not saved.');
    const body = card.querySelector('.team-recap__body');
    for (const heading of ['Goal', 'Key decisions', 'Files changed', 'Waiting now']) assert.match(body.textContent, new RegExp(heading), heading);
    assert.equal(body.querySelector('script, img, channel_message, [onerror]'), null, 'the recap\'s markup is inert');
    assert.equal(e.win.__pwned, undefined);
    assert.equal(strip(card.querySelector('.team-recap__foot').textContent), `${e.foot} · Written on ${e.who}’s PC`);
    assert.equal(e.slot().compareDocumentPosition(e.above()) & e.win.Node.DOCUMENT_POSITION_FOLLOWING, e.win.Node.DOCUMENT_POSITION_FOLLOWING, 'the card stands before the box');
    click(e.win, card.querySelector('[data-catch-up="copy"]'));
    await flush();
    assert.deepEqual(e.copied, [RECAP], 'the recap\'s text went to the clipboard');
    assert.equal(strip(e.toastHost().querySelector('.team-copied').textContent), 'Copied');
    click(e.win, card.querySelector('[data-catch-up="dismiss"]'));
    assert.equal(e.slot().querySelector('.team-recap'), null, 'Dismiss drops it');
    e.push({ state: 'done', text: 'late words', served_by: null });
    assert.equal(e.slot().querySelector('.team-recap'), null, 'a late frame is ignored');
    if (e.count) assert.equal(e.count(), 0, 'nobody listens now');
  });
}

// ------------------------------------------------------------------ the card in detail (one scope is enough: the logic is shared)

// The channel's main timeline in a fabricated main area, over the harness bridge: no tab, so the push channel has only this module on it.
async function bareEnv(t, { answers = {}, view = {}, timers = null } = {}) {
  const h = harness({ show: false, answers: { chatCatchUp: { ok: true, catch_up_id: CU }, ...answers } });
  t.after(h.restore);
  const doc = h.window.document;
  const names = { [DOT]: 'Dot', [ME]: 'Olive' };
  t.after(catchUp.configure({ nameOf: (_team, id) => names[id] || '', ...(timers ? { timers } : {}) }));
  const main = doc.createElement('div');
  main.className = 'team-main';
  const head = () => '<div class="team-head__actions">' + catchUp.channelButton(vmOf(view)) + '</div>';
  main.innerHTML = head() + '<div data-team-region="timeline"></div><div data-team-region="composer"></div>';
  doc.body.append(main);
  const slot = () => main.querySelector('[data-team-recap]');
  return { h, main, slot, win: h.window, button: () => main.querySelector('[data-catch-up="press"]'), press: async () => { click(h.window, main.querySelector('[data-catch-up="press"]')); await flush(); },
    push: (over) => (h.listeners.chat ? h.listeners.chat({ team_id: OTHER, ...frameOf(over) }) : undefined), active: () => Boolean(h.listeners.chat),
    text: () => strip(slot() ? slot().textContent : ''), redraw: (over) => { main.querySelector('.team-head__actions').outerHTML = '<div class="team-head__actions">' + catchUp.channelButton(vmOf({ ...view, ...over })) + '</div>'; } };
}

test('the ordinal in the waiting line: 1st, 2nd, 3rd, 11th, 22nd; no place reads without one', async (t) => {
  const e = await bareEnv(t);
  await e.press();
  for (const [position, word] of [[1, '1st'], [2, '2nd'], [3, '3rd'], [11, '11th'], [22, '22nd']]) {
    e.push({ position });
    assert.match(e.text(), new RegExp(`Waiting for a shared GPU · ${word} in line`), word);
  }
  e.push({ position: null });
  assert.equal(e.text().replace(/Dismiss$/, '').trim(), 'Catch me up · Waiting for a shared GPU');
});

test('a frame that comes before the call\'s answer is kept and read once the answer names its id', async (t) => {
  const gate = heldAnswers({ ok: true, catch_up_id: CU });
  const e = await bareEnv(t, { answers: { chatCatchUp: gate.answer } });
  click(e.win, e.button());
  await flush();
  assert.equal(e.button().getAttribute('aria-busy'), 'true', 'busy while the call is out');
  e.push({ position: 3 });
  e.push({ catch_up_id: CU2, position: 9 });
  gate.release();
  await flush();
  assert.match(e.text(), /3rd in line/);
});

test('failed: the card holds the reason sentence, and the recap\'s own sentence for team_jenny_failed; a refusal reads the same way', async (t) => {
  const e = await bareEnv(t);
  await e.press();
  e.push({ state: 'failed', reason: 'team_jenny_failed' });
  assert.match(e.text(), /Jenny couldn’t finish this recap\. Nothing was saved\./);
  assert.equal(e.slot().querySelector('[data-catch-up="copy"]'), null, 'nothing to copy');
  assert.ok(e.slot().querySelector('[data-catch-up="dismiss"]'));
  assert.equal(e.button().hasAttribute('aria-busy'), false);
  assert.equal(e.active(), false, 'nobody listens after the end');
  await e.press();
  e.push({ catch_up_id: CU, state: 'failed', reason: 'team_jenny_busy' });
  assert.match(e.text(), /Your last recap here is still being written\. Try again when it is done\./, 'a recap says its own busy sentence');
  await e.press();
  e.push({ catch_up_id: CU, state: 'failed', reason: 'team_pool_unavailable' });
  assert.match(e.text(), /No shared GPU is running on this team right now\./, 'the recap words a pool failure itself');
  await e.press();
  e.push({ catch_up_id: CU, state: 'failed', reason: 'team_model_not_offered' });
  assert.match(e.text(), /The team’s model isn’t loaded on any connected PC right now\./, 'the stored team model nobody shares is said');
  await e.press();
  e.push({ catch_up_id: CU, state: 'failed', reason: 'queue_timeout' });
  assert.match(e.text(), /Every shared GPU stayed busy\./);
  await e.press();
  e.push({ catch_up_id: CU, state: 'failed', reason: 'some_new_reason' });
  assert.match(e.text(), /Jenny couldn’t finish this recap\. Nothing was saved\./, 'a reason with no sentence is the recap failure');
  assert.doesNotMatch(e.text(), /unknown/);
});

test('a refused call puts its reason in the card and keeps nothing listening', async (t) => {
  const e = await bareEnv(t, { answers: { chatCatchUp: { ok: false, error: { code: '', reason: 'team_catch_up_empty' } } } });
  await e.press();
  assert.match(e.text(), /There is nothing here to catch up on yet\./);
  assert.equal(e.button().hasAttribute('aria-busy'), false);
  assert.equal(e.active(), false);
});

test('the foot for each scope and each pluralisation; a shared GPU when no PC is named', async (t) => {
  const e = await bareEnv(t);
  const foot = async (scope, served) => {
    await e.press();
    e.push({ state: 'done', text: 'Hello', scope, served_by: served });
    return strip(e.slot().querySelector('.team-recap__foot').textContent);
  };
  assert.equal(await foot({ source: 'conversation', messages: 1 }, DOT), 'Read 1 message of this chat · Written on Dot’s PC');
  assert.equal(await foot({ source: 'thread', messages: 1 }, DOT), 'Read 1 message of this thread · Written on Dot’s PC');
  assert.equal(await foot({ source: 'window', messages: 40 }, DOT), 'Read 40 recent messages in #team · Written on Dot’s PC');
  assert.equal(await foot({ source: 'window', messages: 40 }, null), 'Read 40 recent messages in #team · Written on a shared GPU');
  assert.equal(await foot({ source: 'conversation', messages: 5 }, 'member_gone'), 'Read 5 messages of this chat · Written on a shared GPU', 'an unknown id names no PC');
});

test('one recap per scope: a new press replaces the card, and the header redrawn keeps the button busy while one waits', async (t) => {
  const e = await bareEnv(t);
  await e.press();
  e.push({ state: 'done', text: 'first recap' });
  assert.match(e.text(), /first recap/);
  await e.press();
  assert.equal(e.main.querySelectorAll('[data-team-recap] .team-recap').length, 0, 'the old card is gone at once');
  assert.match(e.text(), /Waiting for a shared GPU/);
  e.redraw();
  assert.equal(e.button().getAttribute('aria-busy'), 'true', 'a redrawn header says the same');
  e.push({ state: 'done', text: 'second recap' });
  assert.equal(e.main.querySelectorAll('.team-recap').length, 1);
  assert.match(e.text(), /second recap/);
  assert.doesNotMatch(e.text(), /first recap/);
  assert.equal(e.h.sent('chatCatchUp').length, 2);
});

test('Dismiss while it waits drops the line and the listener; a frame that comes later is ignored', async (t) => {
  const e = await bareEnv(t);
  await e.press();
  assert.equal(e.active(), true, 'one listener while a recap is held');
  click(e.win, e.slot().querySelector('[data-catch-up="dismiss"]'));
  assert.equal(e.text(), '');
  assert.equal(e.active(), false, 'removed when nothing is held');
  e.push({ state: 'done', text: 'late' });
  assert.equal(e.text(), '');
  assert.equal(e.button().hasAttribute('aria-busy'), false);
});

test('leaving the channel drops its recap: the frame was written again, so the next frame finds nobody and the listener goes', async (t) => {
  const e = await bareEnv(t);
  await e.press();
  e.main.remove();
  e.push({ position: 4 });
  assert.equal(e.active(), false);
  assert.equal(e.h.sent('chatCatchUpCancel').length, 1, 'the host is told to stop, as Dismiss does: the GPU and the slot are freed');
});

test('a main-channel recap belongs to its channel: another channel in the same pane gets none of its frames', async (t) => {
  const e = await channelEnv(t);
  click(e.win, e.button());
  await flush();
  e.push({ state: 'waiting', position: 1 });
  assert.ok(e.slot(), 'the line under #team');
  // The red run: the pane is kept on a switch, so #team's line and card were painted under the next channel.
  e.h.view.q('.team-head__actions').innerHTML = catchUp.channelButton(vmOf({ channelId: 'chan_other', channelName: () => 'other' }));
  e.push({ state: 'done', text: RECAP, scope: e.scope, served_by: e.served });
  await flush();
  assert.equal(e.slot(), null, 'no line and no card in #other');
});

test('a recap is held in memory only: nothing reaches local storage and nothing is logged', async (t) => {
  const e = await bareEnv(t);
  await e.press();
  e.push({ state: 'done', text: RECAP, scope: { source: 'window', messages: 3 }, served_by: DOT });
  click(e.win, e.slot().querySelector('[data-catch-up="copy"]'));
  await flush();
  e.push({ state: 'failed', reason: 'team_jenny_failed' });
  assert.deepEqual(e.h.stored, [], 'nothing stored');
  assert.equal(e.win.localStorage.length, 0);
  assert.equal(e.h.logged.some((line) => /Ship the|recap/.test(line)), false, 'no console line carries the recap');
});

// ------------------------------------------------------------------ rights are read when the button is drawn and again when it is pressed

test('a Project Chat reader or an offline team sees the button greyed with its reason and a press asks nothing', async (t) => {
  const cases = [['a project reader', { role: 'reader' }, 'Only jenny-site’s writers and admins can ask for a recap.'],
    ['a read-only team member', { teamRole: 'read_only' }, 'Only jenny-site’s writers and admins can ask for a recap.'],
    ['an offline team', { teamState: 'offline' }, 'Available when the team is online.']];
  for (const [name, over, why] of cases) {
    const m = mount(t, over);
    const button = m.q('.team-head__actions [data-catch-up="press"]');
    assert.equal(button.disabled, true, name);
    assert.equal(strip(button.title), why, name);
    click(m.window, button);
    await flush();
    assert.deepEqual(m.sent('projectCatchUp'), [], name);
    m.restore();
  }
});

test('the module drops a recap when its frame is disposed: a Project Chat closed while one waits leaves no listener', async (t) => {
  const e = conversationEnv(t);
  await flush();
  click(e.win, e.button());
  await flush();
  assert.equal(e.count(), 1);
  e.m.conv.dispose();
  assert.equal(e.count(), 0);
});

// ------------------------------------------------------------------ Dismiss stops a recap that is still being written (row 223 L74.11)

const cancelOf = (e) => e.h.sent('chatCatchUpCancel').map((c) => c.payload);
const noCancel = { ok: false, error: { code: '', reason: 'unsupported_operation' } };

test('Dismiss on a recap that is still being written stops it on the host once, titled "Stop and dismiss"; a finished card is only removed', async (t) => {
  const e = await bareEnv(t, { answers: { chatCatchUpCancel: { ok: true, cancelled: true } } });
  await e.press();
  e.push({ state: 'writing' });
  const dismiss = e.slot().querySelector('[data-catch-up="dismiss"]');
  assert.equal(dismiss.title, 'Stop and dismiss', 'the title says what it does while the recap is out');
  click(e.win, dismiss);
  await flush();
  assert.deepEqual(cancelOf(e), [{ team_id: OTHER, channel_id: CHAN, catch_up_id: CU }], 'asked once, with the recap\'s id');
  assert.equal(e.text(), '', 'hidden at once');
  assert.equal(e.active(), false, 'nobody listens');
  await e.press();
  e.push({ state: 'done', text: 'fine' });
  assert.equal(e.slot().querySelector('[data-catch-up="dismiss"]').title, '', 'a card\'s Dismiss has no title');
  click(e.win, e.slot().querySelector('[data-catch-up="dismiss"]'));
  await flush();
  assert.equal(cancelOf(e).length, 1, 'a card that is done has nothing to stop');
});

test('Dismiss before the call has answered stops the recap as soon as its id arrives; a refused call stops nothing; an old host that cannot cancel is ignored in silence', async (t) => {
  const gate = heldAnswers({ ok: true, catch_up_id: CU });
  const e = await bareEnv(t, { answers: { chatCatchUp: gate.answer, chatCatchUpCancel: noCancel } });
  click(e.win, e.button());
  await flush();
  click(e.win, e.slot().querySelector('[data-catch-up="dismiss"]'));
  await flush();
  assert.deepEqual(cancelOf(e), [], 'no id yet, nothing to name');
  assert.equal(e.text(), '', 'hidden at once');
  gate.release();
  await flush();
  assert.deepEqual(cancelOf(e), [{ team_id: OTHER, channel_id: CHAN, catch_up_id: CU }], 'asked when the id came');
  assert.equal(e.text(), '', 'the answer "unsupported_operation" says nothing');
  assert.equal(e.button().hasAttribute('aria-busy'), false);
  const refusedGate = heldAnswers({ ok: false, error: { code: '', reason: 'team_jenny_busy' } });
  const r = await bareEnv(t, { answers: { chatCatchUp: refusedGate.answer } });
  click(r.win, r.button());
  await flush();
  click(r.win, r.slot().querySelector('[data-catch-up="dismiss"]'));
  refusedGate.release();
  await flush();
  assert.deepEqual(cancelOf(r), [], 'a recap that never started is not cancelled');
});

test('a Project Chat\'s Dismiss asks projectCatchUpCancel with the project and the chat', async (t) => {
  const e = conversationEnv(t);
  await flush();
  click(e.win, e.button());
  await flush();
  e.push({ state: 'writing' });
  click(e.win, e.slot().querySelector('[data-catch-up="dismiss"]'));
  await flush();
  assert.deepEqual(e.m.sent('projectCatchUpCancel'), [{ team_id: OTHER, project_id: P1, session_id: S1, catch_up_id: CU }]);
  assert.equal(e.slot().querySelector('[data-team-recap], .team-live-line'), null);
});

test('a recap the host ended as cancelled leaves no card and no sentence', async (t) => {
  const e = await bareEnv(t);
  await e.press();
  e.push({ state: 'writing' });
  e.push({ state: 'failed', reason: 'team_catch_up_cancelled' });
  assert.equal(e.text(), '', 'nothing is said for a stop you asked for');
  assert.equal(e.slot() && e.slot().querySelector('.team-recap'), null);
  assert.equal(e.button().hasAttribute('aria-busy'), false);
  assert.equal(e.active(), false);
});

// ------------------------------------------------------------------ a recap that read only part of a long chat says so (L74.12)

test('the foot says "the latest" when the recap read only part of the chat, in each place, with and without a named PC', async (t) => {
  const e = await bareEnv(t);
  const foot = async (scope, served) => {
    await e.press();
    e.push({ state: 'done', text: 'Hello', scope, served_by: served });
    return strip(e.slot().querySelector('.team-recap__foot').textContent);
  };
  assert.equal(await foot({ source: 'conversation', messages: 40, partial: true }, DOT), 'Read the latest 40 messages of this chat · Written on Dot’s PC');
  assert.equal(await foot({ source: 'thread', messages: 40, partial: true }, DOT), 'Read the latest 40 messages of this thread · Written on Dot’s PC');
  assert.equal(await foot({ source: 'window', messages: 40, partial: true }, DOT), 'Read the latest 40 messages in #team · Written on Dot’s PC');
  assert.equal(await foot({ source: 'conversation', messages: 40, partial: true }, null), 'Read the latest 40 messages of this chat · Written on a shared GPU');
  assert.equal(await foot({ source: 'conversation', messages: 1, partial: true }, DOT), 'Read the latest 1 message of this chat · Written on Dot’s PC');
  assert.equal(await foot({ source: 'conversation', messages: 40 }, DOT), 'Read 40 messages of this chat · Written on Dot’s PC', 'no flag, no change');
  assert.equal(await foot({ source: 'conversation', messages: 40, partial: false }, DOT), 'Read 40 messages of this chat · Written on Dot’s PC', 'only true says it');
});

// ------------------------------------------------------------------ a stream that ended unseen (L21)

function fakeTimers() {
  const live = new Map();
  const delays = [];
  let n = 0;
  return { set: (fn, ms) => { n += 1; live.set(n, fn); delays.push(ms); return n; }, clear: (id) => { live.delete(id); },
    fire: () => { const fns = [...live.values()]; live.clear(); fns.forEach((fn) => fn()); }, live, delays };
}
const INTERRUPTED = 'The recap was interrupted. Ask again.';

test('a recap whose end never came ends itself at the host\'s time bound and ten seconds, with the interrupted sentence', async (t) => {
  const timers = fakeTimers();
  const e = await bareEnv(t, { timers });
  await e.press();
  assert.equal(timers.live.size, 1, 'one clock while it waits');
  assert.equal(timers.delays.at(-1), catchUp.RECAP_BOUND_MS);
  assert.equal(catchUp.RECAP_BOUND_MS, 5 * 60_000 + 10_000, 'the host\'s five minutes and ten seconds');
  e.push({ state: 'writing' });
  assert.equal(timers.live.size, 1, 'a frame starts the clock over, it does not add one');
  assert.match(e.text(), /Writing your recap/);
  timers.fire();
  assert.match(e.text(), new RegExp(INTERRUPTED));
  assert.equal(e.slot().querySelector('.team-live-line'), null, 'no line is left writing');
  assert.equal(e.slot().querySelector('[data-catch-up="copy"]'), null);
  assert.equal(e.button().hasAttribute('aria-busy'), false);
  assert.equal(e.active(), false, 'nobody listens');
  assert.equal(timers.live.size, 0);
  click(e.win, e.slot().querySelector('[data-catch-up="dismiss"]'));
  assert.deepEqual(cancelOf(e), [], 'nothing is out to stop');
  assert.equal(e.text(), '');
});

test('a recap that ends in time leaves no clock; Dismiss clears it', async (t) => {
  const timers = fakeTimers();
  const e = await bareEnv(t, { timers });
  await e.press();
  e.push({ state: 'done', text: 'fine' });
  assert.equal(timers.live.size, 0, 'done clears the clock');
  await e.press();
  assert.equal(timers.live.size, 1);
  click(e.win, e.slot().querySelector('[data-catch-up="dismiss"]'));
  assert.equal(timers.live.size, 0, 'Dismiss clears it');
});

test('a recap ends at once when the team is no longer online: the stream that carried its end is gone', async (t) => {
  const e = await bareEnv(t, { timers: fakeTimers() });
  await e.press();
  e.push({ state: 'writing' });
  e.redraw();
  await flush();
  assert.match(e.text(), /Writing your recap/, 'online: still writing');
  for (const state of ['reconnecting', 'offline']) {
    await e.press().catch(() => {});
    e.redraw({ team: { team_id: OTHER, role: 'member', state } });
    await flush();
    assert.match(e.text(), new RegExp(INTERRUPTED), state);
    assert.equal(e.active(), false, state);
    click(e.win, e.slot().querySelector('[data-catch-up="dismiss"]'));
    e.redraw();
    await flush();
  }
});

test('the same ending for a thread or a Project Chat: its own rights say the team left "online"', async (t) => {
  const doc = new JSDOM('<body><div id="root"></div><div id="slot"></div></body>').window.document;
  const timers = fakeTimers();
  let online = true;
  let listener = null;
  const calls = [];
  const slot = doc.getElementById('slot');
  const ctrl = catchUp.createCatchUp({ doc, teamId: OTHER, kind: 'thread', channelId: CHAN, rootId: ROOT, timers, rights: () => ({ online, project: null }),
    call: async (method, body) => { calls.push(method); return method === 'chatCatchUp' ? { ok: true, catch_up_id: CU } : { ok: true, cancelled: true }; },
    subscribe: (fn) => { listener = fn; return () => { listener = null; }; }, slot: () => slot, button: () => null });
  await ctrl.press();
  listener({ team_id: OTHER, ...frameOf({ state: 'writing', root_id: ROOT }) });
  ctrl.sync();
  assert.match(slot.textContent, /Writing your recap/);
  online = false;
  ctrl.sync();
  assert.match(strip(slot.textContent), new RegExp(INTERRUPTED));
  assert.equal(listener, null);
  ctrl.dispose();
});

// ------------------------------------------------------------------ the channel button is wired where it is drawn (L20)

test('the channel\'s Catch me up needs no listener on the document: it is wired on its own pane once, however often the header is drawn', async (t) => {
  const h = harness({ show: false, answers: { chatCatchUp: { ok: true, catch_up_id: CU } } });
  t.after(h.restore);
  const doc = h.window.document;
  const onDocument = [];
  const addToDocument = doc.addEventListener.bind(doc);
  doc.addEventListener = (type, ...rest) => { onDocument.push(type); return addToDocument(type, ...rest); };
  const main = doc.createElement('div');
  main.className = 'team-main';
  const onMain = [];
  const addToMain = main.addEventListener.bind(main);
  main.addEventListener = (type, ...rest) => { onMain.push(type); return addToMain(type, ...rest); };
  const head = () => '<div class="team-head__actions">' + catchUp.channelButton(vmOf()) + '</div>';
  main.innerHTML = head() + '<div data-team-region="composer"></div>';
  doc.body.append(main);
  await flush();
  for (let i = 0; i < 3; i += 1) { main.querySelector('.team-head__actions').outerHTML = head(); await flush(); }
  assert.equal(onDocument.includes('click'), false, 'no click listener on the document');
  assert.equal(onMain.filter((type) => type === 'click').length, 1, 'one on the pane, not one per drawing');
  click(h.window, main.querySelector('[data-catch-up="press"]'));
  await flush();
  assert.equal(h.sent('chatCatchUp').length, 1, 'the press asks');
  assert.ok(main.querySelector('[data-team-recap] .team-live-line'), 'and the line stands in its place');
  click(h.window, main.querySelector('[data-catch-up="dismiss"]'));
  assert.equal(main.querySelector('[data-team-recap] .team-live-line'), null, 'a press in the slot is heard by the same listener');
});

test('row 226: the header button is greyed with the model sentence while the team default is offered by no ready PC and the channel has no pick, and for a pick that went offline', () => {
  const node = (models, over = {}) => ({ node_id: 'node_AAAAAAAAAAAAAAAA', member_id: DOT, label: 'Tower', online: true, paused: false, models, ...over });
  const down = { nodes: [node([{ name: 'gemma4:12b', thinking: false }])], team_model: 'qwen3:14b', automatic_model: null };
  const up = { nodes: [node([{ name: 'qwen3:14b', thinking: true }])], team_model: 'qwen3:14b', automatic_model: null };
  const button = (over) => dom(catchUp.channelButton(vmOf(over))).querySelector('button');
  const sentence = 'Ask Jenny. The team’s model is not available now: pick another.';
  assert.equal(button({ pool: down }).disabled, true);
  assert.equal(strip(button({ pool: down }).title), sentence);
  assert.equal(strip(button({ pool: down }).getAttribute('aria-description')), sentence, 'described as well as titled');
  assert.equal(button({ pool: up }).disabled, false);
  assert.equal(button({ pool: null }).disabled, false, 'an unread GPU list claims nothing');
  assert.equal(button({ pool: up, row: { kind: 'team', jenny: { model: 'old:7b' } } }).disabled, true);
  assert.equal(strip(button({ pool: up, row: { kind: 'team', jenny: { model: 'old:7b' } } }).title), 'old:7b is offline. Pick another model or use the team default.');
  assert.equal(button({ pool: down, row: { kind: 'team', jenny: { model: 'qwen3:14b' } } }).disabled, true, 'a pick the PCs here do not offer');
  assert.equal(button({ pool: down, row: { kind: 'team', jenny: { model: 'gemma4:12b' } } }).disabled, false, 'a pick that is offered needs the default no more');
  assert.equal(strip(button({ pool: down, team: { team_id: OTHER, role: 'member', state: 'offline' } }).title), 'Available when the team is online.', 'the earlier reasons come first');
  assert.equal(strip(button({ pool: down, direct: ['member_dot'], row: { kind: 'dm' } }).title), 'Catch me up isn’t available in direct messages.');
  assert.equal(catchUp.reasonFor({ direct: false, archived: false, readOnly: false, online: true, project: null, modelWhy: sentence }), sentence);
  assert.equal(catchUp.reasonFor({ direct: false, archived: false, readOnly: false, online: false, project: null, modelWhy: sentence }), 'Available when the team is online.');
});
