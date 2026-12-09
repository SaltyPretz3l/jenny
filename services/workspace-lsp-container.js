'use strict';

// Row 224 Track D, slice D3 (the workspace IDE toolchains plan, section 8):
// language servers that run inside the project's open dev container.
//
// `resolveContainerServer` looks the server up once per start with one `exec` per name (an
// `exec` costs about 0.85 s, so never per request). The owner's own server programs are
// programs on this PC and mean nothing in a container, so none is used here.
//
// `createWireMapper` renames the files in a message between this PC and the container: only
// the fields that are known to hold a file URI or a path are touched, so document text,
// messages and labels pass unchanged even when they look like a URI. Anything outside the
// project has no name in the container, and a message that names such a file is refused.
//
// Everything the container returns is untrusted: its answers are checked for type and size
// before use, and a message from the server is rebuilt rather than changed in place.

const path = require('node:path');

const { LIMITS } = require('./workspace-lsp-servers');

const LOOKUP_TIMEOUT_MS = 15000;
const MAX_PROGRAM_CHARS = 1024;
const MAX_DEPTH = 64;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/u;
const FILE_SCHEME_RE = /^file:/iu;
const URI_KEYS = new Set(['uri', 'targetUri', 'rootUri', 'scopeUri', 'oldUri', 'newUri', 'baseUri']);

// The servers looked for in a container, by language: the program's name, then how it is
// started. The same options as on this PC for rust-analyzer.
const RUST_OPTIONS = Object.freeze({ cargo: Object.freeze({ targetDir: true }) });
const CANDIDATES = Object.freeze({
  cpp: [{ id: 'clangd', name: 'clangd', args: [] }],
  rust: [{ id: 'rust-analyzer', name: 'rust-analyzer', args: [], initializationOptions: RUST_OPTIONS, settings: { 'rust-analyzer': RUST_OPTIONS } }],
  python: [{ id: 'pyright', name: 'pyright-langserver', args: ['--stdio'] }],
  typescript: [{ id: 'typescript-language-server', name: 'typescript-language-server', args: ['--stdio'] }],
});

// The absolute POSIX path `command -v` printed on its first line, or null.
function programFrom(stdout) {
  if (typeof stdout !== 'string') return null;
  const line = stdout.split('\n', 1)[0];
  return line.startsWith('/') && line.length <= MAX_PROGRAM_CHARS && !CONTROL_RE.test(line) ? line : null;
}

function isInside(program, folder) {
  const clean = path.posix.normalize(folder).replace(/\/+$/u, '');
  const normal = path.posix.normalize(program);
  return normal === clean || normal.startsWith(`${clean}/`);
}

/**
 * Finds the language server for `language` in the open dev container.
 *
 * @param {object} options
 * @param {string} options.language one of cpp, rust, python, typescript
 * @param {(command: string[], options: {timeoutMs: number}) => Promise<object>} options.exec runs a command in the container
 * @param {string} options.workspaceFolder the project's folder inside the container
 * @param {boolean} [options.projectLocal] false for a server only the agent asked for: a program inside the project is refused
 * @returns {Promise<{ok: true, server: object} | {ok: false, code: 'unsupported_language'|'not_found'|'container_unavailable'|'project_local_server'}>}
 */
async function resolveContainerServer({ language, exec, workspaceFolder, projectLocal = true } = {}) {
  const candidates = Object.hasOwn(CANDIDATES, language) ? CANDIDATES[language] : null;
  if (!candidates) return { ok: false, code: 'unsupported_language' };
  for (const candidate of candidates) {
    let answer;
    try {
      answer = await exec(['sh', '-c', 'command -v "$1"', 'sh', candidate.name], { timeoutMs: LOOKUP_TIMEOUT_MS });
    } catch (_error) {
      return { ok: false, code: 'container_unavailable' };
    }
    if (answer?.ok !== true) return { ok: false, code: 'container_unavailable' };
    const program = answer.code === 0 ? programFrom(answer.stdout) : null;
    if (!program) continue;
    if (!projectLocal && isInside(program, String(workspaceFolder || '/'))) return { ok: false, code: 'project_local_server' };
    return {
      ok: true,
      server: {
        id: candidate.id,
        program,
        args: [...candidate.args],
        initializationOptions: structuredClone(candidate.initializationOptions ?? null),
        settings: structuredClone(candidate.settings ?? null),
        label: candidate.id,
        version: '',
        source: 'container',
        ...LIMITS[language],
      },
    };
  }
  return { ok: false, code: 'not_found' };
}

const REFUSED = new Error('outside_container');
const DROPPED = Symbol('dropped');

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// A copy of `value` with the URIs and the path renamed by `rules`. `rules.deep()` answers for
// a part nested deeper than MAX_DEPTH: it throws (a refusal) or returns DROPPED.
function rebuild(value, depth, rules, keysAreUris = false) {
  const nested = Array.isArray(value) || isPlainObject(value);
  if (!nested) return value;
  if (depth > MAX_DEPTH) return rules.deep();
  if (Array.isArray(value)) {
    return value.map((item) => {
      const copy = rebuild(item, depth + 1, rules);
      return copy === DROPPED ? null : copy;
    });
  }
  const entries = [];
  for (const [key, item] of Object.entries(value)) {
    let copy;
    if (URI_KEYS.has(key) && typeof item === 'string') copy = rules.uri(item);
    else if (key === 'rootPath' && typeof item === 'string') copy = rules.path(item);
    else copy = rebuild(item, depth + 1, rules, key === 'changes');
    if (copy !== DROPPED) entries.push([keysAreUris ? rules.uri(key) : key, copy]);
  }
  // `fromEntries` defines each property, so a key named `__proto__` stays a plain key.
  return Object.fromEntries(entries);
}

/**
 * Renames files in the messages between this PC and the container.
 *
 * @param {{uriToContainer: Function, uriToHost: Function, toContainer: Function, toHost: Function}} paths a createContainerPaths mapper
 * @returns {{outgoing: (message: object) => {ok: true, message: object} | {ok: false, code: 'outside_container'}, incoming: (message: object) => object}}
 */
function createWireMapper(paths) {
  const toContainer = {
    uri(uri) {
      if (!FILE_SCHEME_RE.test(uri)) return uri;
      const mapped = paths.uriToContainer(uri);
      if (mapped === null) throw REFUSED;
      return mapped;
    },
    path(file) {
      const mapped = paths.toContainer(file);
      if (mapped === null) throw REFUSED;
      return mapped;
    },
    deep() { throw REFUSED; },
  };
  const toHost = {
    uri: (uri) => paths.uriToHost(FILE_SCHEME_RE.test(uri) ? uri.replace(FILE_SCHEME_RE, 'file:') : uri),
    path: (file) => paths.toHost(file) ?? '',
    deep: () => DROPPED,
  };
  return Object.freeze({
    outgoing(message) {
      try {
        return { ok: true, message: rebuild(message, 0, toContainer) };
      } catch (error) {
        if (error !== REFUSED) throw error;
        return { ok: false, code: 'outside_container' };
      }
    },
    // Never throws: this runs inside the helper client's event dispatch, on a server's own text.
    incoming(message) {
      try {
        const copy = rebuild(message, 0, toHost);
        return copy === DROPPED ? null : copy;
      } catch (_error) {
        return null;
      }
    },
  });
}

module.exports = { createWireMapper, resolveContainerServer };
