/* global document, window, getComputedStyle */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { JSDOM } = require('jsdom');
const { SKIP } = require('./helpers/composer-layout-harness');
const { withSharedBrowser, closeSharedBrowser } = require('./helpers/layout-shared-browser');
const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

test.after(closeSharedBrowser);

const repoRoot = path.join(__dirname, '..');

function readRepoFile(relativePath) {
  return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

const SHELL = { sheet: 'styles/chat-composer-shell-v2.css' };

test('composer model carrier shells remain hidden beneath author styles', () => {
  const css = loadCascade();

  assertDeclares(css, '.composer-model-popover .composer-select-shell[hidden]', { display: 'none' }, SHELL);
  assertDeclares(css, '.composer-model-carriers[hidden]', { display: 'none' }, SHELL);
  assert.equal(css.values('.composer-model-popover .composer-select-shell', 'display', SHELL).includes('flex'), false);
  assert.deepEqual(css.rulesMatching(/\.composer-model-popover-source/, SHELL).map((rule) => rule.selector), []);
});

test('composer model pill labels truncate within the rail', () => {
  const css = loadCascade();

  assertDeclares(css, '.composer-model-pill .inv-chip-label', { 'max-width': /\S/, 'text-overflow': 'ellipsis' }, { ...SHELL, at: null });
});

// Seen live: seven effort choices beside the label ran past the popover and were cut off.
test('the thinking row wraps so no effort choice is cut off', () => {
  const css = loadCascade();

  assertDeclares(css, '.composer-model-picker-thinking', { 'flex-wrap': 'wrap' }, SHELL);
  // The row is the shared segmented control (row 250); the option keeps its nowrap from inventory-segmented.css.
  assertDeclares(css, '.composer-model-picker-segments.inv-segmented', { 'flex-wrap': 'wrap', 'max-width': '100%' }, SHELL);
  assertDeclares(css, '.inv-segmented-option', { 'white-space': 'nowrap' });
  assertDeclares(css, '.composer-model-picker-segments:has(> .inv-segmented-option:nth-of-type(6))', { flex: '1 1 100%' }, SHELL);
  assertDeclares(css, '.composer-model-picker-segments:has(> .inv-segmented-option:nth-of-type(7)) .inv-segmented-option', { 'padding-inline': 'var(--space-2)' }, SHELL);
  assert.deepEqual(css.rulesMatching(/\.composer-model-picker-segment(?!s)/).map((rule) => rule.selector), [], 'no private segment styling is left');
});

test('composer model popover contains the picker before hidden select carriers', () => {
  const html = readRepoFile('index.html');
  const dom = new JSDOM(html);
  const popover = dom.window.document.getElementById('composerModelPopover');
  const children = Array.from(popover.children);

  assert.ok(children[0].matches('div.composer-model-picker[data-composer-model-picker]'));
  assert.ok(children[1].matches('div.composer-model-carriers[hidden]'));
  assert.ok(children[1].querySelector('#composerModelSelect'));
  assert.ok(children[1].querySelector('#composerEffortSelect'));
  for (const retired of [
    'composerModelSource',
    'composerEffortSource',
    'composer-model-popover-source',
  ]) {
    assert.doesNotMatch(html, new RegExp(retired));
  }

  dom.window.close();
});

/* The real stylesheets in headless Chromium: the open model menu in the composer, filled like the picker fills it
 * (search, a list with team headings and their notes, a seven-step thinking ladder, the footer). */
async function openModelMenu(browser, { width, height }) {
  const page = await browser.newPage({ viewport: { width, height }, bypassCSP: true });
  await page.route('**/*', (route) => (/\.m?js(\?|$)/.test(route.request().url()) ? route.abort() : route.continue()));
  await page.goto(require('node:url').pathToFileURL(path.join(repoRoot, 'index.html')).href);
  for (const file of ['shared/string-utils.js', 'renderer/inventory/chip.js']) {
    await page.addScriptTag({ content: readRepoFile(file) });
  }
  await page.evaluate(() => {
    document.getElementById('startupOverlay')?.remove();
    document.documentElement.dataset.palette = 'darkroom';
    document.getElementById('composerModelPillSlot').insertAdjacentHTML('afterbegin',
      window.inventoryChip({ id: 'composer-model', label: 'Qwen3.8-27B', hasPopup: true, className: 'composer-model-pill' }));
    const option = (name) => '<button type="button" class="composer-model-picker-option"><span class="composer-model-picker-name">'
      + `<span class="composer-model-picker-family">${name}</span><span class="composer-model-picker-tag"> \u00b7 Q4_K_M</span></span></button>`;
    const group = (title, count) => `<div class="composer-model-picker-group">${title}</div>`
      + '<div class="composer-model-picker-group-note">The host and the answering PC can read your prompts, so keep private work on your own models.</div>'
      + Array.from({ length: count }, (_, index) => option(`${title} ${index}`)).join('');
    const efforts = ['Default', 'Off', 'Minimal', 'Low', 'Medium', 'High', 'Max']
      .map((name) => `<button type="button" role="radio" class="inv-segmented-option">${name}</button>`).join('');
    document.querySelector('[data-composer-model-picker]').innerHTML = '<div class="composer-model-picker-search">'
      + '<input type="search" id="probeSearch" class="composer-model-picker-search-field" placeholder="Search models"></div>'
      + `<div class="composer-model-picker-list" role="listbox">${option('Default')}${group('On this PC', 8)}${group('From your teams', 6)}${group('Cloud', 6)}</div>`
      + `<div class="composer-model-picker-thinking"><span class="composer-model-picker-thinking-label">Thinking</span><div class="inv-segmented composer-model-picker-segments" role="radiogroup">${efforts}</div></div>`
      + '<div class="inv-popover-footer">Applies to this chat. Defaults live in Settings.</div>';
    document.getElementById('composerModelPopover').hidden = false;
  });
  // Measure a settled page: on a busy machine a transition still running, or web fonts landing late,
  // moved the menu 3px between two reads (seen at the full gate, 2026-12-05). Layout is what is tested.
  await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; animation: none !important; }' });
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((resolve) => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve)));
  });
  return page;
}

const measureModelMenu = (page) => page.evaluate(() => {
  const top = (node) => node.getBoundingClientRect().top;
  const list = document.querySelector('.composer-model-picker-list');
  return {
    railBottom: document.querySelector('.titlebar').getBoundingClientRect().bottom,
    searchTop: top(document.getElementById('probeSearch')),
    popoverTop: top(document.getElementById('composerModelPopover')),
    listHeight: list.getBoundingClientRect().height,
    listCap: Number.parseFloat(getComputedStyle(list).maxHeight),
    listScrolls: list.scrollHeight > list.clientHeight,
    footerBottom: document.querySelector('#composerModelPopover .inv-popover-footer').getBoundingClientRect().bottom,
    popoverBottom: document.getElementById('composerModelPopover').getBoundingClientRect().bottom,
  };
});

// Seen live (2026-11-25, 1024 by 720): the menu's search field sat under the top rail.
test('the model menu stays below the top rail and its list scrolls in what is left', { skip: SKIP }, async () => {
  await withSharedBrowser(async (browser) => {
    for (const height of [720, 600]) {
      const page = await openModelMenu(browser, { width: 1024, height });
      const m = await measureModelMenu(page);
      assert.ok(m.popoverTop >= m.railBottom, `${height}px tall: the menu top (${m.popoverTop}) is below the top rail (${m.railBottom})`);
      assert.ok(m.searchTop >= m.railBottom, `${height}px tall: the search field (${m.searchTop}) is below the top rail (${m.railBottom})`);
      assert.ok(m.listScrolls, `${height}px tall: the list scrolls inside the menu`);
      assert.ok(m.footerBottom <= m.popoverBottom, `${height}px tall: the footer stays inside the menu`);
    }
  });
});

test('a tall window leaves the model menu as it was: the list keeps its 320px cap', { skip: SKIP }, async () => {
  await withSharedBrowser(async (browser) => {
    const page = await openModelMenu(browser, { width: 1024, height: 1400 });
    const m = await measureModelMenu(page);
    assert.equal(m.listCap, 320);
    assert.ok(m.listHeight > 300 && m.listHeight <= m.listCap, `the list is ${m.listHeight}px tall, not squeezed`);
    assert.ok(m.searchTop >= m.railBottom);
  });
});

// The stylesheet's limit reserves 190px for the composer below the menu. A composer foot taller than that (a wrapped
// bar, a hint on its own row) lifts the pill, and the menu with it, back over the top rail; the room measured when the
// menu opens (fitMenuRoom) holds it under the rail whatever stands below.
test('a taller composer foot: the measured room keeps the model menu below the top rail', { skip: SKIP }, async () => {
  assertDeclares(loadCascade(), '.composer-model-popover',
    { 'max-block-size': 'var(--composer-model-popover-room, calc(100dvh - var(--titlebar-height) - 190px))' }, SHELL);
  await withSharedBrowser(async (browser) => {
    const page = await openModelMenu(browser, { width: 1024, height: 720 });
    await page.addScriptTag({ content: readRepoFile('renderer/chat/renderer-composer-model-picker-utils.js') });
    await page.evaluate(() => {
      const foot = document.createElement('div');
      foot.style.cssText = 'block-size: 180px; flex: none;';
      document.querySelector('#composerModelPillSlot').closest('.composer-toolbar').after(foot);
      return new Promise((resolve) => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve)));
    });
    const before = await measureModelMenu(page);
    assert.ok(before.popoverTop < before.railBottom, `the fixed 190px no longer fits: the menu top is ${before.popoverTop}, the rail ends at ${before.railBottom}`);
    const room = await page.evaluate(() => window.rendererComposerModelPickerUtils.fitMenuRoom(document.getElementById('composerModelPopover')));
    const m = await measureModelMenu(page);
    assert.equal(room, Math.floor(before.popoverBottom - before.railBottom - 8), 'from the rail to the menu\'s bottom edge, less the margin');
    assert.ok(m.popoverTop >= m.railBottom, `the menu top (${m.popoverTop}) is below the top rail (${m.railBottom})`);
    assert.ok(m.listScrolls && m.footerBottom <= m.popoverBottom, 'the list scrolls and the footer stays inside');
    // A hidden menu measures nothing: the limit goes back to the stylesheet's.
    const cleared = await page.evaluate(() => {
      const menu = document.getElementById('composerModelPopover');
      menu.hidden = true;
      return [window.rendererComposerModelPickerUtils.fitMenuRoom(menu), menu.style.getPropertyValue('--composer-model-popover-room')];
    });
    assert.deepEqual(cleared, [0, '']);
  });
});

// Row 255: inset rounded choices, the saved one marked by its check alone, a reserved check slot, one hairline per
// later group, and the shared slim scrollbar on the list.
test('choice rows: inset, rounded, no fill on the saved row, the same hover and press on every enabled row', () => {
  const css = loadCascade();
  assert.deepEqual(css.values('.composer-model-picker-list', 'margin', SHELL), [], 'the list no longer bleeds past the popover padding');
  assertDeclares(css, '.composer-model-picker-option', { 'border-radius': 'var(--radius-sm)', 'min-height': '34px', 'padding-inline': 'var(--space-5) calc(var(--space-5) + 16px + var(--space-3))' }, SHELL);
  assertDeclares(css, '.composer-model-picker-option + .composer-model-picker-option', { 'margin-top': 'var(--space-1)' }, SHELL);
  assertDeclares(css, '.composer-model-picker-option:hover:not(:disabled)', { background: 'color-mix(in srgb, var(--text-primary) 7%, transparent)' }, SHELL);
  assertDeclares(css, '.composer-model-picker-option:active:not(:disabled)', { background: 'color-mix(in srgb, var(--text-primary) 16%, transparent)' }, SHELL);
  assert.deepEqual(css.rulesFor('.composer-model-picker-option.is-active', SHELL), [], 'no persistent fill on the saved row');
  assertDeclares(css, '.composer-model-picker-check', { position: 'absolute', 'inset-inline-end': 'var(--space-5)', width: '16px' }, SHELL);
  assertDeclares(css, '.composer-model-picker-option:focus-visible', { 'outline-offset': '-2px' }, SHELL);
  assertDeclares(css, '.composer-model-picker-group--divided::before', { inset: '0 7px auto', 'border-top': '1px solid var(--border-strong)' }, SHELL);
});

test('a long name, its metadata, the check and the scrollbar fit in one row', { skip: SKIP }, async () => {
  await withSharedBrowser(async (browser) => {
    const page = await openModelMenu(browser, { width: 1024, height: 720 });
    const m = await page.evaluate(() => {
      const row = document.querySelector('.composer-model-picker-list .composer-model-picker-option:nth-of-type(3)');
      row.classList.add('is-active');
      row.querySelector('.composer-model-picker-family').textContent = 'an-extremely-long-model-family-name-for-the-check';
      row.insertAdjacentHTML('beforeend', '<span class="composer-model-picker-meta"><span class="composer-model-picker-size">19.4 GB</span>'
        + '<span class="composer-model-picker-check" aria-hidden="true">&#10003;</span></span>');
      const box = (el) => el.getBoundingClientRect();
      const name = box(row.querySelector('.composer-model-picker-name'));
      const size = box(row.querySelector('.composer-model-picker-size'));
      const check = box(row.querySelector('.composer-model-picker-check'));
      const rowBox = box(row);
      return { nameRight: name.right, sizeLeft: size.left, sizeRight: size.right, checkLeft: check.left, checkRight: check.right, rowRight: rowBox.right,
        height: rowBox.height, ellipsis: getComputedStyle(row.querySelector('.composer-model-picker-name')).textOverflow,
        background: getComputedStyle(row).backgroundColor };
    });
    assert.ok(m.nameRight <= m.sizeLeft && m.sizeRight <= m.checkLeft && m.checkRight <= m.rowRight, JSON.stringify(m));
    assert.equal(m.ellipsis, 'ellipsis');
    assert.ok(m.height >= 34);
    assert.equal(m.background, 'rgba(0, 0, 0, 0)', 'the saved row has no fill at rest');
  });
});
