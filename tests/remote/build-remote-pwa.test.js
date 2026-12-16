'use strict';

// Remote Control phone page: the esbuild pipeline into build/remote, and the real page files it ships.
// new-test-file: a new build script and a new renderer surface; the browser build tests cover a different bundle.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  buildRemotePwa, remoteBundleOptions, REMOTE_INPUTS, ICON_NAMES, CSS_INPUTS,
} = require('../../scripts/build-remote-pwa');

const ROOT = path.resolve(__dirname, '../..');
const REAL_INPUT = path.join(ROOT, 'renderer', 'remote');
const OUTPUT_NAMES = ['app.js', 'icon-192.png', 'icon-512.png', 'index.html', 'manifest.json', 'styles.css', 'sw.js'];
const SIZE_BUDGET_BYTES = 1.5 * 1024 * 1024;
const FONT_BLOCK = '@font-face {\n  font-family: "X";\n  src: url("../assets/fonts/x.woff2") format("woff2");\n}\n';

function fixture(t, { withOldBuild = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-remote-build-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const input = path.join(root, 'renderer', 'remote');
  const output = path.join(root, 'build', 'remote');
  fs.mkdirSync(input, { recursive: true });
  for (const name of REMOTE_INPUTS) fs.writeFileSync(path.join(input, name), `new ${name}`);
  for (const name of ICON_NAMES) fs.writeFileSync(path.join(input, name), `bytes of ${name}`);
  for (const relative of CSS_INPUTS) {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${relative.startsWith('styles/foundation.css') ? FONT_BLOCK : ''}/* ${relative} */\n`);
  }
  if (withOldBuild) {
    fs.mkdirSync(output, { recursive: true });
    for (const name of REMOTE_INPUTS) fs.writeFileSync(path.join(output, name), `old ${name}`);
  }
  return { root, input, output };
}

function recordingEsbuild() {
  const calls = [];
  return {
    calls,
    buildSync(options) {
      calls.push(options);
      fs.writeFileSync(options.outfile, `bundle of ${path.basename(options.entryPoints[0])}`);
    },
  };
}

function assertOldBuildIntact(output) {
  for (const name of REMOTE_INPUTS) {
    assert.equal(fs.readFileSync(path.join(output, name), 'utf8'), `old ${name}`);
  }
  assert.deepEqual(fs.readdirSync(path.dirname(output)).sort(), ['remote']);
}

test('a build bundles app.js and sw.js, concatenates the token sheets ahead of the page sheet, and copies the rest', (t) => {
  const { root, input, output } = fixture(t);
  const esbuild = recordingEsbuild();
  const result = buildRemotePwa({ root, esbuildImpl: esbuild });
  assert.equal(result.outputRoot, output);
  assert.deepEqual(fs.readdirSync(output).sort(), OUTPUT_NAMES);
  assert.equal(esbuild.calls.length, 2);
  const entries = esbuild.calls.map((call) => path.relative(input, call.entryPoints[0])).sort();
  assert.deepEqual(entries, ['app.js', 'sw.js']);
  for (const call of esbuild.calls) {
    assert.equal(call.bundle, true);
    assert.equal(call.platform, 'browser');
    assert.equal(call.format, 'iife');
    assert.deepEqual([].concat(call.target), ['es2020']);
    assert.equal(call.minify, true);
    assert.equal(call.sourcemap, false);
  }
  assert.equal(fs.readFileSync(path.join(output, 'app.js'), 'utf8'), 'bundle of app.js');
  assert.equal(fs.readFileSync(path.join(output, 'sw.js'), 'utf8'), 'bundle of sw.js');
  for (const name of ['index.html', 'manifest.json']) {
    assert.equal(fs.readFileSync(path.join(output, name), 'utf8'), `new ${name}`);
  }
  for (const name of ICON_NAMES) {
    assert.equal(fs.readFileSync(path.join(output, name), 'utf8'), `bytes of ${name}`);
  }
  const css = fs.readFileSync(path.join(output, 'styles.css'), 'utf8');
  const order = [...CSS_INPUTS, null].map((relative) => (relative ? css.indexOf(`/* ${relative} */`) : css.indexOf('new styles.css')));
  assert.ok(order.every((at) => at >= 0), 'every sheet is in the output');
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'token sheets first, the page sheet last');
  assert.doesNotMatch(css, /@font-face/);
  assert.doesNotMatch(css, /assets\/fonts/);
  assert.equal(fs.existsSync(path.join(output, 'locales')), false);
  assert.deepEqual(fs.readdirSync(path.dirname(output)).sort(), ['remote']);
});

test('the bundle options are a plain browser iife with no sourcemap', () => {
  const options = remoteBundleOptions({ entry: '/in.js', outfile: '/out.js' });
  assert.equal(options.platform, 'browser');
  assert.equal(options.format, 'iife');
  assert.equal(options.sourcemap, false);
  assert.deepEqual(options.entryPoints, ['/in.js']);
  assert.equal(options.outfile, '/out.js');
});

test('a missing page input, icon or token sheet fails clearly and leaves the previous build untouched', (t) => {
  for (const name of [...REMOTE_INPUTS, ...ICON_NAMES]) {
    const { root, input, output } = fixture(t);
    fs.rmSync(path.join(input, name));
    assert.throws(() => buildRemotePwa({ root, esbuildImpl: recordingEsbuild() }), /Remote input is missing/, name);
    assertOldBuildIntact(output);
  }
  for (const relative of CSS_INPUTS) {
    const { root, output } = fixture(t);
    fs.rmSync(path.join(root, relative));
    assert.throws(() => buildRemotePwa({ root, esbuildImpl: recordingEsbuild() }), /Remote input is missing/, relative);
    assertOldBuildIntact(output);
  }
});

test('a missing input creates no output when there was no previous build', (t) => {
  const { root, input, output } = fixture(t, { withOldBuild: false });
  fs.rmSync(path.join(input, 'manifest.json'));
  assert.throws(() => buildRemotePwa({ root, esbuildImpl: recordingEsbuild() }), /Remote input is missing/);
  assert.equal(fs.existsSync(output), false);
});

test('failed bundling preserves the complete previous build', (t) => {
  const { root, output } = fixture(t);
  assert.throws(() => buildRemotePwa({ root, esbuildImpl: {
    buildSync() { throw new Error('compiler unavailable'); },
  } }), /compiler unavailable/);
  assertOldBuildIntact(output);
});

test('an esbuild stand-in without buildSync is refused', (t) => {
  const { root, output } = fixture(t);
  assert.throws(() => buildRemotePwa({ root, esbuildImpl: {} }), /esbuild is required/);
  assertOldBuildIntact(output);
});

test('failed promotion restores the previous build and removes staging', (t) => {
  const { root, output } = fixture(t);
  const rename = fs.renameSync;
  let promotionFailed = false;
  t.after(() => { fs.renameSync = rename; });
  fs.renameSync = (source, destination) => {
    if (!promotionFailed && path.basename(source).startsWith('.remote-next-')) {
      promotionFailed = true;
      throw new Error('promotion unavailable');
    }
    return rename(source, destination);
  };
  assert.throws(() => buildRemotePwa({ root, esbuildImpl: recordingEsbuild() }), /promotion unavailable/);
  assert.equal(promotionFailed, true);
  assertOldBuildIntact(output);
});

test('a symlinked output directory is refused', (t) => {
  const { root, output } = fixture(t, { withOldBuild: false });
  const elsewhere = path.join(root, 'elsewhere');
  fs.mkdirSync(elsewhere);
  try {
    fs.symlinkSync(elsewhere, output, 'junction');
  } catch (error) {
    t.skip(`this platform refuses to create a link (${error.code})`);
    return;
  }
  assert.throws(() => buildRemotePwa({ root, esbuildImpl: recordingEsbuild() }), /cannot be a link/);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
});

// The real page, built into a temporary root with the real esbuild.

function pngSize(file) {
  const bytes = fs.readFileSync(file);
  assert.equal(bytes.subarray(1, 4).toString('latin1'), 'PNG');
  return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
}

function directorySize(directory) {
  let total = 0;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    total += entry.isDirectory() ? directorySize(full) : fs.statSync(full).size;
  }
  return total;
}

test('the real page builds with its own icons, no catalogues, no fonts and a small total size', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-remote-real-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.cpSync(REAL_INPUT, path.join(root, 'renderer', 'remote'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'renderer', 'inventory'), path.join(root, 'renderer', 'inventory'), { recursive: true });
  // The chat's Markdown, WAV, diff, and i18n helpers bundle the shared/ layer and marked/dompurify.
  fs.cpSync(path.join(ROOT, 'shared'), path.join(root, 'shared'), { recursive: true });
  for (const name of ['marked', 'dompurify']) fs.cpSync(path.join(ROOT, 'node_modules', name), path.join(root, 'node_modules', name), { recursive: true });
  for (const relative of CSS_INPUTS.filter((name) => name.startsWith('styles/'))) {
    fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, relative), path.join(root, relative));
  }
  const { outputRoot } = buildRemotePwa({ root });
  assert.deepEqual(fs.readdirSync(outputRoot).sort(), OUTPUT_NAMES);
  assert.equal(fs.existsSync(path.join(outputRoot, 'locales')), false);
  for (const [name, size] of [['icon-192.png', 192], ['icon-512.png', 512]]) {
    assert.deepEqual(fs.readFileSync(path.join(outputRoot, name)), fs.readFileSync(path.join(REAL_INPUT, name)), name);
    assert.deepEqual(pngSize(path.join(outputRoot, name)), [size, size], name);
  }
  const css = fs.readFileSync(path.join(outputRoot, 'styles.css'), 'utf8');
  assert.doesNotMatch(css, /@font-face/);
  assert.doesNotMatch(css, /url\(\s*["']?[^"')]*assets\/fonts/);
  assert.doesNotMatch(css, /@import/);
  assert.match(css, /\.rp-tabs/);
  assert.match(css, /\.btn--primary/);
  assert.match(css, /--bg-base/);
  assert.match(css, /\.inv-segmented-option--on/, 'the shared segmented control is styled in the phone bundle');
  const bundle = fs.readFileSync(path.join(outputRoot, 'app.js'), 'utf8');
  assert.match(bundle, /inv-segmented-change/, 'the shared segmented control is bundled into the phone page');
  const total = directorySize(outputRoot);
  assert.ok(total < SIZE_BUDGET_BYTES, `the page is ${total} bytes`);
});

// The real page files.

const readReal = (name) => fs.readFileSync(path.join(REAL_INPUT, name), 'utf8');

test('the real index.html has no inline code, no raw form controls, no visible text and only same-origin absolute paths', () => {
  const html = readReal('index.html');
  assert.match(html, /^<!doctype html>/i);
  assert.match(html, /<html lang="en" data-palette="slate"/);
  assert.match(html, /<meta charset="utf-8">/i);
  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">/);
  assert.match(html, /<meta name="theme-color"/);
  const scripts = html.match(/<script\b[^>]*>/gi) || [];
  assert.ok(scripts.length >= 1);
  for (const tag of scripts) assert.match(tag, /\ssrc="\/[^"]*"/, tag);
  assert.doesNotMatch(html, /<script\b[^>]*>\s*[^<\s]/i, 'an inline script body');
  assert.doesNotMatch(html, /<style\b/i);
  assert.doesNotMatch(html, /\sstyle\s*=/i);
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i);
  assert.doesNotMatch(html, /<(button|input|select|textarea)\b/i);
  assert.match(html, /<main id="app"><\/main>/);
  const references = [...html.matchAll(/\s(?:href|src)="([^"]*)"/gi)].map((match) => match[1]);
  assert.deepEqual(references.sort(), ['/app.js', '/icon-192.png', '/manifest.json', '/styles.css']);
  for (const reference of references) assert.ok(/^\/(?!\/)/.test(reference), reference);
});

test('the real page sheet pulls in nothing from outside and hard-codes no colour', () => {
  for (const name of ['styles.css', 'styles-chat.css']) {
    const css = readReal(name);
    assert.doesNotMatch(css, /@import/i, name);
    assert.doesNotMatch(css, /url\(/i, name);
    assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b/i, name);
    assert.doesNotMatch(css, /\brgba?\(/i, name);
    assert.doesNotMatch(css, /\b(?:margin|padding)-(?:left|right)\b|\b(?:left|right)\s*:/i, `${name}: logical properties only`);
  }
  const baseCss = readReal('styles.css');
  const chatCss = readReal('styles-chat.css');
  // iOS WebKit auto-zooms inputs below 16px; pin a 16px floor and block display to avoid baseline shift.
  assert.match(baseCss, /--rp-input-size:\s*max\(16px,\s*var\(--rp-prose-size\)\)/);
  assert.match(baseCss, /inset-block-start:\s*var\(--rp-vtop,\s*0px\)/);
  assert.match(chatCss, /\.rp-round\[hidden\]\s*\{\s*display:\s*none;\s*\}/);
  assert.match(chatCss, /\.rp-field\[hidden\]\s*\{\s*display:\s*none;\s*\}/);
});

test('the real manifest names the app and lists both icons as any and maskable', () => {
  const manifest = JSON.parse(readReal('manifest.json'));
  assert.equal(manifest.name, 'Jenny Remote');
  assert.equal(manifest.short_name, 'Jenny');
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.scope, '/');
  assert.equal(manifest.display, 'standalone');
  assert.match(manifest.background_color, /^#[0-9a-f]{6}$/i);
  assert.match(manifest.theme_color, /^#[0-9a-f]{6}$/i);
  const sources = [...new Set(manifest.icons.map((icon) => icon.src))].sort();
  assert.deepEqual(sources, ['/icon-192.png', '/icon-512.png']);
  for (const icon of manifest.icons) assert.equal(icon.type, 'image/png');
  const purposes = manifest.icons.flatMap((icon) => icon.purpose.split(' '));
  assert.ok(purposes.includes('maskable'));
  assert.ok(purposes.includes('any'));
  for (const size of ['192x192', '512x512']) assert.ok(manifest.icons.some((icon) => icon.sizes === size && icon.purpose.includes('maskable')), size);
});
