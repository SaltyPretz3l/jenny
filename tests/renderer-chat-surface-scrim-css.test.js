const test = require('node:test');
const assert = require('node:assert/strict');

const { assertDeclares, loadCascade, normalizeSelector } = require('./helpers/css-cascade');

const css = loadCascade();
const GUTTER = '.chat-surface-effect-gutter[data-widget-modifier]:not([data-widget-modifier="none"])';
const THREAD_SCRIM = `:where(.chat-view:has(${GUTTER})) .chat-thread-column::before`;
const HERO_SCRIM = `:where(.chat-view.chat-empty:has(${GUTTER})) .hero-stage::before`;

test('threaded and new-session chat share the masked center-lane scrim', () => {
  // :where() is pinned because the no-blur fallback cascade relies on source order.
  const [sharedRule] = css.rulesFor(HERO_SCRIM);
  assert.ok(sharedRule, 'expected the shared scrim rule');
  assert.ok(sharedRule.selectors.includes(normalizeSelector(THREAD_SCRIM)), 'the thread and the hero share one scrim rule');
  assertDeclares(css, HERO_SCRIM, {
    'pointer-events': 'none',
    background: /var\(--bg-base\) 76%/,
    'backdrop-filter': 'blur(6px)',
    '-webkit-backdrop-filter': 'blur(6px)',
    'mask-image': /^linear-gradient\(.*#000 24%.*#000 76%/,
    '-webkit-mask-image': /^linear-gradient\(/,
  });
  assert.equal(sharedRule.declarations.some(([, value]) => value.includes('var(--surface-body-background)')), false);
  assertDeclares(css, '.chat-view.chat-empty .hero-stage::before', {
    top: '0',
    bottom: '0',
    'inset-inline-start': /^max\(/,
    width: 'calc(var(--_thread-col-content) + var(--chat-sprite-rail-offset))',
  });
});

test('new-session scrim retains the no-blur and reduced-motion fallbacks', () => {
  // Row 59 checkpoint 1 sized the hero scrim from the composer measure in
  // chat-thread.css (pane-relative), so there is no 100vw narrow rule any more.
  const noBlur = { at: /@supports not \(backdrop-filter:\s*blur\(1px\)\)/ };
  for (const selector of ['.chat-thread-column::before', '.chat-view.chat-empty .hero-stage::before']) {
    assertDeclares(css, selector, { background: /var\(--bg-base\) 84%/, 'backdrop-filter': 'none', '-webkit-backdrop-filter': 'none' }, noBlur);
  }
  assertDeclares(css, '.chat-view.chat-empty .hero-stage::before', { 'backdrop-filter': 'none' }, { at: 'prefers-reduced-motion: reduce' });
});
