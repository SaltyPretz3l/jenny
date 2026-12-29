'use strict';

// Shared wiring for the managed GPU servers (llama-server, NInfer, Strata) and
// the emergency sweep of every pid file those servers, the embedding server
// and kiwix-serve keep. runtime-shutdown.js builds each manager with wireManagedServer
// and sweeps the registry on the synchronous quit path.

const { ownsHelper } = require('../backend/local-subagent-engine');
const { isModelTransitionActive } = require('../backend/managed-engine-load');
const { withVramPreflight } = require('../backend/vram-load-preflight');
const { PID_FILENAME: LLAMA_SERVER_PID_FILENAME, shutdownLlamaServerSync } = require('../llama-server-pidfile');
const { NINFER_PID_FILENAME } = require('../ninfer-lifecycle');
const { STRATA_PID_FILENAME } = require('../strata-lifecycle');
const { KIWIX_PID_FILENAME } = require('../kiwix-lifecycle');
const { PID_FILE_NAME: EMBEDDING_PID_FILENAME } = require('./embedding-server-manager');

// Builds one managed server manager: the VRAM preflight around its lifecycle
// and the one onStateChange sequence every managed server shares. Engine
// differences arrive as arguments:
//   observe(kind, status)  advisory engine-state observer, always first
//   onStatus(status)       every state change (bridge event, runtime refresh)
//   onNotReady(status)     the release hook for a state other than ready;
//                          its result is the manager's to await
//   onReady(status)        runs before the re-broker (brokered bookkeeping)
//   rebroker(status)       hands the sidecar the new endpoint and key
function wireManagedServer({
  kind,
  lifecycleImpl,
  startKey,
  estimate,
  pidFileName,
  modelOf,
  getBackendService,
  createManager,
  managerOptions = {},
  observe = () => {},
  onStatus = null,
  onNotReady = null,
  onReady = null,
  rebroker = () => undefined,
}) {
  return createManager({
    ...managerOptions,
    lifecycle: withVramPreflight(lifecycleImpl, {
      startKey,
      engine: kind,
      estimate,
      getPreflight: () => getBackendService()?.vramLoadPreflight,
      pidFileName,
      modelOf,
    }),
    onStateChange: (status) => {
      observe(kind, status);
      if (onStatus) onStatus(status);
      if (status.state !== 'ready') return onNotReady ? onNotReady(status) : undefined;
      if (onReady) onReady(status);
      return rebroker(status);
    },
  });
}

// The sidecar's api_url and key follow a managed engine only while it is ready.
// Every launch mints a new key, so a ready engine the sidecar talks to (the
// openai-compatible primary, or a cloud primary's local subagent engine, row
// 179) is re-brokered; when it leaves readiness for good (stop, crash, watchdog,
// unload; not a parked identity the GPU handoff restores) the config is
// re-brokered again so the client drops the dead origin and that launch's key.
// viaPrimary: the engine can be the primary; viaHelper: it can be a helper.
const ENDPOINTS = Object.freeze({
  'llama-server': { readyReason: 'llama_server_ready', stopReason: 'local_subagent_engine_stopped', viaPrimary: false, viaHelper: true },
  ninfer: { readyReason: 'ninfer_ready', stopReason: 'ninfer_stopped', viaPrimary: true, viaHelper: true },
  strata: { readyReason: 'strata_ready', stopReason: 'strata_stopped', viaPrimary: true, viaHelper: false },
});

function createEndpointBrokering({ getBackendService, isShuttingDown = () => false }) {
  const brokered = { 'llama-server': false, ninfer: false, strata: false };
  function refresh(backendService, reason) {
    return Promise.resolve(backendService.refreshManagedConfig(reason)).catch(() => null); // it logs its own failure
  }
  // A llama-server helper has no primary route: it is brokered only while a helper.
  function markBrokered(kind) {
    brokered[kind] = ENDPOINTS[kind].viaPrimary || ownsHelper(getBackendService(), kind);
  }
  function release(kind, status) {
    if (!brokered[kind] || !['stopped', 'crashed'].includes(status.state) || status.identityRetained === true) return undefined;
    brokered[kind] = false; // cleared even on shutdown: the endpoint is gone either way
    // An engine switch initializes the sidecar for its new model itself; a re-broker
    // here would start a flight for the OLD model and refuse the switch as busy.
    const backendService = getBackendService();
    if (isShuttingDown() || status.stoppedBy === 'engine_switch' || isModelTransitionActive(backendService)) return undefined;
    const spec = ENDPOINTS[kind];
    const routed = (spec.viaPrimary && backendService?.currentEngineType === 'openai-compatible')
      || (spec.viaHelper && ownsHelper(backendService, kind));
    if (!routed || typeof backendService.refreshManagedConfig !== 'function') return undefined;
    return refresh(backendService, spec.stopReason);
  }
  // The ready path. An identity restore (chat GPU handoff) relaunched with the
  // key the parked turn already holds: nothing to re-broker, and a stack rebuild
  // would race the turn that is about to resume. A coordinated model switch
  // initializes the sidecar itself. Returned so the manager holds
  // ensureRunning() until the key is brokered.
  function rebroker(kind, status) {
    const backendService = getBackendService();
    if (status.identityReused === true || isModelTransitionActive(backendService)) return undefined;
    if ((backendService?.currentEngineType !== 'openai-compatible' && !ownsHelper(backendService, kind))
      || typeof backendService.refreshManagedConfig !== 'function') return undefined;
    return refresh(backendService, ENDPOINTS[kind].readyReason);
  }
  // The wireManagedServer arguments that follow the endpoint for one engine.
  function wiringFor(kind) {
    return {
      onReady: () => markBrokered(kind),
      onNotReady: (status) => release(kind, status),
      rebroker: (status) => rebroker(kind, status),
    };
  }
  return { ownsHelper, wiringFor };
}

// Every pid file a managed server keeps.
const MANAGED_PID_FILES = Object.freeze([
  Object.freeze({ kind: 'llama-server', fileName: LLAMA_SERVER_PID_FILENAME }),
  Object.freeze({ kind: 'ninfer', fileName: NINFER_PID_FILENAME }),
  Object.freeze({ kind: 'strata', fileName: STRATA_PID_FILENAME }),
  Object.freeze({ kind: 'embedding', fileName: EMBEDDING_PID_FILENAME }),
  Object.freeze({ kind: 'kiwix', fileName: KIWIX_PID_FILENAME }),
]);

// The emergency sweep: every managed pid file, whether or not its manager has
// a live handle (a crash mid-spawn or a retained orphan leaves a record and no
// handle). One failing entry never stops the others; one log line per file
// carries a result code and never a path. Returns { confirmed } for the sweep.
// Each file goes through shutdownLlamaServerSync: a pid is killed only while its
// live command line still matches the command recorded at spawn. The record
// stays (confirmed false) only for a kill that could not be verified.
function sweepManagedPidFilesSync({
  userDataPath,
  logger = () => {},
  entries = MANAGED_PID_FILES,
  shutdownLlamaServerSyncImpl = shutdownLlamaServerSync,
}) {
  let confirmed = true;
  for (const { kind, fileName } of entries) {
    let outcome;
    try {
      const result = shutdownLlamaServerSyncImpl({ userDataPath, pidFileName: fileName, logger });
      const retained = result?.hadState === true && result.retained === true;
      const code = result?.hadState !== true ? 'no_record'
        : (result.skipped || (result.killed === true ? 'killed' : (retained ? 'kill_unconfirmed' : 'not_running')));
      // Not identified (an unreadable or different command line) is not proof the process is gone.
      outcome = { code: String(code), confirmed: !retained && result?.skipped !== 'identity_unconfirmed' };
    } catch (_error) {
      outcome = { code: 'error', confirmed: false };
    }
    if (outcome?.confirmed !== true) confirmed = false;
    try {
      logger(outcome?.confirmed === true ? 'INFO' : 'WARN', 'runtime.pid_file_sweep', { kind, code: String(outcome?.code || 'unknown') });
    } catch (_error) { /* the log is advisory */ }
  }
  return { confirmed };
}

module.exports = {
  MANAGED_PID_FILES,
  createEndpointBrokering,
  sweepManagedPidFilesSync,
  wireManagedServer,
};
