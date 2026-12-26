'use strict';

/* services/backend/llama-server-memory-fit.js - the GPU memory plan for one
 * managed llama-server launch.
 *
 * llama.cpp's built-in `--fit` adjusts only the arguments a caller left unset:
 * an explicit `-c` is never shrunk, so a context that does not fit spills model
 * layers to the CPU instead (2026-11-04: Qwen3.8-27B Q6_K at 256K with an f16
 * KV cache held 35 GB of system RAM and decoded on the CPU). Before the spawn:
 *  - the KV cache defaults to q8_0 (half of f16, near-lossless) and the slot
 *    count to 1, unless the profile names them;
 *  - the build's own `llama-fit-params` reports the largest context that keeps
 *    every layer on the GPU with the acceleration and projector headroom free,
 *    and the requested context is capped there (never below FLOOR_CONTEXT);
 *  - the server gets `--fit-target` without the acceleration headroom: its
 *    own fit already counts the MTP draft context (`llama-fit-params` rejects
 *    the speculative flags, so only the dry run needs the estimate). Charging
 *    it twice moved 8 of 66 Qwen3.8 layers back to the CPU;
 *  - when the dry run puts every layer on the GPU, the server also gets
 *    `-ngl all`, so its own fit has no placement left to second-guess. Its
 *    draft estimate is more cautious than the real use: 2026-11-12 with a
 *    projector beside Qwen3.8-27B UD-Q6_K at 154K it asked for 3041 MiB free,
 *    dropped 4 of 66 layers to the CPU and decoded 62 tok/s on ~20 CPU cores;
 *    pinned, the same launch used 30.9 of 32.6 GB and decoded 119 tok/s. A
 *    spill keeps the server's fit, which then picks the partial placement;
 *  - a draft model the profile names itself is reserved here too
 *    (profileDraftMb): the dry run cannot see one either.
 * A profile that places layers or turns `--fit` off owns placement. Every
 * failure keeps the requested context: the plan never blocks a launch.
 */

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const KV_CACHE_TYPE = 'q8_0';
const KV_CACHE_TYPES = Object.freeze(['f16', 'q8_0', 'q4_0']);
const SLOT_OPTIONS = Object.freeze([1, 2, 4]);
// llama.cpp's own default --fit-target margin per device.
const BASE_MARGIN_MB = 1024;
// Multi-slot launches allocate unified KV / parallel batch compute buffers and
// (when a vision projector is attached) vision encoder runtime buffers that
// `llama-fit-params` does not measure. Leaving real VRAM headroom prevents
// Windows WDDM shared-memory paging (PCIe crawl) when `-c` hits `fittedContext`.
const MULTI_SLOT_BASE_MARGIN_MB = 1536;
const MULTI_SLOT_EXTRA_SLOT_MARGIN_MB = 512;
const MULTI_SLOT_PROJECTOR_RUNTIME_MB = 512;
// Jenny's system prompt with its tool schemas runs ~20K tokens; a cap below
// this would trade a slow chat for a broken one.
const FLOOR_CONTEXT = 32768;
const FIT_TIMEOUT_MS = 30000;
// What a draft model holds beyond its file. Measured 2026-12-22 on the RTX 5090 with a 1797 MiB DFlash drafter:
// 574 MiB at 32K context and 303 MiB at 256K.
const DRAFT_CONTEXT_MB = 1024;
const MIB = 1024 * 1024;

// Profile flags that decide layer placement: the user owns the fit.
const PLACEMENT_FLAGS = new Set([
  '-ngl', '--gpu-layers', '--n-gpu-layers', '-ot', '--override-tensor',
  '-ts', '--tensor-split', '-sm', '--split-mode', '-mg', '--main-gpu',
  '-dev', '--device', '-cmoe', '--cpu-moe', '-ncmoe', '--n-cpu-moe',
  '-fit', '--fit', '-fitt', '--fit-target', '-fitc', '--fit-ctx',
]);
// Profile flags (with their value) that change the estimate; the dry run sees
// them so it measures the launch that will actually run.
const ESTIMATE_FLAGS = new Set([
  '-ctk', '--cache-type-k', '-ctv', '--cache-type-v', '-fa', '--flash-attn',
  '-np', '--parallel', '-b', '--batch-size', '-ub', '--ubatch-size',
]);

// What llama.cpp prints when the card cannot hold the plan before the build
// exits (CUDA, Vulkan and the generic buffer-allocation failures). The lifecycle
// labels such a startup `out_of_memory`; a launch on a remembered plan then
// drops that plan and retries live (services/main/llama-server-launch-plan.js).
const OUT_OF_MEMORY_LINE_PATTERNS = [
  /cudaMalloc failed: out of memory/i,
  /CUDA error: out of memory/i,
  /ErrorOutOfDeviceMemory/,
  /(?:failed|unable) to allocate (?:\w+ )?buffers?/i,
];

function isOutOfMemoryLine(line) {
  const text = String(line || '');
  return OUT_OF_MEMORY_LINE_PATTERNS.some((pattern) => pattern.test(text));
}

// llama-server reads '_' in an option name as '-'.
function flagName(arg) {
  return String(arg).split('=', 1)[0].replace(/_/g, '-');
}

function isFlagToken(token) {
  return /^--?[a-z]/i.test(String(token));
}

function scanProfile(extraArgs) {
  const list = Array.isArray(extraArgs) ? extraArgs.map((arg) => String(arg)) : [];
  const names = new Set(list.map(flagName));
  const estimate = [];
  for (let index = 0; index < list.length; index += 1) {
    const arg = list[index];
    if (!ESTIMATE_FLAGS.has(flagName(arg))) {
      continue;
    }
    estimate.push(arg);
    const next = list[index + 1];
    if (!arg.includes('=') && next !== undefined && !isFlagToken(next)) {
      estimate.push(next);
      index += 1;
    }
  }
  return { names, estimate };
}

// True when the launch options place layers themselves, so no memory plan runs.
function ownsPlacement(extraArgs) {
  return [...scanProfile(extraArgs).names].some((name) => PLACEMENT_FLAGS.has(name));
}

function resolveKvCacheType(kvCacheType) {
  const normalized = String(kvCacheType || '').trim().toLowerCase();
  return KV_CACHE_TYPES.includes(normalized) ? normalized : KV_CACHE_TYPE;
}

// The value of an option in either form llama-server reads (`--name value`, `--name=value`); the last one wins.
function argValue(list, names) {
  let value = '';
  list.forEach((arg, index) => {
    if (!names.includes(flagName(arg))) return;
    value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : String(list[index + 1] ?? '');
  });
  return value;
}

// `binaryPath`: llama-server runs in its own folder, so it reads a relative path from there. A caller that does not know
// which llama-server will run leaves a relative one out: '' (JB-357).
function draftModelPath(args, binaryPath = '') {
  const list = Array.isArray(args) ? args.map(String) : [];
  const named = argValue(list, ['-md', '--model-draft', '--spec-draft-model']);
  if (!named || path.isAbsolute(named)) return named;
  return binaryPath ? path.resolve(path.dirname(binaryPath), named) : '';
}

function draftOffGpu(list) {
  return argValue(list, ['-ngld', '--spec-draft-ngl', '--gpu-layers-draft', '--n-gpu-layers-draft']) === '0'
    || argValue(list, ['-devd', '--spec-draft-device', '--device-draft']) === 'none';
}

// The draft model file the launch puts on the GPU, or '' when it names none or keeps it off the card.
function gpuDraftModelPath(args, binaryPath = '') {
  const list = Array.isArray(args) ? args.map(String) : [];
  return draftOffGpu(list) ? '' : draftModelPath(list, binaryPath);
}

// The GPU memory the drafting named in `args` needs: its model file plus its context, or 0 when they draft without
// a model (ngram) or keep the draft model off the GPU.
function profileDraftMb(args, fsImpl = fs, binaryPath = '') {
  const list = Array.isArray(args) ? args.map(String) : [];
  if (!/draft/.test(argValue(list, ['--spec-type'])) || draftOffGpu(list)) return 0;
  return fileMb(draftModelPath(list, binaryPath), fsImpl) + DRAFT_CONTEXT_MB;
}

function readParallelArg(extraArgs) {
  const list = Array.isArray(extraArgs) ? extraArgs.map((arg) => String(arg)) : [];
  let found = null;
  for (let index = 0; index < list.length; index += 1) {
    const arg = list[index];
    const name = flagName(arg);
    if (name !== '-np' && name !== '--parallel') continue;
    let raw = '';
    if (arg.includes('=')) {
      raw = arg.slice(arg.indexOf('=') + 1);
    } else if (index + 1 < list.length && !isFlagToken(list[index + 1])) {
      raw = list[index + 1];
      index += 1;
    }
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 16) found = parsed;
  }
  return found;
}

function resolveSlotCount(slots, profileExtraArgs = []) {
  const fromArgs = readParallelArg(profileExtraArgs);
  if (fromArgs !== null) return fromArgs;
  const parsed = Number(slots);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 4 ? parsed : 1;
}

function memoryDefaultArgs(profileExtraArgs, { slots = 1, kvCacheType = KV_CACHE_TYPE } = {}) {
  const { names } = scanProfile(profileExtraArgs);
  const resolvedSlots = resolveSlotCount(slots);
  const resolvedKv = resolveKvCacheType(kvCacheType);
  const args = [];
  // One slot by default: llama.cpp's auto (4 slots) gives a hybrid model four
  // recurrent states that the dry run would otherwise not see. Users who raise
  // Chats at once get -np <slots> explicitly.
  if (!names.has('-np') && !names.has('--parallel')) {
    args.push('-np', String(resolvedSlots));
  }
  if (!names.has('-ctk') && !names.has('--cache-type-k')) {
    args.push('-ctk', resolvedKv);
  }
  if (!names.has('-ctv') && !names.has('--cache-type-v')) {
    args.push('-ctv', resolvedKv);
  }
  return args;
}

function fitToolPath(binaryPath, { platform = process.platform, fsImpl = fs } = {}) {
  if (!binaryPath) {
    return '';
  }
  const candidate = path.join(
    path.dirname(binaryPath),
    platform === 'win32' ? 'llama-fit-params.exe' : 'llama-fit-params'
  );
  try {
    return fsImpl.statSync(candidate).isFile() ? candidate : '';
  } catch (_error) {
    return '';
  }
}

function fileMb(filePath, fsImpl) {
  if (!filePath) {
    return 0;
  }
  try {
    return Math.ceil(fsImpl.statSync(filePath).size / MIB);
  } catch (_error) {
    return 0;
  }
}

// The tool prints the fitted CLI arguments as its last stdout line, e.g.
// `-c 220928 -ngl -1` (-1: every layer on the GPU).
function parseFitOutput(stdout) {
  const lines = String(stdout || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = ` ${lines[index]} `;
    const context = /\s-c\s+(\d+)\s/.exec(line);
    const layers = /\s-ngl\s+(-?\d+)\s/.exec(line);
    if (context || layers) {
      return {
        contextSize: context ? Number(context[1]) : null,
        gpuLayers: layers ? Number(layers[1]) : null,
        overrides: /\s-ot\s/.test(line),
      };
    }
  }
  return null;
}

function runFitTool(execFileImpl, tool, args, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    const options = { timeout: timeoutMs, windowsHide: true, maxBuffer: MIB, ...(signal ? { signal } : {}) };
    execFileImpl(tool, args, options, (error, stdout) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(String(stdout || ''));
    });
  });
}

async function planLaunchMemory({
  binaryPath = '',
  modelPath = '',
  projectorPath = '',
  requestedContext,
  slots = 1,
  kvCacheType = KV_CACHE_TYPE,
  skipFitCap = false,
  profileExtraArgs = [],
  headroomMb = 0,
  platform = process.platform,
  fsImpl = fs,
  execFileImpl = execFile,
  timeoutMs = FIT_TIMEOUT_MS,
  // A stop during the dry run kills the tool instead of waiting it out.
  signal = null,
} = {}) {
  const effectiveSlots = resolveSlotCount(slots, profileExtraArgs);
  const effectiveKv = resolveKvCacheType(kvCacheType);
  // requestedContext is per-chat context; llama-server's -c is shared across all slots.
  const totalRequestedContext = Number.isInteger(requestedContext) && requestedContext > 0
    ? requestedContext * effectiveSlots
    : requestedContext;
  const floorContext = FLOOR_CONTEXT * effectiveSlots;
  const defaults = memoryDefaultArgs(profileExtraArgs, { slots: effectiveSlots, kvCacheType: effectiveKv });
  const keep = (reason, extra = {}) => ({
    contextSize: totalRequestedContext,
    extraArgs: defaults,
    reason,
    fittedContext: null,
    gpuLayers: null,
    marginMb: null,
    ...extra,
  });
  try {
    const { estimate } = scanProfile(profileExtraArgs);
    if (ownsPlacement(profileExtraArgs)) {
      return keep('profile_owns_placement');
    }
    const tool = fitToolPath(binaryPath, { platform, fsImpl });
    if (!tool || !modelPath) {
      return keep('fit_tool_missing');
    }
    const headroom = Number.isFinite(headroomMb) && headroomMb > 0 ? Math.ceil(headroomMb) : 0;
    const projMb = fileMb(projectorPath, fsImpl);
    const draftMb = profileDraftMb(profileExtraArgs, fsImpl, binaryPath);
    // The server's own fit counts a draft model, except a DFlash one: it cannot measure that ("fitting without it").
    const unmeasuredDraftMb = /dflash/.test(argValue(profileExtraArgs.map(String), ['--spec-type'])) ? draftMb : 0;
    const multiSlotMarginMb = effectiveSlots > 1
      ? MULTI_SLOT_BASE_MARGIN_MB
        + Math.max(0, effectiveSlots - 2) * MULTI_SLOT_EXTRA_SLOT_MARGIN_MB
        + (projMb > 0 ? MULTI_SLOT_PROJECTOR_RUNTIME_MB : 0)
      : 0;
    const baseMarginMb = BASE_MARGIN_MB + projMb + multiSlotMarginMb;
    const serverMarginMb = baseMarginMb + unmeasuredDraftMb;
    const marginMb = baseMarginMb + draftMb + headroom;
    const stdout = await runFitTool(execFileImpl, tool, [
      '-m', modelPath, ...defaults, ...estimate,
      '--fit-target', String(marginMb), '--fit-ctx', String(floorContext),
    ], timeoutMs, signal);
    const fitted = parseFitOutput(stdout);
    if (!fitted) {
      return keep('fit_unparsed', { marginMb });
    }
    const allOnGpu = fitted.gpuLayers === -1 && !fitted.overrides;
    const cap = Number.isInteger(fitted.contextSize) && fitted.contextSize > 0
      ? Math.max(fitted.contextSize, floorContext)
      : totalRequestedContext;
    const customOverride = skipFitCap === true && (!allOnGpu || totalRequestedContext > cap);
    const contextSize = skipFitCap === true
      ? totalRequestedContext
      : Math.min(totalRequestedContext, cap);
    const pinAllGpu = allOnGpu && (!skipFitCap || totalRequestedContext <= cap);
    let reason = 'fits';
    if (customOverride) {
      reason = 'custom_override';
    } else if (!allOnGpu) {
      reason = 'spill';
    } else if (contextSize < totalRequestedContext) {
      reason = 'context_reduced';
    }
    return {
      contextSize,
      extraArgs: [
        ...defaults,
        ...(pinAllGpu ? ['-ngl', 'all'] : []),
        '--fit-target', String(serverMarginMb),
      ],
      reason,
      fittedContext: fitted.contextSize,
      gpuLayers: fitted.gpuLayers,
      marginMb,
    };
  } catch (_error) {
    return keep('fit_failed');
  }
}

module.exports = {
  BASE_MARGIN_MB,
  FLOOR_CONTEXT,
  KV_CACHE_TYPE,
  KV_CACHE_TYPES,
  MULTI_SLOT_BASE_MARGIN_MB,
  MULTI_SLOT_EXTRA_SLOT_MARGIN_MB,
  MULTI_SLOT_PROJECTOR_RUNTIME_MB,
  SLOT_OPTIONS,
  draftModelPath,
  fitToolPath,
  gpuDraftModelPath,
  isOutOfMemoryLine,
  memoryDefaultArgs,
  ownsPlacement,
  parseFitOutput,
  planLaunchMemory,
  profileDraftMb,
  resolveKvCacheType,
  resolveSlotCount,
};
