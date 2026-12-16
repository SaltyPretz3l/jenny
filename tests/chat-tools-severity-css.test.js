const assert = require('node:assert/strict');
const test = require('node:test');

const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

const MACHINERY = { sheet: 'styles/chat-machinery.css' };

// True when some rule for `selector` has a declaration whose value reads `token`.
const usesToken = (css, selector, token, options) => css.rulesFor(selector, options)
  .some((rule) => rule.declarations.some(([, value]) => value.includes(token)));

test('tool block v2 + machinery stylesheets stay registered in styles.css (machinery last)', () => {
  // The cascade order is the boot import order of styles.css.
  const imports = loadCascade().sheets;
  assert.ok(imports.includes('styles/chat-tool-block-v2.css'));
  assert.ok(imports.includes('styles/chat-machinery.css'));
  // The machinery grammar must import AFTER the structural tool stylesheets so
  // its equal-specificity declarations win the cascade.
  assert.ok(
    imports.indexOf('styles/chat-machinery.css') > imports.indexOf('styles/chat-tool-block-v2.css'),
    'chat-machinery.css must import after chat-tool-block-v2.css'
  );
  assert.ok(
    imports.indexOf('styles/chat-machinery.css') > imports.indexOf('styles/chat-tools.css'),
    'chat-machinery.css must import after chat-tools.css'
  );
});

test('the Thinking view step sheet narrows the machinery grammar from after it', () => {
  const css = loadCascade();
  const imports = css.sheets;
  assert.ok(
    imports.indexOf('styles/chat-thinking-steps.css') > imports.indexOf('styles/chat-machinery.css'),
    'chat-thinking-steps.css must import after chat-machinery.css'
  );
  const steps = { sheet: 'styles/chat-thinking-steps.css' };
  const step = '.chat-timeline[data-transcript-view="thinking"] .turn-row-list .tool-call-row--minimal';
  // The toggle spans every column as a subgrid, so the whole row stays one button.
  assertDeclares(css, `${step} .tool-call-row-toggle`, { 'grid-column': '1 / -1', 'grid-template-columns': 'subgrid' }, steps);
  // Percent caps from the flex grammar would clip inside content-sized tracks.
  assertDeclares(css, `${step} .tool-call-row-summary`, { 'max-width': 'none' }, steps);
  assertDeclares(css, `${step} .tool-path-chip`, { 'max-width': '100%' }, steps);
  // A settled step's time hides by opacity (still read aloud) and returns on hover or focus.
  assertDeclares(css, `${step}:not([data-tool-status="running"], [data-tool-status="executing"]) .tool-result-duration`, { opacity: '0' }, steps);
  assertDeclares(css, `${step} .tool-call-row-header:is(:hover, :focus-within) .tool-result-duration`, { opacity: '1' }, steps);
});

test('tool row severity accents live in the machinery grammar, sourced from --tl-status-*', () => {
  // Quiet-timeline overhaul: severity/status accent mapping moved from
  // chat-tool-block-v2.css into chat-machinery.css and derives exclusively
  // from the shared --tl-status-* aliases.
  const css = loadCascade();

  assert.ok(usesToken(css, '.tool-call-row[data-tool-severity="danger"]', 'var(--tl-status-error)', MACHINERY));
  assert.ok(css.rulesFor('.tool-call-row[data-tool-severity="caution"]', MACHINERY).length > 0);
  assert.ok(usesToken(css, '.tool-call-row[data-tool-severity="calm"]', 'var(--tl-status-muted)', MACHINERY));
  assert.ok(css.rulesFor('.tool-result-row[data-tool-severity="danger"]', MACHINERY).length > 0);
  assert.ok(usesToken(css, '.tool-call-row[data-tool-severity="caution"]', 'var(--tl-status-warn)', MACHINERY));

  // Unified headers use the same status-label class in both row families.
  assertDeclares(css, '[data-tool-severity="danger"] .tool-call-status-label', { color: 'var(--tl-status-error)' }, MACHINERY);
  assertDeclares(css, '[data-tool-severity="caution"] .tool-call-status-label', { color: 'var(--tl-status-warn)' }, MACHINERY);
});

test('v2 tool rows no longer enumerate terminal statuses per selector', () => {
  const css = loadCascade();
  for (const sheet of ['styles/chat-tool-block-v2.css', 'styles/chat-machinery.css']) {
    assert.ok(css.rules.some((rule) => rule.sheet === sheet), `${sheet} has rules`);
    for (const status of ['denied', 'timed_out', 'cancelled', 'interrupted', 'abandoned']) {
      assert.deepEqual(
        css.rulesMatching((rule) => rule.selectors.some((selector) => selector.includes(`.tool-call-row[data-tool-status="${status}"]`)), { sheet })
          .map((rule) => rule.selector),
        [],
        `${sheet} should map terminal severity via data-tool-severity, not per-status selectors`
      );
    }
  }
});

test('minimal-row path chips shrink and truncate without displacing status metadata', () => {
  // Content-sized with a cap: a 50% basis reserved half the header for a
  // short path and parked the status cluster mid-row. It shrinks ahead of
  // the toggle so a narrow row ellipsizes the path before the tool name.
  assertDeclares(loadCascade(), '.tool-call-row--minimal .tool-path-chip', {
    flex: '0 4 auto',
    'max-width': '40%',
    'min-width': '0',
    overflow: 'hidden',
    'text-overflow': 'ellipsis',
    'white-space': 'nowrap',
  }, MACHINERY);
});

test('minimal tool rows use the shared trailing disclosure and rotate it in place', () => {
  const css = loadCascade();
  assertDeclares(css, '.tool-call-disclosure', { color: 'var(--text-muted)' }, MACHINERY);
  assert.equal(css.values('.tool-call-disclosure', 'transform', MACHINERY).length, 0, 'the closed turn and the border-drawn caret come from the shared chevron');
  assertDeclares(css, '.tool-call-row--minimal .tool-call-row-toggle[aria-expanded="true"] .tool-call-disclosure', { transform: 'rotate(-90deg)' }, MACHINERY);
  assert.deepEqual(
    css.rulesMatching((rule) => /tool-call-caret/.test(rule.selector) || rule.declarations.some(([prop, value]) => /tool-call-caret/.test(`${prop} ${value}`)), MACHINERY)
      .map((rule) => rule.selector),
    []
  );
});
