'use strict';
// Orchestrator for the Workspace IDE Test Runner. The ONLY module the IPC layer
// calls; the renderer never touches child_process. Owns the single-run lock, the
// default-timeout floor, crash/reload reconciliation, status mapping, and the
// CMP error envelope. Delegates execution to backend/workspace-test-runner-runner
// and persistence to workspace-test-runner-history.

const path = require('path');
const { createTestRunnerObservation, scopeOf } = require('./workspace-test-runner-observation');

const {
  normalizeConfigs,
  normalizeConfigsDetailed,
  findConfig,
  REJECT_REASONS,
} = require('./workspace-test-runner-config');
const { parseSummaryBounded } = require('./workspace-test-runner-summary');
const { WORKSPACE_TEST_RUNNER_ERROR_CODES } = require('./backend/error-codes');
const { isChildPath, resolveRealPathSafe } = require('./backend/path-utils');
const { createWorkspaceTestRunnerResources } = require('./workspace-test-runner-resources');
const { createExecContextResolver, setVar } = require('./workspace-exec-context');

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
// S18: an upper bound on stored configurations per workspace, so a malformed or
// runaway authoring write can't grow the per-root config file without limit.
const MAX_CONFIGS = 50;
// Who asked for a run. Absent on the renderer's own run path (the user), so
// every pre-existing record shape is unchanged; the model-facing `verify` tool
// sets 'jenny'. Anything else is dropped rather than recorded.
const RUN_INITIATORS = Object.freeze(['jenny', 'user']);
const MAX_GATE_ATTEMPT = 99;

const MESSAGES = {
  [WORKSPACE_TEST_RUNNER_ERROR_CODES.ROOT_MISSING]: 'No workspace root is configured; choose a workspace folder first.',
  [WORKSPACE_TEST_RUNNER_ERROR_CODES.CONFIG_NOT_FOUND]: 'That test configuration no longer exists.',
  [WORKSPACE_TEST_RUNNER_ERROR_CODES.CWD_OUTSIDE_ROOT]: 'The test working directory must stay inside the workspace.',
  [WORKSPACE_TEST_RUNNER_ERROR_CODES.CONFIG_ACTIVE_RUN]: 'That configuration has an active test run and cannot be removed until it finishes or is stopped.',
  [WORKSPACE_TEST_RUNNER_ERROR_CODES.ALREADY_RUNNING]: 'A test run is already in progress.',
};

// S16: resolve a config's declared cwd against the workspace root. Empty -> root;
// relative -> joined to root; absolute -> used as-is (path.resolve gives all three:
// resolve(root,'') === resolve(root); resolve(root, abs) === abs).
function resolveEffectiveCwd(root, configCwd) {
  return path.resolve(root, configCwd || '.');
}

// S16: the effective cwd must realpath-resolve INSIDE the root. isChildPath is
// realpath-based (so a symlink escape is caught) but returns false when the cwd IS
// the root (the relative path is ''); the root itself is an allowed working dir.
function cwdInsideRoot(root, effectiveCwd) {
  if (resolveRealPathSafe(effectiveCwd) === resolveRealPathSafe(root)) {
    return true;
  }
  return isChildPath(root, effectiveCwd);
}

// What both runners accept: the Windows contained runner refuses more than 128 keys and
// any message over 1 MiB (sidecar/ai/tools/builtins/contained_process_helper.py).
const MAX_RUN_ENV_KEYS = 128;
const MAX_RUN_OVERLAY_BYTES = 256 * 1024;

// The run's userEnv: the project overlay first, then the config's own string keys, which
// win (on Windows by any spelling of the name). The overlay fills only the room left.
function buildRunUserEnv(context, configEnv, platform = process.platform) {
  const config = configEnv && typeof configEnv === 'object' && !Array.isArray(configEnv)
    ? Object.entries(configEnv).filter(([, value]) => typeof value === 'string')
    : [];
  const merged = {};
  const room = MAX_RUN_ENV_KEYS - config.length;
  let count = 0;
  let bytes = 0;
  for (const [name, value] of Object.entries(context?.overlayVars || {})) {
    bytes += name.length + value.length;
    if (count >= room || bytes > MAX_RUN_OVERLAY_BYTES) break;
    merged[name] = value;
    count += 1;
  }
  for (const [key, value] of config) setVar(merged, key, value, platform);
  return merged;
}

function envelope(code, message = MESSAGES[code]) {
  return { error: { code, message: message || 'Test runner error.' } };
}

function readAttribution(payload) {
  const out = {};
  const initiator = payload && typeof payload.initiator === 'string' ? payload.initiator.trim() : '';
  if (RUN_INITIATORS.includes(initiator)) {
    out.initiator = initiator;
  }
  const attempt = payload ? Number(payload.gateAttempt) : NaN;
  if (Number.isInteger(attempt) && attempt > 0 && attempt <= MAX_GATE_ATTEMPT) {
    out.gateAttempt = attempt;
  }
  return out;
}

/**
 * @param {{
 *   runner:{runTestCommand:Function}, history:object,
 *   rootProvider:Function, configProvider:Function,
 *   now?:Function, defaultTimeoutMs?:number, makeRunId?:Function,
 * }} deps
 */
function createWorkspaceTestRunnerService(deps = {}) {
  const runner = deps.runner;
  const history = deps.history;
  const rootProvider = typeof deps.rootProvider === 'function' ? deps.rootProvider : () => '';
  const configProvider = typeof deps.configProvider === 'function' ? deps.configProvider : () => [];
  const now = typeof deps.now === 'function' ? deps.now : () => new Date();
  const defaultTimeoutMs = Number.isFinite(Number(deps.defaultTimeoutMs)) && Number(deps.defaultTimeoutMs) > 0
    ? Number(deps.defaultTimeoutMs)
    : DEFAULT_TIMEOUT_MS;
  // S13: optional live-state callback. The wiring turns each call into a
  // workspaceTestRunner.onStateChanged bridge push so the Home widget can badge
  // the running config without a per-widget poll. Best-effort; a throwing
  // listener never derails a run.
  const onStateChange = typeof deps.onStateChange === 'function' ? deps.onStateChange : null;
  // S18: persistence sink for the config authoring write path. The wiring writes
  // the per-root config FileJsonStore; absent (bare unit), saveConfigs still
  // normalizes + returns but persists nothing.
  const configWriter = typeof deps.configWriter === 'function' ? deps.configWriter : null;
  const summaryParser = typeof deps.summaryParser === 'function' ? deps.summaryParser : parseSummaryBounded;
  const log = typeof deps.log === 'function' ? deps.log : null;
  const execContext = deps.execContext && typeof deps.execContext.resolve === 'function'
    ? deps.execContext
    : createExecContextResolver({ baseEnv: process.env });
  const resources = createWorkspaceTestRunnerResources({
    resourceAdmissionProvider: deps.resourceAdmissionProvider ?? null,
  });
  const observations = createTestRunnerObservation({now});
  let runCounter = 0;
  const makeRunId = typeof deps.makeRunId === 'function'
    ? deps.makeRunId
    : () => `run-${now().getTime().toString(36)}-${(runCounter += 1)}`;

  // S5b: reconcile crash/reload-orphaned 'running' records on construction, so a
  // phantom 'running' can never poison trend math.
  let activeRun = null;
  // S14: the AbortController for the in-flight run; abort() trips its signal, which
  // the runner observes (kills the process tree + resolves status:'aborted').
  let activeController = null;
  let activeSettlement = null;
  let resolveActiveSettlement = null;
  let activeTerminationRetry = null;
  let activeTerminationRetryPromise = null;
  let activeResourceAdmission = null;
  let activeCleanupHistory = null;
  let activeRequestAbortCleanup = null;
  let disposePromise = null;
  let disposed = false;
  try {
    history?.reconcileRunning?.();
  } catch (_error) {
    /* best-effort reconcile */
  }

  // S13: notify the injected listener of a run lifecycle transition. activeRun
  // reflects the post-transition state (the runId still in flight, or null once
  // cleared) so a late subscriber can reconcile from getState.
  function emitState(phase, configId, runId) {
    if (!onStateChange) {
      return;
    }
    try {
      onStateChange({ phase, configId, runId, activeRun: activeRun ? activeRun.runId : null });
    } catch (_error) {
      /* a listener must never derail a run */
    }
  }

  function releaseActiveRun(configId, runId, cleanupConfirmed = true) {
    if (!activeRun || activeRun.runId !== runId) return false;
    activeRequestAbortCleanup?.();
    activeRequestAbortCleanup = null;
    activeCleanupHistory = null;
    observations.settle(runId, cleanupConfirmed);
    activeRun = null;
    activeController = null;
    activeTerminationRetry = null;
    activeTerminationRetryPromise = null;
    activeResourceAdmission = null;
    emitState('finished', configId, runId);
    return true;
  }

  function resolveRoot() {
    return String(rootProvider() || '').trim();
  }

  function currentConfigs() {
    return normalizeConfigs(configProvider());
  }

  function runAuthorityCurrent(root, scope) {
    scope?.assertCurrent();
    return String(scope ? scope.root : resolveRoot()).trim() === root;
  }

  function listConfigs() {
    if (!resolveRoot()) {
      return envelope(WORKSPACE_TEST_RUNNER_ERROR_CODES.ROOT_MISSING);
    }
    return { configs: currentConfigs() };
  }

  // S18: persist the authored configurations. Malformed/duplicate/over-cap
  // entries are normalize-dropped (never thrown), so the store always holds a
  // valid, bounded set; the normalized result is returned so the caller can
  // reflect exactly what persisted, and every drop is named in `rejected` so
  // the authoring UI can say why a configuration did not appear instead of
  // reporting success for one that silently vanished. No root -> nothing is
  // written.
  // WIDE-032: a save that would drop the configuration with an active run is
  // refused outright (typed CONFIG_ACTIVE_RUN, nothing written) rather than
  // silently persisting a set whose Stop control the renderer can no longer
  // reach while the process keeps running.
  function saveConfigs(configs) {
    const root = resolveRoot();
    if (!root) {
      return envelope(WORKSPACE_TEST_RUNNER_ERROR_CODES.ROOT_MISSING);
    }
    const detailed = normalizeConfigsDetailed(configs);
    const normalized = detailed.configs.slice(0, MAX_CONFIGS);
    const rejected = detailed.rejected.concat(
      detailed.configs.slice(MAX_CONFIGS).map((config) => ({ id: config.id, reason: REJECT_REASONS.OVER_CAP }))
    );
    if (activeRun && resolveRealPathSafe(activeRun.root) === resolveRealPathSafe(root)
      && !findConfig(normalized, activeRun.configId)) {
      return envelope(WORKSPACE_TEST_RUNNER_ERROR_CODES.CONFIG_ACTIVE_RUN);
    }
    if (configWriter) {
      configWriter(normalized);
    }
    return { configs: normalized, rejected };
  }

  async function run(payload, scope = null) {
    if (disposed) {
      return envelope(
        WORKSPACE_TEST_RUNNER_ERROR_CODES.ALREADY_RUNNING,
        'The test runner is shutting down and cannot start another run.'
      );
    }
    scope?.assertCurrent();
    const root = scope ? scope.root : resolveRoot();
    const runHistory = scope ? scope.history : history;
    if (!root) {
      return envelope(WORKSPACE_TEST_RUNNER_ERROR_CODES.ROOT_MISSING);
    }
    const configId = String((payload && payload.configId) || '').trim();
    const includeOutput = payload ? payload.includeOutput === true : false;
    const attribution = readAttribution(payload);
    const config = findConfig(scope ? normalizeConfigs(scope.configs) : currentConfigs(), configId);
    if (!config) {
      return envelope(WORKSPACE_TEST_RUNNER_ERROR_CODES.CONFIG_NOT_FOUND);
    }
    // S16: validate the effective cwd is contained within the root BEFORE the lock
    // or any history write, so an escaping config never spawns or records a run.
    const effectiveCwd = resolveEffectiveCwd(root, config.cwd);
    if (!cwdInsideRoot(root, effectiveCwd)) {
      return envelope(WORKSPACE_TEST_RUNNER_ERROR_CODES.CWD_OUTSIDE_ROOT);
    }
    if (activeRun) {
      // A run Jenny asked for that the user's own run pre-empted is worth a
      // history mark: it is the only way the panel can say "skipped" for the
      // verification gate. The user's own double-click stays silent, as before.
      if (attribution.initiator === 'jenny') {
        try {
          runHistory?.recordSkip?.(configId, {
            runId: String(makeRunId()),
            startedAt: now().toISOString(),
            reason: 'already_running',
            ...attribution,
          });
        } catch (_error) {
          /* a history hiccup must not turn a refusal into a throw */
        }
      }
      return envelope(WORKSPACE_TEST_RUNNER_ERROR_CODES.ALREADY_RUNNING);
    }

    const activity = {schema_version:1, label:config.label,
      scope:scopeOf(scope?.activityScope || deps.activityScopeProvider?.())};
    const runId = String(makeRunId());
    activeRun = { runId, configId, scoped: !!scope, root };
    const controller = new AbortController();
    activeController = controller;
    const requestSignal = scope?.abortSignal || null;
    if (requestSignal && typeof requestSignal.addEventListener === 'function') {
      const onRequestAbort = () => controller.abort(requestSignal.reason);
      requestSignal.addEventListener('abort', onRequestAbort, { once: true });
      activeRequestAbortCleanup = () => requestSignal.removeEventListener?.('abort', onRequestAbort);
      if (requestSignal.aborted) onRequestAbort();
    } else {
      activeRequestAbortCleanup = null;
    }
    activeSettlement = new Promise((resolve) => { resolveActiveSettlement = resolve; });
    activeTerminationRetry = null;
    activeTerminationRetryPromise = null;
    activeResourceAdmission = null;
    const startedAt = now().toISOString();
    let completedRecord = null;
    let returnedRecord = null;
    let runError = null;
    let historyError = null;
    let terminationConfirmed = true;
    let historyStarted = false;
    let resourceStatus = 'failed';
    try {
      scope?.assertCurrent();
      const admissionRequest = resources.admit({
        root,
        cwd: effectiveCwd,
        initiator: attribution.initiator,
        signal: controller.signal,
        validate: () => runAuthorityCurrent(root, scope),
        toolClaim: scope?.toolClaim || null,
      });
      activeResourceAdmission = admissionRequest ? await admissionRequest : null;
      activeResourceAdmission?.assertCurrent();
      scope?.assertCurrent();
      const validatedCwd = activeResourceAdmission?.resolvedCwd || effectiveCwd;
      if (scope?.beforeProducer) await scope.beforeProducer();
      // This is the last synchronous gate before the producer. It catches a
      // policy/root/cwd replacement that raced the queued resource grant.
      activeResourceAdmission?.assertCurrent();
      scope?.assertCurrent();
      runHistory?.recordStart?.(configId, { runId, startedAt, ...attribution, activity });
      observations.begin({runId, configId, label:config.label, startedAt, scope:activity.scope});
      historyStarted = true;
      activeCleanupHistory = () => runHistory?.recordFinish?.(configId, runId, {terminationConfirmed:true});
      // Resource ownership and live authority are established before a run is
      // visible in durable history or dispatched to the producer.
      emitState('started', configId, runId);
      activeResourceAdmission?.assertCurrent();
      scope?.assertCurrent();
      if (activeResourceAdmission) terminationConfirmed = false;
      const context = execContext.resolve({ root, purpose: 'test-run' });
      // Row 224 D2: in the project's open dev container the run is the dev container tool,
      // started on this PC in the project with no shell of this PC in between; the command, its
      // folder and the config's variables go inside (the project's `.env` is already in the wrapper).
      const inContainer = context?.location === 'devcontainer';
      const userEnv = buildRunUserEnv(inContainer ? null : context, config.env);
      const wrapped = inContainer ? context.wrapSpawn('sh', ['-c', config.command], { cwd: validatedCwd, remoteEnv: userEnv }) : null;
      const result = await runner.runTestCommand({
        command: config.command,
        // S16: the runner receives the VALIDATED ABSOLUTE cwd, never the raw value.
        cwd: inContainer ? context.cwd : validatedCwd,
        userEnv: inContainer ? {} : userEnv,
        ...(wrapped ? { argv: [wrapped.file, ...wrapped.args] } : {}),
        timeoutMs: config.timeoutMs || defaultTimeoutMs,
        // S14: the runner kills the tree + resolves status:'aborted' when this fires.
        abortSignal: controller.signal,
        now,
      });
      resourceStatus = result.status === 'passed' ? 'succeeded' : 'failed';
      const record = {
        status: result.status,
        exitCode: result.exitCode ?? null,
        durationMs: result.durationMs ?? null,
        startedAt: result.startedAt ?? startedAt,
        finishedAt: result.finishedAt ?? null,
        ...attribution,
      };
      // S2: when the process never started the runner sets a CMP-TESTRUNNER-*
      // code; surface it on both the returned record and history so callers can
      // distinguish "couldn't run it" from "ran and failed".
      if (result.errorCode) {
        record.errorCode = result.errorCode;
      }
      // S17: an optional summaryRegex parses the stdout tail into advisory counts.
      // Status is NEVER changed by parsing; counts are omitted on any miss.
      let counts = {};
      try {
        counts = await summaryParser(result.stdoutTail, config.summaryRegex);
      } catch (_error) {
        counts = {};
      }
      if (counts.passedCount !== undefined) {
        record.passedCount = counts.passedCount;
      }
      if (counts.failedCount !== undefined) {
        record.failedCount = counts.failedCount;
      }
      terminationConfirmed = activeResourceAdmission
        ? result.terminationConfirmed === true
        : result.terminationConfirmed !== false;
      if (!terminationConfirmed && typeof result.retryTermination === 'function') {
        activeTerminationRetry = result.retryTermination;
      }
      if (!terminationConfirmed) {
        try {
          log?.('WARN', 'workspace_test_runner.termination_unconfirmed', {
            reason: String(result.terminationWarning || 'kill_unconfirmed').slice(0, 80),
          });
        } catch (_error) { /* logging cannot release process ownership */ }
      }
      if (activeResourceAdmission || typeof result.terminationConfirmed === 'boolean') {
        record.terminationConfirmed = terminationConfirmed;
      }
      if (result.terminationWarning) {
        record.terminationWarning = String(result.terminationWarning).slice(0, 80);
      }
      completedRecord = record;
      observations.result(runId, record, result);
      // The bounded, token-masked output tails are OPT-IN and ride the returned
      // record only. History stays lean because the renderer reads it wholesale
      // on every panel render. Only two callers ask for the tails: the model-facing
      // `verify` tool (it needs the actual failing lines) and the Workspace panel's
      // own runs (it keeps the latest output per config in renderer memory).
      returnedRecord = {configId, runId, ...record,
        ...(includeOutput ? {stdoutTail:result.stdoutTail || '', stderrTail:result.stderrTail || ''} : {})};
    } catch (error) {
      // S13/S5a: an unexpected runner rejection must not leave a phantom 'running'
      // in history OR a stuck running badge in the renderer. Finalize the run as
      // 'error' (the finally still emits the settle event below) and re-throw so
      // callers still see the failure (the single-run lock test depends on this).
      if (historyStarted) {
        completedRecord = {
          status: 'error',
          exitCode: null,
          durationMs: null,
          startedAt,
          finishedAt: now().toISOString(),
        };
        observations.result(runId, completedRecord, null);
      }
      runError = error;
    } finally {
      if (activeResourceAdmission && !activeResourceAdmission.settle(terminationConfirmed, resourceStatus)) {
        terminationConfirmed = false;
      }
      if (completedRecord) {
        if (!terminationConfirmed || completedRecord.terminationConfirmed !== undefined) {
          completedRecord.terminationConfirmed = terminationConfirmed;
          if (returnedRecord) returnedRecord.terminationConfirmed = terminationConfirmed;
        }
        try { runHistory?.recordFinish?.(configId, runId, completedRecord); }
        catch (error) { historyError = error; }
      }
      const settle = resolveActiveSettlement;
      resolveActiveSettlement = null;
      settle?.({ terminationConfirmed });
      if (terminationConfirmed) {
        releaseActiveRun(configId, runId, completedRecord?.terminationConfirmed ?? null);
      } else {
        observations.settle(runId, false);
        emitState('termination_failed', configId, runId);
      }
    }
    if (runError) throw runError;
    if (historyError) throw historyError;
    return returnedRecord;
  }

  // S14: cancel the in-flight run, if any. Tripping the controller's signal lets
  // the runner kill the process tree and resolve the run as 'aborted' (which then
  // flows through recordFinish into history). A clean structured no-op when idle.
  function abort({expectedRunId} = {}) {
    if (expectedRunId !== undefined && expectedRunId !== activeRun?.runId) return {aborted:false, reason:'stale_run'};
    if (!activeController) {
      return { aborted: false };
    }
    // activeController is non-null only while a run is in flight, so activeRun is
    // always set here (the two are set and cleared together, synchronously).
    const { runId, configId } = activeRun;
    const alreadyRequested = activeController.signal.aborted;
    if (!alreadyRequested) activeController.abort();
    // S13: surface the cancel request immediately (the authoritative 'finished'
    // still follows once the runner resolves the run as 'aborted').
    if (!alreadyRequested) { observations.cancelling(runId); emitState('aborted', configId, runId); }
    return { aborted: true, runId, ...(alreadyRequested ? { alreadyRequested: true } : {}) };
  }

  async function abortAndWait({expectedRunId} = {}) {
    if (expectedRunId !== undefined && expectedRunId !== activeRun?.runId) return {aborted:false,reason:'stale_run'};
    if (!activeRun) return { aborted: false, terminationConfirmed: true };
    const { runId, configId } = activeRun;
    const settlement = activeSettlement;
    abort();
    try {
      const first = settlement ? await settlement : { terminationConfirmed: false };
      if (first.terminationConfirmed === false && !activeTerminationRetry) {
        return { aborted: true, runId, terminationConfirmed: false, reason: 'kill_unconfirmed' };
      }
      if (first.terminationConfirmed === false) {
        if (!activeTerminationRetryPromise) {
          activeTerminationRetryPromise = Promise.resolve().then(() => activeTerminationRetry());
        }
        const retried = await activeTerminationRetryPromise;
        if (retried?.confirmed !== true) activeTerminationRetryPromise = null;
        if (retried?.confirmed === true) {
          if (activeResourceAdmission && !activeResourceAdmission.confirmCleanup()) {
            return { aborted: true, runId, terminationConfirmed: false,
              reason: 'resource_cleanup_unconfirmed' };
          }
          activeCleanupHistory?.();
          releaseActiveRun(configId, runId);
          return { aborted: true, runId, terminationConfirmed: true };
        }
        return { aborted: true, runId, terminationConfirmed: false, reason: retried?.warning || 'kill_unconfirmed' };
      }
      return { aborted: true, runId, terminationConfirmed: true };
    } finally {
      if (activeRun?.runId === runId) observations.settle(runId, false);
    }
  }

  function dispose() {
    disposed = true;
    if (!disposePromise) {
      disposePromise = (async () => {
        const result = await abortAndWait();
        observations.dispose();
        return { disposed: !activeRun, terminationConfirmed: result.terminationConfirmed !== false };
      })();
      void disposePromise.then((result) => { if (!result.disposed) disposePromise = null; });
    }
    return disposePromise;
  }

  function getState(scope = null) {
    scope?.assertCurrent();
    const visibleRun = activeRun && (!scope || activeRun.root === scope.root) ? activeRun : null;
    const visibleHistory = scope ? scope.history : history;
    return {
      configs: scope ? scope.configs : currentConfigs(),
      history: visibleHistory && typeof visibleHistory.read === 'function' ? visibleHistory.read() : { byConfig: {} },
      activeRun: visibleRun ? visibleRun.runId : null,
      // S13: the running config id lets the widget badge the right row as running
      // (activeRun alone is just the opaque runId).
      activeConfigId: visibleRun ? visibleRun.configId : null,
    };
  }

  return { listConfigs, run, abort, abortAndWait, dispose, saveConfigs, getState,
    getActivityRuns: () => { observations.restore(history?.read?.());
      return observations.snapshot().map(row => ({...row, live: row.runId === activeRun?.runId})); },
    restoreActivity: records => observations.restore(records),
    getRunOutput: runId => observations.output(runId), subscribeActivity: listener => observations.subscribe(listener),
    hasWorkspaceRun: () => !!activeRun && !activeRun.scoped };
}

module.exports = {
  createWorkspaceTestRunnerService,
  buildRunUserEnv,
  MAX_RUN_ENV_KEYS,
  DEFAULT_TIMEOUT_MS,
};
