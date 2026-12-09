'use strict';
// new-test-file: row 224 C6, the debugger program rows in Settings (a new surface)

const { test } = require('node:test');
const assert = require('node:assert/strict');

const editorSection = require('../renderer/shell/renderer-settings-editor-section');
const debugAdapters = require('../renderer/shell/renderer-settings-editor-debug-adapters');
const ideState = require('../renderer/features/renderer-ide-state');
const { withGlobalsAsync, makeContainer, flush, listen } = require('./helpers/settings-editor-section-harness');

const ROW = (id) => `[data-settings-field="editorDebugAdapter${id}Field"]`;
const BROWSE = (kind) => `[data-action="debug-adapter-browse"][data-kind="${kind}"]`;
const CLEAR = (kind) => `[data-action="debug-adapter-clear"][data-kind="${kind}"]`;
const KEYS = { python: 'debugAdapterPython', lldb: 'debugAdapterLldb', gdb: 'debugAdapterGdb' };
const IDS = { python: 'Python', lldb: 'Lldb', gdb: 'Gdb' };
const STATIC = {
  python: 'The Python that runs debugpy (python -m debugpy.adapter).',
  lldb: 'Debugs C, C++ and Rust (LLVM).',
  gdb: 'Debugs C, C++ and Rust (gdb 14 or later).',
};

function adapter(kind, extra) {
  return { found: false, kind, label: '', source: '', code: 'not_found', hint: '', ...extra };
}
function described(found, extra) {
  return { ok: true, enabled: true, trusted: true, adapter: found, ...extra };
}

// Binds the section over fakes: the preference IPC, the file picker and the workspaceDebug bridge.
// describe(kind) answers per kind (a function), one answer for all (an object), or no project.
async function setup({ describe, chooser, saved, noDebug } = {}) {
  const { dom, container } = makeContainer();
  globalThis.window = dom.window;
  const patches = [];
  const asked = [];
  const workspaceIde = {
    async getState() { return {}; },
    async updateSettings(patch) { patches.push(patch); return { updated: true, ...patch }; },
  };
  if (chooser) workspaceIde.chooseLanguageServerProgram = chooser;
  dom.window.jennyShell = { workspaceIde };
  if (!noDebug) {
    dom.window.jennyShell.workspaceDebug = {
      async describe(arg) {
        asked.push(arg.kind);
        if (typeof describe === 'function') return describe(arg.kind);
        return describe || { ok: false, code: 'no_root' };
      },
    };
  }
  const state = { ui: { ide: Object.assign(ideState.createIdeUiState(), saved || {}) } };
  const render = () => editorSection.renderEditorSection({ container, ide: state.ui.ide });
  render();
  editorSection.bindEditorSection({ container, state, renderSettings: render, registerListener: listen });
  await flush();
  return { container, state, patches, asked, askedCount: (kind) => asked.filter((item) => item === kind).length };
}
const help = (container, kind) => container.querySelector(ROW(IDS[kind]) + ' .settings-field-help').textContent;
const rowError = (container, kind) => container.querySelector(ROW(IDS[kind]) + ' .settings-field-error');
const shown = (container, kind) => container.querySelector(ROW(IDS[kind]) + ' input[readonly]').value;

test('the Debuggers group follows Language servers with one row per adapter, none set', async () => {
  await withGlobalsAsync(async () => {
    const { container } = await setup({ noDebug: true });
    const groups = [...container.querySelectorAll('[data-editor-group]')].map((node) => node.getAttribute('data-editor-group'));
    assert.equal(groups[groups.indexOf('language-servers') + 1], 'debug-adapters');
    assert.equal(container.querySelector('[data-editor-group="debug-adapters"] h4').textContent, 'Debuggers');
    assert.deepEqual(Object.keys(IDS).map((kind) => container.querySelector(ROW(IDS[kind]) + ' label').textContent), ['Python for debugging', 'lldb-dap', 'gdb']);
    for (const kind of Object.keys(IDS)) {
      assert.equal(shown(container, kind), 'Find automatically');
      assert.equal(container.querySelector(BROWSE(kind)).textContent, 'Browse…');
      assert.equal(container.querySelector(CLEAR(kind)), null);
    }
  });
});

test('a program the owner set shows with a Clear button on its row only', async () => {
  await withGlobalsAsync(async () => {
    const { container } = await setup({ saved: { debugAdapterLldb: 'C:\\llvm\\bin\\lldb-dap.exe' }, noDebug: true });
    assert.equal(shown(container, 'lldb'), 'C:\\llvm\\bin\\lldb-dap.exe');
    assert.equal(container.querySelector(CLEAR('lldb')).textContent, 'Clear');
    assert.equal(container.querySelector(CLEAR('python')), null);
    assert.equal(container.querySelector(CLEAR('gdb')), null);
  });
});

test('Browse saves the picked path through the coordinator and asks the adapter again', async () => {
  await withGlobalsAsync(async () => {
    let found = false;
    const view = await setup({
      chooser: async () => ({ ok: true, picked: true, path: '/usr/bin/gdb' }),
      describe: (kind) => described(adapter(kind, found ? { found: true, code: '', label: 'gdb', source: 'custom' } : { hint: 'install_gdb' })),
    });
    assert.equal(help(view.container, 'gdb'), 'Not found. Install gdb 14 or later.');
    found = true;
    view.container.querySelector(BROWSE('gdb')).click();
    await flush();
    await flush();
    assert.deepEqual(view.patches, [{ debugAdapterGdb: '/usr/bin/gdb' }]);
    assert.equal(view.state.ui.ide.debugAdapterGdb, '/usr/bin/gdb');
    assert.equal(shown(view.container, 'gdb'), '/usr/bin/gdb');
    assert.equal(help(view.container, 'gdb'), 'Using the program you picked.');
    assert.equal(view.askedCount('gdb'), 2, 'the saved path dropped the cached answer');
    assert.equal(view.askedCount('python'), 1, 'the other rows kept theirs');
  });
});

test('Clear saves an empty path', async () => {
  await withGlobalsAsync(async () => {
    const view = await setup({ saved: { debugAdapterPython: 'C:\\py\\python.exe' }, describe: (kind) => described(adapter(kind)) });
    view.container.querySelector(CLEAR('python')).click();
    await flush();
    await flush();
    assert.deepEqual(view.patches, [{ debugAdapterPython: '' }]);
    assert.equal(view.state.ui.ide.debugAdapterPython, '');
    assert.equal(shown(view.container, 'python'), 'Find automatically');
    assert.equal(view.container.querySelector(CLEAR('python')), null);
  });
});

test('a cancelled pick changes nothing', async () => {
  await withGlobalsAsync(async () => {
    const view = await setup({ chooser: async () => ({ ok: true, picked: false }) });
    view.container.querySelector(BROWSE('python')).click();
    await flush();
    assert.deepEqual(view.patches, []);
    assert.equal(rowError(view.container, 'python').hidden, true);
  });
});

test('each refusal from the picker says why, and saves nothing', async () => {
  await withGlobalsAsync(async () => {
    const cases = [
      [async () => ({ ok: false, picked: false, reason: 'launcher' }), 'Pick the program itself, not a .cmd or .bat launcher.'],
      [async () => ({ ok: true, picked: true, path: 'C:\\py\\python.bat' }), 'Pick the program itself, not a .cmd or .bat launcher.'],
      [async () => ({ ok: false, picked: false, reason: 'network_path' }), 'Pick a program on this PC, not a network share.'],
      [async () => ({ ok: true, picked: true, path: '\\\\server\\share\\lldb-dap.exe' }), 'Pick a program on this PC, not a network share.'],
      [async () => ({ ok: false, picked: false, reason: 'unavailable' }), 'The file picker is not available.'],
      [async () => { throw new Error('boom'); }, 'The file picker is not available.'],
      [async () => null, 'The file picker is not available.'],
      [undefined, 'The file picker is not available.'],
    ];
    for (const [chooser, message] of cases) {
      const view = await setup({ chooser });
      view.container.querySelector(BROWSE('lldb')).click();
      await flush();
      assert.equal(rowError(view.container, 'lldb').hidden, false);
      assert.equal(rowError(view.container, 'lldb').textContent, message);
      assert.deepEqual(view.patches, []);
    }
  });
});

test('a refusal note survives a repaint and the next pick clears it', async () => {
  await withGlobalsAsync(async () => {
    let answer = { ok: false, picked: false, reason: 'launcher' };
    const view = await setup({ chooser: async () => answer });
    view.container.querySelector(BROWSE('gdb')).click();
    await flush();
    editorSection.renderEditorSection({ container: view.container, ide: view.state.ui.ide });
    assert.match(rowError(view.container, 'gdb').textContent, /not a \.cmd or \.bat launcher/);
    answer = { ok: true, picked: false };
    view.container.querySelector(BROWSE('gdb')).click();
    await flush();
    assert.equal(rowError(view.container, 'gdb').hidden, true);
  });
});

test('a refused save leaves the path alone', async () => {
  await withGlobalsAsync(async () => {
    const view = await setup({ chooser: async () => ({ ok: true, picked: true, path: 'D:\\llvm\\bin\\lldb-dap.exe' }) });
    view.container.ownerDocument.defaultView.jennyShell.workspaceIde.updateSettings = async () => ({ updated: false, code: 'config_write_blocked' });
    view.container.querySelector(BROWSE('lldb')).click();
    await flush();
    await flush();
    assert.ok(!view.state.ui.ide.debugAdapterLldb, 'the path was not stored');
  });
});

test('a stored program that is not an absolute local path reads as automatic', async () => {
  await withGlobalsAsync(async () => {
    const { dom, container } = makeContainer();
    globalThis.window = dom.window;
    const ide = Object.assign(ideState.createIdeUiState(), { debugAdapterPython: 'python', debugAdapterLldb: 'C:\\x\\lldb-dap.cmd', debugAdapterGdb: '/usr/bin/gdb' });
    editorSection.renderEditorSection({ container, ide });
    assert.deepEqual(Object.keys(KEYS).map((kind) => shown(container, kind)), ['Find automatically', 'Find automatically', '/usr/bin/gdb']);
  });
});

test('the program check keeps an absolute local path and drops launchers, relative names and control characters', () => {
  const keep = debugAdapters.debugAdapterValue;
  assert.equal(keep('  C:\\Python\\python.exe '), 'C:\\Python\\python.exe');
  assert.equal(keep('/usr/bin/gdb'), '/usr/bin/gdb');
  assert.deepEqual(['gdb', 'C:\\x\\python.CMD', 'C:\\x\\a.bat', 'tools\\gdb.exe', '\\\\host\\share\\gdb.exe', '//host/x', 'C:\\a\u0001b.exe', '', null, 7].map(keep),
    ['', '', '', '', '', '', '', '', '', '']);
  assert.equal(keep('C:\\' + 'a'.repeat(1030)), '');
  assert.deepEqual(debugAdapters.DEBUG_ROWS.map((row) => row.key), Object.values(KEYS));
});

test('each help line says what the open project finds', async () => {
  await withGlobalsAsync(async () => {
    const { container } = await setup({ describe: (kind) => described({
      python: adapter('python', { found: true, code: '', label: 'python', source: 'path' }),
      lldb: adapter('lldb', { found: true, code: '', label: 'lldb-dap', source: 'path' }),
      gdb: adapter('gdb', { found: true, code: '', label: 'gdb 15.1', source: 'custom' }),
    }[kind]) });
    assert.equal(help(container, 'python'), 'Found on PATH: python.');
    assert.equal(help(container, 'lldb'), 'Found on PATH: lldb-dap.');
    assert.equal(help(container, 'gdb'), 'Using the program you picked.');
  });
});

test('a missing adapter shows its install hint, and an unusable pick says why', async () => {
  await withGlobalsAsync(async () => {
    const { container } = await setup({ describe: (kind) => described({
      python: adapter('python', { hint: 'install_debugpy' }),
      lldb: adapter('lldb', { hint: 'install_lldb_dap' }),
      gdb: adapter('gdb', { hint: 'install_gdb' }),
    }[kind]) });
    assert.equal(help(container, 'python'), 'Not found. Install debugpy: python -m pip install debugpy');
    assert.equal(help(container, 'lldb'), 'Not found. Install LLVM (it includes lldb-dap).');
    assert.equal(help(container, 'gdb'), 'Not found. Install gdb 14 or later.');

    const odd = await setup({ describe: (kind) => described({
      python: adapter('python', { code: 'unsupported_program' }),
      lldb: adapter('lldb', { code: 'bad_override' }),
      gdb: adapter('gdb', { code: 'something_else' }),
    }[kind]) });
    assert.equal(help(odd.container, 'python'), 'That program cannot be used (.cmd and .bat files are not supported).');
    assert.equal(help(odd.container, 'lldb'), 'Not found.');
    assert.equal(help(odd.container, 'gdb'), 'Not found.');
  });
});

test('with no project the rows ask to open one', async () => {
  await withGlobalsAsync(async () => {
    const { container } = await setup({ describe: { ok: false, code: 'no_root' } });
    for (const kind of Object.keys(IDS)) assert.equal(help(container, kind), 'Open a project to see which program is found.');
  });
});

test('a failed describe, another error or a missing bridge leaves the plain help', async () => {
  await withGlobalsAsync(async () => {
    for (const options of [{ describe: () => { throw new Error('boom'); } }, { describe: { ok: false, code: 'bridge_down' } }, { noDebug: true }]) {
      const { container } = await setup(options);
      for (const kind of Object.keys(IDS)) assert.equal(help(container, kind), STATIC[kind]);
    }
  });
});

test('when debugging is off every row stays, greyed out, with the reason', async () => {
  await withGlobalsAsync(async () => {
    const { container } = await setup({ saved: { debugAdapterPython: 'C:\\py\\python.exe' }, describe: (kind) => described(adapter(kind), { enabled: false }) });
    for (const kind of Object.keys(IDS)) {
      assert.equal(help(container, kind), 'Debugging is turned off.');
      assert.equal(container.querySelector(BROWSE(kind)).disabled, true);
    }
    assert.equal(container.querySelector(CLEAR('python')).disabled, true);
  });
});

test('adapter text is escaped', async () => {
  await withGlobalsAsync(async () => {
    const hostile = '<img src=x onerror=alert(1)>';
    const { container } = await setup({ describe: (kind) => described(adapter(kind, { found: true, code: '', label: hostile, source: 'path' })) });
    assert.equal(container.querySelector('img'), null, 'no element came out of the label');
    assert.equal(help(container, 'lldb'), 'Found on PATH: ' + hostile + '.');
  });
});

test('describe is asked once per kind within five seconds, then again', async () => {
  await withGlobalsAsync(async () => {
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      const view = await setup({ describe: (kind) => described(adapter(kind)) });
      editorSection.renderEditorSection({ container: view.container, ide: view.state.ui.ide });
      editorSection.renderEditorSection({ container: view.container, ide: view.state.ui.ide });
      await flush();
      assert.deepEqual(['python', 'lldb', 'gdb'].map(view.askedCount), [1, 1, 1], 'repaints reuse the answers');
      now += 4000;
      editorSection.renderEditorSection({ container: view.container, ide: view.state.ui.ide });
      await flush();
      assert.deepEqual(['python', 'lldb', 'gdb'].map(view.askedCount), [1, 1, 1]);
      now += 1500;
      editorSection.renderEditorSection({ container: view.container, ide: view.state.ui.ide });
      await flush();
      assert.deepEqual(['python', 'lldb', 'gdb'].map(view.askedCount), [2, 2, 2], 'the cache expired');
    } finally {
      Date.now = realNow;
    }
  });
});

test('a repaint while a request is in flight does not ask again', async () => {
  await withGlobalsAsync(async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const view = await setup({ describe: async (kind) => { await gate; return described(adapter(kind)); } });
    editorSection.renderEditorSection({ container: view.container, ide: view.state.ui.ide });
    editorSection.renderEditorSection({ container: view.container, ide: view.state.ui.ide });
    release();
    await flush();
    await flush();
    assert.deepEqual(['python', 'lldb', 'gdb'].map(view.askedCount), [1, 1, 1]);
    assert.equal(help(view.container, 'python'), 'Not found.');
  });
});
