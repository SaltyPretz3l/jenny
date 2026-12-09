'use strict';

const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  FLOOR_CONTEXT,
  fitToolPath,
  isOutOfMemoryLine,
  memoryDefaultArgs,
  parseFitOutput,
  planLaunchMemory,
} = require('../services/backend/llama-server-memory-fit');

const BINARY = path.join('G:', 'runtime', 'llama-server.exe');
const TOOL = path.join('G:', 'runtime', 'llama-fit-params.exe');
const MODEL = 'G:/models/qwen/model.gguf';
const PROJECTOR = 'G:/models/qwen/mmproj-F16.gguf';
const MIB = 1024 * 1024;

function makeFs(files = { [TOOL]: 1 }) {
  return {
    statSync(filePath) {
      if (!Object.prototype.hasOwnProperty.call(files, filePath)) {
        const error = new Error('ENOENT');
        error.code = 'ENOENT';
        throw error;
      }
      return { size: files[filePath], isFile: () => true };
    },
  };
}

function makeExec(stdout, error = null) {
  const calls = [];
  const execFileImpl = (file, args, options, callback) => {
    calls.push({ file, args, options });
    setImmediate(() => callback(error, stdout, ''));
  };
  return { calls, execFileImpl };
}

function plan(overrides = {}) {
  return planLaunchMemory({
    binaryPath: BINARY,
    modelPath: MODEL,
    requestedContext: 262_144,
    platform: 'win32',
    fsImpl: makeFs(),
    ...overrides,
  });
}

test('one slot and a q8_0 KV cache are the defaults unless the profile names them', () => {
  assert.deepEqual(memoryDefaultArgs([]), ['-np', '1', '-ctk', 'q8_0', '-ctv', 'q8_0']);
  assert.deepEqual(memoryDefaultArgs(['-ctk', 'f16', '--parallel', '2']), ['-ctv', 'q8_0']);
  assert.deepEqual(memoryDefaultArgs(['-np', '4', '--cache-type-k=q4_0', '--cache-type-v', 'q4_0']), []);
  assert.deepEqual(memoryDefaultArgs(null), ['-np', '1', '-ctk', 'q8_0', '-ctv', 'q8_0']);
});

test('the fit tool is the build sibling of the server binary', () => {
  assert.equal(fitToolPath(BINARY, { platform: 'win32', fsImpl: makeFs() }), TOOL);
  assert.equal(fitToolPath(BINARY, { platform: 'win32', fsImpl: makeFs({}) }), '');
  assert.equal(fitToolPath('', { platform: 'win32', fsImpl: makeFs() }), '');
});

test('parseFitOutput reads the last argument line', () => {
  assert.deepEqual(parseFitOutput('log noise\n-c 220928 -ngl -1\n'), { contextSize: 220_928, gpuLayers: -1, overrides: false });
  assert.deepEqual(parseFitOutput('-c 4096 -ngl 30 -ot blk.40=CPU\r\n'), { contextSize: 4096, gpuLayers: 30, overrides: true });
  assert.equal(parseFitOutput('no arguments here'), null);
  assert.equal(parseFitOutput(''), null);
});

test('a context that does not fit is capped where every layer stays on the GPU', async () => {
  const exec = makeExec('-c 194048 -ngl -1\n');
  const result = await plan({
    headroomMb: 2048,
    projectorPath: PROJECTOR,
    fsImpl: makeFs({ [TOOL]: 1, [PROJECTOR]: 885 * MIB }),
    profileExtraArgs: ['--flash-attn', 'on', '-ub', '1024', '--jinja'],
    execFileImpl: exec.execFileImpl,
  });

  assert.equal(result.reason, 'context_reduced');
  assert.equal(result.contextSize, 194_048);
  assert.equal(result.marginMb, 1024 + 2048 + 885);
  // The server counts the MTP draft itself: its margin leaves the headroom out.
  // Every layer fits, so placement is pinned and the server's fit cannot move
  // layers to the CPU (2026-11-12: it dropped 4 of 66 without the pin).
  assert.deepEqual(result.extraArgs, [
    '-np', '1', '-ctk', 'q8_0', '-ctv', 'q8_0', '-ngl', 'all', '--fit-target', '1909',
  ]);
  assert.equal(exec.calls[0].file, TOOL);
  assert.deepEqual(exec.calls[0].args, [
    '-m', MODEL, '-np', '1', '-ctk', 'q8_0', '-ctv', 'q8_0', '--flash-attn', 'on', '-ub', '1024',
    '--fit-target', '3957', '--fit-ctx', String(FLOOR_CONTEXT),
  ]);
  assert.equal(exec.calls[0].options.windowsHide, true);
  assert.equal(Object.hasOwn(exec.calls[0].options, 'signal'), false, 'no signal, no option');
});

test('a requested context inside the fit is kept', async () => {
  const exec = makeExec('-c 194048 -ngl -1\n');
  const result = await plan({ requestedContext: 65_536, execFileImpl: exec.execFileImpl });
  assert.equal(result.reason, 'fits');
  assert.equal(result.contextSize, 65_536);
  assert.equal(result.fittedContext, 194_048);
  assert.deepEqual(result.extraArgs, ['-np', '1', '-ctk', 'q8_0', '-ctv', 'q8_0', '-ngl', 'all', '--fit-target', '1024']);
});

test('the cap never drops below the floor context', async () => {
  const exec = makeExec('-c 8192 -ngl -1\n');
  const result = await plan({ requestedContext: 131_072, execFileImpl: exec.execFileImpl });
  assert.equal(result.contextSize, FLOOR_CONTEXT);
  const small = await plan({ requestedContext: 16_384, execFileImpl: makeExec('-c 8192 -ngl -1\n').execFileImpl });
  assert.equal(small.contextSize, 16_384, 'a request below the floor is the user\'s');
});

test('a model whose layers still spill reports spill at the fitted context', async () => {
  const exec = makeExec('-c 32768 -ngl 40\n');
  const result = await plan({ execFileImpl: exec.execFileImpl });
  assert.equal(result.reason, 'spill');
  assert.equal(result.contextSize, 32_768);
  assert.equal(result.gpuLayers, 40);
  // A spill leaves placement to the server's fit: no pin.
  assert.deepEqual(result.extraArgs, ['-np', '1', '-ctk', 'q8_0', '-ctv', 'q8_0', '--fit-target', '1024']);
  const overrides = await plan({ execFileImpl: makeExec('-c 32768 -ngl -1 -ot blk.40=CPU\n').execFileImpl });
  assert.equal(overrides.reason, 'spill');
  assert.equal(overrides.extraArgs.includes('-ngl'), false, 'tensor overrides are a spill too');
});

test('a profile that places layers or turns fit off owns placement', async () => {
  for (const profileExtraArgs of [['-ngl', '30'], ['--fit=off'], ['--fit', 'off'], ['-ot', 'exps=CPU']]) {
    const exec = makeExec('-c 1 -ngl -1');
    const result = await plan({ profileExtraArgs, execFileImpl: exec.execFileImpl });
    assert.equal(result.reason, 'profile_owns_placement');
    assert.equal(result.contextSize, 262_144);
    assert.equal(exec.calls.length, 0);
  }
});

test('every fit failure keeps the requested context and the KV defaults', async () => {
  const missing = await plan({ fsImpl: makeFs({}) });
  assert.equal(missing.reason, 'fit_tool_missing');
  assert.equal(missing.contextSize, 262_144);
  assert.deepEqual(missing.extraArgs, ['-np', '1', '-ctk', 'q8_0', '-ctv', 'q8_0']);

  const failed = await plan({ execFileImpl: makeExec('', new Error('timeout')).execFileImpl });
  assert.equal(failed.reason, 'fit_failed');
  assert.equal(failed.contextSize, 262_144);

  const unparsed = await plan({ execFileImpl: makeExec('error: unknown argument\n').execFileImpl });
  assert.equal(unparsed.reason, 'fit_unparsed');
  assert.equal(unparsed.contextSize, 262_144);
  assert.deepEqual(unparsed.extraArgs, ['-np', '1', '-ctk', 'q8_0', '-ctv', 'q8_0']);
});

test('an abort signal is handed to the fit tool', async () => {
  const exec = makeExec('-c 194048 -ngl -1\n');
  const controller = new AbortController();
  await plan({ execFileImpl: exec.execFileImpl, signal: controller.signal });
  assert.equal(exec.calls[0].options.signal, controller.signal);
});

test('isOutOfMemoryLine recognises allocation failures and nothing ordinary', () => {
  for (const line of [
    'E ggml_backend_cuda_buffer_type_alloc_buffer: allocating 512 MiB on device 0: cudaMalloc failed: out of memory',
    'E llama_model_load: error loading model: unable to allocate CUDA0 buffer',
    'E llama_init_from_model: failed to initialize the context: failed to allocate buffer for kv cache',
    'E graph_reserve: failed to allocate compute buffers',
    'CUDA error: out of memory',
    'vk::Device::allocateMemory: ErrorOutOfDeviceMemory',
  ]) {
    assert.equal(isOutOfMemoryLine(line), true, line);
  }
  for (const line of [
    '',
    null,
    'I load_tensors: offloaded 66/66 layers to GPU',
    'I llama_kv_cache: CUDA0 KV buffer size = 4096.00 MiB',
    "E gguf_init_from_reader: tensor 'output.weight' has invalid ggml type 142",
  ]) {
    assert.equal(isOutOfMemoryLine(line), false, String(line));
  }
});
