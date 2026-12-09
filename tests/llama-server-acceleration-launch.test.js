'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const {
  readEmbeddedMtpLayers,
  resolveLaunchAcceleration,
  shouldRetryWithoutAcceleration,
} = require('../services/main/llama-server-acceleration-launch');
const {
  createRuntimeShutdownController,
} = require('../services/main/runtime-shutdown');

const PROFILE_ID = 'qwen3.8-27b-ud-iq3-s-128k';
const PROFILE_EXTRA_ARGS = [
  '--parallel',
  '1',
  '--no-mmproj',
  '--gpu-layers',
  'all',
  '--split-mode',
  'none',
  '--flash-attn',
  'on',
  '--cache-type-k',
  'q8_0',
  '--cache-type-v',
  'q8_0',
  '--kv-unified',
  '--batch-size',
  '512',
  '--ubatch-size',
  '128',
  '--fit',
  'off',
];

function offResult(reason) {
  return {
    mode: 'off',
    extraArgs: [],
    vramHeadroomMb: 0,
    reason,
    drafter: '',
  };
}

const BINARY = path.join('G:', 'bin', 'llama-server.exe');

function createResolutionFakes({
  resolverResult = offResult('fake'),
  ggufResult = { path: path.join('G:', 'models', 'resolved', 'model.gguf') },
} = {}) {
  const calls = {
    probe: [],
    catalog: [],
    resolver: [],
    gguf: [],
  };
  return {
    calls,
    impls: {
      probeCapabilitiesImpl(options) {
        calls.probe.push(options);
        return {
          ok: true,
          specTypes: ['draft-mtp', 'ngram-cache'],
          supportsMtp: true,
          build: 1,
          commit: 'abc',
          reason: 'probed',
        };
      },
      loadAccelerationCatalogImpl(options) {
        calls.catalog.push(options);
        return { catalog: { schema_version: 1 }, error: '' };
      },
      resolveAccelerationArgsImpl(options) {
        calls.resolver.push(options);
        return resolverResult;
      },
      resolveGgufPathImpl(options) {
        calls.gguf.push(options);
        return ggufResult;
      },
    },
  };
}

function assertNoResolutionCalls(calls) {
  assert.deepEqual(calls, {
    probe: [],
    catalog: [],
    resolver: [],
    gguf: [],
  });
}

test('resolveLaunchAcceleration returns flag_off without probing when the feature flag is absent', async () => {
  const fakes = createResolutionFakes();

  const result = await resolveLaunchAcceleration({
    featureFlags: {},
    shellAcceleration: { mode: 'mtp' },
    ...fakes.impls,
  });

  assert.deepEqual(result, offResult('flag_off'));
  assertNoResolutionCalls(fakes.calls);
});

test('resolveLaunchAcceleration returns disabled without probing when the requested mode is off', async () => {
  const fakes = createResolutionFakes();

  const result = await resolveLaunchAcceleration({
    featureFlags: { llama_server_acceleration: true },
    profile: { modelTag: 'test-model', extraArgs: ['--parallel', '1'] },
    shellAcceleration: { mode: 'off' },
    ...fakes.impls,
  });

  assert.deepEqual(result, offResult('disabled'));
  assertNoResolutionCalls(fakes.calls);
});

test('resolveLaunchAcceleration prefers profile acceleration and normalizes the resolver result', async () => {
  const resolverResult = {
    mode: 'mtp',
    extraArgs: ['--spec-type', 'draft-mtp'],
    vramHeadroomMb: 3072,
    reason: 'mtp',
    drafter: 'draft.gguf',
    ignored: 'not part of the launch contract',
  };
  const fakes = createResolutionFakes({ resolverResult });
  const profileExtraArgs = ['--parallel', '1'];

  const result = await resolveLaunchAcceleration({
    featureFlags: { llama_server_acceleration: true },
    profile: {
      modelTag: 'test-model',
      extraArgs: profileExtraArgs,
      acceleration: { mode: 'mtp', draftNMax: 0, allowUnverified: true },
    },
    shellAcceleration: { mode: 'ngram', draftNMax: 6 },
    repoRoot: 'repo-root',
    userDataPath: 'user-data',
    ...fakes.impls,
  });

  assert.deepEqual(result, {
    mode: 'mtp',
    extraArgs: ['--spec-type', 'draft-mtp'],
    vramHeadroomMb: 3072,
    reason: 'mtp',
    drafter: 'draft.gguf',
  });
  assert.equal(fakes.calls.resolver.length, 1);
  assert.equal(fakes.calls.resolver[0].mode, 'mtp');
  assert.equal(fakes.calls.resolver[0].draftNMax, undefined);
  assert.equal(fakes.calls.resolver[0].allowUnverified, true);
  assert.strictEqual(fakes.calls.resolver[0].profileExtraArgs, profileExtraArgs);
});

test('resolveLaunchAcceleration falls back to shell acceleration when the profile has none', async () => {
  const fakes = createResolutionFakes({
    resolverResult: {
      mode: 'mtp',
      extraArgs: ['--spec-type', 'draft-mtp', '--spec-draft-n-max', '3'],
      vramHeadroomMb: 2048,
      reason: 'mtp',
      drafter: '',
    },
  });

  await resolveLaunchAcceleration({
    featureFlags: { llama_server_acceleration: true },
    profile: { modelTag: 'test-model', extraArgs: [] },
    shellAcceleration: { mode: 'mtp', draftNMax: 3 },
    ...fakes.impls,
  });

  assert.equal(fakes.calls.resolver.length, 1);
  assert.equal(fakes.calls.resolver[0].mode, 'mtp');
  assert.equal(fakes.calls.resolver[0].draftNMax, 3);
});

test('resolveLaunchAcceleration derives modelDir from the override, resolved GGUF, or empty path', async () => {
  const modelOverride = String.raw`G:\models\x\model.gguf`;
  const overrideFakes = createResolutionFakes();
  await resolveLaunchAcceleration({
    settings: { modelPathOverride: modelOverride },
    featureFlags: { llama_server_acceleration: true },
    shellAcceleration: { mode: 'mtp' },
    ...overrideFakes.impls,
  });
  assert.equal(overrideFakes.calls.resolver[0].modelDir, path.dirname(modelOverride));
  assert.equal(overrideFakes.calls.gguf.length, 0);

  const resolvedPath = String.raw`G:\models\resolved\model.gguf`;
  const resolvedFakes = createResolutionFakes({ ggufResult: { path: resolvedPath } });
  await resolveLaunchAcceleration({
    featureFlags: { llama_server_acceleration: true },
    shellAcceleration: { mode: 'mtp' },
    ...resolvedFakes.impls,
  });
  assert.equal(resolvedFakes.calls.resolver[0].modelDir, path.dirname(resolvedPath));
  assert.equal(resolvedFakes.calls.gguf.length, 1);

  const emptyFakes = createResolutionFakes({ ggufResult: { path: '' } });
  await resolveLaunchAcceleration({
    featureFlags: { llama_server_acceleration: true },
    shellAcceleration: { mode: 'mtp' },
    ...emptyFakes.impls,
  });
  assert.equal(emptyFakes.calls.resolver[0].modelDir, '');
});

test('resolveLaunchAcceleration passes the model file name so the resolver picks its own drafter', async () => {
  const modelPath = path.join('models', 'resolved', 'Qwen3.8-27B-UD-Q6_K.gguf');
  const resolvedFakes = createResolutionFakes({ ggufResult: { path: modelPath } });
  await resolveLaunchAcceleration({
    featureFlags: { llama_server_acceleration: true },
    shellAcceleration: { mode: 'mtp' },
    ...resolvedFakes.impls,
  });
  assert.equal(resolvedFakes.calls.resolver[0].modelFile, 'Qwen3.8-27B-UD-Q6_K.gguf');

  const overrideFakes = createResolutionFakes();
  await resolveLaunchAcceleration({
    settings: { modelPathOverride: modelPath },
    featureFlags: { llama_server_acceleration: true },
    shellAcceleration: { mode: 'mtp' },
    ...overrideFakes.impls,
  });
  assert.equal(overrideFakes.calls.resolver[0].modelFile, 'Qwen3.8-27B-UD-Q6_K.gguf');

  const emptyFakes = createResolutionFakes({ ggufResult: { path: '' } });
  await resolveLaunchAcceleration({
    featureFlags: { llama_server_acceleration: true },
    shellAcceleration: { mode: 'mtp' },
    ...emptyFakes.impls,
  });
  assert.equal(emptyFakes.calls.resolver[0].modelFile, '');
});

test('resolveLaunchAcceleration degrades a capability-probe exception to resolve_error', async () => {
  const fakes = createResolutionFakes();
  fakes.impls.probeCapabilitiesImpl = (options) => {
    fakes.calls.probe.push(options);
    throw new Error('probe exploded');
  };

  const result = await resolveLaunchAcceleration({
    featureFlags: { llama_server_acceleration: true },
    shellAcceleration: { mode: 'mtp' },
    binaryPath: BINARY,
    ...fakes.impls,
  });

  assert.deepEqual(result, offResult('resolve_error'));
  assert.equal(fakes.calls.probe.length, 1);
  assert.equal(fakes.calls.catalog.length, 0);
  assert.equal(fakes.calls.resolver.length, 0);
  assert.equal(fakes.calls.gguf.length, 0);
});

test('the probe runs on the binary the launch will spawn, never a second resolution', async () => {
  // The manager resolves the executable once (env > the model's saved build >
  // bundled); a stale env override in settings must not steer the probe.
  const fork = path.join('G:', 'runtimes', 'llama-prism-b10683-cuda13.3', 'llama-server.exe');
  const fakes = createResolutionFakes();
  await resolveLaunchAcceleration({
    settings: { binaryOverride: BINARY },
    binaryPath: fork,
    featureFlags: { llama_server_acceleration: true },
    shellAcceleration: { mode: 'mtp' },
    ...fakes.impls,
  });
  assert.deepEqual(fakes.calls.probe, [{ binaryPath: fork }]);

  // No executable found: the probe gets the empty path and fails closed.
  const missing = createResolutionFakes();
  await resolveLaunchAcceleration({
    featureFlags: { llama_server_acceleration: true },
    shellAcceleration: { mode: 'mtp' },
    ...missing.impls,
  });
  assert.deepEqual(missing.calls.probe, [{ binaryPath: '' }]);
});

test('shouldRetryWithoutAcceleration retries only eligible accelerated launch failures', () => {
  const genericError = new Error('spawn failed');

  assert.equal(shouldRetryWithoutAcceleration({
    error: genericError,
    accelExtraArgs: ['--spec-type', 'draft-mtp'],
  }), true);
  assert.equal(shouldRetryWithoutAcceleration({
    error: genericError,
    accelExtraArgs: [],
  }), false);
  assert.equal(shouldRetryWithoutAcceleration({
    error: genericError,
    accelExtraArgs: ['--spec-type', 'draft-mtp'],
    aborted: true,
  }), false);
  assert.equal(shouldRetryWithoutAcceleration({
    error: new Error('readiness_aborted'),
    accelExtraArgs: ['--spec-type', 'draft-mtp'],
  }), false);
  // Deterministic pre-spawn failures cannot be caused by accel args — no retry.
  assert.equal(shouldRetryWithoutAcceleration({
    error: new Error('llama_server_binary_not_found'),
    accelExtraArgs: ['--spec-type', 'draft-mtp'],
  }), false);
  assert.equal(shouldRetryWithoutAcceleration({
    error: new Error('llama_server_model_not_found:model_dir_missing'),
    accelExtraArgs: ['--spec-type', 'draft-mtp'],
  }), false);
  // The free-VRAM check refused before any spawn: a second attempt would only re-run it.
  assert.equal(shouldRetryWithoutAcceleration({
    error: new Error('vram_in_use'),
    accelExtraArgs: ['--spec-type', 'draft-mtp'],
  }), false);
  // Child-exit / readiness-timeout failures stay retryable.
  // An unreadable file may be the MTP drafter, which the retry leaves out.
  assert.equal(shouldRetryWithoutAcceleration({
    error: new Error('llama_server_model_unsupported:bundled'),
    accelExtraArgs: ['--spec-type', 'draft-mtp'],
  }), true);
  assert.equal(shouldRetryWithoutAcceleration({
    error: new Error('llama_server_exited:1'),
    accelExtraArgs: ['--spec-type', 'draft-mtp'],
  }), true);
});

function createStartupHarness({ acceleration, startImpl }) {
  const lifecycleCalls = [];
  const resolverCalls = [];
  const logs = [];
  const audits = [];
  const rootDir = path.resolve(__dirname, '..');
  const lifecycle = {
    async startLlamaServer(options) {
      lifecycleCalls.push(options);
      if (startImpl) {
        return startImpl(options, lifecycleCalls.length);
      }
      return { reused: false, baseUrl: 'http://127.0.0.1:8033', pid: 42 };
    },
  };
  const controller = createRuntimeShutdownController({
    app: { getPath: () => path.join(rootDir, '.test-user-data') },
    processRef: {
      env: {
        JENNY_LLAMA_SERVER_AUTOSTART: 'true',
        JENNY_LLAMA_SERVER_PROFILE: PROFILE_ID,
      },
      resourcesPath: '',
    },
    rootDir,
    clearSuggestionCache: () => {},
    suggestionCache: null,
    getShellConfigService: () => ({
      getState: () => ({ featureOverrides: { llama_server_acceleration: true } }),
      getLocalEngines: () => ({
        openaiCompatible: { acceleration: { mode: 'mtp', draftNMax: 4 } },
      }),
    }),
    emitStartupAuditMark: (event, fields) => audits.push({ event, fields }),
    log: (level, event, fields) => logs.push({ level, event, fields }),
    llamaServerLifecycleImpl: lifecycle,
    resolveLaunchAccelerationImpl: (options) => {
      resolverCalls.push(options);
      return acceleration;
    },
    shutdownLlamaServerSyncImpl: () => ({ hadState: false, killed: false, pid: 0 }),
    shutdownManagedSidecarSyncImpl: () => ({ hadState: false, killed: false, pid: 0 }),
    shutdownAnyLocalOllamaSyncImpl: () => ({ discoveredPids: [], killedPids: [] }),
  });

  return { controller, lifecycleCalls, resolverCalls, logs, audits };
}

function mtpAcceleration() {
  return {
    mode: 'mtp',
    extraArgs: ['--spec-type', 'draft-mtp', '--spec-draft-n-max', '4'],
    vramHeadroomMb: 2048,
    reason: 'mtp',
    drafter: '',
  };
}

test('controller starts once with profile-only args when acceleration is flag-off', async () => {
  const harness = createStartupHarness({ acceleration: offResult('flag_off') });

  await harness.controller.startLlamaServerBeforeBackend();

  assert.equal(harness.resolverCalls.length, 1);
  assert.equal(harness.lifecycleCalls.length, 1);
  assert.deepEqual(harness.lifecycleCalls[0].extraArgs, PROFILE_EXTRA_ARGS);
  assert.equal(
    harness.logs.filter((entry) => entry.event === 'llama.server.acceleration_resolved').length,
    0
  );
  assert.equal(
    harness.logs.filter((entry) => entry.event === 'llama.server.acceleration_fallback').length,
    0
  );
  // Flag-off audit payload is byte-identical to the pre-feature build.
  const readyMark = harness.audits.find((entry) => entry.event === 'llama-server-ready');
  assert.ok(readyMark);
  assert.equal('accelerationMode' in readyMark.fields, false);
});

test('controller appends acceleration args, logs resolution, and audits the active mode', async () => {
  const acceleration = mtpAcceleration();
  const harness = createStartupHarness({ acceleration });

  await harness.controller.startLlamaServerBeforeBackend();

  assert.equal(harness.lifecycleCalls.length, 1);
  assert.deepEqual(
    harness.lifecycleCalls[0].extraArgs,
    [...PROFILE_EXTRA_ARGS, ...acceleration.extraArgs]
  );
  const resolvedLogs = harness.logs.filter((entry) => (
    entry.level === 'INFO' && entry.event === 'llama.server.acceleration_resolved'
  ));
  assert.equal(resolvedLogs.length, 1);
  assert.equal(resolvedLogs[0].fields.mode, 'mtp');
  assert.deepEqual(resolvedLogs[0].fields.extraArgs, acceleration.extraArgs);
  const readyMark = harness.audits.find((entry) => entry.event === 'llama-server-ready');
  assert.ok(readyMark);
  assert.equal(readyMark.fields.accelerationMode, 'mtp');
});

test('a reused server never lets the audit mark claim an acceleration mode', async () => {
  const harness = createStartupHarness({
    acceleration: mtpAcceleration(),
    startImpl: () => ({ reused: true, baseUrl: 'http://127.0.0.1:8033', pid: 0 }),
  });

  await harness.controller.startLlamaServerBeforeBackend();

  const readyMark = harness.audits.find((entry) => entry.event === 'llama-server-ready');
  assert.ok(readyMark);
  assert.equal(readyMark.fields.reused, true);
  assert.equal(readyMark.fields.accelerationMode, 'unknown');
});

test('controller retries once without acceleration using a fresh abort signal', async () => {
  const acceleration = mtpAcceleration();
  const harness = createStartupHarness({
    acceleration,
    startImpl: (_options, callNumber) => {
      if (callNumber === 1) {
        throw new Error('accelerated spawn failed');
      }
      return { reused: false, baseUrl: 'http://127.0.0.1:8033', pid: 84 };
    },
  });

  await harness.controller.startLlamaServerBeforeBackend();

  assert.equal(harness.lifecycleCalls.length, 2);
  assert.deepEqual(
    harness.lifecycleCalls[0].extraArgs,
    [...PROFILE_EXTRA_ARGS, ...acceleration.extraArgs]
  );
  assert.deepEqual(harness.lifecycleCalls[1].extraArgs, PROFILE_EXTRA_ARGS);
  assert.notStrictEqual(
    harness.lifecycleCalls[0].abortSignal,
    harness.lifecycleCalls[1].abortSignal
  );
  const fallbackLogs = harness.logs.filter((entry) => (
    entry.level === 'WARN' && entry.event === 'llama.server.acceleration_fallback'
  ));
  assert.equal(fallbackLogs.length, 1);
  const readyMark = harness.audits.find((entry) => entry.event === 'llama-server-ready');
  assert.ok(readyMark);
  assert.equal(readyMark.fields.accelerationMode, 'off');
});

test('controller does not retry readiness_aborted failures and records startup failure', async () => {
  const harness = createStartupHarness({
    acceleration: mtpAcceleration(),
    startImpl: () => {
      throw new Error('readiness_aborted');
    },
  });

  await harness.controller.startLlamaServerBeforeBackend();

  assert.equal(harness.lifecycleCalls.length, 1);
  assert.equal(
    harness.logs.filter((entry) => entry.event === 'llama.server.acceleration_fallback').length,
    0
  );
  const failedLogs = harness.logs.filter((entry) => (
    entry.level === 'WARN' && entry.event === 'llama.server.start_failed'
  ));
  assert.equal(failedLogs.length, 1);
  assert.equal(failedLogs[0].fields.message, 'readiness_aborted');
  const failedMark = harness.audits.find((entry) => entry.event === 'llama-server-failed');
  assert.ok(failedMark);
  assert.equal(failedMark.fields.message, 'readiness_aborted');
});

test('readEmbeddedMtpLayers reads the architecture-scoped nextn count from the model header', () => {
  const header = (kv) => () => ({ architecture: 'qwen35', kv });
  assert.equal(readEmbeddedMtpLayers('m.gguf', { readHeader: header({ 'qwen35.nextn_predict_layers': 1 }) }), 1);
  assert.equal(readEmbeddedMtpLayers('m.gguf', { readHeader: header({}) }), 0, 'no key: no head');
  assert.equal(readEmbeddedMtpLayers('m.gguf', { readHeader: header({ 'qwen35.nextn_predict_layers': 'x' }) }), 0);
  assert.equal(readEmbeddedMtpLayers('m.gguf', { readHeader: () => { throw new Error('truncated'); } }), null);
  assert.equal(readEmbeddedMtpLayers('', { readHeader: header({}) }), null);
});

test('resolveLaunchAcceleration hands the resolver the embedded head count from the model header', async () => {
  const fakes = createResolutionFakes();
  const reads = [];
  await resolveLaunchAcceleration({
    featureFlags: { llama_server_acceleration: true },
    profile: { modelTag: 'qwen3.8-27b-x', extraArgs: [] },
    shellAcceleration: { mode: 'mtp' },
    binaryPath: BINARY,
    ...fakes.impls,
    readEmbeddedMtpLayersImpl: (modelPath) => { reads.push(modelPath); return 1; },
  });
  assert.deepEqual(reads, [path.join('G:', 'models', 'resolved', 'model.gguf')]);
  assert.equal(fakes.calls.resolver[0].embeddedMtpLayers, 1);
});

test('the launch probes the build with the async probe, never the synchronous one', async () => {
  const capabilitiesPath = require.resolve('../services/backend/llama-server-capabilities');
  const launchPath = require.resolve('../services/main/llama-server-acceleration-launch');
  const capabilities = require(capabilitiesPath);
  const original = { ...capabilities };
  const probed = [];
  capabilities.probeCapabilities = () => { throw new Error('the synchronous probe must not run on the launch path'); };
  capabilities.probeCapabilitiesAsync = async (options) => { probed.push(options); return { ok: true, specTypes: [], supportsMtp: false }; };
  const cachedLaunch = require.cache[launchPath];
  delete require.cache[launchPath];
  try {
    const fresh = require(launchPath);
    const fakes = createResolutionFakes();
    delete fakes.impls.probeCapabilitiesImpl;
    const result = await fresh.resolveLaunchAcceleration({
      featureFlags: { llama_server_acceleration: true },
      shellAcceleration: { mode: 'mtp' },
      binaryPath: BINARY,
      readEmbeddedMtpLayersImpl: () => 0,
      ...fakes.impls,
    });
    assert.notEqual(result.reason, 'resolve_error');
    assert.deepEqual(probed, [{ binaryPath: BINARY }]);
  } finally {
    Object.assign(capabilities, original);
    delete require.cache[launchPath];
    if (cachedLaunch) require.cache[launchPath] = cachedLaunch;
  }
});

test('readEmbeddedMtpLayersAsync reads the header off the main thread and keeps it per file by size and mtime', async () => {
  const { readEmbeddedMtpLayersAsync } = require('../services/main/llama-server-acceleration-launch');
  const file = { size: 8, mtimeMs: 5 };
  const reads = [];
  const fsImpl = {
    open: async (target) => {
      if (target === 'missing.gguf') throw new Error('ENOENT');
      return {
        stat: async () => ({ ...file }),
        read: async (buffer, offset, length) => { reads.push(target); buffer.fill(1, offset, offset + length); return { bytesRead: length }; },
        close: async () => {},
      };
    },
  };
  const parseHeader = (buffer) => ({ architecture: 'qwen35', kv: { 'qwen35.nextn_predict_layers': buffer.length } });
  assert.equal(await readEmbeddedMtpLayersAsync('a.gguf', { fsImpl, parseHeader }), 8, 'the layer count of the parsed header');
  assert.equal(await readEmbeddedMtpLayersAsync('a.gguf', { fsImpl, parseHeader }), 8);
  assert.equal(reads.length, 1, 'an unchanged file is not read again');
  file.mtimeMs = 6;
  await readEmbeddedMtpLayersAsync('a.gguf', { fsImpl, parseHeader });
  assert.equal(reads.length, 2, 'a changed file is');
  assert.equal(await readEmbeddedMtpLayersAsync('missing.gguf', { fsImpl, parseHeader }), null);
  assert.equal(await readEmbeddedMtpLayersAsync('', { fsImpl, parseHeader }), null);
  assert.equal(await readEmbeddedMtpLayersAsync('b.gguf', { fsImpl, parseHeader: () => { throw new Error('truncated'); } }), null);
});
