'use strict';

/* The editor-side language-server bridge (renderer-ide-lsp-bridge.js): model tracking and the
 * debounced whole-text sync, one sync in flight per document, flush before request, status from
 * describe() and events, and silence after dispose(). Driven with a fake workspaceLsp IPC, a fake
 * Monaco and a fake clock. */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createFakeTimers } = require('./helpers/fake-timers');

const { createIdeLspBridge } = require('../renderer/features/renderer-ide-lsp-bridge');

function makeModel(path, languageId, text, scheme = 'jenny-workspace') {
  const listeners = { content: [], dispose: [], language: [] };
  const model = {
    uri: { scheme, path: `/${path}` },
    text,
    languageId,
    getValue: () => model.text,
    getLanguageId: () => model.languageId,
    onDidChangeContent: (fn) => { listeners.content.push(fn); return { dispose() {} }; },
    onWillDispose: (fn) => { listeners.dispose.push(fn); return { dispose() {} }; },
    onDidChangeLanguage: (fn) => { listeners.language.push(fn); return { dispose() {} }; },
    edit(next) { model.text = next; listeners.content.forEach((fn) => fn({})); },
    setLanguage(next) { model.languageId = next; listeners.language.forEach((fn) => fn({ newLanguage: next })); },
    destroy() { listeners.dispose.forEach((fn) => fn()); },
  };
  return model;
}

function setup(options = {}) {
  const timers = createFakeTimers();
  const calls = [];
  const pendingSyncs = [];
  const state = { listener: null, unsubscribed: 0, created: null, describe: options.describe };
  const api = {
    describe: async () => { calls.push({ method: 'describe' }); return state.describe || { ok: true, languages: [] }; },
    onEvent: (listener) => { state.listener = listener; return () => { state.unsubscribed += 1; }; },
    sync: (payload) => {
      calls.push({ method: 'sync', payload });
      if (options.holdSync) return new Promise((resolve) => pendingSyncs.push(() => resolve({ ok: true, version: calls.length })));
      return Promise.resolve(options.syncAnswer || { ok: true, version: calls.length });
    },
    close: async (payload) => { calls.push({ method: 'close', payload }); return { ok: true }; },
    saved: async (payload) => { calls.push({ method: 'saved', payload }); return { ok: true }; },
    request: async (payload) => { calls.push({ method: 'request', payload }); return { ok: true, result: 'r' }; },
    cancel: async (payload) => { calls.push({ method: 'cancel', payload }); return { ok: true }; },
    answerApplyEdit: async (payload) => { calls.push({ method: 'answerApplyEdit', payload }); return { ok: true }; },
  };
  const models = options.models || [];
  const monaco = {
    editor: {
      getModels: () => models,
      onDidCreateModel: (fn) => { state.created = fn; return { dispose() {} }; },
    },
  };
  const bridge = createIdeLspBridge({
    getApi: () => (options.noApi ? null : api),
    getMonaco: () => monaco,
    isUnsaved: options.isUnsaved,
    skipModel: options.skipModel,
    setTimeoutFn: timers.setTimeout,
    clearTimeoutFn: timers.clearTimeout,
  });
  const syncs = () => calls.filter((c) => c.method === 'sync');
  return { bridge, timers, calls, syncs, state, models, pendingSyncs, monaco };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('start() seeds statuses from describe() once and tells listeners', async () => {
  const { bridge, calls } = setup({ describe: { ok: true, enabled: true, languages: [
    { language: 'python', state: 'ready', reason: '' },
    { language: 'rust', state: 'stopped', reason: 'idle' },
    { language: 'cobol', state: 'ready', reason: '' },
  ] } });
  const seen = [];
  bridge.onStatus((status) => seen.push(`${status.language}:${status.state}`));
  bridge.start();
  bridge.start();
  await settle();
  assert.equal(calls.filter((c) => c.method === 'describe').length, 1);
  assert.equal(bridge.isReady('python'), true);
  assert.equal(bridge.isReady('rust'), false);
  assert.deepEqual(bridge.statusOf('rust'), { state: 'stopped', reason: 'idle' });
  assert.deepEqual(bridge.readyLanguages(), ['python']);
  assert.deepEqual(seen, ['python:ready', 'rust:stopped']);
});

test('status events update readiness and reach every listener', async () => {
  const { bridge, state } = setup();
  bridge.start();
  await settle();
  const seen = [];
  const off = bridge.onStatus((status) => seen.push(status));
  state.listener({ type: 'status', language: 'cpp', state: 'ready', reason: '' });
  state.listener({ type: 'status', language: 'typescript', state: 'ready', reason: '' });
  assert.deepEqual(bridge.readyLanguages(), ['cpp', 'typescript']);
  state.listener({ type: 'status', language: 'cpp', state: 'stopped', reason: 'crashed' });
  assert.equal(bridge.isReady('cpp'), false);
  assert.deepEqual(bridge.statusOf('cpp'), { state: 'stopped', reason: 'crashed' });
  assert.equal(seen.length, 3);
  off();
  state.listener({ type: 'status', language: 'rust', state: 'ready', reason: '' });
  assert.equal(seen.length, 3, 'unsubscribed');
});

test('diagnostics and applyEdit events reach their own listeners', async () => {
  const { bridge, state, calls } = setup();
  bridge.start();
  const diagnostics = [];
  const edits = [];
  bridge.onDiagnostics((event) => diagnostics.push(event.path));
  bridge.onApplyEdit((event) => edits.push(event.id));
  state.listener({ type: 'diagnostics', language: 'python', path: 'a.py', version: 1, diagnostics: [] });
  state.listener({ type: 'applyEdit', id: 'e1', language: 'python', label: 'x', edit: { changes: [] } });
  assert.deepEqual(diagnostics, ['a.py']);
  assert.deepEqual(edits, ['e1']);
  await bridge.answerApplyEdit({ id: 'e1', applied: true });
  assert.deepEqual(calls.at(-1), { method: 'answerApplyEdit', payload: { id: 'e1', applied: true } });
});

test('a tracked model syncs its whole text on first sight, and only mapped workspace models', async () => {
  const mapped = makeModel('src/main.py', 'python', 'print(1)');
  const markdown = makeModel('README.md', 'markdown', '# hi');
  const outside = makeModel('x.py', 'python', 'x', 'inmemory');
  const { bridge, syncs, state } = setup({ models: [mapped, markdown, outside] });
  bridge.start();
  await settle();
  assert.deepEqual(syncs().map((c) => c.payload), [{ path: 'src/main.py', languageId: 'python', text: 'print(1)', unsaved: false }]);
  state.created(makeModel('lib.rs', 'rust', 'fn main() {}'));
  await settle();
  assert.deepEqual(syncs().map((c) => c.payload.path), ['src/main.py', 'lib.rs']);
});

test('three changes inside the window make one sync with the last text', async () => {
  const model = makeModel('a.ts', 'typescript', 'one');
  const { bridge, timers, syncs } = setup({ models: [model] });
  bridge.start();
  await settle();
  assert.equal(syncs().length, 1);
  model.edit('two');
  timers.tick(50);
  model.edit('three');
  timers.tick(50);
  model.edit('four');
  await settle();
  assert.equal(syncs().length, 1, 'nothing yet: the window is still open');
  timers.tick(50);
  await settle();
  assert.equal(syncs().length, 2);
  assert.equal(syncs()[1].payload.text, 'four');
  timers.tick(1000);
  await settle();
  assert.equal(syncs().length, 2, 'no further timer');
});

test('never more than one sync in flight per document; a change meanwhile goes out after it settles', async () => {
  const model = makeModel('a.py', 'python', 'v1');
  const { bridge, timers, syncs, pendingSyncs } = setup({ models: [model], holdSync: true });
  bridge.start();
  await settle();
  assert.equal(syncs().length, 1);
  model.edit('v2');
  timers.tick(500);
  await settle();
  assert.equal(syncs().length, 1, 'the first sync has not answered yet');
  pendingSyncs.shift()();
  await settle();
  assert.equal(syncs().length, 2);
  assert.equal(syncs()[1].payload.text, 'v2');
  assert.equal(pendingSyncs.length, 1);
});

test('flush(path) sends the pending change at once and resolves after it', async () => {
  const model = makeModel('a.py', 'python', 'v1');
  const { bridge, syncs, timers } = setup({ models: [model] });
  bridge.start();
  await settle();
  model.edit('v2');
  assert.equal(syncs().length, 1);
  await bridge.flush('a.py');
  assert.equal(syncs().length, 2);
  assert.equal(syncs()[1].payload.text, 'v2');
  timers.tick(1000);
  await settle();
  assert.equal(syncs().length, 2, 'the timer was cleared');
  await bridge.flush('missing.py');
});

test('C8a: each sync says whether the editor copy has unsaved changes', async () => {
  const model = makeModel('a.py', 'python', 'v1');
  const dirty = new Set();
  const { bridge, syncs } = setup({ models: [model], isUnsaved: (path) => dirty.has(path) });
  bridge.start();
  await settle();
  dirty.add('a.py');
  model.edit('v2');
  await bridge.flush('a.py');
  assert.deepEqual(syncs().map((c) => c.payload.unsaved), [false, true]);
});

test('C8a: a save is sent after the sync still on its way, and only for a tracked document', async () => {
  const model = makeModel('a.py', 'python', 'v1');
  const { bridge, calls } = setup({ models: [model] });
  bridge.start();
  await settle();
  model.edit('v2');
  bridge.noteSaved('a.py');
  bridge.noteSaved('missing.py');
  await settle();
  await settle();
  assert.deepEqual(calls.filter((c) => c.method === 'sync' || c.method === 'saved').map((c) => c.method), ['sync', 'sync', 'saved']);
  assert.deepEqual(calls.at(-1).payload, { path: 'a.py', languageId: 'python' });
  bridge.dispose();
  bridge.noteSaved('a.py');
  await settle();
  assert.equal(calls.filter((c) => c.method === 'saved').length, 1, 'nothing after dispose');
});

test('request() flushes its path first, then calls the IPC with the right payload', async () => {
  const model = makeModel('a.py', 'python', 'v1');
  const { bridge, calls } = setup({ models: [model] });
  bridge.start();
  await settle();
  model.edit('v2');
  const answer = await bridge.request('textDocument/hover', {
    path: 'a.py', languageId: 'python', params: { position: { line: 0, character: 1 } }, requestId: 'r1',
  });
  assert.deepEqual(answer, { ok: true, result: 'r' });
  const order = calls.map((c) => c.method).filter((m) => m !== 'describe');
  assert.deepEqual(order, ['sync', 'sync', 'request']);
  assert.deepEqual(calls.at(-1).payload, {
    method: 'textDocument/hover', params: { position: { line: 0, character: 1 } }, path: 'a.py', languageId: 'python', requestId: 'r1',
  });
  await bridge.request('workspace/symbol', { language: 'rust', params: { query: 'x' } });
  assert.deepEqual(calls.at(-1).payload, { method: 'workspace/symbol', params: { query: 'x' }, language: 'rust' });
  await bridge.cancel('r1');
  assert.deepEqual(calls.at(-1), { method: 'cancel', payload: { requestId: 'r1' } });
});

test('a missing IPC answers unavailable and a throw never escapes', async () => {
  const none = setup({ noApi: true });
  none.bridge.start();
  assert.deepEqual(await none.bridge.request('textDocument/hover', { params: {} }), { ok: false, code: 'unavailable' });

  const throwing = createIdeLspBridge({
    getApi: () => ({ request: () => { throw new Error('boom'); }, onEvent() { return () => {}; }, describe: async () => ({ ok: false }) }),
    getMonaco: () => null,
  });
  throwing.start();
  assert.deepEqual(await throwing.request('textDocument/hover', { params: {} }), { ok: false, code: 'unavailable' });
});

test('a failed sync is not retried; the next change tries again', async () => {
  const model = makeModel('a.py', 'python', 'v1');
  const { bridge, syncs, timers } = setup({ models: [model], syncAnswer: { ok: false, code: 'needs_trust' } });
  bridge.start();
  await settle();
  timers.tick(5000);
  await settle();
  assert.equal(syncs().length, 1);
  model.edit('v2');
  timers.tick(150);
  await settle();
  assert.equal(syncs().length, 2);
});

test('resync() sends every open document again (the owner allowed language tools after it was refused)', async () => {
  const a = makeModel('a.py', 'python', 'one');
  const b = makeModel('b.rs', 'rust', 'two');
  const notes = makeModel('notes.md', 'markdown', 'skip');
  const { bridge, syncs } = setup({ models: [a, b, notes], syncAnswer: { ok: false, code: 'needs_trust' } });
  bridge.start();
  await settle();
  assert.equal(syncs().length, 2);
  bridge.resync();
  await settle();
  assert.deepEqual(syncs().slice(2).map((c) => [c.payload.path, c.payload.text]), [['a.py', 'one'], ['b.rs', 'two']]);
  bridge.dispose();
  bridge.resync();
  await settle();
  assert.equal(syncs().length, 4, 'nothing after dispose()');
});

test('refresh() marks every known language stopped, then asks main again (a project switch)', async () => {
  const { bridge, calls } = setup({ describe: { ok: true, languages: [{ language: 'python', state: 'ready', reason: '' }] } });
  bridge.start();
  await settle();
  const seen = [];
  bridge.onStatus((status) => seen.push(`${status.language}:${status.state}`));
  bridge.refresh();
  assert.equal(bridge.isReady('python'), false, 'stopped at once');
  await settle();
  assert.deepEqual(seen, ['python:stopped', 'python:ready']);
  assert.equal(calls.filter((c) => c.method === 'describe').length, 2);
});

test('close is sent when a model is disposed, and when its language leaves the map', async () => {
  const gone = makeModel('a.py', 'python', 'v1');
  const switched = makeModel('b.ts', 'typescript', 'let x');
  const { bridge, calls, syncs } = setup({ models: [gone, switched] });
  bridge.start();
  await settle();
  gone.destroy();
  assert.deepEqual(calls.at(-1), { method: 'close', payload: { path: 'a.py', languageId: 'python' } });
  switched.setLanguage('markdown');
  assert.deepEqual(calls.at(-1), { method: 'close', payload: { path: 'b.ts', languageId: 'typescript' } });
  const before = syncs().length;
  switched.edit('more');
  await settle();
  assert.equal(syncs().length, before, 'an unmapped language is not synced');
  switched.setLanguage('javascript');
  await settle();
  assert.deepEqual(syncs().at(-1).payload, { path: 'b.ts', languageId: 'javascript', text: 'more', unsaved: false });
});

test('a pending change is dropped when its model closes', async () => {
  const model = makeModel('a.py', 'python', 'v1');
  const { bridge, syncs, timers } = setup({ models: [model] });
  bridge.start();
  await settle();
  model.edit('v2');
  model.destroy();
  timers.tick(1000);
  await settle();
  assert.equal(syncs().length, 1);
});

test('nothing is sent after dispose()', async () => {
  const model = makeModel('a.py', 'python', 'v1');
  const { bridge, calls, state, timers } = setup({ models: [model] });
  bridge.start();
  await settle();
  model.edit('v2');
  bridge.dispose();
  assert.equal(state.unsubscribed, 1);
  const seen = calls.length;
  timers.tick(5000);
  model.edit('v3');
  model.destroy();
  await bridge.request('textDocument/hover', { path: 'a.py', params: {} });
  await bridge.cancel('x');
  await bridge.answerApplyEdit({ id: 'e', applied: false });
  await settle();
  assert.equal(calls.length, seen);
  assert.equal(timers.pending(), 0);
  const heard = [];
  state.listener?.({ type: 'status', language: 'rust', state: 'ready' });
  assert.equal(bridge.isReady('rust'), false);
  bridge.onStatus((status) => heard.push(status));
  assert.deepEqual(heard, []);
});

test('a skipped model (a definition preview) is not synced until adopt() says a document took it', async () => {
  const preview = makeModel('src/util.py', 'python', 'def helper(): pass');
  const skipped = new Set([preview]);
  const { bridge, syncs, state, calls } = setup({ skipModel: (model) => skipped.has(model) });
  bridge.start();
  state.created(preview);
  await settle();
  assert.equal(syncs().length, 0);
  skipped.delete(preview);
  bridge.adopt(preview);
  bridge.adopt(preview);
  await settle();
  assert.deepEqual(syncs().map((c) => c.payload.path), ['src/util.py'], 'once');
  preview.destroy();
  assert.deepEqual(calls.at(-1), { method: 'close', payload: { path: 'src/util.py', languageId: 'python' } });
});
