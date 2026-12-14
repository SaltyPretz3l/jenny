// UIUX-030: the command palette's list scroller forces `scroll-behavior:
// smooth` unconditionally. JSDOM does not evaluate @media query matching
// against real CSSOM the way a browser does, so this is a parsed-cascade
// contract test (same technique as tests/markdown-css-reduced-motion.test.js):
// assert styles/command-palette.css gates `.command-palette-list`'s
// scroll-behavior under `@media (prefers-reduced-motion: reduce)`.
const test = require('node:test');
const assert = require('node:assert/strict');

const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

const SHEET = 'styles/command-palette.css';
const REDUCE = '(prefers-reduced-motion: reduce)';

test('command-palette.css unconditionally sets scroll-behavior: smooth on .command-palette-list', () => {
  const css = loadCascade();
  assert.ok(css.rulesFor('.command-palette-list', { sheet: SHEET, at: null }).length > 0, 'expected a base .command-palette-list rule');
  // the base rule should still request smooth scrolling by default
  assertDeclares(css, '.command-palette-list', { 'scroll-behavior': 'smooth' }, { sheet: SHEET, at: null });
});

test('command-palette.css contains a prefers-reduced-motion: reduce block', () => {
  const css = loadCascade();
  assert.ok(css.rulesMatching(() => true, { sheet: SHEET, at: REDUCE }).length >= 1, 'expected at least one @media (prefers-reduced-motion: reduce) block');
});

test('reduced-motion block sets scroll-behavior: auto for .command-palette-list', () => {
  const css = loadCascade();
  assert.ok(css.rulesMatching(() => true, { sheet: SHEET, at: REDUCE }).length >= 1, 'expected a reduced-motion block to inspect');
  assertDeclares(css, '.command-palette-list', { 'scroll-behavior': 'auto' }, { sheet: SHEET, at: REDUCE });
});
