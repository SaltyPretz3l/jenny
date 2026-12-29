'use strict';

// Remote Control phone page: the esbuild pipeline into build/remote, and the real page files it ships.
// new-test-file: a new build script and a new renderer surface; the browser build tests cover a different bundle.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  buildRemotePwa, isRemotePageCurrent, refreshRemotePwa, remoteBundleOptions, REMOTE_INPUTS, ICON_NAMES, CSS_INPUTS, THEME_INPUTS, PAGE_SHEETS,
  MARKUP_SHEETS,
} = require('../../scripts/build-remote-pwa');
const { THEME_SHEET_IDS } = require('../../services/remote/remote-static');
const { THEME_IDS } = require('../../renderer/remote/remote-palette');

const ROOT = path.resolve(__dirname, '../..');
const REAL_INPUT = path.join(ROOT, 'renderer', 'remote');
const CHUNKS = ['chunk-markup.js', 'chunk-pdf-worker.js', 'chunk-pdf.js', 'chunk-terminal.js'];
const OUTPUT_NAMES = ['app.js', ...CHUNKS, 'icon-192.png', 'icon-512.png', 'index.html', 'manifest.json', 'markup.css', 'styles.css', 'sw.js', 'themes'];
// The one sheet the build takes only the marked part of.
const MARKED = 'styles/markdown.css';
const marked = (body) => `.not-for-the-phone {}\n/* phone:code-block:start */\n${body}\n/* phone:code-block:end */\n.nor-this {}\n`;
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
  for (const name of PAGE_SHEETS) fs.writeFileSync(path.join(input, name), `new ${name}`);
  for (const relative of [...new Set([...CSS_INPUTS, ...THEME_INPUTS, ...MARKUP_SHEETS])]) {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const body = `${relative.startsWith('styles/foundation.css') ? FONT_BLOCK : ''}/* ${relative} */\n`;
    fs.writeFileSync(file, relative === MARKED ? marked(body) : body);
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
  assert.equal(esbuild.calls.length, 2 + CHUNKS.length);
  const entries = esbuild.calls.map((call) => path.relative(input, call.entryPoints[0])).sort();
  assert.deepEqual(entries, ['app.js', ...CHUNKS, 'sw.js']);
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
  const order = [...CSS_INPUTS, ...PAGE_SHEETS.map((name) => `renderer/remote/${name}`)].map((relative) => css.indexOf(`/* ${relative} */`));
  assert.ok(order.every((at) => at >= 0), 'every sheet is in the output');
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'token sheets first, then the page sheets in order');
  assert.doesNotMatch(css, /@font-face/);
  assert.doesNotMatch(css, /assets\/fonts/);
  assert.doesNotMatch(css, /not-for-the-phone|nor-this/, 'only the marked part of a marked sheet');
  const markup = fs.readFileSync(path.join(output, 'markup.css'), 'utf8');
  const [viewer, phone] = MARKUP_SHEETS.map((relative) => markup.indexOf(`/* ${relative} */`));
  assert.ok(viewer >= 0 && phone > viewer, 'the desktop sheet, then the phone changes to it');
  assert.ok(MARKUP_SHEETS.every((relative) => !css.includes(`/* ${relative} */`)), 'neither loads at boot');
  assert.deepEqual(fs.readdirSync(path.join(output, 'themes')).sort(), THEME_SHEET_IDS.map((id) => `${id}.css`).sort());
  assert.ok(result.files.every((file) => fs.existsSync(file)), 'every listed file is there');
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
  for (const name of [...new Set([...REMOTE_INPUTS, ...ICON_NAMES, ...PAGE_SHEETS])]) {
    const { root, input, output } = fixture(t);
    fs.rmSync(path.join(input, name));
    assert.throws(() => buildRemotePwa({ root, esbuildImpl: recordingEsbuild() }), /Remote input is missing/, name);
    assertOldBuildIntact(output);
  }
  for (const relative of [...new Set([...CSS_INPUTS, ...THEME_INPUTS, ...MARKUP_SHEETS])]) {
    const { root, output } = fixture(t);
    fs.rmSync(path.join(root, relative));
    assert.throws(() => buildRemotePwa({ root, esbuildImpl: recordingEsbuild() }), /Remote input is missing/, relative);
    assertOldBuildIntact(output);
  }
});

test('a marked sheet without a whole pair of markers fails the build', (t) => {
  for (const css of ['.all {}', '/* phone:code-block:start */\n.half {}', '.half {}\n/* phone:code-block:end */', `/* phone:code-block:end */\n${marked('.a {}')}`]) {
    const { root, output } = fixture(t);
    fs.writeFileSync(path.join(root, MARKED), css);
    assert.throws(() => buildRemotePwa({ root, esbuildImpl: recordingEsbuild() }), /has no marked region: styles\/markdown\.css/, css);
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

test('the page is built again when a source or the output changed, and left alone when neither did', (t) => {
  const { root, input, output } = fixture(t);
  // Dated back, as a source written while a build runs is never taken for built.
  const write = (file, text) => { fs.writeFileSync(file, text); fs.utimesSync(file, 1000, 1000); };
  const ageAll = (dir) => { for (const entry of fs.readdirSync(dir, { recursive: true })) fs.utimesSync(path.join(dir, entry), 1000, 1000); };
  write(path.join(input, 'part.js'), 'module.exports = "part one";');
  write(path.join(input, 'app.js'), 'console.log(require("./part.js"));');
  ageAll(path.join(root, 'renderer'));
  ageAll(path.join(root, 'styles'));
  const app = () => fs.readFileSync(path.join(output, 'app.js'), 'utf8');

  assert.equal(isRemotePageCurrent({ root }), false, 'a page nobody stamped, as after an update of the sources');
  assert.ok(refreshRemotePwa({ root }));
  assert.match(app(), /part one/);
  assert.equal(refreshRemotePwa({ root }), null);

  write(path.join(input, 'part.js'), 'module.exports = "part two";');
  assert.ok(refreshRemotePwa({ root }), 'a script the page only imports counts');
  assert.match(app(), /part two/);
  for (const file of [path.join(input, PAGE_SHEETS[1]), path.join(root, THEME_INPUTS[0]), path.join(input, ICON_NAMES[0]), path.join(output, 'sw.js')]) {
    assert.equal(isRemotePageCurrent({ root }), true);
    write(file, 'body {}');
    assert.equal(isRemotePageCurrent({ root }), false, file);
    refreshRemotePwa({ root });
  }
  assert.deepEqual(fs.readdirSync(output).sort(), OUTPUT_NAMES, 'the stamp is not among what is served');

  fs.writeFileSync(path.join(input, 'part.js'), 'module.exports = "part three";');
  fs.utimesSync(path.join(input, 'part.js'), Date.now() / 1000 + 60, Date.now() / 1000 + 60);
  refreshRemotePwa({ root });
  assert.equal(isRemotePageCurrent({ root }), false, 'one that changed during the build is looked at again');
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
  // The desktop's diff and code builders, and the shared/ layer they and the Markdown, WAV and i18n helpers use.
  fs.cpSync(path.join(ROOT, 'renderer', 'chat'), path.join(root, 'renderer', 'chat'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'shared'), path.join(root, 'shared'), { recursive: true });
  for (const name of ['marked', 'dompurify']) fs.cpSync(path.join(ROOT, 'node_modules', name), path.join(root, 'node_modules', name), { recursive: true });
  // Only what the two on-demand scripts take from their packages, which are large.
  for (const file of ['pdfjs-dist/package.json', 'pdfjs-dist/legacy/build/pdf.mjs', 'pdfjs-dist/legacy/build/pdf.worker.mjs',
    '@xterm/xterm/package.json', '@xterm/xterm/lib/xterm.js', '@xterm/xterm/lib/xterm.mjs']) {
    fs.mkdirSync(path.dirname(path.join(root, 'node_modules', file)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'node_modules', file), path.join(root, 'node_modules', file));
  }
  // The editor the Mark up chunk takes from the desktop.
  for (const name of ['renderer-picture-markup.js', 'renderer-picture-markup-blob.js', 'renderer-picture-marks.js']) {
    fs.mkdirSync(path.join(root, 'renderer', 'features'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'renderer', 'features', name), path.join(root, 'renderer', 'features', name));
  }
  for (const relative of [...CSS_INPUTS, ...THEME_INPUTS, ...MARKUP_SHEETS].filter((name) => name.startsWith('styles/'))) {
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
  assert.match(css, /\.rp-pcpill/);
  assert.match(css, /\.chat-sprite-dot\[data-activity="tool"\]/, 'the activity sprite moves on the phone');
  assert.match(css, /\.btn--primary/);
  assert.match(css, /--bg-base/);
  assert.match(css, /\.inv-segmented-option--on/, 'the shared segmented control is styled in the phone bundle');
  for (const rule of [/\.inv-toggle-track\b/, /\.file-diff--stacked \.file-diff-path/, /\.diff-line-add/, /\.markdown-code-block\b/, /--tl-code-bg/, /--tok-comment/]) {
    assert.match(css, rule, `the desktop's ${rule} is in the phone bundle`);
  }
  assert.doesNotMatch(css, /\.changes-detail-page|\.tool-result-body blockquote|phone:code-block/);
  for (const id of THEME_SHEET_IDS) {
    assert.match(fs.readFileSync(path.join(outputRoot, 'themes', `${id}.css`), 'utf8'), new RegExp(`data-palette="${id}"`), id);
  }
  const bundle = fs.readFileSync(path.join(outputRoot, 'app.js'), 'utf8');
  assert.match(bundle, /inv-segmented-change/, 'the shared segmented control is bundled into the phone page');
  // What every visit loads; the on-demand scripts are apart, and none of them is in the page's own script.
  const total = directorySize(outputRoot) - CHUNKS.reduce((sum, name) => sum + fs.statSync(path.join(outputRoot, name)).size, 0);
  assert.doesNotMatch(bundle, /GlobalWorkerOptions|registerCsiHandler/);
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
  for (const name of [...PAGE_SHEETS, 'styles-markup.css']) {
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

// ---- The phone's sheets ----

// Splits at `separators` that stand outside brackets.
function splitOutside(text, separators) {
  const parts = [''];
  let depth = 0;
  for (const char of text) {
    if (char === '(' || char === '[') depth += 1;
    else if (char === ')' || char === ']') depth -= 1;
    if (depth === 0 && separators.includes(char)) parts.push('');
    else parts[parts.length - 1] += char;
  }
  return parts.map((part) => part.trim()).filter(Boolean);
}

// Every style rule as { selector, properties }, at-rule blocks included.
function styleRules(css) {
  const rules = [];
  const preludes = [];
  let text = '';
  for (const char of css.replace(/\/\*[\s\S]*?\*\//g, '')) {
    if (char === '{') {
      preludes.push(text.slice(text.lastIndexOf(';') + 1).trim());
      text = '';
    } else if (char === '}') {
      const selector = preludes.pop();
      const properties = splitOutside(text, [';']).filter((line) => line.includes(':')).map((line) => line.slice(0, line.indexOf(':')).trim());
      if (selector && !selector.startsWith('@') && properties.length) rules.push({ selector, properties });
      text = '';
    } else {
      text += char;
    }
  }
  return rules;
}

const SHARED_CLASS = /\.(?:inv-[\w-]+|btn(?:-[\w-]+)?|file-diff(?:-[\w-]+)?|diff-[\w-]+)(?![\w-])/;
const LOOK = /^(?:color|background(?:-.+)?|border(?:-.+)?|box-shadow|text-shadow|font|font-family)$/;

// The part of a selector that names what is styled. What it must not be is not what it is.
function subject(selector) {
  return splitOutside(selector, [' ', '>', '+', '~']).pop().replace(/:(?:not|has)\((?:[^()]|\([^()]*\))*\)/g, '');
}

function looksChanged(css) {
  return styleRules(css).flatMap(({ selector, properties }) => {
    const set = properties.filter((name) => LOOK.test(name));
    return set.length ? splitOutside(selector, [',']).filter((one) => SHARED_CLASS.test(subject(one))).map((one) => `${one} { ${set.join(', ')} }`) : [];
  });
}

// The only exceptions: these two fields sit inside a box the phone draws itself (the composer pill, the search
// pill), and the desktop field's own border and fill there would be a box inside a box.
const BOXED_FIELDS = Object.freeze([
  'styles-chat.css: .rp-field .inv-text-field-control { border, border-radius, background }',
  'styles-files.css: .rp-search .inv-text-field-control { border, border-radius, background }',
]);

test('no phone rule changes the look of a shared control: only size, place and spacing', () => {
  const sheets = fs.readdirSync(REAL_INPUT).filter((name) => /^styles.*\.css$/.test(name));
  assert.ok(sheets.length >= 5, sheets.join());
  const found = sheets.flatMap((name) => looksChanged(fs.readFileSync(path.join(REAL_INPUT, name), 'utf8')).map((rule) => `${name}: ${rule}`));
  assert.deepEqual(found.filter((rule) => !BOXED_FIELDS.includes(rule)), []);
});

test('the rule above sees a look set on a shared control, and leaves the phone its own classes and sizes', () => {
  assert.deepEqual(looksChanged('@media (min-width: 1px) { .rp-x, .rp-app :is(.btn, .rp-y):active { color: red; min-block-size: 44px } }'),
    ['.rp-app :is(.btn, .rp-y):active { color }']);
  assert.equal(looksChanged('.a .inv-chip[aria-pressed="true"] { border-radius: 2px } .diff-line { background: none }').length, 2);
  assert.deepEqual(looksChanged('.btn .rp-x { color: red } .rp-diffhead { border: 0 } .rp-y:not(.btn) { color: red } .inv-chip { min-block-size: 44px; font-size: 16px }'), []);
});

function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255)
    .map((value) => (value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

test('every theme the phone can show has readable text on its backgrounds', () => {
  const failures = [];
  for (const id of THEME_IDS) {
    const css = fs.readFileSync(path.join(ROOT, 'styles', id === 'midnight' ? 'foundation.css' : `palette-${id}.css`), 'utf8');
    const token = (name) => {
      const match = new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})\\s*;`).exec(css);
      assert.ok(match, `${id}: --${name} is a literal colour`);
      return match[1];
    };
    for (const text of ['text-primary', 'text-secondary']) {
      for (const background of ['bg-base', 'bg-surface']) {
        const [high, low] = [luminance(token(text)), luminance(token(background))].sort((a, b) => b - a);
        const ratio = (high + 0.05) / (low + 0.05);
        if (ratio < 4.5) failures.push(`${id}: ${text} on ${background} is ${ratio.toFixed(2)}`);
      }
    }
  }
  assert.deepEqual(failures, []);
});
