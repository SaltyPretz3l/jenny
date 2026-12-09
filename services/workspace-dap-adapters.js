'use strict';

// Row 224 Track C, slice C5 (the workspace IDE toolchains plan, section 7):
// which program is the debug adapter for a language in a project, and the arguments of the
// DAP `launch` request for it.
//
// Owner decision D6: an adapter is found on the PATH of the project environment or is the
// program the owner set; it is never downloaded or installed. A missing one is reported
// with a code (`hint`) the renderer turns into an install hint.
//
// This module starts nothing and reads only file metadata of the program candidates.

const fs = require('node:fs');
const path = require('node:path');

const { findOnPath } = require('./backend/executable-on-path');

const KINDS = Object.freeze(['python', 'node', 'lldb', 'gdb']);
const LANGUAGE_KINDS = Object.freeze({
  python: Object.freeze(['python']),
  javascript: Object.freeze(['node']),
  typescript: Object.freeze(['node']),
  javascriptreact: Object.freeze(['node']),
  typescriptreact: Object.freeze(['node']),
  c: Object.freeze(['lldb', 'gdb']),
  cpp: Object.freeze(['lldb', 'gdb']),
  rust: Object.freeze(['lldb', 'gdb']),
});
// The owner's program for a kind, from the Workspace preferences. Node has none: it is the
// project's own `node`.
const PREFERENCE_KEYS = Object.freeze({ python: 'debugAdapterPython', lldb: 'debugAdapterLldb', gdb: 'debugAdapterGdb' });
const HINTS = Object.freeze({ python: 'install_debugpy', node: 'install_node', lldb: 'install_lldb_dap', gdb: 'install_gdb' });
// The arguments that start an adapter, here and in a dev container (workspace-dap-container.js).
const ADAPTER_ARGS = Object.freeze({ python: Object.freeze(['-m', 'debugpy.adapter']), gdb: Object.freeze(['--interpreter=dap', '--quiet']) });
const MAX_LAUNCH_ARGS = 256;
const MAX_LAUNCH_ARG_CHARS = 4096;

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

/** The kinds of debug adapter for a Monaco language id, in preference order. */
function kindsForLanguage(languageId) {
  return typeof languageId === 'string' && Object.hasOwn(LANGUAGE_KINDS, languageId) ? [...LANGUAGE_KINDS[languageId]] : [];
}

/** `{ kind: { program } }` for every kind the owner set a program for. */
function overridesFromPreferences(preferences) {
  const overrides = {};
  for (const [kind, key] of Object.entries(PREFERENCE_KEYS)) {
    const program = preferences?.[key];
    if (typeof program === 'string' && program !== '') overrides[kind] = { program };
  }
  return overrides;
}

// The directories of the PATH that are not a Windows Store alias folder. Its `python.exe`
// opens the Store instead of running, so it is never a candidate.
function pathDirectories(env, platform) {
  const raw = String(env?.PATH ?? env?.Path ?? '');
  const api = pathApi(platform);
  return raw.split(platform === 'win32' ? ';' : ':')
    .map((entry) => entry.replace(/^"|"$/gu, ''))
    .filter((entry) => entry && api.isAbsolute(entry) && !entry.split(/[\\/]+/u).some((part) => part.toLowerCase() === 'windowsapps'));
}

// The first `name` on the PATH outside the Store alias folder, or null.
function findProgram(name, { env, platform }) {
  for (const directory of pathDirectories(env, platform)) {
    const program = findOnPath(name, { env: { PATH: directory }, platform });
    if (program) return program;
  }
  return null;
}

function failure(code, hint = null) {
  return { ok: false, code, hint };
}

function adapter(kind, mode, program, args, label, source = 'path') {
  return { ok: true, adapter: { kind, mode, program, args, label, source } };
}

// The program the owner set: an absolute path to an existing file that is not a shell
// script. Its arguments belong to the kind, so none are accepted.
function resolveOverride(kind, override, platform) {
  const program = typeof override?.program === 'string' ? override.program : '';
  if (!program || !pathApi(platform).isAbsolute(program)) return failure('bad_override');
  if (platform === 'win32' && /\.(cmd|bat)$/iu.test(program)) return failure('unsupported_program');
  if (!isFile(program)) return failure('not_found', HINTS[kind]);
  return { program, label: pathApi(platform).basename(program) };
}

// The program and label for a kind: the owner's, else the first of `candidates`
// ([name, label]) found on the PATH.
function locate(kind, candidates, context) {
  const override = context.overrides && Object.hasOwn(context.overrides, kind) ? context.overrides[kind] : null;
  if (override && PREFERENCE_KEYS[kind]) {
    const set = resolveOverride(kind, override, context.platform);
    return set.ok === false ? set : { ...set, source: 'custom' };
  }
  for (const [name, label] of candidates) {
    const program = findProgram(name, context);
    if (program) return { program, label, source: 'path' };
  }
  return failure('not_found', HINTS[kind]);
}

/**
 * The debug adapter of `kind` in the environment `env`.
 *
 * @param {object} options
 * @param {'python'|'node'|'lldb'|'gdb'} options.kind
 * @param {object} [options.env] the environment the debuggee runs in (its PATH is searched)
 * @param {Record<string, {program: string}>} [options.overrides] owner-set programs by kind
 * @returns {{ok: true, adapter: {kind: string, mode: 'adapter'|'inspector', program: string, args: string[], label: string, source: 'path'|'custom'}}
 *   | {ok: false, code: 'unsupported_kind'|'not_found'|'bad_override'|'unsupported_program', hint: string|null}}
 */
function resolveDebugAdapter({ kind, env = process.env, platform = process.platform, overrides = null } = {}) {
  if (!KINDS.includes(kind)) return failure('unsupported_kind');
  const context = { env, platform, overrides };
  const candidates = {
    python: platform === 'win32' ? [['python', 'debugpy']] : [['python', 'debugpy'], ['python3', 'debugpy']],
    node: [['node', 'Node.js']],
    lldb: [['lldb-dap', 'lldb-dap'], ['lldb-vscode', 'lldb-vscode']],
    gdb: [['gdb', 'gdb']],
  }[kind];
  // Node ignores an override: it is the project's own `node`.
  const found = locate(kind, candidates, kind === 'node' ? { ...context, overrides: null } : context);
  if (found.ok === false) return found;
  // An owner-set lldb program is named by its file; python and gdb keep their adapter's name.
  const label = found.source === 'custom' && kind !== 'lldb' ? candidates[0][1] : found.label;
  switch (kind) {
    case 'python': return adapter(kind, 'adapter', found.program, [...ADAPTER_ARGS.python], label, found.source);
    case 'node': return adapter(kind, 'inspector', found.program, [], label);
    case 'lldb': return adapter(kind, 'adapter', found.program, [], label, found.source);
    default: return adapter(kind, 'adapter', found.program, [...ADAPTER_ARGS.gdb], label, found.source);
  }
}

/** The first adapter that can be found for a language, else the first kind's failure. */
function resolveAdapterForLanguage({ languageId, env, platform, overrides } = {}) {
  const kinds = kindsForLanguage(languageId);
  if (kinds.length === 0) return failure('unsupported_language');
  let first = null;
  for (const kind of kinds) {
    const resolved = resolveDebugAdapter({ kind, env, platform, overrides });
    if (resolved.ok) return resolved;
    first = first || resolved;
  }
  return first;
}

function badLaunch(message) {
  return Object.assign(new TypeError(message), { code: 'bad_launch' });
}

function checkLaunch(args, env) {
  if (!Array.isArray(args) || args.length > MAX_LAUNCH_ARGS
    || args.some((arg) => typeof arg !== 'string' || arg.length > MAX_LAUNCH_ARG_CHARS || arg.includes('\u0000'))) {
    throw badLaunch('launch arguments must be at most 256 plain strings');
  }
  const plain = env !== null && typeof env === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(env));
  if (!plain || Object.entries(env).some(([name, value]) => !name || name.includes('=') || name.includes('\u0000') || typeof value !== 'string' || value.includes('\u0000'))) {
    throw badLaunch('launch environment must be an object of strings');
  }
}

/**
 * The `arguments` of the DAP `launch` request for an adapter of `kind`. `program` and `cwd`
 * are absolute paths the caller has already checked.
 */
function launchArguments(kind, { program, args = [], cwd, env = {}, stopOnEntry = false } = {}) {
  if (!KINDS.includes(kind)) throw Object.assign(new TypeError('unsupported debug adapter kind'), { code: 'unsupported_kind' });
  checkLaunch(args, env);
  const base = { program, args: [...args], cwd };
  switch (kind) {
    case 'python':
      return { ...base, env: { ...env }, console: 'internalConsole', redirectOutput: true, justMyCode: true, stopOnEntry, showReturnValue: true };
    case 'node':
      return { ...base, env: { ...env }, stopOnEntry };
    case 'lldb':
      return { ...base, env: Object.keys(env).sort().map((name) => `${name}=${env[name]}`), stopOnEntry };
    default:
      return { ...base, env: { ...env }, stopAtBeginningOfMainSubprogram: stopOnEntry };
  }
}

module.exports = { ADAPTER_ARGS, HINTS, KINDS, PREFERENCE_KEYS, adapter, failure, kindsForLanguage, resolveDebugAdapter, resolveAdapterForLanguage, launchArguments, overridesFromPreferences };
