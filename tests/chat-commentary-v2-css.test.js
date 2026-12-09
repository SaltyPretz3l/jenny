// Static-text guards for styles/chat-commentary-v2.css. jsdom getComputedStyle
// does not resolve @import'd cascade, so we assert the load-bearing rules by
// source text instead of computed style.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const css = fs.readFileSync(
  path.join(__dirname, '..', 'styles', 'chat-commentary-v2.css'),
  'utf8',
);

test('commentary/intermediate prose is de-emphasized via text color, never opacity', () => {
  assert.match(
    css,
    /\[data-assistant-phase="commentary"\][^{]*\.chat-bubble-markdown[^{]*,[\s\S]*?\[data-assistant-phase="intermediate"\][^{]*\.chat-bubble-markdown[^{]*\{[^}]*color:\s*var\(--text-secondary\)/,
  );
  // Opacity-based dimming is explicitly avoided (washes out links/code/media).
  assert.doesNotMatch(css, /opacity\s*:/);
});

test('code/pre inside commentary stays readable (exempted to primary foreground)', () => {
  assert.match(css, /:is\(pre,\s*code\)\s*\{\s*color:\s*var\(--text-primary\)/);
});

test('final_answer keeps full emphasis', () => {
  assert.match(
    css,
    /\[data-assistant-phase="final_answer"\][^{]*\.chat-bubble-markdown\s*\{[^}]*color:\s*inherit/,
  );
});

test('the stylesheet is imported into the styles barrel', () => {
  const barrel = fs.readFileSync(path.join(__dirname, '..', 'styles.css'), 'utf8');
  assert.match(barrel, /@import url\("\.\/styles\/chat-commentary-v2\.css"\)/);
});

test('a note is drawn at the answer size in the muted colour, keyed by the heading or by its phase', () => {
  const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .map((match) => ({ selector: match[1].trim().replace(/\s+/g, ' '), body: match[2].replace(/\s+/g, ' ').trim() }));
  const muted = rules.find((rule) => rule.body === 'color: var(--text-secondary);');
  assert.ok(muted, 'one muted-colour rule');
  assert.ok(muted.selector.includes('[data-assistant-phase="commentary"] .chat-bubble-markdown'));
  assert.ok(muted.selector.includes('[data-assistant-phase="intermediate"] .chat-bubble-markdown'));
  assert.ok(muted.selector.includes('.chat-row[data-ledger-member][data-row-kind="assistant_text"] .chat-bubble-markdown'), 'a note under the heading is muted whatever its phase');
  const codeRule = rules.find((rule) => /color: var\(--text-primary\)/.test(rule.body));
  assert.ok(codeRule.selector.includes('[data-ledger-member][data-row-kind="assistant_text"] .chat-bubble-markdown :is(pre, code)'), 'code in a note keeps the primary colour');
  // Nothing sets a smaller size on a note: not this file, and not the heading's stylesheet.
  assert.doesNotMatch(css, /font-size/);
  const rail = fs.readFileSync(path.join(__dirname, '..', 'styles', 'chat-thread-rail.css'), 'utf8');
  assert.doesNotMatch(rail, /data-ledger-member\]\[data-row-kind="assistant_text"\][^{]*\{[^}]*font-size/);
});
