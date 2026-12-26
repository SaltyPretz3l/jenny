'use strict';

// new-test-file: row 271, a new surface: which rows of a Team log arrived live (renderer-team-motion.js) and the
// mounted cases that depend on it (the channel log, a project chat whose log is written whole, reaction chips).

const test = require('node:test');
const assert = require('node:assert/strict');

const motion = require('../renderer/team/renderer-team-motion');
const { ME, DOT, OTHER, CHAN, flush, message, msgId, openChat, chatChannel, overview } = require('./helpers/team-settings-harness');
const { snapshot, approval, message: said, MAYA } = require('./helpers/team-project-renderer-host');
const { mount } = require('./helpers/team-conversation-mount');

const row = (key, over = {}) => ({ key, ...over });
const rows = (...keys) => keys.map((key) => row(key));

test('the first draw of a log and a switch to another one animate nothing', () => {
  const arrivals = motion.createArrivals();
  assert.deepEqual(arrivals.draw('a', rows('1', '2')), []);
  assert.deepEqual(arrivals.draw('a', rows('1', '2', '3')), ['3']);
  assert.deepEqual(arrivals.draw('b', rows('9', '10')), []);
  assert.deepEqual(arrivals.draw('a', rows('1', '2', '3', '4')), [], 'back again is a first draw');
});

test('a log that is not loaded yet records nothing; its first loaded draw is the first', () => {
  const arrivals = motion.createArrivals();
  assert.deepEqual(arrivals.draw('a', [], { ready: false }), []);
  assert.deepEqual(arrivals.draw('a', rows('1')), []);
  assert.deepEqual(arrivals.draw('a', rows('1', '2')), ['2']);
  assert.deepEqual(arrivals.draw('a', rows('1', '2'), { ready: false }), []);
  assert.deepEqual(arrivals.draw('a', rows('1', '2', '3')), [], 'read again');
});

test('the first message of an empty log arrives', () => {
  const arrivals = motion.createArrivals();
  arrivals.draw('a', []);
  assert.deepEqual(arrivals.draw('a', rows('1')), ['1']);
});

test('older rows above what is held, a catch-up of more than 3 and a quiet draw animate nothing', () => {
  const arrivals = motion.createArrivals();
  arrivals.draw('a', rows('5', '6'));
  assert.deepEqual(arrivals.draw('a', rows('3', '4', '5', '6')), []);
  assert.deepEqual(arrivals.draw('a', rows('3', '4', '5', '6', '7', '8', '9', '10')), []);
  assert.deepEqual(arrivals.draw('a', rows('5', '6', '7', '8', '9', '10', '11'), { quiet: true }), []);
  assert.deepEqual(arrivals.draw('a', rows('9', '10', '11', '12', '13', '14')), ['12', '13', '14'], 'three is not a catch-up');
});

test('a row animates once, and out of view only your own', () => {
  const arrivals = motion.createArrivals();
  arrivals.draw('a', rows('1'));
  assert.deepEqual(arrivals.draw('a', [row('1'), row('2'), row('3', { own: true })], { pinned: false }), ['3']);
  assert.deepEqual(arrivals.draw('a', rows('1', '2', '3')), [], 'scrolled back down: still not new');
});

test('a waiting post and its sent message are one row, also when the message comes a draw later', () => {
  const arrivals = motion.createArrivals();
  const pending = row('out:e1', { own: true, temp: true, as: 'own' });
  const sent = row('msg:m1', { own: true, as: 'own' });
  arrivals.draw('a', rows('0'));
  assert.deepEqual(arrivals.draw('a', [row('0'), pending]), ['out:e1']);
  assert.deepEqual(arrivals.draw('a', rows('0')), []);
  assert.deepEqual(arrivals.draw('a', [row('0'), sent]), []);
  assert.deepEqual(arrivals.draw('a', [row('0'), sent, row('msg:m2', { own: true, as: 'own' })]), ['msg:m2'], 'the next one is new');
});

test('a second post while the first turns into its message still animates', () => {
  const arrivals = motion.createArrivals();
  arrivals.draw('a', rows('0'));
  arrivals.draw('a', [row('0'), row('out:1', { own: true, temp: true, as: 'own' })]);
  assert.deepEqual(arrivals.draw('a', [row('0'), row('msg:1', { own: true, as: 'own' }), row('out:2', { own: true, temp: true, as: 'own' })]), ['out:2']);
});

test('what is remembered is bounded', () => {
  const arrivals = motion.createArrivals({ cap: 10 });
  for (let i = 0; i < 50; i += 1) arrivals.draw('a', rows('r' + i));
  assert.ok(arrivals.size() <= 10);
  for (let i = 0; i < 50; i += 1) arrivals.chips('r' + i, ['x']);
  assert.ok(arrivals.size() <= 20);
});

test('a chip pops only when it appears on a row already drawn', () => {
  const arrivals = motion.createArrivals();
  arrivals.draw('a', rows('1'));
  assert.deepEqual(arrivals.chips('1', ['👍']), [], 'a first draw');
  assert.deepEqual(arrivals.chips('1', ['👍']), [], 'a count change keeps the same chip');
  assert.deepEqual(arrivals.chips('1', ['👍', '🎉']), ['🎉']);
  assert.deepEqual(arrivals.draw('a', rows('1', '2', '3', '4', '5')), []);
  assert.deepEqual(arrivals.chips('1', ['👍', '🎉', '👀']), [], 'after a catch-up the chips are read again, not popped');
});

test('a turned-off helper animates nothing', () => {
  const arrivals = motion.createArrivals({ enabled: false });
  arrivals.draw('a', rows('1'));
  assert.deepEqual(arrivals.draw('a', rows('1', '2')), []);
});

// ------------------------------------------------------------------ mounted: the channel log

const push = (h, messages) => h.listeners.chat({ team_id: OTHER, type: 'messages', channel_id: CHAN, reset: false, messages });
const msgRow = (h, seq) => h.view.q(`.team-scroll .team-msg[data-message-id="${msgId(seq)}"]`);
const marked = (h) => h.view.qa('.team-scroll [data-arrived]');
// The harness team's own member is DOT (also the messages' default author); ME stands for another member here.
const theirs = (seq) => message(seq, { author: { kind: 'member', member_id: ME } });

test('a message that arrives live is marked once; a page of older ones is not', async (t) => {
  const older = { ok: true, messages: [message(8), message(9)], has_more: false };
  const { h, box, scroller } = await openChat({ messages: [message(10), message(11)], answers: {
    chatHistory: (p) => (p && p.before_seq ? older : { ok: true, messages: [message(10), message(11)], has_more: true }) } });
  t.after(h.restore);
  assert.equal(marked(h).length, 0, 'first load');
  push(h, [message(12)]);
  assert.equal(marked(h).length, 1);
  assert.equal(msgRow(h, 12).hasAttribute('data-arrived'), true);
  const node = msgRow(h, 12);
  push(h, [message(12, { rev: 3, reactions: { '👍': [DOT] } })]);
  assert.equal(msgRow(h, 12), node, 'redrawn in place, the mark still on it');
  box.scroll(scroller(), 0);
  await flush();
  assert.ok(msgRow(h, 8), 'the older page came');
  assert.equal(msgRow(h, 8).hasAttribute('data-arrived'), false);
  assert.equal(msgRow(h, 9).hasAttribute('data-arrived'), false);
});

test('scrolled up, a message from another member is not marked', async (t) => {
  const many = Array.from({ length: 30 }, (_, i) => message(i + 1));
  const { h, box, scroller } = await openChat({ messages: many });
  t.after(h.restore);
  box.scroll(scroller(), 100);
  push(h, [theirs(31)]);
  assert.ok(msgRow(h, 31));
  assert.equal(marked(h).length, 0);
});

test('your own post is marked while waiting and not again when it is sent', async (t) => {
  const { h } = await openChat({ messages: [message(1)] });
  t.after(h.restore);
  const entry = { entry_id: 'out_1', operation: 'post', state: 'queued', channel_id: CHAN, text: 'hello', created_at: new Date().toISOString() };
  h.listeners.chat({ team_id: OTHER, type: 'outbox', outbox: [entry], settled: [] });
  const waiting = h.view.q('.team-msg[data-pending]');
  assert.equal(waiting.hasAttribute('data-arrived'), true);
  push(h, [message(2, { text: 'hello', created_at: entry.created_at })]);
  h.listeners.chat({ team_id: OTHER, type: 'outbox', outbox: [], settled: [{ entry_id: 'out_1', ok: true, message_id: msgId(2) }] });
  assert.equal(h.view.q('.team-msg[data-pending]'), null);
  assert.equal(msgRow(h, 2).hasAttribute('data-arrived'), false);
});

test('another channel opens without motion', async (t) => {
  const second = 'chan_c_aaaaaaaaaaaaaaaa';
  const other = chatChannel({ channel_id: second, kind: 'channel', name: 'other', topic: '' });
  const { h } = await openChat({ messages: [message(1), message(2)], answers: { chatOverview: overview({ channels: [chatChannel(), other] }) } });
  t.after(h.restore);
  push(h, [message(3)]);
  assert.equal(marked(h).length, 1);
  h.view.q(`[data-team-channel="${second}"]`).click();
  await flush();
  assert.ok(h.view.qa('.team-scroll .team-msg').length, 'the other channel is drawn');
  assert.equal(marked(h).length, 0);
});

test('a reaction added live pops its chip once; a count change does not', async (t) => {
  const { h } = await openChat({ messages: [message(1, { rev: 1, reactions: { '👍': [DOT] } })] });
  t.after(h.restore);
  const chips = () => h.view.qa('.team-react[data-arrived]').map((el) => el.dataset.emoji);
  assert.deepEqual(chips(), [], 'a chip of a first draw');
  push(h, [message(1, { rev: 2, reactions: { '👍': [DOT, ME] } })]);
  assert.deepEqual(chips(), [], 'a count change');
  push(h, [message(1, { rev: 3, reactions: { '👍': [DOT, ME], '🎉': [DOT] } })]);
  assert.deepEqual(chips(), ['🎉']);
});

test('a thread column is marked as it opens; its first replies are not, a live one is', async (t) => {
  const replyTo = (seq) => message(seq, { thread_root_id: msgId(1) });
  const { h } = await openChat({ messages: [message(1, { reply_count: 1, last_reply_at: new Date().toISOString() })],
    answers: { chatThread: { ok: true, root: message(1, { reply_count: 1 }), replies: [replyTo(2)], has_more: false } } });
  t.after(h.restore);
  h.view.q('.team-scroll [data-team-msg-action="thread"]').click();
  await flush();
  const column = h.view.q('aside.team-thread');
  assert.equal(column.hasAttribute('data-arrived'), true);
  assert.equal(column.querySelectorAll('.team-msg').length, 2);
  assert.equal(column.querySelectorAll('.team-msg[data-arrived]').length, 0, 'the first load');
  push(h, [replyTo(3)]);
  await flush();
  assert.equal(column.querySelector(`.team-msg[data-message-id="${msgId(3)}"]`).hasAttribute('data-arrived'), true);
});

// ------------------------------------------------------------------ mounted: a project chat

const MAYAS = { author: { kind: 'member', member_id: MAYA }, kind: 'team_message' };
const held = () => [said('m1', 'user', 'Why twice?', { author: { kind: 'member', member_id: MAYA } }), said('m2', 'assistant', 'It reads it once.')];

test('a project chat whose log is written whole marks the new row in that write only', async (t) => {
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages: held() }) } });
  await flush();
  const arrived = () => [...m.root.querySelectorAll('[data-conv-region="log"] [data-arrived]')];
  assert.equal(arrived().length, 0, 'first load');
  const next = said('m3', 'user', 'One more', MAYAS);
  m.conv.push({ kind: 'snapshot', snapshot: snapshot({ cursor: 2, messages: held().concat(next) }) });
  assert.equal(arrived().length, 1);
  assert.equal(arrived()[0].dataset.messageId, 'm3');
  m.conv.push({ kind: 'snapshot', snapshot: snapshot({ cursor: 3, messages: held().concat(next, said('m4', 'user', 'And again', MAYAS)) }) });
  assert.deepEqual(arrived().map((el) => el.dataset.messageId), ['m4'], 'the replaced m3 does not animate again');
});

test('the approval dock is marked when its card appears', async (t) => {
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages: held() }) } });
  await flush();
  const active = { stream_id: 'stream_1', turn_id: 'turn_1', user_message_id: 'm1', status: 'running' };
  m.conv.push({ kind: 'snapshot', snapshot: snapshot({ cursor: 2, messages: held(), active_turn: active, pending_approvals: [approval()] }) });
  await flush();
  assert.equal(m.root.querySelector('[data-approval-dock]').hasAttribute('data-arrived'), true);
});

test('a chat that opens with an approval waiting shows its card without the rise', async (t) => {
  const active = { stream_id: 'stream_1', turn_id: 'turn_1', user_message_id: 'm1', status: 'running' };
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages: held(), active_turn: active, pending_approvals: [approval()] }) } });
  await flush();
  const dock = m.root.querySelector('[data-approval-dock]');
  assert.deepEqual([dock.hidden, dock.hasAttribute('data-arrived')], [false, false]);
});
