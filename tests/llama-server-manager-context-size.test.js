'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  DEFAULT_MANAGED_SHELL_CONTEXT_LENGTH,
  DEFAULT_MANAGED_SHELL_MODEL,
} = require('../services/backend/backend-config');
const {
  createLlamaServerManager,
  normalizeSpec,
} = require('../services/main/llama-server-manager');

const PROFILE = Object.freeze({
  id: 'context-test',
  modelTag: 'context-test:9b',
  contextSize: 49_152,
  extraArgs: [],
  acceleration: null,
});

function makeSettings(profile = PROFILE) {
  return {
    autostart: true,
    binaryOverride: '',
    host: '127.0.0.1',
    port: 8033,
    profileId: profile?.id || '',
    profile,
    profileError: '',
    modelPathOverride: '',
    modelTagOverride: '',
    readinessTimeoutMs: 1000,
  };
}

function makeHarness({ profile = PROFILE, shellState = {}, getState = null, reused = false, memoryPlan = null, firstLoad } = {}) {
  const memoryCalls = [];
  const launches = [];
  const logs = [];
  const stops = [];
  let nextPid = 100;
  const lifecycle = {
    async startLlamaServer(options) {
      launches.push(options);
      if (lifecycle.failNext) {
        const error = lifecycle.failNext;
        lifecycle.failNext = null;
        throw error;
      }
      const pid = nextPid++;
      const handle = {
        pid,
        baseUrl: `http://127.0.0.1:${options.port}`,
        reused,
        mmproj: '',
        apiKey: reused ? '' : `key-${pid}`,
        onExit: options.onExit,
        async stop() {
          stops.push(pid);
          return { confirmed: true };
        },
        stopSync() {},
      };
      lifecycle.lastHandle = handle;
      return handle;
    },
    resolveGgufPath: () => ({ path: '', projectorPath: '' }),
    resolveProjectorPath: () => '',
    lastHandle: null,
    failNext: null,
  };
  const shellConfigService = {
    getLocalEngines: () => ({ openaiCompatible: {} }),
    getState: getState || (() => shellState),
  };
  const manager = createLlamaServerManager({
    processRef: { env: {}, resourcesPath: '' },
    rootDir: 'G:/repo',
    userDataPath: 'G:/userData',
    getShellConfigService: () => shellConfigService,
    lifecycle,
    resolveSettingsImpl: () => makeSettings(profile),
    resolveLaunchAccelerationImpl: () => ({
      mode: 'off', reason: 'flag_off', extraArgs: [], drafter: '', vramHeadroomMb: 0,
    }),
    buildFeatureFlagsImpl: () => ({ llama_server_acceleration: false }),
    planLaunchMemoryImpl: async (options) => {
      memoryCalls.push(options);
      return memoryPlan ? memoryPlan(options) : { contextSize: options.requestedContext, extraArgs: [], reason: 'fit_tool_missing' };
    },
    log: (level, event, payload) => logs.push({ level, event, payload }),
    ...(firstLoad ? { firstLoad } : {}),
  });
  return { manager, launches, stops, lifecycle, memoryCalls, logs };
}

test('normalizeSpec keeps only an in-range integer contextSize', () => {
  assert.deepEqual(normalizeSpec({ contextSize: 1024 }), { contextSize: 1024 });
  assert.deepEqual(normalizeSpec({ contextSize: 1_048_576 }), { contextSize: 1_048_576 });
  assert.equal(normalizeSpec({ contextSize: 32_768.5 }), null);
  assert.equal(normalizeSpec({ contextSize: 1023 }), null);
  assert.equal(normalizeSpec({ contextSize: 1_048_577 }), null);
});

test('launch context size precedence is spec, per-model override, profile, then default', async () => {
  const overrideState = {
    compactionTuning: { contextLengthByModel: { [PROFILE.modelTag]: 65_536 } },
  };

  const explicit = makeHarness({ shellState: overrideState });
  await explicit.manager.start({ modelTag: PROFILE.modelTag, contextSize: 131_072 });
  assert.equal(explicit.launches[0].contextSize, 131_072);

  const configured = makeHarness({ shellState: overrideState });
  await configured.manager.start();
  assert.equal(configured.launches[0].contextSize, 65_536);

  const profiled = makeHarness();
  await profiled.manager.start();
  assert.equal(profiled.launches[0].contextSize, PROFILE.contextSize);

  const defaults = makeHarness({ profile: null });
  await defaults.manager.start();
  assert.equal(defaults.launches[0].modelTag, DEFAULT_MANAGED_SHELL_MODEL);
  assert.equal(defaults.launches[0].contextSize, DEFAULT_MANAGED_SHELL_CONTEXT_LENGTH);
});

test('a :latest launch uses the stripped context key unless the raw tag is configured', async () => {
  const stripped = makeHarness({
    shellState: { compactionTuning: { contextLengthByModel: { 'foo': 65_536 } } },
  });
  await stripped.manager.start({ modelTag: 'foo:latest' });
  assert.equal(stripped.launches[0].contextSize, 65_536);

  const raw = makeHarness({
    shellState: {
      compactionTuning: { contextLengthByModel: { 'foo': 65_536, 'foo:latest': 131_072 } },
    },
  });
  await raw.manager.start({ modelTag: 'foo:latest' });
  assert.equal(raw.launches[0].contextSize, 131_072);
});

test('a throwing shell-config accessor falls through to the profile context size', async () => {
  const h = makeHarness({
    getState: () => { throw new Error('config unavailable'); },
  });

  const status = await h.manager.start();

  assert.equal(status.state, 'ready');
  assert.equal(h.launches[0].contextSize, PROFILE.contextSize);
});

test('ensureRunning makes a real relaunch only when contextSize changes', async () => {
  const h = makeHarness();
  const first = await h.manager.ensureRunning({
    modelTag: PROFILE.modelTag,
    contextSize: 65_536,
  });
  assert.equal(first.contextSize, 65_536);
  assert.equal(h.launches.length, 1);

  const same = await h.manager.ensureRunning({
    modelTag: PROFILE.modelTag,
    contextSize: 65_536,
  });
  assert.equal(same.contextSize, 65_536);
  assert.equal(h.launches.length, 1, 'matching contextSize keeps the running process');
  assert.deepEqual(h.stops, []);

  const changed = await h.manager.ensureRunning({
    modelTag: PROFILE.modelTag,
    contextSize: 131_072,
  });
  assert.equal(changed.contextSize, 131_072);
  assert.equal(h.launches.length, 2, 'changed contextSize replaces the running process');
  assert.deepEqual(h.stops, [100]);

  h.lifecycle.lastHandle.onExit({ pid: changed.pid, code: 1 });
  assert.equal(h.manager.getStatus().contextSize, 0);
});

test('a reused server reports an unknown context size as zero', async () => {
  const h = makeHarness({ reused: true });

  const status = await h.manager.start({ contextSize: 65_536 });

  assert.equal(h.launches[0].contextSize, 65_536);
  assert.equal(status.reused, true);
  assert.equal(status.contextSize, 0);
});

// stopCurrent() cannot kill a handle this process never spawned, so relaunching
// on a reused server's unknown context size would restart on every preflight.
test('a reused server is not relaunched over its unknown context size', async () => {
  const h = makeHarness({ reused: true });

  await h.manager.ensureRunning({ modelTag: PROFILE.modelTag, contextSize: 65_536 });
  assert.equal(h.launches.length, 1);

  await h.manager.ensureRunning({ modelTag: PROFILE.modelTag, contextSize: 131_072 });

  assert.equal(h.launches.length, 1, 'an unknown reused context size never forces a relaunch');
  assert.deepEqual(h.stops, []);
});

const MEMORY_ARGS = Object.freeze(['-ctk', 'q8_0', '-ctv', 'q8_0', '--fit-target', '3072']);

test('the memory plan caps the spawned context while the status keeps the requested one', async () => {
  const h = makeHarness({
    memoryPlan: () => ({ contextSize: 100_000, extraArgs: [...MEMORY_ARGS], reason: 'context_reduced', fittedContext: 100_000, gpuLayers: -1, marginMb: 3072 }),
  });
  const status = await h.manager.start({ modelTag: PROFILE.modelTag, contextSize: 131_072 });

  assert.equal(h.memoryCalls[0].requestedContext, 131_072);
  assert.equal(h.memoryCalls[0].headroomMb, 0, 'no acceleration, no headroom');
  assert.equal(h.launches[0].contextSize, 100_000);
  assert.deepEqual(h.launches[0].extraArgs, MEMORY_ARGS);
  assert.equal(status.contextSize, 131_072, 'needsRelaunch compares the requested size');
  const plan = h.logs.find((entry) => entry.event === 'llama.server.memory_plan');
  assert.equal(plan.level, 'INFO');
  assert.equal(plan.payload.reason, 'context_reduced');
  assert.equal(plan.payload.contextSize, 100_000);

  await h.manager.ensureRunning({ modelTag: PROFILE.modelTag, contextSize: 131_072 });
  assert.equal(h.launches.length, 1, 'a capped context is not a relaunch loop');
});

test('row 187 W2: a ready server reports the memory layout its argv says; a reused one and a stop report none', async () => {
  const h = makeHarness({
    memoryPlan: () => ({ contextSize: 65_536, extraArgs: [...MEMORY_ARGS, '-ngl', 'all'], reason: 'fits', fittedContext: 65_536, gpuLayers: -1, marginMb: 3072 }),
  });
  const status = await h.manager.start({ modelTag: PROFILE.modelTag, contextSize: 65_536 });
  assert.deepEqual(status.memoryLayout, { placement: 'all', gpuLayers: null, cacheTypeK: 'q8_0', cacheTypeV: 'q8_0' });
  await h.manager.stop();
  assert.equal(h.manager.getStatus().memoryLayout, null, 'a stop forgets the layout');

  const reused = makeHarness({ reused: true });
  assert.equal((await reused.manager.start({ contextSize: 65_536 })).memoryLayout, null, 'a reused server\'s argv is unknown');
});

test('a spill is logged as a warning', async () => {
  const h = makeHarness({
    memoryPlan: (options) => ({ contextSize: options.requestedContext, extraArgs: [], reason: 'spill', gpuLayers: 40 }),
  });
  await h.manager.start();
  const plan = h.logs.find((entry) => entry.event === 'llama.server.memory_plan');
  assert.equal(plan.level, 'WARN');
  assert.equal(plan.payload.gpuLayers, 40);
});

test('a failed spawn without acceleration is not retried, and the memory args stay on the launch', async () => {
  const h = makeHarness({
    memoryPlan: () => ({ contextSize: 40_000, extraArgs: [...MEMORY_ARGS], reason: 'context_reduced' }),
  });
  h.lifecycle.failNext = new Error('llama_server_exited:1');
  const status = await h.manager.start();

  assert.equal(status.state, 'stopped');
  assert.equal(h.launches.length, 1, 'only acceleration args earn a retry');
  assert.deepEqual(h.launches[0].extraArgs, MEMORY_ARGS);
});

test('a stop signal reaches the dry run', async () => {
  const h = makeHarness();
  await h.manager.start();
  assert.ok(h.memoryCalls[0].signal instanceof AbortSignal);
});

// Row 205 D3: a model with no saved, spec or profile context first loads with the injected choice.
const MODEL_PATH = 'G:/models/qwen4/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf';
function firstLoadStub(value = 131_072) {
  const asked = [];
  return {
    asked,
    prepared: 0,
    async prepare() { this.prepared += 1; },
    contextFor(model) { asked.push(model.modelPath); return value; },
  };
}

test('a model with no saved context loads with the injected first-load context', async () => {
  const firstLoad = firstLoadStub();
  const h = makeHarness({ profile: null, firstLoad });
  await h.manager.start({ modelTag: 'qwen4:35b', modelPath: MODEL_PATH });
  assert.equal(h.launches[0].contextSize, 131_072);
  assert.deepEqual(firstLoad.asked, [MODEL_PATH]);
  assert.equal(firstLoad.prepared, 1, 'the hardware is read before the plan');

  const byTag = makeHarness({ profile: null, firstLoad: firstLoadStub() });
  await byTag.manager.start({ modelTag: 'qwen4:35b' });
  assert.equal(byTag.launches[0].contextSize, DEFAULT_MANAGED_SHELL_CONTEXT_LENGTH, 'a launch by tag alone keeps the default');
  assert.equal(byTag.manager.firstLoad.contextFor({ modelPath: MODEL_PATH }), 131_072, 'the scan asks the same choice');
});

test('the spec, a saved per-model context and an owner-set profile context each win over the first-load choice', async () => {
  const explicit = makeHarness({ profile: null, firstLoad: firstLoadStub() });
  await explicit.manager.start({ modelTag: 'qwen4:35b', modelPath: MODEL_PATH, contextSize: 49_152 });
  assert.equal(explicit.launches[0].contextSize, 49_152);

  const saved = makeHarness({
    profile: null,
    firstLoad: firstLoadStub(),
    shellState: { compactionTuning: { contextLengthByModel: { 'qwen4:35b': 262_144 } } },
  });
  await saved.manager.start({ modelTag: 'qwen4:35b', modelPath: MODEL_PATH });
  assert.equal(saved.launches[0].contextSize, 262_144);

  const profiled = makeHarness({ firstLoad: firstLoadStub() });
  await profiled.manager.start({ modelTag: PROFILE.modelTag, modelPath: MODEL_PATH });
  assert.equal(profiled.launches[0].contextSize, PROFILE.contextSize);
});

test('without an injected first-load source the default stays', async () => {
  const h = makeHarness({ profile: null });
  await h.manager.start({ modelTag: 'qwen4:35b', modelPath: MODEL_PATH });
  assert.equal(h.launches[0].contextSize, DEFAULT_MANAGED_SHELL_CONTEXT_LENGTH);
  assert.equal(h.manager.firstLoad.contextFor({ modelPath: MODEL_PATH }), DEFAULT_MANAGED_SHELL_CONTEXT_LENGTH);
});
