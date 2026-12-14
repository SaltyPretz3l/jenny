'use strict';

// Shared lifecycle utilities for Jenny's managed loopback GPU servers
// (llama-server-lifecycle.js, ninfer-lifecycle.js, strata-lifecycle.js).

const path = require('path');

const { isPortOpen, waitForPortToClose } = require('./backend/process-utils');
const { forceKillProcessTreeSync, verifyProcessExitedSync } = require('./backend/sidecar-shutdown');
const { clearOwnedPidFile, reapStalePidFile } = require('./llama-server-pidfile');

const STDERR_SETTLE_TIMEOUT_MS = 250;

function lifecycleError(reason, extra = {}) {
  return Object.assign(new Error(reason), { reason, ...extra });
}

function escapeRegExp(text) {
  return String(text || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function argsWithoutApiKey(args) {
  const index = Array.isArray(args) ? args.indexOf('--api-key') : -1;
  return index === -1 ? (Array.isArray(args) ? args.slice() : []) : args.slice(0, index);
}

// Replaces secrets and owner-named folders in logged child lines (case-insensitive
// on win32, either separator). Drive and filesystem roots are left alone so
// every path in a line is not rewritten.
function createLineRedactor({ folders = [], apiKey = '', platform = process.platform, requireAbsolute = false } = {}) {
  const patterns = [];
  for (const [folder, token] of folders) {
    const raw = String(folder || '');
    if (requireAbsolute && !path.isAbsolute(raw)) continue;
    const trimmed = raw.replace(/[\\/]+$/, '');
    const rawParts = trimmed.split(/[\\/]+/);
    const leadingSep = rawParts[0] === '';
    const parts = rawParts.filter(Boolean);
    if (!parts.some((part) => !/^[A-Za-z]:$/.test(part))) continue;
    const prefix = leadingSep ? '(?<![\\\\/])[\\\\/]+' : '';
    const source = prefix + parts.map(escapeRegExp).join('[\\\\/]+');
    patterns.push([new RegExp(source, platform === 'win32' ? 'gi' : 'g'), token]);
  }
  if (apiKey) {
    patterns.unshift([new RegExp(escapeRegExp(apiKey), 'g'), '[key]']);
  }
  if (patterns.length === 0) return (line) => line;
  return (line) => patterns.reduce((text, [pattern, token]) => text.replace(pattern, token), line);
}

// Lines still in the stderr pipe when an early exit is noticed arrive after it;
// a closed stderr means none are left. Bounded because a stream may never report it.
function stderrSettled(child, timeoutMs = STDERR_SETTLE_TIMEOUT_MS) {
  const stream = child && child.stderr;
  if (!stream || stream.readableEnded || stream.destroyed || typeof stream.once !== 'function') {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      stream.removeListener('end', done);
      stream.removeListener('close', done);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    stream.once('end', done);
    stream.once('close', done);
  });
}

function forceKillAndClearConfirmedPid({
  pid,
  pidPath,
  reason,
  log,
  eventPrefix,
  platform,
  spawnSyncImpl,
  isProcessAliveImpl,
  childExitedRef,
}) {
  // An exited child was reaped (its pid may be another process's by now).
  if (childExitedRef && childExitedRef.exited) return true;
  forceKillProcessTreeSync(pid, { platform, spawnSyncImpl });
  const exited = verifyProcessExitedSync(pid, { isProcessAliveImpl });
  if (exited) {
    clearOwnedPidFile(pidPath, pid);
    return true;
  }
  log('WARN', `${eventPrefix}.force_kill_unconfirmed`, {
    pid: Number(pid) || 0,
    reason,
    retained: true,
  });
  return false;
}

function reapOrphanPidFile({
  userDataPath,
  pidFileName,
  eventPrefix,
  errorCode,
  log,
  platform,
  spawnSyncImpl,
  isProcessAliveImpl,
}) {
  const logger = eventPrefix === 'llama.server'
    ? log
    : (level, event, details) => log(level, String(event).replace(/^llama\.server\./, `${eventPrefix}.`), details);
  const reap = reapStalePidFile({
    userDataPath,
    pidFileName,
    logger,
    platform,
    spawnSyncImpl,
    isProcessAliveImpl,
  });
  if (reap && reap.retained === true) {
    log('WARN', `${eventPrefix}.orphan_cleanup_unconfirmed`, { pid: reap.pid });
    throw lifecycleError(errorCode, { cleanupUnconfirmed: true });
  }
  return reap;
}

async function refuseBusyLoopbackPort({
  host = '127.0.0.1',
  port,
  portReleaseTimeoutMs = 0,
  eventPrefix,
  errorCode,
  log,
}) {
  const releaseMs = Math.max(0, Number(portReleaseTimeoutMs) || 0);
  if (await isPortOpen(port, host) && !(releaseMs > 0 && await waitForPortToClose(port, host, releaseMs))) {
    log('WARN', `${eventPrefix}.port_busy`, { port });
    throw lifecycleError(errorCode);
  }
}

function attachChildExitHandlers({
  child,
  pidPath,
  exitSignal,
  stopState,
  eventPrefix,
  log,
  onExit = null,
  onExited = null,
}) {
  child.on('exit', (code, signal) => {
    exitSignal.mark();
    if (typeof onExited === 'function') {
      onExited(code, signal);
    }
    clearOwnedPidFile(pidPath, child.pid);
    log(code === 0 || stopState.stopped ? 'INFO' : 'WARN', `${eventPrefix}.exited`, {
      pid: child.pid || 0,
      code,
      signal: String(signal || ''),
      requested: stopState.stopped,
    });
    if (typeof onExit === 'function') {
      try {
        onExit({ pid: child.pid || 0, code, signal: String(signal || '') });
      } catch (_error) { /* an observer must never break the exit path */ }
    }
  });
  child.on('error', (error) => {
    exitSignal.mark();
    // The code only: a spawn error's message carries the executable's path.
    log('ERROR', `${eventPrefix}.spawn_error`, {
      code: String(error && error.code || 'spawn_failed'),
    });
  });
}

module.exports = {
  STDERR_SETTLE_TIMEOUT_MS,
  argsWithoutApiKey,
  attachChildExitHandlers,
  createLineRedactor,
  forceKillAndClearConfirmedPid,
  lifecycleError,
  reapOrphanPidFile,
  refuseBusyLoopbackPort,
  stderrSettled,
};
