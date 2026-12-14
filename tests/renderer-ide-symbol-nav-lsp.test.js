'use strict';

// new-test-file: tests/renderer-ide-symbol-nav.test.js is at 543 lines, so these cases (the
// language-server source of the breadcrumb and the Ctrl+T index, row 224 C13) would pass its 600-line cap.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createIdeSymbolNav } = require('../renderer/features/renderer-ide-symbol-nav');
const { createOutlineSymbolLoader } = require('../renderer/features/renderer-ide-outline-server');

const SERVER_TREE = [
  { name: 'Widget', kind: 5, range: { start: { line: 0, character: 0 }, end: { line: 9, character: 0 } }, selectionRange: { start: { line: 0, character: 6 }, end: { line: 0, character: 12 } },
    children: [{ name: 'render', kind: 6, range: { start: { line: 2, character: 4 }, end: { line: 5, character: 0 } }, selectionRange: { start: { line: 2, character: 8 }, end: { line: 2, character: 14 } } }] },
  { name: 'make', kind: 12, range: { start: { line: 11, character: 0 }, end: { line: 12, character: 0 } }, selectionRange: { start: { line: 11, character: 4 }, end: { line: 11, character: 8 } } },
];

function installBridge(t, opts = {}) {
  const prior = globalThis.rendererIdeLsp;
  const bridge = {
    ready: opts.ready || ['python'],
    requests: [],
    answer: opts.answer || (() => ({ ok: true, result: SERVER_TREE })),
    languageOfId: (id) => ({ python: 'python', rust: 'rust', typescript: 'typescript', javascript: 'typescript' })[id] || null,
    isReady: (language) => bridge.ready.includes(language),
    readyLanguages: () => bridge.ready.slice(),
    request: async (method, args) => { bridge.requests.push({ method, ...args }); return bridge.answer(args); },
    cancel: () => {},
    onStatus: () => () => {},
  };
  globalThis.rendererIdeLsp = bridge;
  t.after(() => { if (prior === undefined) delete globalThis.rendererIdeLsp; else globalThis.rendererIdeLsp = prior; });
  return bridge;
}

// A model whose offsets encode their position (offset = line * 1000 + column) so a click can be decoded.
function createModel(path, languageId) {
  let versionId = 1;
  return {
    uri: { scheme: 'jenny-workspace', path: `/${path}`, toString: () => `jenny-workspace:/${path}` },
    getLanguageId: () => languageId,
    getOffsetAt: ({ lineNumber, column }) => lineNumber * 1000 + column,
    getPositionAt: (offset) => ({ lineNumber: Math.floor(offset / 1000), column: offset % 1000 }),
    getVersionId: () => versionId,
    bump() { versionId += 1; },
    isDisposed: () => false,
  };
}

function createMonaco(models, workerTree) {
  const getWorker = async () => async () => ({ getNavigationTree: async () => workerTree.calls.push('tree') && workerTree.tree });
  return {
    Uri: { parse: () => models[0].uri },
    editor: { getModel: () => models[0], getModels: () => models },
    languages: { typescript: { getTypeScriptWorker: getWorker, getJavaScriptWorker: getWorker } },
  };
}

const WORKER_TREE = {
  text: '"a.ts"', kind: 'module', spans: [{ start: 0, length: 5000 }],
  childItems: [{ text: 'helper', kind: 'function', nameSpan: { start: 1001, length: 6 }, spans: [{ start: 1000, length: 3000 }], childItems: [] }],
};

function crumbHarness(t, model, cursor) {
  const dom = new JSDOM('<nav id="ideBreadcrumbs"></nav>');
  const host = dom.window.document.getElementById('ideBreadcrumbs');
  const reveals = [];
  const workerTree = { tree: WORKER_TREE, calls: [] };
  const nav = createIdeSymbolNav({
    windowRef: dom.window,
    getDom: () => ({ ideBreadcrumbs: host }),
    editorHost: {
      isUsingMonaco: () => true,
      getActivePath: () => model.uri.path.replace(/^\//, ''),
      getActiveLanguageId: () => model.getLanguageId(),
      getDocumentKind: () => 'file',
      getCursorInfo: () => cursor,
      revealPosition: (path, line, column) => reveals.push([path, line, column]),
    },
    setTimeoutFn: (callback) => { callback(); return 1; },
    clearTimeoutFn: () => {},
  });
  nav.handleMonacoReady(createMonaco([model], workerTree));
  nav.bindEvents();
  t.after(() => nav.dispose());
  const crumbs = () => [...host.querySelectorAll('.ide-crumb-symbol')].map((el) => el.textContent);
  return { nav, host, reveals, workerTree, crumbs, render: async () => { nav.render(); await new Promise((resolve) => setImmediate(resolve)); } };
}

test('the breadcrumb of a ready Python file is the server symbol path at the caret, one request per version', async (t) => {
  const bridge = installBridge(t);
  const model = createModel('src/widgets.py', 'python');
  const h = crumbHarness(t, model, { lineNumber: 4, column: 10 });
  await h.render();
  assert.deepEqual(h.crumbs(), ['Widget', 'render']);
  assert.deepEqual(bridge.requests.map((r) => [r.method, r.path, r.languageId]), [['textDocument/documentSymbol', 'src/widgets.py', 'python']]);
  await h.render();
  assert.equal(bridge.requests.length, 1, 'an unchanged version is answered from the cache');

  h.host.querySelectorAll('.ide-crumb-symbol')[1].click();
  assert.deepEqual(h.reveals.at(-1), ['src/widgets.py', 3, 9], 'the name position of render (1-based)');

  model.bump();
  await h.render();
  assert.equal(bridge.requests.length, 2, 'an edit asks again');
});

test('no breadcrumb for a Python file whose server is not ready, and none when the request fails', async (t) => {
  const bridge = installBridge(t, { ready: [] });
  const h = crumbHarness(t, createModel('src/widgets.py', 'python'), { lineNumber: 4, column: 10 });
  await h.render();
  assert.deepEqual(h.crumbs(), []);
  assert.equal(bridge.requests.length, 0);

  bridge.ready.push('python');
  bridge.answer = () => ({ ok: false, code: 'timeout' });
  await h.render();
  assert.deepEqual(h.crumbs(), []);
  assert.equal(bridge.requests.length, 1);
});

test('a TypeScript breadcrumb uses the built-in worker until its server is ready, and again when the server fails', async (t) => {
  const bridge = installBridge(t, { ready: ['python'] });
  const h = crumbHarness(t, createModel('src/a.ts', 'typescript'), { lineNumber: 1, column: 20 });
  await h.render();
  assert.deepEqual(h.crumbs(), ['helper']);
  assert.equal(h.workerTree.calls.length, 1);
  assert.equal(bridge.requests.length, 0, 'a server that is not ready is not asked');

  bridge.ready.push('typescript');
  bridge.answer = () => ({ ok: false, code: 'busy' });
  const failing = crumbHarness(t, createModel('src/b.ts', 'typescript'), { lineNumber: 1, column: 20 });
  await failing.render();
  assert.equal(bridge.requests.length, 1, 'the ready server is asked first');
  assert.deepEqual(failing.crumbs(), ['helper'], 'and the worker answers when it fails');

  bridge.answer = () => ({ ok: true, result: SERVER_TREE });
  const served = crumbHarness(t, createModel('src/c.ts', 'typescript'), { lineNumber: 12, column: 6 });
  await served.render();
  assert.deepEqual(served.crumbs(), ['make']);
  assert.equal(served.workerTree.calls.length, 0, 'the worker is not used when the server answers');
});

function pickerHarness(t, models) {
  const rowsByOpen = [];
  const prior = global.rendererIdePickerOverlay;
  global.rendererIdePickerOverlay = {
    createIdePickerOverlay({ callbacks }) {
      return {
        async open() { callbacks.resetOnOpen(); await callbacks.loadItems(); rowsByOpen.push(callbacks.computeMatches('')); return true; },
        close() {}, dispose() {},
      };
    },
  };
  t.after(() => { global.rendererIdePickerOverlay = prior; });
  const workerTree = { tree: WORKER_TREE, calls: [] };
  const nav = createIdeSymbolNav({ windowRef: {}, editorHost: { isUsingMonaco: () => true } });
  nav.handleMonacoReady({
    ...createMonaco(models, workerTree),
  });
  t.after(() => nav.dispose());
  return { nav, rowsByOpen, workerTree };
}

test('the Ctrl+T index takes ready-server files from the server and the rest from the worker', async (t) => {
  const bridge = installBridge(t, { ready: ['python'] });
  const models = [createModel('src/widgets.py', 'python'), createModel('src/a.ts', 'typescript'), createModel('lib/main.rs', 'rust')];
  const h = pickerHarness(t, models);
  await h.nav.openPicker();
  assert.deepEqual(bridge.requests.map((r) => r.path), ['src/widgets.py'], 'only the ready language is asked');
  assert.deepEqual(h.rowsByOpen[0].map((r) => `${r.path}|${r.name}|${r.kind}|${r.container}|${r.lineNumber}:${r.column}`).sort(), [
    'src/a.ts|helper|function||1:1',
    'src/widgets.py|Widget|class||1:7',
    'src/widgets.py|make|function||12:5',
    'src/widgets.py|render|method|Widget|3:9',
  ].sort());
  assert.equal(h.workerTree.calls.length, 1, 'the TypeScript file went to the worker');
});

test('a failed server request leaves Python out of the index and sends TypeScript to the worker', async (t) => {
  installBridge(t, { ready: ['python', 'typescript'], answer: () => ({ ok: false, code: 'timeout' }) });
  const models = [createModel('src/widgets.py', 'python'), createModel('src/a.ts', 'typescript')];
  const h = pickerHarness(t, models);
  await h.nav.openPicker();
  assert.deepEqual(h.rowsByOpen[0].map((r) => r.name), ['helper']);
});

test('without the bridge the index is the worker alone, exactly as before', async (t) => {
  const prior = globalThis.rendererIdeLsp;
  delete globalThis.rendererIdeLsp;
  t.after(() => { if (prior !== undefined) globalThis.rendererIdeLsp = prior; });
  const models = [createModel('src/widgets.py', 'python'), createModel('src/a.ts', 'typescript')];
  const h = pickerHarness(t, models);
  await h.nav.openPicker();
  assert.deepEqual(h.rowsByOpen[0].map((r) => r.name), ['helper']);
});

test('row 236 W3.2: the Outline and the breadcrumb ask the server once between them for one version', async (t) => {
  const bridge = installBridge(t);
  const model = createModel('src/widgets.py', 'python');
  const h = crumbHarness(t, model, { lineNumber: 4, column: 10 });
  const docs = [];
  const loader = createOutlineSymbolLoader({
    editorHost: { getActiveLanguageId: () => 'python' },
    providers: { providerFor: () => null },
    lspSymbols: () => require('../renderer/features/renderer-ide-lsp-symbols'),
    getSymbolNav: () => h.nav,
    activePath: () => 'src/widgets.py',
    logError: () => {},
    getDoc: () => docs.at(-1) || { path: '', version: null, status: 'none', symbols: [], truncated: '' },
    setDoc: (next) => docs.push(next),
    isDisposed: () => false,
    onSettled: () => {},
    onModelChange: () => {},
    onServerStatus: () => {},
  });
  t.after(() => loader.dispose());
  await h.render();
  loader.load('src/widgets.py', model);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(docs.at(-1).status, 'ready');
  assert.equal(docs.at(-1).server, true);
  assert.equal(bridge.requests.length, 1, 'one request for the version, shared by both');

  model.bump();
  loader.load('src/widgets.py', model); // the Outline asks first this time
  await new Promise((resolve) => setImmediate(resolve));
  await h.render();
  assert.equal(bridge.requests.length, 2, 'an edit asks once again, for both');
});
