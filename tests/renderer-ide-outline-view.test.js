'use strict';

/* Outline view (row 82 O1): the active file's symbols in the explorer's row grammar,
 * following the cursor, revealing on click, Collapse All and sort; plus the optional
 * `outline` view seam in the layout model, the config schema and the palette rows.
 * JSDOM, a fake editor host and model, manual timers; the real providers. */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createIdeOutlineView } = require('../renderer/features/renderer-ide-outline-view');
const { createFakeTimers } = require('./helpers/fake-timers');
const model = require('../shared/workbench-layout-model');
const ops = require('../renderer/shared/workbench-layout-ops');
const legacy = require('../renderer/shared/workbench-layout-legacy');
const { normalizeWorkspaceIde } = require('../services/workspace-ide-config-schema');
const { createIdeCommandRegistry } = require('../renderer/features/renderer-ide-command-registry');
const { registerIdePaletteCommands } = require('../renderer/features/renderer-ide-palette-commands');

const MD = ['# Guide', 'intro', '## Install', '### Windows', 'steps', '### Linux', '## Use', '# Appendix'].join('\n');

function fakeModel(text, languageId) {
  let value = text;
  let version = 1;
  const listeners = new Set();
  const lineStarts = () => {
    const starts = [0];
    for (let i = 0; i < value.length; i += 1) if (value[i] === '\n') starts.push(i + 1);
    return starts;
  };
  return {
    getValue: () => value,
    getValueLength: () => value.length,
    getVersionId: () => version,
    getLanguageId: () => languageId,
    getPositionAt(offset) {
      const starts = lineStarts();
      let line = 0;
      while (line + 1 < starts.length && starts[line + 1] <= offset) line += 1;
      return { lineNumber: line + 1, column: offset - starts[line] + 1 };
    },
    getValueInRange: (range) => value.split('\n').slice(0, range.endLineNumber - 1).join('\n'),
    onDidChangeContent(listener) { listeners.add(listener); return { dispose: () => listeners.delete(listener) }; },
    get listenerCount() { return listeners.size; },
    edit(next) { value = next; version += 1; for (const listener of [...listeners]) listener({}); },
  };
}

function setup(t, opts = {}) {
  const dom = new JSDOM('<!doctype html><html><body><div id="host" tabindex="-1"></div><div id="editor" tabindex="-1"></div></body></html>');
  const { window } = dom;
  const host = window.document.getElementById('host');
  const docs = new Map();
  const state = { path: opts.path ?? 'docs/guide.md', cursor: opts.cursor || 1, visible: opts.visible !== false, reveals: [], focused: 0, large: false };
  if (state.path) docs.set(state.path, opts.model || fakeModel(opts.text ?? MD, opts.languageId || 'markdown'));
  const editorHost = {
    getFocusedPath: () => '',
    getActivePath: () => state.path,
    getModel: (path) => docs.get(path) || null,
    getDocumentKind: (path) => (docs.has(path) ? 'file' : ''),
    getActiveLanguageId: () => docs.get(state.path)?.getLanguageId() || '',
    getCursorInfo: () => ({ lineNumber: state.cursor, column: 1 }),
    isLargeFile: () => state.large,
    revealPosition: (path, line, column) => state.reveals.push([path, line, column]),
    focus: () => { state.focused += 1; window.document.getElementById('editor').focus(); },
  };
  const timers = createFakeTimers();
  const delays = []; // every requested debounce, reset by the test that reads it
  const view = createIdeOutlineView({
    getViewDeps: () => ({ getMountEl: () => host, isActivePanel: () => state.visible }),
    editorHost,
    getSymbolNav: () => opts.symbolNav || null,
    escapeHtml: opts.escapeHtml,
    windowRef: window,
    setTimeoutFn: (fn, ms) => { delays.push(ms); return timers.setTimeout(fn, ms); },
    clearTimeoutFn: timers.clearTimeout,
    appendClientLog: () => {},
  });
  t.after(() => {
    view.dispose();
    window.close();
  });
  const flush = () => { while (timers.pending()) timers.runPending(); };
  const rows = () => [...host.querySelectorAll('[data-ide-outline-key]')];
  const names = () => rows().map((row) => `${'  '.repeat(Number(row.getAttribute('aria-level')) - 1)}${row.querySelector('.ide-tree-name').textContent}`);
  const row = (name) => rows().find((r) => r.querySelector('.ide-tree-name').textContent === name) || null;
  const status = () => [...host.querySelectorAll('.ide-tree-status')].map((el) => el.textContent);
  // Counts writes of host.innerHTML (O1: an active-row move must not rebuild the tree).
  const html = Object.getOwnPropertyDescriptor(window.Element.prototype, 'innerHTML');
  const writes = { count: 0 };
  Object.defineProperty(host, 'innerHTML', {
    configurable: true,
    get() { return html.get.call(this); },
    set(value) { writes.count += 1; html.set.call(this, value); },
  });
  return { window, host, view, state, docs, editorHost, flush, rows, names, row, status, writes, delays, timers };
}

test('a Markdown file renders the explorer header and a three-level tree in the explorer row grammar', (t) => {
  const h = setup(t);
  h.view.render();
  assert.equal(h.host.querySelector('.ide-tree-header .ide-tree-header-title').textContent, 'Outline');
  const tree = h.host.querySelector('.ide-tree.ide-tree--qol[role="tree"]');
  assert.ok(tree, 'the explorer tree container');
  assert.equal(tree.getAttribute('aria-label'), 'Outline of guide.md');
  assert.deepEqual(h.names(), ['Guide', '  Install', '    Windows', '    Linux', '  Use', 'Appendix']);
  const windows = h.row('Windows');
  assert.ok(windows.classList.contains('ide-tree-row'));
  assert.equal(windows.getAttribute('role'), 'treeitem');
  assert.equal(windows.style.getPropertyValue('--ide-tree-depth'), '2');
  assert.equal(windows.title, 'Windows (heading, line 4)');
  assert.equal(h.row('Guide').getAttribute('aria-expanded'), 'true');
  assert.equal(h.row('Guide').querySelectorAll('.ide-tree-twisty .inv-disclosure-chevron.is-open').length, 1, 'an open parent turns the shared chevron');
  assert.equal(h.row('Windows').querySelector('.inv-disclosure-chevron'), null, 'a leaf keeps an empty slot');
  assert.equal(h.row('Windows').querySelector('.ide-tree-twisty').textContent, '');
  assert.equal(h.row('Windows').hasAttribute('aria-expanded'), false, 'a leaf has no expanded state');
  assert.equal(h.host.querySelectorAll('[data-ide-outline-action]').length, 2, 'Sort and Collapse All');
});

test('the active row follows the cursor and re-opens its ancestors', (t) => {
  const h = setup(t, { cursor: 5 });
  h.view.render();
  assert.equal(h.row('Windows').classList.contains('ide-tree-row--active'), true);
  assert.equal(h.row('Windows').getAttribute('aria-current'), 'true');
  assert.equal(h.host.querySelectorAll('.ide-tree-row--active').length, 1);
  h.view.collapseAll();
  assert.deepEqual(h.names(), ['Guide', 'Appendix']);
  h.state.cursor = 7;
  h.view.noteCursor();
  h.flush();
  assert.deepEqual(h.names(), ['Guide', '  Install', '  Use', 'Appendix'], 'the new active symbol opens its ancestors');
  assert.equal(h.row('Use').classList.contains('ide-tree-row--active'), true);
  h.state.cursor = 8;
  h.view.noteCursor();
  h.flush();
  assert.equal(h.row('Appendix').getAttribute('aria-current'), 'true');
});

test('O1: a cursor move inside the same tree writes no innerHTML', (t) => {
  const h = setup(t, { cursor: 5 });
  h.view.render();
  assert.equal(h.row('Windows').classList.contains('ide-tree-row--active'), true);
  const windowsRow = h.row('Windows');
  h.writes.count = 0;
  h.state.cursor = 6;
  h.view.noteCursor();
  h.flush();
  assert.equal(h.writes.count, 0, 'the active class moves in place');
  assert.equal(h.row('Windows'), windowsRow, 'the same row elements stay');
  assert.equal(h.row('Linux').classList.contains('ide-tree-row--active'), true);
  assert.equal(h.row('Linux').getAttribute('aria-current'), 'true');
  assert.equal(h.row('Windows').classList.contains('ide-tree-row--active'), false);
  assert.equal(h.row('Windows').hasAttribute('aria-current'), false);
  assert.equal(h.host.querySelectorAll('.ide-tree-row--active').length, 1);
  // A sort still rebuilds.
  h.view.setSortMode('name');
  assert.equal(h.writes.count, 1);
  assert.equal(h.row('Linux').classList.contains('ide-tree-row--active'), true, 'the rebuilt tree keeps the active row');
});

test('O3: typing below the cursor updates the tree after the debounce', (t) => {
  const h = setup(t, { cursor: 1 });
  h.view.render();
  const model = h.docs.get('docs/guide.md');
  assert.equal(model.listenerCount, 1, 'the visible view follows its model');
  h.delays.length = 0;
  model.edit(`${MD}\n## Added`); // no cursor move, no file switch
  assert.deepEqual(h.delays, [400]);
  h.flush();
  assert.ok(h.row('Added'), 'the edit shows up');
  // While hidden an edit only marks the view stale; showing it refreshes.
  h.state.visible = false;
  h.delays.length = 0;
  model.edit(`${MD}\n## Added\n## Later`);
  assert.deepEqual(h.delays, []);
  h.state.visible = true;
  h.view.render();
  assert.ok(h.row('Later'));
  h.view.dispose();
  assert.equal(model.listenerCount, 0, 'dispose lets go of the model');
});

test('typing re-scans the file after the longer debounce; an unchanged version is not re-scanned', (t) => {
  const h = setup(t);
  h.view.render();
  h.docs.get('docs/guide.md').edit(`${MD}\n## Added`);
  h.view.noteCursor();
  h.flush();
  assert.ok(h.row('Added'), 'the edit shows up');
  const before = h.host.innerHTML;
  h.view.noteCursor();
  h.flush();
  assert.equal(h.host.innerHTML, before);
});

test('click reveals the symbol in the editor; the twisty toggles; Collapse All and Sort act from the header', (t) => {
  const h = setup(t);
  h.view.render();
  h.row('Linux').querySelector('.ide-tree-name').click();
  assert.deepEqual(h.state.reveals, [['docs/guide.md', 6, 1]]);
  assert.equal(h.state.focused, 1, 'a click puts the caret there');
  h.row('Install').querySelector('.ide-tree-twisty').click();
  assert.deepEqual(h.names(), ['Guide', '  Install', '  Use', 'Appendix']);
  assert.equal(h.row('Install').getAttribute('aria-expanded'), 'false');
  assert.equal(h.state.reveals.length, 1, 'the twisty does not reveal');
  h.host.querySelector('[data-ide-outline-action="collapse-all"]').click();
  assert.deepEqual(h.names(), ['Guide', 'Appendix']);
  h.row('Guide').querySelector('.ide-tree-twisty').click();
  h.row('Install').querySelector('.ide-tree-twisty').click();
  const sort = h.host.querySelector('[data-ide-outline-action="sort"]');
  assert.equal(sort.getAttribute('aria-pressed'), 'false');
  assert.equal(sort.title, 'Sort by: Position');
  sort.click();
  assert.equal(h.view.getSortMode(), 'name');
  assert.deepEqual(h.names(), ['Appendix', 'Guide', '  Install', '    Linux', '    Windows', '  Use']);
  assert.equal(h.host.querySelector('[data-ide-outline-action="sort"]').getAttribute('aria-pressed'), 'true');
});

test('keyboard: arrows move and fold, Enter reveals and focuses the editor, Space reveals only', (t) => {
  const h = setup(t);
  h.view.render();
  assert.equal(h.view.focus(), true);
  const key = (k) => h.window.document.activeElement.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: k, bubbles: true }));
  assert.equal(h.window.document.activeElement, h.row('Guide'));
  assert.equal(h.row('Guide').getAttribute('tabindex'), '0');
  key('ArrowDown');
  assert.equal(h.window.document.activeElement, h.row('Install'));
  key('ArrowLeft');
  assert.equal(h.row('Install').getAttribute('aria-expanded'), 'false');
  assert.equal(h.window.document.activeElement, h.row('Install'), 'focus survives the repaint');
  key('ArrowLeft');
  assert.equal(h.window.document.activeElement, h.row('Guide'), 'Left on a closed node goes to its parent');
  key('End');
  assert.equal(h.window.document.activeElement, h.row('Appendix'));
  key(' ');
  assert.deepEqual(h.state.reveals.at(-1), ['docs/guide.md', 8, 1]);
  assert.equal(h.state.focused, 0);
  key('Enter');
  assert.equal(h.state.focused, 1);
});

test('a hidden view does no work; showing it refreshes', (t) => {
  const h = setup(t, { visible: false });
  h.view.render();
  h.view.noteCursor();
  h.flush();
  assert.equal(h.host.innerHTML, '', 'nothing painted while hidden');
  h.state.visible = true;
  h.view.render();
  assert.equal(h.rows().length, 6);
});

test('status rows: no file, an unsupported type, a too-large TS file, and the symbol cap note', async (t) => {
  const none = setup(t, { path: '' });
  none.view.render();
  assert.deepEqual(none.status(), ['No file is open. Open one to see its outline.']);
  assert.equal(none.host.querySelectorAll('[data-ide-outline-action]').length, 0);

  const rust = setup(t, { path: 'src/main.rs', text: 'fn main() {}', languageId: 'rust' });
  rust.view.render();
  assert.deepEqual(rust.status(), ['No outline for this file type.']);

  const ts = setup(t, { path: 'src/a.ts', text: 'const a = 1;', languageId: 'typescript', symbolNav: { getNavigationTree: async () => null } });
  ts.state.large = true;
  ts.view.render();
  assert.deepEqual(ts.status(), ['This file is too large for an outline.']);

  const yaml = Array.from({ length: 2005 }, (_, i) => `k${i}: 1`).join('\n');
  const big = setup(t, { path: 'big.yml', text: yaml, languageId: 'yaml' });
  big.view.render();
  assert.equal(big.rows().length, 2000);
  assert.deepEqual(big.status(), ['Showing the first 2,000 symbols.']);
  assert.equal(big.view.getSnapshot().truncated, 'symbols');
});

test('TS/JS use the symbol-nav navigation tree (no re-parse) and drop a stale answer', async (t) => {
  const src = 'class Greeter {\n  greet() {}\n}\n';
  const calls = [];
  const tree = {
    text: '"a"', kind: 'module', spans: [{ start: 0, length: src.length }],
    childItems: [{ text: 'Greeter', kind: 'class', spans: [{ start: 0, length: 28 }], nameSpan: { start: 6, length: 7 },
      childItems: [{ text: 'greet', kind: 'method', spans: [{ start: 18, length: 10 }] }] }],
  };
  const symbolNav = { getNavigationTree: async (path) => { calls.push(path); return tree; } };
  const h = setup(t, { path: 'src/a.ts', text: src, languageId: 'typescript', symbolNav, cursor: 2 });
  h.view.render();
  assert.deepEqual(h.status(), ['Loading symbols…']);
  h.view.noteCursor();
  h.flush();
  assert.deepEqual(calls, ['src/a.ts'], 'a cursor move while the request is in flight does not restart it');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.names(), ['Greeter', '  greet']);
  assert.equal(h.row('greet').classList.contains('ide-tree-row--active'), true);
  assert.equal(h.row('Greeter').title, 'Greeter (class, line 1)');
  h.view.noteCursor();
  h.flush();
  assert.deepEqual(calls, ['src/a.ts'], 'an unchanged model version asks the worker once');
  h.row('Greeter').click();
  assert.deepEqual(h.state.reveals.at(-1), ['src/a.ts', 1, 7], 'the name position');
});

test('switching files and committing a new root reset the view', (t) => {
  const h = setup(t);
  h.view.render();
  h.docs.set('tool.py', fakeModel('class A:\n    def run(self):\n        pass\n', 'python'));
  h.state.path = 'tool.py';
  h.window.dispatchEvent(new h.window.CustomEvent('ide:active-file-changed', { detail: { path: 'tool.py' } }));
  h.flush();
  assert.deepEqual(h.names(), ['A', '  run']);
  h.window.dispatchEvent(new h.window.CustomEvent('ide:workspace-root-committed'));
  h.state.path = '';
  h.view.render();
  assert.deepEqual(h.status(), ['No file is open. Open one to see its outline.']);
});

/* ---------------------------------------------------------------- language-server symbols (row 224 C13) */

const SERVER_TREE = [
  { name: 'Widget', kind: 5, range: { start: { line: 0, character: 0 }, end: { line: 5, character: 0 } }, selectionRange: { start: { line: 0, character: 6 }, end: { line: 0, character: 12 } },
    children: [{ name: 'render', kind: 6, range: { start: { line: 2, character: 4 }, end: { line: 3, character: 0 } }, selectionRange: { start: { line: 2, character: 8 }, end: { line: 2, character: 14 } } }] },
  { name: 'make', kind: 12, range: { start: { line: 6, character: 0 }, end: { line: 7, character: 0 } }, selectionRange: { start: { line: 6, character: 4 }, end: { line: 6, character: 8 } } },
];

// A fake globalThis.rendererIdeLsp: `ready` is mutable, `answer` decides each documentSymbol reply.
function withBridge(t, opts = {}) {
  const prior = globalThis.rendererIdeLsp;
  const listeners = new Set();
  const bridge = {
    ready: opts.ready || ['python'],
    requests: [],
    answer: opts.answer || (() => ({ ok: true, result: SERVER_TREE })),
    languageOfId: (id) => ({ python: 'python', rust: 'rust', typescript: 'typescript', javascript: 'typescript', cpp: 'cpp' })[id] || null,
    isReady(language) { return bridge.ready.includes(language); },
    readyLanguages: () => bridge.ready.slice(),
    request: async (method, args) => { bridge.requests.push({ method, ...args }); return bridge.answer(args); },
    cancel: () => {},
    onStatus: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    emitStatus: (event) => listeners.forEach((listener) => listener(event)),
    listenerCount: () => listeners.size,
  };
  globalThis.rendererIdeLsp = bridge;
  t.after(() => { if (prior === undefined) delete globalThis.rendererIdeLsp; else globalThis.rendererIdeLsp = prior; });
  return bridge;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('a ready Python server supplies the outline (Monaco positions from the 0-based ranges) instead of the scanner', async (t) => {
  const bridge = withBridge(t);
  const h = setup(t, { path: 'tool.py', text: 'class A:\n    pass\n', languageId: 'python', cursor: 3 });
  h.view.render();
  assert.deepEqual(h.status(), ['Loading symbols…']);
  await tick();
  assert.deepEqual(bridge.requests.map((r) => [r.method, r.path, r.languageId]), [['textDocument/documentSymbol', 'tool.py', 'python']]);
  assert.deepEqual(h.names(), ['Widget', '  render', 'make']);
  assert.equal(h.row('render').title, 'render (method, line 3)');
  assert.equal(h.row('render').classList.contains('ide-tree-row--active'), true, 'the caret on line 3 is inside render');
  h.row('render').click();
  assert.deepEqual(h.state.reveals.at(-1), ['tool.py', 3, 9], 'the selection start, 1-based');
  h.view.noteCursor();
  h.flush();
  assert.equal(bridge.requests.length, 1, 'an unchanged model version asks the server once');
});

test('a ready Rust server gives an outline where the file type had none', async (t) => {
  withBridge(t, { ready: ['rust'] });
  const h = setup(t, { path: 'src/main.rs', text: 'fn main() {}', languageId: 'rust' });
  h.view.render();
  await tick();
  assert.deepEqual(h.names(), ['Widget', '  render', 'make']);
});

test('a failed server request falls back: the scanner for Python, the empty text for Rust', async (t) => {
  withBridge(t, { ready: ['python', 'rust'], answer: () => ({ ok: false, code: 'timeout' }) });
  const py = setup(t, { path: 'tool.py', text: 'class A:\n    def run(self):\n        pass\n', languageId: 'python' });
  py.view.render();
  await tick();
  assert.deepEqual(py.names(), ['A', '  run']);
  py.view.noteCursor();
  py.flush();
  await tick();
  const rust = setup(t, { path: 'src/main.rs', text: 'fn main() {}', languageId: 'rust' });
  rust.view.render();
  await tick();
  assert.deepEqual(rust.status(), ['No symbols found in this file.']);
});

test('TS uses the navigation tree until its server is ready, then the server', async (t) => {
  const bridge = withBridge(t, { ready: [] });
  const calls = [];
  const symbolNav = { getNavigationTree: async (path) => { calls.push(path); return null; } };
  const h = setup(t, { path: 'src/a.ts', text: 'const a = 1;', languageId: 'typescript', symbolNav });
  h.view.render();
  await tick();
  assert.deepEqual(calls, ['src/a.ts']);
  assert.equal(bridge.requests.length, 0, 'a server that is not ready is never asked');

  bridge.ready.push('typescript');
  bridge.emitStatus({ language: 'typescript', state: 'ready', reason: '' });
  h.flush();
  await tick();
  assert.equal(bridge.requests.length, 1, 'the status event re-reads the file from the server');
  assert.deepEqual(h.names(), ['Widget', '  render', 'make']);
  assert.deepEqual(calls, ['src/a.ts'], 'the worker is not asked again');
});

test('a failed TS server request falls back to the navigation tree', async (t) => {
  withBridge(t, { ready: ['typescript'], answer: () => ({ ok: false, code: 'busy' }) });
  const calls = [];
  const tree = { text: '"a"', kind: 'module', spans: [{ start: 0, length: 12 }], childItems: [] };
  const symbolNav = { getNavigationTree: async (path) => { calls.push(path); return tree; } };
  const h = setup(t, { path: 'src/a.ts', text: 'const a = 1;', languageId: 'typescript', symbolNav });
  h.view.render();
  await tick();
  await tick();
  assert.deepEqual(calls, ['src/a.ts']);
  h.view.noteCursor();
  h.flush();
  await tick();
  assert.deepEqual(calls, ['src/a.ts'], 'the failed version is not re-asked on a caret move');
});

test('the bridge is unsubscribed on dispose', async (t) => {
  const bridge = withBridge(t);
  const h = setup(t, { path: 'tool.py', text: 'x = 1\n', languageId: 'python' });
  h.view.render();
  await tick();
  assert.equal(bridge.listenerCount(), 1);
  h.view.dispose();
  assert.equal(bridge.listenerCount(), 0);
});

/* ---------------------------------------------------------------- layout, config, palette seams */

function withOutline(layout) {
  return ops.addView(layout, 'outline', 'explorer');
}

test('outline is an optional view: the default tree and fromLegacy/toLegacy are unchanged', () => {
  const fresh = model.createDefaultLayout();
  assert.equal(model.listViews(fresh).includes('outline'), false, 'not in the default tree');
  assert.equal(model.listViews(model.normalizeLayout(fresh)).includes('outline'), false, 'never re-homed');
  assert.equal(model.listViews(legacy.fromLegacy({})).includes('outline'), false);
  // Row 224 C6 added the Debug tab as the second optional view.
  assert.deepEqual(model.OPTIONAL_VIEW_IDS, ['outline', 'debug']);
  assert.equal(model.isCatalogView('outline'), true);

  const added = withOutline(fresh);
  const rail = model.findStack(added, model.findView(added, 'explorer').stackId);
  assert.deepEqual(rail.views, ['explorer', 'outline', 'search', 'source-control'], 'joins the Files stack, beside Files');
  assert.equal(rail.active, 'outline');
  assert.deepEqual(model.normalizeLayout(added), added, 'a persisted outline survives normalize as is');
  assert.equal(legacy.toLegacy(added).railPanel, 'explorer', 'the legacy mirror never names it');
  assert.deepEqual(legacy.toLegacy(added).panelLocations, legacy.toLegacy(fresh).panelLocations);
  assert.equal(withOutline(added), added, 'adding twice is a no-op');
});

test('the config schema keeps a persisted outline view (main-process normalize)', () => {
  const added = withOutline(model.createDefaultLayout());
  const out = normalizeWorkspaceIde({ workbenchLayout: added }).workbenchLayout;
  assert.equal(model.findView(out, 'outline').active, true);
});

test('palette: "Explorer: Focus on Outline View" adds the view, reveals it and focuses the list; "Outline: Collapse All"', () => {
  let layout = model.createDefaultLayout();
  const calls = [];
  const outline = { focus: () => calls.push('focus'), collapseAll: () => calls.push('collapse') };
  const registry = createIdeCommandRegistry();
  registerIdePaletteCommands(registry, {
    getOutlineView: () => outline,
    workbenchWiring: {
      listViews: () => model.listViews(layout),
      addView: (id, near) => { layout = ops.addView(layout, id, near); return true; },
    },
    showPanel: (id, options) => calls.push(`show:${id}:${options.focus}`),
  });
  const ctx = { activeView: 'ide' };
  const rows = registry.list({ ctx }).map((row) => row.label);
  assert.ok(rows.includes('Explorer: Focus on Outline View'));
  assert.ok(rows.includes('Outline: Collapse All'));
  registry.run('ide:focus-outline', ctx);
  assert.equal(model.findView(layout, 'outline').stackId, model.findView(layout, 'explorer').stackId);
  registry.run('ide:outline-collapse-all', ctx);
  assert.deepEqual(calls, ['show:outline:true', 'focus', 'show:outline:false', 'collapse']);
  assert.equal(model.listViews(layout).filter((id) => id === 'outline').length, 1);

  const bare = createIdeCommandRegistry();
  registerIdePaletteCommands(bare, {});
  assert.equal(bare.list({ ctx }).some((row) => row.id === 'ide:focus-outline'), false, 'no outline seam, no row');
});

// Row 236 W3.1: a caret move that changes no tree input skips buildMarkup.
function countingEscape() {
  const counter = { calls: 0 };
  counter.fn = (value) => {
    counter.calls += 1;
    return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  };
  return counter;
}

function moveCursor(h, line) {
  h.state.cursor = line;
  h.view.noteCursor();
  h.flush();
}

test('W3.1: a cursor move inside the same tree builds no markup and keeps the mounted tree element', (t) => {
  const escape = countingEscape();
  const h = setup(t, { cursor: 4, escapeHtml: escape.fn });
  h.view.render();
  const tree = h.host.querySelector('.ide-outline-tree');
  const built = escape.calls;
  assert.ok(built > 0);
  moveCursor(h, 6);
  assert.equal(escape.calls, built, 'no markup was built for the caret move');
  assert.equal(h.host.querySelector('.ide-outline-tree'), tree);
  assert.equal(h.row('Linux').classList.contains('ide-tree-row--active'), true);
  assert.equal(h.row('Windows').classList.contains('ide-tree-row--active'), false);
  assert.equal(h.row('Linux').getAttribute('tabindex'), '0');
  assert.equal(h.row('Windows').getAttribute('tabindex'), '-1');
  h.view.setSortMode('name');
  assert.ok(escape.calls > built, 'a sort change still rebuilds');
});

test('W3.1: after caret moves the DOM equals a forced rebuild, including an ancestor auto-expansion', (t) => {
  const escape = countingEscape();
  const h = setup(t, { cursor: 4, escapeHtml: escape.fn });
  h.view.render();
  const forcedRebuild = () => {
    const before = escape.calls;
    h.view.setSortMode('name');
    h.view.setSortMode('position');
    assert.ok(escape.calls > before, 'the sort round trip rebuilt the tree');
    return h.host.innerHTML;
  };
  for (const line of [6, 7, 8, 1]) {
    moveCursor(h, line);
    const incremental = h.host.innerHTML;
    assert.equal(incremental, forcedRebuild(), `caret on line ${line}`);
  }
  // Collapse All hides every child; a caret inside one re-opens its ancestors, which must rebuild.
  h.view.collapseAll();
  assert.deepEqual(h.names(), ['Guide', 'Appendix']);
  const builtBefore = escape.calls;
  moveCursor(h, 5);
  assert.ok(escape.calls > builtBefore, 'the auto-expansion rebuilt the tree');
  assert.deepEqual(h.names(), ['Guide', '  Install', '    Windows', '    Linux', '  Use', 'Appendix']);
  const incremental = h.host.innerHTML;
  assert.equal(incremental, forcedRebuild());
  // A move inside the now-open tree builds nothing and still matches.
  const stable = escape.calls;
  moveCursor(h, 8);
  assert.equal(escape.calls, stable);
  const afterMove = h.host.innerHTML;
  assert.equal(afterMove, forcedRebuild());
});

test('W3.1: a tree replaced under the view is rebuilt on the next paint', (t) => {
  const escape = countingEscape();
  const h = setup(t, { escapeHtml: escape.fn });
  h.view.render();
  h.host.innerHTML = '<div>foreign</div>';
  const before = escape.calls;
  h.view.render();
  assert.ok(escape.calls > before);
  assert.deepEqual(h.names(), ['Guide', '  Install', '    Windows', '    Linux', '  Use', 'Appendix']);
});
