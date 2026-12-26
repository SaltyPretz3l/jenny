'use strict';

// Owner option C (2026-10-20): a queued send is its own user bubble in the
// conversation, greyed until it starts, with one line of state and actions under it. Withdraw
// puts the text back in the composer as a draft; Up in an empty composer takes them all back.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const queueView = require('../renderer/chat/renderer-runtime-queue-view');

function setup(t, ids = ['user_a', 'user_b']) {
  const dom = new JSDOM(`<!doctype html><html><body><div class="chat-timeline" id="timeline">${ids
    .map((id) => `<article class="chat-entry" data-message-id="${id}"><div class="chat-bubble">${id}</div>`
      + '<div class="chat-hover-row"></div></article>').join('')}</div><textarea id="input"></textarea></body></html>`);
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  return { dom, doc, timeline: doc.getElementById('timeline'), input: doc.getElementById('input') };
}

function row(overrides = {}) {
  return { key: 'durable_a', workId: 'work_a', userId: 'user_a', prompt: 'Say hello in five words.', status: 'pending',
    queued: true, position: 1, wait: null, resumable: true, ...overrides };
}

const article = (doc, id) => doc.querySelector(`.chat-entry[data-message-id="${id}"]`);

test('a queued send greys its own bubble and gets a "Queued" line with Withdraw; the strip keeps nothing for it', (t) => {
  const { doc, timeline } = setup(t);
  const shown = queueView.syncQueuedBubbles({ timeline, rows: [row()], actions: { withdraw: () => true } });
  assert.deepEqual([...shown], ['durable_a']);
  const node = article(doc, 'user_a');
  assert.equal(node.getAttribute('data-queued-send'), 'queued');
  const meta = node.querySelector('[data-queued-send-meta]');
  assert.match(meta.textContent, /^Queued\s*Withdraw$/u);
  assert.equal(meta.querySelector('button').disabled, false);
  assert.equal(article(doc, 'user_b').hasAttribute('data-queued-send'), false);
});

test('an idle direct send, a running send, a detached paused reply and a bubble not drawn are not decorated', (t) => {
  const { doc, timeline } = setup(t);
  const shown = queueView.syncQueuedBubbles({ timeline, actions: {}, rows: [
    row({ key: 'idle', queued: false }),
    row({ key: 'run', status: 'running' }),
    row({ key: 'work:x', userId: '', detached: true, status: 'paused' }),
    row({ key: 'missing', userId: 'user_zz' }),
  ] });
  assert.equal(shown.size, 0);
  assert.equal(doc.querySelectorAll('[data-queued-send]').length, 0);
});

test('a button drawn anew between press and release still takes the click, once; one that stayed is left to the browser', (t) => {
  const { dom, doc, timeline } = setup(t);
  let calls = 0;
  const sync = () => queueView.syncQueuedBubbles({ timeline, rows: [row()], actions: { withdraw: () => { calls += 1; return true; } } });
  const fire = (type) => article(doc, 'user_a').querySelector('button').dispatchEvent(new dom.window.MouseEvent(type, { bubbles: true, button: 0 }));
  sync();
  fire('pointerdown');
  fire('mousedown');
  fire('mouseup');
  assert.equal(calls, 0, 'the browser sends this click itself');
  fire('pointerdown');
  article(doc, 'user_a').querySelector('[data-queued-send-meta]').remove(); // the pane's redraw, before mousedown
  timeline.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, button: 0 }));
  sync();
  fire('mouseup');
  assert.equal(calls, 1);
  fire('mouseup');
  assert.equal(calls, 1, 'a release with no press does nothing');
});

test('Withdraw withdraws the send and puts its text back in the composer ahead of what is typed', async (t) => {
  const { doc, timeline, input } = setup(t);
  const withdrawn = [];
  const inputs = [];
  input.addEventListener('input', () => inputs.push(input.value));
  input.value = 'half typed';
  const actions = {
    withdraw: async (target) => { withdrawn.push(target.key); return true; },
    putDraft: (texts) => queueView.putBackInComposer(input, texts),
  };
  queueView.syncQueuedBubbles({ timeline, rows: [row()], actions });
  article(doc, 'user_a').querySelector('.queued-send-meta__action--withdraw').click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(withdrawn, ['durable_a']);
  assert.equal(input.value, 'Say hello in five words.\nhalf typed');
  assert.deepEqual(inputs, ['Say hello in five words.\nhalf typed'], 'the composer hears the same input event as typing');
});

test('a refused withdrawal keeps the composer as it was', async (t) => {
  const { doc, timeline, input } = setup(t);
  const actions = { withdraw: async () => false, putDraft: (texts) => queueView.putBackInComposer(input, texts) };
  queueView.syncQueuedBubbles({ timeline, rows: [row()], actions });
  article(doc, 'user_a').querySelector('.queued-send-meta__action--withdraw').click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(input.value, '');
});

// JB-507: the words came back before the runtime had let go of the message, so one text could be both sent and drafted.
test('a withdrawal confirmed later puts the text back then, once, and names the chat it was sent in', async (t) => {
  const { doc, timeline } = setup(t);
  let confirm = null;
  const back = [];
  const actions = {
    withdraw: async (_row, onLate) => { confirm = onLate; return false; },
    putDraft: (texts, sessionId) => back.push([sessionId, texts]),
  };
  queueView.syncQueuedBubbles({ timeline, rows: [row({ sessionId: 'chat-a' })], actions });
  article(doc, 'user_a').querySelector('.queued-send-meta__action--withdraw').click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(back, [], 'not while it is still being withdrawn');
  confirm();
  assert.deepEqual(back, [['chat-a', ['Say hello in five words.']]]);
});

test('the line follows the send: withdrawing, paused with Resume, stuck with Restart engine, then gone once it starts', (t) => {
  const { doc, timeline } = setup(t);
  const actions = { withdraw: () => true, resume: () => true, restartEngine: () => true };
  queueView.syncQueuedBubbles({ timeline, rows: [row({ status: 'withdrawing' })], actions });
  const meta = () => article(doc, 'user_a').querySelector('[data-queued-send-meta]');
  assert.match(meta().textContent, /Withdrawing…/u);
  assert.equal(meta().querySelector('.queued-send-meta__action--withdraw').disabled, true);
  queueView.syncQueuedBubbles({ timeline, rows: [row({ status: 'paused' })], actions });
  assert.equal(article(doc, 'user_a').getAttribute('data-queued-send'), 'paused');
  assert.ok(meta().querySelector('.queued-send-meta__action--resume'));
  queueView.syncQueuedBubbles({ timeline, rows: [row({ wait: { reason: 'cleanup_unconfirmed' } })], actions });
  assert.equal(article(doc, 'user_a').getAttribute('data-queued-send'), 'stuck');
  assert.ok(meta().querySelector('.queued-send-meta__action--restart'));
  queueView.syncQueuedBubbles({ timeline, rows: [row({ status: 'running' })], actions });
  assert.equal(article(doc, 'user_a').hasAttribute('data-queued-send'), false);
  assert.equal(meta(), null);
});

test('an unchanged line is not rebuilt, so focus stays on its button', (t) => {
  const { doc, timeline } = setup(t);
  const actions = { withdraw: () => true };
  queueView.syncQueuedBubbles({ timeline, rows: [row()], actions });
  const button = article(doc, 'user_a').querySelector('.queued-send-meta__action--withdraw');
  button.focus();
  queueView.syncQueuedBubbles({ timeline, rows: [row()], actions });
  assert.equal(article(doc, 'user_a').querySelector('.queued-send-meta__action--withdraw'), button);
  assert.equal(doc.activeElement, button);
});

test('Up in an empty composer takes every queued send back, in order, as one draft', async (t) => {
  const { dom, input } = setup(t);
  const withdrawn = [];
  const rows = [row(), row({ key: 'durable_b', workId: 'work_b', userId: 'user_b', prompt: 'Draft the release note.', position: 2 })];
  const actions = {
    withdraw: async (target) => { withdrawn.push(target.key); return true; },
    putDraft: (texts) => queueView.putBackInComposer(input, texts),
  };
  const up = () => new dom.window.KeyboardEvent('keydown', { key: 'ArrowUp', cancelable: true });
  const event = up();
  assert.equal(queueView.handleTakeBackKeydown(event, { input, rows, actions }), true);
  assert.equal(event.defaultPrevented, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(withdrawn, ['durable_a', 'durable_b']);
  assert.equal(input.value, 'Say hello in five words.\nDraft the release note.');
  // With text in the composer, or nothing to take back, Up is the composer's own key.
  assert.equal(queueView.handleTakeBackKeydown(up(), { input, rows, actions }), false);
  input.value = '';
  assert.equal(queueView.handleTakeBackKeydown(up(), { input, rows: [row({ workId: '' })], actions }), false);
  assert.equal(queueView.handleTakeBackKeydown(new dom.window.KeyboardEvent('keydown', { key: 'ArrowUp', shiftKey: true }),
    { input, rows, actions }), false);
});

// 2026-11-03 live report: a timeline write (full-render morph, virtualizer remount) rebuilds the
// queued bubble from its own markup, which drops the attribute and the line, so mid-stream it read
// as a sent message until some later composer render. Every timeline commit now re-applies them.
const domPatch = require('../renderer/chat/renderer-stream-dom-patch-utils');
const { createRenderEffectsPipeline } = require('../renderer/chat/renderer-render-pipeline-render-effects');

function morphFromMarkup(doc, timeline) {
  const fresh = doc.createElement('div');
  fresh.innerHTML = timeline.innerHTML.replace(/ data-queued-send="[^"]*"/gu, '')
    .replace(/<div class="queued-send-meta"[\s\S]*?<\/div>(?=<\/article>)/u, '');
  domPatch.morphChildren(timeline, fresh);
}

test('a timeline write that rebuilds the bubble is followed by the queued look and line again', (t) => {
  const { doc, timeline } = setup(t);
  const previous = globalThis.rendererRuntimeQueueView;
  globalThis.rendererRuntimeQueueView = queueView;
  t.after(() => { globalThis.rendererRuntimeQueueView = previous; });
  queueView.syncQueuedBubbles({ timeline, rows: [row()], actions: { withdraw: () => true } });
  morphFromMarkup(doc, timeline);
  assert.equal(article(doc, 'user_a').hasAttribute('data-queued-send'), false, 'the morph strips the decoration');
  assert.equal(article(doc, 'user_a').querySelector('[data-queued-send-meta]'), null);
  const effects = createRenderEffectsPipeline({ dom: { chatTimeline: timeline } });
  effects.runPostTimelineRenderEffects([], { liveThinking: false });
  assert.equal(article(doc, 'user_a').getAttribute('data-queued-send'), 'queued');
  assert.match(article(doc, 'user_a').querySelector('[data-queued-send-meta]').textContent, /^Queued\s*Withdraw$/u);
  // A virtualizer remount restores the entry's inner markup: the line comes back with it.
  article(doc, 'user_a').querySelector('[data-queued-send-meta]').remove();
  effects.redecorateVirtualizedEntry(article(doc, 'user_a'));
  assert.ok(article(doc, 'user_a').querySelector('[data-queued-send-meta]'));
  assert.equal(article(doc, 'user_b').hasAttribute('data-queued-send'), false);
});

test('re-applying after a timeline write never revives a send the composer has since cleared', (t) => {
  const { doc, timeline } = setup(t);
  queueView.syncQueuedBubbles({ timeline, rows: [row()], actions: {} });
  queueView.syncQueuedBubbles({ timeline, rows: [row({ status: 'running' })], actions: {} });
  queueView.resyncQueuedBubbles(timeline);
  assert.equal(article(doc, 'user_a').hasAttribute('data-queued-send'), false);
  assert.equal(queueView.resyncQueuedBubbles(doc.createElement('div')).size, 0, 'a timeline never synced stays untouched');
});

// cost-growth 7: a keystroke re-renders the composer; with nothing queued now or
// at the last sync, the queued-bubble sync must not scan the whole timeline.
test('with nothing queued the bubble sync skips the timeline scan after the first clean pass', (t) => {
  const { doc, timeline } = setup(t);
  let scans = 0;
  const queryAll = timeline.querySelectorAll.bind(timeline);
  timeline.querySelectorAll = (selector) => { scans += 1; return queryAll(selector); };
  queueView.syncQueuedBubbles({ timeline, rows: [row()], actions: {} });
  assert.equal(article(doc, 'user_a').hasAttribute('data-queued-send'), true);
  queueView.syncQueuedBubbles({ timeline, rows: [], actions: {} });
  assert.equal(article(doc, 'user_a').hasAttribute('data-queued-send'), false, 'the started send is unmarked');
  scans = 0;
  for (let key = 0; key < 20; key += 1) queueView.syncQueuedBubbles({ timeline, rows: [], actions: {} });
  assert.equal(scans, 0);
});
