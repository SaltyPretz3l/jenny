// A4: mermaid transitions must respect prefers-reduced-motion.
// JSDOM does not evaluate @media query matching against real CSSOM the way
// a browser does, so this is a parsed-cascade contract test: assert
// styles/markdown.css has a `prefers-reduced-motion: reduce` block
// whose rules set `transition: none` for the four mermaid selectors
// the audit flagged (preview iframe, viewport svg, control button, chevron).
// The control-fade transition (already gated via var(--motion-duration-regular))
// is deliberately excluded — it is already zeroed under reduced motion.
const test = require('node:test');
const assert = require('node:assert/strict');

const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

const REDUCED = { sheet: 'styles/markdown.css', at: '(prefers-reduced-motion: reduce)' };

const MERMAID_TRANSITION_NONE_SELECTORS = [
  ':is(.chat-bubble-markdown, .tool-result-body) .markdown-mermaid-preview iframe',
  ':is(.chat-bubble-markdown, .tool-result-body) .mermaid-viewport svg',
  ':is(.chat-bubble-markdown, .tool-result-body) .mermaid-control-btn',
  ':is(.chat-bubble-markdown, .tool-result-body) .markdown-mermaid-toggle-icon::before',
];

test('markdown.css contains a prefers-reduced-motion: reduce block', () => {
  const css = loadCascade();
  assert.ok(css.rulesMatching(() => true, REDUCED).length >= 1, 'expected at least one @media (prefers-reduced-motion: reduce) block');
});

test('reduced-motion block sets transition: none for all four mermaid selectors', () => {
  const css = loadCascade();
  assert.ok(css.rulesMatching(() => true, REDUCED).length >= 1, 'expected a reduced-motion block to inspect');

  for (const selector of MERMAID_TRANSITION_NONE_SELECTORS) {
    assertDeclares(css, selector, { transition: 'none' }, REDUCED);
    assert.deepEqual(css.values(selector, 'transform', REDUCED), [], `must not override transform for ${selector} (end-states must survive)`);
  }
});

test('reduced-motion block does not touch the already-gated mermaid-controls opacity fade', () => {
  const css = loadCascade();
  // The control-fade opacity transition is already zeroed via var(--motion-duration-regular); the
  // reduced-motion block must not duplicate/override it.
  const controls = css.rulesMatching((rule) => rule.selectors.some((selector) => /\.mermaid-controls$/.test(selector)), REDUCED);
  assert.deepEqual(controls.map((rule) => rule.selector), []);
});
