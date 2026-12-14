'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { SHEET_ORDER, rankOf } = require('../renderer/shared/stylesheet-manifest');
const { loadCascade } = require('./helpers/css-cascade');

test('Diagnostics uses the three canonical stylesheets and adaptive product tokens', () => {
  const sheets = ['styles/diagnostics-page.css', 'styles/diagnostics-activity.css', 'styles/diagnostics-performance.css'];
  // The point is these three sheets' own vocabulary, so their rules are asked for by sheet.
  const cascade = loadCascade();
  const rules = cascade.rules.filter((rule) => sheets.includes(rule.sheet));
  assert.ok(rules.length > 0, 'the Diagnostics sheets have rules');
  const text = rules.flatMap((rule) => [rule.selector, ...rule.at, ...rule.declarations.map(([prop, value]) => `${prop}: ${value}`)]).join('\n');
  const [page, activity, performance] = sheets.map((href) => rankOf(href)); // the cascade order (row 236 W1.1)
  assert.ok(page >= 0);
  assert.ok(page < activity);
  assert.ok(activity < performance);
  assert.equal(SHEET_ORDER.some((href) => /logs-page|settings-observability|diagnostics-health/.test(href)), false);
  assert.doesNotMatch(text, /#[0-9a-f]{3,8}\b/i);
  assert.doesNotMatch(text, /var\(--font-mono\)/);
  assert.doesNotMatch(text, /backdrop-filter|font-family:\s*var\(--font-family-emotive\)/);
  assert.match(text, /var\(--border-subtle\)/);
  assert.ok(rules.some((rule) => rule.at.some((condition) => condition.includes('prefers-reduced-motion'))));
  assert.ok(rules.some((rule) => rule.at.some((condition) => /forced-colors:\s*active/.test(condition))));
  // The calm-icon law: no side accent bars, and layout keys off renderer data attributes, not :has().
  assert.equal(rules.some((rule) => rule.declarations.some(([prop, value]) => /^border-(?:left|inline-start)(?:-width|-color)?$/.test(prop) && /^(?:[2-9]|1\d)px/.test(value))), false);
  assert.equal(rules.some((rule) => rule.selectors.some((selector) => selector.includes(':has(')) || rule.at.some((condition) => condition.includes(':has('))), false);
  assert.equal(rules.some((rule) => rule.declarations.some(([, , important]) => important)), false);
});
