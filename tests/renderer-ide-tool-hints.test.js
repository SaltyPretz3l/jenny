'use strict';
// new-test-file: new surface, the one wording table for the tools Jenny looks for (renderer-ide-tool-hints.js).

const { test } = require('node:test');
const assert = require('node:assert/strict');

const hints = require('../renderer/features/renderer-ide-tool-hints');

const IDS = ['pyright', 'debugpy', 'docker', 'devcontainer', 'node', 'clangd', 'rust-analyzer', 'typescript', 'lldb-dap', 'gdb', 'cmake', 'ninja', 'compiler', 'helper'];
const PLATFORMS = ['win32', 'darwin', 'linux'];

test('every id has a hint on every platform, with a name, a what line and a string note and command', () => {
  assert.deepEqual([...hints.TOOL_IDS], IDS);
  for (const platform of PLATFORMS) {
    for (const id of IDS) {
      const hint = hints.toolHint(id, platform);
      assert.ok(hint, `${id} on ${platform}`);
      assert.ok(hint.name && hint.what, `${id} on ${platform} has a name and a what line`);
      assert.equal(typeof hint.note, 'string');
      assert.equal(typeof hint.command, 'string');
    }
  }
  assert.equal(hints.toolHint('nothing', 'win32'), null);
});

test('gdb and the helper never have a command', () => {
  for (const platform of PLATFORMS) {
    assert.equal(hints.toolHint('gdb', platform).command, '');
    assert.equal(hints.toolHint('helper', platform).command, '');
  }
  assert.equal(hints.toolHint('helper', 'win32').note, 'It ships with Jenny. Reinstall Jenny to put it back.');
  assert.equal(hints.toolHint('gdb', 'win32').note, 'Install gdb 14 or later with your toolchain (MSYS2 or WSL), or use lldb-dap.');
});

test('Windows names, what lines, notes and commands follow the design table', () => {
  const table = {
    pyright: ['pyright', 'Python errors, hover and go to definition', '', 'npm install -g pyright'],
    debugpy: ['debugpy', 'Python debugging', 'Install it into this project’s Python.', 'python -m pip install debugpy'],
    docker: ['Docker', 'runs dev containers', 'Start Docker Desktop after installing it.', 'winget install Docker.DockerDesktop'],
    devcontainer: ['Dev container tool', 'opens a project in its dev container', '', 'npm install -g @devcontainers/cli'],
    node: ['Node.js', 'runs pyright, the TypeScript server and the dev container tool', '', 'winget install OpenJS.NodeJS.LTS'],
    clangd: ['clangd', 'C and C++ errors, hover and go to definition', 'LLVM includes clangd and lldb-dap.', 'winget install LLVM.LLVM'],
    'rust-analyzer': ['rust-analyzer', 'Rust errors, hover and go to definition', '', 'rustup component add rust-analyzer'],
    typescript: ['TypeScript server', 'full TypeScript checking (the built-in checker works without it)', 'Run it in the project folder.', 'npm install -D typescript'],
    'lldb-dap': ['lldb-dap', 'C, C++ and Rust debugging', '', 'winget install LLVM.LLVM'],
    cmake: ['CMake', 'finds and builds CMake targets', '', 'winget install Kitware.CMake'],
    ninja: ['Ninja', 'a faster build for CMake projects (optional)', '', 'winget install Ninja-build.Ninja'],
    compiler: ['Visual Studio build tools', 'the C and C++ compiler on Windows', '', 'winget install Microsoft.VisualStudio.2022.BuildTools'],
    helper: ['Jenny\'s toolchain helper', 'starts language servers, debuggers and containers', 'It ships with Jenny. Reinstall Jenny to put it back.', ''],
  };
  for (const [id, [name, what, note, command]] of Object.entries(table)) {
    const hint = hints.toolHint(id, 'win32');
    assert.equal(hint.name.replace('’', '\''), name, id);
    assert.equal(hint.what, what, id);
    assert.equal(hint.note.replace('’', '\''), note.replace('’', '\''), id);
    assert.equal(hint.command, command, id);
  }
});

test('macOS commands use brew and xcode-select; Linux has none for the system tools and says why in the note', () => {
  const mac = (id) => hints.toolHint(id, 'darwin').command;
  assert.equal(mac('node'), 'brew install node');
  assert.equal(mac('clangd'), 'brew install llvm');
  assert.equal(mac('lldb-dap'), 'brew install llvm');
  assert.equal(mac('cmake'), 'brew install cmake');
  assert.equal(mac('ninja'), 'brew install ninja');
  assert.equal(mac('docker'), 'brew install --cask docker');
  assert.equal(mac('compiler'), 'xcode-select --install');
  assert.equal(hints.toolHint('compiler', 'darwin').name, 'C and C++ compiler');
  assert.equal(hints.toolHint('compiler', 'linux').name, 'C and C++ compiler');
  for (const id of ['docker', 'node', 'clangd', 'lldb-dap', 'cmake', 'ninja', 'compiler']) {
    const hint = hints.toolHint(id, 'linux');
    assert.equal(hint.command, '', id);
    assert.equal(hint.note, 'Install it with your system\'s package manager.', id);
  }
  // npm, pip and rustup commands are the same everywhere.
  for (const platform of PLATFORMS) {
    assert.equal(hints.toolHint('pyright', platform).command, 'npm install -g pyright');
    assert.equal(hints.toolHint('debugpy', platform).command, 'python -m pip install debugpy');
    assert.equal(hints.toolHint('devcontainer', platform).command, 'npm install -g @devcontainers/cli');
    assert.equal(hints.toolHint('typescript', platform).command, 'npm install -D typescript');
    assert.equal(hints.toolHint('rust-analyzer', platform).command, 'rustup component add rust-analyzer');
  }
});

test('the platform name is normalised and read from the shell, then the navigator', () => {
  assert.equal(hints.normalizePlatform('win32'), 'win32');
  assert.equal(hints.normalizePlatform('Win32'), 'win32');
  assert.equal(hints.normalizePlatform('MacIntel'), 'darwin');
  assert.equal(hints.normalizePlatform('darwin'), 'darwin');
  assert.equal(hints.normalizePlatform('Linux x86_64'), 'linux');
  assert.equal(hints.detectPlatform({ jennyShell: { platform: 'darwin' }, navigator: { platform: 'Win32' } }), 'darwin');
  assert.equal(hints.detectPlatform({ navigator: { platform: 'Win32' } }), 'win32');
  assert.equal(hints.detectPlatform({ navigator: { platform: '', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X)' } }), 'darwin');
  assert.equal(hints.detectPlatform({ navigator: { platform: '', userAgent: '' } }), 'linux');
});
