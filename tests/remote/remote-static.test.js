'use strict';

// Remote Control phone page: loading the built files into memory (fixed allowlist, size caps, no links).
// new-test-file: a new service module with its own surface; the build script has its own file.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { fileSymlinkSkip, linkDirectory } = require('../helpers/platform-skips');
const test = require('node:test');

const { loadRemoteStaticAssets, STATIC_ROUTES, THEME_SHEET_IDS } = require('../../services/remote/remote-static');
const { THEME_INPUTS } = require('../../scripts/build-remote-pwa');
const { THEME_IDS, themeSheetHref } = require('../../renderer/remote/remote-palette');

const MIB = 1024 * 1024;

function tempBase(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-remote-static-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return base;
}

test('text files are packed for a browser that takes it, pictures are not', async (t) => {
  const { assets } = loadRemoteStaticAssets({ dir: writeBuild(tempBase(t)) });
  const app = assets.get('/app.js');
  while (!app.packed) await new Promise((resolve) => { setTimeout(resolve, 5); });
  assert.deepEqual(zlib.gunzipSync(app.packed), app.body);
  assert.equal(assets.get('/icon-192.png').packed, undefined);
});

// A complete build directory (every file the phone page can have) under base/build.
function writeBuild(base, { skip = [] } = {}) {
  const dir = path.join(base, 'build');
  fs.mkdirSync(dir, { recursive: true });
  const files = {
    'index.html': '<!doctype html><title>x</title>',
    'app.js': 'void 0;',
    'sw.js': 'void 1;',
    'styles.css': 'main{}',
    'manifest.json': '{"name":"x"}',
    'icon-192.png': 'png192',
    'icon-512.png': 'png512',
  };
  for (const [name, body] of Object.entries(files)) {
    if (!skip.includes(name)) fs.writeFileSync(path.join(dir, name), body);
  }
  return dir;
}

test('a complete build loads with the right content types and exact bodies', (t) => {
  const dir = writeBuild(tempBase(t));
  const result = loadRemoteStaticAssets({ dir });
  assert.equal(result.ok, true);
  const expected = {
    '/': ['text/html; charset=utf-8', '<!doctype html><title>x</title>'],
    '/app.js': ['text/javascript; charset=utf-8', 'void 0;'],
    '/sw.js': ['text/javascript; charset=utf-8', 'void 1;'],
    '/styles.css': ['text/css; charset=utf-8', 'main{}'],
    '/manifest.json': ['application/manifest+json', '{"name":"x"}'],
    '/icon-192.png': ['image/png', 'png192'],
    '/icon-512.png': ['image/png', 'png512'],
  };
  assert.deepEqual([...result.assets.keys()].sort(), Object.keys(expected).sort());
  for (const [route, [contentType, text]] of Object.entries(expected)) {
    const asset = result.assets.get(route);
    assert.equal(asset.contentType, contentType, route);
    assert.ok(Buffer.isBuffer(asset.body), route);
    assert.equal(asset.body.toString('utf8'), text, route);
  }
});

test('the route table is frozen and the loader never lists the directory', (t) => {
  assert.ok(Object.isFrozen(STATIC_ROUTES));
  const dir = writeBuild(tempBase(t));
  const guarded = {
    lstatSync: fs.lstatSync,
    readFileSync: fs.readFileSync,
    get readdirSync() { throw new Error('the loader must not list directories'); },
    get opendirSync() { throw new Error('the loader must not list directories'); },
    get watch() { throw new Error('the loader must not watch files'); },
  };
  assert.equal(loadRemoteStaticAssets({ dir, fsImpl: guarded }).ok, true);
});

test('an optional file that is absent is simply not in the map', (t) => {
  const dir = writeBuild(tempBase(t), { skip: ['sw.js', 'icon-192.png', 'icon-512.png'] });
  const result = loadRemoteStaticAssets({ dir });
  assert.equal(result.ok, true);
  assert.deepEqual([...result.assets.keys()].sort(), ['/', '/app.js', '/manifest.json', '/styles.css']);
});

test('every theme on disk has one closed route, and the build and the phone name the same ones', (t) => {
  const onDisk = fs.readdirSync(path.resolve(__dirname, '../../styles'))
    .map((name) => /^palette-(.+)\.css$/.exec(name)).filter(Boolean).map((match) => match[1]).sort();
  assert.deepEqual([...THEME_SHEET_IDS].sort(), onDisk);
  assert.deepEqual(THEME_INPUTS.map((file) => file.replace(/^styles\/palette-|\.css$/g, '')).sort(), onDisk);
  assert.deepEqual(THEME_IDS.filter((id) => id !== 'midnight').sort(), onDisk);
  // Slate and Chalk are inside styles.css, so the phone never asks for their sheets.
  assert.deepEqual(THEME_IDS.filter((id) => themeSheetHref(id)).sort(), onDisk.filter((id) => id !== 'slate' && id !== 'chalk'));
  for (const id of THEME_IDS.filter((name) => themeSheetHref(name))) assert.ok(STATIC_ROUTES[themeSheetHref(id)], id);

  const dir = writeBuild(tempBase(t));
  fs.mkdirSync(path.join(dir, 'themes'));
  fs.writeFileSync(path.join(dir, 'themes', 'aurora.css'), ':root{}');
  fs.writeFileSync(path.join(dir, 'themes', 'other.css'), 'secret');
  const { assets } = loadRemoteStaticAssets({ dir });
  assert.equal(assets.get('/themes/aurora.css').contentType, 'text/css; charset=utf-8');
  assert.equal(assets.get('/themes/aurora.css').body.toString('utf8'), ':root{}');
  assert.equal(assets.has('/themes/other.css'), false, 'nothing is served by pattern');
  assert.equal(assets.has('/themes/paper.css'), false, 'a theme that was not built is not served');
});

test('the Mark up script and its sheet are in the closed table, and served only when built', (t) => {
  const dir = writeBuild(tempBase(t));
  assert.equal(loadRemoteStaticAssets({ dir }).assets.has('/chunk-markup.js'), false);
  fs.writeFileSync(path.join(dir, 'chunk-markup.js'), 'void 2;');
  fs.writeFileSync(path.join(dir, 'markup.css'), '.rp-markup{}');
  const { assets } = loadRemoteStaticAssets({ dir });
  assert.equal(assets.get('/chunk-markup.js').contentType, 'text/javascript; charset=utf-8');
  assert.equal(assets.get('/markup.css').contentType, 'text/css; charset=utf-8');
});

test('a missing required file is not_built', (t) => {
  for (const name of ['index.html', 'app.js', 'styles.css', 'manifest.json']) {
    const dir = writeBuild(tempBase(t), { skip: [name] });
    assert.deepEqual(loadRemoteStaticAssets({ dir }), { ok: false, reason: 'not_built' }, name);
  }
  assert.deepEqual(loadRemoteStaticAssets({ dir: path.join(tempBase(t), 'absent') }), { ok: false, reason: 'not_built' });
});

test('a directory or a linked directory in place of a file makes the whole load invalid', (t) => {
  const asDirectory = writeBuild(tempBase(t), { skip: ['app.js'] });
  fs.mkdirSync(path.join(asDirectory, 'app.js'));
  assert.deepEqual(loadRemoteStaticAssets({ dir: asDirectory }), { ok: false, reason: 'invalid' });

  const base = tempBase(t);
  const asLink = writeBuild(base, { skip: ['app.js'] });
  const outside = path.join(base, 'outside');
  fs.mkdirSync(outside);
  linkDirectory(outside, path.join(asLink, 'app.js'));
  assert.deepEqual(loadRemoteStaticAssets({ dir: asLink }), { ok: false, reason: 'invalid' });
});

test('a symlink in place of a file makes the whole load invalid', { skip: fileSymlinkSkip() }, (t) => {
  const base = tempBase(t);
  const dir = writeBuild(base, { skip: ['sw.js'] });
  const outside = path.join(base, 'outside.js');
  fs.writeFileSync(outside, 'secret');
  fs.symlinkSync(outside, path.join(dir, 'sw.js'), 'file');
  assert.deepEqual(loadRemoteStaticAssets({ dir }), { ok: false, reason: 'invalid' });
});

test('an oversized asset makes the whole load invalid', (t) => {
  const bigAsset = writeBuild(tempBase(t));
  fs.writeFileSync(path.join(bigAsset, 'app.js'), Buffer.alloc(8 * MIB + 1));
  assert.deepEqual(loadRemoteStaticAssets({ dir: bigAsset }), { ok: false, reason: 'invalid' });

  const atLimit = writeBuild(tempBase(t));
  fs.writeFileSync(path.join(atLimit, 'app.js'), Buffer.alloc(8 * MIB));
  assert.equal(loadRemoteStaticAssets({ dir: atLimit }).ok, true);
});

test('a relative or non-string directory is refused', () => {
  for (const dir of ['build/remote', '', undefined, null, 42]) {
    assert.deepEqual(loadRemoteStaticAssets({ dir }), { ok: false, reason: 'invalid' });
  }
  assert.deepEqual(loadRemoteStaticAssets(), { ok: false, reason: 'invalid' });
});

test('extra files in the directory are never served', (t) => {
  const base = tempBase(t);
  const dir = writeBuild(base);
  fs.writeFileSync(path.join(dir, 'secret.txt'), 'secret');
  fs.mkdirSync(path.join(dir, 'locales'));
  fs.writeFileSync(path.join(dir, 'locales', 'en.json'), '{}');
  fs.writeFileSync(path.join(base, 'x'), 'outside');
  const result = loadRemoteStaticAssets({ dir });
  assert.equal(result.ok, true);
  for (const key of result.assets.keys()) {
    assert.ok(!/secret|locales|\.\.|\/x$/.test(key), key);
  }
  for (const route of ['/secret.txt', '/../x', '/locales/en.json']) {
    assert.equal(result.assets.has(route), false, route);
  }
  for (const { body } of result.assets.values()) assert.ok(!body.toString('utf8').includes('secret'));
});
