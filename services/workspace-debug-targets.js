'use strict';
// Row 224 C7 (the workspace IDE toolchains plan, section 7): which run
// targets can be debugged, and the debug host's launch shape for one of them.
//
// A target comes from workspace-targets.js (already rebuilt from the helper's untrusted
// reply) and is expanded there (variables replaced, the folder made absolute and kept in
// the root). This module only maps that result to `{ languageId, program, args, cwd }` with
// the program and folder project-relative; the debug host then checks both by real path.
//
//   vscode-launch   the entry's `type` picks the adapter (debugpy, Node, lldb-dap or gdb);
//                   its program and arguments as written
//   cmake-file-api  the built executable (C or C++), no arguments
//   cargo           `run --bin X` / `run --example X` becomes `target/debug/X` (or
//                   `target/debug/examples/X`), built first by the renderer
//
// Every other source (npm, just, pyproject, tasks.json, presets) runs through a shell or a
// tool and is not offered. A target's own environment entries are not applied: the debug
// launch carries no environment (the adapter has the project's), and the answer says so.

const path = require('node:path');

// A launch.json `type` to the language whose adapters debug it.
const LAUNCH_TYPES = Object.freeze({
  python: 'python',
  debugpy: 'python',
  node: 'javascript',
  'pwa-node': 'javascript',
  node2: 'javascript',
  lldb: 'cpp',
  'lldb-dap': 'cpp',
  'lldb-vscode': 'cpp',
  codelldb: 'cpp',
  cppdbg: 'cpp',
  gdb: 'cpp',
});

const CARGO_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

/** How a target would be debugged: `{ ok: true, languageId }` or `{ ok: false, code }`, without expanding it. */
function debugKindOf(target) {
  if (!target || target.kind !== 'run') return { ok: false, code: 'not_debuggable' };
  if (target.source === 'vscode-launch') {
    const type = String(target.debug?.type || '');
    if (target.debug?.request !== 'launch' || !Array.isArray(target.argv)) return { ok: false, code: 'not_debuggable' };
    return Object.hasOwn(LAUNCH_TYPES, type) ? { ok: true, languageId: LAUNCH_TYPES[type] } : { ok: false, code: 'unsupported_debugger' };
  }
  if (target.source === 'cmake-file-api' && Array.isArray(target.argv) && target.argv.length === 1) return { ok: true, languageId: 'cpp' };
  if (target.source === 'cargo' && cargoBinary(target.argv)) return { ok: true, languageId: 'rust' };
  return { ok: false, code: 'not_debuggable' };
}

// `cargo run -p P --bin X` or `--example X`: the built file's place under `target/debug`.
function cargoBinary(argv) {
  if (!Array.isArray(argv) || argv[0] !== 'cargo' || argv[1] !== 'run') return null;
  for (const [flag, folder] of [['--bin', ''], ['--example', 'examples/']]) {
    const at = argv.indexOf(flag);
    if (at > 1 && CARGO_NAME_RE.test(String(argv[at + 1] || ''))) return `target/debug/${folder}${argv[at + 1]}`;
  }
  return null;
}

/**
 * The launch for one target: `{ ok: true, languageId, program, args, cwd?, envIgnored }` with
 * `program` and `cwd` project-relative (`/` separators), or `{ ok: false, code }`.
 * @param {object} target as workspace-targets.js rebuilt it
 * @param {object} expanded the same target after workspace-targets.js `expand` (absolute cwd), or null
 * @param {{ root: string, platform?: string }} where
 */
function launchForTarget(target, expanded, { root, platform = process.platform } = {}) {
  const kind = debugKindOf(target);
  if (!kind.ok) return kind;
  if (!expanded || !Array.isArray(expanded.argv)) return { ok: false, code: 'target_unusable' };
  const impl = platform === 'win32' ? path.win32 : path.posix;
  const rootAbs = impl.resolve(root);
  const relativeOf = (absolute) => {
    const relative = impl.relative(rootAbs, absolute);
    if (relative === '') return '.';
    if (relative === '..' || relative.startsWith(`..${impl.sep}`) || impl.isAbsolute(relative)) return null;
    return relative.split(impl.sep).join('/');
  };
  const cwd = relativeOf(impl.resolve(expanded.cwd));
  if (cwd === null) return { ok: false, code: 'outside_project' };
  let program;
  let args = [];
  if (target.source === 'cargo') {
    // Cargo puts `target/` at the workspace root; the project root is assumed to be it.
    program = cargoBinary(target.argv) + (platform === 'win32' ? '.exe' : '');
  } else {
    // A relative program is read from the project root, as the helper resolved the folder.
    program = relativeOf(impl.resolve(rootAbs, expanded.argv[0]));
    args = expanded.argv.slice(1);
  }
  if (!program || program === '.') return { ok: false, code: 'outside_project' };
  const launch = { ok: true, languageId: kind.languageId, program, args, envIgnored: Object.keys(expanded.env || {}).length > 0 };
  if (cwd !== '.') launch.cwd = cwd;
  return launch;
}

module.exports = { debugKindOf, launchForTarget, LAUNCH_TYPES };
