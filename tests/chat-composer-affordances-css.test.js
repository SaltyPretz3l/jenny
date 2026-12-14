const assert = require('node:assert/strict');
const test = require('node:test');

const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

const css = loadCascade();
const META = { sheet: 'styles/chat-composer-meta-affordances.css' };
const V2 = { sheet: 'styles/chat-composer-v2-affordances.css' };
const COMPOSER = { sheet: 'styles/chat-composer.css' };
const SHELL = { sheet: 'styles/chat-composer-shell-v2.css' };

const hasRule = (selector, options) => css.rulesFor(selector, options).length > 0;

test('chat composer affordance CSS loads after the base composer stylesheet', () => {
  // The cascade order is the boot import order of styles.css, so adjacency here is the import adjacency.
  const imports = css.sheets;
  const composerIndex = imports.indexOf('styles/chat-composer.css');

  assert.notEqual(composerIndex, -1);
  // Row 63: the composer menus sit right after the base sheet, where their rules lived before the split.
  assert.equal(imports[composerIndex + 1], 'styles/chat-composer-menus.css');
  assert.equal(imports[composerIndex + 2], 'styles/chat-composer-meta-affordances.css');
  assert.equal(imports[composerIndex + 3], 'styles/chat-composer-v2-affordances.css');
  assert.equal(imports[composerIndex + 4], 'styles/chat-composer-v2.css');
  assert.equal(imports[composerIndex + 5], 'styles/chat-composer-shell-v2.css');
});

test('chat composer meta and wayfinder selectors live in their focused stylesheet', () => {
  for (const selector of [
    '.composer-meta',
  ]) {
    assert.ok(hasRule(selector, META), `${selector} should live in chat-composer-meta-affordances.css`);
    assert.equal(hasRule(selector, COMPOSER), false, `${selector} should not remain in chat-composer.css`);
  }
});

test('chat composer V2 status and chip selectors live in their focused stylesheet', () => {
  for (const selector of [
    '.composer-failed-send-notice',
  ]) {
    assert.ok(hasRule(selector, V2), `${selector} should live in chat-composer-v2-affordances.css`);
    assert.equal(hasRule(selector, COMPOSER), false, `${selector} should not remain in chat-composer.css`);
  }
});

test('failed-send label is a markup chip, not ::after pseudo-content (EH-W6)', () => {
  assert.ok(hasRule('.chat-bubble-send-status', V2), 'chip selector present');
  assert.ok(
    css.rulesMatching(/\.chat-bubble\[data-send-state="failed"\]/, V2).length > 0,
    'builder-emitted send-state attribute styled'
  );
  assert.ok(
    css.rulesMatching(/\.chat-bubble\[data-message-state="failed"\]/, V2).length > 0,
    'legacy V2 mount tag kept as alias for one wave'
  );
  assert.equal(
    css.rules.some((rule) => rule.sheet === V2.sheet && rule.declarations.some(([prop, value]) => prop === 'content' && value === '"Failed to send"')),
    false,
    '::after pseudo-content removed'
  );
});

test('context ring CSS keeps its 18px size override, eased thresholds, and reduced-motion guard', () => {
  assertDeclares(css, '.composer-context-usage-slot', { position: 'relative' }, META);
  assertDeclares(css, '.inv-context-details-popover', { 'overscroll-behavior': 'contain' }, META);

  // 18px must be applied via a selector specific enough (0,2,1) to beat the
  // generic `.inv-chip-icon svg { width:14px }` (0,1,1) in the chip stylesheet —
  // this is the guard that would have caught the silent 14px undersize.
  assertDeclares(css, '.inv-chip-icon svg.inv-context-ring-svg', { width: '18px', height: '18px' }, SHELL);

  // The 1.5->2.5 weight + accent->warning/danger color jump is transitioned.
  for (const selector of ['.inv-context-ring-track', '.inv-context-ring-arc']) {
    assertDeclares(css, selector, { transition: /stroke-width/ }, { ...SHELL, at: null });
  }

  // The 80% warning gets its own subtler one-shot cue.
  assert.ok(css.rulesMatching(/inv-context-ring--warn-pulse/, SHELL).length > 0, 'warning entrance cue class present');

  // Reduced-motion nulls both the pulse animations and the threshold transition.
  const reduced = { ...SHELL, at: '(prefers-reduced-motion' };
  assertDeclares(css, '.inv-context-ring--warn-pulse .inv-context-ring-svg', { animation: 'none' }, reduced);
  assertDeclares(css, '.inv-context-ring-track', { transition: 'none' }, reduced);
  assertDeclares(css, '.inv-context-ring-arc', { transition: 'none' }, reduced);
});

test('the legacy .token-pill rule was removed but its live .kbd tokens were kept', () => {
  assert.equal(hasRule('.token-pill', META), false, 'dead .token-pill rule removed');

  // --widget-token-pill-bg/-color stay: they are read by the live .kbd primitive.
  const readsToken = (token) => css.rules.some((rule) => rule.sheet === 'styles/foundation.css'
    && rule.declarations.some(([, value]) => value.includes(`var(${token})`)));
  assert.ok(readsToken('--widget-token-pill-bg'), '.kbd still consumes the bg token');
  assert.ok(readsToken('--widget-token-pill-color'), '.kbd still consumes the color token');

  // The genuinely-orphaned border token is gone everywhere.
  const mentionsBorderToken = css.rules.some((rule) => rule.sheet === 'styles/foundation-widget-tokens.css'
    && rule.declarations.some(([prop, value]) => prop === '--widget-token-pill-border' || value.includes('--widget-token-pill-border')));
  assert.equal(mentionsBorderToken, false, 'unused border token removed');
});

test('the retired mode-chip CSS and its collapse guard stay gone (run-mode rail chip owns the surface)', () => {
  const inV2 = css.rules.filter((rule) => rule.sheet === V2.sheet);

  assert.equal(inV2.some((rule) => /\.composer-mode-chip\b/.test(rule.selector)), false);
  assert.equal(inV2.some((rule) => /:not\(:has\(\.composer-mode-chip\)\)/.test(rule.selector)), false);
  assert.equal(inV2.some((rule) => /\.composer-mode-chips\[data-composer-v2="on"\]/.test(rule.selector)), false);
  assert.ok(hasRule('.composer-mode-chips', V2), 'the meta row rule exists');
  assert.deepEqual(css.values('.composer-mode-chips', 'margin-bottom', V2), [], 'no bottom offset');
  assertDeclares(css, '.composer-mode-chips', { margin: 'var(--space-2) 0 0' }, V2); // a top margin and no bottom offset
  assert.equal(css.values('.composer-run-mode-hint', 'width', COMPOSER).includes('100%'), false);
});
