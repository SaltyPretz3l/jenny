'use strict';

// Owns the managed llama-server process for the lifetime of the app.
//
// The lifecycle module (services/llama-server-lifecycle.js) knows how to spawn
// ONE server and hand back a handle; the shared state machine
// (services/managed-server-state-machine.js) owns the states, the serial
// chain (a start during a stop waits for it), the launch generation, the
// halted and cleanup-unconfirmed latches and identity retention. This adapter
// adds the launch plan (GGUF, projector, build, acceleration, memory fit).
//
// Crash policy (owner decision 2026-09-01, mirrors ollama-process-manager.js):
// a child that exits while `ready` is recorded as `crashed` and surfaced; it
// is NOT respawned here. `ensureRunning()` — called by the chat preflight, by
// an explicit model load, and by the health-pill Restart row — is the recovery
// gate, so a permanently failing binary cannot restart-loop.

const { peekCapabilities, probeCapabilitiesAsync, supportsPrefillProgress } = require('../backend/llama-server-capabilities');
const path = require('path');

const {
  DEFAULT_MANAGED_SHELL_CONTEXT_LENGTH,
  DEFAULT_MANAGED_SHELL_MODEL,
  loadLlamaServerProfile,
  resolveLlamaServerSettings,
} = require('../backend/backend-config');
const { managedModelKey } = require('../shell-config-engines');
const { buildFeatureFlags } = require('../feature-flags');
const llamaServerLifecycle = require('../llama-server-lifecycle');
const { stripLatestTag } = require('../llama-server-readiness');
const { savedContextForFile } = require('../llama-server-first-load-context');
const {
  resolveLaunchAcceleration,
  shouldRetryWithoutAcceleration,
} = require('./llama-server-acceleration-launch');
const { planLaunchMemory, resolveKvCacheType, resolveSlotCount } = require('../backend/llama-server-memory-fit');
const { launchMemoryLayout } = require('../backend/llama-server-launch-layout');
const {
  cardSampleOption, chatInputArgs, concurrencyLaunchArgs, createLaunchBlocker, directLoadArgs, planLaunchFit, shouldReplanLive, startWithFitRetry,
} = require('./llama-server-launch-plan');
const {
  createRuntimePickRegistry,
  describeRuntimeLabel,
  resolveModelRuntime,
  vanishedRuntimeError,
} = require('./llama-server-runtime');
const { createRuntimeChooser } = require('./llama-server-runtime-choice');
const { createManagedServerStateMachine, exitReason } = require('../managed-server-state-machine');
// The caller-steerable launch spec (normalizer, MTP comparison) and row 262's recovery state.
const { normalizeSpec, sameMtp } = require('./llama-server-spec');
const { createTextOnceArm, launchFailureRecord } = require('./llama-server-load-recovery');
const { localOnlyReader } = require('../ollama-local-only-gate');

// What every stop and failed launch resets.
const STOPPED_RESET = Object.freeze({
  pid: 0, reused: false, accelerationMode: 'off', accelerationReason: '', accelerationDrafter: '', contextSize: 0, servedContextSize: 0,
  slots: 1, servedPerSlotContextSize: 0, fittedContextSize: 0, kvCacheType: '', skipFitCap: false,
  memoryLayout: null,
  // Row 262: D's bounded facts (no path) of a launch the build could not read, for Copy details;
  // E's flag for a server launched without its projector for this one load.
  failureDetail: null, textOnly: false,
});

function createLlamaServerManager({
  processRef = process,
  rootDir = process.cwd(),
  // String, or a thunk (main.js passes () => app.getPath('userData') so the
  // controller can be constructed before the app is ready).
  userDataPath = '', storageRoot = '', // storageRoot (string or thunk): where models and runtimes live, row 216; '' = userDataPath
  getShellConfigService = () => null,
  emitStartupAuditMark = () => {},
  // Called with getStatus() after every state transition; the backend uses it
  // to re-broker the (per-launch) api key to the sidecar when a server comes
  // up. Exceptions are swallowed.
  onStateChange = () => {},
  // Passed straight to each launch: the lifecycle forwards llama-server's
  // decode telemetry here so the sidecar's stream-inactivity watchdog can tell
  // a busy engine from a hung one.
  onEngineActivity = null,
  log = () => {},
  // Returns a refusal reason ('' admits) consulted before every launch that
  // is not an identity restore: the chat GPU handoff refuses launches while
  // it holds the GPU lease or the app is closing (chat-gpu-handoff.js).
  launchGate = () => '',
  // Returns a refusal reason for a model file that is not a chat model
  // ('' admits). Boot autostart and the chat reconnect resolve plans without
  // the IPC handlers, so the refusal lives here rather than in discovery.
  chatModelGate = () => '',
  lifecycle = llamaServerLifecycle,
  resolveLaunchAccelerationImpl = resolveLaunchAcceleration,
  planLaunchMemoryImpl = planLaunchMemory,
  fitCache = null, probeVramImpl, // D5: remembered memory plans (llama-server-launch-plan.js)
  directLoadArgsImpl = directLoadArgs,
  concurrencyLaunchArgsImpl = concurrencyLaunchArgs,
  chatInputArgsImpl = chatInputArgs,
  resolveSettingsImpl = resolveLlamaServerSettings,
  loadProfileImpl = loadLlamaServerProfile,
  buildFeatureFlagsImpl = buildFeatureFlags,
  createRuntimeChooserImpl = createRuntimeChooser,
  // Row 205 D3: { prepare, contextFor } from llama-server-first-load-context.js; none keeps the built-in default.
  firstLoad: firstLoadSource = null,
  now = Date.now,
} = {}) {
  let handle = null;
  // The normalized spec the current (or last) launch was steered by; restart()
  // and a crash recovery without a spec relaunch exactly this.
  let lastSpec = null;
  // The resolved plan the tracked server was launched from.
  let currentPlan = null;
  // Builds the user picked this session (llama-server-runtime.js); the
  // engines.updateSettings write accepts a new runtime path only from here.
  const runtimePicks = createRuntimePickRegistry();
  // Row 142: runtime folders main's dialog returned this session, and the
  // automatic build for a model the bundled build cannot read.
  const runtimeFolderPicks = createRuntimePickRegistry();
  const resolveBundledPath = () => lifecycle.resolveBinaryPath?.({ repoRoot: rootDir, resourcesPath: processRef.resourcesPath }) || '';
  const runtimeChooser = createRuntimeChooserImpl({
    userDataPath: () => resolveUserDataPath(), storageRoot: () => resolveStorageRoot(), getManaged: () => managedSettings(), resolveBundledPath, log,
    isLocalOnly: localOnlyReader(getShellConfigService),
    isEnabled: () => buildFeatureFlagsImpl(processRef.env, getShellConfigService()?.getState?.()?.featureOverrides || {}).auto_runtime_pick === true,
  });
  const firstLoad = { prepare: async () => firstLoadSource?.prepare?.(),
    contextFor: (model) => firstLoadSource?.contextFor?.(model) || DEFAULT_MANAGED_SHELL_CONTEXT_LENGTH,
    // What the Library shows for a file: its saved context when the owner set one, else the first-load choice.
    shownFor: (model) => savedContextForFile(getShellConfigService(), model?.modelPath) || firstLoad.contextFor(model) };
  // The executable the tracked server was spawned from. Main-only: getStatus()
  // crosses IPC, so the status carries just the bounded runtimeLabel.
  let runningBinaryPath = '';
  // The tag the tracked server was launched for, unstripped: status.alias drops
  // ':latest', but per-model settings are keyed by the full tag.
  let runningModelTag = '';
  let runningConfiguredSlots = 1;
  // Row 262 D: the last launch a build could not read (main-only: it holds paths). Any new launch
  // or stop clears it, which retires every action minted for it.
  let lastFailure = null;
  // Row 262 E: "Load text only once" (llama-server-load-recovery.js). textOnlyKey names the server
  // that took the arm, so a text turn neither relaunches it for the projector nor treats it as a
  // vision server. A stop, a restart, a switch or a failure brings the projector back.
  const textOnce = createTextOnceArm({ now });
  let textOnlyKey = '';
  // A launch or stop that could not prove its child dead (the PID record is
  // retained) sets the machine's cleanup latch: no clean 'stopped' and no
  // second server until the reconcile below sees the record gone. Fails
  // closed; never signals a pid itself (llama-server-pidfile.js).
  const sm = createManagedServerStateMachine({
    kind: 'llama_server',
    initialStatus: {
      pid: 0,
      port: 0,
      alias: '',
      modelPath: '',
      profileId: '',
      accelerationMode: 'off',
      accelerationReason: '',
      accelerationDrafter: '',
      contextSize: 0, servedContextSize: 0,
      slots: 1, servedPerSlotContextSize: 0, fittedContextSize: 0, kvCacheType: '', skipFitCap: false,
      // Row 187 W2: what the running server's argv says about layers and cache (llama-server-launch-layout.js); null when unknown.
      memoryLayout: null,
      mmproj: '',
      runtimeLabel: '', runtimeAuto: false,
      failureDetail: null,
      textOnly: false,
      reused: false,
      identityRetained: false, identityReused: false, stoppedBy: '',
      lastError: '',
      changedAt: 0,
    },
    onStateChange,
    log,
    now,
    launchGate,
    downPatch: { mmproj: '', runtimeLabel: '', runtimeAuto: false, textOnly: false },
    onDown: () => {
      textOnlyKey = '';
      runningBinaryPath = '';
      runningModelTag = '';
      runningConfiguredSlots = 1;
    },
    reconcile: () => lifecycle.reconcileRetainedPid({ userDataPath: resolveUserDataPath(), logger: log }),
  });
  const { status, getStatus, setState } = sm;

  function getApiKey() {
    return String(handle?.apiKey || '');
  }

  // Base URL of the server we are tracking (`http://host:port/v1`), '' when
  // none. Consumers use it to decide whether an endpoint IS the managed
  // server before handing it the api key.
  function getBaseUrl() {
    return String(handle?.baseUrl || '');
  }

  function resolveUserDataPath() {
    return String((typeof userDataPath === 'function' ? userDataPath() : userDataPath) || '');
  }
  function resolveStorageRoot() { return String((typeof storageRoot === 'function' ? storageRoot() : storageRoot) || '') || resolveUserDataPath(); }

  // The model file and the projector a launch of this model would carry: one
  // directory listing, shared by the launch plan, the ready-server relaunch
  // check and the build options (row 262: the runtime choice reads both). A
  // tag-only spec resolves the file the lifecycle will load.
  function resolveModelPair(modelTag, modelPath) {
    if (modelPath) return { modelPath, projectorPath: lifecycle.resolveProjectorPath?.({ modelPath }) || '' };
    const resolved = lifecycle.resolveGgufPath?.({ modelTag, userDataPath: resolveStorageRoot(), repoRoot: rootDir }) || null;
    return { modelPath: String(resolved?.path || ''), projectorPath: String(resolved?.projectorPath || '') };
  }

  function localEngineSettings() {
    return getShellConfigService()?.getLocalEngines?.() || null;
  }

  function managedSettings() {
    return localEngineSettings()?.openaiCompatible?.managed || null;
  }

  function preferredEngineType() {
    try {
      return String(getShellConfigService()?.getState?.()?.preferredEngineType || '');
    } catch (_error) {
      return '';
    }
  }

  const settingsFor = (managed) => resolveSettingsImpl({ env: processRef.env, repoRoot: rootDir, managed });

  function persistedEntryFor(managed, modelTag) {
    const perModel = managed?.perModel;
    const key = managedModelKey(modelTag);
    return perModel && typeof perModel === 'object' && Object.prototype.hasOwnProperty.call(perModel, key)
      ? perModel[key] || null
      : null;
  }

  // The pair a launch or a relaunch check uses: the running text-only server's model has none.
  function launchPairFor(modelTag, modelPath, textOnly) {
    const pair = resolveModelPair(modelTag, modelPath);
    return textOnly ? { ...pair, projectorPath: '' } : pair;
  }

  // env override > the model's saved build > the automatic build > bundled.
  function resolveRuntimeFor(settings, managed, modelTag, pair) {
    const entry = persistedEntryFor(managed, modelTag);
    return resolveModelRuntime({
      settings, entry, modelPath: pair.modelPath, projectorPath: pair.projectorPath, chooser: runtimeChooser, resolveBundledPath,
    });
  }

  // Builds everything the launch needs from (explicit spec) > (env) > (persisted
  // managed config) > (profile) > defaults. With no spec and no managed config
  // this is byte-for-byte the pre-manager boot path.
  async function resolveLaunchPlan(spec) {
    const shellConfigService = getShellConfigService();
    const localEngines = shellConfigService?.getLocalEngines?.() || null;
    let shellConfigState = null;
    try {
      shellConfigState = shellConfigService?.getState?.() || null;
    } catch (_error) { /* fall through to profile defaults */ }
    const managed = localEngines?.openaiCompatible?.managed || null;
    const settings = settingsFor(managed);
    let profile = settings.profile;
    let profileError = settings.profileError;
    let profileId = settings.profileId;
    if (spec?.profileId && spec.profileId !== settings.profileId) {
      const loaded = loadProfileImpl({ profileId: spec.profileId, repoRoot: rootDir });
      profile = loaded.profile;
      profileError = loaded.error;
      profileId = spec.profileId;
    }
    if (profileError) {
      return { settings, profileError, profileId };
    }
    const modelTag = spec?.modelTag
      || settings.modelTagOverride
      || (profile ? profile.modelTag : DEFAULT_MANAGED_SHELL_MODEL);
    // The persisted path is the last-used model's own file: a spec naming any
    // other model must not inherit it, or that file would be served under the
    // other model's name (and on its build). The env path is a global fallback.
    const inheritsPath = settings.modelPathSource !== 'config' || !spec?.modelTag
      || managedModelKey(spec.modelTag) === managedModelKey(settings.modelTagOverride);
    const modelPath = spec?.modelPath || (inheritsPath ? settings.modelPathOverride : '') || '';
    const textOnly = textOnce.take(modelTag);
    const modelError = String(chatModelGate({ modelTag, modelPath }) || '');
    if (modelError) {
      return { settings, profileError: '', profileId, modelTag, modelError };
    }
    // An explicit empty projector (row 262 E) is not "none found": the lifecycle never looks again.
    const pair = launchPairFor(modelTag, modelPath, textOnly);
    const { runtime, runtimeBuild } = resolveRuntimeFor(settings, managed, modelTag, pair);
    if (runtime.error) {
      // A saved build that is gone fails the launch: nothing is spawned or
      // probed, and it never falls back to the bundled build.
      return { settings, profileError: '', profileId, modelTag, runtimeError: runtime.error };
    }
    const { projectorPath } = pair;
    const featureFlags = buildFeatureFlagsImpl(
      processRef.env,
      shellConfigState?.featureOverrides || {}
    );
    const shellAcceleration = spec?.mtp
      ? { mode: spec.mtp.mode, draftNMax: spec.mtp.draftNMax }
      : (localEngines?.openaiCompatible?.acceleration || null);
    // A spec that steers the model, context, or MTP needs a profile view that reflects
    // it; otherwise the resolver sees the exact profile object it always did.
    const overridesProfile = Boolean(spec?.modelTag || spec?.mtp || spec?.contextSize);
    const effectiveProfile = overridesProfile
      ? {
        ...(profile || { extraArgs: [], contextSize: DEFAULT_MANAGED_SHELL_CONTEXT_LENGTH }),
        modelTag,
        ...(spec?.contextSize ? { contextSize: spec.contextSize } : {}),
        acceleration: spec?.mtp ? null : (profile?.acceleration ?? null),
      }
      : profile;
    const contextLengthByModel = shellConfigState?.compactionTuning?.contextLengthByModel;
    // The sidecar keys off the stripped alias, so :latest launches must agree with it.
    const configuredContextSize = contextLengthByModel && typeof contextLengthByModel === 'object'
      ? (Object.prototype.hasOwnProperty.call(contextLengthByModel, modelTag)
        ? contextLengthByModel[modelTag]
        : contextLengthByModel[stripLatestTag(modelTag)])
      : null;
    const contextSize = spec?.contextSize
      || (Number.isInteger(configuredContextSize)
        && configuredContextSize >= 1024 && configuredContextSize <= 1_048_576
        ? configuredContextSize
        : null)
      // An engine profile's context is the owner's (its file must state one); else a model file's first-load choice.
      || (profile ? effectiveProfile.contextSize : (modelPath ? firstLoad.contextFor({ modelPath }) : DEFAULT_MANAGED_SHELL_CONTEXT_LENGTH));
    const persistedEntry = persistedEntryFor(managed, modelTag);
    const modelExtraArgs = persistedEntry?.extraArgs || []; // row 205 S5b
    const slots = resolveSlotCount(spec?.slots ?? persistedEntry?.slots ?? 1);
    const kvCacheType = resolveKvCacheType(spec?.kvCacheType ?? persistedEntry?.kvCacheType);
    const skipFitCap = typeof spec?.skipFitCap === 'boolean' ? spec.skipFitCap : persistedEntry?.skipFitCap === true;
    const accel = await resolveLaunchAccelerationImpl({
      settings: modelPath === settings.modelPathOverride
        ? settings
        : { ...settings, modelPathOverride: modelPath },
      binaryPath: runtime.binaryPath,
      profile: effectiveProfile, modelExtraArgs,
      featureFlags,
      shellAcceleration,
      repoRoot: rootDir,
      userDataPath: resolveStorageRoot(),
      log,
    });
    return {
      settings,
      profile: effectiveProfile,
      profileId,
      profileError: '',
      modelTag,
      modelPath,
      pairModelPath: pair.modelPath,
      textOnly,
      runtimeShadowed: runtime.shadowed,
      featureFlags,
      accel, modelExtraArgs, slots, kvCacheType, skipFitCap,
      launchOptions: {
        modelTag,
        binaryPath: runtime.binaryPath,
        // After the acceleration probe, so a probed build reads from the cache.
        runtimeLabel: describeRuntimeLabel(runtime, { runtimeBuild }),
        runtimeSource: runtime.source,
        modelPath,
        projectorPath,
        userDataPath: resolveUserDataPath(), storageRoot: resolveStorageRoot(),
        repoRoot: rootDir,
        resourcesPath: processRef.resourcesPath,
        host: settings.host,
        port: settings.port,
        contextSize,
        readinessTimeoutMs: settings.readinessTimeoutMs,
        logger: log,
      },
    };
  }

  // Only the handle we are tracking may move the state: a stale exit from a
  // replaced server, or a failed accelerated attempt's late exit beside its
  // retry, is noise; an exit while still `starting` is kept for launch().
  function onChildExit(startGeneration, info) {
    if (!sm.exitIsCrash(startGeneration, info, handle && handle.pid)) {
      return;
    }
    const code = info && info.code != null ? info.code : null;
    const signal = info && info.signal ? String(info.signal) : '';
    handle = null;
    setState('crashed', {
      pid: 0,
      accelerationMode: 'off',
      accelerationReason: '',
      accelerationDrafter: '',
      contextSize: 0, servedContextSize: 0, slots: 1, servedPerSlotContextSize: 0, fittedContextSize: 0, kvCacheType: '', skipFitCap: false, memoryLayout: null,
      lastError: `llama_server_exited:${exitReason(info)}`,
    });
    log('WARN', 'llama.server.crashed_pending_recovery', {
      port: status.port,
      alias: status.alias,
      code,
      signal,
      message: 'llama-server exited unexpectedly; it will be restarted on the next chat.',
    });
  }

  async function launch(plan, launchExtras = {}) {
    const { accel, profile, launchOptions } = plan;
    // Halted (stopSync) or a previous server that may still hold the GPU: never start one.
    const refused = sm.admitLaunch();
    if (refused) {
      return refused;
    }
    const reuseIdentity = Boolean(launchExtras.retainedApiKey);
    if (!reuseIdentity) {
      // A fresh launch mints a fresh key: any parked identity is abandoned.
      sm.dropRetainedIdentity();
    }
    if (plan.runtimeShadowed) {
      log('WARN', 'llama.server.runtime_env_shadowed', { model: managedModelKey(plan.modelTag) });
    }
    if (launchOptions.runtimeSource === 'auto') {
      log('INFO', 'llama.server.runtime_auto', { model: managedModelKey(plan.modelTag), runtime: launchOptions.runtimeLabel });
    }
    if (accel.reason !== 'flag_off') {
      log('INFO', 'llama.server.acceleration_resolved', {
        mode: accel.mode,
        reason: accel.reason,
        drafter: accel.drafter,
        vramHeadroomMb: accel.vramHeadroomMb,
        extraArgs: accel.extraArgs,
      });
    }
    emitStartupAuditMark('llama-server-start', { source: 'main' });
    const startGeneration = sm.beginLaunch();
    let abortController = sm.beginStartup();
    let accelerationMode = accel.extraArgs.length > 0 ? accel.mode : 'off';
    let accelerationReason = String(accel.reason || '');
    const profileExtraArgs = [...(profile ? profile.extraArgs : []), ...(plan.modelExtraArgs || [])];
    const onExit = (info) => onChildExit(startGeneration, info);
    lastFailure = null;
    setState('starting', {
      port: launchOptions.port,
      alias: stripLatestTag(launchOptions.modelTag),
      modelPath: launchOptions.modelPath,
      profileId: plan.profileId,
      memoryLayout: null,
      failureDetail: null,
      lastError: '',
    });
    let nextHandle;
    let launchedArgs = null; // the argv of the attempt that came up, for status.memoryLayout
    try {
      // Cap the context where every layer still fits on the GPU (q8_0 KV,
      // acceleration headroom kept free); llama-server-memory-fit.js says why,
      // llama-server-launch-plan.js reuses a plan the files and card still match.
      const effectiveSlots = resolveSlotCount(plan.slots, profileExtraArgs);
      const fit = await planLaunchFit({
        planImpl: planLaunchMemoryImpl, cache: fitCache, probeVram: probeVramImpl, log, accelArgs: accel.extraArgs,
        options: {
          binaryPath: launchOptions.binaryPath, modelPath: launchOptions.modelPath, projectorPath: launchOptions.projectorPath,
          requestedContext: launchOptions.contextSize, slots: effectiveSlots, kvCacheType: plan.kvCacheType,
          skipFitCap: plan.skipFitCap === true, profileExtraArgs, signal: abortController.signal,
          headroomMb: accel.extraArgs.length > 0 ? accel.vramHeadroomMb : 0,
        },
      });
      if (!sm.isCurrent(startGeneration)) return getStatus();
      if (abortController.signal.aborted) throw new Error('readiness_aborted');
      const startServer = async () => {
        const memory = fit.memory;
        const spawnOptions = { ...launchOptions, contextSize: memory.contextSize };
        // Read after the plan: a replan after a failed launch may keep layers on the CPU.
        const memoryArgs = [
          ...memory.extraArgs,
          ...await directLoadArgsImpl({ memory, ownArgs: profileExtraArgs, binaryPath: launchOptions.binaryPath }),
          ...await concurrencyLaunchArgsImpl({ slots: effectiveSlots, ownArgs: profileExtraArgs, binaryPath: launchOptions.binaryPath }),
          ...await chatInputArgsImpl({ ownArgs: profileExtraArgs, binaryPath: launchOptions.binaryPath }),
        ];
        try {
          launchedArgs = [...profileExtraArgs, ...memoryArgs, ...accel.extraArgs];
          nextHandle = await lifecycle.startLlamaServer({
            ...spawnOptions,
            ...launchExtras,
            ...cardSampleOption(fit),
            extraArgs: launchedArgs,
            abortSignal: abortController.signal,
            onExit,
            onEngineActivity,
          });
        } catch (error) {
          const vanished = vanishedRuntimeError(launchOptions);
          if (vanished) {
            throw new Error(vanished, { cause: error });
          }
          // The failed attempt's child may still be alive: no unaccelerated retry beside it. A cached
          // plan's out-of-memory startup goes to startWithFitRetry instead.
          if ((error && error.cleanupUnconfirmed === true) || shouldReplanLive(fit, error)) {
            throw error;
          }
          if (!shouldRetryWithoutAcceleration({
            error, accelExtraArgs: accel.extraArgs, aborted: abortController.signal.aborted,
          })) {
            throw error;
          }
          log('WARN', 'llama.server.acceleration_fallback', {
            mode: accel.mode,
            reason: 'spawn_failed',
            message: String(error && error.message || error),
          });
          abortController = sm.beginStartup();
          accelerationMode = 'off';
          accelerationReason = 'spawn_failed';
          launchedArgs = [...profileExtraArgs, ...memoryArgs];
          nextHandle = await lifecycle.startLlamaServer({
            ...spawnOptions,
            ...launchExtras,
            // The fitted context assumes the memory args; only acceleration is dropped.
            extraArgs: launchedArgs,
            abortSignal: abortController.signal,
            onExit,
            onEngineActivity,
          });
        }
      };
      await startWithFitRetry(fit, startServer, { getSignal: () => abortController.signal, log });
      if (!nextHandle.reused) {
        const capability = await probeCapabilitiesAsync({ binaryPath: launchOptions.binaryPath });
        log('INFO', 'llama.server.prefill_capability', { supported: supportsPrefillProgress(capability), build: capability.build, commit: capability.commit });
      }
      if (!sm.isCurrent(startGeneration)) {
        // stopSync() ran while the child was coming up (emergency shutdown);
        // the child must not outlive the decision that already retired it.
        try {
          nextHandle.stopSync?.();
        } catch (_error) { /* best effort only */ }
        return getStatus();
      }
      const early = sm.takeEarlyExit(nextHandle.pid);
      if (early) {
        throw new Error(`llama_server_exited:${exitReason(early)}`);
      }
      handle = nextHandle;
      currentPlan = plan;
      runningBinaryPath = nextHandle.reused ? '' : String(launchOptions.binaryPath || '');
      runningModelTag = String(launchOptions.modelTag || '');
      runningConfiguredSlots = nextHandle.reused ? 1 : resolveSlotCount(plan.slots);
      if (nextHandle.reused) {
        log('INFO', 'llama.server.start_skipped_reused', { baseUrl: nextHandle.baseUrl });
      } else {
        log('INFO', 'llama.server.started', { baseUrl: nextHandle.baseUrl, pid: nextHandle.pid });
      }
      // A reused server is a pre-existing process whose launch args are
      // unknown — never claim an acceleration verdict this start did not apply
      // (benchmarks and the Model library trust these fields).
      const reportedMode = nextHandle.reused ? 'unknown' : accelerationMode;
      const reportedReason = nextHandle.reused ? 'unknown' : accelerationReason;
      const reportedDrafter = nextHandle.reused ? '' : String(accel.drafter || '');
      const reportedContextSize = nextHandle.reused ? 0 : launchOptions.contextSize;
      textOnlyKey = !nextHandle.reused && plan.textOnly === true ? managedModelKey(launchOptions.modelTag) : '';
      const observed = setState('ready', {
        pid: nextHandle.pid || 0,
        reused: Boolean(nextHandle.reused),
        accelerationMode: reportedMode,
        accelerationReason: reportedReason,
        accelerationDrafter: reportedDrafter,
        contextSize: reportedContextSize,
        servedContextSize: nextHandle.reused ? 0 : fit.memory.contextSize, // total served -c across all slots
        slots: nextHandle.reused ? 1 : effectiveSlots,
        servedPerSlotContextSize: nextHandle.reused ? 0 : Math.floor(fit.memory.contextSize / effectiveSlots),
        fittedContextSize: nextHandle.reused ? 0 : (Number(fit.memory.fittedContext) || 0),
        kvCacheType: nextHandle.reused ? '' : String(plan.kvCacheType || 'q8_0'),
        skipFitCap: !nextHandle.reused && plan.skipFitCap === true,
        memoryLayout: nextHandle.reused ? null : launchMemoryLayout(launchedArgs, launchOptions.binaryPath),
        mmproj: nextHandle.reused ? 'unknown' : String(nextHandle.mmproj || ''),
        runtimeLabel: nextHandle.reused ? 'unknown' : String(launchOptions.runtimeLabel || ''),
        runtimeAuto: !nextHandle.reused && launchOptions.runtimeSource === 'auto',
        textOnly: !nextHandle.reused && plan.textOnly === true,
        identityRetained: false,
        identityReused: reuseIdentity,
        lastError: '',
      });
      emitStartupAuditMark('llama-server-ready', {
        source: 'main',
        reused: Boolean(nextHandle.reused),
        pid: nextHandle.pid || 0,
        // Flag-off startups stay byte-identical to the pre-feature payload.
        ...(accel.reason === 'flag_off' ? {} : { accelerationMode: reportedMode }),
      });
      // Callers resume only once the sidecar holds this launch's key;
      // otherwise the next request goes out with the previous one and 401s.
      // A stop()/restart() must not queue behind a stalled re-broker, so the
      // startup signal stays armed until the observer settles.
      await sm.awaitObserver(observed, abortController);
    } catch (error) {
      sm.endStartup(abortController);
      handle = null;
      currentPlan = null;
      if (error && error.cleanupUnconfirmed === true) {
        sm.markCleanupUnconfirmed();
      }
      const message = vanishedRuntimeError(launchOptions) || String(error && error.message || error);
      const { record, detail: failureDetail } = launchFailureRecord({
        message, error, launchOptions, modelPath: plan.pairModelPath, runtimeChooser, now,
      });
      lastFailure = record;
      setState('stopped', { ...STOPPED_RESET, identityReused: false, lastError: message, failureDetail });
      log('WARN', 'llama.server.start_failed', { message });
      emitStartupAuditMark('llama-server-failed', { source: 'main', message });
    }
    return getStatus();
  }

  // A launch refused before any spawn: an earlier launch's failure record must not
  // ride along with this error (row 262 D).
  function refuseLaunch(patch) {
    lastFailure = null;
    setState('stopped', { ...patch, failureDetail: null });
    return Promise.resolve(getStatus());
  }

  function launchFromPlan(plan) {
    if (plan.profileError) {
      log('WARN', 'llama.server.profile_invalid', {
        profileId: plan.profileId,
        error: plan.profileError,
      });
      return refuseLaunch({ lastError: `profile_invalid:${plan.profileError}` });
    }
    if (plan.modelError) {
      log('WARN', 'llama.server.model_refused', { reason: plan.modelError, model: managedModelKey(plan.modelTag) });
      return refuseLaunch({ alias: stripLatestTag(plan.modelTag), lastError: plan.modelError });
    }
    if (plan.runtimeError) {
      log('WARN', 'llama.server.runtime_missing', {
        runtime: plan.runtimeError.slice('llama_server_runtime_missing:'.length),
      });
      return refuseLaunch({ alias: stripLatestTag(plan.modelTag), lastError: plan.runtimeError });
    }
    return launch(plan);
  }

  // Every fresh launch probes the trusted builds first (row 142), so the plan
  // and later relaunch checks read the same cached choice.
  async function launchFromSpec(spec) {
    lastSpec = spec;
    if (sm.isHalted()) {
      return sm.haltedStatus();
    }
    const epoch = sm.startupEpoch;
    await Promise.all([runtimeChooser.prepare(), spec?.contextSize ? null : firstLoad.prepare()]);
    // A stop or restart that arrived while the builds were probed retires this launch.
    const plan = epoch === sm.startupEpoch ? await resolveLaunchPlan(spec) : null; // the probes run off the main thread
    return plan && epoch === sm.startupEpoch ? launchFromPlan(plan) : getStatus();
  }

  // Would a ready server have to be replaced to honor `spec`? A spec that
  // names nothing is satisfied by whatever is running; otherwise every key it
  // names must match what the current launch was steered by.
  function needsRelaunch(spec) {
    if (sm.state !== 'ready') {
      return true;
    }
    // A projector that appeared after a text-only spawn needs a relaunch to be
    // served; cheap enough (one readdir) to ask on every preflight. Not for a
    // server launched text only for this load (row 262 E): its text turns keep it.
    const runningTextOnly = Boolean(textOnlyKey) && textOnlyKey === managedModelKey(runningModelTag || status.alias);
    if (!runningTextOnly && status.mmproj === '' && status.reused === false
        && resolveModelPair(status.alias, status.modelPath).projectorPath) {
      return true;
    }
    if (!spec) {
      return false;
    }
    // Size-preserving key: 'ornith:9b' and 'ornith:27b' are different servers.
    if (spec.modelTag && managedModelKey(spec.modelTag) !== managedModelKey(runningModelTag || status.alias)) {
      return true;
    }
    if (spec.modelPath && spec.modelPath !== status.modelPath) {
      return true;
    }
    if (spec.profileId && spec.profileId !== status.profileId) {
      return true;
    }
    // A build change applies to the model it belongs to. A reused server's
    // executable is not ours to replace (stopCurrent() cannot kill it), so it
    // is skipped rather than relaunched in a loop.
    if (runningBinaryPath) {
      const managed = managedSettings();
      const settings = settingsFor(managed);
      const targetTag = spec.modelTag || runningModelTag || status.alias;
      const textOnlyTarget = runningTextOnly && managedModelKey(targetTag) === textOnlyKey;
      const pair = launchPairFor(targetTag, spec.modelPath || status.modelPath, textOnlyTarget);
      const { runtime } = resolveRuntimeFor(settings, managed, targetTag, pair);
      if (runtime.error || runtime.binaryPath !== runningBinaryPath) {
        return true;
      }
    }
    // Every launch-steering spec key must be compared or it silently never takes
    // effect. A reused server reports contextSize 0 because this process never
    // applied its launch args; relaunching on an unknown value would loop, since
    // stopCurrent() cannot kill a handle it does not own.
    if (spec.contextSize && status.contextSize > 0 && spec.contextSize !== status.contextSize) {
      return true;
    }
    if (status.reused === false) {
      const targetTag = spec.modelTag || runningModelTag || status.alias;
      const persisted = persistedEntryFor(managedSettings(), targetTag);
      const targetSlots = resolveSlotCount(spec.slots ?? persisted?.slots ?? 1);
      const targetKv = resolveKvCacheType(spec.kvCacheType ?? persisted?.kvCacheType);
      const targetSkipFit = typeof spec.skipFitCap === 'boolean' ? spec.skipFitCap : persisted?.skipFitCap === true;
      if (targetSlots !== runningConfiguredSlots) return true;
      if (status.kvCacheType && targetKv !== status.kvCacheType) return true;
      if (targetSkipFit !== status.skipFitCap) return true;
    }
    return Boolean(spec.mtp) && !sameMtp(spec.mtp, lastSpec?.mtp || null);
  }

  async function stopCurrent({ retainIdentity = false, stoppedBy = '' } = {}) {
    lastFailure = null;
    const current = handle;
    const plan = currentPlan;
    handle = null;
    currentPlan = null;
    sm.dropRetainedIdentity();
    if (!current) {
      return sm.settleIdleStop(stoppedBy, { pid: 0, failureDetail: null });
    }
    if (current.reused) {
      sm.nextGeneration(); // retire the exit hook of the handle we are stopping
      setState('stopped', { ...STOPPED_RESET, lastError: '', stoppedBy });
      return getStatus();
    }
    // The child may still be alive after a failed stop; the error stays
    // visible on the status instead of being laundered into a clean 'stopped'.
    const stopError = await sm.stopTrackedChild(current);
    // Only a confirmed stop of our own child parks its identity (api key and
    // plan, for an exact relaunch): an unconfirmed one may still hold the port.
    return sm.finishStop({
      stopError, stoppedBy, patch: STOPPED_RESET,
      identity: retainIdentity && current.apiKey && plan ? { apiKey: current.apiKey, plan, spec: lastSpec } : null,
    });
  }

  // Relaunches the parked identity exactly: same plan, same key, same port,
  // never adopting a foreign server. Status.identityReused reports success.
  function resumeRetainedIdentity() {
    return sm.resumeRetainedIdentity((identity) => {
      lastSpec = identity.spec;
      return launch(identity.plan, { retainedApiKey: identity.apiKey, adopt: false });
    });
  }

  // Start / recover / switch in one call: ready and already matching `spec`
  // is a no-op, ready with a different model or MTP setting is replaced,
  // anything else (stopped, crashed) launches. Exposed as both `ensureRunning`
  // and `start`.
  function ensureRunning(rawSpec, { reuseIdentity = false } = {}) {
    const spec = normalizeSpec(rawSpec);
    return sm.ensureRunning({
      reuseIdentity,
      resume: resumeRetainedIdentity,
      needsRelaunch: () => needsRelaunch(spec),
      stopCurrent,
      relaunch: () => launchFromSpec(spec || refreshedLastSpec()),
    });
  }

  // A relaunch without a spec takes the last model with its CURRENT saved
  // engine settings, built exactly as a Use builds them (backend-model-load.js),
  // so a Tune Apply (build, MTP, GGUF file) is live after the restart. Before
  // any Use (boot autostart) that model is the last-used one, unless an env
  // model or profile chose the launch.
  function refreshedLastSpec() {
    const managed = managedSettings();
    const modelTag = lastSpec?.modelTag || (lastSpec ? '' : String(settingsFor(managed).modelTagOverride || ''));
    if (!modelTag) {
      return lastSpec;
    }
    const entry = persistedEntryFor(managed, modelTag);
    if (!entry || entry.engine !== 'llama-server') {
      return lastSpec;
    }
    return normalizeSpec({
      modelTag,
      modelPath: entry.modelPath,
      profileId: managed?.profileId,
      mtp: entry.mtp,
      slots: entry.slots || 1,
      kvCacheType: entry.kvCacheType || 'q8_0',
      skipFitCap: entry.skipFitCap === true,
    });
  }

  // Always replaces the server; without a spec it relaunches the last model.
  function restart(rawSpec) {
    const spec = normalizeSpec(rawSpec);
    textOnce.clear();
    return sm.restart({ stopCurrent, relaunch: () => launchFromSpec(spec || refreshedLastSpec()) });
  }

  // Boot path: honors the resolved autostart decision (env, then persisted
  // managed config). This is the pre-manager startLlamaServerBeforeBackend.
  // `engineType` is the engine the backend boots with; without one the
  // persisted preferred engine decides. Only openai-compatible autostarts.
  function startFromSettings({ engineType } = {}) {
    return sm.serialize(() => {
      if (sm.state === 'ready') {
        return getStatus();
      }
      const refusal = sm.launchRefusal();
      if (refusal) {
        return sm.refusedStatus(refusal);
      }
      lastSpec = null;
      // A key file left by a main process that died mid-launch must not wait
      // for the next launch (autostart may be off for a long time).
      try {
        lifecycle.sweepStaleApiKeyFiles?.(resolveUserDataPath());
      } catch (_error) { /* best effort; the launch sweeps again */ }
      // Decided before any plan: resolving one probes the saved build.
      const startupModelLoad = localEngineSettings()?.startupModelLoad !== false;
      const settings = resolveSettingsImpl({
        env: processRef.env,
        repoRoot: rootDir,
        managed: managedSettings(),
        startupModelLoad,
        // Unknown (no backend, no preferred engine) keeps the ungated decision.
        activeEngineType: String(engineType || preferredEngineType()) || null,
      });
      if (!settings.autostart && settings.autostartSkipReason === 'engine_not_active') {
        log('INFO', 'llama.server.autostart_skipped', { reason: 'engine_not_active' });
        return getStatus();
      }
      if (!settings.autostart) {
        const envAutostartOverride = /^(1|true|yes|on|0|false|no|off)$/i
          .test(String(processRef.env.JENNY_LLAMA_SERVER_AUTOSTART || '').trim());
        log('INFO', 'llama.server.autostart_disabled',
          !startupModelLoad && !envAutostartOverride ? { reason: 'startup_model_load_off' } : undefined);
        return getStatus();
      }
      // The last-used model starts with its saved engine settings (MTP, file,
      // build), as a Use would, and that spec is recorded, so an identical Use
      // keeps this server. An env model or profile keeps the global settings.
      return launchFromSpec(refreshedLastSpec());
    });
  }

  // Aborts an in-flight startup immediately, then stops whatever is running
  // once the chain reaches it. Idempotent.
  // `retainIdentity` parks the api key and launch plan of a confirmed stop so
  // ensureRunning(null, { reuseIdentity: true }) can bring the same server
  // back for a chat turn that is still holding its key.
  // `stoppedBy` 'engine_switch': a model load stops this server and initializes the sidecar itself.
  function stop({ retainIdentity = false, stoppedBy = '' } = {}) {
    // A parked identity relaunches its own plan, text only or not; any other stop drops the arm.
    if (!retainIdentity) textOnce.clear();
    return sm.stop(() => stopCurrent({ retainIdentity, stoppedBy }));
  }

  // Emergency path (SIGINT, second-instance kill): synchronous, best effort.
  // A launch that completes afterwards kills its own child, and no start
  // queued behind it or arriving later spawns (the halted latch). A reused
  // server is not ours to kill.
  function stopSync() {
    const current = handle;
    handle = null;
    currentPlan = null;
    sm.emergencyStop(current && !current.reused ? current : null, STOPPED_RESET);
  }

  return {
    cleanupUnconfirmed: sm.cleanupUnconfirmed,
    ensureRunning,
    launchBlocker: createLaunchBlocker({ runtimeChooser, chatModelGate, managedSettings, settingsFor, resolveModelPair, resolveRuntimeFor }),
    getApiKey,
    getBaseUrl,
    getStatus,
    firstLoad,
    supportsPrefillProgress: () => sm.state === 'ready' && Boolean(runningBinaryPath)
      && supportsPrefillProgress(peekCapabilities(runningBinaryPath)),
    resolveModelPair,
    // Row 262 D: main-only views for the bound recovery in llama-server-runtime-ipc-handlers.js.
    getLastFailure: () => (lastFailure ? { ...lastFailure } : null),
    // Row 262 E: arms the next launch of this model to run without its projector, once.
    armTextOnce: textOnce.arm,
    binaryOverrideActive: () => Boolean(String(settingsFor(managedSettings())?.binaryOverride || '').trim()),
    restart,
    runtimeChooser,
    runtimeFolderPicks,
    runtimePicks,
    settled: sm.settled,
    start: ensureRunning,
    startFromSettings,
    stop,
    stopSync,
  };
}

module.exports = {
  createLlamaServerManager,
  normalizeSpec,
};
