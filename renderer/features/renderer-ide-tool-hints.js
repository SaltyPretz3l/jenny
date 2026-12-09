/* renderer/features/renderer-ide-tool-hints.js
 *
 * The one wording table for the tools the Workspace IDE looks for: language servers,
 * debuggers, build tools, Docker, Node.js and Jenny's own helper. toolHint(id, platform)
 * gives the name, what the tool is for, a note, and the one command that installs it on
 * that platform. Names, what lines and notes go through jt() (translated); a command is
 * plain text and never translated. Jenny never runs a command from here: the owner copies
 * it into a terminal. Detection lives in main; this file only words what main found. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeToolHints = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  const TOOL_IDS = Object.freeze(['pyright', 'debugpy', 'docker', 'devcontainer', 'node', 'clangd', 'rust-analyzer', 'typescript', 'lldb-dap', 'gdb', 'cmake', 'ninja', 'compiler', 'helper']);

  // 'win32', 'darwin' or 'linux' (anything else reads as linux) from a platform or user-agent string.
  function normalizePlatform(value) {
    const text = String(value || '');
    if (/darwin|mac/i.test(text)) return 'darwin';
    if (/win/i.test(text)) return 'win32';
    return 'linux';
  }

  // The shell's own platform when it gives one, else the navigator's.
  function detectPlatform(scope) {
    const ref = scope || (typeof window !== 'undefined' ? window : globalThis);
    const shell = ref && ref.jennyShell;
    if (shell && typeof shell.platform === 'string' && shell.platform) return normalizePlatform(shell.platform);
    const nav = (ref && ref.navigator) || (typeof navigator !== 'undefined' ? navigator : null);
    return normalizePlatform((nav && (nav.platform || nav.userAgent)) || '');
  }

  const PACKAGE_MANAGER_NOTE = () => jt('ide.setup.tool.packageManager.note', 'Install it with your system\'s package manager.');

  // Commands by platform. A missing key means "no single command here".
  const COMMANDS = Object.freeze({
    pyright: { all: 'npm install -g pyright' },
    debugpy: { all: 'python -m pip install debugpy' },
    docker: { win32: 'winget install Docker.DockerDesktop', darwin: 'brew install --cask docker' },
    devcontainer: { all: 'npm install -g @devcontainers/cli' },
    node: { win32: 'winget install OpenJS.NodeJS.LTS', darwin: 'brew install node' },
    clangd: { win32: 'winget install LLVM.LLVM', darwin: 'brew install llvm' },
    'rust-analyzer': { all: 'rustup component add rust-analyzer' },
    typescript: { all: 'npm install -D typescript' },
    'lldb-dap': { win32: 'winget install LLVM.LLVM', darwin: 'brew install llvm' },
    gdb: {},
    cmake: { win32: 'winget install Kitware.CMake', darwin: 'brew install cmake' },
    ninja: { win32: 'winget install Ninja-build.Ninja', darwin: 'brew install ninja' },
    compiler: { win32: 'winget install Microsoft.VisualStudio.2022.BuildTools', darwin: 'xcode-select --install' },
    helper: {},
  });

  function commandFor(id, platform) {
    const row = COMMANDS[id] || {};
    return row.all || row[platform] || '';
  }

  // The words for one tool. `platform` is a parameter so a test can pass it.
  function words(id, platform) {
    const win = platform === 'win32';
    switch (id) {
      case 'pyright':
        return { name: 'pyright', what: jt('ide.setup.tool.pyright.what', 'Python errors, hover and go to definition'), note: '' };
      case 'debugpy':
        return { name: 'debugpy', what: jt('ide.setup.tool.debugpy.what', 'Python debugging'), note: jt('ide.setup.tool.debugpy.note', 'Install it into this project’s Python.') };
      case 'docker':
        return { name: 'Docker', what: jt('ide.setup.tool.docker.what', 'runs dev containers'), note: jt('ide.setup.tool.docker.note', 'Start Docker Desktop after installing it.') };
      case 'devcontainer':
        return { name: jt('ide.setup.tool.devcontainer.name', 'Dev container tool'), what: jt('ide.setup.tool.devcontainer.what', 'opens a project in its dev container'), note: '' };
      case 'node':
        return { name: 'Node.js', what: jt('ide.setup.tool.node.what', 'runs pyright, the TypeScript server and the dev container tool'), note: '' };
      case 'clangd':
        return { name: 'clangd', what: jt('ide.setup.tool.clangd.what', 'C and C++ errors, hover and go to definition'), note: jt('ide.setup.tool.clangd.note', 'LLVM includes clangd and lldb-dap.') };
      case 'rust-analyzer':
        return { name: 'rust-analyzer', what: jt('ide.setup.tool.rust-analyzer.what', 'Rust errors, hover and go to definition'), note: '' };
      case 'typescript':
        return { name: jt('ide.setup.tool.typescript.name', 'TypeScript server'), what: jt('ide.setup.tool.typescript.what', 'full TypeScript checking (the built-in checker works without it)'), note: jt('ide.setup.tool.typescript.note', 'Run it in the project folder.') };
      case 'lldb-dap':
        return { name: 'lldb-dap', what: jt('ide.setup.tool.lldb-dap.what', 'C, C++ and Rust debugging'), note: '' };
      case 'gdb':
        return {
          name: 'gdb', what: jt('ide.setup.tool.gdb.what', 'C and C++ debugging (version 14 or later)'),
          note: win ? jt('ide.setup.tool.gdb.note', 'Install gdb 14 or later with your toolchain (MSYS2 or WSL), or use lldb-dap.')
            : jt('ide.setup.tool.gdb.note.other', 'Install gdb 14 or later with your system\'s package manager, or use lldb-dap.'),
        };
      case 'cmake':
        return { name: 'CMake', what: jt('ide.setup.tool.cmake.what', 'finds and builds CMake targets'), note: '' };
      case 'ninja':
        return { name: 'Ninja', what: jt('ide.setup.tool.ninja.what', 'a faster build for CMake projects (optional)'), note: '' };
      case 'compiler':
        return win
          ? { name: jt('ide.setup.tool.compiler.name', 'Visual Studio build tools'), what: jt('ide.setup.tool.compiler.what', 'the C and C++ compiler on Windows'), note: '' }
          : { name: jt('ide.setup.tool.compiler.name.other', 'C and C++ compiler'), what: jt('ide.setup.tool.compiler.what.other', 'builds C and C++ code'), note: '' };
      case 'helper':
        return {
          name: jt('ide.setup.tool.helper.name', 'Jenny\'s toolchain helper'), what: jt('ide.setup.tool.helper.what', 'starts language servers, debuggers and containers'),
          note: jt('ide.setup.tool.helper.note', 'It ships with Jenny. Reinstall Jenny to put it back.'),
        };
      default:
        return null;
    }
  }

  // { name, what, note, command } for one of the 14 ids on 'win32', 'darwin' or anything else; null for an unknown id.
  function toolHint(id, platform) {
    const kind = normalizePlatform(platform);
    const text = words(id, kind);
    if (!text) return null;
    const command = commandFor(id, kind);
    // On Linux a tool with a command elsewhere has none (it is the system's own business); the note says where to look.
    const note = kind === 'linux' && !command && COMMANDS[id].win32 ? PACKAGE_MANAGER_NOTE() : text.note;
    return { name: text.name, what: text.what, note, command };
  }

  return { TOOL_IDS, toolHint, normalizePlatform, detectPlatform };
});
