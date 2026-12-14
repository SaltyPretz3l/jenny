'use strict';

// Shared NDJSON stdio child-process supervision primitives for Electron main's
// native Rust helpers: services/workspace-toolchain-client.js (jenny-toolchain)
// and services/computer-helper/host.js (jenny-computer).

function codedError(code, message = code, reason = '') {
  const error = Object.assign(new Error(message || code), { code });
  if (reason) error.reason = reason;
  return error;
}

// Tracks crashes/restarts within a sliding time window.
function createCrashWindowTracker({ maxCount = 3, windowMs = 60_000, now = Date.now } = {}) {
  let timestamps = [];
  let total = 0;

  function prune() {
    const cutoff = now() - windowMs;
    timestamps = timestamps.filter((at) => at > cutoff);
    return timestamps;
  }

  return {
    record() {
      timestamps.push(now());
      total += 1;
    },
    limitReached() {
      return prune().length >= maxCount;
    },
    tryConsume() {
      if (prune().length >= maxCount) return false;
      timestamps.push(now());
      total += 1;
      return true;
    },
    reset() {
      timestamps = [];
    },
    totalCount() {
      return total;
    },
  };
}

// Bounded byte-buffer NDJSON line reader with CRLF stripping and overflow refusal.
function createBoundedNdjsonLineReader({ maxFrameBytes, onLine, onOverflow }) {
  let buffer = Buffer.alloc(0);
  return {
    push(chunk, shouldStop = () => false) {
      if (shouldStop()) return;
      buffer = Buffer.concat([buffer, chunk]);
      let newline = buffer.indexOf(10);
      while (newline >= 0) {
        let line = buffer.subarray(0, newline);
        buffer = buffer.subarray(newline + 1);
        if (line.length > 0 && line[line.length - 1] === 13) {
          line = line.subarray(0, line.length - 1);
        }
        if (line.length > maxFrameBytes) {
          onOverflow();
          return;
        }
        if (line.length > 0) onLine(line.toString('utf8'));
        if (shouldStop()) return;
        newline = buffer.indexOf(10);
      }
      if (buffer.length > maxFrameBytes) onOverflow();
    },
  };
}

// Pending JSON-RPC/NDJSON request registry with per-request timers.
function createPendingRequestRegistry({
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
} = {}) {
  const pending = new Map();

  function add(id, record, timeoutMs, onTimeout) {
    const timer = setTimeoutImpl(() => {
      const item = pending.get(id);
      if (!item) return;
      pending.delete(id);
      onTimeout(item);
    }, timeoutMs);
    const stored = { ...record, timer };
    pending.set(id, stored);
    return stored;
  }

  function take(id) {
    const item = pending.get(id);
    if (!item) return null;
    pending.delete(id);
    clearTimeoutImpl(item.timer);
    return item;
  }

  function rejectMatching(predicate, onReject) {
    for (const [id, item] of [...pending]) {
      if (!predicate(item, id)) continue;
      pending.delete(id);
      clearTimeoutImpl(item.timer);
      onReject(item, id);
    }
  }

  return {
    add,
    take,
    rejectMatching,
    values: () => pending.values(),
    size: () => pending.size,
  };
}

function waitForProcessExit(exitedPromise, timeoutMs, {
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
} = {}) {
  return new Promise((resolve) => {
    const timer = setTimeoutImpl(resolve, timeoutMs);
    exitedPromise.then(() => {
      clearTimeoutImpl(timer);
      resolve();
    });
  });
}

// Graceful shutdown -> wait -> kill -> wait sequence shared by both helpers.
async function shutdownChildProcess({
  child,
  writeShutdown,
  isDone,
  exitedPromise,
  gracefulTimeoutMs,
  killTimeoutMs = gracefulTimeoutMs,
  onKillError = () => {},
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
}) {
  try {
    writeShutdown();
  } catch (_error) { /* child is already going away */ }
  await waitForProcessExit(exitedPromise, gracefulTimeoutMs, { setTimeoutImpl, clearTimeoutImpl });
  if (isDone()) return;
  try {
    child.kill();
  } catch (error) {
    onKillError(error);
  }
  await waitForProcessExit(exitedPromise, killTimeoutMs, { setTimeoutImpl, clearTimeoutImpl });
}

module.exports = {
  codedError,
  createBoundedNdjsonLineReader,
  createCrashWindowTracker,
  createPendingRequestRegistry,
  shutdownChildProcess,
};
