'use strict';

// Cascade contracts the gate run caught by eye. jsdom computes no cascade, so
// these read the parsed stylesheet and compare specificity and source order.

const test = require('node:test');
const assert = require('node:assert/strict');

const manifest = require('../renderer/shared/stylesheet-manifest');
const boardManifest = require('../renderer/shell/renderer-board-script-manifest');
const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

const css = loadCascade();
// The Board page's own sheets are linked when its tab first opens, after every sheet of the app cascade.
const boardCss = loadCascade({ sheets: [...manifest.SHEET_ORDER, ...boardManifest.styles] });

// Every selector of every top-level rule, one entry each, in cascade order: `value(prop)` is the last value the rule gives it.
const flatten = (cascade) => cascade.rules.filter((rule) => rule.at.length === 0).flatMap((rule) => rule.selectors.map((selector) => ({
  selector,
  order: rule.order,
  value: (prop) => rule.declarations.filter(([name]) => name === prop).map(([, value]) => value).pop() || '',
})));
const topLevel = flatten(css);
const topRule = (selector, entries = topLevel) => entries.find((entry) => entry.selector === selector);

// [ids, classes + attributes + pseudo-classes, types + pseudo-elements] for the
// simple selectors these files use (no :is/:not/:where arguments).
function specificity(selector) {
  const ids = (selector.match(/#[\w-]+/g) || []).length;
  const pseudoElements = (selector.match(/::[\w-]+/g) || []).length;
  const classes = (selector.match(/\.[\w-]+/g) || []).length
    + (selector.match(/\[[^\]]+\]/g) || []).length
    + (selector.replace(/::[\w-]+/g, '').match(/:[\w-]+/g) || []).length;
  const types = (selector.replace(/\[[^\]]+\]/g, '').match(/(^|[\s>+~])[a-z][\w-]*/gi) || []).length;
  return [ids, classes, types + pseudoElements];
}

function beats(winner, loser) {
  const a = specificity(winner.selector);
  const b = specificity(loser.selector);
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] > b[index];
  }
  return winner.order > loser.order;
}

// OL-1 F3 / F21: `.btn` sets a display, which beats the UA `[hidden]` rule, so a
// `.btn` toggled with `hidden` kept its box (Home "Show all" with 3 items).
test('a hidden .btn loses its box against every .btn display rule', () => {
  const hiddenRule = topRule('.btn[hidden]');
  assert.ok(hiddenRule, 'the cascade declares .btn[hidden]');
  assert.equal(hiddenRule.value('display'), 'none');
  const displayRules = topLevel.filter((rule) => rule !== hiddenRule
    && /^\.btn\b/.test(rule.selector) && !/\s/.test(rule.selector)
    && rule.value('display') && rule.value('display') !== 'none');
  assert.ok(displayRules.some((rule) => rule.selector === '.btn'), 'the scan sees the base .btn display');
  for (const rule of displayRules) {
    assert.ok(beats(hiddenRule, rule), `.btn[hidden] must beat ${rule.selector}`);
  }
});

// TV-5 / F12: the checked radio row's check mark lost to the radio column rule.
test('the checked radio row check mark beats the empty radio column', () => {
  const column = topRule('.inv-context-menu-item[role="menuitemradio"]::before');
  const checked = topLevel.filter((rule) => /inv-context-menu-item--checked\[role="menuitemradio"\]/.test(rule.selector)
    && /::before$/.test(rule.selector) && rule.value('content'));
  assert.ok(column, 'the radio column rule exists');
  assert.equal(checked.length, 1);
  assert.equal(checked[0].value('content'), '"\\2713"', 'the check mark, written as a CSS escape');
  assert.ok(beats(checked[0], column), `${checked[0].selector} must beat ${column.selector}`);
});

// Row 156 (replaces the F8 floating-pill offset contract): the find field lives
// in the session bar. chat-search-v2.css loads before chat-session-bar.css, so
// its placement rules must outrank the bar's `> *` order rule and its title
// rule by specificity, not by source order.
test('the find field outranks the session bar rules it overrides', () => {
  const PREFIX = '.chat-view > .chat-pane:not(.ide-chat-dock-body) > .chat-timeline-utility-cluster';
  const pick = (selector) => {
    const rule = topRule(selector);
    assert.ok(rule, `${selector} exists`);
    return rule;
  };
  const anyChild = pick(`${PREFIX} > *`);
  const field = pick(`${PREFIX} > .chat-find`);
  const toggle = pick(`${PREFIX} > .chat-find-toggle`);
  assert.equal(field.value('order'), '1', 'the field sits right after the pane tabs');
  assert.equal(toggle.value('order'), '50', 'the toggle sits after the bar buttons (40)');
  const strictlyBeats = (winner, loser) => {
    const a = specificity(winner.selector);
    const b = specificity(loser.selector);
    for (let index = 0; index < 3; index += 1) {
      if (a[index] !== b[index]) return a[index] > b[index];
    }
    return false;
  };
  assert.ok(strictlyBeats(field, anyChild), 'the field order beats the bar’s order 80');
  assert.ok(strictlyBeats(toggle, anyChild), 'the toggle order beats the bar’s order 80');
  assert.equal(topLevel.some((rule) => /chat-search-overlay-host/.test(rule.selector)), false, 'no floating host remains');
});

// Gate sitting 2026-11-14 (G9): at a 700 px window the open find field was 4 px wide (one letter of the query
// showed): the counter and buttons took the find group's room while the branch control kept its own. Open, the
// group keeps a floor, so the field holds about ten characters, and in a compact bar the diff control steps aside.
test('open, the find group keeps a floor for the field', () => {
  const PREFIX = '.chat-view > .chat-pane:not(.ide-chat-dock-body) > .chat-timeline-utility-cluster';
  assertDeclares(css, `${PREFIX}[data-find-open] > .chat-find`, { 'min-inline-size': 'min(18rem, 70%)' }, { at: null });
  // Its numbers never truncate, so a squeezed diff control spilled over the find toggle: compact, it steps aside.
  assert.ok(topRule(`${PREFIX} > .session-bar-diff`), 'the diff placement rule exists');
  assertDeclares(css, `${PREFIX}[data-find-open][data-session-bar-compact] > .session-bar-diff`, { display: 'none' }, { at: null });
});

// Gate sitting 2026-11-14 (M1): at a 1024 px window the explorer column is about 220 px wide and the Files filter's
// text field was about 30 px (two letters of "menu"). The shared search bar hides its glyph and case/word toggles
// under `@container (max-width: 300px)`, but the explorer filter was no container, so nothing stepped aside.
test('the explorer filter is a container so the shared bar sheds its toggles, and its field keeps a floor', () => {
  assertDeclares(css, '.ide-tree-filter', { 'container-type': 'inline-size' }, { at: null });
  assertDeclares(css, '.ide-tree-filter .chat-search-bar-input', { 'min-inline-size': '5rem' }, { at: null });
  const narrow = css.rulesFor('.chat-search-bar-toggles', { at: '@container (max-width: 300px)' }).filter((rule) => rule.declarations.some(([prop, value]) => prop === 'display' && value === 'none'));
  assert.ok(narrow.length > 0, 'the shared bar has a narrow-container rule that hides the case and word toggles');
  const hidden = new Set(narrow.flatMap((rule) => rule.selectors));
  assert.ok(hidden.has('.chat-search-bar-toggles'), 'the case and word toggles step aside in a narrow container');
  // Live re-check: the narrow rule sat above the base `display: inline-flex` rule with the same specificity, so it never won.
  const bases = css.rules.filter((rule) => rule.at.length === 0 && rule.declarations.some(([prop]) => prop === 'display') && rule.selectors.some((selector) => hidden.has(selector)));
  assert.ok(bases.length > 0, 'the base display rules the narrow rule overrides exist');
  for (const rule of narrow) {
    assert.ok(rule.order > Math.max(...bases.map((base) => base.order)), 'the narrow rule comes after the base display rules it overrides');
  }
});

// Gate sitting 2026-11-14 (M3): the empty-board hint stayed drawn through a proposal's ghost cards. The proposals
// view marks the canvas column while a ghost is drawn (tested in renderer-board-proposals-view.test.js); this is
// the rule that reads the mark, and it must outrank the hint's own `display: grid`.
test('the empty-board hint hides while the canvas column is marked as ghosting', () => {
  const board = flatten(boardCss);
  const hint = topRule('.board-empty-hint', board);
  const hide = topRule('.board-centre[data-board-ghosting] > .board-empty-hint', board);
  assert.ok(hint && hide, 'both rules exist');
  assert.equal(hint.value('display'), 'grid');
  assert.equal(hide.value('display'), 'none');
  const [, hideClasses] = specificity(hide.selector);
  const [, hintClasses] = specificity(hint.selector);
  assert.ok(hideClasses > hintClasses, 'the hide rule outranks the hint by specificity, not source order');
});
