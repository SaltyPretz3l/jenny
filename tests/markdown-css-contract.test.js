const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

const css = loadCascade();
const HOST = ':is(.chat-bubble-markdown, .tool-result-body)';
const BUBBLE = '.chat-bubble-markdown';
const hasRule = (selector, options) => assert.ok(css.rulesFor(selector, options).length > 0, `a rule for ${selector}`);

// markdown.css's own text, for the tests whose point is that this one sheet owns (or does not carry) something.
const markdownRules = css.rulesMatching(() => true, { sheet: 'markdown.css' });
const markdownBlocks = css.atBlocks('@keyframes').concat(css.atBlocks('@font-face'), css.atBlocks('@property')).filter((block) => block.sheet.endsWith('markdown.css'));
const markdownText = [
  ...markdownRules.flatMap((rule) => [rule.selector, ...rule.at, ...rule.declarations.map(([prop, value]) => `${prop}: ${value}`)]),
  ...markdownBlocks.map((block) => `${block.prelude} ${block.body}`),
].join('\n');

test('tool results inherit the shared Markdown code token host', () => {
  assert.ok(markdownRules.length > 0, 'markdown.css has rules');
  assertDeclares(css, HOST, { '--markdown-code-block-radius': /./ });
  hasRule(`${HOST} pre`);
});

test('fenced code blocks use the flat timeline surface and plain expansion label', () => {
  assertDeclares(css, HOST, {
    '--markdown-code-block-radius': 'var(--tl-radius-panel)',
    '--markdown-code-block-bg': 'var(--tl-code-bg)',
  });
  assertDeclares(css, `${HOST} .markdown-code-block`, { border: '0' });
  assertDeclares(css, `${HOST} .markdown-code-header`, { border: '0', 'border-radius': '0', background: 'transparent' });
  assertDeclares(css, '.markdown-code-block.is-wrapped pre code', { 'white-space': 'pre-wrap' });
  assertDeclares(css, `${HOST} .markdown-code-expand-overlay span`, { background: 'transparent', border: '0', 'box-shadow': 'none' });
});

test('Markdown links and native formatting actions have focus-visible treatment', () => {
  hasRule(`${HOST} a:focus-visible`);
  hasRule(`${HOST} .markdown-mermaid-retry:focus-visible`);
  hasRule(`${HOST} .markdown-code-expand-overlay:focus-visible`);
});

test('task lists, aligned tables, and responsive images have explicit contracts', () => {
  hasRule(`${BUBBLE} .contains-task-list`);
  hasRule(`${BUBBLE} .task-list-item > input[type="checkbox"]`);
  assertDeclares(css, `${BUBBLE} .task-list-item`, { display: 'grid' });
  assertDeclares(css, `${BUBBLE} :is(th, td)[align="center"]`, { 'text-align': 'center' });
  assertDeclares(css, `${BUBBLE} img`, { 'max-height': 'min(70vh, 720px)' });
});

test('Mermaid fullscreen uses the modal scrim token rather than the chat-stage overlay', () => {
  assertDeclares(css, '.mermaid-fullscreen-overlay', { background: /var\(--surface-auth-overlay,/ }, { at: null });
  for (const rule of css.rulesFor('.mermaid-fullscreen-overlay', { at: null })) {
    assert.equal(rule.declarations.some(([, value]) => /var\(--surface-main-stage-overlay,/.test(value)), false);
  }
});

test('markdown.css is the sole prose-element style owner', () => {
  // chat-bubble-v2.css is the sheet this guards: the bubble's own sheet never restyles the prose elements.
  const bubbleSheet = css.rulesMatching(/\.chat-bubble-markdown\s+(?:a|blockquote|table|:not\(pre\)\s*>\s*code)/, { sheet: 'chat-bubble-v2.css' });
  assert.deepEqual(bubbleSheet.map((rule) => rule.selector), []);
  // Anywhere in the cascade, a bare prose element under the bubble is styled by markdown.css alone (the citation chips qualify `a` by href).
  const bare = css.rulesMatching(/\.chat-bubble-markdown\s+(?:a|blockquote|table|:not\(pre\)\s*>\s*code)(?![\w[-])/);
  assert.ok(bare.length > 0, 'the prose rules exist');
  assert.deepEqual([...new Set(bare.filter((rule) => !rule.sheet.endsWith('markdown.css')).map((rule) => `${rule.sheet}: ${rule.selector}`))], []);
  assert.equal(markdownRules.some((rule) => rule.declarations.some(([prop]) => prop === 'border-left')), false);
  assert.doesNotMatch(markdownText, /tr:nth-child|tr:hover/);
  assertDeclares(css, `${BUBBLE} blockquote`, { border: '0' });
  assertDeclares(css, `${BUBBLE} tbody tr`, { 'border-bottom': '1px solid var(--line)' });
});

test('prose chrome uses quiet timeline tokens and no micro-motion', () => {
  assertDeclares(css, HOST, { '--markdown-flow-gap': '0.85em', '--markdown-block-gap': '1.15em' });
  hasRule(`${BUBBLE} mark`);
  hasRule(`${BUBBLE} kbd`);
  assert.doesNotMatch(markdownText, /(?:linear|radial)-gradient\(/);
  const radiusValues = markdownRules.flatMap((rule) => rule.declarations.filter(([prop]) => prop === 'border-radius').map(([, value]) => value));
  assert.ok(radiusValues.length > 0);
  assert.ok(radiusValues.every((value) => value === '0' || value.startsWith('var(')));
  assert.doesNotMatch(markdownText, /translateY\(-0\.5px\)|translateY\(-1px\)|scale\(0\.96\)/);
  assert.equal(markdownRules.some((rule) => /data-copy-status="copied"/.test(rule.selector) && rule.declarations.some(([, , important]) => important)), false);
});

test('user bubbles use a flat timeline surface and no viewport rule resizes the reading measure', () => {
  assert.ok(css.rules.some((rule) => rule.declarations.some(([prop, value]) => prop === '--tl-user-bubble-bg'
    && value === 'color-mix(in srgb, var(--text-primary) 6%, var(--bg-surface))')));
  assertDeclares(css, '.chat-entry.user .chat-bubble', { background: 'var(--tl-user-bubble-bg)', border: '0' });
  for (const rule of css.rulesFor('.chat-entry.user .chat-bubble')) {
    assert.equal(rule.declarations.some(([prop, value]) => /backdrop-filter/.test(prop) || /gradient/.test(value)), false);
  }
  // Row 59: the measure is pane-relative (chat-panes.css); the composer shares it at every viewport.
  const resized = css.rulesMatching((rule) => rule.declarations.some(([prop]) => prop === '--content-column-width' || prop === '--composer-width'), { at: /@media/ });
  assert.deepEqual(resized.map((rule) => `${rule.sheet}: ${rule.selector}`), []);
});

test('collapsible code blocks interpolate between the collapsed cap and max-content', () => {
  assertDeclares(css, `${HOST} .markdown-code-block.collapsible > pre`, {
    'interpolate-size': 'allow-keywords',
    'max-height': 'max-content',
    transition: /^max-height/,
  });
  assertDeclares(css, `${HOST} .markdown-code-block.collapsible.collapsed > pre`, { 'max-height': '250px' });
});

test('streamed stream-unit bodies drop edge margins on the same blocks as the settled flat body', () => {
  // Selectors come from the stylesheet itself, so a rule edit re-runs here: each is the full selector list of the rule that holds the marker.
  const selectorOf = (marker) => {
    const rules = css.rulesFor(marker);
    assert.equal(rules.length, 1, `exactly one rule for ${marker}`);
    return rules[0].selector;
  };
  const pReset = selectorOf(`${BUBBLE} p:last-child`);
  const preReset = selectorOf(`${HOST} pre:last-child`);
  const headingReset = selectorOf(`${BUBBLE} h6:first-child`);
  const UNIT = `${BUBBLE} > :is(.chat-stream-unit, .reasoning-stream-unit)`;
  const pRestore = selectorOf(`${UNIT}:not(:last-child) > p:last-child`);
  const preRestore = selectorOf(`${UNIT}:not(:last-child) > pre:last-child`);
  const headingRestore = selectorOf(`${UNIT}:not(:first-child) > :is(h1, h2, h3, h4, h5, h6):first-child`);

  const chunks = ['<p>a</p>', '<p>b</p>', '<h2>H</h2><p>c</p>', '<pre>x</pre>', '<h3>I</h3>', '<p>d</p><pre>y</pre>'];
  for (const unitClass of ['chat-stream-unit', 'reasoning-stream-unit']) {
    const streamed = chunks.map((html, i) => `<div class="${unitClass}" data-stream-unit-index="${i}">${html}</div>`).join('');
    const { document } = new JSDOM(`<div id="flat" class="chat-bubble-markdown">${chunks.join('')}</div>`
      + `<div id="streamed" class="chat-bubble-markdown">${streamed}</div>`).window;
    const blocks = (id) => [...document.querySelectorAll(`#${id} :is(p, pre, h2, h3)`)];
    const edgeless = (el, reset, restore) => el.matches(reset) && !el.matches(restore);
    const profile = (id) => blocks(id).map((el) => [
      el.tagName,
      edgeless(el, pReset, pRestore) || edgeless(el, preReset, preRestore) ? 'no-bottom' : 'bottom',
      edgeless(el, headingReset, headingRestore) ? 'no-top' : 'top',
    ].join(':'));
    assert.deepEqual(profile('streamed'), profile('flat'), unitClass);
  }
});
