/* The session bar's stylesheet (row 115): layout, fixed order and logical properties. Split from
   renderer-session-bar.test.js, which covers the module's behavior. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

const ROOT = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

const BAR = { sheet: 'styles/chat-session-bar.css' };
const css = loadCascade({ sheets: [BAR.sheet, 'styles/foundation.css', 'styles/chat-panes.css', 'styles/chat-session-rail.css', 'styles/context-panel.css'] });
const barRules = css.rules.filter((rule) => rule.sheet === BAR.sheet);

// The rules of the bar sheet that have a selector ending in `tail`.
const endingIn = (tail) => css.rulesMatching((rule) => rule.selectors.some((selector) => selector.endsWith(tail)), BAR);
// The value the rules give a property, or undefined.
const valueIn = (rules, prop) => rules.flatMap((rule) => rule.declarations).find(([name]) => name === prop)?.[1];
// Every selector, property and value one sheet writes, as lines of text.
const textOf = (sheet) => css.rules.filter((rule) => rule.sheet === sheet)
  .flatMap((rule) => [rule.selector, ...rule.declarations.map(([prop, value]) => `${prop}: ${value}`)]).join('\n');

test('the bar stylesheet is imported right after the rail stylesheet', () => {
  const imports = require('../renderer/shared/stylesheet-manifest').SHEET_ORDER.map((href) => `@import url("./${href}");`).join('\n').split('\n'); // the cascade order (row 236 W1.1)
  // The rail's worktree menu sheet (row 237) and the checklist sheet (2026-12-14 spec) sit between the two; nothing else may.
  const rail = imports.findIndex((line) => line.includes('chat-session-rail.css"'));
  const after = imports.slice(rail + 1).filter((line) => !line.includes('chat-session-rail-worktrees.css') && !line.includes('chat-session-rail-checklist.css'));
  assert.ok(rail >= 0 && after[0].includes('chat-session-bar.css'));
});

test('one pane: a 36px row spanning every column, buttons clickable, stage offset by the bar', () => {
  assertDeclares(css, '.chat-view', { '--session-bar-h': '36px' }, BAR);
  assertDeclares(css, '.chat-view > .chat-pane:not(.ide-chat-dock-body) > .chat-timeline-utility-cluster', {
    'grid-column': '1 / -1',
    'grid-row': '1',
    'justify-self': 'stretch',
    display: 'flex',
    'flex-direction': 'row',
    'block-size': 'var(--session-bar-h)',
    margin: '0',
    'pointer-events': 'none',
    'padding-inline': 'var(--space-8) var(--space-6)',
  }, BAR);
  // buttons keep pointer-events auto
  assert.ok(endingIn(' > *').some((rule) => valueIn([rule], 'order') === '80' && valueIn([rule], 'pointer-events') === 'auto'), 'buttons keep pointer-events auto');
  const offset = css.rulesMatching((rule) => rule.selectors.some((selector) => selector.startsWith('.chat-view:not([data-pane-count="2"]) > :is(')) && valueIn([rule], 'margin-block-start') === 'var(--session-bar-h)', BAR);
  assert.ok(offset.length > 0, 'the offset rule exists');
  for (const name of ['.hero-stage', '.chat-thread-stage']) assert.ok(offset[0].selector.includes(name), `${name} starts below the bar`);
});

test('fixed visual order by CSS order, independent of mount order', () => {
  const orderOf = (selectorEnd) => {
    const order = valueIn(endingIn(`> ${selectorEnd}`), 'order');
    assert.ok(order, selectorEnd);
    return Number(order);
  };
  assert.equal(orderOf('[data-chat-node="artifactSplitViewToggle"]'), 20);
  assert.equal(orderOf('#chatTimelineTasksToggle'), 30);
  assert.equal(orderOf('#chatTimelineNotesToggle'), 40);
  assert.doesNotMatch(textOf(BAR.sheet), /session-bar-title|session-rail-toggle/, 'row 190: no title or rail toggle in the bar');
});

test('the diff control: order 10, inline-flex text with the space-3 gap, a truncating branch, tabular counts', () => {
  assert.equal(valueIn(endingIn(' > .session-bar-diff'), 'order'), '10', 'order 10');
  assertDeclares(css, '.session-bar-diff .session-bar-diff-text', { display: 'inline-flex', gap: 'var(--space-3)', 'font-weight': '400' }, BAR);
  assertDeclares(css, '.session-bar-diff-branch', {
    'max-inline-size': '190px',
    overflow: 'hidden',
    'text-overflow': 'ellipsis',
    'white-space': 'nowrap',
    color: 'var(--text-secondary)',
  }, BAR);
  assertDeclares(css, '.session-bar-diff-counts', { 'font-variant-numeric': 'tabular-nums' }, BAR);
  // split view and the compact bar shrink the name to 88px
  const narrow = css.rulesFor('.chat-view[data-pane-count="2"] .session-bar-diff-branch', BAR)
    .filter((rule) => rule.selectors.includes('.chat-timeline-utility-cluster[data-session-bar-compact] .session-bar-diff-branch'));
  assert.ok(narrow.length > 0 && valueIn(narrow, 'max-inline-size') === '88px', 'split view and the compact bar shrink the name to 88px');
  // no border or fill at rest
  for (const rule of barRules.filter((candidate) => candidate.selector.includes('.session-bar-diff'))) {
    assert.deepEqual(rule.declarations.filter(([prop]) => /^(?:border|background)(?:-[a-z-]+)?$/.test(prop)), [], `${rule.selector}: no border or fill at rest`);
  }
});

test('the IDE dock keeps the floating column', () => {
  assertDeclares(css, '.chat-timeline-utility-cluster', {
    'flex-direction': 'column',
    'justify-self': 'end',
    'margin-block': 'var(--space-4) 0',
    'margin-inline-end': 'var(--space-4)',
  }, BAR);
});

test('split: each pane row sits in row 1 of its column; the branch name is capped', () => {
  assertDeclares(css, '.chat-view[data-pane-count="2"] > .chat-pane > .chat-timeline-utility-cluster', { 'grid-column': '1', 'grid-row': '1' }, BAR);
  assertDeclares(css, '.chat-view[data-pane-count="2"] > .chat-pane > .chat-timeline-utility-cluster > .session-bar-diff', { 'max-inline-size': '140px' }, BAR);
  assert.doesNotMatch(textOf(BAR.sheet), /chat-pane-kicker|split-bar-/, 'row 190: the kicker row is gone');
});

test('the bar styles use logical properties, existing tokens and no side-border accents', () => {
  const declarations = barRules.flatMap((rule) => rule.declarations);
  assert.deepEqual(
    declarations.filter(([prop]) => /^(?:margin|padding|border)-(?:left|right|top|bottom)$|^(?:left|right|top|bottom|width|height|max-width|min-width|max-height|min-height)$/.test(prop)),
    [],
    'physical properties'
  );
  assert.deepEqual(declarations.filter(([prop]) => /^border-inline-(?:start|end)$|^border-(?:left|right)/.test(prop)), [], 'side-border accents');
  const defined = new Set(css.rules.filter((rule) => rule.sheet === 'styles/foundation.css').flatMap((rule) => rule.declarations.map(([prop]) => prop)));
  for (const token of new Set(declarations.flatMap(([, value]) => [...value.matchAll(/var\((--(?:space|font-size|text)-[\w-]+)/g)].map((m) => m[1])))) {
    assert.ok(defined.has(token), `${token} is defined in foundation.css`);
  }
});

test('the bar module stays under the 600-line ceiling and the old reserve is gone', () => {
  assert.ok(read('renderer/chat/renderer-session-bar.js').split('\n').length <= 600);
  for (const sheet of ['styles/chat-panes.css', 'styles/chat-session-rail.css']) {
    assert.doesNotMatch(textOf(sheet), /chat-utility-(?:reserve|room)/, sheet);
  }
  assert.doesNotMatch(read('renderer/chat/renderer-chat-pane-surface-controllers.js'), /chat-utility-(?:reserve|room)|observeUtilityReserve/, 'renderer/chat/renderer-chat-pane-surface-controllers.js');
  assert.equal(
    css.rules.some((rule) => rule.sheet === 'styles/chat-session-rail.css' && rule.declarations.some(([prop, value]) => prop === 'flex-direction' && /^row/.test(value))),
    false,
    'the rail no longer flips the cluster'
  );
  assert.equal(css.rulesMatching(/chat-timeline-utility-cluster/, { sheet: 'styles/context-panel.css' }).length, 0, 'the overlay no longer flips the cluster');
});

test('a squeezed branch chip keeps its glyph column and drops the whole counts before clipping them', () => {
  assertDeclares(css, '.chat-view > .chat-pane:not(.ide-chat-dock-body) > .chat-timeline-utility-cluster > .session-bar-diff', { 'grid-template-columns': 'max-content minmax(0, 1fr)' }, BAR);
  assertDeclares(css, '.session-bar-diff .session-bar-diff-text', { 'flex-wrap': 'wrap', 'block-size': '1.25em', overflow: 'hidden', 'align-content': 'flex-start' }, BAR);
});
