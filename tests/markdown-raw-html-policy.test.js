'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const markdownUtils = require('../renderer/shared/markdown-utils');

test('plain mode escapes every raw HTML token', () => {
  const rawText = markdownUtils.renderMarkdown('a <script>b c', { mermaid: 'plain' });
  const block = markdownUtils.renderMarkdown('x <div>y', { mermaid: 'plain' });
  const inline = markdownUtils.renderMarkdown('k <kbd>Ctrl</kbd>', { mermaid: 'plain' });

  assert.match(rawText, /&lt;script&gt;b c/);
  assert.doesNotMatch(rawText, /<script/i);
  assert.match(block, /&lt;div&gt;y/);
  assert.match(inline, /&lt;kbd&gt;/);
});

test('sanitized HTML opt-in stays separate from plain HTML in the render cache', () => {
  const source = '<h2>Release notes</h2>';
  const plainOptions = { mermaid: 'plain' };
  const notesOptions = { ...plainOptions, rawHtml: 'sanitize' };
  markdownUtils.clearMarkdownRenderCache();
  for (let pass = 0; pass < 2; pass += 1) {
    assert.match(markdownUtils.renderMarkdown(source, plainOptions), /&lt;h2&gt;/);
    assert.match(markdownUtils.renderMarkdown(source, notesOptions), /<h2>Release notes<\/h2>/);
  }
});

test('answer mode escapes swallowing constructs and preserves safe inline HTML', () => {
  assert.match(markdownUtils.renderMarkdown('a <script>b c'), /&lt;script&gt;b c/);
  assert.match(markdownUtils.renderMarkdown('s <style>x'), /&lt;style&gt;x/);
  assert.match(markdownUtils.renderMarkdown('n <!-- open comment then text'), /&lt;!-- open comment then text/);
  assert.match(markdownUtils.renderMarkdown('k <kbd>Ctrl</kbd>'), /<kbd>Ctrl<\/kbd>/);

  const closedComment = markdownUtils.renderMarkdown('closed <!-- c --> after');
  assert.match(closedComment, /after/);
  assert.doesNotMatch(closedComment, /&lt;!--/);
});

test('plain mode preserves a long reasoning stream after an inline raw-text tag', () => {
  const source = 'Implementation structure (all in one<script>):- Helpers: '
    + 'more visible reasoning '.repeat(30);
  const html = markdownUtils.renderMarkdown(source, { mermaid: 'plain' });
  const visibleText = JSDOM.fragment(html).textContent;

  assert.ok(source.length > 500);
  assert.ok(visibleText.length > 400);
});

test('answer mode: a raw-text tag nested inside a block HTML token is escaped, not swallowed', () => {
  const nested = markdownUtils.renderMarkdown('<div>\nhello\n<script>\nalert(1)\nmore text after here', {});
  assert.ok(nested.includes('more text after here'));
  assert.ok(!nested.includes('<script'));
  const textarea = markdownUtils.renderMarkdown('<div>\n<textarea>\nrest of the answer text', {});
  assert.ok(textarea.includes('rest of the answer text'));
  assert.ok(!textarea.includes('<textarea'));
});

test('createPlainMarked returns null when the marked build has no Marked export', () => {
  const policy = require('../shared/safe-markdown');
  assert.equal(policy.createPlainMarked({}, {}), null);
});

test('rich + rawHtml escape renders mermaid, sketch and math while escaping raw HTML and omitting images', (t) => {
  const mathUtils = require('../renderer/shared/markdown-math-utils');
  const prevMath = mathUtils.isMathRenderingEnabled();
  mathUtils.setMathRenderingEnabled(true);
  t.after(() => mathUtils.setMathRenderingEnabled(prevMath));
  markdownUtils.clearMarkdownRenderCache();

  const opts = { mermaid: 'rich', rawHtml: 'escape', images: 'omit', inlinePaths: false };
  const source = [
    'Before <script>alert(1)</script> and <img src=x onerror=alert(1)> and <div>raw</div>',
    '',
    '![alt](http://example.com/pic.png)',
    '',
    'Inline $x^2 + 1$ and display:',
    '',
    '$$',
    'a + b = c',
    '$$',
    '',
    '```mermaid',
    'graph TD',
    '  A --> B',
    '```',
    '',
    '```sketch',
    'title Demo',
    'a -> b',
    '```',
  ].join('\n');

  const html = markdownUtils.renderMarkdown(source, opts);
  const frag = JSDOM.fragment(html);

  assert.equal(frag.querySelector('script, img'), null, 'no script or img element');
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /&lt;div&gt;raw&lt;\/div&gt;/);
  assert.doesNotMatch(html, /example\.com\/pic\.png/);

  const mermaid = frag.querySelector('.markdown-mermaid-block[data-mermaid-source]');
  assert.ok(mermaid, 'mermaid fence emits rich diagram wrapper');
  assert.match(mermaid.getAttribute('data-mermaid-source'), /A --> B/);

  const sketchCode = frag.querySelector('.markdown-code-block pre > code.language-sketch');
  assert.ok(sketchCode, 'sketch fence stays pre > code.language-sketch inside .markdown-code-block');
  assert.match(sketchCode.textContent, /a -> b/);

  const mathNodes = [...frag.querySelectorAll('.markdown-math[data-math-tex]')];
  assert.equal(mathNodes.length, 2, 'inline and display math restored as .markdown-math spans');
  assert.equal(mathNodes[0].getAttribute('data-math-tex').trim(), 'x^2 + 1');
  assert.equal(mathNodes[1].getAttribute('data-math-tex').trim(), 'a + b = c');
  assert.doesNotMatch(html, /MJNYMATH\d+K/, 'no leaked math placeholder tokens');
});

test('rich + rawHtml escape does not collide in cache with rich + sanitized', () => {
  const source = 'Keep <b>bold</b> safe';
  markdownUtils.clearMarkdownRenderCache();
  for (let pass = 0; pass < 2; pass += 1) {
    assert.match(markdownUtils.renderMarkdown(source, { mermaid: 'rich', rawHtml: 'escape' }), /&lt;b&gt;bold&lt;\/b&gt;/);
    assert.match(markdownUtils.renderMarkdown(source, { mermaid: 'rich' }), /<b>bold<\/b>/);
  }
});

test('C1: hydrateRichBlocks skips plain text, ignores board/mockup fences, skips mentions in rich blocks, and limits Team sketches to View source', async (t) => {
  const msgRow = require('../renderer/team/renderer-team-message-row');
  const loader = require('../renderer/features/renderer-mermaid-runtime-loader');
  const sketchHost = require('../renderer/features/renderer-sketch-frame-host');
  const mathUtils = require('../renderer/shared/markdown-math-utils');

  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
  const doc = dom.window.document;
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevMd = globalThis.markdownUtils;
  const prevMath = globalThis.markdownMathUtils;
  const prevLoader = globalThis.scriptLoaderUtils;
  const prevSketchHost = globalThis.rendererSketchFrameHost;
  const prevMathOn = mathUtils.isMathRenderingEnabled();
  const prevInvBtn = globalThis.inventoryActionButton;
  globalThis.window = dom.window;
  globalThis.document = doc;
  globalThis.markdownUtils = markdownUtils;
  globalThis.markdownMathUtils = mathUtils;
  globalThis.inventoryActionButton = require('../renderer/inventory/action-button');
  mathUtils.setMathRenderingEnabled(true);
  loader._resetForTests();
  loader.setSketchBlocksEnabled(true);
  loader.setBoardBlocksEnabled(true);
  const requestedScripts = [];
  globalThis.scriptLoaderUtils = { ensureScript: async ({ src }) => { requestedScripts.push(src); return false; } };
  globalThis.rendererSketchFrameHost = sketchHost;
  t.after(() => {
    sketchHost.dispose();
    loader._resetForTests();
    mathUtils.setMathRenderingEnabled(prevMathOn);
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.markdownUtils = prevMd;
    globalThis.markdownMathUtils = prevMath;
    globalThis.scriptLoaderUtils = prevLoader;
    globalThis.rendererSketchFrameHost = prevSketchHost;
    globalThis.inventoryActionButton = prevInvBtn;
  });

  // Plain text loads no runtime
  const plainEl = doc.createElement('div');
  plainEl.innerHTML = msgRow.bodyHtml('Just plain text', [], null, doc);
  assert.equal(msgRow.hydrateRichBlocks(plainEl), false);
  assert.deepEqual(requestedScripts, []);

  // Mentions inside mermaid/sketch/math are never rewritten
  const mentionHtml = msgRow.bodyHtml(
    'Hi <@member_maya>\n\n```mermaid\ngraph TD\n  A["<@member_maya>"] --> B\n```\n\n```sketch\na "<@member_maya>" -> b\n```\n\n$<@member_maya>$',
    ['member_maya'],
    { mentionName: () => 'Maya', me: 'member_dot' },
    doc,
  );
  const mentionBox = doc.createElement('div');
  mentionBox.innerHTML = mentionHtml;
  assert.equal(mentionBox.querySelectorAll('.team-mention').length, 1, 'only prose mention is marked');
  assert.equal(mentionBox.querySelector('.markdown-mermaid-block .team-mention'), null);
  assert.equal(mentionBox.querySelector('.markdown-math .team-mention'), null);

  // board and mockup fences stay plain code blocks and request neither lazy module
  const untrustedEl = doc.createElement('div');
  untrustedEl.innerHTML = msgRow.bodyHtml('```board\n{"op":"add"}\n```\n\n```mockup\n<div>hi</div>\n```', [], null, doc);
  assert.equal(msgRow.hydrateRichBlocks(untrustedEl), false);
  assert.equal(untrustedEl.querySelectorAll('pre > code.language-board, pre > code.language-mockup').length, 2);
  assert.deepEqual(requestedScripts, [], 'neither board nor mockup lazy module requested');

  // Team sketch offers View source only (no follow-up, export, mark-up, open, or pin actions)
  const sketchEl = doc.createElement('div');
  sketchEl.innerHTML = msgRow.bodyHtml('```sketch\ntitle GTR\nsim -> client\n```', [], null, doc);
  doc.body.appendChild(sketchEl);
  let drawnEvents = 0;
  let openFileEvents = 0;
  const offDrawn = sketchHost.onDrawn(() => { drawnEvents += 1; });
  const offMsg = sketchHost.onMessage('open-file', () => { openFileEvents += 1; });
  t.after(() => { offDrawn(); offMsg(); });

  assert.equal(msgRow.hydrateRichBlocks(sketchEl), true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const block = sketchEl.querySelector('.markdown-sketch-block');
  assert.ok(block, 'sketch host mounted the block');
  const iframe = block.querySelector('iframe');
  assert.ok(iframe);
  const posted = [];
  Object.defineProperty(iframe, 'contentWindow', { value: { postMessage: (msg) => posted.push(msg) } });
  dom.window.dispatchEvent(new dom.window.MessageEvent('message', { source: iframe.contentWindow, data: { type: 'sketch-frame-ready' } }));
  const req = posted.find((p) => p.type === 'render');
  assert.ok(req, 'render request sent');
  dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
    source: iframe.contentWindow,
    data: { type: 'rendered', requestId: req.requestId, ok: true, height: 180, width: 320, problems: [] },
  }));
  dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
    source: iframe.contentWindow,
    data: { type: 'open-file', requestId: req.requestId, path: 'secret.txt' },
  }));
  assert.equal(drawnEvents, 0, 'action modules receive no onDrawn for Team sketches');
  assert.equal(openFileEvents, 0, 'open-file messages are ignored for Team sketches');
  const actionBtns = [...block.querySelectorAll('.markdown-sketch-actions button')];
  assert.equal(actionBtns.length, 1, 'only View source toggle is present');
  assert.equal(actionBtns[0].textContent.trim(), 'View source');
  assert.equal(actionBtns[0].getAttribute('aria-expanded'), 'false');
  actionBtns[0].click();
  assert.equal(block.getAttribute('data-sketch-source'), 'open');
  assert.equal(actionBtns[0].getAttribute('aria-expanded'), 'true');
  assert.equal(actionBtns[0].textContent.trim(), 'Hide source');
});
