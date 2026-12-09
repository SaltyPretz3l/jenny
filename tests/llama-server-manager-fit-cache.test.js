'use strict';

// new-test-file: llama-server-manager.test.js sits at the 600-line cap; this is the launch path's fit-plan cache (D5) lane.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createLlamaServerManager } = require('../services/main/llama-server-manager');
const { createLlamaServerFitCache } = require('../services/backend/llama-server-fit-cache');
const { directLoadArgs } = require('../services/main/llama-server-launch-plan');

const BINARY = 'G:/runtime/llama-server.exe';
const MODEL = 'G:/models/qwen/model.gguf';
const SPEC = { modelTag: 'fit-cache:9b', modelPath: MODEL, contextSize: 131_072 };
// What the lifecycle throws when stderr says the card could not hold the plan (message unchanged, flag added).
const OOM = { message: 'child_exited_before_ready', loadFailure: 'out_of_memory' };

function gpuSample({ usedMb = 2000, totalMb = 32_768 } = {}) {
  return { available: true, usedMb, totalMb, devices: [{ index: 0, usedMb, totalMb }] };
}

function makeHarness({ sample = gpuSample(), withCache = true, failures = [], managerOptions = {} } = {}) {
  const fitRuns = [];
  const launches = [];
  const logs = [];
  const files = {
    [BINARY]: { size: 5, mtimeMs: 1 },
    [MODEL]: { size: 100, mtimeMs: 2 },
  };
  const cache = createLlamaServerFitCache({
    statImpl: async (file) => {
      if (!files[file]) throw new Error('ENOENT');
      return files[file];
    },
  });
  const vram = { sample };
  let nextPid = 100;
  const lifecycle = {
    async startLlamaServer(options) {
      launches.push(options);
      const failure = failures.shift();
      if (failure) throw Object.assign(new Error(failure.message || failure), failure.message ? failure : {});
      const pid = nextPid++;
      return {
        pid,
        baseUrl: `http://127.0.0.1:${options.port}`,
        reused: false,
        mmproj: '',
        apiKey: `key-${pid}`,
        onExit: options.onExit,
        async stop() { return { confirmed: true }; },
        stopSync() {},
      };
    },
    resolveBinaryPath: () => BINARY,
    resolveGgufPath: () => ({ path: '', projectorPath: '' }),
    resolveProjectorPath: () => '',
  };
  const manager = createLlamaServerManager({
    processRef: { env: {}, resourcesPath: '' },
    rootDir: 'G:/repo',
    userDataPath: 'G:/userData',
    getShellConfigService: () => ({ getLocalEngines: () => ({ openaiCompatible: {} }), getState: () => ({}) }),
    lifecycle,
    resolveSettingsImpl: () => ({
      autostart: true, binaryOverride: '', host: '127.0.0.1', port: 8033, profileId: '', profile: null,
      profileError: '', modelPathOverride: '', modelTagOverride: '', readinessTimeoutMs: 1000,
    }),
    resolveLaunchAccelerationImpl: () => ({ mode: 'off', reason: 'flag_off', extraArgs: [], drafter: '', vramHeadroomMb: 0 }),
    buildFeatureFlagsImpl: () => ({ llama_server_acceleration: false }),
    planLaunchMemoryImpl: async (options) => {
      fitRuns.push(options);
      return {
        contextSize: options.requestedContext,
        extraArgs: ['-ngl', 'all', '--fit-target', String(fitRuns.length)],
        reason: 'fits',
        fittedContext: options.requestedContext,
        gpuLayers: -1,
        marginMb: 1024,
      };
    },
    ...(withCache ? { fitCache: cache, probeVramImpl: async () => vram.sample } : {}),
    log: (level, event, payload) => logs.push({ level, event, payload }),
    ...managerOptions,
  });
  return { manager, fitRuns, launches, logs, cache, vram, files, failures };
}

async function launchTwice(h) {
  await h.manager.start(SPEC);
  await h.manager.stop();
  return h.manager.start(SPEC);
}

test('the same spec launched twice runs the fit tool once', async () => {
  const h = makeHarness();
  const status = await launchTwice(h);
  assert.equal(status.state, 'ready');
  assert.equal(h.fitRuns.length, 1, 'the second launch used the remembered plan');
  assert.equal(h.launches.length, 2);
  assert.deepEqual(h.launches[1].extraArgs, h.launches[0].extraArgs, 'both launches carry the same plan');
  const plans = h.logs.filter((entry) => entry.event === 'llama.server.memory_plan');
  assert.deepEqual(plans.map((entry) => entry.payload.cached), [false, true], 'one fit event per launch, flagged cached or live');
  assert.doesNotMatch(JSON.stringify(plans), /models|runtime|gguf/i, 'no path in the fit event');
});

test('less free VRAM than the plan was made under re-plans live', async () => {
  const h = makeHarness();
  await h.manager.start(SPEC);
  await h.manager.stop();
  h.vram.sample = gpuSample({ usedMb: 20_000 });
  await h.manager.start(SPEC);
  assert.equal(h.fitRuns.length, 2);
});

test('a changed model file, context or total VRAM re-plans live', async () => {
  const h = makeHarness();
  await h.manager.start(SPEC);
  await h.manager.stop();
  h.files[MODEL] = { size: 100, mtimeMs: 3 };
  await h.manager.start(SPEC);
  assert.equal(h.fitRuns.length, 2, 'the file changed');
  await h.manager.stop();
  await h.manager.start({ ...SPEC, contextSize: 65_536 });
  assert.equal(h.fitRuns.length, 3, 'the context changed');
  await h.manager.stop();
  h.vram.sample = gpuSample({ totalMb: 24_576 });
  await h.manager.start({ ...SPEC, contextSize: 65_536 });
  assert.equal(h.fitRuns.length, 4, 'a different card');
});

test('no VRAM sample means the cache is not used', async () => {
  const h = makeHarness({ sample: { available: false, usedMb: 0, totalMb: 0 } });
  await launchTwice(h);
  assert.equal(h.fitRuns.length, 2);
  const noProbe = makeHarness({ withCache: false });
  await launchTwice(noProbe);
  assert.equal(noProbe.fitRuns.length, 2, 'without an injected cache the tool runs as before');
});

test('a cached plan that fails with an out-of-memory startup is dropped and retried once on a live plan', async () => {
  const h = makeHarness({ failures: [null, OOM] });
  await h.manager.start(SPEC);
  await h.manager.stop();
  const status = await h.manager.start(SPEC);
  assert.equal(status.state, 'ready');
  assert.equal(h.fitRuns.length, 2, 'the retry ran the tool live');
  assert.equal(h.launches.length, 3, 'first launch, the failed cached launch, the live retry');
  assert.notDeepEqual(h.launches[2].extraArgs, h.launches[1].extraArgs, 'the retry uses the live plan');
  const plans = h.logs.filter((entry) => entry.event === 'llama.server.memory_plan').map((entry) => entry.payload.cached);
  assert.deepEqual(plans, [false, true, false]);
  await h.manager.stop();
  await h.manager.start(SPEC);
  assert.equal(h.fitRuns.length, 2, 'the live plan replaced the bad entry');
});

test('a second out-of-memory failure on the live retry is surfaced, not retried again', async () => {
  const h = makeHarness({ failures: [null, OOM, OOM] });
  await h.manager.start(SPEC);
  await h.manager.stop();
  const status = await h.manager.start(SPEC);
  assert.equal(status.state, 'stopped');
  assert.equal(status.lastError, OOM.message);
  assert.equal(h.launches.length, 3);
  assert.equal(h.fitRuns.length, 2);
});

test('an out-of-memory failure on a live plan is not retried', async () => {
  const h = makeHarness({ failures: [OOM] });
  const status = await h.manager.start(SPEC);
  assert.equal(status.state, 'stopped');
  assert.equal(h.launches.length, 1);
  assert.equal(h.fitRuns.length, 1);
});

test('a cached launch that fails for another reason is not retried and keeps its entry', async () => {
  const h = makeHarness({ failures: [null, 'llama_server_exited:1'] });
  await h.manager.start(SPEC);
  await h.manager.stop();
  const status = await h.manager.start(SPEC);
  assert.equal(status.state, 'stopped');
  assert.equal(h.launches.length, 2);
  assert.equal(h.fitRuns.length, 1);
  await h.manager.start(SPEC);
  assert.equal(h.fitRuns.length, 1, 'the entry survived');
});

test('an out-of-memory message with no lifecycle flag is still recognised', async () => {
  const h = makeHarness({ failures: [null, 'llama_server_out_of_memory:bundled'] });
  await h.manager.start(SPEC);
  await h.manager.stop();
  const status = await h.manager.start(SPEC);
  assert.equal(status.state, 'ready');
  assert.equal(h.fitRuns.length, 2);
});

test('a refused-before-spawn launch (vram_in_use) on a cached plan is not retried', async () => {
  const h = makeHarness({ failures: [null, 'vram_in_use'] });
  await h.manager.start(SPEC);
  await h.manager.stop();
  const status = await h.manager.start(SPEC);
  assert.equal(status.lastError, 'vram_in_use');
  assert.equal(h.launches.length, 2);
  assert.equal(h.fitRuns.length, 1);
});

test('the launch hands the check the card sample it took for the plan, once per sample', async () => {
  const h = makeHarness();
  await h.manager.start(SPEC);
  assert.deepEqual(h.launches[0].cardSample, { index: 0, usedMb: 2000, totalMb: 32_768 });
  assert.equal(await h.manager.stop().then(() => true), true);
  await h.manager.start(SPEC);
  assert.equal(h.launches[1].cardSample.usedMb, 2000, 'a later launch samples the card again');
});

test('a retry on a live plan gets a fresh sample, not the one the failed launch used', async () => {
  const h = makeHarness({ failures: [null] });
  await h.manager.start(SPEC);
  await h.manager.stop();
  // The card tightens while the cached-plan launch fails: the replan reads it again.
  h.failures.push({ ...OOM, get message() { h.vram.sample = gpuSample({ usedMb: 3000 }); return OOM.message; } });
  await h.manager.start(SPEC);
  assert.equal(h.launches.length, 3);
  assert.equal(h.launches[1].cardSample.usedMb, 2000);
  assert.equal(h.launches[2].cardSample.usedMb, 3000, 'resampled by the replan');
});

test('no cache, no sample: the option is absent and the check samples for itself', async () => {
  const h = makeHarness({ withCache: false });
  await h.manager.start(SPEC);
  assert.equal('cardSample' in h.launches[0], false);
});

// How the weights are read: direct I/O when every layer is on the GPU and the build has the option.
const ALL_ON_GPU = { extraArgs: ['-np', '1', '-ngl', 'all', '--fit-target', '1904'] };
const dio = { ok: true, supportsDirectLoad: true };

test('a plan with every layer on the GPU is read with direct I/O on a build that has the option', async () => {
  const probed = [];
  const probeImpl = async (options) => { probed.push(options); return dio; };
  assert.deepEqual(await directLoadArgs({ memory: ALL_ON_GPU, binaryPath: BINARY, probeImpl }), ['-lm', 'dio']);
  assert.deepEqual(probed, [{ binaryPath: BINARY }]);
});

test('a spill plan, an older build, a failed probe and a launch that chooses its own load mode keep the default', async () => {
  const probeImpl = async () => dio;
  const spill = { extraArgs: ['-np', '1', '--fit-target', '1904'] };
  assert.deepEqual(await directLoadArgs({ memory: spill, binaryPath: BINARY, probeImpl }), []);
  assert.deepEqual(await directLoadArgs({ memory: { extraArgs: ['-ngl', '20'] }, binaryPath: BINARY, probeImpl }), []);
  assert.deepEqual(await directLoadArgs({ memory: null, binaryPath: BINARY, probeImpl }), []);
  const older = async () => ({ ok: true, supportsDirectLoad: false });
  assert.deepEqual(await directLoadArgs({ memory: ALL_ON_GPU, binaryPath: BINARY, probeImpl: older }), []);
  const failed = async () => ({ ok: false, supportsDirectLoad: true });
  assert.deepEqual(await directLoadArgs({ memory: ALL_ON_GPU, binaryPath: BINARY, probeImpl: failed }), []);
  const throwing = async () => { throw new Error('probe boom'); };
  assert.deepEqual(await directLoadArgs({ memory: ALL_ON_GPU, binaryPath: BINARY, probeImpl: throwing }), []);
  for (const own of [['-lm', 'auto'], ['--load-mode=mmap'], ['--no-mmap'], ['--mlock'], ['-c', '4096', '--direct-io']]) {
    assert.deepEqual(await directLoadArgs({ memory: ALL_ON_GPU, ownArgs: own, binaryPath: BINARY, probeImpl }), [], own.join(' '));
  }
  assert.deepEqual(await directLoadArgs({ memory: ALL_ON_GPU, ownArgs: ['--temp', '0.7'], binaryPath: BINARY, probeImpl }), ['-lm', 'dio']);
});

test('the launch carries the load mode after the plan, and a remembered plan stores none of it', async () => {
  const asked = [];
  const h = makeHarness({
    managerOptions: { directLoadArgsImpl: async (options) => { asked.push(options); return ['-lm', 'dio']; } },
  });
  await launchTwice(h);
  assert.deepEqual(h.launches[0].extraArgs, ['-ngl', 'all', '--fit-target', '1', '-lm', 'dio']);
  assert.deepEqual(h.launches[1].extraArgs, h.launches[0].extraArgs, 'the remembered plan launches the same way');
  assert.equal(h.fitRuns.length, 1);
  assert.equal(asked[0].binaryPath, BINARY);
  assert.deepEqual(asked[0].memory.extraArgs, ['-ngl', 'all', '--fit-target', '1']);
  // The harness binary is not on disk: the real rule's probe fails and nothing is added.
  const plain = makeHarness();
  await plain.manager.start(SPEC);
  assert.deepEqual(plain.launches[0].extraArgs, ['-ngl', 'all', '--fit-target', '1']);
});
