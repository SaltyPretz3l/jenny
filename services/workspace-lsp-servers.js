'use strict';

// Row 224 Track C, slice C1 (the workspace IDE toolchains plan):
// which language server runs for a language in a project, and how it is started.
//
// Owner decision D6: a server is found, never downloaded. It is looked for in the
// project's own `node_modules`, then on the PATH of the environment the server will run
// in (so a project environment that adds a tool folder is honoured), or it is the
// program the owner set. The answer is an executable file and its arguments, never a
// shell line: an npm launcher (`.cmd` on Windows) is resolved to `node <script>`,
// because the helper refuses `.cmd` and `.bat` programs.
//
// This module starts nothing and reads only `package.json` files and file metadata.

const fs = require('node:fs');
const path = require('node:path');

const { findOnPath } = require('./backend/executable-on-path');

const LANGUAGES = Object.freeze(['cpp', 'python', 'typescript', 'rust']);
// The `languageId` values each server takes in `textDocument/didOpen`.
const LANGUAGE_IDS = Object.freeze({
  cpp: Object.freeze(['c', 'cpp', 'objective-c', 'objective-cpp', 'cuda']),
  python: Object.freeze(['python']),
  typescript: Object.freeze(['typescript', 'typescriptreact', 'javascript', 'javascriptreact']),
  rust: Object.freeze(['rust']),
});
// Owner decision D22 (2026-12-07): memory a server's process tree may use before the
// helper stops it, and how long it may sit unused. pyright reads the whole project for a
// project-wide symbol search (3,675 MB on this repo in the C0 probe); rust-analyzer
// rebuilds build scripts and macros for about 20 s after every start, so it rests longer.
const LIMITS = Object.freeze({
  cpp: Object.freeze({ memoryLimitMb: 2048, idleMs: 10 * 60 * 1000 }),
  python: Object.freeze({ memoryLimitMb: 4096, idleMs: 10 * 60 * 1000 }),
  typescript: Object.freeze({ memoryLimitMb: 2048, idleMs: 10 * 60 * 1000 }),
  rust: Object.freeze({ memoryLimitMb: 3072, idleMs: 30 * 60 * 1000 }),
});
const MAX_ARGS = 32;
const MAX_ARG_CHARS = 1024;
const MAX_PACKAGE_JSON_BYTES = 256 * 1024;

// Row 236 W3.1: a finder's answer is remembered per probe function and key (callers put the
// platform, the PATH and the project folder in it) for PROBE_MEMO_TTL_MS, as the terminal's shell
// list is. `refresh` (the owner's explicit Refresh) skips the stored answer and stores the new
// one. A finder that throws or rejects stores nothing, and an answer that cannot be copied is
// returned without being stored. Every caller gets its own copy, so none can change a stored one.
const PROBE_MEMO_TTL_MS = 60_000;
const PROBE_MEMO_LIMIT = 128;

function createProbeMemo({ now = Date.now } = {}) {
  const tables = new WeakMap();
  const copy = (value) => (typeof value === 'object' && value !== null ? structuredClone(value) : value);
  return {
    run(scope, parts, compute, { refresh = false } = {}) {
      let table = tables.get(scope);
      if (!table) {
        table = new Map();
        tables.set(scope, table);
      }
      const key = JSON.stringify(parts);
      const at = now();
      const kept = table.get(key);
      if (kept && !refresh && at - kept.at < PROBE_MEMO_TTL_MS) return kept.read();
      table.delete(key);
      const value = compute();
      let entry;
      try {
        entry = typeof value?.then === 'function'
          ? { at, read: () => value.then(copy) }
          : { at, read: ((stored) => () => copy(stored))(copy(value)) };
      } catch (_error) {
        return value;
      }
      while (table.size >= PROBE_MEMO_LIMIT) table.delete(table.keys().next().value);
      table.set(key, entry);
      if (typeof value?.then === 'function') {
        const forget = () => { if (table.get(key) === entry) table.delete(key); };
        value.then(undefined, forget);
      }
      return entry.read();
    },
  };
}

const serverProbes = createProbeMemo();

function pathApi(platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

function isFile(candidate) {
  try {
    return fs.statSync(candidate).isFile();
  } catch (_error) {
    return false;
  }
}

function pathEntries(env, platform) {
  const api = pathApi(platform);
  const raw = String(env?.PATH ?? env?.Path ?? '');
  return raw.split(platform === 'win32' ? ';' : ':')
    .map((entry) => entry.replace(/^"|"$/gu, ''))
    .filter((entry) => entry && api.isAbsolute(entry));
}

// The folder of an installed npm package: the project's own copy first, then the copy
// behind a launcher named `bin` on PATH. Null when there is none.
function findPackage(name, bin, { root, env, platform }) {
  const api = pathApi(platform);
  const candidates = [];
  if (root) candidates.push(api.join(root, 'node_modules', name));
  for (const directory of pathEntries(env, platform)) {
    if (platform === 'win32') {
      if (!isFile(api.join(directory, `${bin}.cmd`))) continue;
      // A global install keeps packages beside the launcher; a `.bin` folder one level up.
      candidates.push(api.basename(directory) === '.bin'
        ? api.join(api.dirname(directory), name)
        : api.join(directory, 'node_modules', name));
    } else {
      const launcher = api.join(directory, bin);
      if (!isFile(launcher)) continue;
      // The launcher is a link into the package: walk up from its target to the package.
      let folder;
      try { folder = api.dirname(fs.realpathSync(launcher)); } catch (_error) { continue; }
      for (let depth = 0; depth < 4; depth += 1) {
        if (api.basename(folder) === name) { candidates.push(folder); break; }
        folder = api.dirname(folder);
      }
    }
  }
  return candidates.find((folder) => isFile(api.join(folder, 'package.json'))) || null;
}

// The `version` a package's `package.json` names ('' when unreadable or not plain).
function packageVersion(folder, platform) {
  try {
    const file = pathApi(platform).join(folder, 'package.json');
    if (fs.statSync(file).size > MAX_PACKAGE_JSON_BYTES) return '';
    const version = String(JSON.parse(fs.readFileSync(file, 'utf8')).version ?? '');
    return /^\d+\.\d+\.\d+[0-9A-Za-z.+-]{0,40}$/u.test(version) ? version : '';
  } catch (_error) {
    return '';
  }
}

function packageMajor(folder, platform) {
  const major = Number.parseInt(packageVersion(folder, platform), 10);
  return Number.isInteger(major) ? major : 0;
}

// Where a found program comes from, for the owner's eyes: the project's own copy, the
// PATH of the project environment, or the program the owner set.
function sourceOf(folder, context) {
  const api = pathApi(context.platform);
  if (!context.root || !folder) return 'path';
  const relative = api.relative(context.root, folder);
  return relative && !relative.startsWith('..') && !api.isAbsolute(relative) ? 'project' : 'path';
}

// `label` and `version` are what the status item and the question show; `source` says
// where the program was found. None of them is a path.
function found(id, program, args = [], extra = {}) {
  return {
    ok: true,
    server: { id, program, args, initializationOptions: null, settings: null, label: id, version: '', source: 'path', ...extra },
  };
}

const NOT_FOUND = Object.freeze({ ok: false, code: 'not_found' });

// A server that is a Node script: `node <package>/<script> <args>`.
function nodeServer(id, folder, script, args, context, extra) {
  const api = pathApi(context.platform);
  const entry = api.join(folder, script);
  if (!isFile(entry)) return null;
  const node = findOnPath('node', context);
  if (!node) return { ok: false, code: 'node_not_found' };
  return found(id, node, [entry, ...args], { source: sourceOf(folder, context), version: packageVersion(folder, context.platform), ...extra });
}

function resolveCpp(context) {
  const program = findOnPath('clangd', context);
  return program ? found('clangd', program) : NOT_FOUND;
}

function resolveRust(context) {
  const program = findOnPath('rust-analyzer', context);
  if (!program) return NOT_FOUND;
  // Its own build folder (`target/rust-analyzer`), so it never holds the lock a build or a
  // test run of the project is waiting for.
  const options = { cargo: { targetDir: true } };
  return found('rust-analyzer', program, [], { initializationOptions: options, settings: { 'rust-analyzer': options } });
}

function resolvePython(context) {
  // A pip install is a program of its own; an npm install is a script for Node.
  const program = findOnPath('pyright-langserver', context);
  if (program) return found('pyright', program, ['--stdio']);
  const folder = findPackage('pyright', 'pyright-langserver', context);
  return (folder && nodeServer('pyright', folder, 'langserver.index.js', ['--stdio'], context)) || NOT_FOUND;
}

function resolveTypescript(context) {
  const api = pathApi(context.platform);
  const typescript = findPackage('typescript', 'tsc', context);
  // TypeScript 7 and later is its own language server.
  if (typescript && packageMajor(typescript, context.platform) >= 7) {
    const [major, minor] = packageVersion(typescript, context.platform).split('.');
    const native = nodeServer('typescript', typescript, api.join('bin', 'tsc'), ['--lsp', '--stdio'], context, { label: `TypeScript ${major}.${minor}` });
    if (native) return native;
  }
  const wrapper = findPackage('typescript-language-server', 'typescript-language-server', context);
  if (!wrapper) return NOT_FOUND;
  const tsserver = typescript ? api.join(typescript, 'lib', 'tsserver.js') : '';
  const extra = isFile(tsserver) ? { initializationOptions: { tsserver: { path: tsserver } } } : {};
  return nodeServer('typescript-language-server', wrapper, api.join('lib', 'cli.mjs'), ['--stdio'], context, extra) || NOT_FOUND;
}

const RESOLVERS = Object.freeze({ cpp: resolveCpp, python: resolvePython, typescript: resolveTypescript, rust: resolveRust });

// The program the owner set for a language: an absolute path to an existing file that is
// not a shell script, with plain string arguments.
function resolveOverride(language, override, platform) {
  const api = pathApi(platform);
  const program = typeof override?.program === 'string' ? override.program : '';
  const args = override?.args ?? [];
  if (!program || !api.isAbsolute(program)) return { ok: false, code: 'bad_override' };
  if (!Array.isArray(args) || args.length > MAX_ARGS
    || args.some((arg) => typeof arg !== 'string' || arg.length > MAX_ARG_CHARS || arg.includes('\u0000'))) {
    return { ok: false, code: 'bad_override' };
  }
  if (platform === 'win32' && /\.(cmd|bat)$/iu.test(program)) return { ok: false, code: 'unsupported_program' };
  if (!isFile(program)) return NOT_FOUND;
  return found(`${language}-custom`, program, [...args], { label: api.basename(program), source: 'custom' });
}

/**
 * How the language server for `language` is started in `root`.
 *
 * @param {object} options
 * @param {string} options.root the project folder
 * @param {string} options.language one of LANGUAGES
 * @param {object} [options.env] the environment the server will run in (its PATH is searched)
 * @param {Record<string, {program: string, args?: string[]}>} [options.overrides] owner-set programs by language
 * @param {boolean} [options.refresh] true to search again and replace the answer remembered for 60 s
 * @param {boolean} [options.projectLocal] false for a server the agent starts (owner decision,
 *   2026-12-08): the project's own `node_modules` is not searched, and a program or script
 *   inside the project is refused, because the agent can write those files
 * @returns {{ok: true, server: {id: string, program: string, args: string[], initializationOptions: object|null, settings: object|null,
 *     label: string, version: string, source: 'project'|'path'|'custom', memoryLimitMb: number, idleMs: number}}
 *   | {ok: false, code: 'unsupported_language'|'not_found'|'node_not_found'|'bad_override'|'unsupported_program'|'project_local_server'}}
 */
function resolveLanguageServer(options = {}) {
  const { root, language, env = process.env, platform = process.platform, overrides = null, projectLocal = true, refresh = false } = options;
  if (!LANGUAGES.includes(language)) return { ok: false, code: 'unsupported_language' };
  const override = overrides && Object.hasOwn(overrides, language) ? overrides[language] : null;
  const parts = [platform, String(env?.PATH ?? env?.Path ?? ''), typeof root === 'string' ? root : '', language, projectLocal, override];
  return serverProbes.run(resolveLanguageServer, parts, () => resolveLanguageServerNow({ root, language, env, platform, override, projectLocal }), { refresh });
}

function resolveLanguageServerNow({ root, language, env, platform, override, projectLocal }) {
  const resolved = override
    ? resolveOverride(language, override, platform)
    : RESOLVERS[language]({ root: typeof root === 'string' && projectLocal ? root : '', env, platform });
  if (resolved.ok && !projectLocal && typeof root === 'string' && root !== '') {
    const api = pathApi(platform);
    const tsserver = resolved.server.initializationOptions?.tsserver?.path;
    const inside = (file) => typeof file === 'string' && api.isAbsolute(file) && sourceOf(file, { root, platform }) === 'project';
    if ([resolved.server.program, ...resolved.server.args, tsserver].some(inside)) return { ok: false, code: 'project_local_server' };
  }
  return resolved.ok ? { ok: true, server: { ...resolved.server, ...LIMITS[language] } } : resolved;
}

// Row 224 C2: the owner's program for each language, from the Workspace preferences
// (`lspProgramCpp` and so on; workspace-ide-config-schema.js has already cleaned them).
const PREFERENCE_KEYS = Object.freeze({ cpp: 'lspProgramCpp', python: 'lspProgramPython', typescript: 'lspProgramTypescript', rust: 'lspProgramRust' });

/** `{ language: { program } }` for every language the owner set a program for. */
function overridesFromPreferences(preferences) {
  const overrides = {};
  for (const language of LANGUAGES) {
    const program = preferences?.[PREFERENCE_KEYS[language]];
    if (typeof program === 'string' && program !== '') overrides[language] = { program };
  }
  return overrides;
}

/** The language a `languageId` belongs to, or null. */
function languageOfId(languageId) {
  return LANGUAGES.find((language) => LANGUAGE_IDS[language].includes(languageId)) || null;
}

module.exports = { LANGUAGES, LANGUAGE_IDS, LIMITS, PREFERENCE_KEYS, createProbeMemo, languageOfId, overridesFromPreferences, resolveLanguageServer };
