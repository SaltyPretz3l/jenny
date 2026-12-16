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

test('row 250: the shared disclosure chevron replaces the native marker only where a fold opts in', () => {
  const INV = 'renderer/inventory/inventory-disclosure.css';
  const css = loadCascade({ sheets: [INV, 'styles/settings-rows.css', 'styles/settings-control-tower.css'] });
  // One 16 px mask painted in currentColor, the Chats path at 1.5 stroke.
  const icon = css.values(':root', '--inv-disclosure-icon', { sheet: INV }).join('');
  assert.match(icon, /m6 4 4 4-4 4/);
  assert.match(icon, /stroke-width='1\.5'/);
  assert.match(icon, /stroke-linecap='round'/);
  assertDeclares(css, '.inv-disclosure-chevron', { width: '16px', height: '16px', 'background-color': 'currentColor', mask: /var\(--inv-disclosure-icon\)/ }, { sheet: INV });
  assertDeclares(css, '.inv-disclosure-chevron', { transition: /transform var\(--inv-disclosure-turn\)/ }, { sheet: INV, at: null });
  assert.deepEqual(css.values(':root', '--inv-disclosure-turn', { sheet: INV }), ['var(--motion-duration-press)']);
  assert.deepEqual(loadCascade({ sheets: ['styles/foundation.css'] }).values(':root', '--motion-duration-press'), ['120ms']);
  // Leading turns down; trailing turns down to up.
  assertDeclares(css, '.inv-disclosure[open] > summary::before', { transform: 'rotate(90deg)' }, { sheet: INV });
  assertDeclares(css, '.inv-disclosure--trailing[open] > summary::before', { transform: 'rotate(-90deg)' }, { sheet: INV });
  assertDeclares(css, '.inv-disclosure--trailing > summary::before', { transform: 'rotate(90deg)' }, { sheet: INV });
  assertDeclares(css, '.inv-disclosure:where(:dir(rtl)) > summary::before', { transform: 'scaleX(-1)' }, { sheet: INV });
  assertDeclares(css, 'details[open] > summary .inv-disclosure-chevron--trailing', { transform: 'rotate(-90deg)' }, { sheet: INV });
  // Instant with reduced motion; still visible in forced colors.
  assertDeclares(css, '.inv-disclosure-chevron', { transition: 'none' }, { sheet: INV, at: /prefers-reduced-motion/ });
  assertDeclares(css, '.inv-disclosure-chevron', { 'forced-color-adjust': 'none', 'background-color': 'currentColor' }, { sheet: INV, at: /forced-colors/ });
  // The native marker goes only on opted-in summaries: no global summary rule anywhere in the app.
  const app = loadCascade();
  const markerRules = app.rulesMatching((rule) => /details-marker|summary\b[^,]*$/.test(rule.selector) && rule.declarations.some(([prop, value]) => (prop === 'list-style' && value === 'none') || (prop === 'display' && value === 'none' && /details-marker/.test(rule.selector))));
  for (const rule of markerRules) {
    assert.doesNotMatch(rule.selector, /^(?:details\s*>\s*)?summary(?:::-webkit-details-marker)?$/, `global marker rule in ${rule.sheet}`);
  }
  // Settings Readiness opts in and keeps its count as separate text.
  assertDeclares(css, '.settings-fold-count', { 'margin-inline-start': 'var(--space-4)' });
});

test('row 250: the segmented width reserve and fill stay out of layouts that cannot host them', () => {
  // Team group tabs are flex options: the bold-width ::after would be laid out as a flex item there.
  assertDeclares(loadCascade({ sheets: ['styles/team-projects-settings.css'] }), '.team-group-tabs .inv-segmented-option::after', { display: 'none' });
  // The hosted browser page ships its own sheet without the fill's positioning: the fill must not take space.
  assertDeclares(loadCascade({ sheets: ['renderer/browser/styles.css'] }), '.inv-segmented-fill', { display: 'none' });
});

test('row 250: Settings buttons are the shared .btn; the legacy settings-primary/secondary/danger family is gone', () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  for (const id of ['appearanceResetButton', 'checkUpdatesButton']) {
    assert.match(html, new RegExp(`<button class="btn" id="${id}"`), id);
  }
  const css = loadCascade();
  assert.deepEqual(css.rulesMatching(/\.settings-(primary|secondary|danger)\b/).map((rule) => rule.selector), []);
});

test('row 250: the Team project page defines every Settings control token its rows read', () => {
  // Outside .settings-view an undefined token leaves a row's dropdown and segmented control with a white square
  // edge, no surface and a white dropdown list.
  const css = loadCascade();
  const used = new Set();
  for (const rule of css.rulesMatching(/\.settings-field--row/)) {
    for (const [, value] of rule.declarations) for (const m of value.matchAll(/var\((--settings-control-[a-z-]+)\)/g)) used.add(m[1]);
  }
  assert.ok(used.size >= 5, 'the control family reads its tokens');
  for (const token of used) assert.ok(css.values('.team-page', token).length > 0, `${token} on .team-page`);
});

test('row 250: the Team settings strip keeps the shared 8/6 px corners in both layouts', () => {
  const css = loadCascade({ sheets: ['styles/team-projects-settings.css'] });
  for (const selector of ['.team-group-tabs.inv-segmented', '.team-group-tabs .inv-segmented-option']) {
    assert.deepEqual(css.values(selector, 'border-radius'), [], selector);
  }
});

test('row 250 (owner 2026-12-15): the Runs list selected row is the shared current row', () => {
  const css = loadCascade();
  assertDeclares(css, '.runs-row.is-selected', { background: 'var(--rail-current-bg)' });
  assert.deepEqual(css.rulesMatching(/./).filter((rule) => rule.declarations.some(([, value]) => value.includes('--session-row-selected-bg'))).map((rule) => rule.selector), []);
});
