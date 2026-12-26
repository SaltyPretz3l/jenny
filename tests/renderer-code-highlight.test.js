'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const highlight = require('../renderer/chat/renderer-code-highlight');
const { loadCascade } = require('./helpers/css-cascade');

function fakeMonaco() {
  return {
    editor: {
      tokenize(text) {
        const index = text.indexOf(' ');
        return [[{ offset: 0, type: 'keyword.js' }, ...(index >= 0 ? [{ offset: index, type: 'mystery.js' }] : [])]];
      },
    },
    languages: { getLanguages: () => [{ id: 'javascript', extensions: ['.js'] }, { id: 'python', extensions: ['.py'] }] },
  };
}

test.beforeEach(() => highlight.disposeCodeHighlighting());
test.after(() => highlight.disposeCodeHighlighting());

test('language mapping and dots use deterministic overrides', () => {
  assert.equal(highlight.getLanguageId('src/file.tsx'), 'typescript');
  assert.equal(highlight.getLanguageId('language-py'), 'python');
  assert.equal(highlight.getLanguageDot('sql'), '#D4537E');
  assert.equal(highlight.getLanguageDot('unknown'), 'var(--tl-status-muted)');
});

test('mapTokenClass applies dotted precedence before the expanded first-segment vocabulary', () => {
  const cases = [
    ['type.identifier.js', 'tok-type'],
    ['string.key.json', 'tok-property'],
    ['attribute.value.html', 'tok-string'],
    ['attribute.name.html', 'tok-property'],
    ['keyword.flow.js', 'tok-keyword'],
    ['keyword.control.js', 'tok-keyword'],
    ['comment.line.js', 'tok-comment'],
    ['string.js', 'tok-string'],
    ['number.hex.js', 'tok-number'],
    ['type.js', 'tok-type'],
    ['function.js', 'tok-function'],
    ['delimiter.bracket.js', 'tok-delimiter'],
    ['invalid.js', 'tok-invalid'],
    ['variable.js', 'tok-variable'],
    ['identifier.js', 'tok-variable'],
    ['property.js', 'tok-property'],
    ['attribute.js', 'tok-property'],
    ['tag.html', 'tok-tag'],
    ['metatag.html', 'tok-tag'],
    ['operator.js', 'tok-operator'],
    ['operators.js', 'tok-operator'],
    ['regexp.js', 'tok-regexp'],
    ['constant.js', 'tok-constant'],
    ['annotation.java', 'tok-annotation'],
    ['predefined.js', 'tok-function'],
    ['unknown.js', 'tok-default'],
  ];
  for (const [type, expected] of cases) {
    assert.equal(highlight.mapTokenClass(type), expected, type);
  }
});

test('absent, unknown, and overlong inputs fall back to tok-default', async () => {
  assert.deepEqual(highlight.highlightLine('const x', 'javascript'), [{ text: 'const x', cls: 'tok-default' }]);
  await highlight.warmCodeHighlighting({ monacoUtils: { ensureMonacoEditorApi: async () => fakeMonaco() } });
  assert.deepEqual(highlight.highlightLine('x', 'unknown'), [{ text: 'x', cls: 'tok-default' }]);
  const long = 'x'.repeat(highlight.MAX_LINE_CHARS + 1);
  assert.deepEqual(highlight.highlightLine(long, 'javascript'), [{ text: long, cls: 'tok-default' }]);
});

test('warm-up is single-flight, maps closed token classes, and decorates existing blocks in place', async () => {
  const dom = new JSDOM('<!doctype html><body><div class="markdown-code-block"><span class="markdown-code-language">JavaScript</span><pre><code class="language-js">const value</code></pre></div><span data-code-highlight-line data-language-id="javascript">return x</span></body>');
  let calls = 0;
  let resolve;
  const pending = new Promise((done) => { resolve = done; });
  const options = { root: dom.window.document, monacoUtils: { ensureMonacoEditorApi: () => { calls += 1; return pending; } } };
  const first = highlight.warmCodeHighlighting(options);
  const second = highlight.warmCodeHighlighting(options);
  assert.equal(first, second);
  await Promise.resolve();
  assert.equal(calls, 1);
  resolve(fakeMonaco());
  assert.equal(await first, true);
  assert.ok(dom.window.document.querySelector('code .tok-keyword'));
  assert.ok(dom.window.document.querySelector('[data-code-highlight-line] .tok-keyword'));
  assert.ok(dom.window.document.querySelector('[data-code-highlight-line] .tok-default'));
  assert.equal(dom.window.document.querySelector('.markdown-code-language').style.getPropertyValue('--lang-dot'), '#EF9F27');
});

// Open WebUI 0.13.4 review (2026-12-07): the streaming bubble re-runs this pass per frame.
test('a settled block with its label stamped is not written again on the next pass', () => {
  const dom = new JSDOM('<!doctype html><body><div class="markdown-code-block"><span class="markdown-code-language">js</span><pre><code class="language-js">const value</code></pre></div></body>');
  const doc = dom.window.document;
  highlight.decorateCodeBlocks(doc);
  const label = doc.querySelector('.markdown-code-language');
  assert.equal(label.getAttribute('data-language-id'), 'javascript');
  assert.equal(label.style.getPropertyValue('--lang-dot'), '#EF9F27');
  const writes = [];
  new dom.window.MutationObserver((records) => writes.push(...records))
    .observe(doc.body, { attributes: true, subtree: true, childList: true });
  highlight.decorateCodeBlocks(doc);
  return new Promise(setImmediate).then(() => assert.deepEqual(writes.map((r) => r.attributeName), []));
});

// Startup review 2026-11-29 (P0-2): boot loaded Monaco (3.8 MB) for an empty chat.
test('an armed warm-up loads Monaco only when code first shows, then decorates it', async () => {
  const dom = new JSDOM('<!doctype html><body><div id="chat"></div></body>');
  let calls = 0;
  const options = { root: dom.window.document, monacoUtils: { ensureMonacoEditorApi: async () => { calls += 1; return fakeMonaco(); } } };
  assert.equal(await highlight.armCodeHighlighting(options), false);
  highlight.decorateCodeBlocks(dom.window.document);
  await new Promise(setImmediate);
  assert.equal(calls, 0, 'a chat with no code never loads Monaco');

  dom.window.document.getElementById('chat').innerHTML = '<div class="markdown-code-block"><pre><code class="language-js">const value</code></pre></div>';
  highlight.decorateCodeBlocks(dom.window.document);
  assert.equal(dom.window.document.querySelector('code').getAttribute('data-code-highlighted'), 'default');
  await new Promise(setImmediate);
  assert.equal(calls, 1);
  assert.ok(dom.window.document.querySelector('code .tok-keyword'), 'the load re-decorates the block that asked for it');

  highlight.decorateCodeBlocks(dom.window.document);
  await new Promise(setImmediate);
  assert.equal(calls, 1, 'one load per arming');
});

test('arming with code already on screen warms at once, and a diff line asks for the load too', async () => {
  const dom = new JSDOM('<!doctype html><body><span data-code-highlight-line data-language-id="javascript">return x</span></body>');
  let calls = 0;
  const monacoUtils = { ensureMonacoEditorApi: async () => { calls += 1; return fakeMonaco(); } };
  assert.equal(await highlight.armCodeHighlighting({ root: dom.window.document, monacoUtils }), true);
  assert.equal(calls, 1);
  assert.ok(dom.window.document.querySelector('[data-code-highlight-line] .tok-keyword'));

  highlight.disposeCodeHighlighting();
  const empty = new JSDOM('<!doctype html><body></body>');
  await highlight.armCodeHighlighting({ root: empty.window.document, monacoUtils });
  assert.deepEqual(highlight.highlightLine('const x', 'javascript'), [{ text: 'const x', cls: 'tok-default' }]);
  await new Promise(setImmediate);
  assert.equal(calls, 2, 'a diff view building its rows through highlightLine starts the load');
});

test('decorateCodeBlocks tokenizes pending tool sections and skips already-highlighted nodes', async () => {
  const dom = new JSDOM('<!doctype html><body><div class="tool-call-section"><code data-code-highlight="pending" data-language-id="javascript">const value</code><code data-code-highlight="pending" data-language-id="javascript" data-code-highlighted="tokenized"><span class="sentinel">keep me</span></code></div></body>');
  await highlight.warmCodeHighlighting({ monacoUtils: { ensureMonacoEditorApi: async () => fakeMonaco() } });

  assert.equal(highlight.decorateCodeBlocks(dom.window.document), 1);
  const nodes = dom.window.document.querySelectorAll('.tool-call-section code');
  assert.ok(nodes[0].querySelector('.tok-keyword'));
  assert.equal(nodes[0].getAttribute('data-code-highlighted'), 'tokenized');
  assert.equal(nodes[1].querySelector('.sentinel').textContent, 'keep me');
});

test('a cold default fallback is re-decorated once Monaco warms, and registered ids round-trip', async () => {
  const dom = new JSDOM('<!doctype html><body><div class="tool-call-section"><code data-code-highlight="pending" data-language-id="javascript">const value</code></div></body>');
  assert.equal(highlight.decorateCodeBlocks(dom.window.document), 1, 'cold pass paints the fallback');
  const code = dom.window.document.querySelector('code');
  assert.equal(code.getAttribute('data-code-highlighted'), 'default');
  assert.equal(code.querySelector('.tok-keyword'), null);
  await highlight.warmCodeHighlighting({ monacoUtils: { ensureMonacoEditorApi: async () => ({
    ...fakeMonaco(),
    languages: { getLanguages: () => [{ id: 'javascript', extensions: ['.js'] }, { id: 'rust', extensions: ['.rs'] }] },
  }) } });
  assert.equal(highlight.decorateCodeBlocks(dom.window.document), 1, 'the warm pass replaces the provisional fallback');
  assert.equal(code.getAttribute('data-code-highlighted'), 'tokenized');
  assert.ok(code.querySelector('.tok-keyword'));
  assert.equal(highlight.decorateCodeBlocks(dom.window.document), 0, 'tokenized nodes are settled');
  assert.equal(highlight.getLanguageId('src/main.rs'), 'rust');
  assert.equal(highlight.getLanguageId('rust'), 'rust', 'a resolved Monaco id is not re-read as a path');
});

test('code syntax token sheet defines every expanded variable and class', () => {
  const css = loadCascade();
  const declared = (prop) => css.rules.flatMap((rule) => rule.declarations.filter(([name]) => name === prop).map(([, value]) => value));
  const names = [
    'default', 'comment', 'string', 'number', 'keyword', 'type', 'function', 'delimiter', 'invalid',
    'variable', 'property', 'tag', 'operator', 'regexp', 'constant', 'annotation',
  ];
  for (const name of names) {
    assert.ok(declared(`--tok-${name}`).length > 0, `missing --tok-${name}`);
    assert.ok(css.rulesFor(`.tok-${name}`).length > 0, `missing .tok-${name}`);
  }
  for (const [prop, value] of [
    ['--tok-variable', 'color-mix(in srgb, var(--accent-cyan) 45%, var(--text-primary))'],
    ['--tok-property', 'var(--tok-variable)'],
    ['--tok-tag', 'var(--accent-primary)'],
    ['--tok-operator', 'var(--text-secondary)'],
    ['--tok-regexp', 'color-mix(in srgb, var(--tl-status-error) 70%, var(--text-primary))'],
    ['--tok-constant', 'oklch(from var(--accent-strong) max(l, 0.68) c h)'],
    ['--tok-annotation', 'color-mix(in srgb, var(--accent-amber) 60%, var(--text-primary))'],
    ['--tok-function', 'color-mix(in srgb, var(--accent-amber) 55%, var(--text-primary))'],
    ['--tok-number', 'color-mix(in srgb, var(--tl-status-ok) 65%, var(--text-primary))'],
  ]) {
    assert.ok(declared(prop).includes(value), `missing exact declaration: ${prop}: ${value}`);
  }
});

test('settled reasoning-phase fenced code stays a plain block with no token spans', async () => {
  const markdownUtils = require('../renderer/shared/markdown-utils');
  const { createReasoningV2Renderer } = require('../renderer/chat/renderer-transcript-reasoning-v2');
  const {
    ThinkingPanelController,
    groupReasoningByPhase,
    shouldShowThinkingToggle,
  } = require('../renderer/chat/chat-thinking-utils');
  await highlight.warmCodeHighlighting({ monacoUtils: { ensureMonacoEditorApi: async () => fakeMonaco() } });
  const renderer = createReasoningV2Renderer({
    escapeHtml: (value) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    groupReasoningByPhase,
    getReasoningEntries: (message) => message?.reasoning?.entries || [],
    renderMarkdown: markdownUtils.renderMarkdown,
    renderStreamingMarkdownUnits: (source) => ({ html: markdownUtils.renderMarkdown(source) }),
    shouldShowThinkingToggle,
    thinkingController: new ThinkingPanelController(),
  });
  const html = renderer.renderThinkingWidget({
    id: 'reasoning-code', role: 'assistant', status: 'complete',
    reasoning: {
      source: 'provider', status: 'complete',
      entries: [{ text: '```js\nconst value = 1;\n```', thinkingId: 'thinking-code' }],
    },
  }, 'other-message');
  assert.match(html, /<pre class="thinking-code"><code>const value = 1;/);
  assert.doesNotMatch(html, /class="tok /);
});

test('memo evicts oldest entries and warm failures emit one bounded warning', async () => {
  let tokenizeCalls = 0;
  const monaco = fakeMonaco();
  const tokenize = monaco.editor.tokenize;
  monaco.editor.tokenize = (...args) => { tokenizeCalls += 1; return tokenize(...args); };
  await highlight.warmCodeHighlighting({ monacoUtils: { ensureMonacoEditorApi: async () => monaco } });
  highlight.highlightLine('oldest entry', 'javascript');
  for (let index = 0; index <= highlight.MAX_MEMO_ENTRIES; index += 1) {
    highlight.highlightLine(`line ${index}`, 'javascript');
  }
  const before = tokenizeCalls;
  highlight.highlightLine('oldest entry', 'javascript');
  assert.equal(tokenizeCalls, before + 1);

  highlight.disposeCodeHighlighting();
  const logs = [];
  const options = {
    monacoUtils: { ensureMonacoEditorApi: () => { throw new Error('x'.repeat(400)); } },
    log: (...args) => logs.push(args),
  };
  assert.equal(await highlight.warmCodeHighlighting(options), false);
  assert.equal(await highlight.warmCodeHighlighting(options), false);
  assert.equal(logs.length, 1);
  assert.equal(logs[0][0], 'WARN');
  assert.equal(logs[0][1], 'renderer.code_highlight_warm_failed');
  assert.ok(logs[0][2].message.length <= 240);
});

test('large bodies use one default token and late warm completion cannot mutate after dispose', async () => {
  const largeDom = new JSDOM(`<div class="markdown-code-block"><pre><code class="language-js">${Array(402).fill('x').join('\n')}</code></pre></div>`);
  highlight.decorateCodeBlocks(largeDom.window.document);
  assert.equal(largeDom.window.document.querySelectorAll('code .tok-default').length, 1);

  let resolve;
  const pending = new Promise((done) => { resolve = done; });
  const dom = new JSDOM('<div class="markdown-code-block"><pre><code class="language-js">const x</code></pre></div>');
  const warm = highlight.warmCodeHighlighting({ root: dom.window.document, monacoUtils: { ensureMonacoEditorApi: () => pending } });
  highlight.disposeCodeHighlighting();
  resolve(fakeMonaco());
  assert.equal(await warm, false);
  assert.equal(dom.window.document.querySelector('code').hasAttribute('data-code-highlighted'), false);
});

test('stream decoration preserves unchanged highlighted HTML and decorates only the changed tail', async () => {
  const dom = new JSDOM('<!doctype html><body></body>');
  await highlight.warmCodeHighlighting({
    monacoUtils: { ensureMonacoEditorApi: async () => fakeMonaco() },
  });
  const fingerprintHtml = (html) => `fingerprint:${html}`;
  const prefixSource = '<div class="markdown-code-block"><pre><code class="language-js">const prefix</code></pre></div>';
  const previousModel = {
    changedStartIndex: 0,
    units: [{
      html: prefixSource,
      fingerprint: 'prefix-source',
      sourceHtml: prefixSource,
      sourceFingerprint: 'prefix-source',
    }],
  };
  highlight.decorateStreamModel(previousModel, [], {
    document: dom.window.document,
    fingerprintHtml,
  });
  const priorHtml = previousModel.units[0].html;
  const model = {
    changedStartIndex: 1,
    units: [
      { html: prefixSource, fingerprint: 'prefix-source', sourceHtml: prefixSource, sourceFingerprint: 'prefix-source' },
      { html: '<div class="markdown-code-block"><pre><code class="language-js">const tail</code></pre></div>', sourceFingerprint: 'tail-source' },
    ],
  };

  highlight.decorateStreamModel(model, [
    previousModel.units[0],
    { html: '<pre><code>old tail</code></pre>', fingerprint: 'old-tail', sourceFingerprint: 'old-tail-source' },
  ], {
    document: dom.window.document,
    fingerprintHtml,
  });

  assert.equal(model.units[0].html, priorHtml);
  assert.equal(model.units[0].fingerprint, previousModel.units[0].fingerprint);
  assert.match(model.units[1].html, /tok-keyword/);
  assert.match(model.units[1].fingerprint, /^fingerprint:/);
});

// Gate A6 (2026-09-22): the first JavaScript tool output after start stayed monochrome because
// the lazy-grammar window was memoized and the block marked tokenized for good.
// Monaco 0.52 loads each language's tokenizer lazily: editor.tokenize() only
// STARTS the load (TokenizationRegistry.getOrCreate) and answers nullTokenize,
// one untyped token per line, until it lands; colorize() awaits the load.
function lazyGrammarMonaco() {
  let loaded = false;
  let loading = null;
  const load = () => loading || (loading = Promise.resolve().then(() => { loaded = true; }));
  return {
    editor: {
      tokenize(text, languageId) {
        load();
        if (!loaded) return [[{ offset: 0, type: '', language: languageId }]];
        const index = text.indexOf(' ');
        return [[{ offset: 0, type: 'keyword.js' }, ...(index >= 0 ? [{ offset: index, type: 'identifier.js' }] : [])]];
      },
      colorize: async () => { await load(); return ''; },
    },
    languages: { getLanguages: () => [{ id: 'javascript', extensions: ['.js'] }] },
  };
}

test('a grammar still loading is neither settled nor memoized as monochrome, and the body re-colors when it lands', async () => {
  const output = 'export function add(a, b) { return a + b; }\nexport function subtract(a, b) { return a - b; }';
  const dom = new JSDOM(`<!doctype html><body><div class="tool-call-section"><pre><code class="language-javascript" data-code-highlight="pending" data-language-id="javascript">${output}</code></pre></div></body>`);
  await highlight.warmCodeHighlighting({ root: dom.window.document, monacoUtils: { ensureMonacoEditorApi: async () => lazyGrammarMonaco() } });
  const code = dom.window.document.querySelector('code');
  highlight.decorateCodeBlocks(dom.window.document);
  assert.notEqual(code.getAttribute('data-code-highlighted'), 'tokenized', 'first JS body while the grammar loads stays provisional');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(code.getAttribute('data-code-highlighted'), 'tokenized');
  assert.ok(code.querySelector('.tok-keyword'), 'the grammar-ready pass colors the body without another render');
  assert.ok(highlight.highlightLine('export function add(a, b) { return a + b; }', 'javascript').some((token) => token.cls === 'tok-keyword'),
    'the loading window was not memoized');
});

// A stateful fake: inside <script> ... </script> lines tokenize as script, the
// way Monaco's HTML grammar hands them to JavaScript. Per-line calls start
// fresh each time and so never see the opening tag.
function htmlMonaco(colorized) {
  return {
    editor: {
      tokenize(text) {
        let inScript = false;
        return text.split('\n').map((line) => {
          if (line.includes('</script>')) inScript = false;
          const tokens = [{ offset: 0, type: inScript ? 'keyword.js' : 'tag.html' }];
          if (line.includes('<script>')) inScript = true;
          return tokens;
        });
      },
      // Each grammar load waits until the test releases it.
      colorize: (_text, languageId) => new Promise((resolve) => { colorized.push({ languageId, resolve }); }),
    },
    languages: { getLanguages: () => [{ id: 'html', extensions: ['.html'] }, { id: 'javascript', extensions: ['.js'] }, { id: 'css', extensions: ['.css'] }] },
  };
}

test('a line block tokenizes as one document and settles only once its embedded grammars are loaded', async () => {
  const rows = ['<script>', 'const x = 1;', '</script>'].map((line) => `<li><code data-code-highlight-line data-language-id="html">${line.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</code></li>`).join('');
  const dom = new JSDOM(`<!doctype html><body><ol data-code-highlight-block data-language-id="html">${rows}</ol></body>`);
  const colorized = [];
  await highlight.warmCodeHighlighting({ root: dom.window.document, monacoUtils: { ensureMonacoEditorApi: async () => htmlMonaco(colorized) } });
  const codes = [...dom.window.document.querySelectorAll('code')];
  highlight.decorateCodeBlocks(dom.window.document);
  const untouched = () => codes.every((code) => !code.hasAttribute('data-code-highlighted') && !code.querySelector('.tok'));
  assert.ok(untouched(), 'rows keep their plain text while grammars load');
  assert.deepEqual(colorized.map((load) => load.languageId).sort(), ['css', 'html', 'javascript'], 'the HTML block also loads the script and style grammars');
  colorized.find((load) => load.languageId === 'html').resolve('');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(untouched(), 'not rewritten per grammar load: untouched until script and style load too');
  colorized.forEach((load) => load.resolve(''));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(codes.every((code) => code.getAttribute('data-code-highlighted') === 'tokenized'));
  assert.equal(codes[1].querySelector('.tok').className, 'tok tok-keyword', 'the script line colors as script');
  assert.equal(codes[0].querySelector('.tok').className, 'tok tok-tag');
  assert.equal(highlight.highlightLine('const x = 1;', 'html')[0].cls, 'tok-tag', 'line by line the same text has no script context');
  assert.equal(highlight.decorateCodeBlocks(dom.window.document), 0, 'a settled block is not rewritten');
});

test('highlightLines falls back to line by line past the block size cap', async () => {
  await highlight.warmCodeHighlighting({ monacoUtils: { ensureMonacoEditorApi: async () => fakeMonaco() } });
  const line = 'const value';
  const lines = Array.from({ length: Math.ceil(highlight.MAX_BLOCK_CHARS / line.length) + 1 }, () => line);
  const result = highlight.highlightLines(lines, 'javascript');
  assert.equal(result.length, lines.length);
  assert.deepEqual(result[0], highlight.highlightLine(line, 'javascript'));
});

test('in a block, a line over MAX_LINE_CHARS stays plain while its neighbours color', async () => {
  const monaco = htmlMonaco([]);
  delete monaco.editor.colorize;
  await highlight.warmCodeHighlighting({ monacoUtils: { ensureMonacoEditorApi: async () => monaco } });
  const long = 'x'.repeat(highlight.MAX_LINE_CHARS + 1);
  const [first, second] = highlight.highlightLines(['<p>', long], 'html');
  assert.equal(first[0].cls, 'tok-tag');
  assert.deepEqual(second, [{ text: long, cls: 'tok-default' }]);
});

test('a diff line keeps its changed-word mark when the highlight pass rewrites it', () => {
  const dom = new JSDOM('<!doctype html><body><div class="diff-line"><span class="diff-content" data-code-highlight-line data-language-id=""><span class="tok tok-default">const </span><mark class="diff-word"><span class="tok tok-default">bar</span></mark><span class="tok tok-default"> = 1;</span></span></div></body>');
  highlight.decorateCodeBlocks(dom.window.document);
  const line = dom.window.document.querySelector('.diff-content');
  assert.equal(line.textContent, 'const bar = 1;');
  const marks = line.querySelectorAll('mark.diff-word');
  assert.equal(marks.length, 1);
  assert.equal(marks[0].textContent, 'bar');
  assert.ok(marks[0].querySelector('.tok'), 'the marked text keeps its token span');
});

test('decorateCodeBlocks chunks large tool-section batches tail-first on live roots and stays sync on fragments', async () => {
  const count = highlight.TOOL_CODE_SYNC_BATCH + 6;
  const sections = Array.from(
    { length: count },
    (_, i) => `<div class="tool-call-section"><code data-code-highlight="pending" data-language-id="javascript">const v${i} = ${i};</code></div>`
  ).join('');
  const dom = new JSDOM(`<!doctype html><body><div id="timeline">${sections}</div></body>`);
  await highlight.warmCodeHighlighting({ monacoUtils: { ensureMonacoEditorApi: async () => fakeMonaco() } });

  const timeline = dom.window.document.getElementById('timeline');
  const firstPass = highlight.decorateCodeBlocks(timeline);
  assert.ok(firstPass >= 1 && firstPass <= highlight.TOOL_CODE_SYNC_BATCH, `first slice decorated ${firstPass} blocks`);

  const nodes = [...timeline.querySelectorAll('code')];
  assert.equal(nodes[count - 1].getAttribute('data-code-highlighted'), 'tokenized', 'tail block highlights first');
  assert.equal(nodes[0].getAttribute('data-code-highlighted'), null, 'oldest block defers to a later slice');

  // Wait for queued slices to finish.
  for (let attempt = 0; attempt < 10 && nodes.some((n) => n.getAttribute('data-code-highlighted') !== 'tokenized'); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(nodes.every((n) => n.getAttribute('data-code-highlighted') === 'tokenized'), 'all deferred tool blocks settle');

  // DocumentFragments must remain synchronous so callers can serialize innerHTML immediately.
  const template = dom.window.document.createElement('template');
  template.innerHTML = sections;
  assert.equal(highlight.decorateCodeBlocks(template.content), count);
  assert.ok([...template.content.querySelectorAll('code')].every((n) => n.getAttribute('data-code-highlighted') === 'tokenized'));
});

test('disposeCodeHighlighting cancels queued tool-section decoration slices', async () => {
  const count = highlight.TOOL_CODE_SYNC_BATCH + 5;
  const sections = Array.from(
    { length: count },
    (_, i) => `<div class="tool-call-section"><code data-code-highlight="pending" data-language-id="javascript">const w${i} = ${i};</code></div>`
  ).join('');
  const dom = new JSDOM(`<!doctype html><body><div id="timeline">${sections}</div></body>`);
  await highlight.warmCodeHighlighting({ monacoUtils: { ensureMonacoEditorApi: async () => fakeMonaco() } });

  const timeline = dom.window.document.getElementById('timeline');
  highlight.decorateCodeBlocks(timeline);
  highlight.disposeCodeHighlighting();
  await new Promise((resolve) => setTimeout(resolve, 25));

  const nodes = [...timeline.querySelectorAll('code')];
  assert.equal(nodes[0].getAttribute('data-code-highlighted'), null, 'disposed pass did not run deferred slices');
});
