'use strict';

// new-test-file: what both Team logs share is a new module (renderer-team-log-view.js); the timeline suite is at its
// size. Keeping the reader's place through a change of size, the jump button's count, the placeholder rows, one
// announcement per arrival, and a scrolled-up arrival that does not move.

const test = require('node:test');
const assert = require('node:assert/strict');

const { DOT, OTHER, CHAN, MAYA, message, openChat, flush, heldAnswers } = require('./helpers/team-settings-harness');
const { S1, message: convMessage, snapshot, flush: tick } = require('./helpers/team-project-renderer-host');
const { mount } = require('./helpers/team-conversation-mount');
const { createLogView, createSay } = require('../renderer/team/renderer-team-log-view');
const { JSDOM } = require('jsdom');

// A scroller whose sizes the test sets, with rows 100 px tall and a ResizeObserver it fires.
function stage({ rows = 20, height = 400, unseen } = {}) {
  const dom = new JSDOM('<!doctype html><div id="s"><div id="c"></div></div><button></button>');
  const { window } = dom;
  const s = window.document.getElementById('s');
  const button = window.document.querySelector('button');
  button.innerHTML = '<span data-jump-words></span>';
  const geo = { height, rows, above: 0, top: 0 };
  const max = () => Math.max(0, geo.rows * 100 + geo.above - geo.height);
  Object.defineProperties(s, { clientHeight: { get: () => geo.height }, scrollHeight: { get: () => geo.rows * 100 + geo.above },
    scrollTop: { get: () => Math.min(geo.top, max()), set: (v) => { geo.top = Math.max(0, Math.min(v, max())); } } });
  s.getBoundingClientRect = () => ({ top: 0, bottom: geo.height });
  for (let i = 0; i < rows; i += 1) {
    const row = window.document.createElement('div');
    row.className = 'team-msg';
    row.setAttribute('data-message-id', 'm' + i);
    row.getBoundingClientRect = () => { const t = i * 100 + geo.above - s.scrollTop; return { top: t, bottom: t + 100 }; };
    s.firstElementChild.appendChild(row);
  }
  let resize = null;
  window.ResizeObserver = class { constructor(fn) { resize = fn; } observe() {} unobserve() {} disconnect() { resize = null; } };
  const frames = [];
  const view = createLogView({ scroller: s, button, content: () => [s.firstElementChild], frames: { request: (fn) => frames.push(fn), cancel() {} } });
  const changed = () => { resize([]); resize([]); assert.equal(frames.length, 1, 'one write a frame'); frames.pop()(); };
  return { s, button, geo, view, changed, words: () => button.textContent, max, unseen };
}

test('P4: at the bottom a change of size keeps the bottom; scrolled up it keeps the first row seen', () => {
  const t = stage();
  t.view.follow();
  t.view.note();
  t.geo.height = 300;
  t.changed();
  assert.equal(t.s.scrollTop, t.max());
  t.s.scrollTop = 550;
  t.view.scrolled();
  t.geo.above = 40; // something above the reader grew
  t.changed();
  assert.equal(t.s.scrollTop, 590);
  t.geo.height = 200;
  t.changed();
  assert.equal(t.s.scrollTop, 590);
});

test('P6: the button shows past one screen or 400 px, or with unseen messages, and counts them; the bottom clears it', () => {
  const t = stage();
  t.view.follow();
  t.view.note();
  assert.equal(t.button.hidden, true);
  t.s.scrollTop = t.max() - 400;
  t.view.scrolled();
  assert.equal(t.button.hidden, true);
  t.s.scrollTop = t.max() - 401;
  t.view.scrolled();
  assert.deepEqual([t.button.hidden, t.words()], [false, 'Jump to latest']);
  t.s.scrollTop = t.max() - 50;
  t.view.scrolled();
  t.view.arrived(1);
  assert.deepEqual([t.button.hidden, t.words()], [false, '1 new']);
  t.view.arrived(120);
  assert.equal(t.words(), '99+ new');
  t.s.scrollTop = t.max();
  t.view.scrolled();
  assert.deepEqual([t.button.hidden, t.view.unseen()], [true, 0]);
  t.view.arrived(2);
  assert.equal(t.view.unseen(), 0, 'nothing is unseen at the bottom');
});

test('P5: one arrival is who and the first 120 characters; several are counted', () => {
  const region = { textContent: '' };
  const say = createSay(region, (id) => (id === 'member_x' ? 'Xi' : id));
  say([{ who: 'Maya', text: 'hi <@member_x>\n' + 'a'.repeat(200) }]);
  assert.equal(region.textContent, 'Maya: ' + ('hi @Xi ' + 'a'.repeat(200)).slice(0, 120));
  say([{ who: 'a', text: '1' }, { who: 'b', text: '2' }]);
  assert.equal(region.textContent, '2 new messages');
});

const skeletons = (root) => root.querySelectorAll('.team-loading__row').length;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('P3: a channel\'s first page on its way draws five placeholder rows after 150 ms, then the messages take their place', async (t) => {
  const held = heldAnswers();
  const { h } = await openChat({ answers: { chatHistory: held.answer } });
  t.after(h.restore);
  const log = h.view.q('.team-scroll');
  assert.equal(log.getAttribute('aria-busy'), 'true');
  await wait(200);
  assert.equal(skeletons(h.view.q('[data-team-region="timeline"]')), 5);
  assert.equal(h.view.q('.team-loading').getAttribute('aria-hidden'), 'true');
  held.release({ ok: true, messages: [message(1)], has_more: false });
  await flush();
  assert.equal(skeletons(h.view.q('[data-team-region="timeline"]')), 0);
  assert.equal(log.hasAttribute('aria-busy'), false);
  assert.equal(log.getAttribute('data-loaded-in'), 'true');
});

test('P5: a channel says a teammate\'s arrival once, never your own or the first page; the log is not live', async (t) => {
  const { h } = await openChat({ messages: [message(1)] });
  t.after(h.restore);
  const said = () => h.view.q('[data-team-log-announce]').textContent;
  const push = (messages, reset = false) => h.listeners.chat({ team_id: OTHER, type: 'messages', channel_id: CHAN, reset, messages });
  assert.deepEqual([h.view.q('.team-scroll').getAttribute('aria-live'), said()], ['off', '']);
  push([message(2, { author: { kind: 'member', member_id: DOT }, text: 'mine' })]);
  await flush();
  assert.equal(said(), '');
  push([message(3, { author: { kind: 'member', member_id: MAYA }, text: 'theirs' })]);
  await flush();
  assert.match(said(), /: theirs$/);
  push([message(3, { author: { kind: 'member', member_id: MAYA }, text: 'theirs, edited', rev: 9 })]);
  await flush();
  assert.match(said(), /: theirs$/);
});

test('a Project Chat draws placeholders on its way, says a teammate once, and a row that lands while scrolled up does not move', async (t) => {
  const m = mount(t, { hold: true, open: { ok: true, snapshot: snapshot() } });
  const log = m.q('.team-conv__scroll');
  assert.deepEqual([log.getAttribute('aria-busy'), log.getAttribute('aria-live'), skeletons(m.root)], ['true', 'off', 0]);
  m.advance(150);
  assert.equal(skeletons(m.root), 5);
  m.held[0]();
  await tick();
  assert.deepEqual([log.hasAttribute('aria-busy'), skeletons(m.root), m.q('[data-conv-region="arrivals"]').textContent], [false, 0, '']);
  Object.defineProperties(log, { clientHeight: { value: 400 }, scrollHeight: { value: 2000 } });
  log.scrollTop = 100;
  log.dispatchEvent(new m.window.Event('scroll'));
  const theirs = convMessage('m3', 'user', 'look at this', { kind: 'team_message', author: { kind: 'member', member_id: MAYA } });
  m.conv.push({ kind: 'snapshot', session_id: S1, snapshot: snapshot({ messages: [...snapshot().messages, theirs] }) });
  assert.equal(m.q('[data-conv-region="arrivals"]').textContent, 'Maya: look at this');
  assert.equal(m.q('.team-msg[data-message-id="m3"]').hasAttribute('data-arrived'), false);
  assert.equal(m.q('.chat-jump-latest').textContent.trim(), '1 new');
});
