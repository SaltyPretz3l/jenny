'use strict';

// Policy-free HTTP, CSRF, static-asset, and rate-limiter primitives shared by
// the Hosted Browser server (`server/`), Team host (`server/team/`), and
// Desktop Remote Control (`services/remote/`). Keeps each surface's own
// authority, error-envelope, and header policies strictly with its owner.

const crypto = require('node:crypto');
const nodeFs = require('node:fs');
const path = require('node:path');

const DEFAULT_MAX_STATIC_BYTES = 8 * 1024 * 1024;
const CONTENT_LENGTH_RE = /^\d{1,16}$/;
const STATIC_INVALID = Symbol('static_asset_invalid');

function requirePositiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${name} must be a positive integer.`);
  }
  return value;
}

/**
 * Bounded per-key rate limiter supporting both fixed-window and sliding-window
 * counting with configurable full-table handling (`'refuse'` or `'evict'`).
 *
 * - `mode: 'fixed'`: counts hits in non-overlapping `windowMs` buckets.
 *   `onFull: 'refuse'` drops expired buckets first and refuses new keys while
 *   full; `onFull: 'evict'` drops the oldest bucket when over capacity.
 * - `mode: 'sliding'`: retains per-hit timestamps inside `(at - windowMs, at]`
 *   so bursts cannot straddle window boundaries; touches LRU order on hit.
 */
function createRateLimiter({
  mode = 'fixed',
  limit,
  windowMs,
  maxKeys,
  onFull = 'refuse',
  now = Date.now,
  requireNonEmptyStringKey = false,
} = {}) {
  requirePositiveInteger(limit, 'limit');
  requirePositiveInteger(windowMs, 'windowMs');
  requirePositiveInteger(maxKeys, 'maxKeys');
  if (mode !== 'fixed' && mode !== 'sliding') {
    throw new TypeError(`Unsupported rate limiter mode: ${mode}`);
  }
  if (onFull !== 'refuse' && onFull !== 'evict') {
    throw new TypeError(`Unsupported rate limiter onFull policy: ${onFull}`);
  }
  const rows = new Map();

  if (mode === 'fixed') {
    const dropExpired = (at) => {
      for (const [key, entry] of rows) {
        if (at - entry.startedAt >= windowMs) rows.delete(key);
      }
    };

    const take = (key) => {
      if (requireNonEmptyStringKey && (typeof key !== 'string' || key === '')) return false;
      const at = now();
      let entry = rows.get(key);
      if (entry && at - entry.startedAt >= windowMs) {
        rows.delete(key);
        entry = undefined;
      }
      if (!entry) {
        if (rows.size >= maxKeys) {
          dropExpired(at);
          if (rows.size >= maxKeys) {
            if (onFull === 'refuse') return false;
            rows.delete(rows.keys().next().value);
          }
        }
        entry = { startedAt: at, count: 0 };
        rows.set(key, entry);
      }
      if (entry.count >= limit) return false;
      entry.count += 1;
      return true;
    };

    return Object.freeze({ take, hit: take, size: () => rows.size });
  }

  const trim = (hits, at) => {
    let drop = 0;
    while (drop < hits.length && hits[drop] <= at - windowMs) drop += 1;
    if (drop) hits.splice(0, drop);
    return hits;
  };

  const sweep = (at) => {
    for (const [key, hits] of rows) {
      if (trim(hits, at).length === 0) rows.delete(key);
    }
  };

  const take = (key) => {
    if (requireNonEmptyStringKey && (typeof key !== 'string' || key === '')) return false;
    const at = now();
    let hits = rows.get(key);
    if (!hits) {
      if (rows.size >= maxKeys) {
        sweep(at);
        if (rows.size >= maxKeys) {
          if (onFull === 'refuse') return false;
          rows.delete(rows.keys().next().value);
        }
      }
      hits = [];
    } else {
      trim(hits, at);
      rows.delete(key);
    }
    rows.set(key, hits);
    if (hits.length >= limit) return false;
    hits.push(at);
    return true;
  };

  return Object.freeze({ take, hit: take, size: () => rows.size });
}

function hmacCsrf(token, context) {
  return crypto.createHmac('sha256', String(token)).update(String(context)).digest('base64url');
}

function timingSafeStringEqual(left, right) {
  const a = Buffer.from(String(left || ''), 'utf8');
  const b = Buffer.from(String(right || ''), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function timingSafeHexEqual(left, right, { hexLength = 64 } = {}) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  if (left.length !== hexLength || right.length !== hexLength) return false;
  if (!/^[a-f0-9]+$/u.test(left) || !/^[a-f0-9]+$/u.test(right)) return false;
  return crypto.timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
}

function isInsideRoot(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/**
 * Reads a single allowlisted regular file (never a symlink) inside `root` up to
 * `maxBytes`. Returns a Buffer, `null` when absent (ENOENT), or `STATIC_INVALID`.
 */
function readStaticFile(fsImpl, root, relativeParts, maxBytes = DEFAULT_MAX_STATIC_BYTES) {
  const file = path.join(root, ...relativeParts);
  if (!isInsideRoot(root, file)) return STATIC_INVALID;
  let stat;
  try {
    stat = fsImpl.lstatSync(file);
  } catch (error) {
    return error && error.code === 'ENOENT' ? null : STATIC_INVALID;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxBytes) return STATIC_INVALID;
  let body;
  try {
    body = fsImpl.readFileSync(file);
  } catch {
    return STATIC_INVALID;
  }
  if (!Buffer.isBuffer(body) || body.length > maxBytes) return STATIC_INVALID;
  return body;
}

/**
 * Loads an allowlisted `{ [url]: { file, contentType, required?, maxBytes? } }`
 * route table into an in-memory Map once at startup. Returns `{ ok: true, assets }`
 * or `{ ok: false, reason: 'invalid' | 'not_built' }`.
 */
function loadStaticAssetMap({ dir, routes, maxBytes = DEFAULT_MAX_STATIC_BYTES, fsImpl = nodeFs } = {}) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) return { ok: false, reason: 'invalid' };
  const root = path.resolve(dir);
  const assets = new Map();
  for (const [url, spec] of Object.entries(routes || {})) {
    const parts = Array.isArray(spec.parts) ? spec.parts : [spec.file];
    const cap = Number.isSafeInteger(spec.maxBytes) ? spec.maxBytes : maxBytes;
    const body = readStaticFile(fsImpl, root, parts, cap);
    if (body === STATIC_INVALID) return { ok: false, reason: 'invalid' };
    if (body) assets.set(url, { body, contentType: spec.contentType });
    else if (spec.required !== false) return { ok: false, reason: 'not_built' };
  }
  return { ok: true, assets };
}

/**
 * Serves one directory of allowlisted files on demand, such as `locales/<tag>.json`, instead of holding them all
 * in memory. `names` is the exact set of file stems that may be served; any other URL, a traversal attempt, a
 * missing, symlinked, non-regular or oversize file answers `null`, as an unknown asset does. Read bodies sit behind
 * a least-recently-used cache of `capacity` entries. The directory is checked once here: absent means nothing is
 * served; present must be a real directory (not a symlink), or the result is `{ ok: false, reason: 'invalid' }`.
 */
function createOnDemandStaticFiles({
  root, directory, extension, names, contentType, maxBytes = DEFAULT_MAX_STATIC_BYTES, capacity = 4, fsImpl = nodeFs,
} = {}) {
  const prefix = `/${directory}/`;
  const cache = new Map();
  const none = Object.freeze({ ok: true, get: () => null });
  let stat;
  try {
    stat = fsImpl.lstatSync(path.join(root, directory));
  } catch (error) {
    return error && error.code === 'ENOENT' ? none : { ok: false, reason: 'invalid' };
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return { ok: false, reason: 'invalid' };
  const get = (url) => {
    if (typeof url !== 'string' || !url.startsWith(prefix) || !url.endsWith(extension)) return null;
    const name = url.slice(prefix.length, url.length - extension.length);
    if (!names.has(name)) return null;
    const cached = cache.get(name);
    if (cached) {
      cache.delete(name);
      cache.set(name, cached);
      return cached;
    }
    const body = readStaticFile(fsImpl, root, [directory, `${name}${extension}`], maxBytes);
    if (!body || body === STATIC_INVALID) return null;
    const entry = Object.freeze({ contentType, body });
    cache.set(name, entry);
    if (cache.size > capacity) cache.delete(cache.keys().next().value);
    return entry;
  };
  return Object.freeze({ ok: true, get });
}

/**
 * Reads a bounded request body up to `maxBytes`. Rejects with `onTooLarge()` when
 * `Content-Length` or delivered bytes exceed `maxBytes`, and `onError(error)` on
 * stream error/abort. When `preloaded` is true and `Buffer.isBuffer(request.body)`,
 * validates and returns the preloaded Buffer directly (test/mock seam).
 */
function readBodyBytes(request, maxBytes, {
  preloaded = false,
  onTooLarge = () => new Error('body_limit'),
  onError = (error) => error || new Error('body_error'),
} = {}) {
  const declared = request?.headers?.['content-length'];
  if (declared !== undefined && declared !== '') {
    const text = String(declared);
    if (!CONTENT_LENGTH_RE.test(text) || Number(text) > maxBytes) {
      return Promise.reject(onTooLarge());
    }
  }
  if (preloaded && Buffer.isBuffer(request?.body)) {
    return request.body.length <= maxBytes
      ? Promise.resolve(request.body)
      : Promise.reject(onTooLarge());
  }
  if (request && typeof request.on !== 'function' && typeof request[Symbol.asyncIterator] === 'function') {
    return (async () => {
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buffer.length;
        if (size > maxBytes) {
          if (typeof request.destroy === 'function') request.destroy();
          throw onTooLarge();
        }
        chunks.push(buffer);
      }
      return Buffer.concat(chunks, size);
    })();
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      fn(value);
    };
    request.on('data', (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > maxBytes) {
        if (typeof request.destroy === 'function') request.destroy();
        finish(reject, onTooLarge());
        return;
      }
      chunks.push(buffer);
    });
    request.on('end', () => finish(resolve, Buffer.concat(chunks, size)));
    request.on('error', (error) => finish(reject, onError(error)));
    request.on('aborted', () => finish(reject, onError(new Error('request_aborted'))));
  });
}

module.exports = {
  DEFAULT_MAX_STATIC_BYTES,
  STATIC_INVALID,
  createOnDemandStaticFiles,
  createRateLimiter,
  hmacCsrf,
  loadStaticAssetMap,
  readBodyBytes,
  readStaticFile,
  timingSafeHexEqual,
  timingSafeStringEqual,
};
