'use strict';

/* LSP <-> Monaco conversions (renderer-ide-lsp-convert.js): pure functions, driven with
 * hand-written LSP 3.17 answers under tests/fixtures/lsp and plain-object stand-ins for the
 * Monaco enums. */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const convert = require('../renderer/features/renderer-ide-lsp-convert');
const clangdHover = require('./fixtures/lsp/clangd-hover.json');
const pyrightCompletion = require('./fixtures/lsp/pyright-completion.json');
const tsDiagnostics = require('./fixtures/lsp/typescript-diagnostics.json');
const rustSymbols = require('./fixtures/lsp/rust-analyzer-symbols.json');

const enums = {
  MarkerSeverity: { Hint: 1, Info: 2, Warning: 4, Error: 8 },
  MarkerTag: { Unnecessary: 1, Deprecated: 2 },
  CompletionItemInsertTextRule: { KeepWhitespace: 1, InsertAsSnippet: 4 },
  CompletionItemKind: {
    Method: 0, Function: 1, Constructor: 2, Field: 3, Variable: 4, Class: 5, Struct: 6, Interface: 7, Module: 8,
    Property: 9, Event: 10, Operator: 11, Unit: 12, Value: 13, Constant: 14, Enum: 15, EnumMember: 16, Keyword: 17,
    Text: 18, Color: 19, File: 20, Reference: 21, Folder: 22, TypeParameter: 24, Snippet: 27,
  },
  SymbolKind: {
    File: 0, Module: 1, Namespace: 2, Package: 3, Class: 4, Method: 5, Property: 6, Field: 7, Constructor: 8, Enum: 9,
    Interface: 10, Function: 11, Variable: 12, Constant: 13, String: 14, Number: 15, Boolean: 16, Array: 17,
    Object: 18, Key: 19, Null: 20, EnumMember: 21, Struct: 22, Event: 23, Operator: 24, TypeParameter: 25,
  },
};
const uriOfPath = (path) => `jenny-workspace:/${path}`;

test('ranges and positions are 0-based in LSP and 1-based in Monaco', () => {
  assert.deepEqual(
    convert.toMonacoRange({ start: { line: 0, character: 2 }, end: { line: 3, character: 9 } }),
    { startLineNumber: 1, startColumn: 3, endLineNumber: 4, endColumn: 10 },
  );
  assert.deepEqual(convert.toLspPosition({ lineNumber: 5, column: 1 }), { line: 4, character: 0 });
  assert.deepEqual(
    convert.toLspRange({ startLineNumber: 2, startColumn: 4, endLineNumber: 2, endColumn: 8 }),
    { start: { line: 1, character: 3 }, end: { line: 1, character: 7 } },
  );
  assert.equal(convert.toMonacoRange(null), null);
});

test('UTF-16 columns past a surrogate pair land on the right text', () => {
  const [error] = tsDiagnostics.diagnostics;
  const marker = convert.diagnosticToMarker(error, enums, uriOfPath);
  // The emoji is two UTF-16 units: LSP and Monaco both count units, so +1 is the whole mapping.
  assert.equal(marker.startColumn, 17);
  assert.equal(marker.endColumn, 21);
  assert.equal(tsDiagnostics.text.slice(marker.startColumn - 1, marker.endColumn - 1), 'labl');
  const round = convert.toLspRange(convert.toMonacoRange(error.range));
  assert.deepEqual(round, error.range);
});

test('diagnosticToMarker maps severity, code, source, tags and related information', () => {
  const [error, unused, bare] = tsDiagnostics.diagnostics.map((d) => convert.diagnosticToMarker(d, enums, uriOfPath));
  assert.equal(error.severity, enums.MarkerSeverity.Error);
  assert.equal(error.code, 2552);
  assert.equal(error.source, 'ts');
  assert.equal(error.message, "Cannot find name 'labl'. Did you mean 'label'?");
  assert.equal(error.startLineNumber, 1);
  assert.equal(error.endLineNumber, 1);
  assert.deepEqual(error.relatedInformation, [{
    resource: 'jenny-workspace:/src/other.ts',
    message: "'label' is declared here.",
    startLineNumber: 4, startColumn: 7, endLineNumber: 4, endColumn: 12,
  }]);
  assert.equal(unused.severity, enums.MarkerSeverity.Warning);
  assert.deepEqual(unused.tags, [enums.MarkerTag.Unnecessary, enums.MarkerTag.Deprecated]);
  assert.equal(bare.severity, enums.MarkerSeverity.Error, 'a missing severity is an error');
  assert.deepEqual(bare.tags, []);
  assert.equal(bare.relatedInformation, undefined);
});

test('diagnosticToMarker maps all four severities', () => {
  const sev = (severity) => convert.diagnosticToMarker({ range: tsDiagnostics.diagnostics[0].range, message: 'm', severity }, enums).severity;
  assert.deepEqual([1, 2, 3, 4].map(sev), [8, 4, 2, 1]);
});

test('hoverToMonaco keeps markdown untrusted and carries the range', () => {
  const hover = convert.hoverToMonaco(clangdHover);
  assert.equal(hover.contents.length, 1);
  assert.equal(hover.contents[0].value, clangdHover.contents.value);
  assert.equal(hover.contents[0].isTrusted, false);
  assert.equal(hover.contents[0].supportHtml, false);
  assert.deepEqual(hover.range, { startLineNumber: 3, startColumn: 5, endLineNumber: 3, endColumn: 9 });
});

test('hoverToMonaco handles MarkedString forms and empty hovers', () => {
  const plain = convert.hoverToMonaco({ contents: 'int x' });
  assert.deepEqual(plain.contents, [{ value: 'int x', isTrusted: false, supportHtml: false }]);
  assert.equal(plain.range, undefined);

  const fenced = convert.hoverToMonaco({ contents: [{ language: 'python', value: 'def f(): ...' }, 'docs'] });
  assert.equal(fenced.contents[0].value, '```python\ndef f(): ...\n```');
  assert.equal(fenced.contents[1].value, 'docs');

  const tricky = convert.hoverToMonaco({ contents: { language: 'c', value: 'a ``` b' } });
  assert.match(tricky.contents[0].value, /^````c\n/, 'the fence is longer than any run inside the code');

  const text = convert.hoverToMonaco({ contents: { kind: 'plaintext', value: 'a *b* <i>c</i>' } });
  assert.equal(text.contents[0].value, 'a \\*b\\* <i>c</i>', 'plaintext cannot become markup');

  assert.equal(convert.hoverToMonaco(null), null);
  assert.equal(convert.hoverToMonaco({ contents: [] }), null);
  assert.equal(convert.hoverToMonaco({ contents: { kind: 'markdown', value: '   ' } }), null);
});

const defaultRange = { startLineNumber: 5, startColumn: 7, endLineNumber: 5, endColumn: 10 };

test('completionToMonaco honours itemDefaults.editRange on a CompletionList', () => {
  const { suggestions, incomplete } = convert.completionToMonaco(pyrightCompletion, { range: defaultRange, enums });
  assert.equal(incomplete, true);
  assert.equal(suggestions.length, 6);
  const append = suggestions[0];
  assert.equal(append.insertText, 'append');
  assert.deepEqual(append.range, { startLineNumber: 5, startColumn: 7, endLineNumber: 5, endColumn: 10 }, 'the list default range');
  assert.equal(append.kind, enums.CompletionItemKind.Method);
  assert.deepEqual(append.label, { label: 'append', detail: '(object)', description: 'list' });
  assert.equal(append.detail, '(object: _T) -> None');
  assert.equal(append.sortText, '09.9999.append');
  assert.deepEqual(append.commitCharacters, ['.'], 'commit characters default from the list');
  assert.deepEqual(append.documentation, { value: 'Append **object** to the end of the list.', isTrusted: false, supportHtml: false });
  assert.equal(append._lsp, pyrightCompletion.items[0], 'the original item rides along for resolve');
});

test('completionToMonaco: tags, preselect, snippets, edits and unknown kinds', () => {
  const { suggestions } = convert.completionToMonaco(pyrightCompletion, { range: defaultRange, enums });
  const [, oldApi, loop, osItem, replace, flagged] = suggestions;
  assert.deepEqual(oldApi.tags, [1]);
  assert.equal(oldApi.preselect, true);
  assert.equal(oldApi.filterText, 'old');
  assert.equal(loop.insertTextRules, enums.CompletionItemInsertTextRule.InsertAsSnippet);
  assert.equal(loop.insertText, 'for ${1:item} in ${2:items}:\n\t$0');
  assert.equal(loop.kind, enums.CompletionItemKind.Snippet);
  assert.deepEqual(loop.commitCharacters, [' '], 'an item overrides the list commit characters');
  assert.equal(osItem.range.startColumn, 6, 'textEdit range wins over the default');
  assert.deepEqual(osItem.additionalTextEdits, [{
    range: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 },
    text: 'import os\n',
  }]);
  assert.equal(replace.range.endColumn, 9, 'InsertReplaceEdit uses the insert range');
  assert.equal(replace.insertText, 'replace_me');
  assert.deepEqual(flagged.tags, [1], 'deprecated: true is the deprecated tag');
  assert.equal(flagged.kind, enums.CompletionItemKind.Text, 'an unknown kind is text');
});

test('completionToMonaco takes a plain array, itemDefaults text and snippet format', () => {
  const plain = convert.completionToMonaco([{ label: 'x', kind: 6 }, { label: 'y' }], { range: defaultRange, enums });
  assert.equal(plain.incomplete, false);
  assert.equal(plain.suggestions[0].kind, enums.CompletionItemKind.Variable);
  assert.deepEqual(plain.suggestions[1].range, defaultRange);
  assert.equal(plain.suggestions[1].insertText, 'y');

  const list = convert.completionToMonaco({
    isIncomplete: false,
    itemDefaults: { insertTextFormat: 2, editRange: { insert: { start: { line: 0, character: 1 }, end: { line: 0, character: 2 } }, replace: { start: { line: 0, character: 1 }, end: { line: 0, character: 4 } } } },
    items: [{ label: 'a', textEditText: 'a($0)' }],
  }, { range: defaultRange, enums });
  assert.equal(list.suggestions[0].insertText, 'a($0)');
  assert.equal(list.suggestions[0].insertTextRules, enums.CompletionItemInsertTextRule.InsertAsSnippet);
  assert.deepEqual(list.suggestions[0].range, { startLineNumber: 1, startColumn: 2, endLineNumber: 1, endColumn: 3 });

  assert.deepEqual(convert.completionToMonaco(null, { range: defaultRange, enums }), { suggestions: [], incomplete: false });
});

test('completion resolve copies only the fields a resolve may fill', () => {
  const resolved = convert.completionResolveToMonaco({
    label: 'append', detail: 'list.append', documentation: { kind: 'markdown', value: 'doc' },
    additionalTextEdits: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: 'x' }],
    insertText: 'ignored',
  });
  assert.deepEqual(Object.keys(resolved).sort(), ['additionalTextEdits', 'detail', 'documentation']);
  assert.equal(resolved.documentation.isTrusted, false);
  assert.deepEqual(convert.completionResolveToMonaco(null), {});
});

test('signatureHelpToMonaco maps signatures, parameter labels and the active indexes', () => {
  const help = convert.signatureHelpToMonaco({
    signatures: [{
      label: 'f(a: int, b: str)',
      documentation: 'Does f.',
      parameters: [{ label: [2, 8], documentation: { kind: 'markdown', value: 'first' } }, { label: 'b: str' }],
      activeParameter: 1,
    }],
    activeSignature: 0,
    activeParameter: 0,
  });
  assert.equal(help.activeSignature, 0);
  assert.equal(help.activeParameter, 0);
  assert.equal(help.signatures[0].label, 'f(a: int, b: str)');
  assert.equal(help.signatures[0].documentation, 'Does f.');
  assert.deepEqual(help.signatures[0].parameters[0].label, [2, 8]);
  assert.equal(help.signatures[0].parameters[0].documentation.isTrusted, false);
  assert.equal(help.signatures[0].parameters[1].label, 'b: str');
  assert.equal(help.signatures[0].activeParameter, 1);
  assert.equal(convert.signatureHelpToMonaco({ signatures: [] }), null);
  assert.equal(convert.signatureHelpToMonaco(null), null);
});

test('locationsToMonaco builds locations and location links from reshaped answers', () => {
  const range = { start: { line: 1, character: 2 }, end: { line: 1, character: 5 } };
  const out = convert.locationsToMonaco([
    { path: 'src/a.py', range },
    { path: 'src/b.py', range, originSelectionRange: { start: { line: 9, character: 0 }, end: { line: 9, character: 3 } } },
    { path: '', range },
    null,
  ], uriOfPath);
  assert.equal(out.length, 2);
  assert.deepEqual(out[0], { uri: 'jenny-workspace:/src/a.py', range: { startLineNumber: 2, startColumn: 3, endLineNumber: 2, endColumn: 6 } });
  assert.deepEqual(out[1].originSelectionRange, { startLineNumber: 10, startColumn: 1, endLineNumber: 10, endColumn: 4 });
  assert.deepEqual(convert.locationsToMonaco(null, uriOfPath), []);
});

test('documentSymbolsToMonaco keeps a rust-analyzer tree as a tree', () => {
  const symbols = convert.documentSymbolsToMonaco(rustSymbols, enums);
  assert.equal(symbols.length, 2);
  assert.equal(symbols[0].name, 'Point');
  assert.equal(symbols[0].kind, enums.SymbolKind.Struct);
  assert.equal(symbols[0].detail, 'struct');
  assert.deepEqual(symbols[0].tags, []);
  assert.equal(symbols[0].children.length, 1);
  assert.equal(symbols[0].children[0].kind, enums.SymbolKind.Field);
  assert.deepEqual(symbols[0].selectionRange, { startLineNumber: 1, startColumn: 12, endLineNumber: 1, endColumn: 17 });
  assert.equal(symbols[1].detail, '');
  assert.equal(symbols[1].children, undefined);
  assert.equal(symbols[1].kind, enums.SymbolKind.Function);
});

test('documentSymbolsToMonaco turns a flat list into a flat list', () => {
  const range = { start: { line: 4, character: 0 }, end: { line: 4, character: 9 } };
  const flat = convert.documentSymbolsToMonaco([{ name: 'run', kind: 12, containerName: 'Runner', path: 'a.c', range }], enums);
  assert.equal(flat.length, 1);
  assert.equal(flat[0].name, 'run');
  assert.equal(flat[0].containerName, 'Runner');
  assert.equal(flat[0].kind, enums.SymbolKind.Function);
  assert.deepEqual(flat[0].range, flat[0].selectionRange);
  assert.equal(flat[0].children, undefined);
  assert.deepEqual(convert.documentSymbolsToMonaco(null, enums), []);
});

test('textEditsToMonaco maps newText to text', () => {
  assert.deepEqual(
    convert.textEditsToMonaco([{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: 'y' }, null]),
    [{ range: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 2 }, text: 'y' }],
  );
  assert.deepEqual(convert.textEditsToMonaco(undefined), []);
});

test('codeActionsToMonaco keeps the edit, the command and the original action', () => {
  const edit = { changes: [{ path: 'src/a.ts', edits: [{ range: tsDiagnostics.diagnostics[0].range, newText: 'label' }] }] };
  const actions = convert.codeActionsToMonaco([
    { title: 'Change spelling to label', kind: 'quickfix', isPreferred: true, edit },
    { title: 'Install it', command: { title: 'Install', command: 'pkg.install', arguments: [1] } },
    { kind: 'quickfix' },
  ], { uriOfPath });
  assert.equal(actions.length, 2, 'an action without a title is dropped');
  assert.equal(actions[0].title, 'Change spelling to label');
  assert.equal(actions[0].kind, 'quickfix');
  assert.equal(actions[0].isPreferred, true);
  assert.equal(actions[0].lspEdit, edit);
  assert.deepEqual(actions[0].edit.edits[0], {
    resource: 'jenny-workspace:/src/a.ts',
    textEdit: { range: { startLineNumber: 1, startColumn: 17, endLineNumber: 1, endColumn: 21 }, text: 'label' },
  });
  assert.equal(actions[1].kind, 'quickfix', 'quick fixes only: the kind defaults to quickfix');
  assert.equal(actions[1].lspCommand.command, 'pkg.install');
  assert.equal(actions[1].isPreferred, false);
  assert.equal(actions[0].lsp.title, 'Change spelling to label');
  assert.deepEqual(convert.codeActionsToMonaco(null, { uriOfPath }), []);
});

test('languageOfId maps Monaco ids to the four server languages', () => {
  const cases = {
    c: 'cpp', cpp: 'cpp', 'objective-c': 'cpp', 'objective-cpp': 'cpp', cuda: 'cpp',
    python: 'python', typescript: 'typescript', typescriptreact: 'typescript', javascript: 'typescript',
    javascriptreact: 'typescript', rust: 'rust',
  };
  for (const [id, language] of Object.entries(cases)) assert.equal(convert.languageOfId(id), language, id);
  assert.equal(convert.languageOfId('markdown'), null);
  assert.equal(convert.languageOfId(''), null);
  assert.deepEqual(convert.LANGUAGE_IDS.slice().sort(), Object.keys(cases).sort());
});
