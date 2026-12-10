const { normalizeRendererDiagnosticsDetails } = require('./log-entry-normalizer');

const DEFAULT_UNRESPONSIVE_GRACE_MS = 45000;

function createMainErrorHardening({
  app,
  processRef,
  log,
  stopRuntimeBeforeQuit,
  getMainLifecycle,
  emitFailedBackendStatus,
  unhandledFailureEvent = 'app.unhandled_failure',
  unresponsiveGraceMs = DEFAULT_UNRESPONSIVE_GRACE_MS,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  now = () => Date.now(),
}) {
  let crashGuardsRegistered = false;
  let emergencyShutdownTriggered = false;
  const activeUnresponsiveTimers = new Set();

  function clearAllUnresponsiveTimers() {
    for (const cancel of Array.from(activeUnresponsiveTimers)) {
      cancel();
    }
    activeUnresponsiveTimers.clear();
  }

  function resetForStartup() {
    emergencyShutdownTriggered = false;
    clearAllUnresponsiveTimers();
  }

  function requestEmergencyShutdown(reason, details = {}) {
    if (emergencyShutdownTriggered) {
      return;
    }
    emergencyShutdownTriggered = true;
    clearAllUnresponsiveTimers();
    const failureDetail = String(details.message || details.detail || reason || 'Unhandled failure');
    log('ERROR', unhandledFailureEvent, {
      reason: String(reason || 'unknown'),
      status: 'failed',
      ...details,
      message: failureDetail,
    });
    if (typeof emitFailedBackendStatus === 'function') {
      emitFailedBackendStatus(failureDetail, {
        reason: String(reason || 'unknown'),
        event: String(details.event || '').trim(),
      });
    }
    const lifecycle = typeof getMainLifecycle === 'function' ? getMainLifecycle() : null;
    if (lifecycle && typeof lifecycle.requestEmergencyShutdown === 'function') {
      void lifecycle.requestEmergencyShutdown({ exitCode: 1 }).catch(() => {
        app.exit(1);
      });
      return;
    }
    void Promise.resolve(stopRuntimeBeforeQuit())
      .catch(() => null)
      .finally(() => {
        app.exit(1);
      });
  }

  function registerGlobalCrashGuards() {
    if (crashGuardsRegistered) {
      return;
    }
    crashGuardsRegistered = true;
    processRef.on('uncaughtException', (error) => {
      requestEmergencyShutdown('uncaughtException', {
        event: 'process.uncaughtException',
        message: String(error && error.message || error),
        stack: String(error && error.stack || ''),
      });
    });
    processRef.on('unhandledRejection', (reason) => {
      requestEmergencyShutdown('unhandledRejection', {
        event: 'process.unhandledRejection',
        message: String(reason && reason.message || reason),
        stack: String(reason && reason.stack || ''),
      });
    });
  }

  function attachWindowCrashGuards(windowRef) {
    if (!windowRef || windowRef.isDestroyed()) {
      return;
    }
    const graceMs = Number.isFinite(unresponsiveGraceMs) && unresponsiveGraceMs >= 0
      ? Number(unresponsiveGraceMs)
      : DEFAULT_UNRESPONSIVE_GRACE_MS;
    let unresponsiveTimer = null;
    let unresponsiveStartedAt = 0;

    function cancelUnresponsiveTimer() {
      if (unresponsiveTimer !== null) {
        clearTimer(unresponsiveTimer);
        unresponsiveTimer = null;
      }
      unresponsiveStartedAt = 0;
      activeUnresponsiveTimers.delete(cancelUnresponsiveTimer);
    }

    windowRef.webContents.on('render-process-gone', (_event, details) => {
      cancelUnresponsiveTimer();
      const detail = details && typeof details === 'object' ? details : {};
      requestEmergencyShutdown('render-process-gone', {
        event: 'window.render_process_gone',
        reason: String(detail.reason || 'unknown'),
        exitCode: Number.isFinite(detail.exitCode) ? Number(detail.exitCode) : null,
        message: `Renderer process exited unexpectedly (${String(detail.reason || 'unknown')}).`,
      });
    });
    // Chromium fires `unresponsive` on transient main-thread stalls (e.g. a
    // heavy layout/render burst) and emits `responsive` once the task finishes.
    // Wait out a bounded grace period before escalating to emergency shutdown.
    windowRef.on('unresponsive', () => {
      if (emergencyShutdownTriggered || windowRef.isDestroyed()) {
        return;
      }
      if (graceMs <= 0) {
        requestEmergencyShutdown('renderer-unresponsive', {
          event: 'window.unresponsive',
          message: 'Renderer became unresponsive.',
        });
        return;
      }
      if (unresponsiveTimer !== null) {
        return;
      }
      unresponsiveStartedAt = now();
      log('WARN', 'window.unresponsive', {
        graceMs,
        message: 'Renderer became unresponsive; waiting for recovery before shutdown.',
      });
      activeUnresponsiveTimers.add(cancelUnresponsiveTimer);
      unresponsiveTimer = setTimer(() => {
        const elapsedMs = Math.max(0, now() - unresponsiveStartedAt);
        cancelUnresponsiveTimer();
        if (emergencyShutdownTriggered || windowRef.isDestroyed()) {
          return;
        }
        requestEmergencyShutdown('renderer-unresponsive', {
          event: 'window.unresponsive',
          graceMs,
          elapsedMs,
          message: 'Renderer remained unresponsive after grace period.',
        });
      }, graceMs);
      if (unresponsiveTimer && typeof unresponsiveTimer.unref === 'function') {
        unresponsiveTimer.unref();
      }
    });
    windowRef.on('responsive', () => {
      if (unresponsiveTimer === null) {
        return;
      }
      const elapsedMs = Math.max(0, now() - unresponsiveStartedAt);
      cancelUnresponsiveTimer();
      log('INFO', 'window.responsive', {
        elapsedMs,
        message: 'Renderer became responsive again.',
      });
    });
    windowRef.on('closed', cancelUnresponsiveTimer);
  }

  return {
    attachWindowCrashGuards,
    registerGlobalCrashGuards,
    resetForStartup,
    requestEmergencyShutdown,
  };
}

function createRendererDiagnosticsHandler(log) {
  return (_event, payload) => {
    log('ERROR', 'renderer.unhandled_error', normalizeRendererDiagnosticsDetails(payload));
    return { ok: true };
  };
}

module.exports = {
  DEFAULT_UNRESPONSIVE_GRACE_MS,
  createMainErrorHardening,
  createRendererDiagnosticsHandler,
};
