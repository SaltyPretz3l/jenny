'use strict';

// Loads the built Remote Control phone page (build/remote) into memory once, so the
// remote HTTP server never touches the disk per request. Backed by the shared
// allowlisted static-asset loader in services/host/http-primitives.js.
const nodeFs = require('node:fs');
const zlib = require('node:zlib');
const { getPalettePresets } = require('../../shared/appearance-utils');
const { DEFAULT_MAX_STATIC_BYTES, loadStaticAssetMap } = require('../host/http-primitives');

const SCRIPT_TYPE = 'text/javascript; charset=utf-8';
const STYLE_TYPE = 'text/css; charset=utf-8';
// The themes that have a sheet of their own: every desktop theme but Midnight, which is foundation.css itself.
const THEME_SHEET_IDS = Object.freeze(getPalettePresets().map((preset) => preset.id).filter((id) => id !== 'midnight'));
// One closed route a theme; nothing is served by pattern.
const THEME_ROUTES = Object.fromEntries(THEME_SHEET_IDS.map((id) => [
  `/themes/${id}.css`, Object.freeze({ parts: Object.freeze(['themes', `${id}.css`]), contentType: STYLE_TYPE, required: false }),
]));

function route(file, contentType, required) {
  return Object.freeze({ file, contentType, required });
}

const STATIC_ROUTES = Object.freeze({
  '/': route('index.html', 'text/html; charset=utf-8', true),
  '/app.js': route('app.js', SCRIPT_TYPE, true),
  '/sw.js': route('sw.js', SCRIPT_TYPE, false),
  '/chunk-pdf.js': route('chunk-pdf.js', SCRIPT_TYPE, false),
  '/chunk-pdf-worker.js': route('chunk-pdf-worker.js', SCRIPT_TYPE, false),
  '/chunk-terminal.js': route('chunk-terminal.js', SCRIPT_TYPE, false),
  '/chunk-markup.js': route('chunk-markup.js', SCRIPT_TYPE, false),
  '/styles.css': route('styles.css', STYLE_TYPE, true),
  '/markup.css': route('markup.css', STYLE_TYPE, false),
  '/manifest.json': route('manifest.json', 'application/manifest+json', true),
  '/icon-192.png': route('icon-192.png', 'image/png', false),
  '/icon-512.png': route('icon-512.png', 'image/png', false),
  ...THEME_ROUTES,
});

function loadRemoteStaticAssets({ dir, fsImpl = nodeFs } = {}) {
  const loaded = loadStaticAssetMap({
    dir,
    routes: STATIC_ROUTES,
    maxBytes: DEFAULT_MAX_STATIC_BYTES,
    fsImpl,
  });
  // Packed once, off this thread, since nothing may be kept on the phone between two loads. Until then, and for a
  // browser that does not take it, the plain bytes are sent.
  if (loaded.ok) {
    for (const asset of loaded.assets.values()) {
      if (asset.contentType !== 'image/png') zlib.gzip(asset.body, (error, packed) => { if (!error) asset.packed = packed; });
    }
  }
  return loaded;
}

module.exports = { loadRemoteStaticAssets, STATIC_ROUTES, THEME_SHEET_IDS };
