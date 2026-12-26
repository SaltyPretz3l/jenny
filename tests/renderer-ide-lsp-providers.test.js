'use strict';

/* The Monaco providers that answer from the language servers (renderer-ide-lsp-providers.js),
 * driven with a fake Monaco that records every registration, marker set and TypeScript default
 * change, and a fake bridge. */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const convert = require('../renderer/features/renderer-ide-lsp-convert');
const { createIdeLspProviders, COMMAND_ID } = require('../renderer/features/renderer-ide-lsp-providers');
const tsDiagnostics = require('./fixtures/lsp/typescript-diagnostics.json');

const uriOfPath = (path) => `jenny-workspace:/${path}`;
const PROVIDER_KINDS = ['Hover', 'CompletionItem', 'SignatureHelp', 'Definition', 'Reference', 'DocumentFormattingEdit', 'DocumentRangeFormattingEdit', 'CodeAction', 'Rename'];

function makeDefaults() {
  const state = { diagnostics: { noSemanticValidation: false, diagnosticCodesToIgnore: [1] }, modes: { completionItems: true, hovers: true, rename: true } };
  const calls = [];
  return {
    state,
    calls,
    getDiagnosticsOptions: () => state.diagnostics,
    get modeConfiguration() { return state.modes; },
    setDiagnosticsOptions(value) { state.diagnostics = value; calls.push(['diagnostics', value]); },
    setModeConfiguration(value) { state.modes = value; calls.push(['modes', value]); },
  };
}

function makeMonaco(options = {}) {
  const registrations = [];
  const disposed = [];
  const markerSets = [];
  const models = new Map();
  const commands = new Map();
  const languages = {
    CompletionItemKind: { Text: 18, Method: 0, Function: 1 },
    CompletionItemInsertTextRule: { InsertAsSnippet: 4 },
    SymbolKind: {},
  };
  for (const kind of PROVIDER_KINDS) {
    languages[`register${kind}Provider`] = (languageId, provider, extra) => {
      registrations.push({ kind, languageId, provider, extra });
      return { dispose: () => disposed.push(`${kind}:${languageId}`) };
    };
  }
  const typescriptDefaults = makeDefaults();
  const javascriptDefaults = makeDefaults();
  if (!options.noTypescript) languages.typescript = { typescriptDefaults, javascriptDefaults };
  const monaco = {
    MarkerSeverity: { Hint: 1, Info: 2, Warning: 4, Error: 8 },
    MarkerTag: { Unnecessary: 1, Deprecated: 2 },
    languages,
    editor: {
      registerCommand: (id, handler) => { commands.set(id, handler); return { dispose: () => disposed.push(`command:${id}`) }; },
      getModel: (uri) => models.get(String(uri)) || null,
      setModelMarkers: (model, owner, markers) => markerSets.push({ model, owner, markers }),
    },
  };
  return { monaco, registrations, disposed, markerSets, models, commands, typescriptDefaults, javascriptDefaults };
}

function makeModel(path, languageId, extra = {}) {
  return Object.assign({
    path,
    getLanguageId: () => languageId,
    getWordUntilPosition: (position) => ({ word: 'ab', startColumn: Math.max(1, position.column - 2), endColumn: position.column }),
    getWordAtPosition: () => ({ word: 'old', startColumn: 3, endColumn: 6 }),
    getValueInRange: () => 'old',
  }, extra);
}

function makeBridge() {
  const ready = new Set();
  const requests = [];
  const cancelled = [];
  const listeners = { diagnostics: new Set(), status: new Set() };
  const bridge = {
    answers: new Map(),
    versions: new Map(),
    languageOfId: convert.languageOfId,
    isReady: (language) => ready.has(language),
    versionOf: (path) => bridge.versions.get(path) || 0,
    request: async (method, opts) => {
      requests.push({ method, opts });
      const answer = bridge.answers.get(method);
      return typeof answer === 'function' ? answer(opts) : (answer || { ok: true, result: null });
    },
    cancel: (requestId) => { cancelled.push(requestId); return Promise.resolve({ ok: true }); },
    onDiagnostics: (listener) => { listeners.diagnostics.add(listener); return () => listeners.diagnostics.delete(listener); },
    onStatus: (listener) => { listeners.status.add(listener); return () => listeners.status.delete(listener); },
  };
  return {
    bridge,
    requests,
    cancelled,
    setReady(language, isReady) {
      if (isReady) ready.add(language);
      else ready.delete(language);
      listeners.status.forEach((fn) => fn({ language, state: isReady ? 'ready' : 'stopped', reason: '' }));
    },
    diagnostics: (event) => listeners.diagnostics.forEach((fn) => fn(event)),
    listenerCount: () => listeners.diagnostics.size + listeners.status.size,
  };
}

function setup(options = {}) {
  const fakeMonaco = makeMonaco(options);
  const fakeBridge = makeBridge();
  const applied = [];
  const project = { epoch: 1 };
  const edits = { mark: () => project.epoch, isStale: (since) => since !== project.epoch,
    apply: async (edit, opts) => { applied.push({ edit, opts }); return options.applyOutcome || { applied: true }; } };
  const providers = createIdeLspProviders({
    getMonaco: () => fakeMonaco.monaco,
    bridge: fakeBridge.bridge,
    edits: options.noEdits ? null : edits,
    jt: (key, fallback, vars) => (vars ? String(fallback).replace(/\{(\w+)\}/g, (m, n) => (n in vars ? vars[n] : m)) : fallback),
    pathOfModel: (model) => model.path,
    uriOfPath,
  });
  const provider = (kind, languageId = 'python') => fakeMonaco.registrations.find((r) => r.kind === kind && r.languageId === languageId).provider;
  return Object.assign({ providers, applied, provider, project, answers: fakeBridge.bridge.answers }, fakeMonaco, fakeBridge);
}

const position = { lineNumber: 3, column: 5 };
const lspPosition = { line: 2, character: 4 };
const noToken = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };

test('start() registers every provider for every language id, once', () => {
  const ctx = setup();
  assert.equal(ctx.providers.start(), true);
  assert.equal(ctx.providers.start(), true);
  const tsIds = new Set(['typescript', 'typescriptreact', 'javascript', 'javascriptreact']);
  const formatting = new Set(['DocumentFormattingEdit', 'DocumentRangeFormattingEdit']);
  for (const languageId of convert.LANGUAGE_IDS) {
    for (const kind of PROVIDER_KINDS) {
      // Monaco asks only the top-ranked formatter: TS/JS keep the built-in one until the takeover.
      const want = tsIds.has(languageId) && formatting.has(kind) ? 0 : 1;
      assert.equal(ctx.registrations.filter((r) => r.kind === kind && r.languageId === languageId).length, want, `${kind} ${languageId}`);
    }
  }
  assert.ok(ctx.commands.has(COMMAND_ID));
  assert.deepEqual(ctx.provider('CompletionItem').triggerCharacters, ['.', ':', '>', '"', "'", '/', '@', '<']);
  assert.deepEqual(ctx.provider('SignatureHelp').signatureHelpTriggerCharacters, ['(', ',']);
  assert.deepEqual(ctx.registrations.find((r) => r.kind === 'CodeAction').extra, { providedCodeActionKinds: ['quickfix'] });
});

test('start() does nothing without Monaco or a bridge', () => {
  const none = createIdeLspProviders({ getMonaco: () => null, bridge: makeBridge().bridge });
  assert.equal(none.start(), false);
});

test('every provider answers null, and asks nothing, while its server is not ready', async () => {
  const ctx = setup();
  ctx.providers.start();
  const model = makeModel('a.py', 'python');
  assert.equal(await ctx.provider('Hover').provideHover(model, position, noToken), null);
  assert.equal(await ctx.provider('CompletionItem').provideCompletionItems(model, position, { triggerKind: 0 }, noToken), null);
  assert.equal(await ctx.provider('SignatureHelp').provideSignatureHelp(model, position, noToken, {}), null);
  assert.equal(await ctx.provider('Definition').provideDefinition(model, position, noToken), null);
  assert.equal(await ctx.provider('Reference').provideReferences(model, position, {}, noToken), null);
  assert.equal(await ctx.provider('DocumentFormattingEdit').provideDocumentFormattingEdits(model, { tabSize: 4 }, noToken), null);
  assert.equal(await ctx.provider('DocumentRangeFormattingEdit').provideDocumentRangeFormattingEdits(model, { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 2 }, { tabSize: 4 }, noToken), null);
  assert.equal(await ctx.provider('Rename').provideRenameEdits(model, position, 'x', noToken), null);
  assert.equal(await ctx.provider('Rename').resolveRenameLocation(model, position, noToken), null);
  assert.equal(await ctx.provider('CodeAction').provideCodeActions(model, { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 2 }, {}, noToken), null);
  assert.equal(ctx.requests.length, 0);
  // Ready for python only: a TypeScript file still gets null.
  ctx.setReady('python', true);
  assert.equal(await ctx.provider('Hover', 'typescript').provideHover(makeModel('a.ts', 'typescript'), position, noToken), null);
  assert.equal(ctx.requests.length, 0);
});

test('hover and definition ask with LSP positions and convert the answer', async () => {
  const ctx = setup();
  ctx.providers.start();
  ctx.setReady('python', true);
  ctx.answers.set('textDocument/hover', { ok: true, result: { contents: { kind: 'markdown', value: 'doc' } } });
  ctx.answers.set('textDocument/definition', {
    ok: true,
    result: [{ path: 'src/b.py', range: { start: { line: 1, character: 0 }, end: { line: 1, character: 3 } } }],
  });
  const model = makeModel('a.py', 'python');
  const hover = await ctx.provider('Hover').provideHover(model, position, noToken);
  assert.deepEqual(hover.contents, [{ value: 'doc', isTrusted: false, supportHtml: false }]);
  assert.equal(ctx.requests[0].method, 'textDocument/hover');
  assert.equal(ctx.requests[0].opts.path, 'a.py');
  assert.equal(ctx.requests[0].opts.languageId, 'python');
  assert.deepEqual(ctx.requests[0].opts.params, { position: lspPosition });
  assert.match(ctx.requests[0].opts.requestId, /^ide-lsp-/);

  const definition = await ctx.provider('Definition').provideDefinition(model, position, noToken);
  assert.equal(definition[0].uri, 'jenny-workspace:/src/b.py');
  assert.equal(definition[0].range.startLineNumber, 2);

  ctx.answers.set('textDocument/definition', { ok: true, result: [] });
  assert.equal(await ctx.provider('Definition').provideDefinition(model, position, noToken), null);
  ctx.answers.set('textDocument/hover', { ok: false, code: 'timeout' });
  assert.equal(await ctx.provider('Hover').provideHover(model, position, noToken), null);
});

test('references and formatting send their options', async () => {
  const ctx = setup();
  ctx.providers.start();
  ctx.setReady('rust', true);
  const model = makeModel('a.rs', 'rust');
  ctx.answers.set('textDocument/references', { ok: true, result: [{ path: 'a.rs', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } }] });
  const refs = await ctx.provider('Reference', 'rust').provideReferences(model, position, { includeDeclaration: true }, noToken);
  assert.equal(refs.length, 1);
  assert.deepEqual(ctx.requests.at(-1).opts.params, { position: lspPosition, context: { includeDeclaration: true } });

  ctx.answers.set('textDocument/formatting', { ok: true, result: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: 'x' }] });
  const formatted = await ctx.provider('DocumentFormattingEdit', 'rust').provideDocumentFormattingEdits(model, { tabSize: 2, insertSpaces: false }, noToken);
  assert.deepEqual(ctx.requests.at(-1).opts.params, { options: { tabSize: 2, insertSpaces: false } });
  assert.equal(formatted[0].text, 'x');

  await ctx.provider('DocumentRangeFormattingEdit', 'rust').provideDocumentRangeFormattingEdits(model, { startLineNumber: 2, startColumn: 1, endLineNumber: 3, endColumn: 4 }, { tabSize: 4, insertSpaces: true }, noToken);
  assert.deepEqual(ctx.requests.at(-1).opts.params, { range: { start: { line: 1, character: 0 }, end: { line: 2, character: 3 } }, options: { tabSize: 4, insertSpaces: true } });
});

test('a cancelled token cancels the request and drops the answer', async () => {
  const ctx = setup();
  ctx.providers.start();
  ctx.setReady('python', true);
  let fire = null;
  const token = { isCancellationRequested: false, onCancellationRequested: (fn) => { fire = fn; return { dispose() {} }; } };
  ctx.answers.set('textDocument/hover', async () => {
    token.isCancellationRequested = true;
    fire();
    return { ok: true, result: { contents: 'late' } };
  });
  const hover = await ctx.provider('Hover').provideHover(makeModel('a.py', 'python'), position, token);
  assert.equal(hover, null);
  assert.equal(ctx.cancelled.length, 1);
  assert.equal(ctx.cancelled[0], ctx.requests[0].opts.requestId);
  // Already cancelled: nothing is sent.
  const before = ctx.requests.length;
  assert.equal(await ctx.provider('Hover').provideHover(makeModel('a.py', 'python'), position, token), null);
  assert.equal(ctx.requests.length, before);
});

test('completion converts the list, keeps the original item, and resolves items with data', async () => {
  const ctx = setup();
  ctx.providers.start();
  ctx.setReady('python', true);
  ctx.answers.set('textDocument/completion', {
    ok: true,
    result: { isIncomplete: true, items: [{ label: 'append', kind: 2, data: { id: 1 } }, { label: 'plain', kind: 3 }] },
  });
  const model = makeModel('a.py', 'python');
  const list = await ctx.provider('CompletionItem').provideCompletionItems(model, position, { triggerKind: 1, triggerCharacter: '.' }, noToken);
  assert.equal(list.incomplete, true);
  assert.equal(list.suggestions.length, 2);
  assert.deepEqual(list.suggestions[0].range, { startLineNumber: 3, startColumn: 3, endLineNumber: 3, endColumn: 5 });
  assert.deepEqual(ctx.requests.at(-1).opts.params, { position: lspPosition, context: { triggerKind: 2, triggerCharacter: '.' } });

  ctx.answers.set('completionItem/resolve', { ok: true, result: { label: 'append', detail: 'list.append', documentation: { kind: 'markdown', value: 'more' } } });
  const resolved = await ctx.provider('CompletionItem').resolveCompletionItem(list.suggestions[0], noToken);
  assert.equal(resolved.detail, 'list.append');
  assert.equal(resolved.documentation.isTrusted, false);
  const resolveRequest = ctx.requests.at(-1);
  assert.equal(resolveRequest.method, 'completionItem/resolve');
  assert.deepEqual(resolveRequest.opts.params, { label: 'append', kind: 2, data: { id: 1 } });
  assert.equal(resolveRequest.opts.path, 'a.py');

  const requestsBefore = ctx.requests.length;
  const untouched = await ctx.provider('CompletionItem').resolveCompletionItem(list.suggestions[1], noToken);
  assert.equal(untouched, list.suggestions[1], 'no data: no resolve request');
  assert.equal(ctx.requests.length, requestsBefore);
});

test('a too_large completion answer shows the one message item and stays incomplete', async () => {
  const ctx = setup();
  ctx.providers.start();
  ctx.setReady('cpp', true);
  ctx.answers.set('textDocument/completion', { ok: false, code: 'too_large' });
  const list = await ctx.provider('CompletionItem', 'cpp').provideCompletionItems(makeModel('a.cpp', 'cpp'), position, { triggerKind: 0 }, noToken);
  assert.equal(list.incomplete, true);
  assert.equal(list.suggestions.length, 1);
  const [item] = list.suggestions;
  assert.equal(item.label, 'Too many suggestions: type more');
  assert.equal(item.insertText, '');
  assert.equal(item.kind, 18);
  assert.deepEqual(item.range, { startLineNumber: 3, startColumn: 5, endLineNumber: 3, endColumn: 5 }, 'inserts nothing');

  ctx.answers.set('textDocument/completion', { ok: false, code: 'timeout' });
  assert.equal(await ctx.provider('CompletionItem', 'cpp').provideCompletionItems(makeModel('a.cpp', 'cpp'), position, { triggerKind: 0 }, noToken), null);
});

test('signature help wraps the converted value for Monaco', async () => {
  const ctx = setup();
  ctx.providers.start();
  ctx.setReady('python', true);
  ctx.answers.set('textDocument/signatureHelp', { ok: true, result: { signatures: [{ label: 'f(a)', parameters: [{ label: 'a' }] }], activeSignature: 0, activeParameter: 0 } });
  const help = await ctx.provider('SignatureHelp').provideSignatureHelp(makeModel('a.py', 'python'), position, noToken, { triggerKind: 2, triggerCharacter: '(', isRetrigger: false });
  assert.equal(help.value.signatures[0].label, 'f(a)');
  assert.equal(typeof help.dispose, 'function');
  assert.deepEqual(ctx.requests.at(-1).opts.params, { position: lspPosition, context: { triggerKind: 2, isRetrigger: false, triggerCharacter: '(' } });
  ctx.answers.set('textDocument/signatureHelp', { ok: true, result: null });
  assert.equal(await ctx.provider('SignatureHelp').provideSignatureHelp(makeModel('a.py', 'python'), position, noToken, {}), null);
});

test('diagnostics become markers with owner lsp, and a stale version is skipped', () => {
  const ctx = setup();
  ctx.providers.start();
  ctx.setReady('typescript', true);
  const model = makeModel('src/a.ts', 'typescript');
  ctx.models.set('jenny-workspace:/src/a.ts', model);
  ctx.bridge.versions.set('src/a.ts', 5);

  ctx.diagnostics({ type: 'diagnostics', language: 'typescript', path: 'src/a.ts', version: 5, diagnostics: tsDiagnostics.diagnostics });
  assert.equal(ctx.markerSets.length, 1);
  assert.equal(ctx.markerSets[0].owner, 'lsp');
  assert.equal(ctx.markerSets[0].model, model);
  assert.equal(ctx.markerSets[0].markers.length, 3);
  assert.equal(ctx.markerSets[0].markers[0].startColumn, 17);
  assert.equal(ctx.markerSets[0].markers[0].relatedInformation[0].resource, 'jenny-workspace:/src/other.ts');

  ctx.diagnostics({ type: 'diagnostics', language: 'typescript', path: 'src/a.ts', version: 4, diagnostics: [] });
  assert.equal(ctx.markerSets.length, 1, 'older than the last synced version: skipped');

  ctx.diagnostics({ type: 'diagnostics', language: 'typescript', path: 'src/closed.ts', version: 1, diagnostics: tsDiagnostics.diagnostics });
  assert.equal(ctx.markerSets.length, 1, 'no model for that path: skipped');
});

test('markers are cleared when the language leaves ready, and only that language', () => {
  const ctx = setup();
  ctx.providers.start();
  ctx.setReady('typescript', true);
  ctx.setReady('python', true);
  const ts = makeModel('a.ts', 'typescript');
  const py = makeModel('a.py', 'python');
  ctx.models.set('jenny-workspace:/a.ts', ts);
  ctx.models.set('jenny-workspace:/a.py', py);
  ctx.diagnostics({ type: 'diagnostics', language: 'typescript', path: 'a.ts', version: 1, diagnostics: tsDiagnostics.diagnostics });
  ctx.diagnostics({ type: 'diagnostics', language: 'python', path: 'a.py', version: 1, diagnostics: tsDiagnostics.diagnostics });
  ctx.markerSets.length = 0;
  ctx.setReady('typescript', false);
  assert.equal(ctx.markerSets.length, 1);
  assert.equal(ctx.markerSets[0].model, ts);
  assert.deepEqual(ctx.markerSets[0].markers, []);
  assert.equal(ctx.markerSets[0].owner, 'lsp');
});

test('the TypeScript takeover switches the built-ins off while ready and restores them after', () => {
  const ctx = setup();
  ctx.providers.start();
  assert.equal(ctx.typescriptDefaults.calls.length, 0, 'not ready: nothing changes');
  ctx.setReady('typescript', true);
  for (const defaults of [ctx.typescriptDefaults, ctx.javascriptDefaults]) {
    assert.equal(defaults.state.diagnostics.noSemanticValidation, true);
    assert.equal(defaults.state.diagnostics.noSyntaxValidation, true);
    assert.equal(defaults.state.diagnostics.noSuggestionDiagnostics, true);
    assert.equal(defaults.state.diagnostics.diagnosticCodesToIgnore[0], 1, 'the owner’s other options stay');
    assert.deepEqual(
      { ...defaults.state.modes },
      { completionItems: false, hovers: false, signatureHelp: false, definitions: false, references: false, documentSymbols: true, diagnostics: false,
        rename: false, codeActions: false, documentRangeFormattingEdits: false },
    );
  }
  ctx.setReady('typescript', true);
  assert.equal(ctx.typescriptDefaults.calls.length, 2, 'ready twice changes nothing more');

  ctx.setReady('typescript', false);
  for (const defaults of [ctx.typescriptDefaults, ctx.javascriptDefaults]) {
    assert.deepEqual(defaults.state.diagnostics, { noSemanticValidation: false, diagnosticCodesToIgnore: [1] });
    assert.deepEqual(defaults.state.modes, { completionItems: true, hovers: true, rename: true });
  }
  // A python server changes nothing.
  ctx.typescriptDefaults.calls.length = 0;
  ctx.setReady('python', true);
  assert.equal(ctx.typescriptDefaults.calls.length, 0);
});

test('TS/JS formatting comes from the server only while it is ready (Monaco asks the top formatter only)', () => {
  const ctx = setup();
  ctx.providers.start();
  const tsFormatters = () => ctx.registrations.filter((r) => /Formatting/.test(r.kind) && r.languageId === 'typescript');
  assert.equal(tsFormatters().length, 0);
  ctx.setReady('typescript', true);
  assert.deepEqual(tsFormatters().map((r) => r.kind), ['DocumentFormattingEdit', 'DocumentRangeFormattingEdit']);
  ctx.setReady('typescript', false);
  assert.ok(ctx.disposed.includes('DocumentFormattingEdit:typescript') && ctx.disposed.includes('DocumentRangeFormattingEdit:javascriptreact'));
});

test('the takeover applies at start() when TypeScript is already ready, and dispose() restores it', () => {
  const ctx = setup();
  ctx.setReady('typescript', true);
  ctx.providers.start();
  assert.equal(ctx.typescriptDefaults.state.modes.hovers, false);
  ctx.providers.dispose();
  assert.equal(ctx.typescriptDefaults.state.modes.hovers, true);
  assert.equal(ctx.javascriptDefaults.state.diagnostics.noSemanticValidation, false);
});

test('a Monaco without the TypeScript namespace changes nothing and does not throw', () => {
  const ctx = setup({ noTypescript: true });
  assert.equal(ctx.providers.start(), true);
  ctx.setReady('typescript', true);
  // No defaults to switch off; the server's TS/JS formatters still come and go with its status.
  assert.equal(ctx.registrations.filter((r) => r.kind === 'DocumentFormattingEdit' && r.languageId === 'typescript').length, 1);
  ctx.setReady('typescript', false);
  assert.ok(ctx.disposed.includes('DocumentFormattingEdit:typescript'));
  ctx.providers.dispose();
  assert.equal(ctx.providers.start(), true, 'starts again after dispose()');
});

test('rename asks the server, hands the edit to edits.apply and returns no edits to Monaco', async () => {
  const ctx = setup();
  ctx.providers.start();
  ctx.setReady('python', true);
  const workspaceEdit = { changes: [{ path: 'a.py', edits: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, newText: 'new' }] }] };
  ctx.answers.set('textDocument/rename', { ok: true, result: workspaceEdit });
  const result = await ctx.provider('Rename').provideRenameEdits(makeModel('a.py', 'python'), position, 'new', noToken);
  assert.deepEqual(result, { edits: [] });
  assert.equal(ctx.applied.length, 1);
  assert.equal(ctx.applied[0].edit, workspaceEdit);
  assert.deepEqual(ctx.applied[0].opts, { kind: 'rename', title: 'Rename old to new', oldName: 'old', newName: 'new', since: 1 });
  assert.deepEqual(ctx.requests.at(-1).opts.params, { position: lspPosition, newName: 'new' });
});

test('rename: a refused edit says so, a null answer is rejected, and a cancel is silent', async () => {
  const ctx = setup({ applyOutcome: { applied: false, failureReason: 'outside_root' } });
  ctx.providers.start();
  ctx.setReady('python', true);
  ctx.answers.set('textDocument/rename', { ok: true, result: { changes: [] } });
  const refused = await ctx.provider('Rename').provideRenameEdits(makeModel('a.py', 'python'), position, 'n', noToken);
  assert.deepEqual(refused.edits, []);
  assert.equal(refused.rejectReason, 'The rename was not applied.');

  ctx.answers.set('textDocument/rename', { ok: true, result: null });
  const nothing = await ctx.provider('Rename').provideRenameEdits(makeModel('a.py', 'python'), position, 'n', noToken);
  assert.deepEqual(nothing.edits, []);
  assert.ok(nothing.rejectReason);
  assert.equal(ctx.applied.length, 1, 'a null answer applies nothing');

  const cancelling = setup({ applyOutcome: { applied: false, failureReason: 'Cancelled.', code: 'cancelled' } });
  cancelling.providers.start();
  cancelling.setReady('python', true);
  cancelling.answers.set('textDocument/rename', { ok: true, result: { changes: [] } });
  assert.deepEqual(await cancelling.provider('Rename').provideRenameEdits(makeModel('a.py', 'python'), position, 'n', noToken), { edits: [] });
});

test('prepareRename decides the location or refuses it', async () => {
  const ctx = setup();
  ctx.providers.start();
  ctx.setReady('rust', true);
  const model = makeModel('a.rs', 'rust');
  const rename = ctx.provider('Rename', 'rust');
  const range = { start: { line: 2, character: 2 }, end: { line: 2, character: 5 } };

  ctx.answers.set('textDocument/prepareRename', { ok: true, result: { range, placeholder: 'thing' } });
  assert.deepEqual(await rename.resolveRenameLocation(model, position, noToken), {
    range: { startLineNumber: 3, startColumn: 3, endLineNumber: 3, endColumn: 6 }, text: 'thing',
  });
  ctx.answers.set('textDocument/prepareRename', { ok: true, result: range });
  assert.equal((await rename.resolveRenameLocation(model, position, noToken)).text, 'old');
  ctx.answers.set('textDocument/prepareRename', { ok: true, result: { defaultBehavior: true } });
  assert.equal((await rename.resolveRenameLocation(model, position, noToken)).text, 'old');
  ctx.answers.set('textDocument/prepareRename', { ok: true, result: null });
  assert.equal((await rename.resolveRenameLocation(model, position, noToken)).rejectReason, 'This cannot be renamed.');
  ctx.answers.set('textDocument/prepareRename', { ok: false, code: 'timeout' });
  assert.equal(await rename.resolveRenameLocation(model, position, noToken), null);
});

test('without an edits module no rename provider is registered', () => {
  const ctx = setup({ noEdits: true });
  ctx.providers.start();
  assert.equal(ctx.registrations.filter((r) => r.kind === 'Rename').length, 0);
});

test('quick fixes: only near a diagnostic, and the chosen fix runs through edits.apply or the server', async () => {
  const ctx = setup();
  ctx.providers.start();
  ctx.setReady('typescript', true);
  ctx.models.set('jenny-workspace:/a.ts', makeModel('a.ts', 'typescript'));
  const model = makeModel('a.ts', 'typescript');
  const provider = ctx.provider('CodeAction', 'typescript');
  const onError = { startLineNumber: 1, startColumn: 17, endLineNumber: 1, endColumn: 17 };
  assert.equal(await provider.provideCodeActions(model, onError, {}, noToken), null, 'no diagnostics known yet');
  assert.equal(ctx.requests.length, 0);

  ctx.diagnostics({ type: 'diagnostics', language: 'typescript', path: 'a.ts', version: 1, diagnostics: tsDiagnostics.diagnostics });
  const fixEdit = { changes: [{ path: 'a.ts', edits: [{ range: tsDiagnostics.diagnostics[0].range, newText: 'label' }] }] };
  ctx.answers.set('textDocument/codeAction', {
    ok: true,
    result: [
      { title: 'Change spelling to label', kind: 'quickfix', isPreferred: true, edit: fixEdit },
      { title: 'Run the thing', command: { title: 'Run', command: 'x.run', arguments: [1, 2] } },
    ],
  });
  assert.equal(await provider.provideCodeActions(model, { startLineNumber: 5, startColumn: 1, endLineNumber: 5, endColumn: 2 }, {}, noToken), null, 'far from any diagnostic');
  assert.equal(await provider.provideCodeActions(model, onError, { only: 'refactor' }, noToken), null);

  const offered = await provider.provideCodeActions(model, onError, {}, noToken);
  assert.equal(offered.actions.length, 2);
  assert.equal(offered.actions[0].title, 'Change spelling to label');
  assert.equal(offered.actions[0].isPreferred, true);
  assert.equal(offered.actions[0].command.id, COMMAND_ID);
  assert.equal(offered.actions[0].edit, undefined, 'Monaco applies nothing itself');
  const sent = ctx.requests.at(-1).opts.params;
  assert.deepEqual(sent.range, { start: { line: 0, character: 16 }, end: { line: 0, character: 16 } });
  assert.deepEqual(sent.context.diagnostics.map((d) => d.code), [2552], 'only the diagnostics at the range');

  const run = ctx.commands.get(COMMAND_ID);
  await run(null, offered.actions[0].command.arguments[0]);
  assert.deepEqual(ctx.applied.at(-1), { edit: fixEdit, opts: { kind: 'fix', title: 'Change spelling to label', since: 1 } });
  await run(null, offered.actions[1].command.arguments[0]);
  const executed = ctx.requests.at(-1);
  assert.equal(executed.method, 'workspace/executeCommand');
  assert.deepEqual(executed.opts.params, { command: 'x.run', arguments: [1, 2] });
  assert.equal(executed.opts.path, 'a.ts');
});

test('a project change while the server answers: the edit carries the old mark and no command is sent (JB-462)', async () => {
  const ctx = setup();
  ctx.providers.start();
  ctx.setReady('python', true);
  ctx.answers.set('textDocument/rename', () => { ctx.project.epoch = 2; return { ok: true, result: { changes: [] } }; });
  await ctx.provider('Rename').provideRenameEdits(makeModel('a.py', 'python'), position, 'new', noToken);
  assert.equal(ctx.applied.at(-1).opts.since, 1, 'the mark is from before the question');
  ctx.answers.set('codeAction/resolve', () => { ctx.project.epoch = 3; return { ok: true, result: { title: 'Fix', command: { command: 'x.run' } } }; });
  await ctx.commands.get(COMMAND_ID)(null, { path: 'a.py', languageId: 'python', action: { title: 'Fix', data: 1 } });
  assert.equal(ctx.requests.at(-1).method, 'codeAction/resolve');
});

test('a quick fix the server left unresolved is resolved first, and a refused edit skips its command', async () => {
  const ctx = setup();
  ctx.providers.start();
  const run = ctx.commands.get(COMMAND_ID);
  const edit = { changes: [] };
  ctx.answers.set('codeAction/resolve', { ok: true, result: { title: 'Fix', edit, command: { command: 'after' } } });
  ctx.answers.set('workspace/executeCommand', { ok: true, result: null });
  await run(null, { path: 'a.ts', languageId: 'typescript', action: { title: 'Fix', data: { id: 3 } } });
  assert.equal(ctx.requests[0].method, 'codeAction/resolve');
  assert.deepEqual(ctx.requests[0].opts.params, { title: 'Fix', data: { id: 3 } });
  assert.equal(ctx.applied.at(-1).edit, edit);
  assert.equal(ctx.requests.at(-1).method, 'workspace/executeCommand');

  const refusing = setup({ applyOutcome: { applied: false, failureReason: 'cancelled' } });
  refusing.providers.start();
  await refusing.commands.get(COMMAND_ID)(null, { path: 'a.ts', languageId: 'typescript', action: { title: 'Fix', edit: { changes: [] }, command: { command: 'after' } } });
  assert.equal(refusing.requests.length, 0, 'the command does not run after a refused edit');
});

test('dispose() disposes every registration, the listeners and the markers', () => {
  const ctx = setup();
  ctx.providers.start();
  ctx.setReady('python', true);
  const model = makeModel('a.py', 'python');
  ctx.models.set('jenny-workspace:/a.py', model);
  ctx.diagnostics({ type: 'diagnostics', language: 'python', path: 'a.py', version: 1, diagnostics: tsDiagnostics.diagnostics });
  const registered = ctx.registrations.length;
  ctx.providers.dispose();
  assert.equal(ctx.disposed.filter((entry) => !entry.startsWith('command:')).length, registered);
  assert.ok(ctx.disposed.includes(`command:${COMMAND_ID}`));
  assert.equal(ctx.listenerCount(), 0);
  assert.deepEqual(ctx.markerSets.at(-1).markers, []);
  const sets = ctx.markerSets.length;
  ctx.diagnostics({ type: 'diagnostics', language: 'python', path: 'a.py', version: 2, diagnostics: tsDiagnostics.diagnostics });
  assert.equal(ctx.markerSets.length, sets, 'nothing after dispose');
});
