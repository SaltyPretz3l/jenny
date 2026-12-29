'use strict';

// new-test-file: renderer-team-channel-jenny.test.js is at the 600-line cap; this holds what a failed @Jenny reply says, in the thread and in the channel.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const jenny = require('../renderer/team/renderer-team-channel-jenny');
const { OTHER, CHAN, DOT, MAYA, flush, inventory, message, openChat, heldAnswers } = require('./helpers/team-settings-harness');
const words = require('../renderer/shell/renderer-settings-team-strings');

const label = (reason) => {
  const item = jenny.liveItem({ ask_id: 'ask_1', state: 'failed', reason, text: null, position: null }, {});
  const doc = new JSDOM(item.html).window.document;
  return doc.querySelector('.team-live-line__label').textContent;
};
const GENERAL = words.errorText({ code: '', reason: 'team_jenny_failed' });

test('a reply the serving PC could not finish names the cause the Project Chat would', () => {
  assert.equal(label('engine_unreachable'), GENERAL + ' No shared model was available.');
  assert.equal(label('engine_error'), GENERAL + ' The model returned an error.');
  assert.equal(label('engine_timeout'), GENERAL + ' It took too long to answer.');
  assert.equal(label('stream_incomplete'), GENERAL + ' The model stopped before the answer was finished.');
  assert.equal(label('team_jenny_failed'), GENERAL, 'no cause known');
});

test('the channel itself says a reply failed, with the thread closed', async (t) => {
  const ask = message(1);
  const { h } = await openChat({ messages: [ask] });
  t.after(h.restore);
  const link = () => h.view.q('.team-scroll .team-msg .team-thread-link');
  const frame = (state) => h.listeners.chat({ team_id: OTHER, type: 'jenny_stream', channel_id: CHAN, root_id: ask.id, ask_id: ask.id, state, text: null,
    position: null, served_by: null, reason: state === 'failed' ? 'engine_unreachable' : null, message_id: null });
  frame('waiting');
  await flush();
  assert.equal(link().textContent.trim(), 'Jenny is replying…');
  frame('failed');
  await flush();
  assert.equal(link().textContent.trim(), 'Jenny couldn’t finish this reply');
  assert.equal(link().dataset.teamMsgAction, 'thread');
});

test('a failed reply offers "Send again" to the member who asked, once, and not while another ask of theirs waits', async (t) => {
  const dom = new JSDOM('<div id="log"></div>');
  const saved = globalThis.inventory;
  globalThis.inventory = inventory();
  t.after(() => { globalThis.inventory = saved; });
  const scroll = dom.window.document.getElementById('log');
  const calls = [];
  let frame = { ask_id: 'msg_1', state: 'failed', reason: 'engine_error', text: null, position: null };
  let pending = [];
  let answer = { ok: true };
  const c = { me: DOT, online: true, canWrite: true, kind: 'team', archived: false, direct: false, project: null };
  const part = jenny.createThreadJenny({ scroll, chat: { jennyFrame: () => frame, pending: () => pending }, teamId: OTHER, channelId: CHAN, rootId: 'msg_1',
    ctx: () => c, rootText: () => '', messageById: () => ({ id: 'msg_1', author: { kind: 'member', member_id: DOT }, deleted: null }),
    redraw: () => draw(), writes: { call: async (method, payload) => { calls.push([method, payload]); return answer; } } });
  const draw = () => { const item = part.live(c); scroll.innerHTML = item ? item.html : ''; };
  const button = () => scroll.querySelector('[data-jenny-act="again"]');
  const press = () => button().dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  draw();
  assert.equal(button().textContent.trim(), 'Send again');
  for (const [over, why] of [[{ me: MAYA }, 'another member'], [{ online: false }, 'offline'], [{ canWrite: false }, 'a member who may not ask']]) {
    Object.assign(c, over); draw();
    assert.equal(button(), null, why);
    Object.assign(c, { me: DOT, online: true, canWrite: true });
  }
  pending = [{ channel_id: CHAN, thread_root_id: 'msg_1', text: '<@jenny> again', state: 'sending' }];
  draw();
  assert.equal(button(), null, 'another ask of theirs is waiting');
  pending = [];
  answer = { ok: false, error: { code: '', reason: 'team_jenny_busy' } };
  draw();
  press();
  await flush();
  assert.ok(scroll.querySelector('[role="alert"]').textContent, 'a refusal is said and the button stays');
  answer = { ok: true };
  const before = button();
  press();
  before.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  await flush();
  assert.deepEqual(calls, [['chatAskJenny', { channel_id: CHAN, message_id: 'msg_1' }], ['chatAskJenny', { channel_id: CHAN, message_id: 'msg_1' }]]);
  assert.equal(button(), null, 'no second press for the same failure');
  frame = { ...frame };
  draw();
  assert.ok(button(), 'a new failure offers it again');
  part.dispose();
});

test('the channel line offers "Send again" to the member who asked: one press, the refusal beside it, no thread opened', async (t) => {
  const ask = message(1);
  const theirs = message(2, { author: { kind: 'member', member_id: MAYA } });
  const gate = heldAnswers();
  const { h } = await openChat({ messages: [ask, theirs], answers: { chatAskJenny: gate.answer } });
  t.after(h.restore);
  const row = (m) => h.view.q(`[data-team-region="timeline"] .team-msg[data-message-id="${m.id}"]`);
  const button = () => row(ask).querySelector('[data-jenny-act="again"]');
  const fail = (m) => h.listeners.chat({ team_id: OTHER, type: 'jenny_stream', channel_id: CHAN, root_id: m.id, ask_id: m.id, state: 'failed', text: null,
    position: null, served_by: null, reason: 'engine_error', message_id: null });
  fail(ask);
  fail(theirs);
  await flush();
  assert.equal(row(theirs).querySelector('[data-jenny-act="again"]'), null, 'someone else’s ask');
  assert.ok(row(theirs).querySelector('.team-thread-link'), 'the failed line itself is there for everyone');
  assert.equal(button().textContent.trim(), 'Send again');
  assert.equal(button().tagName, 'BUTTON', 'a native button works from the keyboard');

  const first = button();
  first.focus();
  first.click();
  first.click();
  await flush();
  assert.deepEqual(gate.calls.map(({ channel_id, message_id }) => ({ channel_id, message_id })), [{ channel_id: CHAN, message_id: ask.id }]);
  assert.equal(button(), null, 'gone while the ask is out');
  assert.equal(h.window.document.activeElement, row(ask), 'the focus stays on the row');
  assert.equal(h.view.q('aside.team-thread'), null, 'the thread is not opened');

  gate.release({ ok: false, error: { code: '', reason: 'team_jenny_busy' } });
  await flush();
  assert.equal(row(ask).querySelector('[role="alert"]').textContent, words.errorText({ code: '', reason: 'team_jenny_busy' }));
  assert.equal(row(ask).querySelectorAll('[role="alert"]').length, 1);
  assert.equal(h.window.document.activeElement, button(), 'the focus is back on the button');

  button().click();
  gate.release({ ok: true });
  await flush();
  assert.equal(gate.calls.length, 2);
  assert.equal(button(), null, 'no second press for the same failure');
  assert.equal(row(ask).querySelector('[role="alert"]'), null);
});
