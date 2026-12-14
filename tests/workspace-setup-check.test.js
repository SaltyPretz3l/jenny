'use strict';
// new-test-file: new surface, the Workspace setup check

const assert = require('node:assert/strict');
const test = require('node:test');

const { checkSetup, TOOL_IDS } = require('../services/workspace-setup-check');

const IDS = ['pyright', 'debugpy', 'docker', 'devcontainer', 'node', 'clangd', 'rust-analyzer', 'typescript', 'lldb-dap', 'gdb', 'cmake', 'ninja', 'compiler', 'helper'];

// A fake file system: `tree` maps a path to an array of names (a folder), 'file', or 'link'.
function fakeFs(tree) {
  const key = (p) => String(p).replace(/\\/g, '/').replace(/\/+$/, '');
  const table = new Map(Object.entries(tree).map(([p, value]) => [key(p), value]));
  const stat = (p) => {
    const value = table.get(key(p));
    if (value === undefined) return Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    return Promise.resolve({
      isFile: () => value === 'file',
      isDirectory: () => Array.isArray(value),
      isSymbolicLink: () => value === 'link',
    });
  };
  const calls = [];
  return {
    calls,
    promises: {
      lstat: (p) => { calls.push(['lstat', key(p)]); return stat(p); },
      stat: (p) => { calls.push(['stat', key(p)]); return stat(p); },
      readdir: (p) => {
        calls.push(['readdir', key(p)]);
        const value = table.get(key(p));
        return Array.isArray(value) ? Promise.resolve([...value]) : Promise.reject(Object.assign(new Error('ENOTDIR'), { code: 'ENOTDIR' }));
      },
    },
  };
}

const NO_TOOLS = {
  resolveServer: () => ({ ok: false, code: 'not_found' }),
  resolveDebugAdapter: () => ({ ok: false, code: 'not_found' }),
  findDevcontainerTools: () => ({ cli: null, docker: null }),
  findOnPath: () => null,
};

function run(options = {}) {
  const { deps = {}, ...rest } = options;
  return checkSetup({
    root: '', env: { PATH: '/bin' }, platform: 'linux', overrides: {}, adapterOverrides: {}, helperAvailable: () => false,
    deps: { ...NO_TOOLS, fsImpl: fakeFs({}), ...deps }, ...rest,
  });
}

const byId = (result) => Object.fromEntries(result.tools.map((tool) => [tool.id, tool]));

test('the list is always the same 14 tools in the same order, each a fully typed row', async () => {
  const result = await run();
  assert.deepEqual(result.tools.map((tool) => tool.id), IDS);
  assert.deepEqual([...TOOL_IDS], IDS);
  for (const tool of result.tools) {
    assert.deepEqual(Object.keys(tool).sort(), ['found', 'id', 'needs', 'source', 'uses', 'version', 'where']);
    assert.equal(tool.found, false);
    assert.equal(tool.where, '');
    assert.equal(tool.source, '');
  }
  const tools = byId(result);
  assert.deepEqual(['pyright', 'devcontainer', 'typescript'].map((id) => tools[id].needs), ['node', 'node', 'node']);
  assert.deepEqual(IDS.filter((id) => tools[id].needs === ''), IDS.filter((id) => !['pyright', 'devcontainer', 'typescript'].includes(id)));
  assert.deepEqual(result.project, { open: false, name: '' });
});

test('each language server finder: a hit gives where, version and source; a miss is not found', async () => {
  const seen = [];
  const resolveServer = ({ language, root, overrides }) => {
    seen.push({ language, root, overrides });
    if (language === 'cpp') return { ok: true, server: { program: '/usr/bin/clangd', args: [], version: '', source: 'path' } };
    if (language === 'rust') return { ok: true, server: { program: '/home/me/.cargo/bin/rust-analyzer', args: [], source: 'custom' } };
    return { ok: false, code: 'not_found' };
  };
  const overrides = { rust: { program: '/home/me/.cargo/bin/rust-analyzer' } };
  const tools = byId(await run({ root: '/p', overrides, deps: { resolveServer } }));
  assert.deepEqual([tools.clangd.found, tools.clangd.where, tools.clangd.source], [true, '/usr/bin/clangd', 'path']);
  assert.deepEqual([tools['rust-analyzer'].found, tools['rust-analyzer'].source, tools['rust-analyzer'].version], [true, 'custom', '']);
  assert.equal(tools.pyright.found, false);
  assert.equal(tools.typescript.found, false);
  assert.deepEqual(seen.map((call) => call.language).sort(), ['cpp', 'python', 'rust', 'typescript']);
  assert.ok(seen.every((call) => call.root === '/p' && call.overrides === overrides));
});

test('a Node script server shows its script, not node; a project copy says project and keeps its version', async () => {
  const resolveServer = ({ language }) => {
    if (language === 'python') {
      return { ok: true, server: { program: '/usr/bin/node', args: ['/p/node_modules/pyright/langserver.index.js', '--stdio'], version: '1.1.400', source: 'project' } };
    }
    if (language === 'typescript') return { ok: true, server: { program: '/usr/bin/node.exe', args: ['/usr/lib/ts/cli.mjs', '--stdio'], version: '5.4.5', source: 'path' } };
    return { ok: false, code: 'not_found' };
  };
  const tools = byId(await run({ root: '/p', deps: { resolveServer } }));
  assert.deepEqual([tools.pyright.where, tools.pyright.version, tools.pyright.source], ['/p/node_modules/pyright/langserver.index.js', '1.1.400', 'project']);
  assert.equal(tools.typescript.where, '/usr/lib/ts/cli.mjs');
});

test('node_not_found is not found, and a finder that throws or rejects is not found without rejecting', async () => {
  const resolveServer = ({ language }) => {
    if (language === 'python') return { ok: false, code: 'node_not_found' };
    if (language === 'typescript') throw new Error('boom');
    return { ok: true, server: { program: '/usr/bin/clangd', args: [], source: 'path' } };
  };
  const result = await run({
    root: '/p',
    deps: {
      resolveServer,
      resolveDebugAdapter: () => { throw new Error('boom'); },
      findDevcontainerTools: () => Promise.reject(new Error('boom')),
      findOnPath: () => { throw new Error('boom'); },
    },
    helperAvailable: () => { throw new Error('boom'); },
  });
  const tools = byId(result);
  assert.equal(tools.pyright.found, false);
  assert.equal(tools.typescript.found, false);
  assert.equal(tools.clangd.found, true);
  for (const id of ['debugpy', 'lldb-dap', 'gdb', 'docker', 'devcontainer', 'node', 'cmake', 'ninja', 'compiler', 'helper']) assert.equal(tools[id].found, false, id);
  assert.equal(result.tools.length, 14);
});

test('debug adapters, docker and the dev container CLI report what their finders return', async () => {
  const resolveDebugAdapter = ({ kind }) => {
    if (kind === 'python') return { ok: true, adapter: { program: '/usr/bin/python3', source: 'path' } };
    if (kind === 'lldb') return { ok: true, adapter: { program: '/opt/lldb-dap', source: 'custom' } };
    return { ok: false, code: 'not_found' };
  };
  const adapterOverrides = { lldb: { program: '/opt/lldb-dap' } };
  let seenOverrides = null;
  const deps = {
    resolveDebugAdapter: (query) => { seenOverrides = query.overrides; return resolveDebugAdapter(query); },
    findDevcontainerTools: () => ({ cli: { program: '/usr/bin/node', args: ['/usr/lib/devcontainers/devcontainer.js'] }, docker: { program: '/usr/bin/docker' } }),
  };
  const module = '/usr/lib/python3.11/site-packages/debugpy';
  const tools = byId(await run({ deps: { ...deps, fsImpl: fakeFs({ '/usr/lib': ['python3.11', 'other'], [module]: [] }) }, adapterOverrides }));
  assert.equal(seenOverrides, adapterOverrides);
  // debugpy is found when its module sits beside the Python that would run it, not when a Python merely exists.
  assert.deepEqual([tools.debugpy.found, tools.debugpy.where, tools.debugpy.source], [true, module, 'path']);
  const pythonOnly = byId(await run({ deps, adapterOverrides }));
  assert.deepEqual([pythonOnly.debugpy.found, pythonOnly.debugpy.where, pythonOnly.debugpy.source], [false, '', '']);
  const windows = { resolveDebugAdapter: () => ({ ok: true, adapter: { program: 'C:\\proj\\.venv\\Scripts\\python.exe', source: 'path' } }) };
  const venv = byId(await run({ platform: 'win32', deps: { ...windows, fsImpl: fakeFs({ 'C:/proj/.venv/Lib/site-packages/debugpy': [] }) } }));
  assert.deepEqual([venv.debugpy.found, venv.debugpy.where], [true, 'C:\\proj\\.venv\\Lib\\site-packages\\debugpy']);
  // `pip install --user` on Windows puts the module under %APPDATA%\Python\Python3XY (gate run 2026-12-08: the
  // Debuggers row found it while this list said "Not found"). Only the folder named for this Python's version counts.
  const installed = { resolveDebugAdapter: () => ({ ok: true, adapter: { program: 'C:\\Program Files\\Python311\\python.exe', source: 'path' } }) };
  const roaming = 'C:\\Users\\u\\AppData\\Roaming';
  const userSite = byId(await run({ platform: 'win32', env: { PATH: 'C:\\bin', APPDATA: roaming },
    deps: { ...installed, fsImpl: fakeFs({ 'C:/Users/u/AppData/Roaming/Python/Python311/site-packages/debugpy': [] }) } }));
  assert.deepEqual([userSite.debugpy.found, userSite.debugpy.where], [true, 'C:\\Users\\u\\AppData\\Roaming\\Python\\Python311\\site-packages\\debugpy']);
  const otherVersion = byId(await run({ platform: 'win32', env: { PATH: 'C:\\bin', APPDATA: roaming },
    deps: { ...installed, fsImpl: fakeFs({ 'C:/Users/u/AppData/Roaming/Python/Python312/site-packages/debugpy': [] }) } }));
  assert.equal(otherVersion.debugpy.found, false, 'a user copy for another Python version is not this one');
  assert.deepEqual([tools['lldb-dap'].found, tools['lldb-dap'].source], [true, 'custom']);
  assert.equal(tools.gdb.found, false);
  assert.deepEqual([tools.docker.found, tools.docker.where, tools.docker.source], [true, '/usr/bin/docker', 'path']);
  assert.deepEqual([tools.devcontainer.found, tools.devcontainer.where], [true, '/usr/lib/devcontainers/devcontainer.js']);
  const none = byId(await run());
  assert.deepEqual([none.docker.found, none.devcontainer.found], [false, false]);
});

test('node, cmake and ninja come from the PATH search, and the compiler is the first of its names found', async () => {
  const asked = [];
  const findOnPath = (name, options) => {
    asked.push([name, options.platform]);
    return { node: '/usr/bin/node', cmake: '/usr/bin/cmake', gcc: '/usr/bin/gcc', cc: '/usr/bin/cc' }[name] || null;
  };
  const tools = byId(await run({ deps: { findOnPath } }));
  assert.deepEqual([tools.node.found, tools.node.where, tools.node.source], [true, '/usr/bin/node', 'path']);
  assert.equal(tools.cmake.found, true);
  assert.equal(tools.ninja.found, false);
  assert.deepEqual([tools.compiler.found, tools.compiler.where, tools.compiler.source], [true, '/usr/bin/gcc', 'path']);
  assert.ok(asked.every(([, platform]) => platform === 'linux'));
  for (const name of ['cl', 'clang-cl', 'clang']) assert.ok(asked.some(([asked_]) => asked_ === name), name);
  const none = byId(await run());
  assert.equal(none.compiler.found, false);
});

test('Visual Studio build tools count as a compiler on win32 only, by folder existence', async () => {
  const edition = 'C:\\Program Files (x86)\\Microsoft Visual Studio\\2019\\BuildTools';
  const fsImpl = fakeFs({ [`${edition}\\VC\\Tools\\MSVC`]: ['14.29.30133'] });
  const env = { 'ProgramFiles(x86)': 'C:\\Program Files (x86)', ProgramFiles: 'C:\\Program Files', PATH: 'C:\\bin' };
  const tools = byId(await run({ env, platform: 'win32', deps: { fsImpl } }));
  assert.deepEqual([tools.compiler.found, tools.compiler.where, tools.compiler.source], [true, edition, 'path']);
  assert.ok(fsImpl.calls.every(([call]) => call === 'stat' || call === 'lstat'));
  // A PATH hit wins over the folder; another platform never looks.
  const onPath = byId(await run({ env, platform: 'win32', deps: { fsImpl, findOnPath: (name) => (name === 'clang-cl' ? 'C:\\llvm\\clang-cl.exe' : null) } }));
  assert.equal(onPath.compiler.where, 'C:\\llvm\\clang-cl.exe');
  const linuxFs = fakeFs({ [`${edition}\\VC\\Tools\\MSVC`]: [] });
  const linux = byId(await run({ env, platform: 'linux', deps: { fsImpl: linuxFs } }));
  assert.equal(linux.compiler.found, false);
  assert.deepEqual(linuxFs.calls, []);
  const empty = byId(await run({ env, platform: 'win32', deps: { fsImpl: fakeFs({}) } }));
  assert.equal(empty.compiler.found, false);
});

test('the helper is found when it is there, shown as bundled with no location', async () => {
  const yes = byId(await run({ helperAvailable: () => true }));
  assert.deepEqual([yes.helper.found, yes.helper.where, yes.helper.source, yes.helper.version], [true, '', 'bundled', '']);
  const asyncYes = byId(await run({ helperAvailable: async () => true }));
  assert.equal(asyncYes.helper.found, true);
  const no = byId(await run({ helperAvailable: () => false }));
  assert.deepEqual([no.helper.found, no.helper.source], [false, '']);
});

test('where is cut at 260 characters with an ellipsis and loses control characters; version keeps only its safe characters', async () => {
  const long = `/${'a'.repeat(400)}/clangd`;
  const resolveServer = ({ language }) => {
    if (language === 'cpp') return { ok: true, server: { program: long, args: [], source: 'path' } };
    if (language === 'rust') return { ok: true, server: { program: '/x/ra\u0000\n\u001b[31m\u007f', args: [], version: '1.2.3-rc.1+b5', source: 'path' } };
    if (language === 'python') return { ok: true, server: { program: '/x/py', args: [], version: '1.0 <script>x</script>' + 'z'.repeat(80), source: 'path' } };
    return { ok: false, code: 'not_found' };
  };
  const tools = byId(await run({ root: '/p', deps: { resolveServer } }));
  assert.equal(tools.clangd.where.length, 260);
  assert.ok(tools.clangd.where.endsWith('…'));
  assert.equal(tools['rust-analyzer'].where, '/x/ra[31m');
  assert.equal(tools['rust-analyzer'].version, '1.2.3-rc.1+b5');
  assert.match(tools.pyright.version, /^[0-9A-Za-z.+-]{0,40}$/);
  assert.ok(tools.pyright.version.length <= 40);
});

test('an unknown source from a finder is shown as path', async () => {
  const resolveServer = ({ language }) => (language === 'cpp' ? { ok: true, server: { program: '/c', args: [], source: 'weird' } } : { ok: false });
  assert.equal(byId(await run({ deps: { resolveServer } })).clangd.source, 'path');
});

const uses = (result) => Object.fromEntries(result.tools.filter((tool) => tool.uses).map((tool) => [tool.id, true]));

test('uses: a Python folder uses the Python tools, and node because pyright needs it', async () => {
  const fsImpl = fakeFs({ '/p': ['pyproject.toml', 'README.md'], '/p/src': ['app.py'] });
  const result = await run({ root: '/p', deps: { fsImpl } });
  assert.deepEqual(Object.keys(uses(result)).sort(), ['debugpy', 'helper', 'node', 'pyright']);
  assert.deepEqual(result.project, { open: true, name: 'p' });
});

test('uses: a .py file in src alone is enough, a CMake folder uses the C++ tools', async () => {
  const py = await run({ root: '/p', deps: { fsImpl: fakeFs({ '/p': ['src'], '/p/src': ['a.py'] }) } });
  assert.deepEqual(Object.keys(uses(py)).sort(), ['debugpy', 'helper', 'node', 'pyright']);
  const cmake = await run({ root: '/p', deps: { fsImpl: fakeFs({ '/p': ['CMakeLists.txt'] }) } });
  assert.deepEqual(Object.keys(uses(cmake)).sort(), ['clangd', 'cmake', 'compiler', 'gdb', 'helper', 'lldb-dap']);
  // Ninja is optional and gdb is an alternative: with lldb-dap found, neither is missing for the project.
  const lldb = { resolveDebugAdapter: ({ kind }) => (kind === 'lldb' ? { ok: true, adapter: { program: '/opt/lldb-dap', source: 'path' } } : { ok: false, code: 'not_found' }) };
  const covered = await run({ root: '/p', deps: { ...lldb, fsImpl: fakeFs({ '/p': ['CMakeLists.txt'] }) } });
  assert.deepEqual(Object.keys(uses(covered)).sort(), ['clangd', 'cmake', 'compiler', 'helper', 'lldb-dap']);
  // Node.js matters only for a tool the project uses that was not found.
  const native = { resolveServer: ({ language }) => (language === 'python' ? { ok: true, server: { program: '/bin/pyright-langserver', args: ['--stdio'], version: '', source: 'path' } } : { ok: false, code: 'not_found' }) };
  const withPyright = await run({ root: '/p', deps: { ...native, fsImpl: fakeFs({ '/p': ['a.py'] }) } });
  assert.deepEqual(Object.keys(uses(withPyright)).sort(), ['debugpy', 'helper', 'pyright']);
  const header = await run({ root: '/p', deps: { fsImpl: fakeFs({ '/p': ['src'], '/p/src': ['a.hpp'] }) } });
  assert.equal(uses(header).clangd, true);
});

test('uses: a Cargo folder uses rust-analyzer and lldb-dap only, a tsconfig uses typescript and node', async () => {
  const cargo = await run({ root: '/p', deps: { fsImpl: fakeFs({ '/p': ['Cargo.toml', 'src'], '/p/src': ['main.rs'] }) } });
  assert.deepEqual(Object.keys(uses(cargo)).sort(), ['helper', 'lldb-dap', 'rust-analyzer']);
  const ts = await run({ root: '/p', deps: { fsImpl: fakeFs({ '/p': ['tsconfig.json'] }) } });
  assert.deepEqual(Object.keys(uses(ts)).sort(), ['helper', 'node', 'typescript']);
  const tsx = await run({ root: '/p', deps: { fsImpl: fakeFs({ '/p': ['src'], '/p/src': ['view.tsx'] }) } });
  assert.equal(uses(tsx).typescript, true);
});

test('uses: a dev container config means docker and the dev container CLI (and node, which the CLI needs)', async () => {
  const nested = await run({ root: '/p', deps: { fsImpl: fakeFs({ '/p': ['.devcontainer'], '/p/.devcontainer': ['devcontainer.json'], '/p/.devcontainer/devcontainer.json': 'file' }) } });
  assert.deepEqual(Object.keys(uses(nested)).sort(), ['devcontainer', 'docker', 'helper', 'node']);
  const flat = await run({ root: '/p', deps: { fsImpl: fakeFs({ '/p': ['.devcontainer.json'], '/p/.devcontainer.json': 'file' }) } });
  assert.deepEqual(Object.keys(uses(flat)).sort(), ['devcontainer', 'docker', 'helper', 'node']);
  const linked = await run({ root: '/p', deps: { fsImpl: fakeFs({ '/p': ['.devcontainer'], '/p/.devcontainer': 'link', '/p/.devcontainer/devcontainer.json': 'file' }) } });
  assert.equal(uses(linked).docker, undefined);
});

test('uses: an empty folder uses only the helper, and no root uses nothing', async () => {
  const empty = await run({ root: '/p', deps: { fsImpl: fakeFs({ '/p': [] }) } });
  assert.deepEqual(Object.keys(uses(empty)), ['helper']);
  const none = await run({ root: '', deps: { fsImpl: fakeFs({ '/p': ['Cargo.toml'] }) } });
  assert.deepEqual(Object.keys(uses(none)), []);
  assert.equal(none.tools.every((tool) => tool.uses === false), true);
});

test('uses: facts come from the root and src only, one level, never through a link, errors mean no facts', async () => {
  const fsImpl = fakeFs({ '/p': ['deep', 'src', 'x.txt'], '/p/deep': ['a.py'], '/p/src': 'link' });
  const result = await run({ root: '/p', deps: { fsImpl } });
  assert.deepEqual(Object.keys(uses(result)), ['helper']);
  // Only the root and `src` are listed, and nothing under the project is read through a link (`stat` follows one).
  assert.deepEqual(fsImpl.calls.filter(([call]) => call === 'readdir').map(([, target]) => target), ['/p']);
  assert.deepEqual(fsImpl.calls.filter(([call, target]) => call === 'stat' && target.startsWith('/p')), []);
  const linkedFolder = await run({ root: '/p', deps: { fsImpl: fakeFs({ '/p': ['.devcontainer'], '/p/.devcontainer': 'link', '/p/.devcontainer/devcontainer.json': 'file' }) } });
  assert.deepEqual(Object.keys(uses(linkedFolder)), ['helper']);
  const linkedFile = await run({ root: '/p', deps: { fsImpl: fakeFs({ '/p': ['.devcontainer'], '/p/.devcontainer': ['devcontainer.json'], '/p/.devcontainer/devcontainer.json': 'link' }) } });
  assert.deepEqual(Object.keys(uses(linkedFile)), ['helper']);
  const linkedFlat = await run({ root: '/p', deps: { fsImpl: fakeFs({ '/p': ['.devcontainer.json'], '/p/.devcontainer.json': 'link' }) } });
  assert.deepEqual(Object.keys(uses(linkedFlat)), ['helper']);
  const noRoot = await run({ root: '/p', deps: { fsImpl: fakeFs({}) } });
  assert.deepEqual(Object.keys(uses(noRoot)), ['helper']);
  const big = Array.from({ length: 2500 }, (_unused, index) => `f${index}.txt`);
  big.push('late.py');
  const capped = await run({ root: '/p', deps: { fsImpl: fakeFs({ '/p': big }) } });
  assert.equal(uses(capped).pyright, undefined);
});

test('a listing that throws means no facts and the check still answers', async () => {
  const fsImpl = { promises: { readdir: () => { throw new Error('boom'); }, lstat: () => { throw new Error('boom'); }, stat: () => { throw new Error('boom'); } } };
  const result = await run({ root: '/p', deps: { fsImpl } });
  assert.equal(result.tools.length, 14);
  assert.deepEqual(Object.keys(uses(result)), ['helper']);
});

test('the project name is the folder name, capped at 80 characters, and no path or environment value is in the answer', async () => {
  const name = 'n'.repeat(120);
  const result = await run({ root: `C:\\Users\\someone\\${name}`, platform: 'win32', env: { PATH: 'C:\\bin', API_KEY: 'S3CRET-VALUE' }, deps: { fsImpl: fakeFs({}) } });
  assert.equal(result.project.name.length, 80);
  assert.equal(result.project.open, true);
  const text = JSON.stringify(result);
  assert.equal(text.includes('S3CRET-VALUE'), false);
  assert.equal(text.includes('someone'), false);
  const posix = await run({ root: '/home/me/app/', deps: { fsImpl: fakeFs({}) } });
  assert.equal(posix.project.name, 'app');
});

// Row 236 W3.1: finder answers are kept for 60 s per platform, PATH and project folder.
function countingFinders(answers = {}) {
  const calls = { server: 0, adapter: 0, containers: 0, onPath: 0 };
  return {
    calls,
    deps: {
      resolveServer: () => { calls.server += 1; return answers.server || { ok: false, code: 'not_found' }; },
      resolveDebugAdapter: () => { calls.adapter += 1; return { ok: false, code: 'not_found' }; },
      findDevcontainerTools: () => { calls.containers += 1; return { cli: null, docker: null }; },
      findOnPath: () => { calls.onPath += 1; return answers.onPath ?? null; },
    },
  };
}

test('a second check inside 60 seconds asks no finder again; a changed PATH or project folder does', async () => {
  const { calls, deps } = countingFinders();
  await run({ root: '/p', deps });
  const first = { ...calls };
  assert.ok(first.server > 0 && first.adapter > 0 && first.containers > 0 && first.onPath > 0);
  await run({ root: '/p', deps });
  assert.deepEqual({ ...calls }, first);
  await run({ root: '/other', deps });
  assert.ok(calls.server > first.server, 'another project folder is another key');
  const afterRoot = { ...calls };
  await run({ root: '/p', env: { PATH: '/usr/local/bin' }, deps });
  assert.ok(calls.server > afterRoot.server, 'another PATH is another key');
});

test('refresh searches again and replaces what was kept', async () => {
  let program = '/usr/bin/cmake';
  const calls = { onPath: 0 };
  const deps = { findOnPath: (name) => { calls.onPath += 1; return name === 'cmake' ? program : null; } };
  assert.equal(byId(await run({ deps })).cmake.where, '/usr/bin/cmake');
  program = '/opt/cmake';
  assert.equal(byId(await run({ deps })).cmake.where, '/usr/bin/cmake', 'kept for 60 seconds');
  assert.equal(byId(await run({ deps, refresh: true })).cmake.where, '/opt/cmake');
  const searched = calls.onPath;
  assert.equal(byId(await run({ deps })).cmake.where, '/opt/cmake', 'the refreshed answer is the one kept');
  assert.equal(calls.onPath, searched);
});

test('a finder that throws is not remembered, and a language override is part of the key', async () => {
  let mode = 'throw';
  const resolveServer = ({ language, overrides }) => {
    if (language !== 'cpp') return { ok: false, code: 'not_found' };
    if (mode === 'throw') throw new Error('boom');
    return { ok: true, server: { program: overrides?.cpp?.program || '/usr/bin/clangd', args: [], version: '', source: 'path' } };
  };
  assert.equal(byId(await run({ deps: { resolveServer } })).clangd.found, false);
  mode = 'ok';
  assert.equal(byId(await run({ deps: { resolveServer } })).clangd.where, '/usr/bin/clangd');
  const overrides = { cpp: { program: '/custom/clangd' } };
  assert.equal(byId(await run({ overrides, deps: { resolveServer } })).clangd.where, '/custom/clangd');
});

test('row 236 W3.2: the real language-server resolver is remembered once per probe, and refresh still searches again', async () => {
  const real = globalThis.structuredClone;
  let clones = 0;
  globalThis.structuredClone = (value) => { clones += 1; return real(value); };
  const deps = { resolveServer: require('../services/workspace-lsp-servers').resolveLanguageServer, resolveDebugAdapter: () => null, findDevcontainerTools: () => null };
  const options = { root: '/w32-no-such-project', env: { PATH: '/w32-no-such-bin' }, deps };
  try {
    const first = byId(await run(options));
    assert.equal(first.clangd.found, false);
    assert.equal(clones, 8, 'four server probes, one stored copy and one read copy each');
    await run(options);
    assert.equal(clones, 12, 'the second check reads four kept answers');
    await run({ ...options, refresh: true });
    assert.equal(clones, 20, 'refresh searches the four again and stores them');
  } finally {
    globalThis.structuredClone = real;
  }
});
