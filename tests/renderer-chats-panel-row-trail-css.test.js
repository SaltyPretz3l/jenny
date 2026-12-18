'use strict';

// Sidebar row polish (owner-approved 2026-10-20): every Chats row has one fixed trailing layout. The
// time sits in a slot at the row end and swaps with the chevron and menu on hover; one 6 px status or
// unread dot sits in a fixed column 64 px from the end. These are cascade contracts, so the test
// reads the parsed stylesheets of the real cascade.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const manifest = require('../renderer/shared/stylesheet-manifest');
const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

const css = loadCascade();
const foundation = loadCascade({ sheets: ['styles/foundation.css'] }); // linked from index.html, outside the manifest cascade
const NARROW = '@container viewpanel (max-width: 279px)';

// The value the cascade ends on for a selector's property, in source order, or null.
const declared = (selector, property, options = { at: null }) => css.values(selector, property, options).at(-1) ?? null;
// A rule's declarations as text, for the checks on what a rule must not carry.
const bodyOf = (rule) => rule.declarations.map(([prop, value]) => `${prop}: ${value}`).join('; ');
const hasDecl = (rule, prop, pattern) => rule.declarations.some(([name, value]) => name === prop && pattern.test(value));
const sessionRules = css.rulesMatching(/session-row|project-header/);

test('the row-trail stylesheet is imported after the tree and before the selection styles', () => {
  const trail = 'styles/chats-panel-row-trail.css';
  assert.equal(manifest.entryFor(trail)?.via, 'styles.css', 'the trail sheet is one of styles.css imports');
  assert.ok(manifest.rankOf(trail) > manifest.rankOf('styles/chats-panel-tree.css'));
  assert.ok(manifest.rankOf(trail) < manifest.rankOf('styles/chats-panel-selection.css'));
});

test('every row is one grid column: the parent override is gone', () => {
  assert.equal(declared('.session-row', 'grid-template-columns'), 'minmax(0, 1fr)');
  assert.equal(css.rulesMatching((rule) => rule.selectors.some((selector) => /data-tree-has-children="true"\]$/.test(selector))
    && rule.declarations.some(([prop]) => prop === 'grid-template-columns')).length, 0);
  const columns = sessionRules.flatMap((rule) => rule.declarations.filter(([prop]) => prop === 'grid-template-columns').map(([, value]) => value));
  assert.ok(columns.length > 0);
  assert.equal(columns.some((value) => /^minmax\(0, 1fr\) (?:auto )?32px/.test(value)), false);
  assert.equal(columns.some((value) => /^minmax\(0, 1fr\) auto/.test(value)), false);
});

test('time, dot, unread dot, chevron, count chip and menu are absolutely placed from the row end', () => {
  const placed = ['.session-row__time', '.session-row__dot', '.session-row__unread-dot', '.session-row__chevron', '.session-row__children-chip', '.session-row__menu'];
  const insets = {
    '.session-row__time': 'var(--space-5)',
    '.session-row__menu': 'var(--space-2)',
    '.session-row__chevron': 'calc(var(--space-2) + 32px)',
    '.session-row__dot': 'var(--session-row-dot-col-end)',
    '.session-row__unread-dot': 'var(--session-row-dot-col-end)',
    '.session-row__children-chip': 'calc(var(--session-row-dot-col-end) + var(--session-row-dot-size) + var(--space-4))',
  };
  for (const selector of placed) {
    assert.equal(declared(selector, 'position'), 'absolute', `${selector} is absolute`);
    assert.equal(declared(selector, 'inset-block-start'), '50%', `${selector} centres vertically`);
    assert.match(declared(selector, 'transform') || '', /translateY\(-50%\)/, selector);
    assert.equal(declared(selector, 'inset-inline-end'), insets[selector], `${selector} inset`);
  }
  assert.equal(declared('.session-row__branch', 'display'), 'contents');
  // The dot column sits just past a time slot sized in caption widths, so it scales with the text size,
  // and the time is clipped to that slot: a long localized date never runs under the dot.
  assert.equal(declared('.session-row', '--session-row-time-slot'), 'calc(var(--font-size-caption) * 4.6)');
  assert.equal(
    declared('.session-row', '--session-row-dot-col-end'),
    'max(calc(var(--space-5) + var(--session-row-time-slot) + var(--space-3)), calc(var(--space-2) + 64px + var(--space-3)))'
  );
  assert.equal(declared('.session-row__time', 'max-inline-size'), 'var(--session-row-time-slot)');
  assert.equal(declared('.session-row__time', 'text-overflow'), 'ellipsis');
});

test('the dot column is the same on parent, collapsed parent, child, unread and active rows', () => {
  // The dot's inset is declared once, with no per-row-type override anywhere.
  const rowType = /data-tree-(?:has-children|expanded|depth|last)|\.active|--unread|--primary/;
  const dotRules = css.rulesMatching(/session-row__(?:dot|unread-dot)/);
  assert.ok(dotRules.length > 0);
  for (const rule of dotRules) {
    if (rowType.test(rule.selector)) {
      assert.doesNotMatch(bodyOf(rule), /inset|transform|position/, `no positional override for ${rule.selector}`);
    }
  }
  assert.equal(declared('.session-row__dot', 'inset-inline-end'), declared('.session-row__unread-dot', 'inset-inline-end'));
});

test('the open and completed dot looks are gone; needs-you, working and failed remain', () => {
  assert.equal(css.rulesMatching((rule) => rule.selectors.some((selector) => /data-session-dominant-state="open"\](?:\)?\[[^\]]+\])? \.session-row__dot$/.test(selector))
    && rule.declarations.some(([prop]) => prop === 'box-shadow')).length, 0);
  assert.equal(css.rulesMatching(/\[data-session-last-outcome="completed"\]/).length, 0);
  assert.equal(css.rulesMatching((rule) => rule.selectors.some((selector) => /\.session-row\.active \.session-row__menu$/.test(selector))
    && hasDecl(rule, 'opacity', /^0\.62$/)).length, 0);
  assertDeclares(css, '.session-row[data-session-dominant-state="streaming"] .session-row__dot', { background: /var\(--sidebar-state-streaming-color\)/ }, { at: null });
  assertDeclares(css, '.session-row:is([data-session-dominant-state="approval"], [data-session-dominant-state="plan_review"], [data-session-dominant-state="input_needed"]) .session-row__dot', { background: /var\(--sidebar-state-approval-color\)/ }, { at: null });
  assertDeclares(css, '.session-row:is([data-session-dominant-state="idle"], [data-session-dominant-state="open"])[data-session-last-outcome="failed"] .session-row__dot', { background: 'var(--text-danger-emphasis)' }, { at: null });
  assert.ok(css.atBlocks('@keyframes').some((block) => block.prelude === '@keyframes sidebar-state-pulse' && /^from\s*\{\s*opacity:\s*0\.3;\s*\}/.test(block.body)), 'the working dot pulses from 0.3');
  assertDeclares(css, '.session-row .session-row__title', { 'font-weight': '400' }, { at: null });
  assertDeclares(css, '.session-row .session-row__title.session-row__title--unread', { 'font-weight': '600' }, { at: null });
});

test('the working dot is the muted text colour', () => {
  assertDeclares(foundation, ':root', { '--sidebar-state-streaming-color': 'var(--text-muted)' });
  const palettes = manifest.PALETTE_IDS.map((id) => manifest.paletteHref(id));
  assert.ok(palettes.length > 0);
  for (const href of palettes) {
    const text = css.rulesMatching(() => true, { sheet: href }).map((rule) => `${rule.selector} ${bodyOf(rule)}`).join('\n');
    assert.doesNotMatch(text, /--sidebar-state-streaming-color/, href);
  }
});

test('the unread dot yields whenever a status dot shows', () => {
  const rule = css.rules.find((entry) => /session-row__unread-dot$/.test(entry.selectors[entry.selectors.length - 1]) && hasDecl(entry, 'display', /^none$/));
  assert.ok(rule, 'a hiding rule exists');
  for (const state of ['streaming', 'approval', 'plan_review', 'input_needed']) {
    assert.ok(rule.selector.includes(`[data-session-dominant-state="${state}"]`), state);
  }
  assert.ok(rule.selector.includes('[data-session-last-outcome="failed"]'));
});

test('the open button reserves the dot column, and collapsed parents reserve the chip as well', () => {
  assert.equal(
    declared('.project-header', '--session-row-end-reserve'),
    'calc(var(--session-row-dot-col-end) + var(--session-row-dot-size) + var(--space-5))'
  );
  assert.equal(declared('.session-row__open', 'padding-inline-end'), 'var(--session-row-end-reserve)');
  assert.equal(
    declared('.session-row[data-tree-expanded="false"] .session-row__open', 'padding-inline-end'),
    'calc(var(--session-row-end-reserve) + 44px)'
  );
});

test('narrow panels move the dot column to the row end margin', () => {
  const narrow = { at: NARROW };
  assert.equal(declared('.session-row', '--session-row-dot-col-end', narrow), 'var(--space-5)');
  // The end padding still clears the hover controls there: menu (32 px), plus the chevron (20 px) on parents.
  assert.equal(declared('.session-row__open', 'padding-inline-end', narrow), 'calc(var(--space-2) + 32px + var(--space-2))');
  assert.equal(declared('.session-row[data-tree-has-children="true"] .session-row__open', 'padding-inline-end', narrow), 'calc(var(--space-2) + 52px + var(--space-2))');
  assert.match(declared('.session-row[data-tree-expanded="false"] .session-row__open', 'padding-inline-end', narrow), /52px[\s\S]*var\(--space-4\)/);
  assert.ok(css.rulesFor('.session-row__time', narrow).some((rule) => rule.selectors.length > 1), 'the narrow panel rule hides the time with its neighbours');
  // On hover the chevron and menu take that margin: the dots and chip step aside with visibility,
  // because the working dot's pulse animates opacity and an opacity rule would lose to it.
  const narrowHover = css.rulesMatching((rule) => /:hover/.test(rule.selector) && /session-row__dot/.test(rule.selector), narrow)[0];
  assert.ok(narrowHover, 'a narrow hover rule hides the dot column');
  for (const part of ['.session-row__dot', '.session-row__unread-dot', '.session-row__children-chip']) assert.ok(narrowHover.selector.includes(part), part);
  assert.ok(hasDecl(narrowHover, 'visibility', /^hidden$/));
  assert.doesNotMatch(bodyOf(narrowHover), /opacity/);
});

test('hover and focus swap the time for the controls with opacity only, on every row including selected ones', t => {
  assert.equal(declared('.session-row__chevron', 'opacity'), '0');
  assert.equal(declared('.session-row__menu', 'opacity'), '0');
  assert.equal(css.rulesMatching((rule) => rule.selectors.some((selector) => /session-row.*\[aria-expanded="false"\]$/.test(selector))
    && rule.declarations[0]?.[0] === 'opacity' && rule.declarations[0][1] === '1').length, 0);
  assert.ok(sessionRules.some((rule) => hasDecl(rule, 'transition', /opacity var\(--motion-duration-fast\) var\(--motion-ease-standard\)/)));
  assert.ok(css.rulesMatching(/session-row/, { at: 'prefers-reduced-motion: reduce' }).some((rule) => hasDecl(rule, 'transition', /^none$/)));

  const dom = new JSDOM('<!doctype html><head></head><body></body>');
  t.after(() => dom.window.close());
  const style = dom.window.document.createElement('style');
  // The top-level rules of the four chats-panel sheets, in cascade order, as the stylesheet jsdom computes against.
  const panelSheets = ['chats-panel.css', 'chats-panel-tree.css', 'chats-panel-row-trail.css', 'chats-panel-selection.css'];
  style.textContent = css.rules
    .filter((rule) => rule.at.length === 0 && panelSheets.includes(path.posix.basename(rule.sheet)))
    .map((rule) => `${rule.selector} { ${rule.declarations.map(([prop, value]) => `${prop}: ${value};`).join(' ')} }`)
    .join('\n');
  dom.window.document.head.append(style);
  const rowHtml = (cls, attrs) => `<li class="session-row ${cls}" ${attrs}><button class="session-row__open"><span class="session-row__dot"></span><time class="session-row__time">3m</time></button><span class="session-row__branch"><button class="session-row__chevron"></button></span><button class="session-row__menu"></button></li>`;
  dom.window.document.body.insertAdjacentHTML('beforeend',
    rowHtml('', 'data-tree-has-children="true" data-tree-expanded="true"')
    + rowHtml('', 'data-tree-depth="1" data-tree-last="true"')
    + rowHtml('', 'data-tree-has-children="true" data-tree-expanded="false"')
    + rowHtml('active', ''));
  for (const row of dom.window.document.querySelectorAll('.session-row')) {
    const computed = node => dom.window.getComputedStyle(node);
    assert.equal(computed(row).gridTemplateColumns, 'minmax(0, 1fr)');
    for (const selector of ['.session-row__time', '.session-row__dot', '.session-row__menu', '.session-row__chevron']) {
      assert.equal(computed(row.querySelector(selector)).position, 'absolute', selector);
    }
    assert.equal(computed(row.querySelector('.session-row__menu')).opacity, '0');
    assert.equal(computed(row.querySelector('.session-row__chevron')).opacity, '0');
  }

  // The swap rules, checked as declarations because jsdom does not evaluate :hover.
  const swap = css.rulesMatching((rule) => /:is\(:hover, :focus-within/.test(rule.selector) && /session-row__(?:time|menu|chevron)/.test(rule.selector));
  const timeHide = swap.find(rule => /session-row__time/.test(rule.selector));
  const controlsShow = swap.find(rule => /session-row__menu/.test(rule.selector));
  assert.ok(timeHide && hasDecl(timeHide, 'opacity', /^0$/), 'hover hides the time');
  assert.equal(
    timeHide.selector,
    '.session-row:is(:hover, :focus-within, :has(.session-row__menu[aria-expanded="true"])) .session-row__time',
    'selection never changes the swap'
  );
  assert.ok(controlsShow && hasDecl(controlsShow, 'opacity', /^1$/) && /session-row__chevron/.test(controlsShow.selector), 'hover shows the chevron and menu');
});

test('forced colours: status dots use CanvasText and the unread dot uses Highlight', () => {
  const forced = css.rulesMatching(() => true, { at: '(forced-colors: active)' });
  assert.ok(forced.some(rule => /session-row__dot/.test(rule.selector) && hasDecl(rule, 'background', /^CanvasText/)));
  assert.ok(forced.some(rule => /session-row__unread-dot/.test(rule.selector) && hasDecl(rule, 'background', /^Highlight/)));
});

test('tree guide line: 24 px indent, 4 px inside the title start, one straight segment, no tee', () => {
  assert.equal(declared('.session-row', '--cw-indent'), '24px');
  assert.equal(declared('.session-row', '--cw-thread-x'), 'calc(var(--cw-base, 0px) + var(--space-4) + 4px)');
  assert.equal(declared('.session-row', '--cw-thread'), 'color-mix(in srgb, var(--text-muted) 55%, transparent)');
  assert.equal(css.rulesMatching(/\[data-tree-last="false"\]::after/).length, 0);
  assert.equal(sessionRules.some((rule) => rule.declarations.some(([prop]) => prop === 'border-end-start-radius')), false);
  const last = css.rules.find(entry => entry.selector.includes('[data-tree-last="true"]') && entry.selector.endsWith('::after'));
  assert.ok(last, 'the last-child segment exists');
  assert.ok(hasDecl(last, 'block-size', /^calc\(var\(--session-row-height\) \+ var\(--space-1\) - var\(--space-4\)\)/));
  assert.doesNotMatch(bodyOf(last), /border-block-end|border-radius/);
  assert.equal(css.values('.session-row__origin', 'padding-inline-start', { at: null }).length, 0);
});

test('chats-panel.css stays under the 600-line ratchet', () => {
  // The size of the file is the point, so it is read as text.
  const panelCss = fs.readFileSync(path.join(__dirname, '..', 'styles', 'chats-panel.css'), 'utf8');
  assert.ok(panelCss.trimEnd().split('\n').length <= 599);
});

test('the tree and project chevrons are the shared disclosure span: no private SVG chevron rules remain', () => {
  const privateRules = css.rulesMatching((rule) => rule.selectors.some((selector) => /(?:session-row__chevron|project-header__chevron)(?:\[[^\]]*\])?\s+svg|project-header__chevron/.test(selector)));
  assert.deepEqual(privateRules.map((rule) => rule.selector), [], 'the 12 px stroked SVG and its rotate and RTL rules are retired');
  const projectChevron = '.project-header__icon .inv-disclosure-chevron';
  assert.equal(declared(projectChevron, 'opacity'), '0', 'the project chevron rests hidden behind the folder');
  assert.equal(css.rulesMatching((rule) => rule.selectors.some((selector) => selector.includes(`${projectChevron}`)
    && /:hover/.test(selector)) && hasDecl(rule, 'opacity', /^1$/)).length, 1, 'hover or focus swaps the chevron in');
  const reduced = css.rulesMatching((rule) => rule.selectors.some((selector) => selector.includes('inv-disclosure-chevron') && selector.includes('project-header__icon')),
    { at: 'prefers-reduced-motion: reduce' });
  assert.ok(reduced.length > 0 && reduced.every((rule) => hasDecl(rule, 'transition', /^none$/)), 'reduced motion turns it instantly');
});
