'use strict';

// Row 224 Track D, slice D3 (the workspace IDE toolchains plan, section 8):
// the debugger's adapter inside the open dev container.
//
// `resolveContainerAdapter` looks the adapter up in the container with the container tools'
// `exec`, once per kind and once per start (one `exec` costs about 0.85 s). The owner's own
// adapter programs are programs on this PC and are not used here. Node is refused: its
// inspector adapter runs on this PC and cannot reach a process in the container.
//
// `createPathMapper` rewrites the file paths in the debug protocol between this PC and the
// container, both ways. Only the fields that carry a file are touched (a `source`'s `path`,
// the `path` of each of `sources`, and `program` and `cwd` of a launch or attach); program
// arguments, expressions, output text and names pass unchanged. What the container sends
// is untrusted: a path outside the workspace folder never becomes a path on this PC, it
// comes back under `jenny-container:`.

const path = require('node:path');

const { ADAPTER_ARGS, HINTS, adapter, failure, kindsForLanguage } = require('./workspace-dap-adapters');
const { UNMAPPED_SCHEME } = require('./workspace-container-paths');

const LOOKUP_TIMEOUT_MS = 15000;
const MAX_ADAPTER_PATH_CHARS = 1024;
const MAX_UNMAPPED_CHARS = 1024;
const MAX_DEPTH = 32;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

// The command that prints the program of each kind's adapter in the container, and nothing
// else when there is none. Python also needs `debugpy` to import.
const LOOKUP = Object.freeze({
  python: ['sh', '-c', 'for p in python3 python; do if command -v "$p" >/dev/null 2>&1 && "$p" -c "import debugpy" >/dev/null 2>&1; then command -v "$p"; exit 0; fi; done; exit 1'],
  lldb: ['sh', '-c', 'command -v lldb-dap || command -v lldb-vscode'],
  gdb: ['sh', '-c', 'command -v gdb'],
});

const isPlain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// The first line of the answer when it is an absolute POSIX path of sane size, else null.
function foundProgram(answer) {
  if (!answer || answer.ok !== true || answer.code !== 0 || typeof answer.stdout !== 'string') return null;
  const line = answer.stdout.split('\n')[0];
  return line.startsWith('/') && line.length <= MAX_ADAPTER_PATH_CHARS && !CONTROL_RE.test(line) ? line : null;
}

function adapterFor(kind, program) {
  switch (kind) {
    case 'python': return adapter(kind, 'adapter', program, [...ADAPTER_ARGS.python], 'debugpy', 'container');
    case 'lldb': return adapter(kind, 'adapter', program, [], path.posix.basename(program), 'container');
    default: return adapter(kind, 'adapter', program, [...ADAPTER_ARGS.gdb], 'gdb', 'container');
  }
}

/**
 * The first debug adapter found in the container for a language.
 *
 * @param {object} options
 * @param {string} options.languageId a Monaco language id
 * @param {(command: string[], options: {timeoutMs: number}) => Promise<{ok: boolean, code?: number, stdout?: string}>} options.exec
 * @returns {Promise<{ok: true, adapter: object} | {ok: false, code: 'unsupported_language'|'not_found'|'not_in_container'|'container_unavailable', hint: string|null}>}
 */
async function resolveContainerAdapter({ languageId, exec } = {}) {
  const kinds = kindsForLanguage(languageId);
  if (kinds.length === 0) return failure('unsupported_language');
  for (const kind of kinds) {
    if (!Object.hasOwn(LOOKUP, kind)) return failure('not_in_container');
    let answer;
    try {
      answer = await exec([...LOOKUP[kind]], { timeoutMs: LOOKUP_TIMEOUT_MS });
    } catch (_error) {
      return failure('container_unavailable');
    }
    if (!answer || answer.ok !== true) return failure('container_unavailable');
    const program = foundProgram(answer);
    if (program) return adapterFor(kind, program);
  }
  return failure('not_found', HINTS[kinds[0]]);
}

class Refused extends Error {}

// A copy of `value` with the file fields translated by `map` (which throws `Refused` for a
// path it will not carry).
function walk(value, depth, map) {
  if (depth > MAX_DEPTH) throw new Refused('too deep');
  if (Array.isArray(value)) return value.map((item) => walk(item, depth + 1, map));
  if (!isPlain(value)) return value;
  const copy = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === '__proto__') continue;
    let next = walk(item, depth + 1, map);
    if (key === 'source') next = withPath(next, map);
    else if (key === 'sources' && Array.isArray(next)) next = next.map((entry) => withPath(entry, map));
    copy[key] = next;
  }
  return copy;
}

function withPath(source, map) {
  return isPlain(source) && typeof source.path === 'string' ? { ...source, path: map(source.path) } : source;
}

function translate(message, map) {
  const copy = walk(message, 0, map);
  if (isPlain(copy) && copy.type === 'request' && (copy.command === 'launch' || copy.command === 'attach') && isPlain(copy.arguments)) {
    const args = { ...copy.arguments };
    for (const key of ['program', 'cwd']) {
      if (typeof args[key] === 'string') args[key] = map(args[key]);
    }
    copy.arguments = args;
  }
  return copy;
}

/**
 * @param {{toContainer: (hostPath: string) => string|null, toHost: (containerPath: string) => string|null}} paths
 *   a `createContainerPaths` mapper
 */
function createPathMapper(paths) {
  const toContainer = (hostPath) => {
    const inside = paths.toContainer(hostPath);
    if (typeof inside !== 'string') throw new Refused('outside');
    return inside;
  };
  const toHost = (containerPath) => {
    const mapped = paths.toHost(containerPath);
    return typeof mapped === 'string' ? mapped : `${UNMAPPED_SCHEME}${containerPath.slice(0, MAX_UNMAPPED_CHARS)}`;
  };
  return {
    /** A message for the adapter, paths as the container names them; a path with no name there refuses the whole message. */
    outgoing(message) {
      try {
        return { ok: true, message: translate(message, toContainer) };
      } catch (error) {
        if (error instanceof Refused) return { ok: false, code: 'outside_container' };
        throw error;
      }
    },
    /** A message from the adapter, paths as this PC names them (or under `jenny-container:`); one nested too deep is dropped (null). */
    incoming(message) {
      try {
        return translate(message, toHost);
      } catch (_error) {
        return null; // too deep, or anything else: an adapter's message never throws in the event dispatch
      }
    },
  };
}

module.exports = { createPathMapper, resolveContainerAdapter };
