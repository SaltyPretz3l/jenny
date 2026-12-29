'use strict';

// Builds the Remote Control phone page (renderer/remote) into build/remote, which
// Desktop Jenny loads into memory and serves to paired devices. Same staging and
// rollback shape as scripts/build-browser.js: a failed build never damages the
// previous output.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { THEME_SHEET_IDS } = require('../services/remote/remote-static');

// Scripts loaded only by the screen that needs them (renderer/remote/remote-chunk.js).
const CHUNK_INPUTS = Object.freeze(['chunk-pdf.js', 'chunk-pdf-worker.js', 'chunk-terminal.js', 'chunk-markup.js']);
// markup.css comes with chunk-markup.js, never at boot: the desktop viewer's sheet, then the phone's changes to it.
const MARKUP_SHEETS = Object.freeze(['styles/image-viewer.css', 'renderer/remote/styles-markup.css']);
const REMOTE_INPUTS = Object.freeze(['index.html', 'app.js', 'sw.js', 'styles.css', 'manifest.json', ...CHUNK_INPUTS]);
// Scripts that esbuild bundles; index.html and manifest.json are copied as they are, styles.css is
// the desktop's sheets followed by the page's own, and themes/ holds one sheet for each desktop theme.
const BUNDLED_INPUTS = Object.freeze(['app.js', 'sw.js', ...CHUNK_INPUTS]);
const COPIED_INPUTS = Object.freeze(['index.html', 'manifest.json']);
// The phone's own icons (full-bleed art inside the maskable safe zone), committed next to the page.
const ICON_NAMES = Object.freeze(['icon-192.png', 'icon-512.png']);
// The desktop's sheets (tokens, then the controls the phone shares), in the order the page needs them; the page's
// own sheets follow.
const CSS_INPUTS = Object.freeze([
  'styles/foundation.css',
  'styles/foundation-widget-tokens.css',
  'styles/palette-slate.css',
  'styles/palette-chalk.css',
  'styles/components/buttons.css',
  'renderer/inventory/inventory.css',
  'renderer/inventory/inventory-segmented.css',
  'renderer/inventory/inventory-disclosure.css',
  'styles/components/inventory-fields.css',
  'styles/chat-timeline-tokens.css',
  'styles/chat-sprite-dot.css',
  'styles/code-syntax-tokens.css',
  'styles/chat-tool-diff.css',
  'styles/markdown.css',
]);
// Sheets that hold far more than the phone needs: only what stands between the two markers is taken.
const MARKED_INPUTS = Object.freeze(['styles/markdown.css']);
const MARK_START = '/* phone:code-block:start */';
const MARK_END = '/* phone:code-block:end */';
const THEME_INPUTS = Object.freeze(THEME_SHEET_IDS.map((id) => `styles/palette-${id}.css`));
// The page's own sheets, in order: styles.css is the frame, the others belong to one part of the page each.
const PAGE_SHEETS = Object.freeze(['styles.css', 'styles-frame.css', 'styles-hub.css', 'styles-chat.css', 'styles-team.css', 'styles-files.css', 'styles-viewer.css',
  'styles-git.css', 'styles-terminal.css', 'styles-made.css', 'styles-home.css', 'styles-board.css',
  'styles-teamwork.css', 'styles-motion.css']);
// Every input, the two icons, markup.css and themes/. No locale catalogue ships to the phone.
const OUTPUT_ENTRY_COUNT = REMOTE_INPUTS.length + ICON_NAMES.length + 2;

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

// The marked regions of a sheet, joined. A marker that is missing or unpaired stops the build: the phone would
// otherwise draw that control with no look at all.
function markedRules(css, label) {
  const parts = css.split(MARK_START);
  const regions = parts.slice(1).map((part) => part.split(MARK_END));
  const paired = regions.length > 0 && !parts[0].includes(MARK_END) && regions.every((pieces) => pieces.length === 2);
  if (!paired) throw new Error(`Remote stylesheet has no marked region: ${label}`);
  return regions.map((pieces) => pieces[0]).join('\n');
}

function readSheet({ relative, filePath }) {
  const css = fs.readFileSync(filePath, 'utf8');
  return stripUnservedCss(MARKED_INPUTS.includes(relative) ? markedRules(css, relative) : css, relative);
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
    metafile: true,
  };
}

const outputFiles = (root) => [...REMOTE_INPUTS, ...ICON_NAMES, 'markup.css', ...THEME_SHEET_IDS.map((id) => `themes/${id}.css`)]
  .map((name) => path.join(root, 'build', 'remote', name));
// Beside the output, never in it: what is in there is served or packaged.
const stampPath = (root) => path.join(root, 'build', '.remote-build-stamp.json');

// Covers esbuild, this script (and so its options and lists), every file that went in and every file that came out.
function computeStamp(root, inputs) {
  const hash = crypto.createHash('sha256').update(require('esbuild/package.json').version);
  for (const file of [__filename, ...inputs.map((input) => path.resolve(root, input)), ...outputFiles(root)]) {
    const bytes = fs.readFileSync(file);
    hash.update(`\0${path.relative(root, file)}\0${bytes.length}\0`).update(bytes);
  }
  return hash.digest('hex');
}

// False when a source or the output is not what the last build left. Reads only.
function isRemotePageCurrent({ root = path.resolve(__dirname, '..') } = {}) {
  try {
    const { value, inputs } = JSON.parse(fs.readFileSync(stampPath(root), 'utf8'));
    return value === computeStamp(root, inputs);
  } catch {
    return false;
  }
}

function writeStamp(root, sources, startedAt) {
  const inputs = [...new Set(sources.map((file) => path.relative(root, file)))].sort();
  // A source written after the build read it is not in the page: without a stamp the next look builds again.
  if (inputs.some((input) => fs.statSync(path.resolve(root, input)).mtimeMs > startedAt)) return;
  fs.writeFileSync(stampPath(root), `${JSON.stringify({ value: computeStamp(root, inputs), inputs }, null, 2)}\n`);
}

function buildRemotePwa({ root = path.resolve(__dirname, '..'), esbuildImpl = null } = {}) {
  const startedAt = Date.now();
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
  const desktopSheet = (relative) => {
    const filePath = path.join(projectRoot, ...relative.split('/'));
    assertRegularFile(filePath, relative);
    return { relative, filePath };
  };
  const sheets = CSS_INPUTS.map(desktopSheet);
  const themes = THEME_INPUTS.map(desktopSheet);
  const markupSheets = MARKUP_SHEETS.map(desktopSheet);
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
  const bundled = [];
  try {
    for (const name of COPIED_INPUTS) fs.copyFileSync(inputs[name], path.join(temporary, name));
    for (const name of BUNDLED_INPUTS) {
      const built = esbuild.buildSync(remoteBundleOptions({ entry: inputs[name], outfile: path.join(temporary, name) }));
      // Named from the working directory; what is no file (a module left out for browsers) has nothing to watch.
      bundled.push(...Object.keys(built?.metafile?.inputs || {}).map((file) => path.resolve(file)).filter((file) => fs.existsSync(file)));
    }
    for (const name of ICON_NAMES) fs.copyFileSync(icons[name], path.join(temporary, name));
    const pageSheets = PAGE_SHEETS.map((name) => {
      const filePath = path.join(inputRoot, name);
      assertRegularFile(filePath, `renderer/remote/${name}`);
      return stripUnservedCss(fs.readFileSync(filePath, 'utf8'), `renderer/remote/${name}`);
    });
    const css = [...sheets.map(readSheet), ...pageSheets].join('\n');
    fs.writeFileSync(path.join(temporary, 'styles.css'), css);
    fs.writeFileSync(path.join(temporary, 'markup.css'), markupSheets.map(readSheet).join('\n'));
    const themeRoot = path.join(temporary, 'themes');
    fs.mkdirSync(themeRoot);
    themes.forEach((sheet, index) => fs.writeFileSync(path.join(themeRoot, `${THEME_SHEET_IDS[index]}.css`), readSheet(sheet)));
    for (const name of [...REMOTE_INPUTS, ...ICON_NAMES]) assertRegularFile(path.join(temporary, name), name);
    if (fs.readdirSync(temporary).length !== OUTPUT_ENTRY_COUNT
      || fs.readdirSync(themeRoot).length !== THEME_SHEET_IDS.length) throw new Error('Unexpected remote output.');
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
  if (bundled.length) {
    const copied = [...Object.values(inputs), ...Object.values(icons), ...PAGE_SHEETS.map((name) => path.join(inputRoot, name))];
    writeStamp(projectRoot, [...bundled, ...copied, ...[...sheets, ...themes, ...markupSheets].map((sheet) => sheet.filePath)], startedAt);
  }
  return Object.freeze({ outputRoot, files: outputFiles(projectRoot) });
}

// For Jenny run from her sources: builds only when the page is missing or no longer matches them.
function refreshRemotePwa(options) {
  return isRemotePageCurrent(options) ? null : buildRemotePwa(options);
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
  REMOTE_INPUTS, ICON_NAMES, CSS_INPUTS, THEME_INPUTS, PAGE_SHEETS, MARKUP_SHEETS, remoteBundleOptions, stripUnservedCss, buildRemotePwa,
  isRemotePageCurrent, refreshRemotePwa,
};
