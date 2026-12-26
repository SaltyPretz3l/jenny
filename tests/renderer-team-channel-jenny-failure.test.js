'use strict';

// new-test-file: renderer-team-channel-jenny.test.js is at the 600-line cap; this holds what a failed @Jenny reply says, in the thread and in the channel.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const jenny = require('../renderer/team/renderer-team-channel-jenny');
const { OTHER, CHAN, DOT, MAYA, flush, inventory, message, openChat } = require('./helpers/team-settings-harness');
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
