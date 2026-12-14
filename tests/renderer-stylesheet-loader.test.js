// new-test-file: renderer/shared/stylesheet-loader-utils.js is a new surface (row 236 W1.1); the per-group
// reveal cases sit here too because each one drives the real loader against the real index.html slots.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const loader = require('../renderer/shared/stylesheet-loader-utils');
const manifest = require('../renderer/shared/stylesheet-manifest');
const { createLifecycleAppearanceUtils } = require('../renderer/shell/renderer-lifecycle-appearance-utils');
const { ensureTeamAssets } = require('../renderer/team/renderer-team-tab-gate');

const INDEX_HTML = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');

// The real index.html, parsed only (no script runs), so the slots are the shipped ones.
function page(t, markup = INDEX_HTML) {
  const dom = new JSDOM(markup, { url: 'http://localhost/index.html' });
  t.after(() => dom.window.close());
  loader._resetForTests();
  const doc = dom.window.document;
  const sheet = (href) => doc.querySelector(`link[data-jenny-css="${href}"]`);
  const settle = (href, type = 'load') => sheet(href).dispatchEvent(new dom.window.Event(type));
  // The loader as the renderer sees it (globalThis.stylesheetLoaderUtils), aimed at this page.
  const at = (options) => ({ ...options, document: doc });
  const bound = {
    ensureStylesheet: (href, options) => loader.ensureStylesheet(href, at(options)),
    ensureStylesheets: (hrefs, options) => loader.ensureStylesheets(hrefs, at(options)),
    ensureGroup: (group) => loader.ensureGroup(group, at()),
    isGroupReady: (group) => loader.isGroupReady(group, at()),
    ensurePaletteStylesheet: (paletteId) => loader.ensurePaletteStylesheet(paletteId, at()),
    isPaletteStylesheetReady: (paletteId) => loader.isPaletteStylesheetReady(paletteId, at()),
  };
  return { dom, doc, sheet, settle, bound };
}

function slotOrder(doc) {
  return [...doc.querySelectorAll('link[data-jenny-css], meta[data-jenny-css-slot]')]
    .map((node) => node.getAttribute('data-jenny-css') || `[${node.getAttribute('data-jenny-css-slot')}]`);
}

function quietWarnings(t) {
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args);
  t.after(() => { console.warn = original; });
  return warnings;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test('a sheet loads once: concurrent and repeat requests share one <link> after its slot', async (t) => {
  const { doc, sheet, settle } = page(t);
  const first = loader.ensureStylesheet('styles/palette-slate.css', { document: doc });
  const second = loader.ensureStylesheet('./styles/palette-slate.css', { document: doc });
  assert.equal(first, second, 'one in-flight promise');
  assert.equal(doc.querySelectorAll('link[data-jenny-css="styles/palette-slate.css"]').length, 1);
  assert.equal(sheet('styles/palette-slate.css').previousElementSibling.getAttribute('data-jenny-css-slot'), 'after-motion');
  assert.equal(loader.isStylesheetReady('styles/palette-slate.css', { document: doc }), false);
  settle('styles/palette-slate.css');
  assert.equal(await first, true);
  assert.equal(loader.isStylesheetReady('styles/palette-slate.css', { document: doc }), true);
  assert.equal(await loader.ensureStylesheet('styles/palette-slate.css', { document: doc }), true);
  assert.equal(doc.querySelectorAll('link[data-jenny-css="styles/palette-slate.css"]').length, 1);
});

test('sheets land in manifest order inside and across slots, whatever order they are asked for', (t) => {
  const { doc } = page(t);
  const lazySheets = manifest.CASCADE.filter((entry) => entry.slot).map((entry) => entry.href);
  // Asked for in an order unlike the cascade: every second sheet backwards, then the rest.
  [...lazySheets.filter((_, index) => index % 2).reverse(), ...lazySheets.filter((_, index) => !(index % 2))]
    .forEach((href) => loader.ensureStylesheet(href, { document: doc }));
  const links = [...doc.querySelectorAll('body link[rel="stylesheet"]')].map((link) => link.getAttribute('href'));
  // The boot links (containers included) and every lazy sheet, interleaved exactly as the manifest lists them.
  assert.deepEqual(links, manifest.CASCADE.filter((entry) => entry.slot || entry.via === manifest.LINK).map((entry) => entry.href));
  assert.ok(links.indexOf('styles/team-chat-shell.css') < links.indexOf('styles/foundation-widget-tokens.css'), 'Team sheets stay ahead of the boot sheets');
  assert.ok(links.indexOf('styles/ide-debug.css') < links.indexOf('styles/boot-core-3.css'), 'a lazy run sits right after its anchor link');
});

test('a failed sheet resolves false, is logged once and counts as settled', async (t) => {
  const warnings = quietWarnings(t);
  const { doc, settle } = page(t);
  const pending = loader.ensureGroup('settings', { document: doc });
  settle('styles/settings-mcp-servers.css', 'error');
  for (const href of manifest.groupSheets('settings').filter((name) => name !== 'styles/settings-mcp-servers.css')) settle(href);
  assert.equal(await pending, false);
  assert.equal(loader.isGroupReady('settings', { document: doc }), true, 'nothing waits on it again');
  assert.equal(await loader.ensureStylesheet('styles/settings-mcp-servers.css', { document: doc }), false);
  assert.equal(warnings.filter(([, event]) => event === 'stylesheet_load_failed').length, 1);
});

test('a request made while the page is parsing waits for its slot, then for the end of parsing', async (t) => {
  quietWarnings(t);
  const { dom, doc } = page(t, '<!doctype html><html><head></head><body><div id="startupOverlay"></div></body></html>');
  Object.defineProperty(doc, 'readyState', { configurable: true, value: 'loading' });
  const palette = loader.ensurePaletteStylesheet('chalk', { document: doc });
  const orphan = loader.ensureStylesheet('styles/data-lifecycle.css', { document: doc });
  assert.equal(doc.querySelector('link[data-jenny-css]'), null, 'nothing is placed before its slot exists');
  const anchor = doc.createElement('meta');
  anchor.setAttribute('data-jenny-css-slot', 'after-motion');
  doc.body.appendChild(anchor);
  await flush();
  assert.equal(anchor.nextElementSibling.getAttribute('data-jenny-css'), 'styles/palette-chalk.css');
  doc.dispatchEvent(new dom.window.Event('DOMContentLoaded'));
  assert.equal(doc.head.querySelector('link[data-jenny-css]').getAttribute('href'), 'styles/data-lifecycle.css', 'no slot: appended to <head>');
  assert.equal(await orphan, true, 'and not waited for');
  anchor.nextElementSibling.dispatchEvent(new dom.window.Event('load'));
  assert.equal(await palette, true);
});

test('an existing link counts as loaded, a marker attribute is set, and each document has its own sheets', async (t) => {
  const { doc } = page(t);
  const other = page(t).doc;
  const existing = doc.createElement('link');
  existing.rel = 'stylesheet';
  existing.setAttribute('href', 'styles/team-settings.css');
  doc.head.appendChild(existing);
  assert.equal(loader.isStylesheetReady('styles/team-settings.css', { document: doc }), true);
  assert.equal(await loader.ensureStylesheet('styles/team-settings.css', { document: doc }), true);
  assert.equal(doc.querySelectorAll('link[href="styles/team-settings.css"]').length, 1);
  loader.ensureStylesheet('styles/team-settings.css', { document: other, marker: 'data-team-style' });
  assert.equal(other.querySelector('link[data-team-style="styles/team-settings.css"]').getAttribute('data-jenny-css-slot'), 'before-core');
  assert.equal(await loader.ensureStylesheet('', { document: doc }), false);
  assert.equal(loader.isPaletteStylesheetReady('midnight', { document: doc }), true, 'Midnight has no sheet');
  assert.equal(await loader.ensureStylesheet('styles/not-in-the-manifest.css', { document: doc }), false);
});

for (const [viewId, view] of Object.entries(manifest.VIEW_GROUPS)) {
  test(`group ${view.group}: the ${viewId} view stays hidden until its sheets load, and shows when one fails`, async (t) => {
    quietWarnings(t);
    const { doc, settle } = page(t);
    const element = doc.getElementById(view.element);
    const held = loader.holdViewUntilStyled(viewId, { document: doc });
    assert.equal(element.style.visibility, 'hidden');
    const sheets = manifest.groupSheets(view.group);
    assert.ok(sheets.length > 0);
    sheets.slice(1).forEach((href) => settle(href));
    await flush();
    assert.equal(element.style.visibility, 'hidden', 'one sheet still loading');
    settle(sheets[0], 'error');
    assert.equal(await held, false);
    assert.equal(element.style.visibility, '', 'a failed sheet still lets the view show');
    assert.equal(loader.holdViewUntilStyled(viewId, { document: doc }), null, 'a styled view is not held again');
    assert.equal(loader.holdViewUntilStyled('chat', { document: doc }), null, 'a boot view is never held');
  });
}

for (const viewId of ['home', 'ide', 'logs']) {
  test(`boot: a profile restored into ${viewId} loads its group under the curtain`, async (t) => {
    const { doc, settle } = page(t);
    const waiting = loader.whenBootStyled('midnight', viewId, { document: doc });
    let done = false;
    waiting.then(() => { done = true; });
    const sheets = manifest.groupSheets(manifest.VIEW_GROUPS[viewId].group);
    sheets.slice(0, -1).forEach((href) => settle(href));
    await flush();
    assert.equal(done, false, 'the curtain waits for the last sheet');
    settle(sheets[sheets.length - 1]);
    assert.equal(await waiting, true);
  });
}

test('boot: the curtain waits for the active palette and a restored lazy view, and for nothing else', async (t) => {
  const { doc, settle } = page(t);
  assert.equal(loader.whenBootStyled('midnight', 'chat', { document: doc }), null);
  const waiting = loader.whenBootStyled('obsidian', 'settings', { document: doc });
  let done = false;
  waiting.then(() => { done = true; });
  manifest.groupSheets('settings').forEach((href) => settle(href));
  await flush();
  assert.equal(done, false, 'the palette is still loading');
  settle('styles/palette-obsidian.css');
  assert.equal(await waiting, true);
  assert.equal(loader.whenBootStyled('obsidian', 'settings', { document: doc }), null);
});

function appearanceHarness(t, bound) {
  const applied = [];
  const state = { ui: { appearance: { paletteId: 'midnight' } } };
  const previous = globalThis.stylesheetLoaderUtils;
  globalThis.stylesheetLoaderUtils = bound;
  t.after(() => { globalThis.stylesheetLoaderUtils = previous; });
  const utils = createLifecycleAppearanceUtils({
    state,
    callbacks: {
      normalizeAppearancePreferences: (value) => ({ ...value }),
      applyAppearanceToDocument: (_doc, value) => { applied.push(value.paletteId); return { ...value }; },
      saveStoredAppearancePreferences: (_storage, value) => ({ ...value }),
    },
    window: { localStorage: {} },
    document: {},
  });
  return { applied, state, utils };
}

for (const outcome of ['load', 'error']) {
  test(`group palettes: a switch paints nothing until the palette sheet settles (${outcome})`, async (t) => {
    if (outcome === 'error') quietWarnings(t);
    const { bound, settle } = page(t);
    const { applied, state, utils } = appearanceHarness(t, bound);
    const result = utils.applyAppearancePreferences({ paletteId: 'pewter' });
    assert.equal(result.paletteId, 'pewter', 'the choice is saved and reported at once');
    assert.equal(state.ui.appearance.paletteId, 'pewter');
    assert.deepEqual(applied, [], 'the document keeps the old palette meanwhile');
    settle('styles/palette-pewter.css', outcome);
    await flush();
    assert.deepEqual(applied, ['pewter']);
    utils.applyAppearancePreferences({ paletteId: 'pewter', fontScaleId: 'large' });
    assert.deepEqual(applied, ['pewter', 'pewter'], 'a loaded palette applies at once');
  });
}

test('group palettes: a later choice replaces one still waiting for its sheet', async (t) => {
  const { bound, settle } = page(t);
  const { applied, utils } = appearanceHarness(t, bound);
  utils.applyAppearancePreferences({ paletteId: 'rocko' });
  utils.applyAppearancePreferences({ paletteId: 'midnight' });
  assert.deepEqual(applied, ['midnight']);
  settle('styles/palette-rocko.css');
  await flush();
  assert.deepEqual(applied, ['midnight'], 'the replaced choice never paints');
});

function katexHarness(t, bound) {
  const previous = { window: global.window, scriptLoaderUtils: global.scriptLoaderUtils, sheets: globalThis.stylesheetLoaderUtils };
  const requested = [];
  global.window = { location: { href: 'http://localhost/' } };
  global.scriptLoaderUtils = {
    ensureScript({ src, isReady }) {
      requested.push(src);
      global.window.katex = { renderToString: () => '' };
      return Promise.resolve(Boolean(isReady()));
    },
  };
  globalThis.stylesheetLoaderUtils = bound;
  t.after(() => {
    global.window = previous.window;
    global.scriptLoaderUtils = previous.scriptLoaderUtils;
    globalThis.stylesheetLoaderUtils = previous.sheets;
  });
  delete require.cache[require.resolve('../renderer/shared/renderer-katex-runtime-loader')];
  return { requested, katex: require('../renderer/shared/renderer-katex-runtime-loader') };
}

for (const outcome of ['load', 'error']) {
  test(`group katex: no formula engine loads before the KaTeX sheet settles (${outcome})`, async (t) => {
    if (outcome === 'error') quietWarnings(t);
    const { bound, settle } = page(t);
    const { requested, katex } = katexHarness(t, bound);
    const pending = katex.ensureKatexRuntime();
    await flush();
    assert.deepEqual(requested, [], 'the engine (and so every typeset) waits for the sheet');
    settle('node_modules/katex/dist/katex.min.css', outcome);
    assert.equal(await pending, true);
    assert.equal(requested.length, 1);
  });
}

for (const outcome of ['load', 'error']) {
  test(`group team: ensureTeamAssets resolves only once the team sheets settle (${outcome})`, async (t) => {
    if (outcome === 'error') quietWarnings(t);
    const { doc, bound, settle } = page(t);
    const windowRef = { document: doc, stylesheetLoaderUtils: bound, rendererTeamTab: {} };
    windowRef.scriptLoaderUtils = { ensureScript: () => Promise.resolve(true) };
    let done = false;
    const pending = ensureTeamAssets({ windowRef, scripts: [['renderer/team/renderer-team-tab.js', 'rendererTeamTab']], styles: ['styles/team-tab.css', 'styles/team-chat-shell.css'] });
    pending.then(() => { done = true; });
    await flush();
    assert.equal(done, false, 'the Team view waits for its sheets');
    assert.equal(doc.querySelector('link[data-team-style="styles/team-tab.css"]').getAttribute('data-jenny-css-slot'), 'before-core');
    settle('styles/team-tab.css', outcome);
    settle('styles/team-chat-shell.css');
    assert.equal(await pending, true, 'a failed sheet still lets the view show');
  });
}

for (const outcome of ['load', 'error']) {
  test(`group terminal: the xterm runtime is not ready before xterm.css settles (${outcome})`, async (t) => {
    if (outcome === 'error') quietWarnings(t);
    const { doc, bound, settle } = page(t);
    const previous = { window: global.window, scriptLoaderUtils: global.scriptLoaderUtils, sheets: globalThis.stylesheetLoaderUtils };
    // No document on this window: the terminal theme sheet is skipped, so only xterm.css is waited for.
    global.window = { location: { href: 'http://localhost/' } };
    global.scriptLoaderUtils = {
      ensureScript({ src, isReady }) {
        if (src.includes('@xterm/xterm/lib/xterm.js')) global.window.Terminal = function FakeTerminal() {};
        if (src.includes('addon-fit')) global.window.FitAddon = { FitAddon: function FakeFitAddon() {} };
        return Promise.resolve(Boolean(isReady()));
      },
    };
    globalThis.stylesheetLoaderUtils = bound;
    t.after(() => {
      global.window = previous.window;
      global.scriptLoaderUtils = previous.scriptLoaderUtils;
      globalThis.stylesheetLoaderUtils = previous.sheets;
    });
    delete require.cache[require.resolve('../renderer/features/renderer-ide-xterm-loader')];
    const xterm = require('../renderer/features/renderer-ide-xterm-loader');
    let done = false;
    const pending = xterm.ensureXtermRuntime().then((ok) => { done = true; return ok; });
    await flush();
    assert.equal(done, false, 'Start waits for the terminal sheet');
    assert.equal(doc.querySelector('link[data-jenny-css="node_modules/@xterm/xterm/css/xterm.css"]').getAttribute('data-jenny-css-slot'), 'tail');
    settle('node_modules/@xterm/xterm/css/xterm.css', outcome);
    assert.equal(await pending, true, 'a failed sheet still lets the terminal start');
  });
}

test('boot: theme-bootstrap.js asks for the active palette sheet only', () => {
  const appearanceUtils = require('../shared/appearance-utils');
  const values = new Map();
  const storage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)), removeItem: (key) => values.delete(key) };
  appearanceUtils.saveAppearancePreferences(storage, { paletteId: 'aurora' });
  const documentElement = { dataset: {}, style: { setProperty() {}, removeProperty() {} } };
  const requested = [];
  const scope = {
    appearanceUtils,
    localStorage: storage,
    location: { search: '' },
    document: { documentElement },
    URLSearchParams,
    stylesheetLoaderUtils: { ensurePaletteStylesheet: (paletteId) => { requested.push(paletteId); return Promise.resolve(true); } },
  };
  const source = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'shared', 'theme-bootstrap.js'), 'utf8');
  require('node:vm').runInNewContext(`(function () { var globalThis = this; ${source} }).call(scope)`, { scope, URLSearchParams });
  assert.equal(documentElement.dataset.palette, 'aurora');
  assert.deepEqual(requested, ['aurora']);
});
