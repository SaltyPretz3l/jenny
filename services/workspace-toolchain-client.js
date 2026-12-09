'use strict';

// Electron-main client for the `jenny-toolchain` stdio helper (native/jenny-toolchain):
// one JSON object per line each way, requests carry an increasing integer id. The
// helper is one long-lived child held by its handle and ended only by that handle.
// Its output is untrusted: lines are bounded to one frame, a bad line ends the
// child. Nothing here logs params, results or env values, only method names and codes.
//
// Events (`{ v, event, params }` lines after `ready`) go to `onEvent` listeners. A helper
// with nothing pending and no hold is stopped after `idleStopMs` and starts again on
// the next request; a caller with something live inside the helper (a language server)
// takes a `hold()` for as long as it lives.

const childProcess = require('node:child_process');

const { sanitizeSpawnEnv, JENNY_KEY_RE } = require('./backend/sanitize-spawn-env');
const { resolveSidecarBinary, sidecarBinaryName } = require('./backend/sidecar-binary');

const STEM = 'jenny-toolchain';
const BINARY_NAME = sidecarBinaryName(STEM);
const PROTOCOL = 1;
const MAX_FRAME_BYTES = 1024 * 1024;
const MAX_MESSAGE_CHARS = 300;
const MAX_CODE_CHARS = 64;
// `shutdown` is not listed: only stop() sends it, so no caller can end the helper in a
// way the client would count as a crash.
const ALLOWED_METHODS = Object.freeze([
  'ping', 'env.capture', 'targets.discover', 'cmake.query',
  'lsp.open', 'lsp.send', 'lsp.close', 'dap.start', 'dap.send', 'dap.stop',
  'fs.read', // row 224 C8d: a contained read through a handle checked inside the root
  'devcontainer.read', 'devcontainer.up', 'devcontainer.exec', 'devcontainer.down',
]);

function codedError(code, message = code) {
  return Object.assign(new Error(message), { code });
}

/** The packaged or build/sidecar binary, or null (services/backend/sidecar-binary.js). */
function resolveToolchainBinary(options = {}) {
  return resolveSidecarBinary(STEM, options);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function createToolchainClient({
  binaryPath,
  spawnImpl = childProcess.spawn,
  baseEnv = process.env,
  startTimeoutMs = 5000,
  requestTimeoutMs = 10000,
  stopTimeoutMs = 2000,
  maxCrashes = 3,
  crashWindowMs = 60000,
  idleStopMs = 10 * 60 * 1000,
  now = Date.now,
  logger = () => {},
} = {}) {
  let current = null; // the live launch (see launch())
  let startPromise = null;
  let stopPromise = null;
  let nextId = 1;
  let crashes = [];
  const listeners = new Set();
  const eventListeners = new Set();
  let holds = 0;
  let idleTimer = null;

  function log(level, event, fields) {
    try { logger(level, event, fields); } catch (_error) { /* a logger never breaks the client */ }
  }

  function crashLimitReached() {
    const cutoff = now() - crashWindowMs;
    crashes = crashes.filter((at) => at > cutoff);
    return crashes.length >= maxCrashes;
  }

  // Arms the idle stop when the helper has nothing to do, and disarms it otherwise.
  function touchIdle() {
    clearTimeout(idleTimer);
    idleTimer = null;
    const entry = current;
    if (!(idleStopMs > 0) || !entry?.ready || entry.retired || entry.expected) return;
    if (holds > 0 || entry.pending.size > 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (current !== entry || holds > 0 || entry.pending.size > 0) return;
      log('info', 'toolchain.idle_stop', {});
      stop().catch(() => {});
    }, idleStopMs);
    idleTimer.unref?.();
  }

  function rejectPending(entry, code) {
    const pending = [...entry.pending.values()];
    entry.pending.clear();
    for (const item of pending) {
      clearTimeout(item.timer);
      item.reject(codedError(code));
    }
  }

  /** Ends an entry once: rejects what waits on it, counts a crash, ends the child by its handle. */
  function retire(entry, { code, startCode = code, crash }) {
    if (entry.retired) return;
    entry.retired = true;
    if (current === entry) {
      current = null;
      touchIdle();
    }
    clearTimeout(entry.startTimer);
    rejectPending(entry, code);
    if (entry.startSettle) {
      const { reject } = entry.startSettle;
      entry.startSettle = null;
      reject(codedError(startCode));
    }
    if (crash) crashes.push(now());
    if (!entry.exited) {
      try { entry.child.kill(); } catch (_error) { /* already gone */ }
    }
  }

  function violation(entry) {
    log('warn', 'toolchain.protocol_violation', { ready: Boolean(entry.ready) });
    retire(entry, { code: 'helper_protocol_error', startCode: 'protocol_mismatch', crash: true });
  }

  function handleReady(entry, frame) {
    const params = frame && frame.event === 'ready' ? frame.params : null;
    if (!isPlainObject(params) || params.protocol !== PROTOCOL) { violation(entry); return; }
    entry.ready = { protocol: PROTOCOL, version: String(params.version ?? ''), contained: params.contained === true };
    clearTimeout(entry.startTimer);
    const settle = entry.startSettle;
    entry.startSettle = null;
    log('info', 'toolchain.ready', { contained: entry.ready.contained });
    settle.resolve(entry.ready);
    touchIdle();
  }

  function handleEvent(frame) {
    if (typeof frame.event !== 'string' || !isPlainObject(frame.params)) return;
    for (const listener of [...eventListeners]) {
      try { listener({ event: frame.event, params: frame.params }); } catch (_error) { /* listener bug */ }
    }
  }

  function handleReply(entry, frame) {
    const id = frame.id;
    const item = Number.isSafeInteger(id) ? entry.pending.get(id) : undefined;
    if (!item) {
      // An id this client already issued: the late answer to a timed-out request.
      if (Number.isSafeInteger(id) && id > 0 && id < nextId) return;
      violation(entry);
      return;
    }
    if (typeof frame.ok !== 'boolean') { violation(entry); return; }
    entry.pending.delete(id);
    clearTimeout(item.timer);
    touchIdle();
    if (frame.ok) { item.resolve(frame.result); return; }
    const failure = isPlainObject(frame.error) ? frame.error : {};
    const code = typeof failure.code === 'string' && failure.code !== ''
      ? failure.code.slice(0, MAX_CODE_CHARS)
      : 'helper_error';
    const message = typeof failure.message === 'string' ? failure.message.slice(0, MAX_MESSAGE_CHARS) : code;
    log('warn', 'toolchain.request_failed', { method: item.method, code });
    item.reject(codedError(code, message));
  }

  function handleLine(entry, text) {
    let frame;
    try { frame = JSON.parse(text); } catch (_error) { violation(entry); return; }
    if (!isPlainObject(frame)) { violation(entry); return; }
    if (!entry.ready) { handleReady(entry, frame); return; }
    if (Object.hasOwn(frame, 'event')) { handleEvent(frame); return; }
    handleReply(entry, frame);
  }

  function handleData(entry, chunk) {
    if (entry.retired || entry.expected) return; // after stop() only the exit matters
    entry.buffer = Buffer.concat([entry.buffer, chunk]);
    let newline = entry.buffer.indexOf(10);
    while (newline >= 0) {
      let line = entry.buffer.subarray(0, newline);
      entry.buffer = entry.buffer.subarray(newline + 1);
      if (line.length > 0 && line[line.length - 1] === 13) line = line.subarray(0, line.length - 1);
      if (line.length > MAX_FRAME_BYTES) { violation(entry); return; }
      if (line.length > 0) handleLine(entry, line.toString('utf8'));
      if (entry.retired) return;
      newline = entry.buffer.indexOf(10);
    }
    if (entry.buffer.length > MAX_FRAME_BYTES) violation(entry);
  }

  function handleExit(entry, code, signal) {
    entry.exited = true;
    entry.resolveExited();
    log('info', 'toolchain.exit', { code, signal, expected: entry.expected });
    retire(entry, {
      code: entry.expected ? 'helper_stopped' : 'helper_exited',
      crash: !entry.expected && !entry.retired,
    });
    for (const listener of [...listeners]) {
      try { listener({ code, signal, expected: entry.expected }); } catch (_error) { /* listener bug */ }
    }
  }

  function launch() {
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawnImpl(binaryPath, [], {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          env: sanitizeSpawnEnv(baseEnv, { extraDeny: [JENNY_KEY_RE] }),
        });
      } catch (_error) {
        crashes.push(now());
        reject(codedError('spawn_failed'));
        return;
      }
      const entry = {
        child, ready: null, buffer: Buffer.alloc(0), pending: new Map(),
        expected: false, retired: false, exited: false, startSettle: { resolve, reject },
        startTimer: null, resolveExited: null, exitedPromise: null,
      };
      entry.exitedPromise = new Promise((done) => { entry.resolveExited = done; });
      current = entry;
      entry.startTimer = setTimeout(() => retire(entry, { code: 'start_timeout', crash: true }), startTimeoutMs);
      child.on('error', () => {
        if (!entry.ready) retire(entry, { code: 'spawn_failed', crash: true });
      });
      child.on('exit', (code, signal) => handleExit(entry, code, signal));
      child.stdout?.on('data', (chunk) => handleData(entry, chunk));
      child.stdout?.on('error', () => {});
      child.stderr?.on('data', () => {}); // drained, never logged
      child.stderr?.on('error', () => {});
      child.stdin?.on('error', () => {}); // a write to a dead child; the exit is the signal
    });
  }

  async function start() {
    if (stopPromise) await stopPromise;
    if (!binaryPath) throw codedError('helper_unavailable');
    if (current?.ready && !current.retired) return current.ready;
    if (startPromise) return startPromise;
    if (crashLimitReached()) throw codedError('helper_unavailable');
    startPromise = launch().finally(() => { startPromise = null; });
    return startPromise;
  }

  function buildFrame(id, method, params) {
    let line;
    try { line = JSON.stringify({ v: PROTOCOL, id, method, params }); } catch (_error) { throw codedError('bad_params'); }
    if (line === undefined) throw codedError('bad_params');
    if (Buffer.byteLength(line, 'utf8') > MAX_FRAME_BYTES) throw codedError('frame_too_large');
    return line;
  }

  async function request(method, params = {}, { timeoutMs } = {}) {
    if (!ALLOWED_METHODS.includes(method)) throw codedError('unknown_method');
    if (!isPlainObject(params)) throw codedError('bad_params');
    if (!binaryPath) throw codedError('helper_unavailable');
    const id = nextId;
    nextId += 1;
    const line = buildFrame(id, method, params); // built once, before anything starts
    await start();
    const entry = current;
    if (entry?.expected) throw codedError('helper_stopped');
    if (!entry || !entry.ready || entry.retired) throw codedError('helper_exited');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        entry.pending.delete(id);
        touchIdle();
        log('warn', 'toolchain.request_failed', { method, code: 'timeout' });
        reject(codedError('timeout'));
      }, timeoutMs ?? requestTimeoutMs);
      entry.pending.set(id, { method, resolve, reject, timer });
      touchIdle();
      try {
        entry.child.stdin.write(`${line}\n`);
      } catch (_error) {
        entry.pending.delete(id);
        clearTimeout(timer);
        reject(codedError('helper_exited'));
      }
    });
  }

  async function endEntry(entry) {
    entry.expected = true;
    rejectPending(entry, 'helper_stopped');
    try {
      entry.child.stdin.write(`${JSON.stringify({ v: PROTOCOL, id: nextId, method: 'shutdown', params: {} })}\n`);
      nextId += 1;
      entry.child.stdin.end();
    } catch (_error) { /* the child is already going away */ }
    const waitFor = (ms) => new Promise((done) => {
      const timer = setTimeout(done, ms);
      entry.exitedPromise.then(() => { clearTimeout(timer); done(); });
    });
    await waitFor(stopTimeoutMs);
    if (!entry.exited) {
      try { entry.child.kill(); } catch (_error) { /* already gone */ }
      await waitFor(stopTimeoutMs);
    }
    retire(entry, { code: 'helper_stopped', crash: false });
  }

  function stop() {
    if (stopPromise) return stopPromise;
    const entry = current;
    if (!entry) return Promise.resolve();
    stopPromise = endEntry(entry).finally(() => { stopPromise = null; });
    return stopPromise;
  }

  return Object.freeze({
    start,
    request,
    stop,
    isRunning: () => Boolean(current?.ready) && !current.retired,
    onExit(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    /** Calls `listener({ event, params })` for every helper event after `ready`. */
    onEvent(listener) {
      eventListeners.add(listener);
      return () => { eventListeners.delete(listener); };
    },
    /** Keeps the helper from idling out until the returned function is called. */
    hold() {
      let held = true;
      holds += 1;
      touchIdle();
      return () => {
        if (!held) return;
        held = false;
        holds -= 1;
        touchIdle();
      };
    },
    reset() { crashes = []; },
  });
}

module.exports = {
  ALLOWED_METHODS, BINARY_NAME, MAX_FRAME_BYTES, PROTOCOL, createToolchainClient, resolveToolchainBinary,
};
