'use strict';

// timeline-perf (2026-10-04): the active-turn-root repaint and the streaming
// article rewrite reconcile the host's turn row list per row, so the settled
// rows of the parsed markup were never read -- yet the whole turn markup,
// settled rows included, was parsed on every event. Only the shell (the
// markup with that row list's body cut out) is parsed now. Contract: the
// resulting DOM is the one the whole-markup morph produces (same rows, same
// order, unchanged rows keep their nodes, the other row lists morph as
// before), a re-created host article is finished from the whole markup, and
// a warm repaint parses a small fraction of the markup.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const {
  setOuterHtmlPreservingCodeScroll,
  setInnerHtmlPreservingCodeScroll,
} = require('../renderer/chat/renderer-stream-dom-patch-utils');
const { createRenderEffectsPipeline } = require('../renderer/chat/renderer-render-pipeline-render-effects');

function rowSegment(id, body) {
  return { kind: 'row', id, markup: `<div class="chat-row" data-row-id="${id}" data-row-kind="tool_call"><span class="chat-row-node-dot"></span><div class="tool-card"><pre><code>${body}</code></pre><p>${body} detail text that pads the row to a realistic size</p></div></div>` };
}

function rows(count, changed = {}) {
  return Array.from({ length: count }, (_, index) => rowSegment(`t:r${index}`, changed[index] || `row ${index}`));
}

function rootHtml(segments, { header = 'one', userText = 'question', wrapper = 'div' } = {}) {
  return `<div class="chat-thread-root" data-thread-message-id="u1">`
    + `<article class="chat-entry user" data-message-id="u1"><div class="turn-row-list" data-turn-row-list="true"><div class="chat-row" data-row-id="u:1">${userText}</div></div></article>`
    + `<${wrapper} class="chat-thread-children">`
    + `<article class="chat-entry assistant" data-message-id="a1"><header>${header}</header>`
    + `<div class="turn-row-list" data-turn-row-list="true" data-turn-live="true">${segments.map((segment) => segment.markup).join('')}</div>`
    + `<div class="chat-hover-row">actions</div></article></${wrapper}></div>`;
}

function setup(t) {
  const dom = new JSDOM('<!doctype html><body><div id="timeline"></div></body>');
  const document = dom.window.document;
  const parsed = { chars: 0 };
  const createElement = document.createElement.bind(document);
  const innerHtml = Object.getOwnPropertyDescriptor(dom.window.Element.prototype, 'innerHTML');
  document.createElement = (tagName, ...rest) => {
    const element = createElement(tagName, ...rest);
    if (String(tagName).toLowerCase() === 'template') {
      Object.defineProperty(element, 'innerHTML', {
        configurable: true,
        get() { return innerHtml.get.call(this); },
        set(value) { parsed.chars += String(value).length; innerHtml.set.call(this, value); },
      });
    }
    return element;
  };
  t.after(() => dom.window.close());
  const mount = (html) => {
    const host = document.createElement('div');
    host.innerHTML = html;
    const root = host.firstElementChild;
    document.getElementById('timeline').appendChild(root);
    return root;
  };
  return { document, parsed, mount };
}

test('active-root repaint: parsing the shell gives the whole-markup DOM and keeps unchanged rows', (t) => {
  const { parsed, mount } = setup(t);
  const first = rows(40);
  const root = mount(rootHtml(first));
  const twin = mount(rootHtml(first));
  const options = (segments) => ({ rowListSegments: segments, rowListHostId: 'a1' });
  setOuterHtmlPreservingCodeScroll(root, rootHtml(first), options(first));
  const keptRow = root.querySelector('[data-row-id="t:r3"]');
  const changedRow = root.querySelector('[data-row-id="t:r39"]');

  const next = [...rows(40, { 39: 'row 39 grew' }), rowSegment('t:r40', 'a new row')];
  const nextHtml = rootHtml(next, { header: 'two', userText: 'question (edited)' });
  parsed.chars = 0;
  const result = setOuterHtmlPreservingCodeScroll(root, nextHtml, options(next));
  const parsedChars = parsed.chars;
  setOuterHtmlPreservingCodeScroll(twin, nextHtml, {});

  assert.equal(result.outcome, 'morph_applied');
  assert.equal(result.rowList?.outcome, 'reconcile_applied');
  assert.equal(root.outerHTML, twin.outerHTML, 'the DOM is the whole-markup morph result');
  assert.strictEqual(root.querySelector('[data-row-id="t:r3"]'), keptRow, 'an unchanged row keeps its node');
  assert.strictEqual(root.querySelector('[data-row-id="t:r39"]'), changedRow, 'a changed row is morphed in place');
  assert.match(root.querySelector('[data-message-id="u1"]').textContent, /edited/, "the user shell's own row list morphs as before");
  assert.ok(parsedChars * 4 < nextHtml.length, `parsed ${parsedChars} of ${nextHtml.length} chars`);
});

test('active-root repaint: a re-created host article is finished from the whole markup', (t) => {
  const { mount } = setup(t);
  const first = rows(6);
  const root = mount(rootHtml(first));
  const twin = mount(rootHtml(first));
  // The host article moves into a different container element, so the morph
  // re-creates it instead of reaching its existing row list.
  const next = rows(6, { 2: 'changed' });
  const nextHtml = rootHtml(next, { wrapper: 'section' });
  const result = setOuterHtmlPreservingCodeScroll(root, nextHtml, { rowListSegments: next, rowListHostId: 'a1' });
  setOuterHtmlPreservingCodeScroll(twin, nextHtml, {});
  assert.equal(result.outcome, 'morph_applied');
  assert.equal(root.querySelectorAll('[data-message-id="a1"] .chat-row').length, 6, 'the rows are there');
  assert.equal(root.outerHTML, twin.outerHTML);
});

test('a body that is not found once inside a row-list tag is parsed whole', (t) => {
  const { parsed, mount } = setup(t);
  const first = rows(4);
  const root = mount(rootHtml(first));
  const twin = mount(rootHtml(first));
  const next = rows(4, { 1: 'changed' });
  // The same body twice in the markup: the cut would be ambiguous.
  const nextHtml = rootHtml(next).replace('<div class="chat-hover-row">actions</div>',
    `<div class="chat-hover-row">${next.map((segment) => segment.markup).join('')}</div>`);
  parsed.chars = 0;
  const result = setOuterHtmlPreservingCodeScroll(root, nextHtml, { rowListSegments: next, rowListHostId: 'a1' });
  setOuterHtmlPreservingCodeScroll(twin, nextHtml, {});
  assert.equal(result.outcome, 'morph_applied');
  assert.ok(parsed.chars >= nextHtml.length, 'the whole markup was parsed');
  assert.equal(root.outerHTML, twin.outerHTML);
});

test('full-timeline children morph cuts the host row list body and preserves unchanged highlighted rows', (t) => {
  const { document, parsed } = setup(t);
  const timeline = document.getElementById('timeline');
  const first = rows(40);
  timeline.innerHTML = rootHtml(first);
  setInnerHtmlPreservingCodeScroll(timeline, rootHtml(first), { rowListSegments: first, rowListHostId: 'a1' });

  const keptRow = timeline.querySelector('[data-row-id="t:r3"]');
  const codeNode = keptRow.querySelector('code');
  codeNode.setAttribute('data-code-highlighted', 'tokenized');
  codeNode.innerHTML = '<span class="tok tok-keyword">row 3</span>';

  const next = rows(40, { 39: 'row 39 settled' });
  const nextHtml = rootHtml(next).replace(' data-turn-live="true"', '');
  parsed.chars = 0;
  const result = setInnerHtmlPreservingCodeScroll(timeline, nextHtml, { rowListSegments: next, rowListHostId: 'a1' });

  assert.equal(result.outcome, 'morph_applied');
  assert.strictEqual(timeline.querySelector('[data-row-id="t:r3"]'), keptRow, 'unchanged settled row keeps its DOM node');
  assert.equal(keptRow.querySelector('code').getAttribute('data-code-highlighted'), 'tokenized', 'syntax highlighting survives');
  assert.ok(keptRow.querySelector('code .tok-keyword'), 'token spans survive full-timeline settle morph');
  assert.equal(timeline.querySelector('[data-message-id="a1"] [data-turn-row-list]').hasAttribute('data-turn-live'), false);
  assert.ok(parsed.chars * 4 < nextHtml.length, `parsed ${parsed.chars} of ${nextHtml.length} chars`);
});

test('render-effects keeps per-row reconciliation active when the turn transitions from live to settled', (t) => {
  const { document } = setup(t);
  const previousWindow = global.window;
  const previousRaf = global.requestAnimationFrame;
  global.window = {};
  global.requestAnimationFrame = () => 1;
  t.after(() => {
    if (previousWindow === undefined) delete global.window;
    else global.window = previousWindow;
    if (previousRaf === undefined) delete global.requestAnimationFrame;
    else global.requestAnimationFrame = previousRaf;
  });
  const timeline = document.getElementById('timeline');
  const uiRuntime = {};
  const makeRow = (id, text) => `<div class="chat-row" data-row-id="${id}"><code>${text}</code></div>`;
  const pipeline = createRenderEffectsPipeline({
    state: { currentSessionId: 's1', ui: {}, features: { featureFlags: {} } },
    dom: { chatTimeline: timeline, chatThreadScroll: timeline },
    runtime: { uiRuntime },
    callbacks: {
      buildMessageArticleMarkup(message, _msgs, _la, _lr, _fu, _reg, _pc, opts) {
        const segs = [
          { kind: 'row', id: 'r1', markup: makeRow('r1', 'tool 1') },
          { kind: 'row', id: 'r2', markup: makeRow('r2', message.status) },
        ];
        if (Array.isArray(opts?.rowListSegmentSink)) opts.rowListSegmentSink.push(...segs);
        return `<article class="chat-entry assistant" data-message-id="${message.id}"><div class="turn-row-list" data-turn-row-list="true">${segs.map((s) => s.markup).join('')}</div></article>`;
      },
      renderThreadTree(tree, _sid, _open, buildArticle) {
        return `<div class="chat-thread-root" data-thread-message-id="u1">${buildArticle(tree.nodeById.get('a1').message, {})}</div>`;
      },
    },
  });

  const makeTree = (status) => {
    const a1 = { id: 'a1', message: { id: 'a1', role: 'assistant', status }, children: [] };
    const u1 = { id: 'u1', message: { id: 'u1', role: 'user', status: 'complete' }, children: [a1] };
    return { roots: [u1], nodeById: new Map([['u1', u1], ['a1', a1]]) };
  };

  // Initial mount + live reconcile stamps row r1.
  pipeline.performFullMessageRender([], makeTree('streaming'), 'a1', 'a1', '', null, 'sig0', {}, new Set(), { activeTurnRootMessageId: 'u1' }, new Map(), null);
  pipeline.performFullMessageRender([], makeTree('streaming'), 'a1', 'a1', '', null, 'sig1', {}, new Set(), { activeTurnRootMessageId: 'u1' }, new Map(), null);
  const keptRow = timeline.querySelector('[data-row-id="r1"]');
  const keptCode = keptRow.querySelector('code');
  keptCode.setAttribute('data-code-highlighted', 'tokenized');
  keptCode.innerHTML = '<span class="tok tok-keyword">tool 1</span>';

  // Turn settles (activeTurnRootMessageId clears): r1 must stay untouched while r2 settles.
  pipeline.performFullMessageRender([], makeTree('complete'), 'a1', 'a1', '', null, 'sig2', {}, new Set(), { activeTurnRootMessageId: '' }, new Map(), null);

  assert.equal(uiRuntime.rowListReconcileTurnRootId, 'u1');
  assert.strictEqual(timeline.querySelector('[data-row-id="r1"]'), keptRow, 'unchanged settled row keeps its DOM node');
  assert.equal(keptRow.querySelector('code').getAttribute('data-code-highlighted'), 'tokenized', 'syntax highlighting survives settle render');
  assert.ok(keptRow.querySelector('code .tok-keyword'));
  assert.equal(timeline.querySelector('[data-row-id="r2"]').textContent, 'complete');
});

// Row 239 F4: a coalesced turn keeps one hidden thread node per extra message
// (988 of them in a 990-call turn). A repaint walked every one of them.
test('a repaint does not walk the hidden compat-only thread nodes that already match', () => {
  const dom = new JSDOM('<!doctype html><body><div id="timeline"></div></body>');
  const document = dom.window.document;
  const compat = (id, kind = 'tool') => `<div class="chat-thread-node chat-thread-node-nested" data-thread-message-id="${id}" data-thread-node-kind="${kind}" data-thread-compat-only="true">`
    + `<div class="chat-thread-node-row"><div class="chat-thread-node-article"><div class="chat-row chat-row-thread-compat" data-row-kind="thread_compat" data-thread-compat-enveloped="true">`
    + `<span class="thread-compat-anchor" data-message-id="${id}" data-thread-compat-anchor="true" aria-hidden="true"></span></div></div></div></div>`;
  const root = (kinds) => `<div class="chat-thread-root" data-thread-message-id="u1"><div class="chat-thread-children">${kinds.map((kind, index) => compat(`m${index}`, kind)).join('')}</div></div>`;
  const kinds = Array.from({ length: 200 }, () => 'tool');
  document.getElementById('timeline').innerHTML = root(kinds);
  const element = document.querySelector('.chat-thread-root');
  const kept = element.querySelector('[data-thread-message-id="m7"]');
  kinds[150] = 'tool-pending';
  const result = setOuterHtmlPreservingCodeScroll(element, root(kinds), { collectStats: true });
  assert.equal(result.outcome, 'morph_applied');
  assert.equal(element.querySelector('[data-thread-message-id="m150"]').getAttribute('data-thread-node-kind'), 'tool-pending', 'a changed node is still morphed');
  assert.equal(element.querySelector('[data-thread-message-id="m7"]'), kept, 'an unchanged node keeps its element');
  // 1 container + 200 nodes + the changed node's four descendants, not 200 x 5.
  assert.ok(result.stats.reused <= 210, `walked ${result.stats.reused} nodes`);
});
