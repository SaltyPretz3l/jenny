'use strict';
// Row 224 Track B (the workspace IDE toolchains plan, section 6):
// a thin client over the jenny-toolchain helper's read-only `targets.discover`.
//
// discover(root) asks the helper for the build, run and test targets a project's files
// declare and checks the reply again here: the helper's output is untrusted, so every
// target is rebuilt from known fields and dropped when anything is off. expand(target)
// turns one target into something a later slice can start: the variables the helper left
// in the text are replaced, and the working directory is made absolute and kept inside
// the root. `${env:NAME}` is never replaced here: it stays in the text and its name is
// listed in `envRefs`, so views and logs never show a value (it is replaced when a
// process starts). Nothing here logs a label, a command or a path, only counts.

const path = require('node:path');

const KINDS = new Set(['build', 'run', 'test', 'configure']);
const SOURCES = new Set(['npm', 'pyproject', 'just', 'cargo', 'cmake-presets', 'cmake-file-api', 'vscode-tasks', 'vscode-launch']);
const STATUSES = new Set(['ok', 'skipped', 'error']);
const MATCHERS = new Set(['gcc', 'msCompile', 'rustc', 'tsc', 'eslint-stylish']);

// These match the helper's bounds (native/jenny-toolchain/src/targets/mod.rs).
const MAX_TARGETS = 500;
const MAX_SOURCES = 400;
const MAX_NAME_BYTES = 200;
const MAX_ID_BYTES = 700;
const MAX_PATH_BYTES = 260;
const MAX_STRING_BYTES = 4096;
const MAX_COMMAND_BYTES = 8192;
const MAX_ARGV = 128;
const MAX_LIST = 64;
const MAX_SHORT_BYTES = 64;

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const REASON_RE = /^[a-z_]{1,40}$/;
const ENV_REF_RE = /\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;
// Any `${` that is not an `${env:NAME}` reference.
const OTHER_VARIABLE_RE = /\$\{(?!env:[A-Za-z_][A-Za-z0-9_]*\})/;

// Characters a shell acts on inside an unquoted word.
const SHELL_ACTIVE_RE = /[;&|<>`$"'^%!\r\n]/;

const TOKEN_ROOT = '${workspaceFolder}';
const TOKEN_FILE = '${file}';
const TOKEN_BASENAME = '${fileBasenameNoExtension}';

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// Control characters (Unicode category Cc), as the helper counts them.
function hasControl(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

function text(value, maxBytes, { empty = false } = {}) {
  return typeof value === 'string'
    && (empty || value !== '')
    && Buffer.byteLength(value, 'utf8') <= maxBytes
    && !hasControl(value);
}

// A root-relative path with `/` separators: `.`, or segments with no empty part, `.`
// or `..`; never absolute and never a drive path.
function relativePath(value, { allowDot }) {
  if (!text(value, MAX_PATH_BYTES)) return false;
  if (value === '.') return allowDot;
  if (value.includes('\\') || value.startsWith('/') || /^[A-Za-z]:/.test(value)) return false;
  return value.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

function validEnv(value) {
  if (!isPlainObject(value)) return false;
  const entries = Object.entries(value);
  return entries.length <= MAX_LIST
    && entries.every(([name, item]) => ENV_NAME_RE.test(name) && text(item, MAX_STRING_BYTES, { empty: true }));
}

function validArgv(value) {
  return Array.isArray(value)
    && value.length >= 1 && value.length <= MAX_ARGV
    && value.every((item) => text(item, MAX_STRING_BYTES, { empty: true }))
    && value[0] !== '';
}

// The target rebuilt from the fields it may have, or null when any of them is off.
function readTarget(raw) {
  if (!isPlainObject(raw)) return null;
  if (!text(raw.id, MAX_ID_BYTES) || !text(raw.label, MAX_NAME_BYTES)) return null;
  if (!KINDS.has(raw.kind) || !SOURCES.has(raw.source)) return null;
  if (!relativePath(raw.file, { allowDot: false }) || !relativePath(raw.cwd, { allowDot: true })) return null;
  const hasArgv = raw.argv !== undefined;
  const hasCommand = raw.command !== undefined;
  if (hasArgv === hasCommand) return null;
  if (hasArgv ? !validArgv(raw.argv) : !text(raw.command, MAX_COMMAND_BYTES)) return null;
  const target = {
    id: raw.id, label: raw.label, kind: raw.kind,
    cwd: raw.cwd, source: raw.source, file: raw.file,
  };
  if (hasArgv) target.argv = [...raw.argv];
  else target.command = raw.command;
  if (raw.problemMatcher !== undefined) {
    if (!MATCHERS.has(raw.problemMatcher)) return null;
    target.problemMatcher = raw.problemMatcher;
  }
  if (raw.env !== undefined) {
    if (!validEnv(raw.env)) return null;
    target.env = { ...raw.env };
  }
  if (raw.dependsOn !== undefined) {
    const list = raw.dependsOn;
    if (!Array.isArray(list) || list.length > MAX_LIST || !list.every((item) => text(item, MAX_NAME_BYTES))) return null;
    target.dependsOn = [...list];
  }
  if (raw.group !== undefined) {
    if (!text(raw.group, MAX_SHORT_BYTES)) return null;
    target.group = raw.group;
  }
  if (raw.debug !== undefined) {
    const debug = raw.debug;
    if (raw.source !== 'vscode-launch' || !isPlainObject(debug)
      || !text(debug.type, MAX_SHORT_BYTES) || !text(debug.request, MAX_SHORT_BYTES)) return null;
    target.debug = { type: debug.type, request: debug.request };
  }
  // The build folder of a CMake configure preset; a value that is off is dropped and the
  // target stays.
  if (raw.source === 'cmake-presets' && raw.kind === 'configure' && relativePath(raw.cmakeBuildDir, { allowDot: false })) {
    target.cmakeBuildDir = raw.cmakeBuildDir;
  }
  return target;
}

// One source entry rebuilt, or null.
function readSource(raw) {
  if (!isPlainObject(raw) || !SOURCES.has(raw.source) || !STATUSES.has(raw.status)) return null;
  if (raw.file !== '' && !relativePath(raw.file, { allowDot: false })) return null;
  const entry = { source: raw.source, file: raw.file, status: raw.status };
  if (raw.reason !== undefined) {
    if (typeof raw.reason !== 'string' || !REASON_RE.test(raw.reason)) return null;
    entry.reason = raw.reason;
  }
  if (raw.name !== undefined) {
    if (!text(raw.name, MAX_NAME_BYTES)) return null;
    entry.name = raw.name;
  }
  return entry;
}

function readReply(reply) {
  if (!isPlainObject(reply) || !Array.isArray(reply.targets)) return null;
  const targets = [];
  const seen = new Set();
  let overflow = false;
  for (const raw of reply.targets) {
    const target = readTarget(raw);
    if (!target || seen.has(target.id)) continue;
    if (targets.length >= MAX_TARGETS) {
      overflow = true;
      break;
    }
    seen.add(target.id);
    targets.push(target);
  }
  const sources = (Array.isArray(reply.sources) ? reply.sources : [])
    .map(readSource).filter(Boolean).slice(0, MAX_SOURCES);
  return {
    targets, sources, truncated: reply.truncated === true || overflow,
    dropped: reply.targets.length - targets.length,
  };
}

function envRefsOf(strings) {
  const names = [];
  for (const value of strings) {
    for (const match of value.matchAll(ENV_REF_RE)) {
      if (!names.includes(match[1])) names.push(match[1]);
    }
  }
  return names;
}

/**
 * @param {object} [deps]
 * @param {{ request: (method: string, params: object) => Promise<object> }} [deps.client]
 * @param {(level: string, event: string, fields: object) => void} [deps.logger]
 * @param {string} [deps.platform] the path rules `expand` follows
 */
function createWorkspaceTargets({ client, logger = () => {}, platform = process.platform } = {}) {
  const impl = platform === 'win32' ? path.win32 : path.posix;

  function log(level, event, fields) {
    try { logger(level, event, fields); } catch (_error) { /* a logger never breaks discovery */ }
  }

  async function discover(root) {
    if (typeof root !== 'string' || root === '' || !impl.isAbsolute(root)) return { ok: false, code: 'bad_params' };
    if (!client || typeof client.request !== 'function') return { ok: false, code: 'helper_unavailable' };
    let reply;
    try {
      reply = await client.request('targets.discover', { root });
    } catch (error) {
      const code = typeof error?.code === 'string' && error.code !== '' ? error.code.slice(0, 64) : 'discover_failed';
      log('WARN', 'workspace_targets.discover_failed', { code });
      return { ok: false, code };
    }
    const read = readReply(reply);
    if (!read) {
      log('WARN', 'workspace_targets.discover_failed', { code: 'bad_reply' });
      return { ok: false, code: 'bad_reply' };
    }
    log('INFO', 'workspace_targets.discovered', {
      count: read.targets.length, dropped: read.dropped, sources: read.sources.length, truncated: read.truncated,
    });
    return { ok: true, targets: read.targets, sources: read.sources, truncated: read.truncated };
  }

  // Leaves the File API query in the build folder of a CMake configure preset, so the
  // owner's next configure writes the reply the helper reads. Nothing is run.
  async function prepareConfigure(root, target) {
    const buildDir = readTarget(target)?.cmakeBuildDir;
    if (buildDir === undefined) return { ok: false, code: 'not_cmake' };
    if (typeof root !== 'string' || root === '' || !impl.isAbsolute(root)) return { ok: false, code: 'bad_params' };
    if (!client || typeof client.request !== 'function') return { ok: false, code: 'helper_unavailable' };
    try {
      const reply = await client.request('cmake.query', { root, buildDir });
      const created = reply?.created === true;
      log('INFO', 'workspace_targets.cmake_query', { created });
      return { ok: true, created };
    } catch (error) {
      const code = typeof error?.code === 'string' && error.code !== '' ? error.code.slice(0, 64) : 'cmake_query_failed';
      log('WARN', 'workspace_targets.cmake_query', { code });
      return { ok: false, code };
    }
  }

  // Whether `candidate` is the root or below it, by the platform's own path rules.
  function inside(rootAbs, candidate) {
    const relative = impl.relative(rootAbs, candidate);
    return relative === '' || (relative !== '..' && !relative.startsWith(`..${impl.sep}`) && !impl.isAbsolute(relative));
  }

  function expand(target, { root, file } = {}) {
    const clean = readTarget(target);
    if (!clean || typeof root !== 'string' || root === '' || !impl.isAbsolute(root)) return null;
    const rootAbs = impl.resolve(root);
    const cwd = impl.resolve(rootAbs, clean.cwd);
    if (!inside(rootAbs, cwd)) return null;
    let fileAbs = null;
    if (typeof file === 'string' && file !== '') {
      const resolved = impl.resolve(rootAbs, file);
      if (inside(rootAbs, resolved)) fileAbs = resolved;
    }
    let failed = false;
    // A shell line gets the paths as they are, so a path a shell would act on is refused.
    const shellLine = clean.command !== undefined;
    if (shellLine && [rootAbs, fileAbs].some((value) => value && SHELL_ACTIVE_RE.test(value))) {
      const uses = (token) => clean.command.includes(token);
      if (uses(TOKEN_ROOT) || uses(TOKEN_FILE) || uses(TOKEN_BASENAME)) return null;
    }
    const replace = (value) => {
      let out = value.replaceAll(TOKEN_ROOT, () => rootAbs);
      if (out.includes(TOKEN_FILE) || out.includes(TOKEN_BASENAME)) {
        if (!fileAbs) {
          failed = true;
          return value;
        }
        out = out.replaceAll(TOKEN_FILE, () => fileAbs)
          .replaceAll(TOKEN_BASENAME, () => impl.basename(fileAbs, impl.extname(fileAbs)));
      }
      if (OTHER_VARIABLE_RE.test(out)) failed = true;
      return out;
    };
    const result = { ...clean, cwd };
    if (clean.argv) result.argv = clean.argv.map(replace);
    if (clean.command !== undefined) result.command = replace(clean.command);
    if (clean.env) result.env = Object.fromEntries(Object.entries(clean.env).map(([name, value]) => [name, replace(value)]));
    if (failed) return null;
    result.envRefs = envRefsOf([
      ...(clean.argv || []), ...(clean.command === undefined ? [] : [clean.command]),
      ...Object.values(clean.env || {}),
    ]);
    return result;
  }

  return Object.freeze({ discover, expand, prepareConfigure });
}

module.exports = { createWorkspaceTargets, MAX_TARGETS, TARGET_KINDS: Object.freeze([...KINDS]) };
