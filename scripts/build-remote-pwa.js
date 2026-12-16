'use strict';

// Builds the Remote Control phone page (renderer/remote) into build/remote, which
// Desktop Jenny loads into memory and serves to paired devices. Same staging and
// rollback shape as scripts/build-browser.js: a failed build never damages the
// previous output.
const fs = require('node:fs');
const path = require('node:path');

const REMOTE_INPUTS = Object.freeze(['index.html', 'app.js', 'sw.js', 'styles.css', 'manifest.json']);
// Scripts that esbuild bundles; index.html and manifest.json are copied as they are, and styles.css is
// the token sheets followed by the page's own sheet.
const BUNDLED_INPUTS = Object.freeze(['app.js', 'sw.js']);
const COPIED_INPUTS = Object.freeze(['index.html', 'manifest.json']);
// The phone's own icons (full-bleed art inside the maskable safe zone), committed next to the page.
const ICON_NAMES = Object.freeze(['icon-192.png', 'icon-512.png']);
// Jenny's token sheets, in the order the page needs them; the page's own sheet follows.
const CSS_INPUTS = Object.freeze([
  'styles/foundation.css',
  'styles/foundation-widget-tokens.css',
  'styles/palette-slate.css',
  'styles/palette-chalk.css',
  'styles/components/buttons.css',
  'renderer/inventory/inventory.css',
  'renderer/inventory/inventory-segmented.css',
]);
// index.html, app.js, sw.js, styles.css, manifest.json and the two icons. No locale catalogue ships to the phone.
const OUTPUT_ENTRY_COUNT = REMOTE_INPUTS.length + ICON_NAMES.length;

function assertRegularFile(filePath, label) {
  let stat;
  try { stat = fs.statSync(filePath); } catch (error) { throw new Error(`Remote input is missing: ${label}`, { cause: error }); }
  if (!stat.isFile()) throw new Error(`Remote input is not a file: ${label}`);
}

// The web fonts are not served to the phone (the static allowlist has no font route) and the page uses the
// system font stack, so every font block is dropped, and the comments with them. Any other reference to a
// file that is not served stops the build instead of becoming a 404 on the phone. Each sheet keeps a
// one-line header naming where it came from.
function stripUnservedCss(css, label) {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/@font-face\s*\{[^}]*\}/g, '');
  if (/url\(\s*(?!["']?data:)/.test(stripped)) throw new Error(`Remote stylesheet refers to a file that is not served: ${label}`);
  return `/* ${label} */\n${stripped.trim()}\n`;
}

function remoteBundleOptions({ entry, outfile }) {
  return {
    entryPoints: [entry],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: ['es2020'],
    outfile,
    sourcemap: false,
    minify: true,
    logLevel: 'warning',
  };
}

function buildRemotePwa({ root = path.resolve(__dirname, '..'), esbuildImpl = null } = {}) {
  const projectRoot = path.resolve(root);
  const inputRoot = path.join(projectRoot, 'renderer', 'remote');
  const outputRoot = path.join(projectRoot, 'build', 'remote');
  const inputs = Object.fromEntries(REMOTE_INPUTS.map((name) => {
    const filePath = path.join(inputRoot, name);
    assertRegularFile(filePath, `renderer/remote/${name}`);
    return [name, filePath];
  }));
  const icons = Object.fromEntries(ICON_NAMES.map((name) => {
    const filePath = path.join(inputRoot, name);
    assertRegularFile(filePath, `renderer/remote/${name}`);
    return [name, filePath];
  }));
  const sheets = CSS_INPUTS.map((relative) => {
    const filePath = path.join(projectRoot, ...relative.split('/'));
    assertRegularFile(filePath, relative);
    return { relative, filePath };
  });
  const esbuild = esbuildImpl || require('esbuild');
  if (!esbuild || typeof esbuild.buildSync !== 'function') {
    throw new Error('esbuild is required for the remote bundle.');
  }
  const buildRoot = path.dirname(outputRoot);
  fs.mkdirSync(buildRoot, { recursive: true });
  if (fs.realpathSync(buildRoot) !== path.resolve(buildRoot)) throw new Error('Remote build directory cannot be a link.');
  if (fs.existsSync(outputRoot) && (!fs.lstatSync(outputRoot).isDirectory() || fs.lstatSync(outputRoot).isSymbolicLink())) {
    throw new Error('Remote output directory cannot be a link.');
  }
  const temporary = fs.mkdtempSync(path.join(buildRoot, '.remote-next-'));
  const previous = fs.mkdtempSync(path.join(buildRoot, '.remote-previous-'));
  fs.rmdirSync(previous);
  let oldMoved = false;
  let promoted = false;
  try {
    for (const name of COPIED_INPUTS) fs.copyFileSync(inputs[name], path.join(temporary, name));
    for (const name of BUNDLED_INPUTS) {
      esbuild.buildSync(remoteBundleOptions({ entry: inputs[name], outfile: path.join(temporary, name) }));
    }
    for (const name of ICON_NAMES) fs.copyFileSync(icons[name], path.join(temporary, name));
    const extraSheet = path.join(inputRoot, 'styles-chat.css');
    const pageSheets = [fs.readFileSync(inputs['styles.css'], 'utf8')];
    if (fs.existsSync(extraSheet)) {
      assertRegularFile(extraSheet, 'renderer/remote/styles-chat.css');
      pageSheets.push(fs.readFileSync(extraSheet, 'utf8'));
    }
    const css = [
      ...sheets.map(({ relative, filePath }) => stripUnservedCss(fs.readFileSync(filePath, 'utf8'), relative)),
      ...pageSheets,
    ].join('\n');
    fs.writeFileSync(path.join(temporary, 'styles.css'), css);
    for (const name of [...REMOTE_INPUTS, ...ICON_NAMES]) assertRegularFile(path.join(temporary, name), name);
    if (fs.readdirSync(temporary).length !== OUTPUT_ENTRY_COUNT) throw new Error('Unexpected remote output.');
    if (fs.existsSync(outputRoot)) { fs.renameSync(outputRoot, previous); oldMoved = true; }
    fs.renameSync(temporary, outputRoot);
    promoted = true;
  } finally {
    if (oldMoved && !promoted) fs.renameSync(previous, outputRoot);
    // Both recursive cleanup targets are unique children of the verified,
    // non-symlink buildRoot; no user-provided path is recursively removed.
    fs.rmSync(temporary, { recursive: true, force: true });
    if (promoted && oldMoved) fs.rmSync(previous, { recursive: true, force: true });
  }
  return Object.freeze({
    outputRoot,
    files: [...REMOTE_INPUTS, ...ICON_NAMES].map((name) => path.join(outputRoot, name)),
  });
}

if (require.main === module) {
  try {
    buildRemotePwa();
  } catch (error) {
    process.stderr.write(`${error?.message || 'Remote build failed.'}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  REMOTE_INPUTS, ICON_NAMES, CSS_INPUTS, remoteBundleOptions, stripUnservedCss, buildRemotePwa,
};
