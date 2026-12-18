'use strict';

// Row 259 (C1 / D2 A): shared Team selection/link/code fallback context menu helper and manifest registration.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const fallback = require('../renderer/team/renderer-team-context-fallback');
const manifest = require('../renderer/shell/renderer-settings-script-manifest');
const contextMenu = require('../renderer/inventory/context-menu');

function setupDom(html) {
  const dom = new JSDOM(`<!doctype html><body><div id="teamRoot">${html}</div></body>`, { url: 'https://jenny.invalid/' });
  const { window } = dom;
  const saved = { window: globalThis.window, document: globalThis.document, inventoryContextMenu: globalThis.inventoryContextMenu };
  const copied = [];
  window.jennyShell = { clipboard: { writeText: (text) => { copied.push(text); return Promise.resolve(); } } };
  globalThis.window = window;
  globalThis.document = window.document;
  globalThis.inventoryContextMenu = contextMenu;
  const restore = () => {
    contextMenu.hide({ restoreFocus: false });
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete globalThis[k]; else globalThis[k] = v;
    }
  };
  return { window, doc: window.document, root: window.document.getElementById('teamRoot'), copied, restore };
}

function stubSelection(doc, text, { isCollapsed = false } = {}) {
  doc.getSelection = () => ({ isCollapsed, toString: () => text });
}

test('C1: SPARK_ICON matches Jenny 4-point star and manifest registers fallback before message/project actions', () => {
  assert.ok(fallback.SPARK_ICON.includes('<svg') && fallback.SPARK_ICON.includes('M8 2l1.4 4.6L14 8l-4.6 1.4L8 14l-1.4-4.6L2 8l4.6-1.4z'));
  const tab = manifest.teamTab.map(([src]) => src);
  const idx = tab.indexOf('renderer/team/renderer-team-context-fallback.js');
  assert.ok(idx >= 0, 'registered in teamTab');
  assert.ok(idx < tab.indexOf('renderer/team/renderer-team-message-actions.js'), 'loads before message-actions');
  assert.ok(idx < tab.indexOf('renderer/team/renderer-team-project-actions.js'), 'loads before project-actions');
});

test('C1: selectedText returns trimmed non-empty text and empty string when collapsed or blank', (t) => {
  const env = setupDom('<p>Hello world</p>');
  t.after(env.restore);
  stubSelection(env.doc, '  highlighted text  ');
  assert.equal(fallback.selectedText(env.doc), 'highlighted text');
  stubSelection(env.doc, '   ');
  assert.equal(fallback.selectedText(env.doc), '');
  stubSelection(env.doc, 'collapsed text', { isCollapsed: true });
  assert.equal(fallback.selectedText(env.doc), '');
});

test('C1: buildSelectionOrTargetItems returns null when no selection, link, or code block applies', (t) => {
  const env = setupDom('<p id="plain">Plain prose</p><pre id="empty"><code>   </code></pre>');
  t.after(env.restore);
  stubSelection(env.doc, '');
  assert.equal(fallback.buildSelectionOrTargetItems({ event: { target: env.doc.getElementById('plain') }, doc: env.doc }), null);
  assert.equal(fallback.buildSelectionOrTargetItems({ event: { target: env.doc.getElementById('empty') }, doc: env.doc }), null);
});

test('C1: selection builds Copy, optional Copy with source / Pin selection, and 1-level Message actions submenu', (t) => {
  const env = setupDom('<p id="msg">Important note</p>');
  t.after(env.restore);
  stubSelection(env.doc, 'Important note');
  const calls = [];
  const items = fallback.buildSelectionOrTargetItems({
    event: { target: env.doc.getElementById('msg') },
    doc: env.doc,
    copyText: (text) => calls.push(['copy', text]),
    copyWithSource: (text) => calls.push(['source', text]),
    pinSelection: (text) => calls.push(['pin', text]),
    rowItems: [{ value: 'reply', label: 'Reply', action: () => calls.push(['reply']) }],
    rowMenuLabel: 'Message actions',
  });
  assert.deepEqual(items.map((i) => (i.separator ? '---' : i.value)), ['copy', 'copy-with-source', 'pin-selection', '---', 'row-actions']);
  assert.equal(items[0].shortcutHint, 'Ctrl+C');
  assert.equal(items[4].label, 'Message actions');
  assert.equal(items[4].items.length, 1);
  items[0].action();
  items[1].action();
  items[2].action();
  assert.deepEqual(calls, [['copy', 'Important note'], ['source', 'Important note'], ['pin', 'Important note']]);
});

test('C1: link builds Copy link and Open link; code block builds Copy code only when no selection', (t) => {
  const env = setupDom('<a id="lnk" href="https://example.com/docs">Docs</a><div class="markdown-code-block"><pre><code id="cd">const x = 1;\n</code></pre></div>');
  t.after(env.restore);
  stubSelection(env.doc, '');
  const opened = [];
  const copied = [];
  const linkItems = fallback.buildSelectionOrTargetItems({
    event: { target: env.doc.getElementById('lnk') },
    doc: env.doc,
    copyText: (text) => copied.push(text),
    openLink: (href) => opened.push(href),
  });
  assert.deepEqual(linkItems.map((i) => i.value), ['copy-link', 'open-link']);
  linkItems[0].action();
  linkItems[1].action();
  assert.deepEqual(copied, ['https://example.com/docs']);
  assert.deepEqual(opened, ['https://example.com/docs']);

  const codeItems = fallback.buildSelectionOrTargetItems({
    event: { target: env.doc.getElementById('cd') },
    doc: env.doc,
    copyText: (text) => copied.push(text),
  });
  assert.deepEqual(codeItems.map((i) => i.value), ['copy-code']);
  codeItems[0].action();
  assert.equal(copied[1], 'const x = 1;\n');

  stubSelection(env.doc, 'const x');
  const selInCode = fallback.buildSelectionOrTargetItems({
    event: { target: env.doc.getElementById('cd') },
    doc: env.doc,
    copyText: (text) => copied.push(text),
  });
  assert.deepEqual(selInCode.map((i) => i.value), ['copy'], 'selection suppresses duplicate Copy code');
});

test('C1: bindTeamFallbackMenu opens inventoryContextMenu, skips defaultPrevented/editable targets, and disposes cleanly', async (t) => {
  const env = setupDom('<p id="body">Some text</p><a id="a" href="https://jenny.local/test">Link</a><textarea id="ta">edit</textarea><input id="inp" value="x">');
  t.after(env.restore);
  const dispose = fallback.bindTeamFallbackMenu(env.root);
  t.after(dispose);

  const fire = (el, { cancelPrev = false } = {}) => {
    const ev = new env.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 20, clientY: 30 });
    if (cancelPrev) ev.preventDefault();
    el.dispatchEvent(ev);
    return ev;
  };

  stubSelection(env.doc, 'Some text');
  const ev = fire(env.doc.getElementById('body'));
  assert.equal(ev.defaultPrevented, true);
  const menu = env.doc.querySelector('.inv-context-menu');
  assert.ok(menu, 'fallback menu opened');
  const copyBtn = menu.querySelector('[data-value="copy"]');
  assert.ok(copyBtn);
  copyBtn.click();
  await Promise.resolve();
  assert.deepEqual(env.copied, ['Some text']);

  // Already defaultPrevented: does not open.
  const already = fire(env.doc.getElementById('body'), { cancelPrev: true });
  assert.equal(already.defaultPrevented, true);
  assert.equal(env.doc.querySelector('.inv-context-menu'), null);

  // Editable textarea / input: ignored.
  assert.equal(fire(env.doc.getElementById('ta')).defaultPrevented, false);
  assert.equal(fire(env.doc.getElementById('inp')).defaultPrevented, false);
  assert.equal(env.doc.querySelector('.inv-context-menu'), null);

  // Dispose removes listener.
  dispose();
  assert.equal(fire(env.doc.getElementById('a')).defaultPrevented, false);
  assert.equal(env.doc.querySelector('.inv-context-menu'), null);
});
