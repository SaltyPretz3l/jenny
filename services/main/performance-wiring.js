'use strict';

/* services/main/performance-wiring.js - composes the performance service against
 * the live desktop backend (row 59 checkpoint 6): one inference intake, one GPU
 * collector + warning tracker + sampler per host process, and the bridge service
 * over them. Published as `backendService.inferenceIntake` (the notification
 * router and the chat.send fill) and `backendService.performance` (the bridge).
 * Desktop only; the hosted composition never constructs it.
 *
 * Runtime identity: the managed NInfer {pid, createdAt} is resolved ONCE per
 * launch (cached by pid, reset by `refreshRuntime`, which the NInfer manager's
 * state-change hook calls) because the creation-time query is far too slow to run
 * per sample. "Active generation": a chat stream is live while the managed NInfer
 * serves the openai-compatible engine.
 *
 * Row 187 W2 + Q1: while either the performance counter or GPU memory warnings are
 * on, a ready managed llama-server is a runtime identity too when NInfer is not ready
 * (the two never serve at once), so its process is the sampled "managed process": the
 * calibrated GPU warnings watch it alongside NInfer, and while the counter is on the
 * rail also shows its GPU use and its model's memory split (model_memory_split,
 * model-memory-split-source.js). When both settings are off, neither engine triggers a
 * start-time lookup or sampler identity. The llama-server manager's state-change hook,
 * and a settings change, call `refreshRuntime`.
 */

const { createInferenceIntake } = require('../performance/inference-intake');
const { createGpuCollector } = require('../performance/gpu-collector');
const { createGpuWarningTracker } = require('../performance/gpu-warning-state');
const { createGpuSampler } = require('../performance/gpu-sampler');
const { createPerformanceService } = require('../performance/performance-service');
const { createModelMemorySplitSource, readyPid } = require('../performance/model-memory-split-source');
const { getProcessStartTime: defaultGetProcessStartTime } = require('../backend/process-utils');
const { isTerminalChatStreamType } = require('../chat-stream-bridge-support');

const RECHECK_AFTER_TERMINAL_MS = 250;

function createPerformanceWiring({
  backendService, shellConfigService, getNinferManager = () => null, getLlamaServerManager = () => null,
  sendBridgeEvent = () => {}, log = () => {},
  now = Date.now, platform = process.platform, getProcessStartTime = defaultGetProcessStartTime,
  createCollector = () => createGpuCollector({ platform, now }),
  createTracker = () => createGpuWarningTracker({ now }),
} = {}) {
  const loadPersistedSummaries = (sessionId) => backendService?.usageHistory?.getLatestSessionInferencePerformance?.(sessionId) || null;
  const loadPersistedHistory = (sessionId) => backendService?.usageHistory?.getSessionInferenceHistory?.(sessionId) || null;
  const intake = createInferenceIntake({ now, loadPersistedSummaries, loadPersistedHistory });
  const tracker = createTracker();
  let service = null;
  // The sampler runs the tracker on every sample; the service hears about changes through this wrapper.
  const observedTracker = {
    accept: (sample, context) => {
      const result = tracker.accept(sample, context);
      service?.noteGpuSample();
      return result;
    },
    snapshot: () => tracker.snapshot(),
    dismiss: (id) => tracker.dismiss(id),
  };
  const sampler = createGpuSampler({ collector: createCollector(), tracker: observedTracker, now });

  const ninferStatus = () => {
    try { return getNinferManager?.()?.getStatus?.() || null; } catch (_error) { return null; }
  };
  const llamaStatus = () => {
    try { return getLlamaServerManager?.()?.getStatus?.() || null; } catch (_error) { return null; }
  };
  const splitSource = createModelMemorySplitSource({ getLlamaServerStatus: llamaStatus, getNinferStatus: ninferStatus });

  const getAggregateMeta = () => {
    const llama = llamaStatus();
    if (llama && llama.state === 'ready') {
      return { slots: Number(llama.slots) || 1, model_name: String(llama.alias || '').trim() };
    }
    const ninfer = ninferStatus();
    if (ninfer && ninfer.state === 'ready') {
      return { slots: 1, model_name: String(ninfer.displayName || ninfer.alias || '').trim() };
    }
    return { slots: 1, model_name: '' };
  };
  const getChildSessions = (sessionId) => {
    try {
      const store = backendService?.sessionStore;
      if (typeof store?.getSessionIds === 'function' && typeof store?.peekSessionSummary === 'function') {
        const out = [];
        for (const id of store.getSessionIds()) {
          const summary = store.peekSessionSummary(id);
          if (summary?.spawned_from?.parent_session_id === sessionId) {
            out.push({ id, title: String(summary.title || '').trim() });
          }
        }
        return out;
      }
      const list = store?.listSessions?.();
      if (!Array.isArray(list)) return [];
      return list
        .filter((summary) => summary?.spawned_from?.parent_session_id === sessionId)
        .map((summary) => ({ id: summary.id, title: String(summary.title || '').trim() }));
    } catch (_error) {
      return [];
    }
  };

  service = createPerformanceService({
    shellConfig: shellConfigService, intake, sampler, tracker,
    emitChanged: (event) => sendBridgeEvent('performance.onChanged', event), now,
    modelSplits: (gpu) => splitSource.entries(gpu),
    getAggregateMeta,
    getChildSessions,
  });

  let cachedPid = 0;
  let ticket = 0;
  // A failed start-time lookup (the helper resolves '' on timeout) is retried, at most every 30 s.
  let failedPid = 0;
  let retryAfter = 0;
  function lookupFailed(pid, mine, message) {
    if (mine !== ticket) return;
    log('WARN', 'performance.runtime_identity_unavailable', { message: String(message).slice(0, 160) });
    cachedPid = 0; failedPid = pid; retryAfter = now() + 30000;
  }
  function refreshRuntime() {
    const pid = service.isGpuMonitoringOn() ? (readyPid(ninferStatus()) || readyPid(llamaStatus())) : 0;
    if (pid === cachedPid) return;
    if (pid && pid === failedPid && now() < retryAfter) return;
    cachedPid = pid;
    const mine = ++ticket;
    service.setRuntimeIdentity(null);
    if (!pid) return;
    Promise.resolve().then(() => getProcessStartTime(pid)).then((createdAt) => {
      // A newer launch (or a stop) retires this lookup.
      if (mine !== ticket) return;
      if (createdAt) { failedPid = 0; service.setRuntimeIdentity({ pid, createdAt: String(createdAt) }); }
      else lookupFailed(pid, mine, 'start_time_unavailable');
    }).catch((error) => lookupFailed(pid, mine, error?.message || error));
    refreshActive();
  }

  function refreshActive() {
    const engine = String(backendService?.currentEngineType || '').trim().toLowerCase();
    const managedReady = ninferStatus()?.state === 'ready' || llamaStatus()?.state === 'ready';
    const live = Number(backendService?.activeStreams?.size) > 0 && managedReady
      && (!engine || engine === 'openai-compatible');
    service.setActiveGeneration(live);
  }

  let recheck = null;
  backendService?.on?.('chat-stream', (event) => {
    const type = event?.type;
    if (type === 'started') refreshActive();
    else if (isTerminalChatStreamType(type)) {
      refreshActive();
      clearTimeout(recheck);
      recheck = setTimeout(refreshActive, RECHECK_AFTER_TERMINAL_MS);
      recheck.unref?.();
    }
  });
  shellConfigService?.on?.('changed', (_state, details) => {
    // Counter and GPU-warning settings decide whether a managed runtime is monitored (row 187 W2/Q1): re-read first.
    if (details?.reason === 'performance_telemetry_updated') { refreshRuntime(); service.refreshDemand(); }
    // An import or reset replaces the block without updateSettings: open views refetch.
    else if (details?.reason === 'state_replaced') { refreshRuntime(); service.refreshDemand(); service.notifySettingsChanged(); }
  });

  const onUsageUpdated = (detail) => {
    if (detail?.cleared === true) {
      intake.clearAll();
      service.notifySettingsChanged();
    } else if (detail?.sessionId && Number(detail.clearedTurnCount) > 0) {
      intake.forgetSession(detail.sessionId);
      sendBridgeEvent('performance.onChanged', { session_id: detail.sessionId, terminal: true, scope: 'inference' });
    }
  };
  backendService?.usageHistory?.on?.('updated', onUsageUpdated);

  const dispose = service.dispose;
  service.refreshRuntime = refreshRuntime;
  service.dispose = () => {
    clearTimeout(recheck);
    backendService?.usageHistory?.off?.('updated', onUsageUpdated);
    dispose();
  };
  if (backendService) {
    backendService.inferenceIntake = intake;
    backendService.performance = service;
  }
  refreshRuntime();
  return service;
}

module.exports = { createPerformanceWiring };
