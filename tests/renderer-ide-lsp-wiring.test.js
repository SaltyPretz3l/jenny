'use strict';

// new-test-file: renderer-ide-lsp-wiring.js is a new surface (the controller's language-server composition).

/* The language-server wiring (renderer-ide-lsp-wiring.js): it builds the bridge, edits, status and
 * (once Monaco loads) the providers, publishes the bridge as globalThis.rendererIdeLsp, routes a
 * server's applyEdit to the edits module, resyncs after the owner allows language tools, refreshes on
 * a project switch, writes closed files through the versioned file operations, and undoes it all on
 * dispose(). The four pieces are fakes here; each has its own tests. */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createIdeLspWiring } = require('../renderer/features/renderer-ide-lsp-wiring');

function harness() {
  const log = [];
  const made = {};
  const listeners = new Map();
  const windowRef = {
    jennyShell: { workspaceLsp: { tag: 'api' } },
    addEventListener: (name, fn) => listeners.set(name, fn),
    removeEventListener: (name) => listeners.delete(name),
  };
  const bridgeLib = {
    createIdeLspBridge: (deps) => {
      made.bridgeDeps = deps;
      const applyListeners = [];
      made.bridge = {
        start: () => log.push('bridge.start'),
        refresh: () => log.push('bridge.refresh'),
        resync: () => log.push('bridge.resync'),
        dispose: () => log.push('bridge.dispose'),
        onApplyEdit: (fn) => { applyListeners.push(fn); return () => log.push('applyEdit.off'); },
        emitApplyEdit: (event) => applyListeners.forEach((fn) => fn(event)),
      };
      return made.bridge;
    },
  };
  const editsLib = {
    createIdeLspEdits: (deps) => {
      made.editsDeps = deps;
      made.edits = {
        answerServerEdit: async (event, bridge) => log.push(['answer', event.id, bridge === made.bridge]),
        resetForRoot: () => log.push('edits.resetForRoot'),
        dispose: () => log.push('edits.dispose'),
      };
      return made.edits;
    },
  };
  const statusLib = {
    createIdeLspStatus: (deps) => {
      made.statusDeps = deps;
      return {
        start: () => log.push('status.start'),
        refresh: async () => log.push('status.refresh'),
        dispose: () => log.push('status.dispose'),
        getStatus: () => ({ text: 'Python · pyright' }),
        openMenu: (chip) => log.push(['menu', chip]),
      };
    },
  };
  const providersLib = {
    createIdeLspProviders: (deps) => {
      made.providersDeps = deps;
      return { start: () => log.push('providers.start'), dispose: () => log.push('providers.dispose'), clearPreviews: () => log.push('providers.clearPreviews') };
    },
  };
  const attached = [];
  const toasts = [];
  const ops = { reads: [], writes: [], previews: [] };
  const fileOperations = {
    readForMutation: async (path) => { ops.reads.push(path); return { path, content: `text of ${path}`, fileVersion: 'v1', controllerEpoch: 1 }; },
    readForDefinitionPreview: async (path) => { ops.previews.push(path); return `preview of ${path}`; },
    writeMutation: async (snapshot, content) => { ops.writes.push([snapshot.path, snapshot.fileVersion, content]); return { ok: true, fileVersion: `${snapshot.fileVersion}+` }; },
  };
  const wiring = createIdeLspWiring({
    windowRef, bridgeLib, editsLib, statusLib, providersLib,
    editorHost: { getModel: (path) => (path === 'open.py' ? { tag: 'model' } : null), getFocusedLanguageId: () => 'python' },
    getFileOperations: () => fileOperations,
    getConfirmDialog: () => ({ tag: 'dialog' }),
    statusBar: { attachLsp: (source) => attached.push(source) },
    showToastMessage: (message, options) => toasts.push([message, options]),
    dismissToast: (id) => log.push(['dismiss', id]),
    openEditorSettings: () => log.push('settings'),
  });
  return { wiring, log, made, listeners, attached, toasts, ops, windowRef };
}

test('builds the pieces, publishes the bridge, attaches the item and starts; providers wait for Monaco', () => {
  const h = harness();
  assert.equal(globalThis.rendererIdeLsp, h.made.bridge);
  assert.deepEqual(h.log, ['bridge.start', 'status.start']);
  assert.equal(h.made.bridgeDeps.getApi().tag, 'api');
  assert.equal(h.attached.length, 1);
  assert.equal(h.attached[0].getStatus().text, 'Python · pyright');
  h.attached[0].onOpen('chip');
  assert.deepEqual(h.log.at(-1), ['menu', 'chip']);
  assert.equal(h.made.statusDeps.getActiveLanguageId(), 'python');
  h.made.statusDeps.openServerSettings();
  assert.equal(h.log.at(-1), 'settings');
  assert.equal(h.made.providersDeps, undefined, 'no providers before Monaco');

  const monaco = { tag: 'monaco' };
  h.wiring.handleMonacoReady(monaco);
  assert.deepEqual(h.log.slice(-2), ['bridge.start', 'providers.start']);
  h.wiring.handleMonacoReady(monaco);
  assert.equal(h.log.filter((entry) => entry === 'providers.start').length, 1, 'providers once');
  assert.equal(h.made.bridgeDeps.getMonaco(), monaco);
  assert.equal(h.made.providersDeps.bridge, h.made.bridge);
  assert.equal(h.made.providersDeps.edits, h.made.edits);
  h.wiring.dispose();
});

test('a server applyEdit goes to the edits module; Allow resyncs; a project switch refreshes', async () => {
  const h = harness();
  h.made.bridge.emitApplyEdit({ type: 'applyEdit', id: 7 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.log.at(-1), ['answer', 7, true]);
  h.made.statusDeps.onConfirmed();
  assert.equal(h.log.at(-1), 'bridge.resync');
  h.listeners.get('ide:workspace-root-committed')();
  assert.deepEqual(h.log.slice(-3), ['edits.resetForRoot', 'bridge.refresh', 'status.refresh'], 'JB-462: edits of the old project end');
  h.made.editsDeps.dismissToast('toast-7');
  assert.deepEqual(h.log.at(-1), ['dismiss', 'toast-7']);
  h.wiring.dispose();
});

test('closed files are read and written through the versioned file operations; the Undo write follows the first', async () => {
  const h = harness();
  const { readFile, writeFile, getModel, showToast } = h.made.editsDeps;
  assert.deepEqual(getModel('open.py'), { tag: 'model' });
  assert.equal(getModel('closed.py'), null);
  assert.deepEqual(await writeFile('never-read.py', 'x'), { ok: false }, 'no write without a read');
  assert.equal(await readFile('closed.py'), 'text of closed.py');
  assert.deepEqual(await writeFile('closed.py', 'new'), { ok: true });
  assert.deepEqual(await writeFile('closed.py', 'old again'), { ok: true });
  assert.deepEqual(h.ops.writes, [['closed.py', 'v1', 'new'], ['closed.py', 'v1+', 'old again']]);

  let undone = 0;
  showToast('Renamed in 3 files', { actionLabel: 'Undo', onAction: () => { undone += 1; }, durationMs: 30000 });
  const [message, options] = h.toasts[0];
  assert.equal(message, 'Renamed in 3 files');
  assert.equal(options.durationMs, 30000);
  assert.deepEqual(options.actions.map((a) => [a.id, a.label]), [['ide-lsp-undo', 'Undo']]);
  options.actions[0].onClick();
  assert.equal(undone, 1);
  showToast('Undone', {});
  assert.deepEqual(h.toasts[1][1], { tone: 'info', actions: [] });
  h.wiring.dispose();
});

test('dispose() takes everything down once and unpublishes the bridge', () => {
  const h = harness();
  h.wiring.handleMonacoReady({ tag: 'monaco' });
  h.wiring.dispose();
  h.wiring.dispose();
  assert.equal(globalThis.rendererIdeLsp, undefined);
  assert.equal(h.listeners.has('ide:workspace-root-committed'), false);
  const downs = h.log.filter((entry) => typeof entry === 'string' && /dispose|off/.test(entry));
  assert.deepEqual(downs, ['applyEdit.off', 'providers.dispose', 'edits.dispose', 'status.dispose', 'bridge.dispose']);
  h.wiring.handleMonacoReady({ tag: 'monaco' });
  assert.equal(h.log.filter((entry) => entry === 'providers.start').length, 1, 'nothing after dispose()');
});

test('definition previews read outside the file queue, the bridge skips them, and they clear on a project switch', async () => {
  const h = harness();
  h.wiring.handleMonacoReady({ tag: 'monaco' });
  const { readText, getOpenModel } = h.made.providersDeps;
  assert.equal(await readText('closed.py'), 'preview of closed.py');
  assert.deepEqual([h.ops.previews, h.ops.reads], [['closed.py'], []]);
  assert.deepEqual(await h.made.editsDeps.writeFile('closed.py', 'x'), { ok: false }, 'a preview read is not a write snapshot');
  assert.equal(h.made.bridgeDeps.skipModel({ tag: 'any' }), false, 'providers without isPreview skip nothing');
  assert.deepEqual(getOpenModel('open.py'), { tag: 'model' });
  assert.equal(getOpenModel('closed.py'), null);
  h.listeners.get('ide:workspace-root-committed')();
  assert.ok(h.log.includes('providers.clearPreviews'));
  h.wiring.dispose();
});
