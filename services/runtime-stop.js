async function stopRuntimeWithDependencies({
  shellConfigService,
  systemStats,
  unattendedGuard = systemStats?.unattendedGuard,
  schedulerService,
  backendService,
  clearSuggestionCacheImpl,
  suggestionCacheValue,
  emitLifecycleProgressImpl,
  logImpl,
  runEmergencyShutdownImpl,
  shutdownStepCount = 7,
  shutdownDoneStepIndex = 6,
  shutdownStepIndexByPhase = {},
  signal,
} = {}) {
  if (signal?.aborted) return;
  try {
    // The async flush rides out a lock an outside program holds on the config
    // file; the sync one is the fallback for a service without it.
    if (typeof shellConfigService?.flushPendingWorkspaceWriteAsync === 'function') {
      await shellConfigService.flushPendingWorkspaceWriteAsync({ signal });
      if (signal?.aborted) return;
    } else if (typeof shellConfigService?.flushPendingWorkspaceWrite === 'function') {
      shellConfigService.flushPendingWorkspaceWrite();
    }
    if (unattendedGuard) {
      unattendedGuard.stop();
    }
    systemStats?.reminderNotifier?.stop();
    systemStats?.desktopNotifier?.stop();
    if (systemStats) {
      systemStats.stop();
    }
    if (schedulerService) {
      schedulerService.stop();
    }
    clearSuggestionCacheImpl(suggestionCacheValue);
    if (backendService) {
      // Sandbox reconciliation failure must not skip the graceful backend
      // stop below (stream drain + sidecar shutdown); its receipts survive
      // for the next start to reconcile.
      try {
        await backendService.commandSandbox?.close();
      } catch (sandboxError) {
        logImpl('WARN', 'command_sandbox.close_failed', {
          message: String(sandboxError?.reason || sandboxError?.message || sandboxError),
        });
      }
      await backendService.stop({
        ollamaShutdownScope: 'any_local',
        onProgress: (phase, detail) => {
          if (signal?.aborted) return;
          const idx = shutdownStepIndexByPhase[phase] ?? 0;
          emitLifecycleProgressImpl('shutdown', phase, detail, idx, shutdownStepCount);
        },
      });
    }
    if (signal?.aborted) return;
    emitLifecycleProgressImpl(
      'shutdown',
      'done',
      'Shutdown complete',
      shutdownDoneStepIndex,
      shutdownStepCount
    );
  } catch (error) {
    if (signal?.aborted) return;
    logImpl('ERROR', 'backend.stop_failed', { message: String(error.message || error) });
    if (backendService) {
      try {
        await backendService.ollamaManager.stop({ scope: 'any_local' });
      } catch (_ollamaError) {
        // best effort
      }
    }
    if (signal?.aborted) return;
    emitLifecycleProgressImpl(
      'shutdown',
      'done',
      'Shutdown complete',
      shutdownDoneStepIndex,
      shutdownStepCount,
      String(error.message || error)
    );
  } finally {
    if (!signal?.aborted) runEmergencyShutdownImpl();
  }
}

module.exports = {
  stopRuntimeWithDependencies,
};
