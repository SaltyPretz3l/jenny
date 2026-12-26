'use strict';

// The phone uses the desktop's own controls and themes (row 229, A14 to A18): its sheets give a shared control only
// size and place, a change and a file row are the desktop's, and the phone can show the PC's theme.
// new-test-file: a rule across all the phone's sheets and the shared controls, with no earlier test file of its own.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const {
  createRemoteState, applyAppearance, resolvePalette, PREF_THEME, PREF_PC_THEME,
} = require('../../renderer/remote/remote-state');
const { applyPalette, themeSheetHref } = require('../../renderer/remote/remote-palette');
const { renderDiff, fileRow } = require('../../renderer/remote/views/diff-view');
const { renderMarkdown } = require('../../renderer/remote/remote-markdown');
const { jt } = require('../../renderer/remote/remote-i18n');
const { parseUnifiedDiffHunks } = require('../../shared/unified-diff-lines');
const { resolvePaletteBootColors } = require('../../shared/appearance-utils');

const ROOT = path.resolve(__dirname, '../..');
const PHONE_DIR = path.join(ROOT, 'renderer', 'remote');

const freshDom = () => new JSDOM('<!doctype html><head><meta name="theme-color" content=""></head><body></body>');

// ---- Themes ----

function memoryState(entries = []) {
  const data = new Map(entries);
  const writes = [];
  const storage = {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => { writes.push(key); data.set(key, value); },
    removeItem: (key) => data.delete(key),
  };
  return { data, writes, state: createRemoteState({ storage }) };
}

test('a phone that never chose looks like the PC, and a choice already made is kept', () => {
  assert.equal(memoryState().state.theme(), 'pc');
  assert.equal(memoryState([[PREF_THEME, 'neon']]).state.theme(), 'pc');
  for (const value of ['system', 'dark', 'light', 'pc']) assert.equal(memoryState([[PREF_THEME, value]]).state.theme(), value);
});

test('the PC theme is checked against the known list, remembered, and answered while the PC is not heard from', () => {
  const { data, writes, state } = memoryState();
  assert.equal(state.pcAppearance(), null);
  state.set({ bootstrap: { appearance: { palette_id: 'paper', follow_system: false, extra: '<x>' } } });
  assert.deepEqual(state.pcAppearance(), { palette_id: 'paper', follow_system: false });
  assert.deepEqual(state.pcAppearance(), { palette_id: 'paper', follow_system: false });
  assert.deepEqual(writes, [PREF_PC_THEME], 'written once, not on every change of state');
  for (const appearance of [{ palette_id: '../x' }, { palette_id: 'neon' }, 'paper', {}]) {
    state.set({ bootstrap: { appearance } });
    assert.equal(state.pcAppearance(), null, JSON.stringify(appearance));
  }
  state.set({ bootstrap: null });
  assert.deepEqual(state.pcAppearance(), { palette_id: 'paper', follow_system: false });
  for (const stored of ['{', '"paper"', '{"palette_id":"neon"}', 'null']) {
    data.set(PREF_PC_THEME, stored);
    assert.equal(state.pcAppearance(), null, stored);
  }
});

test('Same as PC means the PC theme, or System when the PC follows its own or names none', () => {
  const light = { defaultView: { matchMedia: () => ({ matches: true }) } };
  assert.equal(resolvePalette('pc', light, { palette_id: 'aurora', follow_system: false }), 'aurora');
  assert.equal(resolvePalette('pc', light, { palette_id: 'aurora', follow_system: true }), 'chalk');
  assert.equal(resolvePalette('pc', light, { palette_id: 'neon' }), 'chalk');
  assert.equal(resolvePalette('pc', null, null), 'slate');
  assert.equal(resolvePalette('dark', light, { palette_id: 'aurora' }), 'slate');
  assert.equal(resolvePalette('system', light, { palette_id: 'aurora' }), 'chalk');
});

function appearanceRig() {
  const dom = freshDom();
  const doc = dom.window.document;
  const links = () => [...doc.querySelectorAll('link[rel="stylesheet"]')];
  return {
    doc,
    links,
    palette: () => doc.documentElement.getAttribute('data-palette'),
    meta: () => doc.querySelector('meta').getAttribute('content'),
    show: (id) => applyAppearance(doc, { theme: 'pc', pc: { palette_id: id, follow_system: false } }),
    fire: (type, link = links().at(-1)) => link.dispatchEvent(new dom.window.Event(type)),
  };
}

test('a theme is named only once its sheet has loaded, with its scheme and the browser bar colour', () => {
  const rig = appearanceRig();
  rig.show('slate');
  assert.equal(rig.links().length, 0, 'Slate is part of the page sheet');
  rig.show('paper');
  rig.show('paper');
  assert.deepEqual(rig.links().map((link) => link.getAttribute('href')), ['/themes/paper.css']);
  assert.equal(rig.palette(), 'slate', 'no page without its sheet');
  rig.fire('load');
  assert.equal(rig.palette(), 'paper');
  assert.equal(rig.doc.documentElement.getAttribute('data-scheme'), 'light');
  assert.equal(rig.meta(), resolvePaletteBootColors('paper').bg);
  assert.equal(rig.links()[0].id, 'rp-theme');
});

test('quick changes end on the theme asked for last, with one theme sheet', () => {
  const rig = appearanceRig();
  rig.show('paper');
  rig.fire('load');
  rig.show('aurora');
  const late = rig.links().at(-1);
  rig.show('lexicon');
  assert.equal(late.isConnected, false);
  rig.fire('load', late);
  assert.equal(rig.palette(), 'paper', 'the old answer is ignored');
  rig.fire('load');
  assert.equal(rig.palette(), 'lexicon');
  assert.deepEqual(rig.links().map((link) => [link.id, link.getAttribute('href')]), [['rp-theme', '/themes/lexicon.css']]);
  // Back to a theme that needs no sheet while one is on its way.
  rig.show('aurora');
  rig.show('midnight');
  assert.equal(rig.palette(), 'midnight');
  assert.equal(rig.links().length, 1);
});

test('a sheet that cannot be loaded leaves the phone on System and is not asked for on every change', () => {
  const rig = appearanceRig();
  rig.show('rocko');
  rig.fire('error');
  assert.equal(rig.palette(), 'slate');
  assert.equal(rig.links().length, 0);
  rig.show('rocko');
  assert.equal(rig.links().length, 0);
  rig.show('paper');
  rig.show('rocko');
  assert.equal(rig.links().at(-1).getAttribute('href'), '/themes/rocko.css', 'tried again after another theme');
  rig.fire('error');
  const later = Date.now() + 60_000;
  applyPalette(rig.doc, 'rocko', 'slate', () => later);
  assert.equal(rig.links().at(-1).getAttribute('href'), '/themes/rocko.css', 'and after a while: the PC may be back');
});

test('only a theme in the closed list ever becomes an address', () => {
  for (const id of ['../x', 'neon', '', undefined, 'slate', 'chalk', 'midnight']) assert.equal(themeSheetHref(id), null, String(id));
  const rig = appearanceRig();
  rig.show('../../secret');
  assert.equal(rig.links().length, 0);
});

// ---- The change and the file row ----

test('hunks are read from their headers, and cut or odd text does not throw', () => {
  assert.deepEqual(parseUnifiedDiffHunks('--- a\n+++ b\n@@ -3 +3,2 @@\n-x\r\n+y\n+z\n\\ No newline at end of file\n@@ -9,0 +11 @@\n+w\n'), [
    {
      oldStart: 3, oldLines: 1, newStart: 3, newLines: 2, lines: ['-x', '+y', '+z'],
    },
    {
      oldStart: 9, oldLines: 0, newStart: 11, newLines: 1, lines: ['+w'],
    },
  ]);
  assert.deepEqual(parseUnifiedDiffHunks('@@ -1,2 +1'), []);
  assert.deepEqual(parseUnifiedDiffHunks(undefined), []);
});

test('a change that was cut, has no header or is empty still shows every line it carries', () => {
  const doc = freshDom().window.document;
  const rows = (unified) => [...renderDiff(doc, { path_label: 'a.txt', unified }, jt).querySelectorAll('.diff-line .diff-content')].map((node) => node.textContent);
  assert.deepEqual(rows('--- a\n+++ b\n@@ -1,4 +1,4 @@\n keep\n-ol'), ['keep', 'ol']);
  assert.deepEqual(rows('--- a\n+++ b\n-gone\n+here\n\\ No newline at end of file'), ['gone', 'here']);
  assert.deepEqual(rows('@@ -1,2 +1,2 @@\n a\n@@ -5'), ['a']);
  for (const unified of ['', '@@', '@@ -1 +1 @@', undefined]) assert.deepEqual(rows(unified), [], String(unified));
});

test('several edits that each start at line 1 show no count of unchanged lines', () => {
  const doc = freshDom().window.document;
  const unified = '@@ -1,1 +1,1 @@\n-a\n+b\n@@ -1,1 +1,1 @@\n-c\n+d';
  const node = renderDiff(doc, { path_label: 'a.js', unified }, jt);
  assert.equal(node.querySelectorAll('.diff-line').length, 4);
  assert.doesNotMatch(node.textContent, /unmodified/i);
});

test('a file row is the desktop two-line row on one button, and writes no style attribute into the page', () => {
  const dom = freshDom();
  const doc = dom.window.document;
  const parsed = [];
  const inner = Object.getOwnPropertyDescriptor(dom.window.Element.prototype, 'innerHTML');
  Object.defineProperty(dom.window.Element.prototype, 'innerHTML', {
    configurable: true, get: inner.get, set(html) { parsed.push(String(html)); inner.set.call(this, html); },
  });
  const row = fileRow(doc, {
    path: 'src/app/main.js', added: 3, removed: 1, note: 'new', data: { 'file-path': 'src/app/main.js' },
  }, jt);
  // The page's content security policy refuses a style attribute, so the colour is set on the node instead.
  assert.ok(parsed.length > 0);
  for (const html of parsed) assert.doesNotMatch(html, /\sstyle=/);
  assert.equal(row.tagName, 'BUTTON');
  assert.ok(row.classList.contains('file-diff--stacked'));
  assert.ok(row.querySelector('.file-diff-language-dot').style.getPropertyValue('--lang-dot'));
  assert.equal(row.querySelector('.file-diff-basename').textContent, 'main.js');
  assert.match(row.querySelector('.file-diff-directory').textContent, /^src\/app/);
  assert.equal(row.querySelector('.file-diff-note').textContent, 'new');
  assert.equal(row.querySelector('.file-diff-count-add').textContent, '+3');
  assert.equal(row.querySelector('.file-diff-count-remove').textContent, '−1');
  assert.equal(row.getAttribute('data-file-path'), 'src/app/main.js');
  const bare = fileRow(doc, { path: 'main.js', added: null });
  assert.equal(bare.querySelector('.file-diff-count-add, .file-diff-count-remove'), null);
});

test('a screen reader is told the whole of a changed line, as it may be what is allowed', () => {
  const doc = freshDom().window.document;
  const line = `${'a '.repeat(200)}rm -rf`;
  const shown = renderDiff(doc, { path_label: 'a.sh', unified: `--- a.sh\n+++ a.sh\n@@ -0,0 +1,1 @@\n+${line}` }, jt);
  assert.match(shown.querySelector('[aria-label^="Added line"]').getAttribute('aria-label'), /rm -rf$/);
});

test('code in a reply is the desktop code block, with its language dot and a Copy button', () => {
  const doc = freshDom().window.document;
  doc.body.appendChild(renderMarkdown(doc, '```js\nrun()\n```', { jt }));
  const block = doc.querySelector('.chat-bubble-markdown > .markdown-code-block');
  const language = block.querySelector('.markdown-code-header .markdown-code-language');
  assert.equal(language.textContent, 'js');
  assert.ok(language.style.getPropertyValue('--lang-dot'));
  assert.ok(block.querySelector('.markdown-code-header [data-action="copy-code"]'));
  assert.equal(block.querySelector('pre').textContent, 'run()\n');
});
