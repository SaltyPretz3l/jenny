const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

const SHEET = 'styles/chat-a11y-v2.css';

test('chat accessibility stylesheet contains no known corruption or BOM', () => {
  // source-text: a byte-order mark, the header comment and corrupted spellings are the file's bytes; the parsed cascade drops comments and never shows them.
  const css = fs.readFileSync(path.join(__dirname, '..', 'styles', 'chat-a11y-v2.css'), 'utf8');

  assert.notEqual(css.charCodeAt(0), 0xfeff, 'stylesheet must not start with a UTF-8 BOM');
  assert.match(css, /^\/\* styles\/chat-a11y-v2\.css/);
  assert.doesNotMatch(css, /focus-aisible|aar\(|aiew|chat-a11y-a2\.css/);
});

test('chat entries restore the keyboard-only focus ring with valid var() declarations', () => {
  const css = loadCascade({ sheets: [SHEET] });

  assertDeclares(css, '.chat-entry:focus-visible', {
    outline: '2px solid var(--focus-outline, #4cc7ff)',
    'outline-offset': '2px',
    'border-radius': 'var(--radius-3, 12px)',
  }, { at: null });
  assertDeclares(css, '.chat-entry:focus:not(:focus-visible)', { outline: 'none' });
});

test('chat entries retain transcript scroll margin', () => {
  const css = loadCascade({ sheets: [SHEET] });

  assertDeclares(css, '.chat-entry', { 'scroll-margin-block': 'var(--space-4, 16px)' }, { at: null });
});

test('reduced motion disables the chat focus transition', () => {
  const css = loadCascade({ sheets: [SHEET] });

  assertDeclares(css, '.chat-entry:focus-visible', { transition: 'none' }, { at: '(prefers-reduced-motion: reduce)' });
});
