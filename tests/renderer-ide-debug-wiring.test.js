'use strict';
// new-test-file: row 224 C6, how the debugger's renderer pieces are put together (keys, F5, the status item, the Debug tab joining the layout).

const assert = require('node:assert/strict');
const test = require('node:test');

const { createIdeDebugWiring } = require('../renderer/features/renderer-ide-debug-wiring');

function fakeSession() {
  const listeners = new Set();
  const calls = [];
  let state = { state: 'idle', paused: null, lastError: null };
  const record = (name) => async (...args) => { calls.push([name, ...args]); return { ok: true }; };
  return {
    calls,
    set(next, why = 'state') { state = { ...state, ...next }; for (const l of [...listeners]) l(why); },
    getState: () => state,
    onChange: (l) => { listeners.add(l); return () => listeners.delete(l); },
    begin: () => calls.push(['begin']),
    start: record('start'),
    startTarget: record('startTarget'),
    stop: record('stop'),
    restart: record('restart'),
    continue: record('continue'),
    next: record('next'),
    stepIn: record('stepIn'),
    stepOut: record('stepOut'),
    pause: record('pause'),
    resetForRoot: () => calls.push(['resetForRoot']),
    dispose: () => calls.push(['dispose']),
  };
}

function setup(t, overrides = {}) {
  const session = fakeSession();
  const editorCalls = [];
  const shown = [];
  const revealed = [];
  const toasts = [];
  const added = [];
  let views = overrides.views || ['terminal', 'problems', 'run'];
  let statusSource = null;
  const listeners = {};
  const windowRef = {
    jennyShell: { workspaceDebug: {} },
    addEventListener: (name, fn) => { listeners[name] = fn; },
    removeEventListener: (name) => { delete listeners[name]; },
  };
  const editorHost = {
    focusedPath: 'src/app.py', focusedLanguage: 'python', dirty: false,
    getFocusedPath() { return this.focusedPath; },
    getFocusedLanguageId() { return this.focusedLanguage; },
    isDirty() { return this.dirty; },
  };
  const wiring = createIdeDebugWiring({
    windowRef,
    editorHost,
    isEnabled: () => overrides.enabled !== false,
    saveForLaunch: async () => { if (overrides.switchOnSave) listeners['ide:workspace-root-committed'](); return overrides.saveOk !== false; },
    revealLine: (path, line) => revealed.push([path, line]),
    showPanel: (id) => shown.push(id),
    showError: (message) => toasts.push(message),
    workbench: { listViews: () => views, addView: (id, near) => { added.push([id, near]); views = [...views, id]; return true; } },
    statusBar: { attachDebug: (source) => { statusSource = source; } },
    sessionLib: { createIdeDebugSession: () => session },
    panelLib: { createIdeDebugPanel: () => ({ render: () => {}, dispose: () => {} }), describeDebugError: (e) => `described ${e.code}` },
    editorLib: {
      createIdeDebugEditor: () => ({
        syncOpenFiles: () => editorCalls.push(['sync']),
        handleGlyphClick: (line) => { editorCalls.push(['glyph', line]); return overrides.glyph !== false; },
        toggleAtCursor: () => editorCalls.push(['cursor']),
        dispose: () => editorCalls.push(['dispose']),
      }),
    },
    canDebugPath: (path) => !path.startsWith('outside://'),
    ...overrides.deps,
  });
  t.after(() => wiring.dispose());
  return { wiring, session, editorHost, editorCalls, shown, revealed, toasts, added, getStatusSource: () => statusSource, listeners };
}

function registryOf(wiring) {
  const rows = new Map();
  wiring.registerCommands({ register: (row) => { rows.set(row.id, row); return () => rows.delete(row.id); } });
  return rows;
}

test('F5 starts the open Python file, adds the Debug tab beside Run and shows it', async (t) => {
  const { wiring, session, shown, added } = setup(t);
  const rows = registryOf(wiring);
  assert.deepEqual(rows.get('ide:debug-start').keys, ['f5']);
  await rows.get('ide:debug-start').run();
  assert.deepEqual(session.calls.find(([name]) => name === 'start'), ['start', { path: 'src/app.py', languageId: 'python' }]);
  assert.deepEqual(added, [['debug', 'run']]);
  assert.ok(shown.includes('debug'));
  await wiring.startActiveFile();
  assert.equal(added.length, 1, 'the tab joins once');
});

test('F5 while paused continues; the step keys run only while paused', async (t) => {
  const { wiring, session } = setup(t);
  const rows = registryOf(wiring);
  const ctx = { activeView: 'ide' };
  assert.equal(rows.get('ide:debug-step-over').when(ctx), false);
  session.set({ state: 'paused', paused: { path: 'src/app.py', line: 3 } }, 'paused');
  assert.equal(rows.get('ide:debug-step-over').when(ctx), true);
  assert.equal(rows.get('ide:debug-start').when({ activeView: 'chat' }), false, 'only in the Workspace');
  await rows.get('ide:debug-start').run();
  await rows.get('ide:debug-step-over').run();
  await rows.get('ide:debug-step-into').run();
  await rows.get('ide:debug-step-out').run();
  assert.deepEqual(session.calls.filter(([n]) => ['continue', 'next', 'stepIn', 'stepOut'].includes(n)).map(([n]) => n), ['continue', 'next', 'stepIn', 'stepOut']);
  const keys = Object.fromEntries([...rows.values()].map((row) => [row.id, row.keys]));
  assert.deepEqual(keys['ide:debug-stop'], ['shift+f5']);
  assert.deepEqual(keys['ide:debug-restart'], ['ctrl+shift+f5']);
  assert.deepEqual(keys['ide:debug-step-into'], ['f11']);
  assert.deepEqual(keys['ide:debug-step-out'], ['shift+f11']);
  assert.deepEqual(keys['ide:debug-toggle-breakpoint'], ['f9']);
});

test('C, C++ and Rust files point at a run target; other files and outside files are refused with a reason', async (t) => {
  const { wiring, editorHost, session, toasts } = setup(t);
  editorHost.focusedLanguage = 'cpp';
  assert.equal((await wiring.startActiveFile()).code, 'needs_target');
  editorHost.focusedLanguage = 'markdown';
  assert.equal((await wiring.startActiveFile()).code, 'unsupported_language');
  editorHost.focusedPath = 'outside://x/a.py';
  editorHost.focusedLanguage = 'python';
  assert.equal((await wiring.startActiveFile()).code, 'no_file');
  assert.equal(toasts.length, 3);
  assert.equal(session.calls.some(([n]) => n === 'start'), false);
});

test('C-family files debug the active run target; with none, the target list opens and says why', async (t) => {
  let active = true;
  let opened = 0;
  const targets = { debugActive: async () => (active ? true : false), openPicker: () => { opened += 1; } };
  const { wiring, editorHost, toasts } = setup(t, { deps: { getTargets: () => targets } });
  editorHost.focusedLanguage = 'rust';
  assert.deepEqual(await wiring.startActiveFile(), { ok: true });
  assert.equal(opened, 0);
  active = false;
  assert.equal((await wiring.startActiveFile()).code, 'needs_target');
  assert.equal(opened, 1);
  assert.equal(toasts.length, 1);
  const rows = registryOf(wiring);
  assert.equal(rows.get('ide:debug-active-target').when({ activeView: 'ide' }), true);
});

test('a target starts by id with the open project file for ${file}, never an outside file', async (t) => {
  const { wiring, session, editorHost, shown } = setup(t);
  await wiring.startTarget({ id: 'cargo:Cargo.toml:demo:bin/tool', label: 'run tool' });
  assert.deepEqual(session.calls.find(([n]) => n === 'startTarget'), ['startTarget', { id: 'cargo:Cargo.toml:demo:bin/tool', file: 'src/app.py' }]);
  assert.ok(shown.includes('debug'));
  editorHost.focusedPath = 'outside://x/a.py';
  await wiring.startTarget({ id: 'x' });
  assert.deepEqual(session.calls.filter(([n]) => n === 'startTarget').at(-1), ['startTarget', { id: 'x' }]);
});

test('a dirty file is saved first; a failed save does not start', async (t) => {
  const { wiring, editorHost, session } = setup(t, { saveOk: false });
  editorHost.dirty = true;
  assert.equal((await wiring.startActiveFile()).code, 'not_saved');
  assert.equal(session.calls.some(([n]) => n === 'start'), false);
});

test('a project switch while the file is saved starts nothing in the new project (JB-510)', async (t) => {
  const h = setup(t, { switchOnSave: true });
  h.editorHost.dirty = true;
  assert.deepEqual(await h.wiring.startActiveFile(), { ok: false, code: 'stale' });
  assert.equal(h.session.calls.some(([name]) => name === 'start'), false);
});

test('a stop reveals the paused line once and the status item says where', async (t) => {
  const { session, revealed, getStatusSource } = setup(t);
  assert.equal(getStatusSource().getStatus(), null);
  const paused = { path: 'src/deep/app.py', line: 12, name: 'main' };
  session.set({ state: 'paused', paused }, 'paused');
  session.set({ state: 'paused', paused }, 'state');
  assert.deepEqual(revealed, [['src/deep/app.py', 12]]);
  assert.deepEqual(getStatusSource().getStatus(), { text: 'Paused at app.py:12', title: 'Paused at src/deep/app.py:12 (open the debugger)' });
  session.set({ state: 'running', paused: null }, 'state');
  assert.equal(getStatusSource().getStatus(), null);
  session.set({ state: 'paused', paused: { ...paused } }, 'paused');
  assert.equal(revealed.length, 2, 'a new stop at the same place reveals again');
});

test('a glyph click goes to the editor, and switched off the keys and the click do nothing', (t) => {
  const on = setup(t);
  assert.equal(on.wiring.handleGlyphClick(4), true);
  const off = setup(t, { enabled: false });
  assert.equal(off.wiring.handleGlyphClick(4), false);
  assert.equal(registryOf(off.wiring).get('ide:debug-start').when({ activeView: 'ide' }), false);
  assert.equal(off.getStatusSource().getStatus(), null);
});

test('a project switch resets the session and redraws the gutter; dispose lets go', (t) => {
  const { wiring, session, editorCalls, listeners } = setup(t);
  assert.ok(session.calls.some(([n]) => n === 'begin'));
  listeners['ide:workspace-root-committed']();
  assert.ok(session.calls.some(([n]) => n === 'resetForRoot'));
  assert.ok(editorCalls.some(([n]) => n === 'sync'));
  wiring.dispose();
  assert.equal(listeners['ide:workspace-root-committed'], undefined);
  assert.ok(session.calls.some(([n]) => n === 'dispose'));
});
