// A long answer is one timeline row, taller than the viewport. The reader
// anchor refines to the block the reader is on inside that row, so a rewrap
// (a side panel narrowing the chat) keeps that text in place (owner,
// 2026-12-06). Kept apart from chat-scroll-utils.test.js, which sits at the
// file line cap.
const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createLogicalScrollAnchorRegistry } = require('../renderer/chat/chat-scroll-utils');

function setRect(node, top, bottom) {
  node.getBoundingClientRect = () => ({ top, bottom, left: 0, right: 100, width: 100, height: bottom - top });
}

// One article holding one tall answer row of four paragraphs; the viewport
// (0..400) shows the end of p1 and p2..p3. Each paragraph is 200px tall.
function makeTallRow() {
  const dom = new JSDOM(`<!doctype html><body><div id="scroll"><div id="timeline">
    <article class="chat-entry" data-message-id="a1"><div data-row-id="answer">
      <p id="p1"></p><p id="p2"></p><p id="p3"></p><p id="p4"></p>
    </div></article></div></div></body>`);
  const doc = dom.window.document;
  const scroll = doc.getElementById('scroll');
  Object.defineProperties(scroll, {
    scrollHeight: { configurable: true, value: 5000 },
    clientHeight: { configurable: true, value: 400 },
  });
  const nodes = {
    scroll,
    timeline: doc.getElementById('timeline'),
    article: doc.querySelector('article'),
    row: doc.querySelector('[data-row-id="answer"]'),
    paragraphs: ['p1', 'p2', 'p3', 'p4'].map((id) => doc.getElementById(id)),
  };
  setRect(scroll, 0, 400);
  return nodes;
}

// Lay the row out from `rowTop` with every paragraph `height` px tall.
function layOut(nodes, rowTop, height) {
  const count = nodes.paragraphs.length;
  setRect(nodes.article, rowTop, rowTop + height * count);
  setRect(nodes.row, rowTop, rowTop + height * count);
  nodes.paragraphs.forEach((paragraph, index) => {
    setRect(paragraph, rowTop + index * height, rowTop + (index + 1) * height);
  });
}

test('a tall row anchors on the paragraph the reader is on, so a rewrap keeps that text in place', () => {
  const nodes = makeTallRow();
  layOut(nodes, -150, 200); // p2 starts at 50px
  nodes.scroll.scrollTop = 1000;
  const registry = createLogicalScrollAnchorRegistry({ preferEntries: true, refineEntries: true });
  assert.equal(registry.capture('reader', nodes.scroll, nodes.timeline), true);

  // A narrower column: every paragraph rewraps to 300px. The row's top stays
  // put, so the old row-top anchor wrote nothing and p2 slid to 150px.
  layOut(nodes, -150, 300);
  assert.equal(registry.restore('reader', nodes.scroll, nodes.timeline), 'logical');
  assert.equal(nodes.scroll.scrollTop, 1100, 'scrolled by the 100px p1 grew, putting p2 back at 50px');
});

test('a re-rendered row resolves the anchor paragraph by its index', () => {
  const nodes = makeTallRow();
  layOut(nodes, -150, 200);
  nodes.scroll.scrollTop = 1000;
  const registry = createLogicalScrollAnchorRegistry({ preferEntries: true, refineEntries: true });
  registry.capture('reader', nodes.scroll, nodes.timeline);

  // A streaming morph replaced the paragraphs with new nodes.
  nodes.row.innerHTML = '<p></p><p></p><p></p><p></p>';
  nodes.paragraphs = Array.from(nodes.row.children);
  layOut(nodes, -150, 260);
  registry.restore('reader', nodes.scroll, nodes.timeline);
  assert.equal(nodes.scroll.scrollTop, 1060, 'the second paragraph returns to 50px');
});

test('a hidden block in the row does not break the search for the anchor paragraph', () => {
  const nodes = makeTallRow();
  setRect(nodes.scroll, 100, 500); // the viewport starts below the window top
  layOut(nodes, -50, 200); // p2 sits 50px into the viewport
  setRect(nodes.paragraphs[2], 0, 0); // p3 hidden: a zero box reads as "above"
  nodes.scroll.scrollTop = 1000;
  const registry = createLogicalScrollAnchorRegistry({ preferEntries: true, refineEntries: true });
  registry.capture('reader', nodes.scroll, nodes.timeline);

  layOut(nodes, -50, 300);
  setRect(nodes.paragraphs[2], 0, 0);
  registry.restore('reader', nodes.scroll, nodes.timeline);
  assert.equal(nodes.scroll.scrollTop, 1100, 'still anchored on p2, not the row top');
});

test('a row that starts inside the viewport keeps anchoring on its own top', () => {
  const nodes = makeTallRow();
  layOut(nodes, 30, 200);
  nodes.scroll.scrollTop = 1000;
  const registry = createLogicalScrollAnchorRegistry({ preferEntries: true, refineEntries: true });
  registry.capture('reader', nodes.scroll, nodes.timeline);

  layOut(nodes, 90, 300); // content above grew by 60px; the paragraphs rewrapped
  registry.restore('reader', nodes.scroll, nodes.timeline);
  assert.equal(nodes.scroll.scrollTop, 1060, 'the row top returns to 30px');
});
