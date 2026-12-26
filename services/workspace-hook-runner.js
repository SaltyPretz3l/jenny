'use strict';
// Row 244 project hooks: starts one hook process, hands it JSON on stdin, reads its answer
// and bounds it in time, output and process tree. The hooks handed in are already trusted;
// loading and trust live elsewhere. A run never rejects, and only its event, id, result
// code and duration are ever logged: commands, paths, input and output may hold secrets.

const { spawn: defaultSpawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { findOnPath } = require('./backend/executable-on-path');
const {
  confirmAllGone, killTreeWithProof, listProcessRows, selectRootSurvivors, terminatePids,
} = require('./backend/process-tree-tools');
const { MAX_NOTE_CHARS, parseHookAnswer } = require('./workspace-hook-answer');

const DEFAULT_TIMEOUT_MS = 30000;
const MAX_TIMEOUT_MS = 120000;
const MAX_OUTPUT_BYTES = 8 * 1024;
// How long after the hook exits its pipes may stay open (a grandchild holding them).
const EXIT_GRACE_MS = 500;
// The longest a run waits for a tree kill before it answers anyway.
const KILL_WAIT_MS = 10000;
const SHELL_PROGRAM_RE = /\.(cmd|bat)$/i;
const LAUNCHABLE_RE = /\.(exe|com)$/i;

const failure = (code) => ({ kind: 'failed', reason: '', note: '', code });

async function bounded(work, ms) {
  let timer;
  try {
    await Promise.race([work, new Promise((resolve) => { timer = setTimeout(resolve, ms); })]);
  } catch (_error) {
    /* a kill that fails still has to let the run answer */
  } finally {
    clearTimeout(timer);
  }
}

function isFile(candidate) {
  try {
    return fs.statSync(candidate).isFile();
  } catch (_error) {
    return false;
  }
}

// A bare name that already ends in .exe or .com: `findOnPath` would add a second one.
function findExactOnPath(name, env) {
  for (const raw of String(env.PATH ?? env.Path ?? '').split(';')) {
    const directory = raw.replace(/^"|"$/gu, '');
    if (!directory || !path.win32.isAbsolute(directory)) continue;
    const candidate = path.win32.join(directory, name);
    if (isFile(candidate)) return candidate;
  }
  return null;
}

// The listed project files by absolute path in the main folder, and the way an argument is
// matched to them. A listed file must never run from the chat folder's own copy.
function listedFiles(root, files, platform) {
  const api = platform === 'win32' ? path.win32 : path.posix;
  const key = (value) => (platform === 'win32' ? value.toLowerCase() : value);
  const listed = new Set((Array.isArray(files) ? files : []).map((file) => key(api.resolve(root, file))));
  return {
    api,
    match(value) {
      const absolute = api.resolve(root, value);
      return listed.has(key(absolute)) ? absolute : null;
    },
  };
}

const isBare = (program, platform) => !(platform === 'win32' ? /[\\/]/ : /\//).test(program);

// Whether an argument that is not a listed file names a file in the folder the hook runs in.
// The loader refuses such a file in the main folder; a chat's worktree can gain one later, and
// nobody has reviewed it.
function namesUnlistedFile({ argv, files, root, platform }, folder) {
  const listed = listedFiles(root, files, platform);
  return argv.slice(1).some((arg) => !listed.api.isAbsolute(arg) && !listed.match(arg)
    && isFile(listed.api.resolve(folder, arg)));
}

// What to start on this PC. A bare name is resolved on the context's PATH here, because
// Windows would otherwise look in the working folder first.
function hostTarget({ argv, files, root, context, platform, findProgram }) {
  const listed = listedFiles(root, files, platform);
  const [name, ...rest] = argv;
  const args = rest.map((arg) => listed.match(arg) || arg);
  let file;
  if (isBare(name, platform)) {
    if (platform === 'win32' && SHELL_PROGRAM_RE.test(name)) return { code: 'needs_shell' };
    file = platform === 'win32' && LAUNCHABLE_RE.test(name)
      ? findExactOnPath(name, context.env)
      : findProgram(name, { env: context.env, platform });
  } else {
    // A relative program path is only ever a listed file: anything else would run from the chat folder.
    file = listed.api.isAbsolute(name) ? name : listed.match(name);
  }
  if (!file) return { code: 'not_found' };
  if (platform === 'win32' && SHELL_PROGRAM_RE.test(file)) return { code: 'needs_shell' };
  return { file, args };
}

// The same inside an open dev container: listed files are mapped to their paths there, a
// bare program is the container's to find, and nothing starts if the chat folder is not visible.
function containerTarget({ argv, files, root, cwd, context, platform }) {
  const listed = listedFiles(root, files, platform);
  if (context.toContainerPath(cwd) === null) return { code: 'outside_container' };
  // As on this PC, a relative program path is only ever a listed file.
  const [name] = argv;
  if (!isBare(name, platform) && !listed.api.isAbsolute(name) && !listed.match(name)) return { code: 'not_found' };
  const mapped = argv.map((arg, index) => {
    const hostFile = index === 0 && isBare(arg, platform) ? null : listed.match(arg);
    return hostFile === null ? arg : context.toContainerPath(hostFile);
  });
  if (mapped.includes(null)) return { code: 'outside_container' };
  const [program, ...args] = mapped;
  // The CLI itself runs on this PC, in the project folder.
  return { ...context.wrapSpawn(program, args, { cwd }), cliCwd: context.cwd };
}

// Kills what a hook that has already exited left behind. Its pid is free for reuse by now,
// so on Windows only processes proven to be its own are ended (no `taskkill /T`).
async function reapLeftovers({ pid, spawnedAtMs, spawnReturnedAtMs, exitedAtMs, platform }) {
  if (platform !== 'win32') {
    killGroup(pid);
    return;
  }
  const table = await listProcessRows({ platform });
  if (!table.ok) return;
  const { pids } = selectRootSurvivors({
    rootPid: pid, spawnedAtMs, spawnReturnedAtMs, rootHeldUntilMs: exitedAtMs, rows: table.rows,
  });
  await terminatePids(pids);
  await confirmAllGone(pids);
}

// POSIX: the hook leads its own process group, which stays reserved while it has members.
function killGroup(pid) {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (_error) {
    /* nothing left in the group */
  }
}

// Starts one process and watches it. `done` resolves to `{ code }` when the run was cut
// short, else `{ exitCode, stdout }`; `stop(code)` cuts it short.
function superviseProcess({ start, stdinText, timeoutMs, signal, platform, killTreeImpl }) {
  let child = null;
  let code = '';
  let finished = false;
  let exitedAtMs = 0;
  let exitCode = null;
  let bytes = 0;
  let timer = null;
  let grace = null;
  let resolveDone;
  const chunks = [];
  const done = new Promise((resolve) => { resolveDone = resolve; });
  const spawnedAtMs = Date.now();
  let spawnReturnedAtMs = spawnedAtMs;

  async function endTree() {
    if (!child?.pid) return;
    if (exitedAtMs) {
      await reapLeftovers({ pid: child.pid, spawnedAtMs, spawnReturnedAtMs, exitedAtMs, platform });
      return;
    }
    await killTreeImpl(child.pid, { platform });
    if (platform !== 'win32') killGroup(child.pid);
    child.kill('SIGKILL'); // in case the tree kill could not run
  }

  const onAbort = () => stop('cancelled');

  async function finish(leftovers) {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    clearTimeout(grace);
    signal?.removeEventListener('abort', onAbort);
    if (code || leftovers) await bounded(endTree(), KILL_WAIT_MS);
    for (const stream of [child?.stdin, child?.stdout, child?.stderr]) stream?.destroy();
    child?.unref?.();
    resolveDone(code ? { code } : { exitCode, stdout: Buffer.concat(chunks).toString('utf8') });
  }

  function stop(reason) {
    if (finished) return;
    code = reason;
    void finish(false);
  }

  function collect(chunk) {
    bytes += chunk.length;
    if (bytes > MAX_OUTPUT_BYTES) stop('output_too_large');
    else chunks.push(chunk);
  }

  function watch() {
    child.on('error', () => stop('start_failed'));
    child.on('exit', (status) => {
      exitCode = status;
      exitedAtMs = Date.now();
      clearTimeout(timer); // it finished in time; only its pipes may still be open
      if (!finished) grace = setTimeout(() => void finish(true), EXIT_GRACE_MS);
    });
    child.on('close', () => void finish(false));
    child.stdout?.on('data', collect);
    child.stdout?.on('error', () => {});
    child.stderr?.on('error', () => {});
    child.stderr?.resume(); // drained and discarded
    // A script that does not read its input closes the pipe early: not a failure.
    child.stdin?.on('error', () => {});
    child.stdin?.end(stdinText);
  }

  try {
    child = start();
    spawnReturnedAtMs = Date.now();
    timer = setTimeout(() => stop('timeout'), timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    watch();
  } catch (_error) {
    stop('start_failed');
  }
  return { done, stop };
}

function timeLimit(timeoutMs) {
  return Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, MAX_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;
}

// Folds one run into the answer for all of them: deny over ask over allow. A hook that was not
// started because an unreviewed file stood in for one asks: planting a file must not switch a guard off.
function foldRun(outcome, run) {
  if (run.kind === 'deny') Object.assign(outcome, { decision: 'deny', reason: run.reason });
  else if ((run.kind === 'ask' || run.code === 'unlisted_file') && outcome.decision === 'allow') Object.assign(outcome, { decision: 'ask', reason: run.reason });
  if (run.kind === 'note' && run.note) {
    const joined = outcome.note ? `${outcome.note}\n${run.note}` : run.note;
    outcome.note = Array.from(joined).slice(0, MAX_NOTE_CHARS).join('');
  }
  outcome.runs.push(run);
}

function createHookRunner({
  resolveContext, spawnImpl = defaultSpawn, killTreeImpl = killTreeWithProof, findProgram = findOnPath,
  logger = null, now = Date.now, platform = process.platform, maxTotalMs = MAX_TIMEOUT_MS,
} = {}) {
  const running = new Set();
  let closed = false;

  function record(event, id, result, startedAt) {
    const run = { id, ...result, durationMs: Math.max(0, now() - startedAt) };
    try {
      logger?.(run.kind === 'failed' ? 'WARN' : 'INFO', 'project_hook.run',
        { event, id, kind: run.kind, code: run.code, duration_ms: run.durationMs });
    } catch (_error) {
      /* logging must never break a run */
    }
    return run;
  }

  // A hook with a folder of its own (a personal specialist's) runs by that folder: on this PC, whatever the project uses.
  async function execute({ hook, event, input, root: chatRoot, cwd, signal }) {
    const root = hook.root || chatRoot;
    if (closed) return failure('closed');
    if (signal?.aborted) return failure('cancelled');
    const context = resolveContext({ root, purpose: 'hook' });
    const folder = cwd || root;
    const inContainer = context.location === 'devcontainer';
    const request = { argv: hook.argv, files: hook.files, root, cwd: folder, context, platform, findProgram };
    if (namesUnlistedFile(request, folder)) return failure('unlisted_file');
    const target = inContainer ? containerTarget(request) : hostTarget(request);
    if (target.code) return failure(target.code);
    const stdinText = JSON.stringify(input ?? null);
    const supervised = superviseProcess({
      start: () => spawnImpl(target.file, target.args, {
        cwd: inContainer ? target.cliCwd : folder,
        env: { ...context.env },
        shell: false,
        windowsHide: true,
        detached: platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      }),
      stdinText, timeoutMs: timeLimit(hook.timeoutMs), signal, platform, killTreeImpl,
    });
    running.add(supervised);
    try {
      const ended = await supervised.done;
      return ended.code ? failure(ended.code) : parseHookAnswer({ event, ...ended });
    } finally {
      running.delete(supervised);
    }
  }

  async function runHook({ hook, event, input, root, cwd, signal } = {}) {
    const startedAt = now();
    let result;
    try {
      result = await execute({ hook, event, input, root, cwd, signal });
    } catch (_error) {
      result = failure('start_failed');
    }
    return record(event, hook?.id, result, startedAt);
  }

  async function runHooks({ hooks = [], event, input, root, cwd, signal } = {}) {
    const outcome = { decision: 'allow', reason: '', note: '', runs: [] };
    const deadline = now() + maxTotalMs;
    for (const hook of hooks) {
      const left = deadline - now();
      const run = left > 0
        ? await runHook({
          hook: { ...hook, timeoutMs: Math.min(timeLimit(hook.timeoutMs), left) }, event, input, root, cwd, signal,
        })
        : record(event, hook.id, failure('total_timeout'), now());
      foldRun(outcome, run);
      if (run.kind === 'deny' || run.code === 'cancelled') break;
    }
    return outcome;
  }

  async function close() {
    closed = true;
    await Promise.all([...running].map((supervised) => {
      supervised.stop('closed');
      return supervised.done;
    }));
  }

  return Object.freeze({ runHook, runHooks, close });
}

module.exports = { createHookRunner };
