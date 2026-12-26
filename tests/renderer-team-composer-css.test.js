'use strict';

// new-test-file: a new surface (styles/team-composer.css, the owner-approved composer look D1 A / D2 A / D3 A, and the Team log scrollbar S1);
// the composer's other suites are at their line caps. Asserts on the parsed cascade, never on source text.

const test = require('node:test');
const assert = require('node:assert/strict');
const manifest = require('../renderer/shared/stylesheet-manifest');
const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

const css = loadCascade();
const SHEET = 'styles/team-composer.css';
const sheetOf = { sheet: SHEET };
const container = (width) => ({ at: new RegExp('@container teambar \\(max-width: ' + width + 'px\\)') });

test('the sheet is in the lazy Team group, right after the tools sheet, so it loads before the core sheets', () => {
  const team = manifest.groupSheets('team');
  assert.equal(team.indexOf(SHEET), team.indexOf('styles/team-projects-tools-files.css') + 1);
  assert.equal(manifest.CASCADE.find((entry) => entry.href === SHEET).slot, 'before-core');
});

test('D1 A: an elevated 18px surface with a hover edge and a focus ring, a hairline toolbar and a taller entry', () => {
  assertDeclares(css, '.team-composer', { '--team-ctl-h': '30px', 'border-radius': '18px', background: /--surface-composer-inner/, 'box-shadow': /--shadow-elevation-2/ }, sheetOf);
  assertDeclares(css, '.team-composer.team-composer--closed', { 'border-radius': '0', 'box-shadow': 'none' }, sheetOf);
  assertDeclares(css, '.team-composer:hover', { 'border-color': /--widget-input-focus-border/ }, sheetOf);
  assertDeclares(css, '.team-composer:focus-within', { 'border-color': 'var(--border-focus)', 'box-shadow': '0 0 0 3px var(--accent-a-20)' }, sheetOf);
  assertDeclares(css, '.team-composer .team-composer__bar', { 'border-block-start': /^1px solid/, 'padding-inline': '10px' }, sheetOf);
  assertDeclares(css, '.team-conv--channel:not([data-board="true"]) .team-composer__input', { 'min-block-size': '48px', 'font-size': 'var(--font-size-prose)' }, sheetOf);
  assertDeclares(css, '.team-main--chat .team-composer__input', { 'min-block-size': '46px' }, sheetOf);
});

test('D1 A: threads and the Board column keep a compact 12px box', () => {
  assertDeclares(css, '.team-thread .team-composer', { 'border-radius': '12px' }, sheetOf);
  assertDeclares(css, '.team-conv--channel[data-board="true"] .team-composer', { 'border-radius': '12px' }, sheetOf);
});

test('D1 A: the footer wraps, never truncates its rule, and the standing line aligns to the start', () => {
  assertDeclares(css, '.team-composer__meta-foot', { display: 'flex', 'flex-wrap': 'wrap', 'justify-content': 'space-between' }, sheetOf);
  assertDeclares(css, '.team-composer__meta-foot .team-conv__standing', { 'text-align': 'start' }, sheetOf);
  assertDeclares(css, '.team-composer__meta-foot .team-composer__foot-rule', { 'white-space': 'normal', 'text-overflow': 'clip', margin: '0' }, sheetOf);
  const nowrap = css.rulesFor('.team-composer__hint').flatMap((rule) => rule.declarations).filter(([prop, value]) => prop === 'white-space' && value === 'nowrap');
  assert.equal(nowrap.length, 0, 'no rule keeps the hint on one line');
});

test('D2 A: the groups, the divider, and the idle chips; the eager 720px wrap is gone', () => {
  assertDeclares(css, '.team-composer__sep', { 'inline-size': '1px', 'block-size': '16px', background: 'var(--line)' }, sheetOf);
  assertDeclares(css, '.team-composer__right-group', { 'margin-inline-start': 'auto' }, sheetOf);
  assertDeclares(css, '.team-composer__bar .team-conv-ctl .inv-chip[data-chip-idle="true"]', { background: 'transparent', 'border-color': 'transparent' }, sheetOf);
  const eager = css.rulesFor('.team-conv--channel .team-conv__box .team-composer__bar', { at: /max-width: 720px/ });
  assert.equal(eager.length, 0, 'the 720px wrap rule is removed');
  assertDeclares(css, '.team-conv-ctl--plan .composer-plan-chip[data-chip-idle="true"] .inv-chip-label', { display: 'none' }, container(660));
  assertDeclares(css, '.team-conv-ctl--board .team-board-chip[data-chip-idle="true"] .inv-chip-label', { display: 'none' }, container(660));
  assertDeclares(css, '.team-conv-ctl--model .composer-model-pill .inv-chip-label', { 'max-inline-size': '12ch' }, container(660));
  assertDeclares(css, '.team-composer__right-group', { flex: '1 1 0' }, container(540));
  assert.equal(css.rulesFor('.team-composer .team-composer__bar', { at: /max-width: 540px/ }).length, 0, 'the bar never wraps Send onto its own row');
  assertDeclares(css, '.team-conv-ctl--model .composer-model-pill .inv-chip-label', { 'max-inline-size': '16ch' }, container(540));
  assertDeclares(css, '.team-board-chip .inv-chip-label', { 'max-inline-size': '22ch', 'text-overflow': 'ellipsis' }, sheetOf);
});

test('D2 A: the 380px Tools collapse is kept and clears chip inline padding so the icon is not clipped', () => {
  assertDeclares(css, '.team-conv-ctl--tools .composer-tools-chip', { padding: '0' }, container(380));
  assertDeclares(css, '.team-composer__bar .team-conv-ctl--tools .inv-chip.composer-tools-chip', { 'padding-inline': '0' }, { sheet: SHEET, ...container(380) });
  assertDeclares(css, '.team-conv-ctl .composer-tool-row:has(button[role="switch"]:disabled)', { cursor: 'default' }, sheetOf);
});

test('D3 A: one 30px control height, a quiet model pill, a tinted Ask Jenny, a solid primary and the asking cue', () => {
  assertDeclares(css, '.team-composer__bar .team-icon-btn', { 'block-size': 'var(--team-ctl-h)' }, sheetOf);
  assertDeclares(css, '.team-composer__bar .team-conv-ctl .inv-chip', { 'block-size': 'var(--team-ctl-h)' }, sheetOf);
  assertDeclares(css, '.team-composer__bar .btn--sm', { '--btn-min-height': 'var(--team-ctl-h)' }, sheetOf);
  assertDeclares(css, '.team-composer__bar .team-conv-ctl .inv-chip.composer-model-pill', { background: 'transparent', 'border-color': 'transparent' }, sheetOf);
  assertDeclares(css, '.team-composer__bar .team-ask-btn', { '--btn-bg': /var\(--accent\) 14%/, '--btn-hover-border': 'var(--accent)' }, sheetOf);
  assertDeclares(css, '.team-ask-btn__icon svg', { 'inline-size': '13px', 'block-size': '13px' }, sheetOf);
  assertDeclares(css, '.team-composer.team-composer--asking', { 'border-color': /var\(--accent\) 56%/ }, sheetOf);
  assertDeclares(css, '.team-composer[data-asking-jenny="true"]', { 'border-color': /var\(--accent\) 56%/ }, sheetOf);
});

test('the box does not animate for a member who asked for less motion', () => {
  assertDeclares(css, '.team-composer', { transition: 'none' }, { sheet: SHEET, at: /prefers-reduced-motion: reduce/ });
});

test('X4: a blocked tool reason wraps in full', () => {
  assertDeclares(css, '.team-conv-ctl .composer-tool-sub', { 'white-space': 'normal', overflow: 'visible', 'text-overflow': 'clip' }, sheetOf);
});

test('X6: the model picker rises above the box by the distance the script measured', () => {
  assertDeclares(css, '.team-conv-ctl--model .composer-model-popover', { bottom: /var\(--team-model-lift, 0px\)/ }, sheetOf);
});

test('S1: the Team log scrolls with the personal chat scrollbar (row 255: the shared slim one) in a stable gutter', () => {
  const log = '.team-scroll';
  assertDeclares(css, log, { 'scrollbar-gutter': 'stable both-edges' });
  const slim = { sheet: 'renderer/inventory/inventory.css' };
  for (const pseudo of ['::-webkit-scrollbar', '::-webkit-scrollbar-thumb', '::-webkit-scrollbar-thumb:hover']) {
    const rules = css.rulesMatching(new RegExp(pseudo.replace(/[:.-]/g, '\\$&') + '$'), slim);
    assert.ok(rules.some((rule) => /[(,]\s*\.team-scroll\s*[,)]/.test(rule.selector)) && rules.some((rule) => /[(,]\s*\.chat-thread-scroll\s*[,)]/.test(rule.selector)),
      `the Team log and the personal chat share the ${pseudo} rule`);
  }
  const own = css.rulesFor(log).filter((rule) => rule.sheet !== slim.sheet).flatMap((rule) => rule.declarations)
    .filter(([prop]) => prop === 'scrollbar-width' || prop === 'scrollbar-color');
  assert.deepEqual(own, [], 'the log sets no scrollbar width or colour of its own (either one switches the slim thumb off), and never hides it');
});
