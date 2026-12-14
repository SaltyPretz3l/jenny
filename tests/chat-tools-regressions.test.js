const assert = require('node:assert/strict');
const test = require('node:test');

const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

const css = loadCascade();

test('interactive recap keeps its keyboard focus ring', () => {
  assertDeclares(css, '.interactive-recap-row:focus-visible', { outline: '2px solid var(--focus-outline)' });
  assertDeclares(css, '.interactive-recap-row:focus:not(:focus-visible)', { outline: 'none' });
  assert.deepEqual(css.rulesFor('.interactive-recap-row:focus').map((rule) => rule.selector), []);
});

// Owner gate 2026-09-20: a failed workspace_present result row side-scrolled
// the narrow IDE chat dock. Tool rows are bounded by their column and every
// value surface wraps at any point.
test('tool rows never widen the chat panel: block values wrap and rows clip', () => {
  for (const selector of ['.tool-call-row', '.tool-result-row']) {
    assertDeclares(css, selector, { 'min-width': '0', 'max-width': '100%', 'overflow-x': 'clip' });
  }
  assertDeclares(css, '.tool-call-section', { 'min-width': '0' });

  assertDeclares(css, '.tool-kv-pre', { 'white-space': 'pre-wrap', 'overflow-wrap': 'anywhere' });
  assert.ok(!css.values('.tool-kv-pre', 'white-space').includes('pre'), 'a key-value block never stops wrapping');

  assertDeclares(css, '.tool-kv-value', { 'overflow-wrap': 'anywhere' });
  assertDeclares(css, '.tool-kv-meta', { 'text-overflow': 'ellipsis' });
  assertDeclares(css, '.tool-kv-grid', { 'max-width': '100%' });

  for (const selector of ['.tool-call-input', '.tool-call-output']) {
    assertDeclares(css, selector, { 'overflow-wrap': 'anywhere' });
  }
});
