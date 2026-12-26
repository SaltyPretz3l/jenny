'use strict';

// The desktop's themes on the phone (row 229). Which themes there are, and each one's scheme and base colour,
// come from the desktop's own list (shared/appearance-utils.js). Slate and Chalk are part of styles.css and
// Midnight is foundation.css itself; every other theme is one sheet, /themes/<id>.css, loaded when it is shown.
const appearance = require('../../shared/appearance-utils');

const THEME_IDS = Object.freeze(appearance.getPalettePresets().map((preset) => preset.id));
const BUILT_IN = Object.freeze(['midnight', 'slate', 'chalk']);
// A sheet that could not be loaded (the PC was away) is asked for again after this long, at the next change of state.
const RETRY_MS = 30_000;
// By document: the sheet on its way, and the theme whose sheet last failed to load, and when.
const loads = new WeakMap();

function isThemeId(id) {
  return THEME_IDS.includes(id);
}

// Null for a theme that needs no sheet, and for anything that is not a theme: the address is only ever built
// from the closed list.
function themeSheetHref(id) {
  return isThemeId(id) && !BUILT_IN.includes(id) ? `/themes/${id}.css` : null;
}

function showPalette(doc, id) {
  doc.documentElement.setAttribute('data-palette', id);
  // The widget tokens have a light set of their own, keyed on the scheme.
  doc.documentElement.setAttribute('data-scheme', appearance.resolvePaletteScheme(id));
  const meta = doc.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', appearance.resolvePaletteBootColors(id).bg);
}

// Shows `id`, loading its sheet first so the page is never drawn without one. `fallback` is a theme that needs
// no sheet, shown when this one cannot be loaded. Called on every change of state, so asking again is free.
function applyPalette(doc, id, fallback, now = Date.now) {
  let load = loads.get(doc);
  if (!load) {
    load = { pending: null, failed: '', failedAt: 0 };
    loads.set(doc, load);
  }
  const href = themeSheetHref(id);
  if (load.pending) {
    if (load.pending.getAttribute('href') === href) return;
    // Something else was asked for since: the last one asked for wins.
    load.pending.remove();
    load.pending = null;
  }
  if (load.failed && (load.failed !== id || now() - load.failedAt >= RETRY_MS)) load.failed = '';
  if (load.failed) { showPalette(doc, fallback); return; }
  const current = doc.getElementById('rp-theme');
  if (!href || (current && current.getAttribute('href') === href)) { showPalette(doc, id); return; }
  const link = doc.createElement('link');
  link.setAttribute('rel', 'stylesheet');
  link.setAttribute('href', href);
  link.addEventListener('load', () => {
    if (load.pending !== link) return;
    load.pending = null;
    const old = doc.getElementById('rp-theme');
    if (old) old.remove();
    link.id = 'rp-theme';
    showPalette(doc, id);
  });
  link.addEventListener('error', () => {
    if (load.pending !== link) return;
    load.pending = null;
    load.failed = id;
    load.failedAt = now();
    link.remove();
    showPalette(doc, fallback);
  });
  load.pending = link;
  doc.head.appendChild(link);
}

module.exports = { THEME_IDS, isThemeId, themeSheetHref, applyPalette };
