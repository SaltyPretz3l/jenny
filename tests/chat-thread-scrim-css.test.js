'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

const css = loadCascade();
const EFFECT = '.chat-surface-effect-gutter[data-widget-modifier]:not([data-widget-modifier="none"])';
// :where() is pinned because the no-blur fallback cascade relies on source order.
const THREAD_ARM = `:where(.chat-view:has(${EFFECT})) .chat-thread-column::before`;
const HERO_ARM = `:where(.chat-view.chat-empty:has(${EFFECT})) .hero-stage::before`;
const THREAD = '.chat-thread-column::before';
const HERO = '.chat-view.chat-empty .hero-stage::before';

test('chat thread scrim feathers its palette wash and blur without intercepting input', () => {
  const gated = css.rulesFor(THREAD_ARM);
  assert.ok(gated.length > 0, 'expected the active-effect-gated scrim rule');
  assert.ok(gated.some((rule) => rule.selectors.includes(HERO_ARM)), 'the thread and hero arms share one rule');
  assertDeclares(css, THREAD_ARM, {
    'pointer-events': 'none',
    background: 'color-mix(in srgb, var(--bg-base) 76%, transparent)',
    'backdrop-filter': 'blur(6px)',
    '-webkit-backdrop-filter': 'blur(6px)',
    'mask-image': /^linear-gradient\(.*transparent 0%.*#000 24%.*#000 76%.*transparent 100%/,
    '-webkit-mask-image': /^linear-gradient\(/,
  });
  assert.equal(
    gated.some((rule) => rule.declarations.some(([, value]) => /color-mix\([^)]*var\(--surface-body-background/.test(value))),
    false,
    'the gated scrim does not wash with the surface body background',
  );
});

test('chat thread scrim generation requires an active background surface effect', () => {
  let threadArmAssertions = 0;
  let heroArmAssertions = 0;
  for (const rule of css.rulesMatching(/(?:\.chat-thread-column|\.hero-stage)::before/)) {
    if (!rule.declarations.some(([prop]) => prop === 'content')) continue;
    for (const selector of rule.selectors) {
      if (/\.chat-thread-column::before/.test(selector)) {
        threadArmAssertions += 1;
        assert.equal(selector, THREAD_ARM, 'chat thread scrim content must be gated on an active background surface effect');
      }
      if (/\.hero-stage::before/.test(selector)) {
        heroArmAssertions += 1;
        assert.equal(selector, HERO_ARM, 'empty-chat scrim content must be gated on an active background surface effect');
      }
    }
  }
  assert.equal(threadArmAssertions, 1, 'thread gated-arm assertion executed exactly once');
  assert.equal(heroArmAssertions, 1, 'hero gated-arm assertion executed exactly once');
});

test('chat thread scrim degrades to a stronger no-blur wash', () => {
  const noBlur = { background: /^color-mix\(in srgb, var\(--bg-base\) 84%/, 'backdrop-filter': 'none', '-webkit-backdrop-filter': 'none' };
  for (const selector of [THREAD, HERO]) {
    assertDeclares(css, selector, noBlur, { at: '@supports not (backdrop-filter: blur(1px))' });
    assertDeclares(css, selector, { background: noBlur.background }, { at: 'prefers-reduced-motion: reduce' });
  }
  assertDeclares(css, THREAD, { 'backdrop-filter': 'none' }, { at: 'prefers-reduced-motion: reduce' });
});
