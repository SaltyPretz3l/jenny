/* The renderer's startup script budget (UIUX-024).
 *
 * What this guards: the local script source the renderer loads at every startup, and the two ways
 * that cost has regressed before: a vendor-sized runtime landing as a synchronous <script> tag, and
 * boot-loaded source growing unnoticed. It is not meant to stop ordinary feature work.
 *
 * Owner decision, 2026-12-06 ("Yes, change it"; NEXT_STEPS.md Owner decisions). Until then one
 * ceiling covered every local script, lazy modules included, pinned to the measured byte with no
 * headroom, so each feature needed an owner-approved raise (about 40 in two weeks, none declined).
 * The rules now:
 *
 * - Boot-loaded scripts (the local <script> tags in index.html plus the manifest lists named in
 *   BOOT_MANIFEST_LISTS) have a byte and a count ceiling with real headroom. A change that fits
 *   needs no edit here and no approval.
 * - When a boot ceiling trips, the owner decides in that task: move something behind a lazy loader
 *   (scriptLoaderUtils.ensureScript, a list on a script manifest), or re-base the ceiling to the
 *   measured figure plus BOOT_BYTES_HEADROOM / BOOT_COUNT_HEADROOM. An agent does not raise it alone.
 * - Lazy modules (loaded on first open of their surface) are not counted. A manifest list that the
 *   app loads at boot is not lazy: name it in BOOT_MANIFEST_LISTS in the change that adds it.
 * - No single renderer script may pass MAX_SINGLE_SCRIPT_BYTES, lazy or not. This is the check that
 *   catches a bundled library pasted in as local source.
 * - Eager (non-defer) tags and the vendor runtimes keep their own assertions below, unchanged.
 *
 * One current-state note per ceiling; dated records go to docs/history/complexity-ratchet-history.md
 * (the earlier raise-by-raise notes are in this file's git history). The count of index.html tags
 * also has its own ratchet, `index_html_scripts` in scripts/checks/complexity_ratchet_baselines.json.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');

const BOOT_BYTES_HEADROOM = 500_000;
const BOOT_COUNT_HEADROOM = 25;
// 2026-12-11 (row 236 W1.2, the Setup scenes and Home dashboard moved to first-use manifests): measured
// 11,947,161 canonical bytes at boot (690 local index.html tags plus the 29 Chat workbench scripts), plus
// about 2%. The startup audit probe has two tags (one per phase) and is counted twice, as it always was.
const MAX_BOOT_SCRIPT_BYTES = 12_186_000;
// 2026-12-11 (row 236 W1.2): measured 719 boot scripts (690 local tags + 29 Chat workbench), plus about 2%.
// 2026-12-11 (row 236 closeout): the background effects and the Tune drawer moved to first-use manifests, which
// absorbs the 18 part scripts the row 236 splits added: measured 716 (743 before row 236). Ceiling kept at 733.
const MAX_BOOT_SCRIPT_COUNT = 733;
// 2026-12-06: the largest renderer script measures 63,363 bytes (renderer-settings-team-strings.js).
const MAX_SINGLE_SCRIPT_BYTES = 150_000;
const MAX_EAGER_SCRIPT_COUNT = 16; // headroom above the measured 9 non-defer local scripts
const MAX_EAGER_SCRIPT_BYTES = 300_000; // repo-LOCAL eager bytes only; vendor re-adds are caught by the eagerVendorPattern assertion below, not this budget (measureLocalScripts skips node_modules/ + vendor/)

// Manifest lists the app loads at boot rather than on first open, so their scripts are startup cost
// although index.html has no tag for them. `chatWorkbench` (row 190) is loaded in order by
// renderer/app/renderer-app-lifecycle-composition.js as soon as the artifact bridge exists.
const BOOT_MANIFEST_LISTS = Object.freeze([
  require('../renderer/shell/renderer-ide-script-manifest').chatWorkbench,
]);

function readIndexHtml() {
  return fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
}

// Measure canonical (LF) bytes, not raw on-disk bytes. These files are declared `text eol=lf` in
// .gitattributes, but a long-lived Windows checkout can still carry CRLF on disk while git reports
// the tree clean, so a raw statSync() made the ceilings machine-dependent (found 2026-08-20).
// Canonicalizing makes each constant mean the same number on every checkout.
function canonicalByteLength(absPath) {
  const buf = fs.readFileSync(absPath);
  let crlf = 0;
  for (let i = buf.indexOf(0x0d); i !== -1 && i < buf.length - 1; i = buf.indexOf(0x0d, i + 1)) {
    if (buf[i + 1] === 0x0a) crlf += 1;
  }
  return buf.length - crlf;
}

function measureLocalScripts(html) {
  const scripts = [];
  for (const script of new JSDOM(html).window.document.querySelectorAll('script[src]')) {
    const src = script.getAttribute('src');
    if (src.startsWith('node_modules/') || src.startsWith('vendor/')) {
      continue; // vendor bytes are a separate, already-tracked budget (mermaid/monaco/xterm loaders)
    }
    let bytes;
    try {
      bytes = canonicalByteLength(path.join(ROOT, src));
    } catch (_error) {
      bytes = 0; // a missing file is caught by renderer-shell-harness-parity.test.js, not this budget
    }
    scripts.push({ src, deferred: script.hasAttribute('defer'), bytes });
  }
  return scripts;
}

function measureBootScripts() {
  const indexedScripts = measureLocalScripts(readIndexHtml());
  const seen = new Set(indexedScripts.map((script) => script.src));
  const manifestScripts = [];
  for (const list of BOOT_MANIFEST_LISTS) {
    for (const [src] of list) {
      if (seen.has(src)) continue;
      seen.add(src);
      manifestScripts.push({ src, deferred: true, bytes: canonicalByteLength(path.join(ROOT, src)) });
    }
  }
  return { indexedScripts, bootScripts: [...indexedScripts, ...manifestScripts] };
}

function listRendererScripts() {
  return fs.readdirSync(path.join(ROOT, 'renderer'), { recursive: true })
    .map((entry) => `renderer/${String(entry).split(path.sep).join('/')}`)
    .filter((src) => src.endsWith('.js'));
}

test('boot-loaded local renderer scripts stay within the startup script/byte budget', () => {
  const { indexedScripts, bootScripts } = measureBootScripts();
  const bootBytes = bootScripts.reduce((sum, s) => sum + s.bytes, 0);
  const eager = indexedScripts.filter((s) => !s.deferred);
  const eagerBytes = eager.reduce((sum, s) => sum + s.bytes, 0);

  assert.ok(BOOT_MANIFEST_LISTS.every((list) => Array.isArray(list) && list.length > 0), 'a boot manifest list is missing or empty');
  assert.ok(
    bootScripts.length <= MAX_BOOT_SCRIPT_COUNT,
    `the renderer now loads ${bootScripts.length} local scripts at boot (budget: ${MAX_BOOT_SCRIPT_COUNT}). ` +
    'Ask the owner: load the new surface on first open instead, or re-base MAX_BOOT_SCRIPT_COUNT to the measured count plus BOOT_COUNT_HEADROOM.'
  );
  assert.ok(
    bootBytes <= MAX_BOOT_SCRIPT_BYTES,
    `the renderer's boot-loaded local scripts now total ${bootBytes} bytes (budget: ${MAX_BOOT_SCRIPT_BYTES}). ` +
    'Ask the owner: move a surface behind a lazy loader (scriptLoaderUtils.ensureScript or a script manifest list), ' +
    'or re-base MAX_BOOT_SCRIPT_BYTES to the measured total plus BOOT_BYTES_HEADROOM.'
  );
  assert.ok(
    eager.length <= MAX_EAGER_SCRIPT_COUNT,
    `index.html now has ${eager.length} non-defer local scripts (budget: ${MAX_EAGER_SCRIPT_COUNT}): ` +
    `${eager.map((s) => s.src).join(', ')}`
  );
  assert.ok(
    eagerBytes <= MAX_EAGER_SCRIPT_BYTES,
    `index.html's non-defer local scripts now total ${eagerBytes} bytes (budget: ${MAX_EAGER_SCRIPT_BYTES}). ` +
    'Eager (non-defer) bytes block first paint; a hidden-until-activated surface\'s vendor runtime ' +
    'belongs behind a lazy loader (ensureScript), not a synchronous <script> tag.'
  );
});

test('no single local renderer script is library-sized', () => {
  const sources = new Set([...measureBootScripts().bootScripts.map((s) => s.src), ...listRendererScripts()]);
  assert.ok(sources.size > 1000, `expected to measure the whole renderer, found ${sources.size} scripts`);
  const oversized = [...sources]
    .map((src) => ({ src, bytes: canonicalByteLength(path.join(ROOT, src)) }))
    .filter((s) => s.bytes > MAX_SINGLE_SCRIPT_BYTES)
    .map((s) => `${s.src} (${s.bytes})`);
  assert.deepEqual(
    oversized,
    [],
    `local scripts over ${MAX_SINGLE_SCRIPT_BYTES} bytes: ${oversized.join(', ')}. A file this size is usually a ` +
    'bundled library: load it from node_modules/ or vendor/ behind a lazy loader ' +
    '(see renderer-mermaid-runtime-loader.js / renderer-monaco-editor-utils.js / renderer-ide-xterm-loader.js).'
  );
});

test('xterm, KaTeX, Mermaid, and Monaco vendor runtimes are lazy-loaded, not eager <script> tags', () => {
  const scripts = [...new JSDOM(readIndexHtml()).window.document.querySelectorAll('script[src]')];
  assert.ok(scripts.length > 0, 'index.html has script tags');
  const matches = scripts
    .filter((script) => !script.hasAttribute('defer') && /^node_modules\/(?:@xterm|katex|mermaid|monaco-editor)\//.test(script.getAttribute('src')))
    .map((script) => script.getAttribute('src'));
  assert.deepEqual(
    matches,
    [],
    `found eager <script> tags for xterm/KaTeX/Mermaid/Monaco runtimes that should be lazy-loaded: ${matches.join(', ')}`
  );
});
