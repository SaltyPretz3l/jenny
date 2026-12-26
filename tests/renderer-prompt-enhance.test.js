'use strict';

// Row 247: the Enhance prompt button. States, the in-place rewrite, undo and every interruption.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const actionButton = require('../renderer/inventory/action-button');
const { createMultiStreamController } = require('../renderer/chat/renderer-multi-stream-utils');
const { createPromptEnhanceController, mount, MAX_DRAFT_CHARS } = require('../renderer/features/renderer-prompt-enhance');

globalThis.DOMPurify = require('dompurify'); // the page's own, which setSanitizedHtml builds on

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const composer = (id) => `<div class="composer"><div class="composer-main"><div class="composer-entry-row"><textarea class="composer-input" id="${id}"></textarea></div>
  <div class="composer-toolbar"><div class="composer-toolbar-right"><button class="composer-dictate-button"></button><button class="composer-stop-button"></button><button class="composer-send"></button></div></div></div></div>`;

function setup(t, { panes = 1 } = {}) {
  const { window } = new JSDOM(`<body>${composer('a')}${composer('b')}</body>`, { pretendToBeVisual: true });
  const doc = window.document;
  window.inventoryActionButton = actionButton;
  const requests = [];
  const cancelled = [];
  window.jennyShell = { prompt: {
    enhance: (payload) => new Promise((resolve, reject) => requests.push({ payload, resolve, reject })),
    cancelEnhance: (id) => { cancelled.push(id); return Promise.resolve({ ok: true }); },
  } };
  const inputs = [doc.getElementById('a'), doc.getElementById('b')];
  const sessions = ['s1', 's2'];
  const streaming = new Set();
  const state = { currentSessionId: 's1', features: { featureFlags: {} } };
  const controller = createPromptEnhanceController({
    windowRef: window, state, getPrimaryComposerInput: () => inputs[0], isStreaming: (id) => streaming.has(id),
    getPaneComposition: () => ({ getPaneCount: () => panes, getPaneSessionId: (id) => sessions[id], getPane: (id) => ({ dom: { chatInput: inputs[id] } }) }),
  });
  controller.bind();
  t.after(() => controller.dispose());
  const h = { window, doc, inputs, input: inputs[0], sessions, streaming, state, controller, requests, cancelled,
    button: (n = 0) => inputs[n].closest('.composer').querySelector('.composer-enhance-button'),
    line: (n = 0) => inputs[n].closest('.composer').querySelector('.composer-enhance-line')?.textContent || '',
    type: (text, n = 0) => { inputs[n].value = text; inputs[n].dispatchEvent(new window.Event('input', { bubbles: true })); },
    act: (label) => [...doc.querySelectorAll('.composer-enhance-actions button')].find((b) => b.textContent === label).click(),
    key: (node, key) => { const e = new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }); node.dispatchEvent(e); return e; },
    answer: async (result, n = requests.length - 1) => { requests[n].resolve(result); await flush(); } };
  return h;
}
const blocked = (h, n) => h.button(n).getAttribute('aria-disabled') === 'true';

test('the button sits before the mic and says why it cannot run', (t) => {
  const h = setup(t, { panes: 2 });
  assert.equal(h.button().nextElementSibling.className, 'composer-dictate-button');
  assert.ok(h.button(1), 'the second pane has one too');
  assert.equal(h.button().getAttribute('aria-label'), 'Enhance prompt');
  for (const [text, title] of [['', 'Write something first'], ['/compact now', 'Commands are used as they are'], ['x'.repeat(MAX_DRAFT_CHARS + 1), 'This draft is too long to rewrite']]) {
    h.type(text);
    assert.equal(blocked(h), true);
    assert.equal(h.button().title, title);
    h.button().click();
  }
  assert.equal(h.requests.length, 0);
  h.type('/etc/hosts is wrong');
  assert.equal(blocked(h), false, 'a path is no command');
  h.streaming.add('s1');
  h.controller.sync(h.input);
  assert.match(h.button().title, /Jenny is answering/);
  h.type('hello', 1);
  assert.equal(blocked(h, 1), false, 'only the chat that is answering');
  h.controller.syncAll();
  assert.equal(h.doc.querySelectorAll('.composer-enhance-button').length, 2);
});

test('rewrites in place, saves through an input event, and Undo restores the exact draft', async (t) => {
  const h = setup(t);
  h.type(' fix login ');
  let inputEvents = 0;
  h.input.addEventListener('input', () => { inputEvents += 1; });
  h.button().click();
  assert.deepEqual([h.requests[0].payload.sessionId, h.requests[0].payload.draft], ['s1', ' fix login ']);
  assert.match(h.line(), /Rewriting your draft.*Esc to stop/);
  assert.equal(h.input.value, ' fix login ', 'the words stay until the new ones are ready');
  assert.equal(blocked(h), true);
  h.button().click();
  assert.equal(h.requests.length, 1, 'one at a time');
  await h.answer({ ok: true, text: 'Fix the login.\r\n- Test it.' });
  assert.equal(h.input.value, 'Fix the login.\n- Test it.');
  assert.equal(inputEvents, 1);
  assert.match(h.line(), /Rewritten.*Not sent yet.*Undo.*Try again/);
  h.act('Undo');
  assert.equal(h.input.value, ' fix login ');
  assert.equal(h.line(), '');
  assert.deepEqual(h.cancelled, []);
});

test('uses the native edit, so Ctrl+Z works', async (t) => {
  const h = setup(t);
  const edits = [];
  h.doc.execCommand = (name, _ui, text) => { edits.push([name, h.input.selectionStart, h.input.selectionEnd]); h.input.value = text; h.input.dispatchEvent(new h.window.Event('input', { bubbles: true })); return true; };
  h.type('fix it');
  h.button().click();
  await h.answer({ ok: true, text: 'Fix it.' });
  assert.deepEqual(edits, [['insertText', 0, 6]]);
  assert.match(h.line(), /Rewritten/);
});

test('Try again starts from the original draft and Undo still returns to it', async (t) => {
  const h = setup(t);
  h.type('fix it');
  h.button().click();
  await h.answer({ ok: true, text: 'Fix it.' });
  h.act('Try again');
  assert.equal(h.requests[1].payload.draft, 'fix it');
  assert.equal(h.input.value, 'Fix it.');
  await h.answer({ ok: true, text: 'Please fix it.' });
  assert.equal(h.input.value, 'Please fix it.');
  h.act('Undo');
  assert.equal(h.input.value, 'fix it');
});

test('a Try again that fails, is stopped or finds nothing to do never loses the original', async (t) => {
  const h = setup(t);
  const retry = async () => {
    h.type('fix it');
    h.button().click();
    await h.answer({ ok: true, text: 'Fix it.' });
    h.act('Try again');
  };
  await retry();
  await h.answer({ ok: false, reason: 'busy' });
  assert.match(h.line(), /^The last rewrite is still here\. .*UndoTry again$/);
  h.act('Undo');
  assert.equal(h.input.value, 'fix it');
  await retry();
  h.key(h.input, 'Escape');
  assert.match(h.line(), /Rewritten.*Undo/);
  h.act('Undo');
  assert.equal(h.input.value, 'fix it');
  await retry();
  await h.answer({ ok: true, text: 'fix it', unchanged: true });
  assert.equal(h.input.value, 'fix it');
  assert.match(h.line(), /Already clear/);
});

test('a person working elsewhere keeps the focus and gets nothing typed there', async (t) => {
  const h = setup(t);
  const typed = [];
  h.doc.execCommand = (_name, _ui, text) => { typed.push(text); return true; };
  h.type('fix it');
  h.button().click();
  h.inputs[1].focus();
  await h.answer({ ok: true, text: 'Fix it.' });
  assert.equal(h.doc.activeElement, h.inputs[1]);
  assert.deepEqual(typed, []);
  assert.equal(h.input.value, 'Fix it.');
});

test('Undo leaves newer text alone, and a closed pane stops its rewrite', async (t) => {
  const h = setup(t, { panes: 2 });
  h.type('fix it');
  h.button().click();
  await h.answer({ ok: true, text: 'Fix it.' });
  h.input.value = 'something newer';
  h.act('Undo');
  assert.equal(h.input.value, 'something newer');
  h.type('two', 1);
  h.button(1).click();
  h.inputs[1].closest('.composer').remove();
  h.controller.sync(h.input);
  assert.deepEqual(h.cancelled, [h.requests[1].payload.requestId]);
});

test('typing, Esc, Enter, Send and a chat switch each cancel, and a late answer is dropped', async (t) => {
  const ways = {
    typing: (h) => h.type('fix it now'),
    esc: (h) => assert.equal(h.key(h.input, 'Escape').defaultPrevented, true),
    enter: (h) => assert.equal(h.key(h.input, 'Enter').defaultPrevented, false, 'the send goes on'),
    send: (h) => h.doc.querySelector('.composer-send').click(),
    switch: (h) => { h.sessions[0] = 's9'; h.controller.sync(h.input); },
  };
  for (const [name, interrupt] of Object.entries(ways)) {
    const h = setup(t);
    h.type('fix it');
    h.button().click();
    interrupt(h);
    const kept = h.input.value;
    assert.deepEqual(h.cancelled, [h.requests[0].payload.requestId], name);
    assert.equal(h.line(), '', name);
    assert.equal(blocked(h), false, name);
    await h.answer({ ok: true, text: 'Fix it.' });
    assert.equal(h.input.value, kept, name);
  }
});

test('a switch nobody announced still drops the answer, and so does a send on its way', async (t) => {
  for (const change of [(h) => { h.sessions[0] = 's9'; }, (h) => { h.input.disabled = true; }]) {
    const h = setup(t);
    h.type('fix it');
    h.button().click();
    change(h);
    await h.answer({ ok: true, text: 'Fix it.' });
    assert.equal(h.input.value, 'fix it');
    assert.equal(h.line(), '');
  }
});

test('Esc without a running rewrite is left alone, and an edit retires the line', async (t) => {
  const h = setup(t);
  assert.equal(h.key(h.input, 'Escape').defaultPrevented, false);
  h.type('fix it');
  h.button().click();
  await h.answer({ ok: true, text: 'Fix it.' });
  assert.equal(h.key(h.input, 'Escape').defaultPrevented, false);
  h.type('Fix it!');
  assert.equal(h.line(), '');
});

test('failures keep the draft and offer another try only where it can help', async (t) => {
  const h = setup(t);
  h.type('fix @a.js');
  const cases = [
    [{ ok: false, reason: 'lost_item', item: '@a.js' }, /Your draft is unchanged\. The rewrite left out @a\.js\.Try again$/],
    [{ ok: false, reason: 'busy' }, /busy.*Try again$/],
    [{ ok: false, reason: 'offline_chat' }, /in the cloud\.$/],
    [{ ok: false, reason: 'other_model' }, /not loaded yet\.$/],
    [{ ok: true, text: 'fix @a.js', unchanged: true }, /^Already clear\. Nothing changed\.$/],
    [{ ok: false, reason: 'cancelled' }, /^$/],
  ];
  for (const [result, line] of cases) {
    h.button().click();
    await h.answer(result);
    assert.match(h.line(), line);
    assert.equal(h.input.value, 'fix @a.js');
  }
  h.button().click();
  h.requests.at(-1).reject(new Error('gone'));
  await flush();
  assert.match(h.line(), /did not answer/);
});

test('a rewrite that ends with a mention gets a space, so the file menu does not open', async (t) => {
  const h = setup(t);
  h.type('fix @a.js');
  h.button().click();
  await h.answer({ ok: true, text: 'Please fix @a.js' });
  assert.equal(h.input.value, 'Please fix @a.js ');
  assert.match(h.line(), /Rewritten/);
});

test('mounted in the app, it asks the real stream controller whether this chat is answering', (t) => {
  const { window, doc, input, state, button, type } = setup(t);
  const streams = createMultiStreamController({ getState: () => state });
  t.after(() => streams.dispose());
  t.after(mount({ windowRef: window, documentRef: doc, state, getPrimaryComposerInput: () => input, multiStreamController: streams }));
  type('hello');
  assert.equal(button().getAttribute('aria-disabled'), 'false');
  streams.registerStream('s1', 'stream-1');
  globalThis.rendererPromptEnhanceLive.sync(input);
  assert.match(button().title, /Jenny is answering/);
});

test('two panes rewrite on their own', async (t) => {
  const h = setup(t, { panes: 2 });
  h.type('one');
  h.type('two', 1);
  h.button().click();
  h.button(1).click();
  assert.deepEqual(h.requests.map((r) => r.payload.sessionId), ['s1', 's2']);
  await h.answer({ ok: true, text: 'Two.' }, 1);
  await h.answer({ ok: true, text: 'One.' }, 0);
  assert.deepEqual(h.inputs.map((i) => i.value), ['One.', 'Two.']);
});

test('switching it off hides the button and stops a rewrite; on brings it back', (t) => {
  const h = setup(t);
  h.type('fix it');
  h.button().click();
  h.state.features.featureFlags.prompt_enhance = false;
  h.controller.syncAll();
  assert.equal(h.button().classList.contains('hidden'), true);
  h.button().click();
  assert.equal(h.requests.length, 1, 'and it does nothing');
  assert.equal(h.cancelled.length, 1);
  assert.equal(h.line(), '');
  h.state.features.featureFlags.prompt_enhance = true;
  h.controller.syncAll();
  assert.equal(h.button().classList.contains('hidden'), false);
});
