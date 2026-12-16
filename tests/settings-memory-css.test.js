'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

const root = path.resolve(__dirname, '..');

test('Memory Settings styles use flat hairline rows and load after the shared settings layers', () => {
  // The Memory sheet is parsed on its own (the check is about this sheet's rules); the import order is read
  // from its container, styles/settings.css.
  const imports = fs.readFileSync(path.join(root, 'styles', 'settings.css'), 'utf8').trim().split(/\r?\n/);
  const css = loadCascade({ sheets: ['styles/settings-memory.css'] });

  // Memory loads after every shared settings layer; only per-section sheets
  // (Projects v2, 2026-09-20) may follow it. Permissions' file access (row 252) loads with the Settings group instead.
  const memoryIndex = imports.indexOf('@import url("./settings-memory.css");');
  assert.ok(memoryIndex > imports.indexOf('@import url("./settings-affordances.css");'));
  assert.deepEqual(imports.slice(memoryIndex + 1),
    ['@import url("./settings-projects.css");']);
  const baseRecord = css.rulesFor('.memory-record', { at: null });
  assert.ok(baseRecord.length > 0);
  const baseProps = baseRecord.flatMap((rule) => rule.declarations.map(([prop]) => prop));
  assert.deepEqual(baseProps.filter((prop) => /^(?:border(?:-radius)?|background(?:-color)?)$/.test(prop)), []);
  assertDeclares(css, '.memory-record + .memory-record', { 'border-top': /./ });
  // Text takes the row; the always-on switch and the ⋯ menu never wrap apart.
  assertDeclares(css, '.memory-record', { 'grid-template-columns': 'minmax(0, 1fr) auto' }, { at: null });
  assertDeclares(css, '.memory-record-main', { 'min-width': '0' });
  assertDeclares(css, '.memory-record-side', { 'white-space': 'nowrap' });
  // The pending proposals are the one tinted block, from a token.
  assertDeclares(css, '.memory-pending', { background: 'var(--accent-a-12)' });
  const hexValues = css.rules.flatMap((rule) => rule.declarations.map(([, value]) => value)).filter((value) => /#[0-9a-fA-F]{3,8}\b/.test(value));
  assert.deepEqual(hexValues, [], 'colors come from tokens');
  assert.ok(css.rulesFor('.memory-scope-tab:focus-visible').length > 0);
  for (const at of ['(max-width: 760px)', '(prefers-reduced-motion: reduce)', '(forced-colors: active)']) {
    assert.ok(css.rulesMatching(() => true, { at }).length > 0, `a rule inside @media ${at}`);
  }
});
