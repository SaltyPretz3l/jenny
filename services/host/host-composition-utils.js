'use strict';

// Shared host composition helpers (row 235 W3.4):
// - `attachBackendDiagnosticLogging`: subscribes a BackendService to service-log,
//   diagnostic-entry, and diagnostic-drop events and drains early startup logs,
//   returning a detach() callback.
// - `assertNonOverlappingDir`: verifies two paths neither equal nor contain each
//   other (case-insensitive on Windows).

const path = require('node:path');

function comparablePath(targetPath) {
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSameOrWithin(parent, child) {
  const relative = path.relative(comparablePath(parent), comparablePath(child));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function assertNonOverlappingDir(left, right, onOverlap) {
  if (isSameOrWithin(left, right) || isSameOrWithin(right, left)) {
    throw onOverlap();
  }
}

function attachBackendDiagnosticLogging(backend, { log, logStore = null, broadcast = false } = {}) {
  const onServiceLog = (entry) => log(
    entry?.level || 'INFO',
    entry?.event || 'backend.service',
    entry?.details || entry?.data || {}
  );
  backend.on('service-log', onServiceLog);
  backend.drainEarlyServiceLogs?.().forEach(onServiceLog);

  let onDiagnosticEntry = null;
  let onDiagnosticDrop = null;
  if (logStore) {
    onDiagnosticEntry = (entry) => {
      if (entry?.event === 'sidecar.diagnostics.oversized_record') {
        logStore.recordDrop?.('sidecar', Number(entry?.data?.dropped_count) || 1);
      }
      logStore.append?.(entry, { broadcast, persist: true });
    };
    onDiagnosticDrop = (drop) => {
      logStore.recordDrop?.(drop?.source, drop?.count);
    };
    backend.on('diagnostic-entry', onDiagnosticEntry);
    backend.on('diagnostic-drop', onDiagnosticDrop);
  }

  return function detach() {
    backend.off('service-log', onServiceLog);
    if (onDiagnosticEntry) backend.off('diagnostic-entry', onDiagnosticEntry);
    if (onDiagnosticDrop) backend.off('diagnostic-drop', onDiagnosticDrop);
  };
}

module.exports = {
  assertNonOverlappingDir,
  attachBackendDiagnosticLogging,
  comparablePath,
  isSameOrWithin,
};
