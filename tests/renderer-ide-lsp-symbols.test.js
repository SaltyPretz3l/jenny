'use strict';

/* Row 224 C13: the pure conversions of language-server symbol answers into the shapes the
 * Quick Open, Outline and breadcrumb views use, and the lazy bridge reads. */

const test = require('node:test');
const assert = require('node:assert/strict');

const lsp = require('../renderer/features/renderer-ide-lsp-symbols');

const range = (l1, c1, l2, c2) => ({ start: { line: l1, character: c1 }, end: { line: l2, character: c2 } });
const TREE = [
  { name: 'Widget', kind: 5, range: range(0, 0, 9, 0), selectionRange: range(0, 6, 0, 12),
    children: [{ name: 'render', kind: 6, range: range(2, 4, 5, 0), selectionRange: range(2, 8, 2, 14) }] },
  { name: 'make', kind: 12, range: range(11, 0, 12, 0), selectionRange: range(11, 4, 11, 8) },
];
const FLAT = [
  { name: 'mine', kind: 12, containerName: 'Widget', path: 'a.py', range: range(4, 0, 5, 0) },
  { name: 'theirs', kind: 12, containerName: '', path: 'b.py', range: range(1, 0, 2, 0) },
];

test('flattenDocumentSymbols walks a tree in document order with container paths and 1-based name positions', () => {
  assert.deepEqual(lsp.flattenDocumentSymbols(TREE, 'a.py'), [
    { name: 'Widget', kind: 'class', container: '', line: 1, column: 7 },
    { name: 'render', kind: 'method', container: 'Widget', line: 3, column: 9 },
    { name: 'make', kind: 'function', container: '', line: 12, column: 5 },
  ]);
});

test('flattenDocumentSymbols keeps only the active file of a flat list and survives junk', () => {
  assert.deepEqual(lsp.flattenDocumentSymbols(FLAT, 'a.py'), [{ name: 'mine', kind: 'function', container: 'Widget', line: 5, column: 1 }]);
  assert.deepEqual(lsp.flattenDocumentSymbols(null, 'a.py'), []);
  assert.deepEqual(lsp.flattenDocumentSymbols([null, 3, { name: '', kind: 12, selectionRange: range(0, 0, 0, 1) }, { name: 'x', range: { start: { line: -1, character: 0 } }, children: [] }], 'a.py'), []);
});

test('flattenDocumentSymbols clips and collapses an untrusted name', () => {
  const [row] = lsp.flattenDocumentSymbols([{ name: `a\n  b${'z'.repeat(400)}`, kind: 12, range: range(0, 0, 0, 1), selectionRange: range(0, 0, 0, 1) }], 'a.py');
  assert.equal(row.name.length, 240);
  assert.ok(row.name.startsWith('a b'));
  assert.ok(row.name.endsWith('…'));
});

test('outlineFromDocumentSymbols builds the Outline model with stable keys and a cap', () => {
  const out = lsp.outlineFromDocumentSymbols(TREE, 'a.py');
  assert.equal(out.truncated, '');
  const [widget, make] = out.symbols;
  assert.deepEqual([widget.key, widget.name, widget.kind, widget.line, widget.column, widget.startLine, widget.endLine], ['>class:Widget', 'Widget', 'class', 1, 7, 1, 10]);
  assert.deepEqual(widget.children.map((c) => [c.key, c.line, c.column, c.startLine, c.endLine]), [['>class:Widget>method:render', 3, 9, 3, 6]]);
  assert.equal(make.key, '>function:make');

  const twin = lsp.outlineFromDocumentSymbols([TREE[1], { ...TREE[1] }], 'a.py');
  assert.deepEqual(twin.symbols.map((s) => s.key), ['>function:make', '>function:make#2']);

  const capped = lsp.outlineFromDocumentSymbols(TREE, 'a.py', { maxSymbols: 2 });
  assert.equal(capped.truncated, 'symbols');
  assert.equal(capped.symbols.length + capped.symbols[0].children.length, 2);
  assert.deepEqual(lsp.outlineFromDocumentSymbols(FLAT, 'a.py').symbols.map((s) => s.name), ['mine']);
});

test('breadcrumbFromDocumentSymbols returns the chain holding the caret, outermost first', () => {
  const labels = (line, column) => lsp.breadcrumbFromDocumentSymbols(TREE, line, column, 'a.py').map((s) => s.label);
  assert.deepEqual(labels(4, 3), ['Widget', 'render']);
  assert.deepEqual(labels(8, 1), ['Widget']);
  assert.deepEqual(labels(11, 1), [], 'between symbols');
  assert.deepEqual(labels(12, 5), ['make']);
  assert.deepEqual(lsp.breadcrumbFromDocumentSymbols(TREE, 4, 3, 'a.py').at(-1), { label: 'render', kind: 'method', line: 3, column: 9 });
  assert.deepEqual(lsp.breadcrumbFromDocumentSymbols(FLAT, 5, 1, 'a.py').map((s) => s.label), ['mine']);
  assert.deepEqual(lsp.breadcrumbFromDocumentSymbols(null, 1, 1, 'a.py'), []);
});

test('workspaceSymbolRows names the kind, defaults a missing range to line 1 and drops unusable entries', () => {
  const rows = lsp.workspaceSymbolRows([
    { name: 'a', kind: 12, containerName: 'M', path: 'x/a.rs', range: range(9, 4, 9, 6) },
    { name: 'b', kind: 999, path: 'x/b.rs' },
    { name: 'c', kind: 'Struct', path: 'x/c.rs' },
    { name: 'd', kind: 12 },
    { kind: 12, path: 'x/e.rs' },
    null,
  ]);
  assert.deepEqual(rows.map((r) => [r.name, r.kindWord, r.container, r.path, r.lineNumber, r.column]), [
    ['a', 'function', 'M', 'x/a.rs', 10, 5],
    ['b', 'symbol', '', 'x/b.rs', 1, 1],
    ['c', 'struct', '', 'x/c.rs', 1, 1],
  ]);
  assert.deepEqual([2, 5, 6, 13, 8, 14, 11, 10, 7, 9, 23, 12, 1].map(lsp.wordKind), ['module', 'class', 'method', 'variable', 'field', 'constant', 'interface', 'enum', 'property', 'constructor', 'struct', 'function', 'symbol']);
});

test('the bridge is read lazily: absent -> no ready language and a null answer; present -> its answer', async (t) => {
  const prior = globalThis.rendererIdeLsp;
  t.after(() => { if (prior === undefined) delete globalThis.rendererIdeLsp; else globalThis.rendererIdeLsp = prior; });
  delete globalThis.rendererIdeLsp;
  assert.equal(lsp.getBridge(), null);
  assert.equal(lsp.readyLanguageFor('python'), null);
  assert.equal(await lsp.requestDocumentSymbols('a.py', 'python'), null);

  let answer = { ok: true, result: TREE };
  const calls = [];
  globalThis.rendererIdeLsp = {
    languageOfId: (id) => (id === 'python' ? 'python' : null),
    isReady: (language) => language === 'python',
    request: async (method, args) => { calls.push([method, args]); return answer; },
  };
  assert.equal(lsp.readyLanguageFor('python'), 'python');
  assert.equal(lsp.readyLanguageFor('plaintext'), null);
  assert.equal(await lsp.requestDocumentSymbols('a.py', 'python'), TREE);
  assert.deepEqual(calls, [['textDocument/documentSymbol', { path: 'a.py', languageId: 'python', params: {} }]]);
  answer = { ok: true, result: null };
  assert.deepEqual(await lsp.requestDocumentSymbols('a.py', 'python'), []);
  answer = { ok: false, code: 'timeout' };
  assert.equal(await lsp.requestDocumentSymbols('a.py', 'python'), null);
  globalThis.rendererIdeLsp.request = async () => { throw new Error('gone'); };
  assert.equal(await lsp.requestDocumentSymbols('a.py', 'python'), null);
});
