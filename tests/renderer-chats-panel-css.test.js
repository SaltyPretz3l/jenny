'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const manifest = require('../renderer/shared/stylesheet-manifest');
const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

// The dot-column and tree-row tests below feed real stylesheet text to jsdom for computed styles, so they still read these files.
const panelCss = fs.readFileSync(path.join(__dirname, '..', 'styles', 'chats-panel.css'), 'utf8');
const selectionCss = fs.readFileSync(path.join(__dirname, '..', 'styles', 'chats-panel-selection.css'), 'utf8');
const css = loadCascade();
// Rules whose selector or declarations mention the pattern.
const mentioning = (cascade, pattern, options) => cascade.rulesMatching((rule) => pattern.test(rule.selector)
  || rule.declarations.some(([prop, value]) => pattern.test(`${prop}: ${value}`)), options);

test('chat group labels do not paint a sticky panel gradient', () => {
  const declared = css.rulesFor('.group-label').flatMap((rule) => rule.declarations);
  assert.ok(declared.length > 0, '.group-label rule should exist');
  assert.deepEqual(declared.filter(([prop, value]) => prop === 'position' && /^sticky\b/.test(value)), []);
  assert.deepEqual(declared.filter(([, value]) => /var\(--view-panel-bg\)/.test(value)), []);
});

test('the primary Jenny row paints an accent spark and a firmer title', () => {
  assertDeclares(css, '.session-row__primary-mark', { color: 'var(--accent)' });
  assertDeclares(css, '.session-row__primary-mark svg', { fill: 'currentColor' });
  assertDeclares(css, '.session-row--primary .session-row__title-text', { 'font-weight': '600' });
  // ordinary titles are regular; unread titles are 600 in chat-messages.css
  assertDeclares(css, '.session-row .session-row__title', { 'font-weight': '400' });
});

test('chat session rows do not restore per-row bottom dividers', () => {
  const rows = css.rulesFor('.session-row');
  assert.ok(rows.length > 0, '.session-row rule should exist');
  assert.deepEqual(rows.flatMap((rule) => rule.declarations).filter(([prop]) => prop === 'border-bottom'), []);
});

test('the dot column is rendered for every runtime state, selected or not', t => {
  const dom = new JSDOM('<!doctype html><head></head><body></body>');
  t.after(() => dom.window.close());
  const style = dom.window.document.createElement('style');
  // jsdom does not parse container queries; keep the real stylesheet order.
  style.textContent = panelCss.slice(0, panelCss.indexOf('@container')) + selectionCss;
  dom.window.document.head.append(style);
  for (const state of ['idle', 'streaming', 'approval']) {
    for (const cls of ['active sidebar-bulk-selected', 'sidebar-bulk-selected']) {
      dom.window.document.body.insertAdjacentHTML('beforeend', `<li class="session-row ${cls}" data-session-dominant-state="${state}"><button class="session-row__open"><span class="session-row__dot"></span></button><button class="session-row__menu" hidden></button></li>`);
      const row = dom.window.document.body.lastElementChild;
      const dot = dom.window.getComputedStyle(row.querySelector('.session-row__dot'));
      assert.match(dot.display, /^(?:block|inline-block)$/, `${state} ${cls}`);
      if (state === 'idle') assert.equal(dot.backgroundColor, 'rgba(0, 0, 0, 0)');
    }
  }
});

test('a bulk-selected row is a ring and a light wash, apart from the open chat; open and selected keeps the current fill', () => {
  const selectedHover = '.session-row.sidebar-bulk-selected:is(:hover, :focus-within)';
  const bothHover = '.session-row.active.sidebar-bulk-selected:is(:hover, :focus-within)';
  assertDeclares(css, selectedHover, { background: 'color-mix(in srgb, var(--accent) 6%, transparent)', outline: /var\(--accent\) 55%/, 'outline-offset': '-1px' });
  assertDeclares(css, '.session-row.active:is(:hover, :focus-within)', { background: 'var(--rail-current-bg)' });
  assertDeclares(css, bothHover, { background: 'var(--rail-current-bg)' });
  const shares = (resting) => css.rulesFor(resting).some((rule) => rule.selectors.some((selector) => selector.startsWith(`${resting}:is(`)));
  assert.ok(shares('.session-row.sidebar-bulk-selected'), 'the resting selected row shares the hover rule');
  assert.ok(shares('.session-row.active.sidebar-bulk-selected'), 'the resting open selected row shares the hover rule');
  // Three classes beat .session-row.active (two) whatever the import order; the hover form beats its :is() twin.
  const firstOrder = (selector) => css.rulesFor(selector)[0].order;
  assert.ok(firstOrder(bothHover) > firstOrder('.session-row.active:is(:hover, :focus-within)'));
  assert.ok(firstOrder(bothHover) > firstOrder(selectedHover), 'the current fill wins over the plain selected wash');
  assert.ok(manifest.SHEET_ORDER.indexOf('styles/chats-panel-selection.css') > manifest.SHEET_ORDER.indexOf('styles/chats-panel.css'));
});

test('forced colours: a selected row is outlined because backgrounds are dropped', () => {
  assertDeclares(css, '.session-row.sidebar-bulk-selected', {
    outline: '1px solid Highlight',
    'outline-offset': '-1px',
  }, { at: '@media (forced-colors: active)' });
});

test('selection has no mode: its toolbar, entry, confirm and checkbox styles are gone', () => {
  assert.ok(manifest.SHEET_ORDER.includes('styles/chats-panel-selection.css'));
  // Every sheet under styles/, whether or not the app manifest lists it, plus the manifest's own.
  const files = fs.readdirSync(path.join(__dirname, '..', 'styles')).filter(name => name.endsWith('.css')).map(name => `styles/${name}`);
  const all = loadCascade({ sheets: [...new Set([...files, ...manifest.SHEET_ORDER])] });
  const banned = [
    /sidebar-bulk-selecting/,
    /#chatsSelectionEntry/,
    /\.sidebar-bulk-actions/,
    /\.sidebar-bulk-summary/,
    /\.sidebar-bulk-buttons/,
    /\.sidebar-bulk-control/,
    /\.sidebar-bulk-confirm/,
    /\.session-row__selection/,
  ];
  for (const pattern of banned) {
    assert.deepEqual(mentioning(all, pattern).map((rule) => `${rule.sheet}: ${rule.selector}`), [], `no ${pattern}`);
  }
  // sidebar.css is the shell sheet: the point is that it holds nothing of the old selection mode.
  assert.ok(all.rules.some((rule) => rule.sheet === 'styles/sidebar.css'), 'the shell sheet parsed');
  assert.deepEqual(mentioning(all, /sidebar-bulk|\[aria-checked/, { sheet: 'sidebar.css' }), []);
  assert.deepEqual(css.rulesMatching((rule) => /\.session-row/.test(rule.selector) && /\[aria-checked/.test(rule.selector)), [], 'rows are no longer checkboxes');
});

test('linked-chat tree styles use logical properties, keep the row height and leave chats-panel.css under the ratchet', () => {
  // The line cap is on the file itself, so this one still counts lines of the file.
  assert.ok(panelCss.split('\n').length <= 600, 'chats-panel.css stays within the 600-line ratchet');
  // The tree sheet is the point of the checks that follow, so they keep its file scope.
  const tree = loadCascade({ sheets: ['styles/chats-panel-tree.css'] });
  const treeDeclared = tree.rules.flatMap((rule) => rule.declarations);
  assert.ok(treeDeclared.length > 10, 'the tree sheet parsed');
  const physical = ['left', 'right', 'margin-left', 'margin-right', 'padding-left', 'padding-right', 'border-left', 'border-right'];
  assert.deepEqual(treeDeclared.filter(([prop]) => physical.includes(prop)), []);
  assertDeclares(css, '.session-row', {
    '--cw-indent': '24px',
    // a section indent moves the guide line with the rows
    '--cw-thread-x': 'calc(var(--cw-base, 0px) + var(--space-4) + 4px)',
    '--cw-thread': 'color-mix(in srgb, var(--text-muted) 55%, transparent)',
  });
  assert.ok(tree.rules.some((rule) => rule.declarations.some(([prop, value]) => prop === 'padding-inline-start'
    && value === 'calc(var(--cw-base, 0px) + var(--cw-depth, 0) * var(--cw-indent))')));
  assert.ok(treeDeclared.some(([prop, value]) => prop === 'text-box' && /^trim-both cap alphabetic/.test(value)));
  assert.deepEqual(treeDeclared.filter(([prop, value]) => prop === 'font-size' && /^[\d.]+(?:px|rem)/.test(value)), [], 'type uses the role tokens');
  const origin = ['.session-row[data-tree-origin] .session-row__open', '.session-row[data-tree-last="true"]:not([data-tree-depth="0"])::after'];
  const grown = tree.rulesMatching((rule) => !origin.includes(rule.selector))
    .flatMap((rule) => rule.declarations)
    .filter(([prop, value]) => (prop === 'block-size' || prop === 'height') && /session-row-height/.test(value));
  assert.deepEqual(grown, [], 'only origin rows may grow past the row height');
  const order = manifest.SHEET_ORDER;
  const at = (name) => order.indexOf(`styles/${name}`);
  if (at('chats-panel-tree.css') !== -1) {
    assert.ok(at('chats-panel-tree.css') > at('chats-panel.css'));
    assert.ok(at('chats-panel-tree.css') < at('chats-panel-selection.css'), 'bulk selection still wins the grid');
  }
});

test('tree rows: thread levels resolve through the attribute selectors', t => {
  const treeCss = fs.readFileSync(path.join(__dirname, '..', 'styles', 'chats-panel-tree.css'), 'utf8');
  const dom = new JSDOM('<!doctype html><head></head><body></body>');
  t.after(() => dom.window.close());
  const style = dom.window.document.createElement('style');
  style.textContent = treeCss.slice(treeCss.indexOf('.session-row {'), treeCss.indexOf('.session-row[data-tree-depth]:not'))
    + treeCss.slice(treeCss.indexOf('.session-row[data-tree-through~="1"]'), treeCss.indexOf('/* The last child'));
  dom.window.document.head.append(style);
  dom.window.document.body.innerHTML = '<ul><li class="session-row" data-tree-depth="2" data-tree-last="true" data-tree-through="1"></li>'
    + '<li class="session-row" data-tree-depth="1" data-tree-last="false" data-tree-through="1 2"></li></ul>';
  const [grand, middle] = dom.window.document.querySelectorAll('.session-row');
  const computed = node => dom.window.getComputedStyle(node);
  assert.equal(computed(grand).getPropertyValue('--cw-c1').trim(), 'var(--cw-thread)', 'the grandparent level-1 line runs through the grandchild');
  assert.equal(computed(grand).getPropertyValue('--cw-c2').trim(), '', 'the last child draws its own segment, not a level-2 line');
  assert.equal(computed(middle).getPropertyValue('--cw-c2').trim(), 'var(--cw-thread)');
});

test('the open chat and the current Team channel share the current-row fill, with no accent bar', () => {
  assertDeclares(css, '.session-row.active', { background: 'var(--rail-current-bg)' });
  assertDeclares(css, '.team-row--link[aria-current="true"]', { background: 'var(--rail-current-bg)', color: 'var(--text-primary)' });
  assertDeclares(css, '.team-row--link:hover', { background: 'var(--rail-hover-bg)' });
  assertDeclares(css, '.chats-scope-slot .chats-scope-control .inv-segmented-fill', { display: 'none' });
  assertDeclares(css, '.team-row--link:focus-visible', { outline: /^var\(--focus-ring-width\) solid/ });
  for (const selector of ['.session-row.active', '.team-row--link[aria-current="true"]']) {
    const bar = css.rulesFor(selector).flatMap((rule) => rule.declarations)
      .filter(([prop, value]) => (prop === 'box-shadow' && value !== 'none') || /^border-inline/.test(prop));
    assert.deepEqual(bar, [], `${selector} draws no bar`);
  }
});

test('narrow sidebar icon-only Bookmarks tab drops attr(data-label) width reservation so 3 tabs stay on one line', () => {
  assertDeclares(css, '.chats-scope-control .inv-segmented-option:has(.inv-segmented-icon)::after', { content: 'none' });
});
