// The recorded spawn command protects against recycled PIDs.
// PID state is cleared only after confirmed exit.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const { forceKillProcessTreeSync, verifyProcessExitedSync } = require('./backend/sidecar-shutdown');
const {
  getProcessCommandLineSync,
  isProcessAlive,
  processCommandMatchesStored,
} = require('./backend/process-utils');

const PID_FILENAME = 'llama-server.pid';

function normalizeLogger(logger) {
  return typeof logger === 'function' ? logger : () => {};
}

// `fileName` lets a second managed server (the embedding server) keep its own
// record beside the chat server's; the default is the chat server's file.
function getPidFilePath(userDataPath, fileName = PID_FILENAME) {
  if (!userDataPath) {
    return '';
  }
  return path.join(userDataPath, fileName || PID_FILENAME);
}

// F2c: persist the spawn command line alongside the pid. Without it, a reaper
// reading this file back has no way to tell our llama-server from whatever
// unrelated process the OS later recycled that pid onto.
function buildPidRecordCommand(binaryPath, args) {
  const binary = String(binaryPath || '').trim();
  if (!binary) {
    return '';
  }
  const argv = Array.isArray(args)
    ? args.map((value) => String(value == null ? '' : value)).filter(Boolean)
    : [];
  return argv.length ? `${binary} ${argv.join(' ')}` : binary;
}

function writePidFile(pidPath, pid, { command = '' } = {}) {
  if (!pidPath) {
    return;
  }
  try {
    fs.mkdirSync(path.dirname(pidPath), { recursive: true });
    fs.writeFileSync(pidPath, JSON.stringify({
      pid,
      command: String(command || ''),
      startedAt: new Date().toISOString(),
    }), 'utf8');
  } catch (_error) {
    // best effort only — a missing pidfile still works, the parent-child link
    // handles most shutdowns; pidfile is the belt-and-braces reaper.
  }
}

// Unconditional: for the reaper and shutdown, which act on the record they
// just read. A launch clears its own record with clearOwnedPidFile instead.
function clearPidFile(pidPath) {
  if (!pidPath) {
    return;
  }
  try {
    fs.unlinkSync(pidPath);
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      // swallow — cleanup is best effort
    }
  }
}

// Every launch shares one record, so a launch removes it only while it still
// names that launch's child: the acceleration fallback relaunches the moment
// the accelerated child is killed, and that child's 'exit' can land after the
// retry wrote its own record. Anything but a positive integer pid owns no
// record and clears nothing. Best effort and synchronous, like clearPidFile.
function clearOwnedPidFile(pidPath, pid) {
  if (!pidPath || !Number.isInteger(pid) || pid <= 0 || readPidFile(pidPath).pid !== pid) {
    return;
  }
  clearPidFile(pidPath);
}

// Returns the whole record: { pid, command, startedAt }. A legacy file written
// before F2c holds only `pid`, which yields command:'' — identity is then
// unverifiable and the kill guards below refuse to act on it.
function readPidFile(pidPath, { fsImpl = fs } = {}) {
  const empty = { pid: 0, command: '', startedAt: '' };
  if (!pidPath) {
    return empty;
  }
  try {
    const parsed = JSON.parse(fsImpl.readFileSync(pidPath, 'utf8'));
    const pid = Number(parsed && parsed.pid);
    if (!Number.isInteger(pid) || pid <= 0) {
      return empty;
    }
    return {
      pid,
      command: String((parsed && parsed.command) || '').trim(),
      startedAt: String((parsed && parsed.startedAt) || '').trim(),
    };
  } catch (_error) {
    return empty;
  }
}

// F2c guard, mirroring services/backend/sidecar-shutdown.js: refuse to kill
// unless the live command line still matches the command we recorded at spawn.
function llamaServerIdentityConfirmed(pid, record, {
  platform = process.platform,
  spawnSyncImpl = spawnSync,
  getProcessCommandLineSyncImpl = getProcessCommandLineSync,
} = {}) {
  let commandLine;
  try {
    commandLine = getProcessCommandLineSyncImpl(pid, { platform, spawnSyncImpl });
  } catch (_error) {
    commandLine = '';
  }
  return processCommandMatchesStored(commandLine, record && record.command);
}

function reapStalePidFile({
  userDataPath,
  pidFileName = PID_FILENAME,
  logger,
  platform = process.platform,
  spawnSyncImpl = spawnSync,
  isProcessAliveImpl = isProcessAlive,
  getProcessCommandLineSyncImpl = getProcessCommandLineSync,
} = {}) {
  const log = normalizeLogger(logger);
  const pidPath = getPidFilePath(userDataPath, pidFileName);
  const record = readPidFile(pidPath);
  const pid = record.pid;
  if (!pid) {
    clearPidFile(pidPath);
    return { reaped: false, pid: 0 };
  }
  if (!isProcessAliveImpl(pid)) {
    clearPidFile(pidPath);
    log('INFO', 'llama.server.stale_pid_cleared', { pid });
    return { reaped: false, pid };
  }
  if (!llamaServerIdentityConfirmed(pid, record, {
    platform, spawnSyncImpl, getProcessCommandLineSyncImpl,
  })) {
    // F2c: that pid is alive but is not the server we recorded — most likely
    // the OS recycled it. Drop the record instead of killing a stranger.
    log('WARN', 'llama.server.force_kill_identity_unconfirmed', {
      pid,
      status: 'skipped',
      phase: 'reap',
    });
    clearPidFile(pidPath);
    return { reaped: false, pid, skipped: 'identity_unconfirmed' };
  }
  log('INFO', 'llama.server.reaping_orphan', { pid });
  forceKillProcessTreeSync(pid, { platform, spawnSyncImpl });
  const exited = verifyProcessExitedSync(pid, { isProcessAliveImpl });
  if (!exited) {
    // F2d: retain the record so the NEXT launch can retry the reap.
    log('WARN', 'llama.server.orphan_kill_unverified', { pid, retained: true });
    return { reaped: true, pid, killed: false, retained: true };
  }
  clearPidFile(pidPath);
  return { reaped: true, pid, killed: true };
}

// The synchronous pid-file kill, for any managed server's record (the emergency
// sweep passes each file's name). A named record logs under neutral event names;
// the chat server's own record keeps its llama.server.* ones.
function shutdownLlamaServerSync({
  userDataPath,
  pidFileName = PID_FILENAME,
  logger,
  platform = process.platform,
  spawnSyncImpl = spawnSync,
  isProcessAliveImpl = isProcessAlive,
  getProcessCommandLineSyncImpl = getProcessCommandLineSync,
} = {}) {
  const log = normalizeLogger(logger);
  const pidPath = getPidFilePath(userDataPath, pidFileName);
  const eventPrefix = (pidFileName || PID_FILENAME) === PID_FILENAME ? 'llama.server' : 'managed.server';
  const record = readPidFile(pidPath);
  const pid = record.pid;
  if (!pid) {
    clearPidFile(pidPath);
    return { hadState: false, killed: false, pid: 0 };
  }
  if (!isProcessAliveImpl(pid)) {
    clearPidFile(pidPath);
    return { hadState: true, killed: false, pid };
  }
  if (!llamaServerIdentityConfirmed(pid, record, {
    platform, spawnSyncImpl, getProcessCommandLineSyncImpl,
  })) {
    log('WARN', `${eventPrefix}.force_kill_identity_unconfirmed`, {
      pid,
      status: 'skipped',
      phase: 'shutdown',
    });
    clearPidFile(pidPath);
    return { hadState: true, killed: false, pid, skipped: 'identity_unconfirmed' };
  }
  log('INFO', `${eventPrefix}.force_kill`, { pid });
  forceKillProcessTreeSync(pid, { platform, spawnSyncImpl });
  const killed = verifyProcessExitedSync(pid, { isProcessAliveImpl });
  if (!killed) {
    // F2d: kill -> verify -> clear ONLY on a confirmed exit. Retaining the
    // record lets the next launch's reapStalePidFile retry the kill.
    log('WARN', `${eventPrefix}.force_kill_failed`, { pid, retained: true });
    return { hadState: true, killed: false, pid, retained: true };
  }
  clearPidFile(pidPath);
  return { hadState: true, killed: true, pid };
}

// Settles a record retained after an unconfirmed kill, for an owner deciding
// whether another server may start beside it. Unlike the startup reap, a
// command line that cannot be read proves nothing here: the record is kept and
// the cleanup stays unconfirmed, as it does for a record with no stored
// command. Only a readable, different command line (a recycled pid) or a
// verified exit clears it.
function reconcileRetainedPid({
  userDataPath,
  pidFileName = PID_FILENAME,
  logger,
  platform = process.platform,
  spawnSyncImpl = spawnSync,
  isProcessAliveImpl = isProcessAlive,
  getProcessCommandLineSyncImpl = getProcessCommandLineSync,
} = {}) {
  const log = normalizeLogger(logger);
  const pidPath = getPidFilePath(userDataPath, pidFileName);
  const record = readPidFile(pidPath);
  const pid = record.pid;
  if (!pid || !isProcessAliveImpl(pid)) {
    clearPidFile(pidPath);
    return { confirmed: true, pid };
  }
  let commandLine;
  try {
    commandLine = getProcessCommandLineSyncImpl(pid, { platform, spawnSyncImpl });
  } catch (_error) {
    commandLine = '';
  }
  if (!commandLine || !record.command) {
    log('WARN', 'llama.server.cleanup_identity_unavailable', { pid, retained: true });
    return { confirmed: false, pid };
  }
  if (!processCommandMatchesStored(commandLine, record.command)) {
    log('WARN', 'llama.server.force_kill_identity_unconfirmed', {
      pid,
      status: 'skipped',
      phase: 'reconcile',
    });
    clearPidFile(pidPath);
    return { confirmed: true, pid };
  }
  forceKillProcessTreeSync(pid, { platform, spawnSyncImpl });
  if (!verifyProcessExitedSync(pid, { isProcessAliveImpl })) {
    log('WARN', 'llama.server.orphan_kill_unverified', { pid, retained: true });
    return { confirmed: false, pid };
  }
  clearPidFile(pidPath);
  return { confirmed: true, pid };
}

module.exports = {
  PID_FILENAME,
  buildPidRecordCommand,
  clearOwnedPidFile,
  clearPidFile,
  getPidFilePath,
  llamaServerIdentityConfirmed,
  readPidFile,
  reapStalePidFile,
  reconcileRetainedPid,
  shutdownLlamaServerSync,
  writePidFile,
};
