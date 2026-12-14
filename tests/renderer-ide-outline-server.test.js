'use strict';

// new-test-file: a new module (the Outline's symbol loader split out of renderer-ide-outline-view.js);
// the view-level cases (painting, scheduling, the six server cases) stay in renderer-ide-outline-view.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createOutlineSymbolLoader } = require('../renderer/features/renderer-ide-outline-server');

const { deferred } = require('./helpers/deferred');

function setup({ ready = ['python'], providerFor = () => null, answer = null, getSymbolNav = () => null } = {}) {
  const log = { docs: [], settled: 0, modelChanges: 0, serverStatus: 0, unsubscribed: 0, errors: [] };
  let doc = { path: '', version: null, status: 'none', symbols: [], truncated: '' };
  let version = 1;
  let disposed = false;
  let statusListener = null;
  const requests = [];
  const bridge = { onStatus: (listener) => { statusListener = listener; return () => { log.unsubscribed += 1; }; } };
  const lsp = {
    getBridge: () => bridge,
    readyLanguageFor: (id) => (ready.includes(id) ? id : null),
    requestDocumentSymbols: (path, id) => { const gate = deferred(); requests.push({ path, id, gate }); return answer ? answer(path, id) : gate.promise; },
    outlineFromDocumentSymbols: (result) => ({ symbols: [{ key: '>x', name: result.name, children: [] }], truncated: '' }),
  };
  const listeners = new Set();
  const model = {
    getVersionId: () => version,
    getLanguageId: () => 'python',
    getValue: () => 'def a(): pass',
    onDidChangeContent: (listener) => { listeners.add(listener); return { dispose: () => listeners.delete(listener) }; },
  };
  const loader = createOutlineSymbolLoader({
    editorHost: {},
    providers: {
      providerFor,
      outlineFromText: () => ({ symbols: [{ key: '>t', name: 'scanned', children: [] }], truncated: '' }),
    },
    lspSymbols: () => lsp,
    getSymbolNav,
    activePath: () => 'a.py',
    logError: (site, error) => log.errors.push([site, String(error?.message || error)]),
    getDoc: () => doc,
    setDoc: (next) => { doc = next; log.docs.push(next); },
    isDisposed: () => disposed,
    onSettled: () => { log.settled += 1; },
    onModelChange: () => { log.modelChanges += 1; },
    onServerStatus: () => { log.serverStatus += 1; },
  });
  return {
    loader, log, requests, model, listeners, lsp,
    doc: () => doc,
    bump: () => { version += 1; },
    dispose: () => { disposed = true; },
    fireStatus: () => statusListener(),
  };
}

test('a ready server answers: loading shows first, the answer becomes the doc and settles once', async () => {
  const ctx = setup();
  ctx.loader.watchModel(ctx.model);
  ctx.loader.load('a.py', ctx.model);
  assert.equal(ctx.doc().status, 'loading');
  assert.equal(ctx.requests.length, 1);
  // The same version asked again (only the caret moved): no second request.
  ctx.loader.load('a.py', ctx.model);
  assert.equal(ctx.requests.length, 1);

  ctx.requests[0].gate.resolve({ name: 'Widget' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([ctx.doc().status, ctx.doc().server, ctx.doc().version, ctx.doc().symbols[0].name], ['ready', true, 1, 'Widget']);
  assert.equal(ctx.log.settled, 1);
  // The doc is current for this version and source: nothing more to ask.
  ctx.loader.load('a.py', ctx.model);
  assert.equal(ctx.requests.length, 1);
});

test('a stale answer is dropped: the file edited, the loader invalidated, or the view disposed', async () => {
  const ctx = setup();
  ctx.loader.load('a.py', ctx.model);
  ctx.bump();
  ctx.requests[0].gate.resolve({ name: 'Old' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ctx.doc().status, 'loading');
  assert.equal(ctx.log.settled, 0);

  ctx.loader.load('a.py', ctx.model);
  ctx.loader.invalidate(true);
  ctx.requests[1].gate.resolve({ name: 'Dropped' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ctx.log.settled, 0);

  ctx.loader.load('a.py', ctx.model);
  ctx.dispose();
  ctx.requests[2].gate.resolve({ name: 'Late' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ctx.log.settled, 0);
});

test('a failed server falls back to the built-in source for that version only', async () => {
  const ctx = setup({ providerFor: () => 'text', answer: () => Promise.reject(new Error('boom')) });
  ctx.loader.load('a.py', ctx.model);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(ctx.log.errors, [['document_symbols', 'boom']]);
  assert.deepEqual([ctx.doc().status, ctx.doc().symbols[0].name, ctx.doc().server], ['ready', 'scanned', undefined]);
  assert.equal(ctx.log.settled, 1);
  // The built-in doc stands for this version (the server is not asked again) ...
  ctx.loader.load('a.py', ctx.model);
  assert.equal(ctx.log.docs.length, 2);
  // ... and with no built-in source for the type, a failed server shows a ready, empty outline.
  const bare = setup({ answer: () => Promise.resolve(null) });
  bare.loader.load('a.py', bare.model);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([bare.doc().status, bare.doc().symbols.length], ['ready', 0]);
});

test('a file with no ready server uses the built-in source straight away, or reads as unsupported', () => {
  const scanned = setup({ ready: [], providerFor: () => 'text' });
  scanned.loader.load('a.py', scanned.model);
  assert.deepEqual([scanned.doc().status, scanned.doc().symbols[0].name], ['ready', 'scanned']);
  assert.equal(scanned.requests.length, 0);
  const none = setup({ ready: [] });
  none.loader.load('a.py', none.model);
  assert.equal(none.doc().status, 'unsupported');
});

test('watchers: model edits and server status call back; dispose releases them', () => {
  const ctx = setup();
  ctx.loader.watchModel(ctx.model);
  ctx.loader.watchModel(ctx.model);
  assert.equal(ctx.listeners.size, 1);
  [...ctx.listeners][0]({});
  assert.equal(ctx.log.modelChanges, 1);
  ctx.loader.load('a.py', ctx.model);
  ctx.fireStatus();
  assert.equal(ctx.log.serverStatus, 1);
  ctx.loader.watchModel(null);
  assert.equal(ctx.listeners.size, 0);
  ctx.loader.dispose();
  assert.equal(ctx.log.unsubscribed, 1);
});

test('row 236 W3.2: the symbol navigation answers for the server when it offers the shared per-version request', async () => {
  const asked = [];
  const ctx = setup({ getSymbolNav: () => ({ serverDocumentSymbols: async (model, path, id) => { asked.push([model.getVersionId(), path, id]); return { name: 'Shared' }; } }) });
  ctx.loader.load('a.py', ctx.model);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(asked, [[1, 'a.py', 'python']]);
  assert.equal(ctx.requests.length, 0, 'the Outline sends no request of its own');
  assert.deepEqual([ctx.doc().status, ctx.doc().server, ctx.doc().symbols[0].name], ['ready', true, 'Shared']);
});
