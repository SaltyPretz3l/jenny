'use strict';

// new-test-file: renderer-ide-lsp-providers.test.js would pass its 600-line ceiling; this is the editor opener and the definition preview models (go to definition, Ctrl+hover and peek into a file with no Monaco model).

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createIdeLspProviders } = require('../renderer/features/renderer-ide-lsp-providers');

const uriOfPath = (path) => `jenny-workspace:/${path}`;

// Just enough bridge for start(): nothing is ready, so no provider ever asks the server.
function makeBridge() {
  return {
    isReady: () => false,
    request: async () => ({ ok: true, result: null }),
    cancel: () => Promise.resolve({ ok: true }),
    onDiagnostics: () => () => {},
    onStatus: () => () => {},
  };
}

const uriObject = (scheme, path) => ({ scheme, path, toString: () => `${scheme}:${path}` });

function setupOpener(options = {}) {
  const openers = [];
  const openerDisposed = [];
  const openCalls = [];
  const monaco = {
    languages: {},
    editor: options.noRegister ? {} : {
      registerEditorOpener: (opener) => {
        openers.push(opener);
        return { dispose: () => openerDisposed.push(opener) };
      },
    },
  };
  const providers = createIdeLspProviders({
    getMonaco: () => monaco,
    bridge: makeBridge(),
    pathOfModel: (model) => model.path,
    uriOfPath,
    openAt: options.openAt || ((path, line, column) => { openCalls.push([path, line, column]); return Promise.resolve(true); }),
  });
  providers.start();
  const sourceEditor = { getModel: () => ({ uri: uriObject('jenny-workspace', '/main.py') }) };
  return { providers, openers, openerDisposed, openCalls, sourceEditor, opener: () => openers[0] };
}

test('the opener opens another project file at the range start and claims the jump', () => {
  const ctx = setupOpener();
  assert.equal(ctx.openers.length, 1);
  const range = { startLineNumber: 12, startColumn: 5, endLineNumber: 12, endColumn: 9 };
  const handled = ctx.opener().openCodeEditor(ctx.sourceEditor, uriObject('jenny-workspace', '/src/util.py'), range);
  assert.equal(handled, true);
  assert.deepEqual(ctx.openCalls, [['src/util.py', 12, 5]]);
});

test('the opener takes a position as well as a range, and defaults to line 1, column 1', () => {
  const ctx = setupOpener();
  const target = uriObject('jenny-workspace', '/src/util.py');
  assert.equal(ctx.opener().openCodeEditor(ctx.sourceEditor, target, { lineNumber: 7, column: 3 }), true);
  assert.equal(ctx.opener().openCodeEditor(ctx.sourceEditor, target, undefined), true);
  assert.deepEqual(ctx.openCalls, [['src/util.py', 7, 3], ['src/util.py', 1, 1]]);
});

test('the opener leaves the source editor own file to Monaco', () => {
  const ctx = setupOpener();
  const handled = ctx.opener().openCodeEditor(ctx.sourceEditor, uriObject('jenny-workspace', '/main.py'), { lineNumber: 2, column: 1 });
  assert.equal(handled, false);
  assert.equal(ctx.openCalls.length, 0);
});

test('the opener refuses anything that is not a file inside the project', () => {
  const ctx = setupOpener();
  const at = { lineNumber: 2, column: 1 };
  assert.equal(ctx.opener().openCodeEditor(ctx.sourceEditor, uriObject('jenny-outside', '/o0123456789abcdef01234567/x.py'), at), false);
  assert.equal(ctx.opener().openCodeEditor(ctx.sourceEditor, uriObject('file', '/etc/passwd'), at), false);
  assert.equal(ctx.opener().openCodeEditor(ctx.sourceEditor, uriObject('https', '/x'), at), false);
  assert.equal(ctx.opener().openCodeEditor(ctx.sourceEditor, uriObject('jenny-workspace', '/../secret.py'), at), false);
  assert.equal(ctx.opener().openCodeEditor(ctx.sourceEditor, uriObject('jenny-workspace', '/a/../../secret.py'), at), false);
  assert.equal(ctx.opener().openCodeEditor(ctx.sourceEditor, null, at), false);
  assert.equal(ctx.openCalls.length, 0);
});

test('a missing registerEditorOpener registers nothing and throws nothing', () => {
  const ctx = setupOpener({ noRegister: true });
  assert.equal(ctx.openers.length, 0);
  ctx.providers.dispose();
});

test('without an openAt dependency no opener is registered', () => {
  const registered = [];
  const monaco = { languages: {}, editor: { registerEditorOpener: (opener) => { registered.push(opener); return { dispose() {} }; } } };
  const providers = createIdeLspProviders({ getMonaco: () => monaco, bridge: makeBridge(), pathOfModel: (m) => m.path, uriOfPath });
  assert.equal(providers.start(), true);
  assert.equal(registered.length, 0);
});

test('disposing the providers disposes the opener', () => {
  const ctx = setupOpener();
  ctx.providers.dispose();
  assert.deepEqual(ctx.openerDisposed, [ctx.openers[0]]);
});

test('an openAt that rejects or throws never reaches Monaco', async () => {
  const rejecting = setupOpener({ openAt: () => Promise.reject(new Error('gone')) });
  const target = uriObject('jenny-workspace', '/src/util.py');
  assert.equal(rejecting.opener().openCodeEditor(rejecting.sourceEditor, target, { lineNumber: 1, column: 1 }), true);
  await new Promise((resolve) => setImmediate(resolve)); // an unhandled rejection would fail the run here
  const throwing = setupOpener({ openAt: () => { throw new Error('sync'); } });
  assert.equal(throwing.opener().openCodeEditor(throwing.sourceEditor, target, { lineNumber: 1, column: 1 }), true);
});

// ---- preview models: Monaco's link hover and peek read a definition's target through a model ----

const lspRange = { start: { line: 4, character: 0 }, end: { line: 4, character: 6 } };
const settle = () => new Promise((resolve) => setImmediate(resolve));

function setupPreview(options = {}) {
  const models = new Map();
  const created = [];
  const reads = [];
  const files = { ...(options.files || {}) };
  let answer = [];
  let definition = null;
  const clock = { now: 1000 };
  const makeModel = (text, uri) => {
    const model = {
      uri, text, disposed: false,
      getValue: () => model.text,
      setValue: (next) => { model.text = next; },
      isDisposed: () => model.disposed,
      dispose: () => { model.disposed = true; models.delete(String(uri)); },
    };
    return model;
  };
  const monaco = {
    languages: { registerDefinitionProvider: (id, provider) => { definition = definition || provider; return { dispose() {} }; } },
    editor: {
      getModel: (uri) => models.get(String(uri)) || null,
      createModel: (text, _language, uri) => { const model = makeModel(text, uri); models.set(String(uri), model); created.push(model); return model; },
    },
  };
  const bridge = { ...makeBridge(), isReady: (language) => language === 'python', request: async () => ({ ok: true, result: answer }) };
  const providers = createIdeLspProviders({
    getMonaco: () => monaco,
    bridge,
    pathOfModel: (model) => model.path,
    uriOfPath: (path) => uriObject('jenny-workspace', `/${path}`),
    readText: async (path) => {
      reads.push(path);
      if (options.hold) await options.hold.promise;
      const value = files[path];
      if (value instanceof Error) throw value;
      return value === undefined ? null : value;
    },
    getOpenModel: options.getOpenModel || (() => null),
    now: () => clock.now,
  });
  providers.start();
  const source = { path: 'main.py', getLanguageId: () => 'python' };
  const ask = async (...paths) => {
    answer = paths.map((path) => ({ path, range: lspRange }));
    return definition.provideDefinition(source, { lineNumber: 1, column: 1 }, { isCancellationRequested: false });
  };
  const askWith = (token, ...paths) => {
    answer = paths.map((path) => ({ path, range: lspRange }));
    return definition.provideDefinition(source, { lineNumber: 1, column: 1 }, token);
  };
  const own = (path, text) => models.set(`jenny-workspace:/${path}`, makeModel(text, uriObject('jenny-workspace', `/${path}`)));
  return { providers, monaco, created, reads, files, ask, askWith, own, clock, modelOf: (path) => models.get(`jenny-workspace:/${path}`) || null };
}

test('a definition into a closed project file gets a preview model before the answer returns', async () => {
  const ctx = setupPreview({ files: { 'src/util.py': 'def helper():\n    pass\n' } });
  const locations = await ctx.ask('src/util.py');
  assert.equal(locations.length, 1);
  assert.deepEqual(ctx.reads, ['src/util.py']);
  assert.equal(ctx.created.length, 1);
  assert.equal(ctx.modelOf('src/util.py'), ctx.created[0]);
  assert.equal(ctx.created[0].getValue(), 'def helper():\n    pass\n');
});

test('a file that already has a model is neither read nor shadowed', async () => {
  const ctx = setupPreview({ files: { 'src/util.py': 'disk' } });
  ctx.own('src/util.py', 'editor');
  await ctx.ask('src/util.py');
  assert.deepEqual(ctx.reads, []);
  assert.equal(ctx.created.length, 0);
  assert.equal(ctx.modelOf('src/util.py').getValue(), 'editor');
});

test('a failed, empty, too-large or outside target makes no model and the answer still stands', async () => {
  const ctx = setupPreview({ files: { 'a.py': new Error('gone'), 'c.py': 'x'.repeat(1_000_001) } });
  const locations = await ctx.ask('a.py', 'b.py', 'c.py', '../d.py');
  assert.equal(locations.length, 4);
  assert.deepEqual(ctx.reads, ['a.py', 'b.py', 'c.py']);
  assert.equal(ctx.created.length, 0);
});

test('one answer previews at most four files', async () => {
  const ctx = setupPreview({ files: Object.fromEntries(['1', '2', '3', '4', '5', '6'].map((n) => [`f${n}.py`, n])) });
  await ctx.ask('f1.py', 'f2.py', 'f2.py', 'f3.py', 'f4.py', 'f5.py', 'f6.py');
  assert.deepEqual(ctx.reads, ['f1.py', 'f2.py', 'f3.py', 'f4.py']);
});

test('the last eight previews are kept; an evicted one the Workspace adopted is not disposed', async () => {
  let adopted = null;
  const ctx = setupPreview({ getOpenModel: (path) => (path === 'f0.py' ? adopted : null) });
  for (let n = 0; n < 10; n += 1) ctx.files[`f${n}.py`] = String(n);
  for (let n = 0; n < 8; n += 1) await ctx.ask(`f${n}.py`);
  adopted = ctx.created[0];
  await ctx.ask('f8.py');
  assert.equal(ctx.created[0].disposed, false, 'the Workspace now owns it');
  await ctx.ask('f9.py');
  assert.equal(ctx.created[1].disposed, true);
  assert.equal(ctx.created.slice(2).some((model) => model.disposed), false);
});

test('a kept preview is read again only once it is five seconds old', async () => {
  const ctx = setupPreview({ files: { 'src/util.py': 'v1' } });
  await ctx.ask('src/util.py');
  ctx.files['src/util.py'] = 'v2';
  ctx.clock.now += 4999;
  await ctx.ask('src/util.py');
  assert.deepEqual(ctx.reads, ['src/util.py'], 'the hover asks on every word; a fresh preview is not re-read');
  assert.equal(ctx.created[0].getValue(), 'v1');
  ctx.clock.now += 1;
  await ctx.ask('src/util.py');
  assert.equal(ctx.created.length, 1);
  assert.equal(ctx.created[0].getValue(), 'v2');
});

test('clearPreviews and dispose release the previews the Workspace does not hold', async () => {
  let held = null;
  const ctx = setupPreview({ files: { 'a.py': 'a', 'b.py': 'b', 'c.py': 'c' }, getOpenModel: (path) => (path === 'b.py' ? held : null) });
  await ctx.ask('a.py', 'b.py');
  held = ctx.created[1];
  ctx.providers.clearPreviews();
  assert.equal(ctx.created[0].disposed, true);
  assert.equal(ctx.created[1].disposed, false);
  await ctx.ask('c.py');
  ctx.providers.dispose();
  assert.equal(ctx.created[2].disposed, true);
  await settle();
});

test('without a readText dependency no preview is made', async () => {
  const registered = [];
  const monaco = {
    languages: { registerDefinitionProvider: (id, provider) => { registered.push(provider); return { dispose() {} }; } },
    editor: { getModel: () => null, createModel: () => { throw new Error('no preview expected'); } },
  };
  const bridge = { ...makeBridge(), isReady: (language) => language === 'python', request: async () => ({ ok: true, result: [{ path: 'x.py', range: lspRange }] }) };
  const providers = createIdeLspProviders({ getMonaco: () => monaco, bridge, pathOfModel: (m) => m.path, uriOfPath: (p) => uriObject('jenny-workspace', `/${p}`) });
  providers.start();
  const locations = await registered[0].provideDefinition({ path: 'main.py', getLanguageId: () => 'python' }, { lineNumber: 1, column: 1 }, { isCancellationRequested: false });
  assert.equal(locations.length, 1);
});

test('a file that gave no preview is not read again for five seconds', async () => {
  const ctx = setupPreview({ files: { 'big.py': 'x'.repeat(1_000_001) } });
  await ctx.ask('big.py');
  ctx.clock.now += 4999;
  await ctx.ask('big.py');
  assert.deepEqual(ctx.reads, ['big.py']);
  ctx.clock.now += 1;
  await ctx.ask('big.py');
  assert.deepEqual(ctx.reads, ['big.py', 'big.py']);
});

test('hovers meanwhile share one read, and one answer reads its files together', async () => {
  let release;
  const hold = { promise: new Promise((resolve) => { release = resolve; }) };
  const ctx = setupPreview({ hold, files: { 'a.py': 'a', 'b.py': 'b' } });
  const first = ctx.ask('a.py', 'b.py');
  const second = ctx.ask('a.py');
  await settle();
  assert.deepEqual(ctx.reads, ['a.py', 'b.py'], 'both files are being read before either answers; the second hover waits on the first read');
  release();
  await Promise.all([first, second]);
  assert.equal(ctx.created.length, 2);
});

test('a hover Monaco already gave up on reads nothing', async () => {
  const ctx = setupPreview({ files: { 'a.py': 'a' } });
  const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
  const pending = ctx.askWith(token, 'a.py');
  token.isCancellationRequested = true;
  await pending;
  assert.deepEqual(ctx.reads, []);
});

test('isPreview: a preview no document holds, never an editor model or an adopted one', async () => {
  let adopted = null;
  const ctx = setupPreview({ files: { 'a.py': 'a' }, getOpenModel: (path) => (path === 'a.py' ? adopted : null) });
  ctx.own('open.py', 'x');
  await ctx.ask('a.py');
  assert.equal(ctx.providers.isPreview(ctx.created[0]), true);
  assert.equal(ctx.providers.isPreview(ctx.modelOf('open.py')), false);
  adopted = ctx.created[0];
  assert.equal(ctx.providers.isPreview(ctx.created[0]), false);
});

test('a preview is already a preview while Monaco announces its creation', async () => {
  const ctx = setupPreview({ files: { 'a.py': 'a' } });
  const seen = [];
  const create = ctx.monaco.editor.createModel;
  ctx.monaco.editor.createModel = (...args) => {
    const model = create(...args);
    seen.push(ctx.providers.isPreview(model)); // what the bridge's onDidCreateModel sees
    return model;
  };
  await ctx.ask('a.py');
  assert.deepEqual(seen, [true]);
});
