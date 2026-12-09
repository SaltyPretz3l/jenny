'use strict';

// Loads the built Remote Control phone page (build/remote) into memory once, so the
// remote HTTP server never touches the disk per request. The set of files is a fixed
// allowlist: nothing is discovered by listing the directory, and a link, a directory
// or an oversized file makes the whole load fail instead of being skipped.
const nodeFs = require('node:fs');
const path = require('node:path');

const MAX_ASSET_BYTES = 8 * 1024 * 1024;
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

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

const INVALID = Symbol('invalid');

// One file, lstat first. Returns the body, null for an absent file, or INVALID.
function readAllowedFile(fsImpl, root, relativeParts, maxBytes) {
  const file = path.join(root, ...relativeParts);
  if (!isInside(root, file)) return INVALID;
  let stat;
  try {
    stat = fsImpl.lstatSync(file);
  } catch (error) {
    return error && error.code === 'ENOENT' ? null : INVALID;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxBytes) return INVALID;
  let body;
  try { body = fsImpl.readFileSync(file); } catch { return INVALID; }
  if (!Buffer.isBuffer(body) || body.length > maxBytes) return INVALID;
  return body;
}

function loadRemoteStaticAssets({ dir, fsImpl = nodeFs } = {}) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) return { ok: false, reason: 'invalid' };
  const root = path.resolve(dir);
  const assets = new Map();
  for (const [url, { file, contentType, required }] of Object.entries(STATIC_ROUTES)) {
    const body = readAllowedFile(fsImpl, root, [file], MAX_ASSET_BYTES);
    if (body === INVALID) return { ok: false, reason: 'invalid' };
    if (body) assets.set(url, { body, contentType });
    else if (required) return { ok: false, reason: 'not_built' };
  }
  return { ok: true, assets };
}

module.exports = { loadRemoteStaticAssets, STATIC_ROUTES };
