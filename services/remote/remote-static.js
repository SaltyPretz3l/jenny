'use strict';

// Loads the built Remote Control phone page (build/remote) into memory once, so the
// remote HTTP server never touches the disk per request. Backed by the shared
// allowlisted static-asset loader in services/host/http-primitives.js.
const nodeFs = require('node:fs');
const { DEFAULT_MAX_STATIC_BYTES, loadStaticAssetMap } = require('../host/http-primitives');

const SCRIPT_TYPE = 'text/javascript; charset=utf-8';

function route(file, contentType, required) {
  return Object.freeze({ file, contentType, required });
}

const STATIC_ROUTES = Object.freeze({
  '/': route('index.html', 'text/html; charset=utf-8', true),
  '/app.js': route('app.js', SCRIPT_TYPE, true),
  '/sw.js': route('sw.js', SCRIPT_TYPE, false),
  '/styles.css': route('styles.css', 'text/css; charset=utf-8', true),
  '/manifest.json': route('manifest.json', 'application/manifest+json', true),
  '/icon-192.png': route('icon-192.png', 'image/png', false),
  '/icon-512.png': route('icon-512.png', 'image/png', false),
});

function loadRemoteStaticAssets({ dir, fsImpl = nodeFs } = {}) {
  return loadStaticAssetMap({
    dir,
    routes: STATIC_ROUTES,
    maxBytes: DEFAULT_MAX_STATIC_BYTES,
    fsImpl,
  });
}

module.exports = { loadRemoteStaticAssets, STATIC_ROUTES };
