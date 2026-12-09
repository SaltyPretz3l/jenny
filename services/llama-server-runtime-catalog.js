'use strict';

// Row 205 S1b (owner decision D1): which llama.cpp build "Get build" offers.
// The catalog names one llama.cpp release, the architectures it reads and the
// sha256 of every zip. A copy ships in the app; a newer one is fetched from
// Jenny's public repository, so a new llama.cpp build reaches users without an
// app update. A person reviews every catalog before it is published
// (the release process doc, section "llama.cpp build catalog").
//
// The fetched copy is trusted no further than the bundled one: it passes the
// same validator, must name a build no older than the bundled copy's, and only
// ever supplies a release name, file names, sizes and checksums. Download URLs
// are still built in llama-server-runtime-download.js from one fixed prefix.
// Nothing is requested while Local only is on or the feature is off, and a
// refresh runs only from a user action (opening a model's build options or
// pressing "Get build"), at most once an hour. Any failure keeps the catalog
// already in use, and a fetched copy never replaces a newer one already held. Logs carry codes and numbers only.

const fs = require('fs');
const path = require('path');

const { removeFileSync } = require('./fs-remove-no-follow');
const { readBoundedResponseText } = require('./http-fetch-util');

const DEFAULT_CATALOG_PATH = path.join(__dirname, '..', 'config', 'llama-server-runtimes.json');
// The public distribution repository, never the private one: every install can read it.
const DEFAULT_REMOTE_URL = 'https://raw.githubusercontent.com/SaltyPretz3l/jenny/main/config/llama-server-runtimes.json';
const CACHE_FILENAME = 'llama-server-runtimes.json';
const MAX_CATALOG_BYTES = 256 * 1024;
const REFRESH_EVERY_MS = 60 * 60 * 1000;
const RETRY_AFTER_FAILURE_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 4000;

const RELEASE = /^b\d{3,9}$/;
const ARCHITECTURE = /^[a-z0-9][a-z0-9_.-]{0,39}$/;
const VARIANT_ID = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const ASSET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.zip$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const MAX_ASSET_BYTES = 8 * 1024 ** 3;
const MAX_ARCHITECTURES = 1024;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const isPlain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// reads_from (optional): architecture -> the first build a person saw load it.
// A build's library can carry an architecture's name before the build can load
// the model (b12098 has "qwen4exp" and stops at the tokenizer), so the name
// check alone says yes too early. Every name must be one the catalog's own
// build reads, and no floor may sit above that build.
function validateReadsFrom(raw, architectures, build) {
  if (raw === undefined) return new Map();
  if (!isPlain(raw) || Object.keys(raw).length > MAX_ARCHITECTURES) return null;
  const floors = new Map();
  for (const [name, floor] of Object.entries(raw)) {
    if (!architectures.has(name) || !Number.isSafeInteger(floor) || floor <= 0 || floor > build) return null;
    floors.set(name, floor);
  }
  return floors;
}

// The catalog's reason for being invalid is a code, never the offending text.
function validateCatalog(raw) {
  if (!isPlain(raw) || raw.schema_version !== 1) return { ok: false, reason: 'catalog_shape' };
  if (typeof raw.release !== 'string' || !RELEASE.test(raw.release)
    || raw.build !== Number(raw.release.slice(1))) return { ok: false, reason: 'catalog_release' };
  const architectures = raw.architectures;
  if (!Array.isArray(architectures) || architectures.length === 0 || architectures.length > MAX_ARCHITECTURES
    || !architectures.every((name) => typeof name === 'string' && ARCHITECTURE.test(name))) {
    return { ok: false, reason: 'catalog_architectures' };
  }
  if (!isPlain(raw.variants) || Object.keys(raw.variants).length === 0) return { ok: false, reason: 'catalog_variants' };
  const variants = {};
  for (const [id, variant] of Object.entries(raw.variants)) {
    if (!VARIANT_ID.test(id) || !isPlain(variant) || variant.platform !== 'win32' || variant.arch !== 'x64'
      || (variant.gpu !== 'nvidia' && variant.gpu !== 'none')
      || !Array.isArray(variant.assets) || variant.assets.length === 0 || variant.assets.length > 4) {
      return { ok: false, reason: 'catalog_variant' };
    }
    const assets = [];
    for (const asset of variant.assets) {
      if (!isPlain(asset) || typeof asset.name !== 'string' || !ASSET_NAME.test(asset.name)
        || !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > MAX_ASSET_BYTES
        || typeof asset.sha256 !== 'string' || !SHA256_HEX.test(asset.sha256)) {
        return { ok: false, reason: 'catalog_asset' };
      }
      assets.push({ name: asset.name, size: asset.size, sha256: asset.sha256 });
    }
    variants[id] = {
      gpu: variant.gpu, assets, totalBytes: assets.reduce((sum, asset) => sum + asset.size, 0),
    };
  }
  const names = new Set(architectures);
  const readsFrom = validateReadsFrom(raw.reads_from, names, raw.build);
  if (!readsFrom) return { ok: false, reason: 'catalog_reads_from' };
  return {
    ok: true,
    catalog: { release: raw.release, build: raw.build, architectures: names, variants, readsFrom },
  };
}

function loadRuntimeCatalog(filePath = DEFAULT_CATALOG_PATH, fsImpl = fs) {
  try {
    return JSON.parse(fsImpl.readFileSync(filePath, 'utf8'));
  } catch (_error) {
    return null;
  }
}

function createRuntimeCatalogSource({
  bundledPath = DEFAULT_CATALOG_PATH,
  userDataPath = () => '',
  fetchImpl = globalThis.fetch,
  isLocalOnly = () => false,
  isEnabled = () => true,
  now = Date.now,
  log = () => {},
} = {}) {
  const emit = (level, event, fields) => {
    try { log(level, event, fields); } catch (_error) { /* logging never breaks a refresh */ }
  };
  const read = (thunk, fallback) => {
    try {
      const value = typeof thunk === 'function' ? thunk() : thunk;
      return value == null ? fallback : value;
    } catch (_error) {
      return fallback;
    }
  };
  const cachePath = () => {
    const home = String(read(userDataPath, '') || '');
    return home && path.isAbsolute(home) ? path.join(home, CACHE_FILENAME) : '';
  };

  let bundled; // { raw, catalog } once read; catalog is null when the shipped copy is unusable
  let fetched = null; // { raw, catalog }: the newest accepted copy, from the cache file or a refresh
  let cacheRead = false;
  let lastAttempt = Number.NEGATIVE_INFINITY;
  let refreshing = null;

  const bundledEntry = () => {
    if (bundled === undefined) {
      const raw = loadRuntimeCatalog(bundledPath);
      const checked = validateCatalog(raw);
      bundled = { raw, catalog: checked.ok ? checked.catalog : null };
    }
    return bundled;
  };
  const checkedOn = (raw) => (typeof raw?.checkedOn === 'string' && ISO_DATE.test(raw.checkedOn) ? raw.checkedOn : '');
  // A catalog from outside the app: a validated entry, or the code for why not. It may not
  // name an older build than the app's copy or than the fetched copy already held, and for
  // the app's own build it may not be an older review of it (an app update can carry a
  // corrected catalog for the same build).
  const accept = (raw) => {
    const checked = validateCatalog(raw);
    if (!checked.ok) return { reason: 'invalid' };
    const shipped = bundledEntry();
    const shippedBuild = shipped.catalog?.build || 0;
    const build = checked.catalog.build;
    if (build < shippedBuild || build < (fetched?.catalog.build || 0)
      || (build === shippedBuild && checkedOn(raw) < checkedOn(shipped.raw))) return { reason: 'older' };
    return { entry: { raw, catalog: checked.catalog } };
  };
  const readCache = () => {
    if (cacheRead) return;
    cacheRead = true;
    const file = cachePath();
    if (!file) return;
    try {
      const info = fs.lstatSync(file);
      if (!info.isFile() || info.size > MAX_CATALOG_BYTES) return;
      fetched = accept(JSON.parse(fs.readFileSync(file, 'utf8'))).entry || null;
    } catch (_error) { /* no cache yet, or an unreadable one: the bundled copy */ }
  };
  const entry = () => {
    readCache();
    return fetched || bundledEntry();
  };

  function writeCache(text) {
    const file = cachePath();
    if (!file) return;
    const partial = `${file}.part`;
    try {
      fs.writeFileSync(partial, text, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(partial, file);
    } catch (_error) {
      try { removeFileSync(partial); } catch (_inner) { /* nothing left to remove */ }
      emit('WARN', 'llama.server.runtime_catalog_cache_failed', {});
    }
  }

  async function fetchText() {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      // raw.githubusercontent.com answers directly; a redirect is not followed anywhere.
      const response = await fetchImpl(DEFAULT_REMOTE_URL, { method: 'GET', redirect: 'error', signal: controller.signal });
      if (Number(response?.status) !== 200) {
        try { await response?.body?.cancel?.(); } catch (_error) { /* discarded */ }
        return { reason: 'http', status: Number(response?.status) || 0 };
      }
      return { text: await readBoundedResponseText(response, { maxBytes: MAX_CATALOG_BYTES, signal: controller.signal }) };
    } catch (_error) {
      return { reason: 'network' };
    } finally {
      clearTimeout(timer);
    }
  }

  async function runRefresh() {
    const got = await fetchText();
    let outcome = got.reason ? { reason: got.reason } : null;
    if (!outcome) {
      let raw = null;
      try { raw = JSON.parse(got.text); } catch (_error) { /* not JSON: invalid below */ }
      outcome = accept(raw);
    }
    if (!outcome.entry) {
      // A refusal is not asked again for an hour; a failed request may be retried sooner.
      if (outcome.reason === 'network' || outcome.reason === 'http') lastAttempt += RETRY_AFTER_FAILURE_MS - REFRESH_EVERY_MS;
      emit(outcome.reason === 'older' ? 'INFO' : 'WARN', 'llama.server.runtime_catalog_refresh_failed', {
        reason: outcome.reason, ...(got.status ? { status: got.status } : {}),
      });
      return { ok: false, reason: outcome.reason };
    }
    // Local only may have been switched on while the request was in flight.
    if (read(isLocalOnly, false) === true) return { ok: false, reason: 'local_only' };
    const before = entry();
    const changed = JSON.stringify(before.raw) !== JSON.stringify(outcome.entry.raw);
    if (changed) {
      fetched = outcome.entry;
      writeCache(got.text);
    }
    emit('INFO', 'llama.server.runtime_catalog_refreshed', { build: outcome.entry.catalog.build, changed });
    return { ok: true, build: outcome.entry.catalog.build, changed };
  }

  // Never throws. Concurrent callers share one request.
  function refresh() {
    if (read(isEnabled, false) !== true) return Promise.resolve({ ok: false, reason: 'flag_off' });
    if (read(isLocalOnly, false) === true) return Promise.resolve({ ok: false, reason: 'local_only' });
    if (typeof fetchImpl !== 'function') return Promise.resolve({ ok: false, reason: 'network' });
    if (refreshing) return refreshing;
    const at = Number(read(now, 0)) || 0;
    if (at - lastAttempt < REFRESH_EVERY_MS) return Promise.resolve({ ok: false, reason: 'fresh' });
    // Stamped before the request, so a failing endpoint is not asked again within the hour.
    lastAttempt = at;
    refreshing = runRefresh()
      .catch(() => ({ ok: false, reason: 'network' }))
      .finally(() => { refreshing = null; });
    return refreshing;
  }

  return {
    // The raw catalog in use. Its identity changes only when a refresh takes a different one.
    current: () => entry().raw,
    // The first build known to load an architecture, or 0 when the catalog does not say.
    minBuildFor: (architecture) => (
      typeof architecture === 'string' && entry().catalog?.readsFrom.get(architecture.toLowerCase())
    ) || 0,
    refresh,
  };
}

module.exports = {
  ARCHITECTURE,
  CACHE_FILENAME,
  DEFAULT_CATALOG_PATH,
  DEFAULT_REMOTE_URL,
  REFRESH_EVERY_MS,
  createRuntimeCatalogSource,
  loadRuntimeCatalog,
  validateCatalog,
};
