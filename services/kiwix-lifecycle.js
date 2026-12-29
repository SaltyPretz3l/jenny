'use strict';

// Launches ONE kiwix-serve (row 288) over the owner's Wikipedia file. services/main/kiwix-manager.js owns
// the state machine; this module spawns the program and hands back a handle.
//
// Fixed here and tested in tests/kiwix-server.test.js:
// - It binds 127.0.0.1 only (its own default is every address) and ends itself when Jenny's process ends.
// - A busy port is refused, never adopted. The recorded orphan of a Jenny that died is reaped first.
// - Ready means the child is alive, answers, and serves exactly one Wikipedia with a search index. The
//   link host comes from the file's own `Source`; a file that does not name a Wikipedia is refused, since
//   guessing one would make wrong links.
// - Ready also means that no other program holds the port: one that took it between the look and the start would answer
//   in its place (JB-647). A look that fails refuses the start.
// - Its output is not read as data and the owner's folders are replaced in every logged line.

const path = require('node:path');
const { execFile, spawnSync } = require('node:child_process');

const { pipeChildLogs } = require('./backend/child-process-logging');
const { isProcessAlive, wait } = require('./backend/process-utils');
const { parseWindowsNetstatListeners } = require('./browser-use/owned-server-check');
const { verifyProcessExitedSync } = require('./backend/sidecar-shutdown');
const { sanitizeSpawnEnv } = require('./backend/sanitize-spawn-env');
const { readBoundedResponseText, requestWithTimeout } = require('./http-fetch-util');
const { buildPidRecordCommand, clearOwnedPidFile, getPidFilePath, reconcileRetainedPid, writePidFile } = require('./llama-server-pidfile');
const { normalizeLogger } = require('./llama-server-readiness');
const {
  attachChildExitHandlers, createLineRedactor, forceKillAndClearConfirmedPid, lifecycleError,
  reapOrphanPidFile, refuseBusyLoopbackPort,
} = require('./managed-server-lifecycle-utils');
const { ZIM_NAME_PATTERN } = require('./kiwix-zim-file');
const { adaptivePollIntervalMs, createExitSignal, stopChildConfirmed } = require('./managed-server-process');
const { spawnOffMainThread } = require('./ninfer-spawn-worker');

const KIWIX_HOST = '127.0.0.1';
const DEFAULT_KIWIX_PORT = 8036;
const KIWIX_PID_FILENAME = 'kiwix-serve.pid';
const EVENT_PREFIX = 'kiwix.server';
const DEFAULT_READINESS_TIMEOUT_MS = 60_000;
const DEFAULT_STOP_TIMEOUT_MS = 3_000;
const DEFAULT_PORT_RELEASE_TIMEOUT_MS = 3_000;
const REQUEST_TIMEOUT_MS = 5_000;
const MAX_FACT_BYTES = 256 * 1024;
const PORT_OWNER_TIMEOUT_MS = 5_000;
const MAX_NETSTAT_BYTES = 4 * 1024 * 1024;
const WIKI_HOST_PATTERN = /^[a-z-]+\.wikipedia\.org$/;
const BOOK_PATTERN = /^[A-Za-z0-9._-]{1,200}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}/;

function buildKiwixArgs({ zimPath, port = DEFAULT_KIWIX_PORT, ownerPid = process.pid } = {}) {
  if (typeof zimPath !== 'string' || !path.isAbsolute(zimPath) || !ZIM_NAME_PATTERN.test(path.basename(zimPath))) throw lifecycleError('kiwix_file_path_invalid');
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw lifecycleError('kiwix_port_invalid');
  if (!Number.isInteger(ownerPid) || ownerPid <= 0) throw lifecycleError('kiwix_owner_pid_invalid');
  // The file by its bare name, from its own folder (the child's cwd): kiwix-serve cannot open a path that has
  // an accented letter in it, and it puts any other prefix into the book's address name.
  return [`--address=${KIWIX_HOST}`, `--port=${port}`, `--attachToProcess=${ownerPid}`, path.basename(zimPath)];
}

async function getText(url, fetchImpl) {
  return requestWithTimeout(url, {
    timeoutMs: REQUEST_TIMEOUT_MS,
    fetchImpl,
    consumeResponse: async (response, signal) => (response && response.ok === true
      ? readBoundedResponseText(response, { maxBytes: MAX_FACT_BYTES, signal })
      : null),
  });
}

// The one book kiwix-serve lists. Its address name is in the `/content/...` link; the entry's own <name> is
// a different, shorter one that the server does not answer to.
function parseCatalog(xml) {
  const entries = String(xml).match(/<entry>[\s\S]*?<\/entry>/g) || [];
  if (entries.length !== 1) throw lifecycleError('kiwix_catalog_invalid');
  const [entry] = entries;
  const book = /href="\/content\/([^"/]+)"/.exec(entry)?.[1] || '';
  if (!BOOK_PATTERN.test(book)) throw lifecycleError('kiwix_catalog_invalid');
  const tags = (/<tags>([^<]*)<\/tags>/.exec(entry)?.[1] || '').split(';');
  if (!tags.includes('_ftindex:yes')) throw lifecycleError('kiwix_file_no_index');
  const issued = /<dc:issued>([^<]+)<\/dc:issued>/.exec(entry)?.[1] || '';
  return { book, edition: DATE_PATTERN.exec(issued)?.[0] || '' };
}

async function readFacts({ catalog, origin, fetchImpl }) {
  const facts = parseCatalog(catalog);
  const source = await getText(`${origin}/raw/${facts.book}/meta/Source`, fetchImpl);
  const wikiHost = String(source || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/$/, '');
  if (!WIKI_HOST_PATTERN.test(wikiHost)) throw lifecycleError('kiwix_file_not_wikipedia');
  return { ...facts, wikiHost };
}

async function waitForReady({ origin, childExitedRef, outputState, deps }) {
  const startedAt = Date.now();
  const check = () => {
    if (deps.abortSignal?.aborted) throw lifecycleError('readiness_aborted');
    if (childExitedRef.exited) throw lifecycleError(`kiwix_exited:${outputState.exitCode ?? 'unknown'}`);
  };
  for (;;) {
    check();
    let catalog = null;
    try {
      catalog = await getText(`${origin}/catalog/v2/entries`, deps.fetchImpl);
    } catch (_error) { /* not listening yet */ }
    check();
    if (catalog) {
      const facts = await readFacts({ catalog, origin, fetchImpl: deps.fetchImpl });
      check();
      return facts;
    }
    const elapsed = Date.now() - startedAt;
    if (elapsed >= deps.readinessTimeoutMs) throw lifecycleError('kiwix_readiness_timeout');
    await wait(deps.readinessPollIntervalMs || adaptivePollIntervalMs(elapsed));
  }
}

// The processes that listen on a port of this PC, or null when Windows did not say.
function listenersOf(port, { env, execFileImpl = execFile }) {
  return new Promise((resolve) => {
    const options = { windowsHide: true, timeout: PORT_OWNER_TIMEOUT_MS, maxBuffer: MAX_NETSTAT_BYTES, encoding: 'utf8', env: sanitizeSpawnEnv(env) };
    execFileImpl('netstat', ['-ano', '-p', 'TCP'], options, (error, stdout) => {
      const { ok, listeners } = parseWindowsNetstatListeners(error ? null : stdout, port);
      resolve(ok ? listeners.map(({ pid }) => pid) : null);
    });
  });
}

async function refuseSharedPort(child, port, deps) {
  if (deps.platform !== 'win32') return;
  const pids = await deps.listenersOfImpl(port, { env: deps.env }) || await deps.listenersOfImpl(port, { env: deps.env });
  if (!pids) throw lifecycleError('kiwix_start_failed');
  if (!pids.includes(child.pid) || pids.some((pid) => pid !== child.pid)) throw lifecycleError('kiwix_port_busy');
}

function pipeRedactedOutput(child, { binaryPath, zimPath, userDataPath, deps }) {
  const redact = createLineRedactor({
    folders: [[path.dirname(binaryPath), '[kiwix folder]'], [path.dirname(zimPath), '[wikipedia folder]'], [userDataPath, '[jenny data]']],
    platform: deps.platform,
  });
  pipeChildLogs(child, {
    logger: (level, event, details) => deps.log(level, event, typeof details?.line === 'string'
      ? { ...details, line: redact(details.line) } : details),
    prefix: EVENT_PREFIX,
    resolveLevel: () => 'INFO',
  });
}

async function launch({ binaryPath, zimPath, userDataPath, port }, deps) {
  const args = buildKiwixArgs({ zimPath, port, ownerPid: deps.ownerPid });
  const pidPath = getPidFilePath(userDataPath, KIWIX_PID_FILENAME);
  const child = await deps.spawnImpl(binaryPath, args, {
    cwd: path.dirname(zimPath), detached: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: sanitizeSpawnEnv(deps.env, { extraDeny: [/^JENNY_/i] }),
  });
  if (child.pid) writePidFile(pidPath, child.pid, { command: buildPidRecordCommand(binaryPath, args) });
  pipeRedactedOutput(child, { binaryPath, zimPath, userDataPath, deps });
  const exitSignal = createExitSignal();
  const stopState = { stopped: false };
  const outputState = { exitCode: null };
  attachChildExitHandlers({
    child, pidPath, exitSignal, stopState, eventPrefix: EVENT_PREFIX, log: deps.log, onExit: deps.onExit,
    onExited: (code) => { outputState.exitCode = Number.isInteger(code) ? code : null; },
  });
  const forceKill = (reason) => forceKillAndClearConfirmedPid({
    pid: child.pid, pidPath, reason, log: deps.log, eventPrefix: EVENT_PREFIX, platform: deps.platform,
    spawnSyncImpl: deps.spawnSyncImpl, isProcessAliveImpl: deps.isProcessAliveImpl, childExitedRef: exitSignal.ref,
  });
  async function stop({ timeoutMs = DEFAULT_STOP_TIMEOUT_MS } = {}) {
    stopState.stopped = true;
    const { confirmed } = await stopChildConfirmed({
      child, exitSignal, timeoutMs, forceKill: () => forceKill('stop'), log: deps.log, kind: 'kiwix',
      isGone: () => !deps.isProcessAliveImpl(child.pid),
    });
    return { confirmed };
  }

  const origin = `http://${KIWIX_HOST}:${port}`;
  let facts;
  try {
    facts = await waitForReady({ origin, childExitedRef: exitSignal.ref, outputState, deps });
    await refuseSharedPort(child, port, deps);
  } catch (error) {
    const { confirmed } = await stop();
    throw lifecycleError(error.reason || 'kiwix_start_failed', confirmed ? {} : { cleanupUnconfirmed: true });
  }
  deps.log('INFO', `${EVENT_PREFIX}.ready`, { pid: child.pid || 0, port, edition: facts.edition, wikiHost: facts.wikiHost });
  return {
    pid: child.pid || 0,
    baseUrl: origin,
    facts,
    stop,
    stopSync() {
      stopState.stopped = true;
      if (!child.pid || exitSignal.ref.exited) return;
      // Direct and immediate; taskkill can outlast its own time limit, so it is only the fallback.
      try { child.kill(); } catch (_error) { /* already exited */ }
      if (verifyProcessExitedSync(child.pid, { isProcessAliveImpl: deps.isProcessAliveImpl })) clearOwnedPidFile(pidPath, child.pid);
      else forceKill('stop_sync');
    },
  };
}

async function startKiwixServer({
  binaryPath, zimPath, userDataPath, port = DEFAULT_KIWIX_PORT, ownerPid = process.pid,
  readinessTimeoutMs = DEFAULT_READINESS_TIMEOUT_MS, readinessPollIntervalMs = 0,
  portReleaseTimeoutMs = DEFAULT_PORT_RELEASE_TIMEOUT_MS,
  abortSignal = null, onExit = null, logger, platform = process.platform, env = process.env,
  spawnImpl = spawnOffMainThread, spawnSyncImpl = spawnSync, isProcessAliveImpl = isProcessAlive,
  fetchImpl = globalThis.fetch, listenersOfImpl = listenersOf,
} = {}) {
  const log = normalizeLogger(logger);
  if (!userDataPath || !path.isAbsolute(userDataPath)) throw lifecycleError('kiwix_user_data_path_required');
  if (!binaryPath || !path.isAbsolute(binaryPath)) throw lifecycleError('kiwix_not_installed');
  buildKiwixArgs({ zimPath, port, ownerPid });
  reapOrphanPidFile({
    userDataPath, pidFileName: KIWIX_PID_FILENAME, eventPrefix: EVENT_PREFIX,
    errorCode: 'kiwix_orphan_cleanup_unconfirmed', log, platform, spawnSyncImpl, isProcessAliveImpl,
  });
  await refuseBusyLoopbackPort({
    host: KIWIX_HOST, port, portReleaseTimeoutMs, eventPrefix: EVENT_PREFIX, errorCode: 'kiwix_port_busy', log,
  });
  if (abortSignal?.aborted) throw lifecycleError('readiness_aborted');
  return launch({ binaryPath, zimPath, userDataPath, port }, {
    ownerPid, readinessTimeoutMs, readinessPollIntervalMs, abortSignal, onExit, log, platform, env,
    spawnImpl, spawnSyncImpl, isProcessAliveImpl, fetchImpl, listenersOfImpl,
  });
}

// Settles the record of an earlier server by its exact PID. One that cannot be identified stays unconfirmed.
function reconcileRecordedKiwixServer({ userDataPath, logger, ...deps } = {}) {
  const log = normalizeLogger(logger);
  return reconcileRetainedPid({
    ...deps, userDataPath, pidFileName: KIWIX_PID_FILENAME,
    logger: (level, event, details) => log(level, String(event).replace(/^llama\.server\./, `${EVENT_PREFIX}.`), details),
  });
}

module.exports = { KIWIX_PID_FILENAME, buildKiwixArgs, reconcileRecordedKiwixServer, startKiwixServer };
