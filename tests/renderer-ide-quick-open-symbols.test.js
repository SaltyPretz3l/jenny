'use strict';

// new-test-file: a new module (the "#" search round and the "@" mode's pure helpers split out of
// renderer-ide-quick-open.js); the picker-level cases stay in renderer-ide-quick-open-lsp-symbols.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');

const symbols = require('../renderer/features/renderer-ide-quick-open-symbols');

const escapeHtml = (value) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

test('symbolRowMarkup carries the path, 1-based line/column, kind chip and escaped detail', () => {
  const html = symbols.symbolRowMarkup(
    { name: 'a<b', ranges: [], kindLabel: 'Function', container: 'Box', path: 'src/x.py', lineNumber: 12, column: 5 },
    true,
    { escapeHtml, highlightRanges: undefined, rowClass: 'ide-picker-row ide-picker-row--selected' },
  );
  assert.match(html, /data-ide-quick-open-path="src\/x\.py"/);
  assert.match(html, /data-ide-quick-open-line="12"/);
  assert.match(html, /data-ide-quick-open-col="5"/);
  assert.match(html, /ide-picker-row--selected/);
  assert.match(html, /<span class="ide-symbol-open-kind">Function<\/span>/);
  assert.match(html, /<span class="ide-picker-name ide-quick-open-name">a&lt;b<\/span>/);
  assert.match(html, /ide-quick-open-symbol-detail">Box · src\/x\.py</);
  const plain = symbols.symbolRowMarkup({ name: 'n', container: '', path: 'p.py', lineNumber: 1, column: 1 }, false, { escapeHtml, highlightRanges: (text) => `[${text}]`, rowClass: 'ide-picker-row' });
  assert.match(plain, /aria-selected="false"/);
  assert.match(plain, /ide-quick-open-name">\[n\]</);
  assert.match(plain, /ide-quick-open-symbol-detail">p\.py</);
});

test('serverSymbolRows tags the converter rows with the path; treeSymbolRows maps offsets to positions', () => {
  const helper = { flattenDocumentSymbols: (answer, path) => [{ name: answer.n, kind: 'class', container: 'c', line: 3, column: 4, path }] };
  assert.deepEqual(symbols.serverSymbolRows(helper, { n: 'Widget' }, 'a.py'), [{ name: 'Widget', kind: 'class', container: 'c', path: 'a.py', lineNumber: 3, column: 4 }]);

  const symbolNav = { flattenNavigationTree: (tree) => tree.items };
  const model = { getPositionAt: (offset) => { if (offset === 99) throw new Error('gone'); return { lineNumber: offset + 1, column: 2 }; } };
  const rows = symbols.treeSymbolRows({ items: [{ name: 'a', kind: 'function', container: '', offset: 4 }, { name: 'b', kind: 'class', container: 'a', offset: 99 }] }, model, 'f.ts', symbolNav);
  assert.deepEqual(rows, [
    { name: 'a', kind: 'function', container: '', path: 'f.ts', lineNumber: 5, column: 2 },
    { name: 'b', kind: 'class', container: 'a', path: 'f.ts', lineNumber: 1, column: 1 },
  ]);
  assert.deepEqual(symbols.treeSymbolRows(null, model, 'f.ts', symbolNav), []);
  assert.deepEqual(symbols.treeSymbolRows({ items: [] }, model, 'f.ts', {}), []);
});

test('navigationTreeFor asks the language worker for the model and degrades to null', async () => {
  const model = { getLanguageId: () => 'javascript', uri: { toString: () => 'file:///a.js' } };
  const calls = [];
  const monaco = { languages: { typescript: {
    getJavaScriptWorker: async () => async (uri) => ({ getNavigationTree: (key) => { calls.push(['js', uri, key]); return { tree: true }; } }),
    getTypeScriptWorker: async () => async () => ({ getNavigationTree: () => ({ tree: 'ts' }) }),
  } } };
  assert.deepEqual(await symbols.navigationTreeFor(monaco, model), { tree: true });
  assert.deepEqual(calls, [['js', model.uri, 'file:///a.js']]);
  assert.deepEqual(await symbols.navigationTreeFor(monaco, { ...model, getLanguageId: () => 'typescript' }), { tree: 'ts' });
  assert.equal(await symbols.navigationTreeFor(null, model), null);
  assert.equal(await symbols.navigationTreeFor({ languages: {} }, model), null);
  assert.equal(await symbols.navigationTreeFor(monaco, { ...model, isDisposed: () => true }), null);
});

test('createQuickOpenSymbolSearch: no bridge means "#" stays a file query, and a missing server reads as such', () => {
  const lsp = { getBridge: () => null };
  const search = symbols.createQuickOpenSymbolSearch({ lspSymbols: () => lsp, status: (t) => `<${t}>`, refresh() {}, setTimeoutFn: () => 1, clearTimeoutFn() {} });
  assert.equal(search.isHashQuery('#abc'), false);
  assert.equal(search.isHashQuery('abc'), false);

  const bridge = { readyLanguages: () => [], request: () => { throw new Error('unexpected'); }, cancel() {} };
  lsp.getBridge = () => bridge;
  assert.equal(search.isHashQuery('#abc'), true);
  assert.deepEqual(search.matches('#'), []);
  assert.equal(search.emptyStatus(), '<Type a name to search every file>');
  assert.deepEqual(search.matches('#abc'), []);
  assert.equal(search.emptyStatus(), '<No language server is running for this project. Open a file to start one.>');
  assert.equal(search.isLoading('#abc'), false);
  assert.equal(search.trailingStatus(), '');
  search.cancel();
});
