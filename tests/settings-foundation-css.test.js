'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { ROOT, assertDeclares, loadCascade } = require('./helpers/css-cascade');

// The settings barrel; loadCascade({ sheets: [BARREL] }).sheets lists its sheets in the order they load, each preceded by what it imports.
const BARREL = 'styles/settings.css';
const FOUNDATION = 'styles/settings-foundation.css';
const GRID = 'styles/settings-grid.css';

// Every selector, property, value and at-rule block that one sheet itself writes, as lines of text.
function sheetText(cascade, sheet) {
  return [
    ...cascade.rules.filter((rule) => rule.sheet === sheet).flatMap((rule) => [rule.selector, ...rule.declarations.map(([prop, value]) => `${prop}: ${value}`)]),
    ...['@keyframes', '@font-face', '@property'].flatMap((name) => cascade.atBlocks(name)).filter((block) => block.sheet === sheet).map((block) => `${block.prelude} ${block.body}`),
  ].join('\n');
}

test('settings barrel imports the foundation sheet exactly once, first in the barrel', () => {
  // source-text: the parsed cascade lists a sheet once however often it is imported, so a repeated @import shows only in the barrel's own text.
  const barrelText = fs.readFileSync(path.join(ROOT, 'styles/settings.css'), 'utf8');
  assert.equal(barrelText.match(/@import\s+url\("\.\/settings-foundation\.css"\)/g)?.length, 1, 'foundation sheet imported exactly once');
  const { sheets } = loadCascade({ sheets: [BARREL] });
  assert.equal(
    sheets[0],
    FOUNDATION,
    'foundation (including .settings-layout) loads first so section sheets can override it'
  );
});

test('foundation sheet defines the shared Phase 0 primitives', () => {
  const css = loadCascade({ sheets: [FOUNDATION] });
  for (const selector of [
    '.settings-group',
    '.settings-group-heading',
    '.settings-group-copy',
    '.settings-group--flush',
    '.settings-subsection',
  ]) {
    assert.ok(css.rulesMatching(new RegExp(`\\${selector}\\b`), { sheet: FOUNDATION }).length > 0, `missing ${selector}`);
  }
  assert.ok(css.rulesFor('.settings-badge[data-state="live"]', { sheet: FOUNDATION }).length > 0, 'badge live tone defined');
  assert.ok(css.rulesMatching(/data-badge-state="loading"/, { sheet: FOUNDATION }).length > 0, 'badge loading->live convention defined');
});

test('foundation primitives stay flat (calm de-vibe: no gradients)', () => {
  const css = loadCascade({ sheets: [FOUNDATION] });
  assert.doesNotMatch(sheetText(css, FOUNDATION), /linear-gradient|radial-gradient/, 'foundation primitives stay flat (no gradients)');
});

test('settings-grid sheet defines the 2026-07 redesign primitives and stays flat', () => {
  const { sheets } = loadCascade({ sheets: [BARREL] });
  assert.ok(sheets.includes(GRID), 'grid sheet is in the barrel');
  assert.ok(
    sheets.indexOf(GRID) > sheets.indexOf('styles/settings-controls.css'),
    'grid sheet loads after the section sheets so its overrides win'
  );

  const css = loadCascade({ sheets: [GRID] });
  const own = { sheet: GRID };
  assertDeclares(css, '.settings-toggle-list .inv-toggle', { 'flex-direction': 'row-reverse' }, own);
  for (const selector of [
    '.settings-toggle-list .inv-toggle-description',
    '.settings-field-row',
    '.settings-field-description',
    '.settings-primary',
  ]) {
    assert.ok(css.rulesMatching((rule) => rule.selector.includes(selector), own).length > 0, `missing ${selector}`);
  }
  assert.doesNotMatch(sheetText(css, GRID), /linear-gradient|radial-gradient/, 'grid primitives stay flat (no gradients)');

  // 2026-07 open-sections polish: groups are typographic units, not boxes —
  // kicker heading over a hairline rule — and row labels ride the bumped
  // type step so settings read at a glance.
  assertDeclares(css, '.settings-card .settings-group', { background: 'none' }, own); // groups carry no box surface (open sections)
  assert.equal(
    css.declares('.settings-card .settings-group-heading', 'text-transform', 'uppercase', own),
    false,
    'group headings are sentence case (type scale 2026-09-28)'
  );
  // toggle row labels use the body role
  assertDeclares(css, '.settings-toggle-list .inv-toggle-label', { 'font-size': 'var(--font-size-body)' }, own);
});
