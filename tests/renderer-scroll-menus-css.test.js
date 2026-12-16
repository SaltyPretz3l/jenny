/* global document, window, getComputedStyle, CSS */
'use strict';

// new-test-file: row 255's shared surfaces (the slim scrollbar in renderer/inventory/inventory.css, the recessed dropdown in
// styles/components/inventory-fields.css and the menu rows); no existing suite owns the app-wide scrollbar or the
// field's base-select list. Asserts on the parsed cascade and on layout and behaviour in headless Chromium.

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const manifest = require('../renderer/shared/stylesheet-manifest');
const { assertDeclares, loadCascade } = require('./helpers/css-cascade');
const { SKIP, browserPath } = require('./helpers/composer-layout-harness');

// Playwright's headless launch hides scrollbars (--hide-scrollbars); these cells measure them, so they keep their own
// browser with that flag left out.
let browserPromise = null;
function withScrollbarBrowser(fn) {
  if (!browserPromise) {
    browserPromise = require('playwright-core').chromium.launch({ executablePath: browserPath, headless: true, ignoreDefaultArgs: ['--hide-scrollbars'] });
  }
  return browserPromise.then(async (browser) => {
    const context = await browser.newContext({ viewport: { width: 900, height: 700 }, bypassCSP: true });
    try { return await fn(context); } finally { await context.close().catch(() => {}); }
  });
}

test.after(async () => { if (browserPromise) await (await browserPromise).close(); });

const SHEET = 'renderer/inventory/inventory.css';
const css = loadCascade();
const own = { sheet: SHEET };

// The scrollers one :is(...) rule lists, split at its top-level commas.
function scrollersOf(selector) {
  const open = selector.indexOf(':is(');
  let depth = 0;
  let start = open + 4;
  const out = [];
  for (let i = start; i < selector.length; i += 1) {
    const ch = selector[i];
    if (ch === '(') depth += 1;
    else if (ch === ')' && depth > 0) depth -= 1;
    else if ((ch === ',' && depth === 0) || (ch === ')' && depth === 0)) {
      out.push(selector.slice(start, i).trim());
      start = i + 1;
      if (ch === ')') break;
    }
  }
  return out;
}

const sheetRules = css.rulesMatching(/[(,]\s*\.inv-scroll-slim\s*[,)]/, own);
const SCROLLERS = scrollersOf(sheetRules[0].selector);

test('the slim scrollbar is an inventory utility on the widget tokens, with no sheet of its own', () => {
  assert.equal(manifest.rankOf('styles/components/slim-scrollbar.css'), -1, 'no extra boot sheet (the startup budget)');
  assert.ok(manifest.rankOf(SHEET) >= 0);
});

test('one set of scrollers: every rule of the sheet lists the same ones, the chat and Team logs and the model menu among them', () => {
  assert.equal(sheetRules.length, 7, 'reset, lane, corner, thumb, hover, held and the fallback');
  for (const rule of sheetRules) assert.deepEqual(scrollersOf(rule.selector), SCROLLERS, rule.selector.slice(-60));
  for (const required of ['.inv-scroll-slim', '.chat-thread-scroll', '.team-scroll', '.composer-model-picker-list', '.conversation-groups', '.settings-content-scroll', '.wb-view-host']) {
    assert.ok(SCROLLERS.includes(required), required);
  }
  assert.equal(new Set(SCROLLERS).size, SCROLLERS.length, 'no scroller twice');
});

test('one source of the geometry and the thumb colours', () => {
  assertDeclares(css, ':root', {
    '--scrollbar-lane': '12px', '--scrollbar-inset': '3px', '--scrollbar-thumb-min': '32px',
    '--scrollbar-thumb-rest': '42%', '--scrollbar-thumb-hover': '65%', '--scrollbar-thumb-held': '84%',
  }, { sheet: 'styles/foundation-widget-tokens.css' });
  const decl = (suffix) => {
    const rule = sheetRules.find((candidate) => candidate.selector.endsWith(suffix) && /forced-colors: none/.test(candidate.at.join(' ')));
    assert.ok(rule, suffix);
    return Object.fromEntries(rule.declarations.map(([prop, value]) => [prop, value]));
  };
  assert.deepEqual(decl(')::-webkit-scrollbar'), { width: 'var(--scrollbar-lane)', height: 'var(--scrollbar-lane)', background: 'transparent' });
  const thumb = decl('::-webkit-scrollbar-thumb');
  assert.equal(thumb.border, 'var(--scrollbar-inset) solid transparent', 'the transparent border pads the 6px thumb and still takes the drag');
  assert.equal(thumb['background-clip'], 'padding-box');
  assert.equal(thumb['min-height'], 'var(--scrollbar-thumb-min)');
  assert.match(thumb['background-color'], /var\(--text-primary\) var\(--scrollbar-thumb-rest\)/);
  assert.match(decl('::-webkit-scrollbar-thumb:hover')['background-color'], /--scrollbar-thumb-hover/);
  assert.match(decl('::-webkit-scrollbar-thumb:active')['background-color'], /--scrollbar-thumb-held/);
  // In Chromium a non-auto scrollbar-width or scrollbar-color switches the pseudo-elements off.
  assert.deepEqual(decl(')'), { 'scrollbar-width': 'auto', 'scrollbar-color': 'auto' });
});

test('no scroller keeps its own scrollbar width, colour or pseudo-elements, and hovering or pressing the pane changes nothing', () => {
  const offenders = [];
  for (const scroller of SCROLLERS) {
    const subject = scroller.split(/\s+|>/).filter(Boolean).pop();
    const escaped = subject.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`${escaped}(?![\\w-])[^\\s>+~,]*(?:,|$)`);
    for (const rule of css.rulesMatching(pattern)) {
      if (rule.sheet === SHEET) continue;
      const scrollbarDecls = rule.declarations.filter(([prop, value]) => (prop === 'scrollbar-width' || prop === 'scrollbar-color') && value !== 'auto');
      if (scrollbarDecls.length || /::-webkit-scrollbar/.test(rule.selector)) offenders.push(`${rule.sheet}: ${rule.selector}`);
    }
  }
  assert.deepEqual(offenders, []);
});

async function openApp(context, setup, arg) {
  const page = await context.newPage();
  await page.route('**/*', (route) => (/\.m?js(\?|$)/.test(route.request().url()) ? route.abort() : route.continue()));
  await page.goto(pathToFileURL(path.join(__dirname, '..', 'index.html')).href);
  await page.evaluate(setup, arg);
  return page;
}

function fill() {
  document.getElementById('startupOverlay')?.remove();
  document.documentElement.dataset.palette = 'slate';
  const box = (className, extra) => {
    const el = document.createElement('div');
    el.className = className;
    el.style.cssText = `position: fixed; top: 0; left: 0; width: 240px; height: 160px; overflow: auto; ${extra || ''}`;
    el.innerHTML = '<div style="width: 900px; height: 900px"></div>';
    document.body.append(el);
    return el;
  };
  box('inv-scroll-slim probe-slim');
  box('chat-thread-scroll probe-thread');
  box('probe-thin', 'scrollbar-width: thin;');
}

const lanes = () => {
  const lane = (selector) => {
    const el = document.querySelector(selector);
    return { inline: el.offsetWidth - el.clientWidth, block: el.offsetHeight - el.clientHeight, width: getComputedStyle(el).scrollbarWidth };
  };
  return { pseudo: CSS.supports('selector(::-webkit-scrollbar)'), slim: lane('.probe-slim'), thread: lane('.probe-thread'), thin: lane('.probe-thin') };
};

test('in Chromium the lane is 12px on both axes, and the chat log takes the same lane', { skip: SKIP }, async () => {
  await withScrollbarBrowser(async (browser) => {
    const page = await openApp(browser, fill);
    const m = await page.evaluate(lanes);
    assert.equal(m.pseudo, true, 'the pseudo-element path is the one Chromium takes');
    assert.deepEqual(m.slim, { inline: 12, block: 12, width: 'auto' });
    assert.equal(m.thread.inline, 12);
    assert.ok(m.thin.inline > 0 && m.thin.inline <= 12, `a thin standard scrollbar measures ${m.thin.inline}px here`);
  });
});

test('forced colours: the system draws its own scrollbar', { skip: SKIP }, async () => {
  await withScrollbarBrowser(async (browser) => {
    const page = await openApp(browser, fill);
    await page.emulateMedia({ forcedColors: 'active' });
    const m = await page.evaluate(() => {
      const plain = document.createElement('div');
      plain.style.cssText = 'position: fixed; width: 240px; height: 160px; overflow: auto;';
      plain.innerHTML = '<div style="width: 900px; height: 900px"></div>';
      document.body.append(plain);
      const slim = document.querySelector('.probe-slim');
      return { slim: slim.offsetWidth - slim.clientWidth, plain: plain.offsetWidth - plain.clientWidth };
    });
    assert.equal(m.slim, m.plain, `the slim scroller (${m.slim}px) keeps the system scrollbar (${m.plain}px)`);
    assert.notEqual(m.plain, 0, 'scrollbars are drawn in this browser');
  });
});

// ── The recessed dropdown (owner pick B) ──────────────────────────────────────────────────────────────────────
const FIELDS = { sheet: 'styles/components/inventory-fields.css' };

test('the recessed field: base with 6% black, a neutral hover edge and an inset press at the lowest weight', () => {
  assertDeclares(css, '.inv-select-field-control', { '--inv-select-surface': 'color-mix(in srgb, var(--bg-base) 94%, black)', background: 'var(--inv-select-surface)' }, FIELDS);
  assertDeclares(css, '.inv-select-field-control:where(:hover:not(:disabled))', { 'border-color': /var\(--text-primary\) 42%/ }, FIELDS);
  assertDeclares(css, '.inv-select-field-control:where(:active:not(:disabled))', { 'box-shadow': /^inset 0 2px 3px/ }, FIELDS);
  assertDeclares(css, '.settings-field--row .inv-select-field-control', { 'background-color': 'var(--inv-select-surface)', 'border-radius': 'var(--settings-control-radius)' });
  const base = { ...FIELDS, at: /appearance: base-select/ };
  assertDeclares(css, '.inv-select-field-control::picker-icon', { width: '16px', 'margin-inline-start': 'auto', mask: /var\(--inv-disclosure-icon\)/ }, base);
  assertDeclares(css, '.inv-select-field-control::picker(select)', { padding: '5px', 'border-radius': '10px', 'margin-block': '6px', background: 'var(--surface-popover-background)' }, base);
  assertDeclares(css, '.inv-select-field-control option', { 'border-radius': 'var(--radius-sm)', 'min-block-size': '34px', background: 'transparent', 'font-weight': '400' }, base);
  assertDeclares(css, '.inv-select-field-control option::checkmark', { order: '1', 'margin-inline-start': 'auto' }, base);
  assertDeclares(css, '.inv-select-field-control option:hover:not(:disabled)', { background: /var\(--text-primary\) 7%/ }, base);
  assertDeclares(css, '.inv-select-field-control option:focus-visible', { 'outline-offset': '-2px' }, base);
  assert.deepEqual(css.rulesFor('.inv-select-field-control option:checked'), [], 'the saved choice gets no fill or weight: the check alone marks it');
});

function mountFields(markup) {
  document.getElementById('startupOverlay')?.remove();
  document.documentElement.dataset.palette = 'slate';
  const host = document.createElement('div');
  host.className = 'settings-view';
  host.style.cssText = 'position: fixed; inset: 0; padding: 40px; z-index: 99999; background: var(--bg-base)';
  host.innerHTML = markup;
  document.body.append(host);
  window.changes = 0;
  document.getElementById('field').addEventListener('change', () => { window.changes += 1; });
}

test('the real select keeps its value, change events and type-ahead; a long label ellipsizes beside one chevron', { skip: SKIP }, async () => {
  const selectField = require('../renderer/inventory/select-field');
  const markup = '<div style="width: 220px">' + selectField({ id: 'field', label: 'Default view', value: 'chats', options: [
    { value: 'home', label: 'Project Home' }, { value: 'chats', label: 'Project Chats' },
    { value: 'long', label: 'Channels and boards with a long pseudo-localized name [ÄÖÜ ẞ ẞ ẞ]' }, { value: 'archived', label: 'Archived', disabled: true }] }) + '</div>';
  await withScrollbarBrowser(async (context) => {
    const page = await openApp(context, mountFields, markup);
    const shown = () => page.evaluate(() => ({ value: document.getElementById('field').value, text: document.querySelector('#field selectedcontent')?.textContent, changes: window.changes }));
    const closed = await page.evaluate(() => {
      const select = document.getElementById('field');
      const icon = getComputedStyle(select, '::picker-icon');
      const native = select.cloneNode(true);
      native.id = 'nativeClone';
      native.style.setProperty('appearance', 'auto', 'important');
      select.after(native);
      const nativeHeight = native.getBoundingClientRect().height;
      native.remove();
      return { appearance: getComputedStyle(select).appearance, icons: icon.content !== 'none' ? 1 : 0, height: select.getBoundingClientRect().height, nativeHeight };
    });
    assert.equal(closed.appearance, 'base-select');
    assert.equal(closed.icons, 1, 'one chevron, the shared one');
    assert.ok(Math.abs(closed.height - closed.nativeHeight) <= 1, `the density stays: ${closed.height}px against the native ${closed.nativeHeight}px`);
    await page.focus('#field');
    await page.keyboard.press('p');
    assert.deepEqual(await shown(), { value: 'home', text: 'Project Home', changes: 1 }, 'type-ahead picks the first match and sends one change');
    await page.click('#field');
    await page.keyboard.press('Escape');
    assert.deepEqual(await shown(), { value: 'home', text: 'Project Home', changes: 1 }, 'Escape changes nothing');
    await page.click('#field');
    await page.click('option[value="archived"]', { force: true }).catch(() => {});
    assert.equal((await shown()).value, 'home', 'a disabled row is not chosen');
    await page.keyboard.press('Escape');
    await page.click('#field');
    await page.click('option[value="long"]');
    const after = await shown();
    assert.deepEqual([after.value, after.changes], ['long', 2], 'a mouse choice sends one change');
    const fit = await page.evaluate(() => {
      const select = document.getElementById('field');
      const content = select.querySelector('selectedcontent');
      const box = select.getBoundingClientRect();
      const text = content.getBoundingClientRect();
      return { clipped: content.scrollWidth > content.clientWidth, overflow: getComputedStyle(content).textOverflow, inside: text.right <= box.right - 16 - 8 };
    });
    assert.deepEqual(fit, { clipped: true, overflow: 'ellipsis', inside: true }, 'the label ellipsizes before the chevron slot');
  });
});

// ── Menus: the shared open surface, rows that react only while pointed at or pressed, one hairline per section ──
test('menu rows: 6px corners, a 7% hover and 16% press on enabled rows, a keyboard ring without a fill, a quiet danger hover', () => {
  assertDeclares(css, '.inv-context-menu', { padding: '5px', 'border-radius': '10px', border: '1px solid var(--border-strong)' });
  assertDeclares(css, '.inv-context-menu-item', { 'border-radius': 'var(--radius-sm)', 'min-height': '34px', padding: 'var(--space-3) var(--space-5)' });
  assertDeclares(css, '.inv-context-menu-item:hover:not(:disabled)', { background: /var\(--text-primary\) 7%/ });
  assertDeclares(css, '.inv-context-menu-item:active:not(:disabled)', { background: /var\(--text-primary\) 16%/ });
  assert.deepEqual(css.rulesMatching(/^\.inv-context-menu-item:is\(:hover, :focus-visible\)$/), [], 'keyboard focus is a ring, not a fill');
  assertDeclares(css, '.inv-context-menu-item--danger:hover:not(:disabled)', { background: /var\(--state-danger\) 12%/ });
  assertDeclares(css, '.inv-context-menu-item--icon', { 'min-height': '38px' });
  assert.deepEqual(css.rulesMatching(/aria-checked="true"\] \.inv-context-menu-text/), [], 'a checked row is not bolded');
  assertDeclares(css, '.inv-context-menu-separator', { margin: 'var(--space-2) 7px', background: 'var(--border-strong)' });
});

test('sections: a heading after a row draws one inset hairline; after a separator, or first, it draws none', { skip: SKIP }, async () => {
  await withScrollbarBrowser(async (context) => {
    const page = await openApp(context, () => { document.getElementById('startupOverlay')?.remove(); });
    await page.addScriptTag({ content: require('node:fs').readFileSync(path.join(__dirname, '..', 'renderer/inventory/context-menu.js'), 'utf8') });
    const lines = await page.evaluate(() => {
      window.inventoryContextMenu.show({ anchorX: 40, anchorY: 40, heading: 'Notify me about', items: [
        { label: 'All messages', checked: false }, { label: 'Mentions only', checked: true },
        { heading: 'Project' }, { label: 'Copy project link' },
        { separator: true }, { heading: 'Danger zone' }, { label: 'Leave project', danger: true }, { label: 'Transfer ownership', disabled: true }] });
      const line = (el) => getComputedStyle(el, '::before').content !== 'none';
      return [...document.querySelectorAll('.inv-context-menu > .inv-context-menu-heading')].map((el) => [el.textContent, line(el)]);
    });
    assert.deepEqual(lines, [['Notify me about', false], ['Project', true], ['Danger zone', false]]);
  });
});
