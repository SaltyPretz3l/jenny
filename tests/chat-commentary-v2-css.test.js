// Guards for the mid-turn assistant-phase rules (styles/chat-commentary-v2.css). jsdom getComputedStyle
// does not resolve the @import'd cascade, so the load-bearing rules are asserted on the parsed cascade.
const test = require('node:test');
const assert = require('node:assert/strict');

const { assertDeclares, loadCascade } = require('./helpers/css-cascade');
const manifest = require('../renderer/shared/stylesheet-manifest');

const css = loadCascade();
const NOTE_TEXT = '.chat-row[data-ledger-member][data-row-kind="assistant_text"] .chat-bubble-markdown';

test('commentary/intermediate prose is de-emphasized via text color, never opacity', () => {
  for (const phase of ['commentary', 'intermediate']) {
    assertDeclares(css, `.chat-row[data-assistant-phase="${phase}"] .chat-bubble-markdown`, { color: 'var(--text-secondary)' });
  }
  // Opacity-based dimming is explicitly avoided (washes out links/code/media).
  const phaseRules = css.rulesMatching(/data-assistant-phase|data-assistant-lead-in|data-ledger-member\]\[data-row-kind="assistant_text"\] \.chat-bubble-markdown|chat-commentary-kicker/);
  assert.ok(phaseRules.length > 0);
  assert.deepEqual(phaseRules.filter((rule) => rule.declarations.some(([prop]) => prop === 'opacity')).map((rule) => rule.selector), []);
});

test('code/pre inside commentary stays readable (exempted to primary foreground)', () => {
  assertDeclares(css, '.chat-row[data-assistant-phase="commentary"] .chat-bubble-markdown :is(pre, code)', { color: 'var(--text-primary)' });
});

test('final_answer keeps full emphasis', () => {
  assertDeclares(css, '.chat-row[data-assistant-phase="final_answer"] .chat-bubble-markdown', { color: 'inherit' });
});

test('the stylesheet is imported into the styles barrel', () => {
  assert.equal(manifest.entryFor('styles/chat-commentary-v2.css')?.via, 'styles.css');
});

test('a note is drawn at the answer size in the muted colour, keyed by the heading or by its phase', () => {
  for (const selector of [
    '.chat-row[data-assistant-phase="commentary"] .chat-bubble-markdown',
    '.chat-row[data-assistant-phase="intermediate"] .chat-bubble-markdown',
    NOTE_TEXT,
  ]) {
    assertDeclares(css, selector, { color: 'var(--text-secondary)' });
  }
  assertDeclares(css, `${NOTE_TEXT} :is(pre, code)`, { color: 'var(--text-primary)' });
  // Nothing sets a smaller size on a note: not the phase rules, and not the heading's rules.
  const noteRules = css.rulesMatching(/data-assistant-phase="(?:commentary|intermediate)"|data-ledger-member\]\[data-row-kind="assistant_text"\]|chat-commentary-kicker|data-assistant-lead-in/);
  assert.ok(noteRules.length > 0);
  assert.deepEqual(noteRules.filter((rule) => rule.declarations.some(([prop]) => prop === 'font-size')).map((rule) => rule.selector), []);
});
