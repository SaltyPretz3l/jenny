'use strict';

// How the previous run of this profile ended (2026-12-14 harness review, F1).
// Jenny died mid test suite with no log line, no Windows event and stale child
// records, and nothing said whether it was killed, signalled or crashed. Each
// run now writes `run-state.json` at app ready and stamps how it ended, all
// synchronously; the next start reads it and logs `app.previous_run_ended`.
// A record with no end means the process never reached any exit path: killed
// from outside (TerminateProcess, taskkill /F), a native crash, or power loss.

const path = require('node:path');

const RUN_RECORD_FILE = 'run-state.json';
const MAX_RECORD_BYTES = 4096;
const SCHEMA_VERSION = 1;
const END_KINDS = new Set(['exited', 'signal', 'emergency']);

function readPreviousRecord(fs, filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > MAX_RECORD_BYTES) return { status: 'unreadable' };
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== SCHEMA_VERSION) {
      return { status: 'unreadable' };
    }
    return { status: 'ok', record: parsed };
  } catch (error) {
    return { status: error && error.code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
}

function finiteOrNull(value) {
  return Number.isFinite(value) ? value : null;
}

function describePrevious(record, now) {
  const end = record.end && typeof record.end === 'object' && END_KINDS.has(record.end.kind)
    ? record.end
    : null;
  const startedAt = finiteOrNull(record.startedAt);
  return {
    ended: end ? end.kind : 'unrecorded',
    previousPid: finiteOrNull(record.pid),
    previousParentPid: finiteOrNull(record.ppid),
    previousStartedAt: startedAt === null ? null : new Date(startedAt).toISOString(),
    ...(end ? {
      endedAt: Number.isFinite(end.at) ? new Date(end.at).toISOString() : null,
      ...(typeof end.signal === 'string' ? { signal: end.signal.slice(0, 32) } : {}),
      ...(typeof end.reason === 'string' ? { reason: end.reason.slice(0, 64) } : {}),
      ...(Number.isInteger(end.exitCode) ? { exitCode: end.exitCode } : {}),
    } : {}),
    // Uptime, measured to the end stamp or, when there is none, to this start.
    uptimeMs: startedAt === null ? null : Math.max(0, (end && Number.isFinite(end.at) ? end.at : now) - startedAt),
  };
}

function createRunRecord({
  fs = require('node:fs'),
  getUserDataPath,
  pid = process.pid,
  ppid = process.ppid,
  now = () => Date.now(),
  log = () => {},
} = {}) {
  let record = null;
  let filePath = null;

  function writeSync() {
    const tempPath = `${filePath}.${pid}.tmp`;
    fs.writeFileSync(tempPath, `${JSON.stringify(record)}\n`, 'utf8');
    fs.renameSync(tempPath, filePath);
  }

  // Called once at app ready: reports the previous run, then starts this one.
  function begin() {
    if (record) return;
    try {
      filePath = path.join(getUserDataPath(), RUN_RECORD_FILE);
    } catch (_error) {
      return;
    }
    const previous = readPreviousRecord(fs, filePath);
    if (previous.status === 'ok') {
      const facts = describePrevious(previous.record, now());
      // Anything but a normal exit is worth a WARN: it is the first clue after a crash.
      const clean = facts.ended === 'exited' && (facts.exitCode === undefined || facts.exitCode === 0);
      log(clean ? 'INFO' : 'WARN', 'app.previous_run_ended', facts);
    } else if (previous.status === 'unreadable') {
      log('WARN', 'app.previous_run_ended', { ended: 'unknown', reason: 'record_unreadable' });
    }
    record = { schemaVersion: SCHEMA_VERSION, pid, ppid, startedAt: now(), end: null };
    try {
      writeSync();
    } catch (error) {
      record = null;
      log('WARN', 'app.run_record_write_failed', { message: String(error && error.message || error).slice(0, 200) });
    }
  }

  // Synchronous and first-wins: a signal or emergency stamp is not overwritten
  // by the process 'exit' that follows it.
  function end(kind, details = {}) {
    if (!record || record.end || !END_KINDS.has(kind)) return false;
    record.end = {
      kind,
      at: now(),
      ...(typeof details.signal === 'string' ? { signal: details.signal } : {}),
      ...(typeof details.reason === 'string' ? { reason: details.reason } : {}),
      ...(Number.isInteger(details.exitCode) ? { exitCode: details.exitCode } : {}),
    };
    try {
      writeSync();
      return true;
    } catch (_error) {
      record.end = null; // a later exit path may still stamp
      return false; // An exit path must never throw.
    }
  }

  return { begin, end };
}

// The main process's exit wiring: the lifecycle's emergency callback and the
// `exit`/signal handlers of registerEmergencyShutdownHandlers.
function createRunExitHooks({
  runEmergencyShutdown,
  getProcessLogWriter = () => null,
  log = () => {},
  exitProcess = (code) => process.exit(code),
  ...recordOptions
} = {}) {
  const record = createRunRecord({ log, ...recordOptions });
  // process.exit drops the writer's async queue: append what is left now.
  const flushLog = () => {
    try { getProcessLogWriter()?.flushSync?.(); } catch (_error) { /* exit path */ }
  };
  return {
    begin: record.begin,
    // Each stamps first: a kill during the stop below still leaves the record.
    onEmergencyShutdown({ reason } = {}) {
      record.end('emergency', { reason });
      runEmergencyShutdown();
    },
    onExit(code) {
      record.end('exited', { exitCode: code });
      try { runEmergencyShutdown(); } finally { flushLog(); }
    },
    onSignal(signal) {
      record.end('signal', { signal });
      log('WARN', 'app.signal_received', { signal });
      try {
        runEmergencyShutdown();
      } finally {
        flushLog();
        exitProcess(signal === 'SIGINT' ? 130 : 143);
      }
    },
  };
}

module.exports = {
  RUN_RECORD_FILE,
  createRunExitHooks,
  createRunRecord,
};
