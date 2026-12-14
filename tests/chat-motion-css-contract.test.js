'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

const REDUCE = '(prefers-reduced-motion: reduce)';
const rulesIn = (css, sheet) => css.rules.filter((rule) => rule.sheet === `styles/${sheet}`);

test('reduced motion keeps the copy chip visible for its JS lifetime', () => {
  const css = loadCascade();
  // Token zeroing cannot replace this rule: the fade ends at opacity 0 with
  // forwards, hiding "Copied!" immediately during its 1200 ms JS lifetime.
  assertDeclares(css, '.chat-copy-chip', { animation: 'none', opacity: '1', transform: 'none' },
    { sheet: 'styles/chat-hover-actions-v2.css', at: REDUCE });
});

test('sprite geometry has one transform owner and never chases layout', () => {
  const css = loadCascade();
  const thread = { sheet: 'styles/chat-thread.css' };
  // The sprite paints no disc; the layer fades in only and never transitions on hide.
  assert.ok(css.rulesFor('.chat-assistant-sprite', thread).length > 0, 'missing .chat-assistant-sprite rule');
  for (const value of css.values('.chat-assistant-sprite', 'transition', thread)) {
    assert.doesNotMatch(value, /\btransform\b/, 'chat-thread.css');
  }
  assert.ok(css.rulesFor('.chat-sprite-layer', thread).length > 0, 'missing .chat-sprite-layer rule');
  assert.deepEqual(css.values('.chat-sprite-layer', 'transition', thread), [], 'hiding the layer is instant');
  assertDeclares(css, '.chat-sprite-layer.visible', { transition: /^opacity var\(--transition-regular\)/ }, thread);
});

test('pending approval liveness belongs to the kicker dot', () => {
  const css = loadCascade();
  const sheet = 'styles/chat-tool-markers.css';
  const selector = '.approval-gap-row[data-approval-status="pending"] .tool-approval-kicker-dot';
  const rows = rulesIn(css, 'chat-tool-markers.css').filter((rule) => rule.selector.includes('.approval-gap-row'));

  assert.ok(rows.length > 0, 'the approval-gap row rules exist');
  // Row decoration is gone: no side bar on an approval-gap row, and no row-level pulse anywhere in the sheet.
  assert.equal(rows.some((rule) => rule.declarations.some(([prop]) => /^border-(left|inline-start)/.test(prop))), false);
  assert.equal(rulesIn(css, 'chat-tool-markers.css').some((rule) => rule.declarations.some(([, value]) => value.includes('approval-gap-pulse'))), false);
  assert.equal(css.atBlocks('@keyframes').some((block) => block.sheet === sheet && block.prelude.includes('approval-gap-pulse')), false);
  assertDeclares(css, selector, { animation: /^approval-kicker-breathe var\(--motion-duration-pulse\)/ }, { sheet, at: null });
  assertDeclares(css, selector, { animation: 'none' }, { sheet, at: REDUCE });
});

test('streaming reasoning has no tail dim mask', () => {
  const css = loadCascade();
  for (const name of ['chat-machinery.css', 'chat-media-queries.css', 'foundation.css']) {
    const rules = rulesIn(css, name);
    assert.ok(rules.length > 0, name);
    assert.equal(rules.some((rule) => rule.selector.includes('streaming-tail-fade-mask')
      || rule.declarations.some(([prop, value]) => `${prop}: ${value}`.includes('streaming-tail-fade-mask'))), false, name);
    assert.equal(css.atBlocks('@keyframes').some((block) => block.sheet === `styles/${name}` && `${block.prelude} ${block.body}`.includes('streaming-tail-fade-mask')), false, name);
    assert.deepEqual(css.values('.reasoning-row-panel-body', 'mask-image', { sheet: `styles/${name}` }), [], name);
  }
});

test('reasoning panels transition max-height at regular duration without padding', () => {
  const css = loadCascade();
  const transitions = css.values('.reasoning-row-panel', 'transition', { sheet: 'styles/chat-machinery.css', at: null });
  assert.ok(transitions.length > 0, 'reasoning panel declares its transition');
  for (const transition of transitions) {
    assert.match(transition, /\bmax-height\s+var\(--motion-duration-regular\)/);
    assert.doesNotMatch(transition, /\bpadding(?:-[a-z-]+)?\b/);
  }
});

test('a collapsing reasoning panel zeroes its block padding so the clip reaches zero', () => {
  const css = loadCascade();
  assertDeclares(css, '.reasoning-row-panel.expanded[data-collapsing="true"]', { 'padding-top': '0', 'padding-bottom': '0' },
    { sheet: 'styles/chat-machinery.css' });
});

test('the live reasoning box is flag-scoped, holds through the collapse and keeps its cap under reduced motion', () => {
  // Row 101 Phase 2: the cap applies only under the root flag attribute, in the Thinking view
  // (Answers view excluded), to a streaming body and to a marked body while its panel is open
  // (the settle collapse, and an earlier phase that settled open mid-turn).
  const css = loadCascade();
  const machinery = { sheet: 'styles/chat-machinery.css' };
  const flagged = ':root[data-reasoning-live-box="on"] .chat-timeline:not([data-transcript-view="answers"])';
  const rules = css.rulesMatching((rule) => rule.selectors.some((selector) => selector.startsWith(flagged)
    && selector.endsWith('.reasoning-row-panel.expanded > .reasoning-row-panel-body')), machinery);
  assert.equal(rules.length, 1, 'expected the flag-scoped live box rule');
  const [rule] = rules;
  assert.ok(rule.selectors.some((selector) => selector.includes('.reasoning-row-block[data-reasoning-status="streaming"] .reasoning-row-panel.expanded > .reasoning-row-panel-body')));
  assert.ok(rule.selectors.includes(':root[data-reasoning-live-box="on"] .reasoning-row-panel.expanded > .reasoning-row-panel-body[data-live-box="true"]'));
  const declared = (prop) => rule.declarations.filter(([name]) => name === prop).map(([, value]) => value);
  assert.deepEqual(declared('max-height'), ['max(calc(1.62em * 10), calc(var(--chat-thread-viewport-h, 70vh) - var(--chat-thread-offset, 0px) - var(--composer-safe-offset, 0px) - var(--tl-row-h, 30px) - 3em))']);
  assert.deepEqual(declared('overflow-y'), ['auto']);
  assert.deepEqual(declared('overscroll-behavior'), [], 'the wheel chains to the timeline at the box edges');
  assertDeclares(css, ':root[data-reasoning-live-box="on"] .reasoning-row-panel-body[data-live-box="true"].has-scrolled',
    { 'mask-image': 'linear-gradient(to bottom, transparent 0, #000 2.4em)' }, machinery);
  // Reduced motion never lifts the cap: no reduced-motion rule mentions the box.
  const reduced = css.rulesMatching((candidate) => /data-live-box|reasoning-live-box/.test(candidate.selector), { ...machinery, at: REDUCE });
  assert.deepEqual(reduced.map((candidate) => candidate.selector), []);
});
