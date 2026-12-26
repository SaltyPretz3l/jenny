'use strict';

// A llama-server build that cannot read the model file exits during load and
// says why only on stderr. The launch names that failure, and whose build it
// was, instead of the bare child_exited_before_ready.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { startLlamaServer } = require('../services/llama-server-lifecycle');
const {
  FakeChildProcess, closeServer, getClosedPort, startReadyFakeServer,
} = require('./helpers/llama-server-lifecycle-fixtures');
const { cleanupTrackedResources, trackDirectory } = require('./helpers/resource-cleanup');
const { windowsOnly } = require('./helpers/platform-skips');

test.afterEach(async () => {
  await cleanupTrackedResources();
});

// Captured from bundled b10749 loading the Bonsai 2 PQ2_0 file on 2026-09-18.
const TYPE_142 = "E gguf_init_from_reader: tensor 'output.weight' has invalid ggml type 142. should be in [0, 43)";
// The form both local builds print (b10749's and the fork's llama.dll carry no
// "error loading model architecture: " wrapper).
const ARCH = "E llama_model_load: error loading model: unknown model architecture: 'qwen35'";
const LOAD_EXIT = 'E srv  llama_server: exiting due to model loading error';

async function launch({
  stderr = [],
  stdout = [],
  late = [],
  endStderr = true,
  spawnError = null,
  runtimeSource = 'bundled',
  runtimeLabel = 'bundled',
  binaryPath: binaryPathOverride = '',
  projectorPath: projectorName = '',
} = {}) {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-llama-load-failure-'));
  trackDirectory(userDataPath);
  const child = new FakeChildProcess(45000);
  const logs = [];
  const binaryPath = binaryPathOverride
    || path.join(userDataPath, 'llama-prism-b10683-cuda13.3', 'llama-server.exe');
  // A line may be a function of the build's folder, for output that names it.
  const text = (line) => (typeof line === 'function' ? line(path.dirname(binaryPath)) : line);
  const startedAt = Date.now();
  const error = await startLlamaServer({
    modelTag: 'ternary-bonsai-2-27b-pq2_0',
    binaryPath,
    runtimeLabel,
    runtimeSource,
    modelPath: path.join(userDataPath, 'Ternary-Bonsai-2-27B-PQ2_0.gguf'),
    projectorPath: projectorName ? path.join(userDataPath, projectorName) : '',
    userDataPath,
    port: await getClosedPort(),
    readinessTimeoutMs: 5000,
    readinessPollIntervalMs: 1,
    platform: 'win32',
    spawnImpl: () => {
      setImmediate(() => {
        if (spawnError) {
          child.emit('error', spawnError);
          return;
        }
        for (const line of stdout) child.stdout.emit('data', `${text(line)}\n`);
        for (const line of stderr) child.stderr.emit('data', `${text(line)}\n`);
        child.emit('exit', 1, null);
        // Lines still in the pipe when the exit is noticed arrive afterwards.
        setTimeout(() => {
          for (const line of late) child.stderr.emit('data', `${text(line)}\n`);
          if (endStderr) child.stderr.emit('end');
        }, 60);
      });
      return child;
    },
    spawnSyncImpl: () => ({ status: 0 }),
    isProcessAliveImpl: () => false,
    logger: (level, event, details) => logs.push({ level, event, details }),
  }).then(() => null, (rejection) => rejection);
  return { error, logs, binaryPath, elapsedMs: Date.now() - startedAt };
}

const unsupportedLogs = (logs) => logs.filter((entry) => entry.event === 'llama.server.model_unsupported');

test('the bundled build failing on a quant type it lacks is named as the bundled build', async () => {
  const { error, logs, binaryPath } = await launch({ stderr: [TYPE_142, LOAD_EXIT] });
  assert.equal(error?.message, 'llama_server_model_unsupported:bundled');
  assert.deepEqual(unsupportedLogs(logs).map((entry) => [entry.level, entry.details]),
    [['WARN', { runtime: 'bundled' }]]);
  // The folder name, not the path: JSON doubles a win32 path's backslashes.
  assert.equal(JSON.stringify(unsupportedLogs(logs)).includes(path.basename(path.dirname(binaryPath))), false);
});

test('an argument the build does not know is named, and is not a temporary failure', async () => {
  const { error } = await launch({ stderr: ['error: invalid argument: --jenny-no-such-flag'] });
  assert.equal(error.message, 'llama_server_bad_argument:--jenny-no-such-flag');
  const { llamaServerFailureText } = require('../renderer/shell/renderer-model-library-format-utils');
  assert.match(llamaServerFailureText(error.message, 'm'), /does not know --jenny-no-such-flag\. Change Extra arguments in Tune\.$/);
});

test('a saved or env build failing the same way is named as a custom build', async () => {
  const saved = await launch({ stderr: [TYPE_142], runtimeSource: 'saved', runtimeLabel: 'build 10683' });
  assert.equal(saved.error?.message, 'llama_server_model_unsupported:custom');
  assert.deepEqual(unsupportedLogs(saved.logs)[0].details, { runtime: 'build 10683' });
  const env = await launch({ stderr: [TYPE_142], runtimeSource: 'env', runtimeLabel: 'env' });
  assert.equal(env.error?.message, 'llama_server_model_unsupported:custom');
});

// Qwen4 on b12098 (2026-12-04): the build's library carried the architecture's name, so the
// name check said yes; the load stopped at the tokenizer it predates.
test('a tokenizer the build predates is the same failure', async () => {
  const line = "0.00.909.902 E llama_model_load: error loading model: error loading model vocabulary: unknown pre-tokenizer type: 'qwen4'";
  const { error } = await launch({ stderr: [line, LOAD_EXIT] });
  assert.equal(error?.message, 'llama_server_model_unsupported:bundled');
  // The phrase inside a metadata value is not the loader's error.
  const quoted = await launch({ stderr: ["I llama_model_loader: - kv 2: general.name str = unknown pre-tokenizer type: 'x'"] });
  assert.notEqual(quoted.error?.message, 'llama_server_model_unsupported:bundled');
});

// Muse Glimmer 1.5 Uncensored on b10749 (2026-12-20): the weights loaded, then the build's Jinja parser
// refused the file's chat template (`is not sameas false`). A newer build reads it.
test('a chat template the build cannot parse is the same failure, with a chat_template tail', async () => {
  for (const line of [
    '0.21.105.220 E common_chat_templates_init: failed to initialize chat template',
    '0.21.106.144 E srv          init: init: chat template parsing error: parser: Parser Error: Expected %} (Got false)',
  ]) {
    const { error, logs } = await launch({ stderr: [line, LOAD_EXIT] });
    assert.equal(error?.message, 'llama_server_model_unsupported:bundled:chat_template', line);
    assert.deepEqual(unsupportedLogs(logs)[0].details, { runtime: 'bundled', part: 'chat_template' });
  }
  const saved = await launch({ stderr: ['E common_chat_templates_init: failed to initialize chat template'], runtimeSource: 'saved', runtimeLabel: 'build 10683' });
  assert.equal(saved.error?.message, 'llama_server_model_unsupported:custom:chat_template');
  // The hint lines alone are not the failure.
  const hint = await launch({ stderr: ['E srv init: init: please consider disabling jinja via --no-jinja', LOAD_EXIT] });
  assert.equal(hint.error?.message, 'child_exited_before_ready');
});

test('an unknown architecture is the same failure, with or without an upstream wrapper', async () => {
  for (const line of [
    ARCH,
    "E llama_model_load: error loading model: error loading model architecture: unknown model architecture: 'qwen35'",
  ]) {
    const { error } = await launch({ stderr: [line] });
    assert.equal(error?.message, 'llama_server_model_unsupported:bundled', line);
  }
});

test('llama.cpp\'s optional log prefix still classifies: no level letter, a timestamp, colours', async () => {
  const bare = TYPE_142.slice(2);
  for (const line of [
    bare,
    `0.00.041.713 ${TYPE_142}`,
    `\u001b[34m0.00.041.713\u001b[0m \u001b[31mE ${bare}\u001b[0m`,
    ARCH.slice(2),
    `\u001b[34m0.00.041.713\u001b[0m \u001b[31m${ARCH}\u001b[0m`,
  ]) {
    const { error } = await launch({ stderr: [line] });
    assert.equal(error?.message, 'llama_server_model_unsupported:bundled', JSON.stringify(line));
  }
});

test('a path or a metadata value that merely contains the phrase is not a load failure', async () => {
  const { error, logs } = await launch({
    stderr: [
      'I llama_model_loader: loaded meta data with 44 key-value pairs and 626 tensors from D:\\invalid ggml type 7\\gemma-4-12b.gguf',
      "I llama_model_loader: - kv   2: general.name str = unknown model architecture: 'x'",
      'E ggml_backend_cuda_buffer_type_alloc_buffer: allocating 512 MiB on device 0: cudaMalloc failed: out of memory',
      LOAD_EXIT,
    ],
  });
  assert.equal(error?.message, 'child_exited_before_ready');
  assert.equal(unsupportedLogs(logs).length, 0);
});

test('any other early exit keeps child_exited_before_ready', async () => {
  const { error, logs } = await launch({
    stderr: ['E llama_model_load: error loading model: failed to allocate CUDA0 buffer', LOAD_EXIT],
  });
  assert.equal(error?.message, 'child_exited_before_ready');
  assert.equal(unsupportedLogs(logs).length, 0);
});

// D5: a launch on a remembered memory plan retries live when the card could not hold it. The exit keeps its
// message (the Library and the logs read it); the flag is what the launch plan checks.
test('an out-of-memory exit is flagged and keeps child_exited_before_ready', async () => {
  for (const line of [
    'E ggml_backend_cuda_buffer_type_alloc_buffer: allocating 512 MiB on device 0: cudaMalloc failed: out of memory',
    'E llama_model_load: error loading model: unable to allocate CUDA0 buffer',
    'E llama_init_from_model: failed to initialize the context: failed to allocate buffer for kv cache',
    'E graph_reserve: failed to allocate compute buffers',
  ]) {
    const { error, logs } = await launch({ stderr: [line, LOAD_EXIT] });
    assert.equal(error?.message, 'child_exited_before_ready', line);
    assert.equal(error?.loadFailure, 'out_of_memory', line);
    assert.equal(unsupportedLogs(logs).length, 0);
  }
  const other = await launch({ stderr: [TYPE_142, LOAD_EXIT] });
  assert.equal(other.error?.loadFailure, undefined, 'an unsupported model is not an out-of-memory exit');
  const plain = await launch({ stderr: [LOAD_EXIT] });
  assert.equal(plain.error?.loadFailure, undefined);
});

// Row 262: Muse Glimmer 1.5 Uncensored Q5_K_M with its BF16 projector on bundled b10749 (2026-12-21,
// isolated Desktop profile). The memory estimate fails first and names no cause; the weights load; then
// clip_init names the projector type the build cannot read. Paths are the profile log's redaction.
const PROJECTOR = 'mmproj-Muse-Glimmer-1.5-30B-BF16.gguf';
const GLIMMER_STDERR = [
  '0.00.108.140 E mtmd_get_memory_usage: error: Failed to load CLIP model from [redacted:path]',
  '0.00.108.145 E srv    load_model: [mtmd] failed to get memory usage of mmproj',
  "0.01.203.219 W load: setting token '<|message|>' (200023) attribute to USER_DEFINED (16), old attributes: 8",
  '0.10.369.591 I cmn          init: llama threadpool init, n_threads = 24',
  "0.10.166.972 E clip_init: failed to load model '[redacted:path]': load_hparams: unknown projector type: muse-glimmer-1.5",
  '0.10.167.043 E mtmd_init_from_file: error: Failed to load CLIP model from [redacted:path]',
  "0.10.167.046 E srv    load_model: failed to load multimodal model, '[redacted:path]'",
  '0.10.167.050 I srv    operator(): operator(): cleaning up before exit...',
  '0.10.168.325 E srv  llama_server: exiting due to model loading error',
];

test('a projector type the build cannot read is its own unsupported-model failure', async () => {
  const { error, logs, binaryPath } = await launch({ stderr: GLIMMER_STDERR, projectorPath: PROJECTOR });
  assert.equal(error?.message, 'llama_server_model_unsupported:bundled:projector');
  assert.equal(error?.projectorType, 'muse-glimmer-1.5');
  assert.equal(error?.cleanupUnconfirmed, undefined);
  assert.equal(error?.loadFailure, undefined);
  assert.deepEqual(unsupportedLogs(logs).map((entry) => [entry.level, entry.details]),
    [['WARN', { runtime: 'bundled', part: 'projector', projectorType: 'muse-glimmer-1.5' }]]);
  assert.equal(JSON.stringify(unsupportedLogs(logs)).includes(path.basename(path.dirname(binaryPath))), false);
  const saved = await launch({ stderr: GLIMMER_STDERR, projectorPath: PROJECTOR, runtimeSource: 'saved', runtimeLabel: 'build 10683' });
  assert.equal(saved.error?.message, 'llama_server_model_unsupported:custom:projector');
  assert.deepEqual(unsupportedLogs(saved.logs)[0].details, { runtime: 'build 10683', part: 'projector', projectorType: 'muse-glimmer-1.5' });
  // A real path in the quoted file name, even one holding a quote, and colour codes still classify.
  const real = "\u001b[31m0.10.166.972 E clip_init: failed to load model 'G:\\models\\it's here\\mmproj.gguf': load_hparams: unknown projector type: muse-glimmer-1.5\u001b[0m";
  assert.equal((await launch({ stderr: [real], projectorPath: PROJECTOR })).error?.message, 'llama_server_model_unsupported:bundled:projector');
});

test('the projector line still counts when it arrives after the exit', async () => {
  const { error } = await launch({ stderr: GLIMMER_STDERR.slice(0, 4), late: GLIMMER_STDERR.slice(4), projectorPath: PROJECTOR });
  assert.equal(error?.message, 'llama_server_model_unsupported:bundled:projector');
});

test('without a projector, a generic CLIP failure, or a type it cannot bound, the projector cause is not claimed', async () => {
  const noProjector = await launch({ stderr: GLIMMER_STDERR });
  assert.equal(noProjector.error?.message, 'child_exited_before_ready');
  assert.equal(unsupportedLogs(noProjector.logs).length, 0);
  const generic = await launch({ stderr: [...GLIMMER_STDERR.slice(0, 4), ...GLIMMER_STDERR.slice(5)], projectorPath: PROJECTOR });
  assert.equal(generic.error?.message, 'child_exited_before_ready');
  // The phrase inside a metadata value is not the loader's error.
  const quoted = await launch({ stderr: ["I clip_model_loader: - kv 3: general.name str = clip_init: failed to load model 'x': load_hparams: unknown projector type: y", LOAD_EXIT], projectorPath: PROJECTOR });
  assert.equal(quoted.error?.message, 'child_exited_before_ready');
  // The cause stands; a type too long or oddly shaped never reaches the log or the error.
  const odd = await launch({ stderr: [`E clip_init: failed to load model 'x': load_hparams: unknown projector type: ${'q'.repeat(60)}`], projectorPath: PROJECTOR });
  assert.equal(odd.error?.message, 'llama_server_model_unsupported:bundled:projector');
  assert.equal(odd.error?.projectorType, undefined);
  assert.deepEqual(unsupportedLogs(odd.logs)[0].details, { runtime: 'bundled', part: 'projector' });
});

test('a first out-of-memory or architecture cause is kept over a later projector line', async () => {
  const projectorLine = GLIMMER_STDERR[4];
  const oom = await launch({ stderr: ['E graph_reserve: failed to allocate compute buffers', projectorLine], projectorPath: PROJECTOR });
  assert.equal(oom.error?.message, 'child_exited_before_ready');
  assert.equal(oom.error?.loadFailure, 'out_of_memory');
  const arch = await launch({ stderr: [ARCH, projectorLine], projectorPath: PROJECTOR });
  assert.equal(arch.error?.message, 'llama_server_model_unsupported:bundled');
});

test('stdout is not inspected', async () => {
  const { error } = await launch({ stdout: [TYPE_142] });
  assert.equal(error?.message, 'child_exited_before_ready');
});

test('only the first 2,000 stderr lines are inspected', async () => {
  const filler = (count) => Array.from({ length: count }, (_value, index) => `I load: line ${index}`);
  const inside = await launch({ stderr: [...filler(1999), TYPE_142] });
  assert.equal(inside.error?.message, 'llama_server_model_unsupported:bundled');
  const outside = await launch({ stderr: [...filler(2000), TYPE_142] });
  assert.equal(outside.error?.message, 'child_exited_before_ready');
});

test('a line that arrives after the exit, before stderr closes, still counts', async () => {
  const { error } = await launch({ late: [TYPE_142] });
  assert.equal(error?.message, 'llama_server_model_unsupported:bundled');
});

test('a stderr that never closes delays the error only briefly', async () => {
  const { error, elapsedMs } = await launch({ endStderr: false });
  assert.equal(error?.message, 'child_exited_before_ready');
  assert.ok(elapsedMs < 2000, `took ${elapsedMs} ms`);
});

test('the spawn log names the build by its label, never its path', async () => {
  const { logs, binaryPath } = await launch({ stderr: [TYPE_142], runtimeSource: 'saved', runtimeLabel: 'build 10683' });
  const spawn = logs.find((entry) => entry.event === 'llama.server.spawn');
  assert.equal(spawn?.details.runtime, 'build 10683');
  assert.equal('binary' in spawn.details, false);
  assert.equal(JSON.stringify(spawn.details).includes(path.basename(path.dirname(binaryPath))), false);
});

test('output lines name the build\'s folder by a token, in any case or separator, and still classify', async () => {
  const { error, logs } = await launch({
    stderr: [
      (folder) => `load_backend: loaded CUDA backend from ${folder}\\ggml-cuda.dll`,
      (folder) => `load_backend: loaded CPU backend from ${folder.replaceAll('\\', '/').toUpperCase()}/ggml-cpu.dll`,
      TYPE_142,
    ],
    runtimeSource: 'saved',
    runtimeLabel: 'build 10683',
  });
  assert.equal(error?.message, 'llama_server_model_unsupported:custom');
  assert.deepEqual(logs.filter((entry) => entry.event === 'llama.server.output').map((entry) => entry.details.line), [
    'load_backend: loaded CUDA backend from [llama-server folder]\\ggml-cuda.dll',
    'load_backend: loaded CPU backend from [llama-server folder]/ggml-cpu.dll',
    TYPE_142,
  ]);
});

test('a long run of separators in an output line is redacted in linear time', async () => {
  // A folder that starts with a separator (any posix build, the bundled one
  // included) once made every position of the run start a backtracking match.
  const { logs, elapsedMs } = await launch({
    binaryPath: '/opt/jenny/llama_server_extract/llama-server',
    stderr: ['/'.repeat(128 * 1024), 'loaded CPU backend from /opt/jenny/llama_server_extract/libggml-cpu.so'],
  });
  assert.ok(elapsedMs < 1000, `took ${elapsedMs} ms`);
  assert.equal(logs.filter((entry) => entry.event === 'llama.server.output').at(-1).details.line,
    'loaded CPU backend from [llama-server folder]/libggml-cpu.so');
});

test('an env build at the root of a network share is still redacted', { skip: windowsOnly('a UNC path is absolute only under the win32 path module') }, async () => {
  const { logs } = await launch({
    binaryPath: '\\\\nas\\John Smith\\llama-server.exe',
    runtimeSource: 'env',
    runtimeLabel: 'env',
    stderr: ['load_backend: loaded CPU backend from \\\\nas\\John Smith\\ggml-cpu.dll'],
  });
  assert.deepEqual(logs.filter((entry) => entry.event === 'llama.server.output').map((entry) => entry.details.line),
    ['load_backend: loaded CPU backend from [llama-server folder]\\ggml-cpu.dll']);
});

test('a spawn error is logged by its code, never by its message', async () => {
  const withCode = Object.assign(new Error('spawn G:/Jane Doe/llama-b10683/llama-server.exe ENOENT'), { code: 'ENOENT' });
  const coded = await launch({ spawnError: withCode });
  assert.deepEqual(coded.logs.find((entry) => entry.event === 'llama.server.spawn_error')?.details, { code: 'ENOENT' });
  const bare = await launch({ spawnError: new Error('spawn G:/Jane Doe/llama-b10683/llama-server.exe failed') });
  assert.deepEqual(bare.logs.find((entry) => entry.event === 'llama.server.spawn_error')?.details, { code: 'spawn_failed' });
});

// A failed readiness whose force kill cannot be verified leaves a live child and
// a retained PID record: the thrown error says so, so the manager never reports
// a clean stop.
async function failReadiness({ alive, mode }) {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-llama-cleanup-'));
  trackDirectory(userDataPath);
  const child = new FakeChildProcess(45001);
  const controller = new AbortController();
  return startLlamaServer({
    modelTag: 'gemma4:12b',
    binaryPath: path.join(userDataPath, 'llama-server.exe'),
    modelPath: path.join(userDataPath, 'model.gguf'),
    projectorPath: '',
    userDataPath,
    port: await getClosedPort(),
    readinessTimeoutMs: mode === 'timeout' ? 60 : 5000,
    readinessPollIntervalMs: 1,
    abortSignal: controller.signal,
    platform: 'win32',
    spawnImpl: () => {
      if (mode === 'abort') setImmediate(() => controller.abort());
      return child;
    },
    spawnSyncImpl: () => {
      // A confirmed tree kill ends the child, and its exit event follows.
      if (!alive) setImmediate(() => child.emit('exit', 1, null));
      return { status: 0 };
    },
    isProcessAliveImpl: () => alive,
    logger: () => {},
  }).then(() => null, (rejection) => rejection);
}

test('a readiness failure with an unverified kill marks the error cleanupUnconfirmed', async () => {
  const error = await failReadiness({ alive: true, mode: 'abort' });
  assert.equal(error?.message, 'readiness_aborted');
  assert.equal(error.cleanupUnconfirmed, true);
});

test('a readiness timeout with an unverified kill marks the error cleanupUnconfirmed', async () => {
  const error = await failReadiness({ alive: true, mode: 'timeout' });
  assert.equal(error?.message, 'llama_server_readiness_timeout');
  assert.equal(error.cleanupUnconfirmed, true);
});

test('a confirmed kill leaves the readiness errors unmarked', async () => {
  for (const mode of ['abort', 'timeout']) {
    const error = await failReadiness({ alive: false, mode });
    assert.ok(error instanceof Error);
    assert.equal('cleanupUnconfirmed' in error, false, mode);
  }
});

test('a repeated stop after an unconfirmed one kills again; after a confirmed one it kills nothing', async () => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-llama-stop-repeat-'));
  trackDirectory(userDataPath);
  const logs = [];
  const child = new FakeChildProcess(45002);
  const { handle, server } = await startReadyFakeServer({ userDataPath, child, logs });
  const unconfirmedKills = () => logs.filter((entry) => entry.event === 'llama.server.force_kill_unconfirmed').length;
  try {
    assert.deepEqual(await handle.stop({ timeoutMs: 1 }), { confirmed: false });
    assert.equal(unconfirmedKills(), 1);
    assert.deepEqual(await handle.stop({ timeoutMs: 1 }), { confirmed: false });
    assert.equal(unconfirmedKills(), 2, 'the repeat ran the force kill again');

    child.emit('exit', 1, null);
    assert.deepEqual(await handle.stop({ timeoutMs: 1 }), { confirmed: true });
    assert.deepEqual(await handle.stop({ timeoutMs: 1 }), { confirmed: true });
    assert.equal(unconfirmedKills(), 2, 'a confirmed stop is never repeated');
  } finally {
    await closeServer(server);
  }
});

test('a force kill whose exit event never arrives marks the failed launch cleanupUnconfirmed only if the pid is alive again', async () => {
  // The kill verifies (first probe reads gone); the 5 s wait then times out and the re-probe decides.
  for (const aliveAgain of [true, false]) {
    const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-llama-lost-event-'));
    trackDirectory(userDataPath);
    const logs = [];
    let probes = 0;
    const error = await startLlamaServer({
      modelTag: 'gemma4:12b',
      binaryPath: path.join(userDataPath, 'llama-server.exe'),
      modelPath: path.join(userDataPath, 'model.gguf'),
      projectorPath: '',
      userDataPath,
      port: await getClosedPort(),
      readinessTimeoutMs: 20,
      readinessPollIntervalMs: 1,
      platform: 'win32',
      spawnImpl: () => new FakeChildProcess(45003),
      spawnSyncImpl: () => ({ status: 0 }),
      isProcessAliveImpl: () => { probes += 1; return aliveAgain && probes > 1; },
      logger: (level, event, details) => logs.push({ event, details }),
    }).then(() => null, (rejection) => rejection);
    assert.equal(error?.message, 'llama_server_readiness_timeout');
    assert.equal(error.cleanupUnconfirmed === true, aliveAgain);
    assert.equal(
      logs.some((entry) => entry.event === 'llama.server.exit_event_missing' && entry.details.pid === 45003),
      !aliveAgain,
    );
  }
});
