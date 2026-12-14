'use strict';

// The Workspace setup check (the IDE setup check spec): one answer that
// lists every tool the IDE can use on this PC (language servers, debuggers, Docker, Node.js,
// build tools, Jenny's own helper), whether it was found and whether the open project would
// use it. It feeds the read-only Settings group "Tools on this PC".
//
// It starts nothing: no `--version`, no probe, because a program inside the project must not
// run before the owner trusted the project's tooling. A version is only what a finder already
// read from a package file. It downloads and installs nothing, keeps no state and runs only
// when asked. The finders walk the PATH with synchronous file checks, so they run one at a
// time with a pause between them and the main process keeps answering. Project facts come from the names in the root folder and in `<root>/src`, one
// level, never through a link; an error there means "no facts". Every finder is injectable,
// and a finder that throws makes its tool "not found". No environment value is returned or
// logged, and `where` is a place a person recognises, never a command line.

const fs = require('node:fs');
const path = require('node:path');

const { findOnPath } = require('./backend/executable-on-path');
const { resolveDebugAdapter } = require('./workspace-dap-adapters');
const { findDevcontainerTools } = require('./workspace-devcontainer-cli');
const { createProbeMemo, resolveLanguageServer } = require('./workspace-lsp-servers');

const MAX_WHERE_CHARS = 260;
const MAX_VERSION_CHARS = 40;
const MAX_NAME_CHARS = 80;
const MAX_LISTING = 2000;
const SOURCES = Object.freeze(['path', 'project', 'custom', 'bundled']);
const COMPILER_NAMES = Object.freeze(['cl', 'clang-cl', 'clang', 'gcc', 'cc']);
const MSVC_YEARS = Object.freeze(['2022', '2019']);
const MSVC_EDITIONS = Object.freeze(['BuildTools', 'Community', 'Professional', 'Enterprise']);
const CPP_EXTENSIONS = Object.freeze(['.c', '.cc', '.cpp', '.cxx', '.h', '.hpp']);

// Id and the tool it needs, in the order the list is always given.
const TOOLS = Object.freeze([
  ['pyright', 'node'], ['debugpy', ''], ['docker', ''], ['devcontainer', 'node'], ['node', ''], ['clangd', ''], ['rust-analyzer', ''],
  ['typescript', 'node'], ['lldb-dap', ''], ['gdb', ''], ['cmake', ''], ['ninja', ''], ['compiler', ''], ['helper', ''],
]);
const TOOL_IDS = Object.freeze(TOOLS.map(([id]) => id));
const MAX_PYTHON_LIB_FOLDERS = 8;
// Row 236 W3.1: a finder's answer is kept for 60 s per platform, PATH and project folder (the
// terminal's shell list does the same); `refresh` (Settings "Check again") searches again.
const probes = createProbeMemo();

/** A short, single-line, printable text of at most `max` characters (cut with an ellipsis). */
function clean(value, max) {
  const text = [...String(value ?? '')].filter((char) => {
    const code = char.codePointAt(0);
    return code > 0x1f && (code < 0x7f || code > 0x9f);
  }).join('');
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

const cleanVersion = (value) => String(value ?? '').replace(/[^0-9A-Za-z.+-]/gu, '').slice(0, MAX_VERSION_CHARS);

// What a person would recognise: a Node script server shows its script, not `node`.
function placeOf(program, args) {
  const script = Array.isArray(args) && typeof args[0] === 'string' && args[0] !== '' && !args[0].startsWith('-') ? args[0] : '';
  const name = String(program || '').split(/[\\/]/u).pop().toLowerCase();
  return script && (name === 'node' || name === 'node.exe') ? script : String(program || '');
}

const hit = (where, version = '', source = 'path') => ({
  where: clean(where, MAX_WHERE_CHARS),
  version: cleanVersion(version),
  source: SOURCES.includes(source) ? source : 'path',
});

// A finder's answer, or null when it threw or rejected. The pause before it lets the main
// process handle what is waiting: a finder is a run of synchronous file checks.
async function attempt(run) {
  await new Promise((resolve) => { setImmediate(resolve); });
  try {
    return await run();
  } catch (_error) {
    return null;
  }
}

async function listing(fsImpl, folder) {
  try {
    const names = await fsImpl.promises.readdir(folder);
    return (Array.isArray(names) ? names : []).slice(0, MAX_LISTING).map((name) => String(name?.name ?? name).toLowerCase());
  } catch (_error) {
    return [];
  }
}

async function statOf(fsImpl, target, method) {
  try {
    return await fsImpl.promises[method](target);
  } catch (_error) {
    return null;
  }
}

// What the project root says, by name only. `src` is read only when it is a real folder.
async function readFacts(root, fsImpl, platform) {
  const api = platform === 'win32' ? path.win32 : path.posix;
  const join = (...parts) => api.join(root, ...parts);
  const top = await listing(fsImpl, root);
  const src = (await statOf(fsImpl, join('src'), 'lstat'))?.isDirectory?.() ? await listing(fsImpl, join('src')) : [];
  const names = [...top, ...src];
  const hasName = (...wanted) => wanted.some((name) => top.includes(name.toLowerCase()));
  const hasExt = (...extensions) => names.some((name) => extensions.some((extension) => name.endsWith(extension)));
  const regularFile = async (...parts) => (await statOf(fsImpl, join(...parts), 'lstat'))?.isFile?.() === true;
  const folder = (await statOf(fsImpl, join('.devcontainer'), 'lstat'))?.isDirectory?.() === true;
  return {
    cpp: hasName('CMakeLists.txt', 'CMakePresets.json') || hasExt(...CPP_EXTENSIONS),
    python: hasName('pyproject.toml', 'requirements.txt', 'setup.py') || hasExt('.py'),
    typescript: hasName('tsconfig.json', 'jsconfig.json') || hasExt('.ts', '.tsx'),
    rust: hasName('Cargo.toml'),
    container: (folder && await regularFile('.devcontainer', 'devcontainer.json')) || await regularFile('.devcontainer.json'),
  };
}

const envValue = (env, name) => {
  const key = Object.keys(env || {}).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key && typeof env[key] === 'string' ? env[key] : '';
};

// Visual Studio's C++ build tools, by folder existence under Program Files.
async function findMsvc(env, fsImpl) {
  const api = path.win32;
  for (const base of [envValue(env, 'ProgramFiles'), envValue(env, 'ProgramFiles(x86)')]) {
    if (!base || !api.isAbsolute(base)) continue;
    for (const year of MSVC_YEARS) {
      for (const edition of MSVC_EDITIONS) {
        const folder = api.join(base, 'Microsoft Visual Studio', year, edition);
        if ((await statOf(fsImpl, api.join(folder, 'VC', 'Tools', 'MSVC'), 'stat'))?.isDirectory?.()) return folder;
      }
    }
  }
  return '';
}

// The debugpy module beside a Python program (its own folder, or the environment it is the
// `Scripts` / `bin` of), by folder existence: nothing is run to ask Python itself. On Windows a
// copy installed for the user only (`pip install --user`) is looked for too, under
// %APPDATA%\Python\<this Python's folder name>, when that name is the installer's `Python3XY`;
// on other systems the user site is not looked for.
async function findDebugpy(program, fsImpl, platform, env = {}) {
  const api = platform === 'win32' ? path.win32 : path.posix;
  const folder = api.dirname(String(program || ''));
  if (!folder || !api.isAbsolute(folder)) return '';
  let candidates;
  if (platform === 'win32') {
    candidates = [api.join(folder, 'Lib', 'site-packages', 'debugpy'), api.join(folder, '..', 'Lib', 'site-packages', 'debugpy')];
    const version = api.basename(folder);
    const roaming = envValue(env, 'APPDATA');
    if (/^Python3\d{1,2}$/i.test(version) && roaming && api.isAbsolute(roaming)) {
      candidates.push(api.join(roaming, 'Python', version, 'site-packages', 'debugpy'));
    }
  } else {
    const lib = api.join(folder, '..', 'lib');
    candidates = (await listing(fsImpl, lib)).filter((name) => name.startsWith('python')).slice(0, MAX_PYTHON_LIB_FOLDERS)
      .map((name) => api.join(lib, name, 'site-packages', 'debugpy'));
  }
  for (const candidate of candidates) {
    if ((await statOf(fsImpl, candidate, 'stat'))?.isDirectory?.()) return candidate;
  }
  return '';
}

function projectName(root) {
  const trimmed = String(root || '').replace(/[\\/]+$/u, '');
  return clean(trimmed.split(/[\\/]/u).pop(), MAX_NAME_CHARS);
}

/**
 * @param {object} options
 * @param {string} [options.root] the open project's folder, '' for none
 * @param {object} [options.env] the environment whose PATH is searched (values are never returned)
 * @param {string} [options.platform]
 * @param {object} [options.overrides] `{ language: { program } }` the owner set
 * @param {object} [options.adapterOverrides] `{ kind: { program } }` the owner set
 * @param {() => boolean | Promise<boolean>} [options.helperAvailable]
 * @param {boolean} [options.refresh] true to search again instead of reusing an answer from the last 60 s
 * @param {object} [options.deps] finders for tests: resolveServer, resolveDebugAdapter, findDevcontainerTools, findOnPath, fsImpl
 * @returns {Promise<{ project: { open: boolean, name: string }, tools: object[] }>}
 */
async function checkSetup({
  root = '', env = process.env, platform = process.platform, overrides = {}, adapterOverrides = {}, helperAvailable = () => false, refresh = false, deps = {},
} = {}) {
  const find = {
    resolveServer: resolveLanguageServer, resolveDebugAdapter, findDevcontainerTools, findOnPath, fsImpl: fs, ...deps,
  };
  const projectRoot = typeof root === 'string' ? root : '';
  const context = { env, platform };
  const scope = [platform, String(envValue(env, 'PATH')), projectRoot];
  const remembered = (finder, parts, run) => probes.run(finder, [...scope, ...parts], run, { refresh });
  const resolveAdapter = (kind) => remembered(find.resolveDebugAdapter, ['adapter', kind, adapterOverrides?.[kind] ?? null],
    () => find.resolveDebugAdapter({ kind, env, platform, overrides: adapterOverrides }));

  const server = (language) => attempt(() => {
    const lookup = () => find.resolveServer({ root: projectRoot, language, env, platform, overrides, refresh });
    // The real resolver keeps its own 60 s answers (keyed the same way): a second memo would copy each one again.
    const found = find.resolveServer === resolveLanguageServer
      ? lookup()
      : remembered(find.resolveServer, ['server', language, overrides?.[language] ?? null], lookup);
    return found?.ok && found.server ? hit(placeOf(found.server.program, found.server.args), found.server.version, found.server.source) : null;
  });
  const adapter = (kind) => attempt(() => {
    const found = resolveAdapter(kind);
    return found?.ok && found.adapter ? hit(found.adapter.program, '', found.adapter.source) : null;
  });
  const onPath = (name) => attempt(() => {
    const program = remembered(find.findOnPath, ['path', name], () => find.findOnPath(name, context));
    return program ? hit(program) : null;
  });
  // "debugpy found" means its module is beside the Python that would run it, not just a Python.
  const debugpy = async () => {
    const python = await attempt(() => {
      const found = resolveAdapter('python');
      return found?.ok && found.adapter ? found.adapter : null;
    });
    const module = python ? await attempt(() => findDebugpy(python.program, find.fsImpl, platform, env)) : '';
    return module ? hit(module, '', python.source) : null;
  };
  const compiler = async () => {
    for (const name of COMPILER_NAMES) {
      const found = await onPath(name);
      if (found) return found;
    }
    const edition = platform === 'win32'
      ? await attempt(() => probes.run(find.fsImpl, [...scope, 'msvc', envValue(env, 'ProgramFiles'), envValue(env, 'ProgramFiles(x86)')], () => findMsvc(env, find.fsImpl), { refresh }))
      : '';
    return edition ? hit(edition) : null;
  };

  // One at a time, in list order (see attempt).
  const facts = projectRoot ? await attempt(() => readFacts(projectRoot, find.fsImpl, platform)) : null;
  const containers = await attempt(() => remembered(find.findDevcontainerTools, ['containers'], () => find.findDevcontainerTools(context)));
  const steps = [
    () => server('python'), debugpy,
    () => (containers?.docker?.program ? hit(containers.docker.program) : null),
    () => (containers?.cli?.program ? hit(placeOf(containers.cli.program, containers.cli.args)) : null),
    () => onPath('node'), () => server('cpp'), () => server('rust'), () => server('typescript'), () => adapter('lldb'), () => adapter('gdb'),
    () => onPath('cmake'), () => onPath('ninja'), compiler,
    () => attempt(async () => ((await helperAvailable()) === true ? hit('', '', 'bundled') : null)),
  ];
  const found = [];
  for (const step of steps) found.push(await step());
  const has = (id) => Boolean(found[TOOL_IDS.indexOf(id)]);

  // What the open project would use. An optional tool (Ninja) and an alternative the project
  // already has covered (gdb with lldb-dap found) are never "missing for this project".
  const f = facts || {};
  const wanted = {
    pyright: f.python, debugpy: f.python, docker: f.container, devcontainer: f.container, clangd: f.cpp, 'rust-analyzer': f.rust,
    typescript: f.typescript, 'lldb-dap': f.cpp || f.rust, gdb: f.cpp && !has('lldb-dap'), cmake: f.cpp, compiler: f.cpp, helper: Boolean(projectRoot),
  };
  const tools = TOOLS.map(([id, needs], index) => ({
    id,
    found: Boolean(found[index]),
    where: found[index]?.where || '',
    version: found[index]?.version || '',
    source: found[index]?.source || '',
    needs,
    uses: wanted[id] === true,
  }));
  // Node.js matters to the project only for a tool it uses that was not found: one that was
  // found either has its Node.js or is a program of its own.
  tools[TOOL_IDS.indexOf('node')].uses = tools.some((tool) => tool.needs === 'node' && tool.uses && !tool.found);
  return { project: { open: projectRoot !== '', name: projectRoot ? projectName(projectRoot) : '' }, tools };
}

module.exports = { MAX_NAME_CHARS, MAX_VERSION_CHARS, MAX_WHERE_CHARS, SOURCES, TOOL_IDS, checkSetup, clean, cleanVersion };
