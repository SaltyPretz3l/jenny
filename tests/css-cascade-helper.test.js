'use strict';

// tests/helpers/css-cascade.js: the parser other CSS tests rely on, and the real cascade it loads.

const assert = require('node:assert/strict');
const test = require('node:test');

const manifest = require('../renderer/shared/stylesheet-manifest');
const { assertDeclares, loadCascade, normalizeSelector, normalizeValue, parseCss } = require('./helpers/css-cascade');

test('a rule is found by any spelling of its selector, and its declarations are normalized', () => {
  const css = parseCss(`
    /* a comment with { braces } and a ; */
    .a>.b ,  .c[data-x='1']:not( .d )   {
      Color : red ;
      margin:0   auto;
      --Token:  calc( 1px + var(--x , 2px) );
      background: url("data:image/svg+xml;utf8,<svg/>") no-repeat;
    }`);
  assert.equal(css.rules.length, 1);
  assert.deepEqual(css.rules[0].selectors, ['.a > .b', '.c[data-x="1"]:not(.d)']);
  assert.deepEqual(css.rulesFor('.a   >   .b'), css.rules);
  assert.deepEqual(css.rulesFor(".c[data-x='1']:not(.d)"), css.rules);
  assert.deepEqual(css.values('.a > .b', 'color'), ['red']);
  assert.deepEqual(css.values('.a > .b', 'margin'), ['0 auto']);
  assert.deepEqual(css.values('.a > .b', '--Token'), ['calc(1px + var(--x, 2px))']);
  assert.deepEqual(css.values('.a > .b', 'background'), ['url("data:image/svg+xml;utf8,<svg/>") no-repeat']);
  assert.equal(css.rulesFor('.b').length, 0, 'a part of a selector is not the selector');
});

test('rules inside grouping at-rules carry the conditions; keyframes and font faces are blocks, not rules', () => {
  const css = parseCss(`
    .x { display: block; }
    @media (max-width: 600px) {
      .x { display: none; }
      @supports (backdrop-filter: blur(1px)) { .x { opacity: .5 } }
    }
    @container composer (inline-size < 30rem) { .x { display: grid } }
    @keyframes spin { from { rotate: 0deg } to { rotate: 1turn } }
    @font-face { font-family: "A"; src: url(a.woff2); }
    @import url("b.css");
    .y { color: blue }`);
  assert.deepEqual(css.values('.x', 'display'), ['block', 'none', 'grid']);
  assert.deepEqual(css.values('.x', 'display', { at: null }), ['block']);
  assert.deepEqual(css.values('.x', 'display', { at: 'max-width: 600px' }), ['none']);
  assert.deepEqual(css.values('.x', 'display', { at: /@container composer/ }), ['grid']);
  assert.deepEqual(css.rulesFor('.x', { at: '@supports' })[0].at, ['@media (max-width: 600px)', '@supports (backdrop-filter: blur(1px))']);
  assert.deepEqual(css.atBlocks('@keyframes').map((block) => block.prelude), ['@keyframes spin']);
  assert.equal(css.atBlocks('@font-face').length, 1);
  assert.equal(css.rulesFor('from').length, 0, 'keyframe steps are not style rules');
  assert.deepEqual(css.values('.y', 'color'), ['blue']);
  assert.ok(css.rulesFor('.x')[0].order < css.rulesFor('.y')[0].order, 'order follows the source');
});

test('nested rules resolve against their parent, with and without &', () => {
  const css = parseCss('.card { color: red; &:hover { color: blue; } .title, & > .meta { margin: 0; } padding: 1px; }');
  assert.deepEqual(css.values('.card', 'color'), ['red']);
  assert.deepEqual(css.values('.card', 'padding'), ['1px'], 'a declaration after a nested rule still belongs to the parent');
  assert.deepEqual(css.values('.card:hover', 'color'), ['blue']);
  assert.deepEqual(css.values('.card .title', 'margin'), ['0']);
  assert.deepEqual(css.values('.card > .meta', 'margin'), ['0']);
});

test('assertDeclares passes on a match and says what it found when it fails', () => {
  const css = parseCss('.a { color: red; } @media (prefers-reduced-motion: reduce) { .a { animation: none; } } .a { color: var(--ink); }');
  assertDeclares(css, '.a', { color: 'red', animation: 'none' });
  assertDeclares(css, '.a', { color: /var\(--ink\)/ });
  assertDeclares(css, '.a', { animation: 'none' }, { at: 'prefers-reduced-motion' });
  assert.throws(() => assertDeclares(css, '.a', { color: 'blue' }), /\.a \{ color \} is "red" then "var\(--ink\)", expected "blue"/);
  assert.throws(() => assertDeclares(css, '.a', { display: 'none' }), /\.a \{ display \} is not set/);
  assert.throws(() => assertDeclares(css, '.missing', { color: 'red' }), /no rule for \.missing/);
  assert.throws(() => assertDeclares(css, '.a', { animation: 'none' }, { at: null }), /is not set/);
  assert.equal(css.declares('.a', 'color', 'red'), true);
  assert.equal(css.declares('.a', 'color', 'blue'), false);
  assert.deepEqual(css.rulesMatching(/^\.a$/).length, 3);
});

test('normalizeSelector and normalizeValue give one spelling', () => {
  assert.equal(normalizeSelector('  .a\n  >.b~.c + .d  '), '.a > .b ~ .c + .d');
  assert.equal(normalizeSelector(".a:is( .b ,.c )[x='y z']"), '.a:is(.b, .c)[x="y z"]');
  assert.equal(normalizeSelector(".a[class~='b']>[data-x='1,2 > 3']"), '.a[class~="b"] > [data-x="1,2 > 3"]');
  assert.equal(normalizeValue(' min( 56vh ,  20rem ) '), 'min(56vh, 20rem)');
});

test('the app cascade loads every manifest sheet, in manifest order, with well-formed rules', () => {
  const css = loadCascade();
  assert.equal(loadCascade(), css, 'parsed once per process');
  assert.deepEqual(css.sheets.filter((href) => manifest.rankOf(href) >= 0), [...manifest.SHEET_ORDER], 'manifest sheets keep manifest order');
  assert.deepEqual(css.sheets.slice(0, 2), ['styles/foundation.css', 'styles/startup-overlay.css'], 'the head links come first');
  assert.ok(css.sheets.indexOf('styles/settings-memory.css') < css.sheets.indexOf('styles/settings.css'), 'an imported sheet sits before its importer');
  assert.equal(new Set(css.sheets).size, css.sheets.length);
  assert.ok(css.values(':root', '--text-muted').length > 0, 'foundation tokens are in the cascade');
  assert.ok(css.rules.length > 5000, `only ${css.rules.length} rules parsed`);
  const badProp = css.rules.flatMap((rule) => rule.declarations.filter(([prop]) => !/^(--[\w-]+|-?[a-z][a-z-]*)$/.test(prop)).map(([prop]) => `${rule.sheet}: ${rule.selector} { ${prop} }`));
  assert.deepEqual(badProp.slice(0, 5), [], 'every declaration has a property name');
  const badSelector = css.rules.filter((rule) => rule.selectors.length === 0 || rule.selectors.some((selector) => /[{};]/.test(selector))).map((rule) => `${rule.sheet}: ${rule.selector}`);
  assert.deepEqual(badSelector.slice(0, 5), [], 'every rule has clean selectors');
  const rank = new Map(css.sheets.map((href, index) => [href, index]));
  assert.ok(css.rules.every((rule, index) => index === 0 || rank.get(css.rules[index - 1].sheet) <= rank.get(rule.sheet)), 'rules keep sheet order');
  assert.equal(css.atBlocks('@import').length, 0, 'an @import is followed, not kept as a block');
  // A rule this suite already pins: .btn[hidden] hides the button (tests/css-cascade-contracts.test.js).
  assertDeclares(css, '.btn[hidden]', { display: /none/ });
});

test('!important is a flag beside the value, and an at-rule condition has one spelling', () => {
  const css = parseCss('.x { display: none!important; color: red } @container stage ( max-width:880px ) { .y { gap: 0 } }');
  assert.deepEqual(css.rulesFor('.x')[0].declarations, [['display', 'none', true], ['color', 'red', false]]);
  assert.equal(css.declares('.x', 'display', 'none'), true, 'an absence check on the bare value sees an !important one');
  assert.deepEqual(css.rulesFor('.y')[0].at, ['@container stage (max-width: 880px)']);
  assert.equal(css.rulesFor('.y', { at: '(max-width:880px)' }).length, 1, 'the asked condition is normalized the same way');
});

test('an explicit sheet list reads files outside the manifest', () => {
  const css = loadCascade({ sheets: ['renderer/inventory/inventory-drawer.css'] });
  assert.deepEqual(css.sheets, ['renderer/inventory/inventory-drawer.css']);
  assert.ok(css.rules.length > 0);
  assert.notEqual(css, loadCascade());
});
