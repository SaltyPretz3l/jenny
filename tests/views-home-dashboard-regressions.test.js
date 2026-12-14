const assert = require('node:assert/strict');
const test = require('node:test');

const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

test('rail Scratchpad reset outranks the later general resize rule', () => {
  const css = loadCascade();
  const resetSelector = '.home-dashboard-rail .dashboard-scratchpad .inv-text-field-control';
  const generalSelector = '.dashboard-scratchpad .inv-text-field-control';

  assertDeclares(css, resetSelector, { resize: 'none' });
  assertDeclares(css, generalSelector, { resize: 'vertical' });
  const [reset] = css.rulesFor(resetSelector);
  const [general] = css.rulesFor(generalSelector);
  assert.ok(reset.order < general.order, 'fixture keeps the later competing rule');
  assert.ok(
    (resetSelector.match(/\./g) || []).length > (generalSelector.match(/\./g) || []).length,
    'the earlier reset needs greater class specificity than the later rule'
  );
});
