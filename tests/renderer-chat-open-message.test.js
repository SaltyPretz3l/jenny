'use strict';

// Row 278: opening a chat at one of its messages (renderer-chat-citation-jump-utils.js, whose own test file is full).
const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const jump = require('../renderer/chat/renderer-chat-citation-jump-utils');

function setup(t) {
  const dom = new JSDOM('<!doctype html><body><main id="a"></main><main id="b"></main></body>');
  const shown = { a: 'chat-1', b: '' };
  const scrolled = [];
  const controllers = ['a', 'b'].map((pane) => jump.createCitationJumpController({
    document: dom.window.document,
    window: dom.window,
    chatTimeline: dom.window.document.getElementById(pane),
    getSessionId: () => shown[pane],
    scrollMessageIntoView: (id, options) => { scrolled.push([pane, id, options.block]); return true; },
  }));
  const missing = [];
  const waits = [];
  const configure = (openSession) => jump.configureMessageOpener({ openSession, onMissing: () => missing.push(true), setTimer: (fn) => waits.push(fn) });
  t.after(() => { controllers.forEach((c) => c.dispose()); jump.configureMessageOpener(null); dom.window.close(); });
  const put = (pane, id) => { dom.window.document.getElementById(pane).innerHTML = `<article class="chat-entry" data-message-id="${id}" tabindex="-1"></article>`; };
  const tick = async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve(); };
  const run = async () => { await tick(); while (waits.length) { waits.shift()(); await tick(); } };
  return { dom, shown, scrolled, missing, waits, configure, put, tick, run };
}

test('waits for the chat, then centres and outlines the message in the pane that shows it', async (t) => {
  const h = setup(t);
  h.configure(async (id) => { h.shown.b = id; });
  const opened = jump.openSessionAtMessage('chat-2', 'm9');
  await h.tick();
  assert.equal(h.waits.length, 1, 'the transcript is not there yet');
  h.put('b', 'm9');
  await h.run();
  assert.equal(await opened, true);
  assert.deepEqual(h.scrolled.at(-1), ['b', 'm9', 'center']);
  assert.ok(h.dom.window.document.querySelector('#b .chat-citation-target-highlight'));
  assert.deepEqual(h.missing, []);
});

test('a second click wins; a missing message says so once; a chat that did not open stays silent', async (t) => {
  const h = setup(t);
  h.configure(async (id) => { h.shown.a = id; });
  const first = jump.openSessionAtMessage('chat-1', 'gone');
  await h.tick();
  h.put('a', 'm2');
  assert.equal(await jump.openSessionAtMessage('chat-1', 'm2'), true);
  await h.run();
  assert.deepEqual([await first, h.missing.length], [false, 0]);

  const missing = jump.openSessionAtMessage('chat-1', 'gone');
  await h.run();
  assert.deepEqual([await missing, h.missing.length], [false, 1]);

  h.configure(async () => {});
  assert.equal(await jump.openSessionAtMessage('chat-3', 'm2'), false);
  assert.equal(h.missing.length, 1);
  h.configure(async () => { throw new Error('locked'); });
  await assert.rejects(jump.openSessionAtMessage('chat-1', 'm2'), /locked/);
});

test('a message inside a longer turn is found through the turn that shows it', async (t) => {
  const h = setup(t);
  h.put('a', 'turn');
  const previous = globalThis.rendererTurnShell;
  globalThis.rendererTurnShell = { resolveVisibleMessageDomTarget: (timeline, id) => (id === 'inner' ? timeline.querySelector('.chat-entry') : null) };
  t.after(() => { globalThis.rendererTurnShell = previous; });
  h.configure(async () => {});
  assert.equal(await jump.openSessionAtMessage('chat-1', 'inner'), true);
  assert.ok(h.dom.window.document.querySelector('[data-message-id="turn"].chat-citation-target-highlight'));
});
