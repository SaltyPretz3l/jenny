const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const { assertDeclares, loadCascade, parseCss } = require('./helpers/css-cascade');

const ROOT = path.resolve(__dirname, '..');
const FOUNDATION = { sheet: 'styles/foundation.css' };
const SHELL_CHROME = { sheet: 'styles/shell-chrome.css' };
const COMMAND_PALETTE = { sheet: 'styles/command-palette.css' };
const css = loadCascade({ sheets: [FOUNDATION.sheet, SHELL_CHROME.sheet, COMMAND_PALETTE.sheet] });

// Every property and value one sheet itself declares, as lines of text.
const declarationText = (sheet) => css.rules.filter((rule) => rule.sheet === sheet)
  .flatMap((rule) => rule.declarations.map(([prop, value]) => `${prop}: ${value}`)).join('\n');

function readRepoFile(...parts) {
  return fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
}

function extractScriptSources(html) {
  return [...html.matchAll(/<script\s+[^>]*src="([^"]+)"[^>]*><\/script>/gi)]
    .map((match) => match[1]);
}

test('one title-bar row: wordmark, view nav, drag gutter, right cluster, window controls', () => {
  const html = readRepoFile('index.html');
  const dom = new JSDOM(html);
  const doc = dom.window.document;
  const titlebar = doc.querySelector('.titlebar');
  assert.ok(titlebar, 'titlebar should exist');

  const directChildren = Array.from(titlebar.children).map((el) => el.classList[0]);
  assert.deepEqual(directChildren, [
    'titlebar-brand',
    'toprail',
    'titlebar-center',
    'titlebar-status',
    'window-controls',
  ]);

  // The view nav lives inside the title bar (the 48px rail row is retired).
  assert.equal(doc.getElementById('topRail').parentElement, titlebar);
  assert.ok(doc.getElementById('topRail').classList.contains('titlebar-nav-row'));
  assert.equal(doc.getElementById('topRailActions'), null, 'the dead #topRailActions mount is gone');
  const center = titlebar.querySelector(':scope > .titlebar-center');
  const status = titlebar.querySelector(':scope > .titlebar-status');
  // Pinned notes ride in the drag gutter; the retired turn pill stays gone.
  assert.equal(center.querySelector('#pinnedNoteTabs')?.parentElement, center);
  assert.equal(doc.getElementById('turnStatusPill'), null);
  // Right cluster: health dot first (it widens leftward without moving an icon), read-out, search glyph, gear.
  assert.deepEqual(
    Array.from(status.children).map((el) => el.id),
    ['workbenchHealthPillSlot', 'metricList', 'titlebarPalettePill', 'titlebarSettingsSlot'],
  );
  assert.equal(titlebar.querySelector('#titlebarThreadMapPill'), null);
});

test('the palette trigger is a keycap pill with a prompt glyph, never a magnifying glass', () => {
  const doc = new JSDOM(readRepoFile('index.html')).window.document;
  const pill = doc.getElementById('titlebarPalettePill');
  assert.equal(pill.querySelector('.palette-pill-label'), null);
  assert.equal(pill.querySelector('circle'), null, 'no magnifying glass: Find in chat keeps that glyph');
  assert.ok(pill.querySelector('svg.titlebar-icon path'), 'prompt glyph');
  assert.equal(pill.querySelector('[data-palette-keys]').textContent, '', 'the palette fills the keycap when it binds');
  assert.equal(pill.getAttribute('data-i18n-aria-label'), 'titlebar.commandPalette.openLabel');
  assert.equal(pill.getAttribute('data-i18n-title'), 'titlebar.commandPalette.openTitle');
  assert.ok(pill.classList.contains('hidden'), 'it starts hidden until the palette binds');
  assertDeclares(css, '.kbd', { 'white-space': 'nowrap' }, FOUNDATION); // a keycap never wraps
});

test('pinned-note titlebar tabs opt out of the draggable region', () => {
  const listed = css.rulesFor('.pin-tabs', SHELL_CHROME).filter((rule) => rule.selectors.includes('.pin-tab'));
  assert.ok(listed.length > 0, 'one rule lists .pin-tabs and .pin-tab');
  assert.ok(
    listed.some((rule) => rule.declarations.some(([prop, value]) => prop === '-webkit-app-region' && value === 'no-drag')),
    'pinned-note tabs must opt out of the draggable titlebar region so clicks select instead of drag'
  );
});

test('titlebar CSS: bounded tracks, a guaranteed drag gutter, a nav row below 1200px', () => {
  assertDeclares(css, '.titlebar', {
    'grid-template-columns': 'auto minmax(0, max-content) minmax(var(--titlebar-drag-gutter), 1fr) auto auto',
    'grid-template-areas': '"brand nav gutter status controls"',
  }, FOUNDATION); // brand, nav (the track that yields), gutter, cluster and window controls
  assert.doesNotMatch(declarationText(FOUNDATION.sheet), /--toprail-height/, 'the rail row is retired and its token is gone');
  assert.ok(css.rulesMatching((rule) => rule.declarations.some(([prop, value]) => prop === '--titlebar-row-height' && value === '52px'), FOUNDATION).length > 0);
  // below 1200px the nav drops to a 40px second row
  assertDeclares(css, ':root', { '--titlebar-nav-row-height': '40px' }, { ...SHELL_CHROME, at: '@media (max-width: 1199px)' });
  assert.ok(css.rulesFor('.titlebar-status', SHELL_CHROME).length > 0, 'the cluster rule exists');
  // no-drag is scoped to the interactive children of the cluster, not its gaps
  assert.equal(css.declares('.titlebar-status', '-webkit-app-region', 'no-drag', SHELL_CHROME), false, 'the cluster itself is not no-drag');
  // window controls sit in their own track and never shrink
  assertDeclares(css, '.window-controls', { 'grid-area': 'controls', 'flex-shrink': '0', 'align-self': 'stretch' }, SHELL_CHROME);
  // each window control button must opt out of the draggable titlebar region
  assertDeclares(css, '.window-button', { '-webkit-app-region': 'no-drag' }, SHELL_CHROME);
});

test('narrow titlebar bounds status content without sacrificing the brand or window controls', () => {
  const narrow = { ...SHELL_CHROME, at: '@media (max-width: 480px)' };
  assert.ok(css.rulesMatching(/./, narrow).length > 0, 'narrow titlebar media block should exist');

  // narrow titlebar should reserve fixed brand and window-control tracks around a bounded status track
  assertDeclares(css, '.titlebar', { 'grid-template-columns': 'auto 0 minmax(0, 1fr) auto' }, narrow);
  // narrow status content must not paint through the wordmark or controls
  assertDeclares(css, '.titlebar-status', { overflow: 'hidden' }, narrow);
  // nonessential telemetry should yield at narrow widths
  assertDeclares(css, '.titlebar-status > .metric-list', { display: 'none' }, narrow);
  assert.equal(css.rulesMatching(/\.window-(controls|button)/, narrow).length, 0, 'the <=480px block never touches the window cluster');
  // the duplicate palette affordance should yield when brand and window controls consume the ultranarrow titlebar
  assertDeclares(css, '.titlebar-palette-pill', { display: 'none' }, { ...COMMAND_PALETTE, at: '@media (max-width: 320px)' });
});

test('machine-load read-out: fixed slots and tabular figures, no refresh button styling', () => {
  assertDeclares(css, '.metric-list', { 'font-size': 'var(--font-size-footnote)', 'font-variant-numeric': 'tabular-nums' }, SHELL_CHROME);
  assertDeclares(css, '.metric-item-value[data-slot="percent"]', { 'min-width': '5ch' }, SHELL_CHROME);
  assertDeclares(css, '.metric-item-value[data-slot="memory"]', { 'min-width': '7ch' }, SHELL_CHROME);
  // stale GPU-derived readouts must dim
  assertDeclares(css, '.metric-item[data-stale="true"]', { opacity: '0.55' }, SHELL_CHROME);
  assert.equal(css.rulesMatching(/\.metric-list\[role="button"\]/, SHELL_CHROME).length, 0, 'the read-out is a group, not a refresh button');
});

test('titlebar Jenny wordmark uses the bundled Anastasia face at a readable size and inset', () => {
  // foundation should register the bundled Anastasia font at its real weight
  const faces = css.atBlocks('@font-face')
    .filter((block) => block.sheet === FOUNDATION.sheet)
    .map((block) => parseCss(`face { ${block.body} }`));
  assert.ok(faces.some((face) => face.declares('face', 'font-family', '"Anastasia"') && face.declares('face', 'font-weight', '400')),
    'foundation should register the bundled Anastasia font at its real weight');
  // the titlebar Jenny wordmark should use Anastasia at 24px with readable tracking and no synthesized bold
  assertDeclares(css, '.section-link.titlebar-home-link', {
    'font-family': 'var(--font-family-brand)',
    'font-size': 'var(--font-size-5xl)',
    'letter-spacing': 'var(--tracking-kicker-lg)',
    'font-weight': '400',
  }, FOUNDATION);
  // the titlebar should retain its 10px inline-start inset
  assertDeclares(css, '.titlebar', {
    'padding-block': '0',
    'padding-inline-start': 'var(--space-5)',
    'padding-inline-end': '0',
  }, FOUNDATION);
  // the brand group should add 18px for a 28px effective inline-start inset
  assertDeclares(css, '.titlebar-brand', { 'padding-inline-start': 'var(--space-9)' }, FOUNDATION);
});

test('titlebar window controls helper loads before chat event bindings', () => {
  const scripts = extractScriptSources(readRepoFile('index.html'));
  const helperIndex = scripts.indexOf('renderer/chat/renderer-window-controls-utils.js');
  const eventUtilsIndex = scripts.indexOf('renderer/chat/renderer-chat-event-utils.js');

  assert.notEqual(helperIndex, -1, 'index.html should load renderer-window-controls-utils.js');
  assert.notEqual(eventUtilsIndex, -1, 'index.html should load renderer-chat-event-utils.js');
  assert.ok(
    helperIndex < eventUtilsIndex,
    'window controls helper must load before renderer-chat-event-utils.js captures dependencies'
  );
});
