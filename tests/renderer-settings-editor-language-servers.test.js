'use strict';
// new-test-file: the Language servers rows (row 224 C2) are a new surface, and renderer-settings-editor-section.test.js is at its 600-line budget.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const editorSection = require('../renderer/shell/renderer-settings-editor-section');
const languageServers = require('../renderer/shell/renderer-settings-editor-language-servers');
const ideState = require('../renderer/features/renderer-ide-state');
const { withGlobalsAsync, makeContainer, flush, listen } = require('./helpers/settings-editor-section-harness');

const ROW = (id) => `[data-settings-field="editorLspProgram${id}Field"]`;
const BROWSE = (language) => `[data-action="lsp-program-browse"][data-language="${language}"]`;
const CLEAR = (language) => `[data-action="lsp-program-clear"][data-language="${language}"]`;
const KEYS = { cpp: 'lspProgramCpp', python: 'lspProgramPython', typescript: 'lspProgramTypescript', rust: 'lspProgramRust' };
const IDS = { cpp: 'Cpp', python: 'Python', typescript: 'Typescript', rust: 'Rust' };

function language(name, extra) {
  return { language: name, state: 'stopped', reason: '', found: false, code: 'not_found', label: '', version: '', source: '', pullsDiagnostics: false, ...extra };
}
function described(languages, extra) {
  return { ok: true, enabled: true, trusted: true, languages, ...extra };
}

// Binds the section over fakes: the preference IPC, the file picker and the workspaceLsp bridge.
async function setup({ describe, chooser, saved, noLsp } = {}) {
  const { dom, container } = makeContainer();
  globalThis.window = dom.window;
  const patches = [];
  const programChanged = [];
  let describeCalls = 0;
  const workspaceIde = {
    async getState() { return {}; },
    async updateSettings(patch) { patches.push(patch); return { updated: true, ...patch }; },
  };
  if (chooser) workspaceIde.chooseLanguageServerProgram = chooser;
  dom.window.jennyShell = { workspaceIde };
  if (!noLsp) {
    dom.window.jennyShell.workspaceLsp = {
      async describe() { describeCalls += 1; if (typeof describe === 'function') return describe(); return describe || { ok: false, code: 'no_root' }; },
      async programChanged(arg) { programChanged.push(arg); return { ok: true }; },
    };
  }
  const state = { ui: { ide: Object.assign(ideState.createIdeUiState(), saved || {}) } };
  const render = () => editorSection.renderEditorSection({ container, ide: state.ui.ide });
  render();
  editorSection.bindEditorSection({ container, state, renderSettings: render, registerListener: listen });
  await flush();
  return { container, state, patches, programChanged, describeCalls: () => describeCalls };
}
const help = (container, name) => container.querySelector(ROW(IDS[name]) + ' .settings-field-help').textContent;
const rowError = (container, name) => container.querySelector(ROW(IDS[name]) + ' .settings-field-error');

test('each help line says what the open project finds', async () => {
  await withGlobalsAsync(async () => {
    const { container } = await setup({ describe: described([
      language('cpp', { found: true, code: '', label: 'clangd', version: '23.1.0', source: 'path' }),
      language('python', { found: true, code: '', label: 'pyright', version: '1.1.414', source: 'project' }),
      language('typescript', { found: true, code: '', label: 'TypeScript 7.0.2', version: '7.0.2', source: 'project' }),
      language('rust', { found: true, code: '', label: 'rust-analyzer', source: 'path' }),
    ]) });
    assert.equal(help(container, 'cpp'), 'Found on PATH: clangd 23.1.0.');
    assert.equal(help(container, 'python'), 'In this project: pyright, version 1.1.414.');
    assert.equal(help(container, 'typescript'), 'In this project: TypeScript 7.0.2, which has its own server.');
    assert.equal(help(container, 'rust'), 'Found on PATH: rust-analyzer.');
  });
});

test('a path the owner set reads as picked, whatever the project finds', async () => {
  await withGlobalsAsync(async () => {
    const { container } = await setup({ saved: { lspProgramRust: 'C:\\tools\\rust-analyzer\\rust-analyzer.exe' }, describe: described([
      language('rust', { found: true, code: '', label: 'rust-analyzer.exe', source: 'custom' }),
    ]) });
    const row = container.querySelector(ROW('Rust'));
    assert.equal(row.querySelector('input[readonly]').value, 'C:\\tools\\rust-analyzer\\rust-analyzer.exe');
    assert.equal(help(container, 'rust'), 'You picked this program.');
    assert.equal(row.querySelector(CLEAR('rust')).textContent, 'Clear');
    assert.equal(container.querySelector(ROW('Cpp') + ' ' + CLEAR('cpp')), null);
  });
});

test('a language with no server shows its install hint, and a missing Node.js says so', async () => {
  await withGlobalsAsync(async () => {
    const { container } = await setup({ describe: described([
      language('cpp'), language('python', { code: 'not_found' }), language('typescript', { code: 'bad_override' }), language('rust'),
    ]) });
    assert.equal(help(container, 'cpp'), 'Not found. Install LLVM (it includes clangd), or pick clangd.exe.');
    assert.equal(help(container, 'python'), 'Not found. Install pyright (npm install -g pyright, or pip install pyright), or pick it.');
    assert.equal(help(container, 'typescript'), 'Not found. Add typescript to the project (npm install -D typescript), or pick a server.');
    assert.equal(help(container, 'rust'), 'Not found. Run rustup component add rust-analyzer, or pick it.');

    const node = await setup({ describe: described([language('python', { code: 'node_not_found', label: 'pyright' })]) });
    assert.equal(help(node.container, 'python'), 'pyright was found but Node.js was not. Install Node.js or pick a program.');
  });
});

test('with no project, a failed describe or no bridge the rows ask to open a project', async () => {
  await withGlobalsAsync(async () => {
    for (const options of [{ describe: { ok: false, code: 'no_root' } }, { describe: () => { throw new Error('boom'); } }, { noLsp: true }]) {
      const { container } = await setup(options);
      for (const name of Object.keys(IDS)) assert.equal(help(container, name), 'Open a project to see what is found.');
    }
  });
});

test('server text is escaped, and describe is asked once per render burst', async () => {
  await withGlobalsAsync(async () => {
    const hostile = '<img src=x onerror=alert(1)>';
    const view = await setup({ describe: described([language('cpp', { found: true, code: '', label: hostile, source: 'path' })]) });
    assert.equal(view.container.querySelector('img'), null, 'no element came out of the label');
    assert.equal(help(view.container, 'cpp'), 'Found on PATH: ' + hostile + '.');
    editorSection.renderEditorSection({ container: view.container, ide: view.state.ui.ide });
    editorSection.renderEditorSection({ container: view.container, ide: view.state.ui.ide });
    assert.equal(view.describeCalls(), 1, 'a repaint reuses the answer');
  });
});

test('when language tools are off every row stays, greyed out, with the reason', async () => {
  await withGlobalsAsync(async () => {
    const { container } = await setup({ saved: { lspProgramPython: 'C:\\tools\\pyright.exe' }, describe: described([language('cpp', { code: 'disabled' })], { enabled: false }) });
    for (const name of Object.keys(IDS)) {
      assert.equal(help(container, name), 'Language tools are turned off.');
      assert.equal(container.querySelector(BROWSE(name)).disabled, true);
    }
    assert.equal(container.querySelector(CLEAR('python')).disabled, true);
  });
});

test('Browse saves the picked path, tells the servers and reads the project again', async () => {
  await withGlobalsAsync(async () => {
    let found = false;
    const view = await setup({
      chooser: async () => ({ ok: true, picked: true, path: 'D:\\llvm\\bin\\clangd.exe' }),
      describe: () => described([language('cpp', found ? { found: true, code: '', label: 'clangd.exe', source: 'custom' } : {})]),
    });
    assert.equal(help(view.container, 'cpp'), 'Not found. Install LLVM (it includes clangd), or pick clangd.exe.');
    found = true;
    view.container.querySelector(BROWSE('cpp')).click();
    await flush();
    await flush();
    assert.deepEqual(view.patches, [{ lspProgramCpp: 'D:\\llvm\\bin\\clangd.exe' }]);
    assert.equal(view.state.ui.ide.lspProgramCpp, 'D:\\llvm\\bin\\clangd.exe');
    assert.deepEqual(view.programChanged, [{ language: 'cpp' }]);
    assert.equal(view.container.querySelector(ROW('Cpp') + ' input[readonly]').value, 'D:\\llvm\\bin\\clangd.exe');
    assert.equal(help(view.container, 'cpp'), 'You picked this program.');
    assert.equal(view.describeCalls(), 2, 'the saved path made the section ask again');
  });
});

test('a cancelled pick changes nothing', async () => {
  await withGlobalsAsync(async () => {
    const view = await setup({ chooser: async () => ({ ok: true, picked: false }) });
    view.container.querySelector(BROWSE('python')).click();
    await flush();
    assert.deepEqual(view.patches, []);
    assert.deepEqual(view.programChanged, []);
    assert.equal(rowError(view.container, 'python').hidden, true);
  });
});

test('each refusal from the picker says why, and saves nothing', async () => {
  await withGlobalsAsync(async () => {
    const cases = [
      [async () => ({ ok: false, picked: false, reason: 'launcher' }), 'Pick the program itself, not a .cmd or .bat launcher.'],
      [async () => ({ ok: true, picked: true, path: 'C:\\tools\\pyright.cmd' }), 'Pick the program itself, not a .cmd or .bat launcher.'],
      [async () => ({ ok: false, picked: false, reason: 'network_path' }), 'Pick a program on this PC, not a network share.'],
      [async () => ({ ok: true, picked: true, path: '\\\\server\\share\\clangd.exe' }), 'Pick a program on this PC, not a network share.'],
      [async () => ({ ok: false, picked: false, reason: 'unavailable' }), 'The file picker is not available.'],
      [async () => { throw new Error('boom'); }, 'The file picker is not available.'],
      [async () => null, 'The file picker is not available.'],
      [undefined, 'The file picker is not available.'],
    ];
    for (const [chooser, message] of cases) {
      const view = await setup({ chooser });
      view.container.querySelector(BROWSE('typescript')).click();
      await flush();
      assert.equal(rowError(view.container, 'typescript').hidden, false);
      assert.equal(rowError(view.container, 'typescript').textContent, message);
      assert.deepEqual(view.patches, []);
      assert.deepEqual(view.programChanged, []);
    }
  });
});

test('a refusal note survives a repaint and the next pick clears it', async () => {
  await withGlobalsAsync(async () => {
    let answer = { ok: false, picked: false, reason: 'launcher' };
    const view = await setup({ chooser: async () => answer });
    view.container.querySelector(BROWSE('rust')).click();
    await flush();
    editorSection.renderEditorSection({ container: view.container, ide: view.state.ui.ide });
    assert.match(rowError(view.container, 'rust').textContent, /not a \.cmd or \.bat launcher/);
    answer = { ok: true, picked: false };
    view.container.querySelector(BROWSE('rust')).click();
    await flush();
    assert.equal(rowError(view.container, 'rust').hidden, true);
  });
});

test('Clear saves an empty path and tells the servers', async () => {
  await withGlobalsAsync(async () => {
    const view = await setup({ saved: { lspProgramPython: 'C:\\tools\\pyright.exe' }, describe: described([language('python')]) });
    view.container.querySelector(CLEAR('python')).click();
    await flush();
    await flush();
    assert.deepEqual(view.patches, [{ lspProgramPython: '' }]);
    assert.equal(view.state.ui.ide.lspProgramPython, '');
    assert.deepEqual(view.programChanged, [{ language: 'python' }]);
    assert.equal(view.container.querySelector(ROW('Python') + ' input[readonly]').value, 'Find automatically');
    assert.equal(view.container.querySelector(CLEAR('python')), null);
  });
});

test('a refused save leaves the path alone and does not tell the servers', async () => {
  await withGlobalsAsync(async () => {
    const view = await setup({ chooser: async () => ({ ok: true, picked: true, path: 'D:\\llvm\\bin\\clangd.exe' }) });
    view.container.ownerDocument.defaultView.jennyShell.workspaceIde.updateSettings = async () => ({ updated: false, code: 'config_write_blocked' });
    view.container.querySelector(BROWSE('cpp')).click();
    await flush();
    await flush();
    assert.ok(!view.state.ui.ide.lspProgramCpp, 'the path was not stored');
    assert.deepEqual(view.programChanged, []);
  });
});

test('a stored program that is not an absolute local path reads as automatic', async () => {
  await withGlobalsAsync(async () => {
    const { dom, container } = makeContainer();
    globalThis.window = dom.window;
    const ide = Object.assign(ideState.createIdeUiState(), { lspProgramCpp: 'clangd', lspProgramPython: 'C:\\x\\pyright.cmd', lspProgramRust: '\\\\host\\share\\ra.exe', lspProgramTypescript: '/usr/bin/tsserver' });
    editorSection.renderEditorSection({ container, ide });
    const shown = (name) => container.querySelector(ROW(IDS[name]) + ' input[readonly]').value;
    assert.deepEqual(Object.keys(KEYS).map(shown), ['Find automatically', 'Find automatically', '/usr/bin/tsserver', 'Find automatically']);
  });
});

test('the program check keeps an absolute local path and drops launchers and relative names', () => {
  const keep = languageServers.lspProgramValue;
  assert.equal(keep('  C:\\llvm\\bin\\clangd.exe '), 'C:\\llvm\\bin\\clangd.exe');
  assert.equal(keep('/usr/bin/clangd'), '/usr/bin/clangd');
  assert.deepEqual(['clangd', 'C:\\x\\pyright.CMD', 'C:\\x\\a.bat', '\\\\host\\share\\ra.exe', '//host/x', 'C:\\a\u0001b.exe', '', null, 7].map(keep), ['', '', '', '', '', '', '', '', '']);
  assert.equal(keep('C:\\' + 'a'.repeat(1030)), '');
  assert.deepEqual(languageServers.LSP_ROWS.map((row) => row.key), Object.values(KEYS));
});

