'use strict';

// new-test-file: tests/renderer-ide-quick-open.test.js is already past 900 lines (the 600-line rule),
// and this is a new surface: the "#" project-wide symbol mode and the language-server "@" source.

/* Row 224 C13: Quick Open "#" searches workspace/symbol on every ready language server, and "@"
 * lists the active file's textDocument/documentSymbol when its server is ready. The bridge
 * (globalThis.rendererIdeLsp) is a fake here; timers are injected so the 150 ms debounce is exact. */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { settle } = require('./helpers/renderer-ide-harness');
const { createIdeQuickOpen } = require('../renderer/features/renderer-ide-quick-open');

const realSymbolNav = require('../renderer/features/renderer-ide-symbol-nav');

const { deferred } = require('./helpers/deferred');

function createFakeTimers() {
  let nextId = 1;
  const timers = new Map();
  return {
    setTimeoutFn: (fn, ms) => { const id = nextId++; timers.set(id, { fn, ms }); return id; },
    clearTimeoutFn: (id) => { timers.delete(id); },
    pending: () => [...timers.values()].map((entry) => entry.ms),
    fireAll: () => { const due = [...timers.entries()]; timers.clear(); due.forEach(([, entry]) => entry.fn()); },
  };
}

// A fake bridge: each workspace/symbol request parks on a deferred the test resolves.
function installBridge(opts = {}) {
  const prior = globalThis.rendererIdeLsp;
  const state = {
    ready: opts.ready || ['python', 'rust'],
    requests: [],
    cancels: [],
    pending: new Map(),
    documentSymbols: opts.documentSymbols || null,
  };
  globalThis.rendererIdeLsp = {
    languageOfId: (id) => ({ python: 'python', typescript: 'typescript', javascript: 'typescript', cpp: 'cpp', rust: 'rust' })[id] || null,
    isReady: (language) => state.ready.includes(language),
    readyLanguages: () => state.ready.slice(),
    cancel: (id) => { state.cancels.push(id); },
    onStatus: () => () => {},
    request: (method, args) => {
      state.requests.push({ method, ...args });
      if (method === 'textDocument/documentSymbol') {
        return Promise.resolve(state.documentSymbols ? state.documentSymbols(args) : { ok: true, result: [] });
      }
      const gate = deferred();
      state.pending.set(args.language, gate);
      return gate.promise;
    },
  };
  state.answer = (language, answer) => state.pending.get(language).resolve(answer);
  state.restore = () => {
    if (prior === undefined) delete globalThis.rendererIdeLsp;
    else globalThis.rendererIdeLsp = prior;
  };
  return state;
}

function build(files = []) {
  const dom = new JSDOM('<!doctype html><body><div id="stage"></div></body>');
  const stage = dom.window.document.getElementById('stage');
  const timers = createFakeTimers();
  const calls = { open: [], openAt: [] };
  const quickOpen = createIdeQuickOpen({
    getDom: () => ({ ideEditorStage: stage }),
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    callbacks: {
      getWorkspaceFsApi: () => ({ async listAllFiles() { return { files: files.slice(), truncated: false }; } }),
      onOpenFile: (path) => calls.open.push(path),
      onOpenFileAtLine: (path, line, column) => calls.openAt.push({ path, line, column }),
    },
  });
  return { dom, stage, timers, calls, quickOpen };
}

function typeQuery(ctx, value) {
  const field = ctx.stage.querySelector('[data-ide-quick-open-input]');
  field.value = value;
  field.dispatchEvent(new ctx.dom.window.Event('input', { bubbles: true }));
}

function pressKey(ctx, key) {
  ctx.stage.querySelector('[data-ide-quick-open-input]').dispatchEvent(
    new ctx.dom.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
  );
}

function results(ctx) { return ctx.stage.querySelector('.ide-quick-open-results'); }
function statusText(ctx) { return [...results(ctx).querySelectorAll('.ide-picker-status')].map((el) => el.textContent).join('|'); }
function symbolRows(ctx) {
  return [...results(ctx).querySelectorAll('.ide-quick-open-symbol-row')].map((row) => ({
    name: row.querySelector('.ide-quick-open-name').textContent,
    kind: row.querySelector('.ide-symbol-open-kind').textContent,
    detail: row.querySelector('.ide-quick-open-symbol-detail').textContent,
    path: row.dataset.ideQuickOpenPath,
    line: Number(row.dataset.ideQuickOpenLine),
    col: Number(row.dataset.ideQuickOpenCol),
  }));
}

async function openPicker(t, files, bridgeOpts) {
  const bridge = installBridge(bridgeOpts);
  const ctx = build(files);
  t.after(() => { ctx.quickOpen.dispose(); bridge.restore(); });
  ctx.quickOpen.toggle();
  await settle();
  return { ctx, bridge };
}

const PY_ANSWER = [
  { name: 'make_widget', kind: 12, containerName: '', path: 'src/widgets.py', range: { start: { line: 9, character: 4 }, end: { line: 12, character: 0 } } },
  { name: 'Widget', kind: 5, containerName: '', path: 'src/widgets.py', range: { start: { line: 1, character: 0 }, end: { line: 8, character: 0 } } },
];
const RUST_ANSWER = [
  { name: 'widget_count', kind: 13, containerName: 'registry', path: 'native/lib.rs', range: { start: { line: 30, character: 8 }, end: { line: 30, character: 20 } } },
];

test('"#" searches workspace/symbol on every ready server, each with its own requestId, and merges the rows', async (t) => {
  const { ctx, bridge } = await openPicker(t, ['a.js']);
  typeQuery(ctx, '#widg');
  assert.equal(bridge.requests.length, 0, 'nothing is sent before the debounce');
  assert.deepEqual(ctx.timers.pending(), [150]);
  assert.equal(statusText(ctx), 'Searching…');

  ctx.timers.fireAll();
  assert.deepEqual(bridge.requests.map((r) => [r.method, r.language, r.params, r.path]), [
    ['workspace/symbol', 'python', { query: 'widg' }, undefined],
    ['workspace/symbol', 'rust', { query: 'widg' }, undefined],
  ]);
  const ids = bridge.requests.map((r) => r.requestId);
  assert.ok(ids[0] && ids[1] && ids[0] !== ids[1], 'one requestId per language');

  bridge.answer('python', { ok: true, result: PY_ANSWER });
  await settle();
  assert.match(statusText(ctx), /Searching…/, 'still searching while rust has not answered');
  assert.deepEqual(symbolRows(ctx).map((r) => r.name), ['make_widget', 'Widget'], 'rows show as each server answers');

  bridge.answer('rust', { ok: true, result: RUST_ANSWER });
  await settle();
  const rows = symbolRows(ctx);
  assert.deepEqual(rows.map((r) => `${r.name}|${r.kind}|${r.path}`), [
    'make_widget|Function|src/widgets.py',
    'widget_count|Variable|native/lib.rs',
    'Widget|Class|src/widgets.py',
  ], 'the two servers are interleaved');
  assert.equal(rows[1].detail, 'registry · native/lib.rs');
  assert.equal(statusText(ctx), '3 symbols from Python and Rust · @ for this file only');
});

test('"#" Enter opens the file at range.start (1-based) through the open-at-position path', async (t) => {
  const { ctx, bridge } = await openPicker(t, ['a.js']);
  typeQuery(ctx, '#widg');
  ctx.timers.fireAll();
  bridge.answer('python', { ok: true, result: PY_ANSWER });
  bridge.answer('rust', { ok: true, result: [] });
  await settle();

  pressKey(ctx, 'Enter');
  assert.deepEqual(ctx.calls.openAt, [{ path: 'src/widgets.py', line: 10, column: 5 }]);
  assert.deepEqual(ctx.calls.open, []);
});

test('a new keystroke cancels the previous round and a stale answer is ignored', async (t) => {
  const { ctx, bridge } = await openPicker(t, ['a.js']);
  typeQuery(ctx, '#wid');
  ctx.timers.fireAll();
  const first = bridge.requests.map((r) => r.requestId);
  const stale = bridge.pending.get('python');

  typeQuery(ctx, '#widg');
  assert.deepEqual(bridge.cancels.sort(), first.slice().sort(), 'both pending requests are cancelled');
  assert.equal(bridge.requests.length, 2, 'the new round waits for its debounce');
  ctx.timers.fireAll();
  assert.equal(bridge.requests.length, 4);
  assert.deepEqual(bridge.requests.slice(2).map((r) => r.params.query), ['widg', 'widg']);

  stale.resolve({ ok: true, result: PY_ANSWER });
  await settle();
  assert.equal(symbolRows(ctx).length, 0, 'an answer to the old round shows nothing');
  assert.equal(statusText(ctx), 'Searching…');
});

test('a language that timed out is named and the others are still shown', async (t) => {
  const { ctx, bridge } = await openPicker(t, ['a.js']);
  typeQuery(ctx, '#widg');
  ctx.timers.fireAll();
  bridge.answer('python', { ok: false, code: 'timeout' });
  bridge.answer('rust', { ok: true, result: RUST_ANSWER });
  await settle();
  assert.deepEqual(symbolRows(ctx).map((r) => r.name), ['widget_count']);
  assert.equal(statusText(ctx), '1 symbol from Rust · @ for this file only · Python took too long; showing the others');
});

test('"#" status lines: empty query, no ready server, and every server timing out', async (t) => {
  const { ctx, bridge } = await openPicker(t, ['a.js'], { ready: [] });
  typeQuery(ctx, '#');
  assert.equal(statusText(ctx), 'Type a name to search every file');
  assert.deepEqual(ctx.timers.pending(), [], 'no search for an empty query');

  typeQuery(ctx, '#widg');
  assert.equal(statusText(ctx), 'No language server is running for this project. Open a file to start one.');
  assert.equal(bridge.requests.length, 0);

  bridge.ready.push('cpp');
  typeQuery(ctx, '#wid');
  ctx.timers.fireAll();
  bridge.answer('cpp', { ok: false, code: 'timeout' });
  await settle();
  assert.equal(statusText(ctx), 'C and C++ took too long.');
});

test('closing Quick Open cancels the running round', async (t) => {
  const { ctx, bridge } = await openPicker(t, ['a.js']);
  typeQuery(ctx, '#widg');
  ctx.timers.fireAll();
  const ids = bridge.requests.map((r) => r.requestId);
  assert.equal(ids.length, 2);
  pressKey(ctx, 'Escape');
  assert.deepEqual(bridge.cancels.sort(), ids.sort());
});

test('without the bridge "#" is an ordinary file search, exactly as before', async (t) => {
  const bridge = installBridge();
  bridge.restore();
  delete globalThis.rendererIdeLsp;
  const ctx = build(['src/#notes.md', 'src/a.js']);
  t.after(() => ctx.quickOpen.dispose());
  ctx.quickOpen.toggle();
  await settle();
  typeQuery(ctx, '#notes');
  const paths = [...results(ctx).querySelectorAll('[data-ide-quick-open-path]')].map((row) => row.dataset.ideQuickOpenPath);
  assert.deepEqual(paths, ['src/#notes.md']);
  assert.deepEqual(ctx.timers.pending(), []);
});

/* ---------------------------------------------------------------- "@" from the server */

function installEditor(path, language, monaco) {
  const prior = { reader: globalThis.rendererIdeActiveEditorReader, monaco: globalThis.monaco };
  globalThis.rendererIdeActiveEditorReader = { getActivePath: () => path, getActiveLanguageId: () => language };
  if (monaco) globalThis.monaco = monaco; else delete globalThis.monaco;
  return () => {
    globalThis.rendererIdeActiveEditorReader = prior.reader;
    if (prior.monaco === undefined) delete globalThis.monaco; else globalThis.monaco = prior.monaco;
  };
}

const TREE = [
  { name: 'Widget', kind: 5, range: { start: { line: 0, character: 0 }, end: { line: 9, character: 0 } }, selectionRange: { start: { line: 0, character: 6 }, end: { line: 0, character: 12 } },
    children: [{ name: 'render', kind: 6, range: { start: { line: 2, character: 4 }, end: { line: 5, character: 0 } }, selectionRange: { start: { line: 2, character: 8 }, end: { line: 2, character: 14 } } }] },
  { name: 'make_widget', kind: 12, range: { start: { line: 11, character: 0 }, end: { line: 12, character: 0 } }, selectionRange: { start: { line: 11, character: 4 }, end: { line: 11, character: 15 } } },
];

test('"@" on a ready Python file lists the server document symbols in document order, nested by container', async (t) => {
  const restoreEditor = installEditor('src/widgets.py', 'python', null);
  const bridge = installBridge({ documentSymbols: () => ({ ok: true, result: TREE }) });
  const prior = globalThis.rendererIdeSymbolNav;
  globalThis.rendererIdeSymbolNav = realSymbolNav;
  const ctx = build(['a.js']);
  t.after(() => { ctx.quickOpen.dispose(); bridge.restore(); restoreEditor(); globalThis.rendererIdeSymbolNav = prior; });
  ctx.quickOpen.toggle();
  await settle();
  typeQuery(ctx, '@');
  await settle();
  assert.deepEqual(bridge.requests.map((r) => [r.method, r.path, r.languageId]), [['textDocument/documentSymbol', 'src/widgets.py', 'python']]);
  assert.deepEqual(symbolRows(ctx).map((r) => `${r.name}|${r.kind}|${r.detail}|${r.line}:${r.col}`), [
    'Widget|class|src/widgets.py|1:7',
    'render|method|Widget · src/widgets.py|3:9',
    'make_widget|function|src/widgets.py|12:5',
  ]);
});

test('"@" keeps only the active file of a flat document-symbol list', async (t) => {
  const restoreEditor = installEditor('src/widgets.py', 'python', null);
  const flat = [
    { name: 'mine', kind: 12, containerName: 'Widget', path: 'src/widgets.py', range: { start: { line: 4, character: 0 }, end: { line: 5, character: 0 } } },
    { name: 'theirs', kind: 12, containerName: '', path: 'src/other.py', range: { start: { line: 1, character: 0 }, end: { line: 2, character: 0 } } },
  ];
  const bridge = installBridge({ documentSymbols: () => ({ ok: true, result: flat }) });
  const prior = globalThis.rendererIdeSymbolNav;
  globalThis.rendererIdeSymbolNav = realSymbolNav;
  const ctx = build([]);
  t.after(() => { ctx.quickOpen.dispose(); bridge.restore(); restoreEditor(); globalThis.rendererIdeSymbolNav = prior; });
  ctx.quickOpen.toggle();
  await settle();
  typeQuery(ctx, '@');
  await settle();
  assert.deepEqual(symbolRows(ctx).map((r) => r.name), ['mine']);
});

test('"@" on a TypeScript file whose server is not ready uses the built-in worker and never asks the bridge', async (t) => {
  let workerCalls = 0;
  const model = { uri: { toString: () => 'jenny-workspace:/app.ts' }, getLanguageId: () => 'typescript', isDisposed: () => false, getPositionAt: () => ({ lineNumber: 3, column: 2 }) };
  const monaco = {
    Uri: { parse: (value) => ({ toString: () => value, path: '/app.ts' }) },
    editor: { getModel: () => model },
    languages: { typescript: { async getTypeScriptWorker() { return async () => ({ async getNavigationTree() { workerCalls += 1; return { kind: 'module', text: '', childItems: [] }; } }); } } },
  };
  const restoreEditor = installEditor('app.ts', 'typescript', monaco);
  const bridge = installBridge({ ready: ['python'] });
  const prior = globalThis.rendererIdeSymbolNav;
  globalThis.rendererIdeSymbolNav = { ...realSymbolNav, flattenNavigationTree: () => [{ name: 'helper', kind: 'function', container: '', offset: 5 }] };
  const ctx = build([]);
  t.after(() => { ctx.quickOpen.dispose(); bridge.restore(); restoreEditor(); globalThis.rendererIdeSymbolNav = prior; });
  ctx.quickOpen.toggle();
  await settle();
  typeQuery(ctx, '@');
  await settle();
  assert.equal(workerCalls, 1);
  assert.equal(bridge.requests.length, 0);
  assert.deepEqual(symbolRows(ctx).map((r) => r.name), ['helper']);
});

test('"@" falls back to the built-in worker for TypeScript when the server request fails, and to nothing for Python', async (t) => {
  let workerCalls = 0;
  const model = { uri: { toString: () => 'jenny-workspace:/app.ts' }, getLanguageId: () => 'typescript', isDisposed: () => false, getPositionAt: () => ({ lineNumber: 3, column: 2 }) };
  const monaco = {
    Uri: { parse: (value) => ({ toString: () => value, path: '/app.ts' }) },
    editor: { getModel: () => model },
    languages: { typescript: { async getTypeScriptWorker() { return async () => ({ async getNavigationTree() { workerCalls += 1; return { kind: 'module', text: '', childItems: [] }; } }); } } },
  };
  const bridge = installBridge({ ready: ['typescript', 'python'], documentSymbols: () => ({ ok: false, code: 'timeout' }) });
  const prior = globalThis.rendererIdeSymbolNav;
  globalThis.rendererIdeSymbolNav = { ...realSymbolNav, flattenNavigationTree: () => [{ name: 'helper', kind: 'function', container: '', offset: 5 }] };
  let restoreEditor = installEditor('app.ts', 'typescript', monaco);
  const ctx = build([]);
  t.after(() => { ctx.quickOpen.dispose(); bridge.restore(); restoreEditor(); globalThis.rendererIdeSymbolNav = prior; });
  ctx.quickOpen.toggle();
  await settle();
  typeQuery(ctx, '@');
  await settle();
  assert.equal(bridge.requests.length, 1, 'the server was asked first');
  assert.equal(workerCalls, 1, 'then the built-in worker');
  assert.deepEqual(symbolRows(ctx).map((r) => r.name), ['helper']);

  // Python: nothing to fall back to, so the existing empty text shows.
  ctx.quickOpen.toggle();
  restoreEditor();
  restoreEditor = installEditor('src/widgets.py', 'python', null);
  ctx.quickOpen.toggle();
  await settle();
  typeQuery(ctx, '@');
  await settle();
  assert.equal(symbolRows(ctx).length, 0);
  assert.match(statusText(ctx), /No symbols/);
});

test('row 236 W3.2: "@" reuses the answer the breadcrumbs already asked for at this model version', async (t) => {
  const model = { uri: { toString: () => 'jenny-workspace:/src/widgets.py' }, getVersionId: () => 3 };
  const monaco = { Uri: { parse: (value) => ({ toString: () => value }) }, editor: { getModel: () => model } };
  const restoreEditor = installEditor('src/widgets.py', 'python', monaco);
  const bridge = installBridge({ documentSymbols: () => ({ ok: true, result: TREE }) });
  const prior = globalThis.rendererIdeSymbolNav;
  globalThis.rendererIdeSymbolNav = realSymbolNav;
  const ctx = build([]);
  t.after(() => { ctx.quickOpen.dispose(); bridge.restore(); restoreEditor(); globalThis.rendererIdeSymbolNav = prior; });
  const nav = realSymbolNav.createIdeSymbolNav({ windowRef: {}, editorHost: { isUsingMonaco: () => true } });
  t.after(() => nav.dispose());
  await nav.serverDocumentSymbols(model, 'src/widgets.py', 'python');
  assert.equal(bridge.requests.length, 1);
  ctx.quickOpen.toggle();
  await settle();
  typeQuery(ctx, '@');
  await settle();
  assert.equal(bridge.requests.length, 1, 'the cached answer serves the "@" list');
  assert.deepEqual(symbolRows(ctx).map((r) => r.name), ['Widget', 'render', 'make_widget']);
});
