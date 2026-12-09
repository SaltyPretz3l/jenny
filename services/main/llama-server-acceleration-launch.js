'use strict';

const fs = require('fs');
const path = require('path');

const {
  DEFAULT_MANAGED_SHELL_MODEL,
} = require('../backend/backend-config');
const {
  loadAccelerationCatalog,
  resolveAccelerationArgs,
} = require('../backend/llama-server-acceleration');
const { probeCapabilitiesAsync } = require('../backend/llama-server-capabilities');
const { resolveGgufPath } = require('../llama-server-lifecycle');
const { parseGgufHeaderBuffer, readGgufHeader } = require('../gguf-header');

function offResult(reason) {
  return {
    mode: 'off',
    extraArgs: [],
    vramHeadroomMb: 0,
    reason,
    drafter: '',
  };
}

const MTP_HEADER_MAX_BYTES = 32 * 1024 * 1024;
const MTP_LAYER_CACHE_MAX = 16;
// path -> { size, mtimeMs, layers }: an unchanged model file is not reread on the next launch.
const mtpLayerCache = new Map();

function layersFromHeader({ architecture, kv }) {
  const layers = architecture ? kv[`${architecture}.nextn_predict_layers`] : undefined;
  return Number.isInteger(layers) && layers >= 0 ? layers : 0;
}

// `<arch>.nextn_predict_layers` of the model GGUF: 0 when the header has no
// such key, null when the header cannot be read (the resolver then keeps its
// pre-header behavior). The tokenizer arrays sit in the header, so the read
// budget is larger than the architecture-only probe's (Qwen3.8 needs ~10 MB;
// ~40 ms). Synchronous: the Model library's embedded-MTP cache calls this one.
function readEmbeddedMtpLayers(modelPath, { readHeader = readGgufHeader } = {}) {
  if (!modelPath) {
    return null;
  }
  try {
    return layersFromHeader(readHeader(modelPath, { maxBytes: MTP_HEADER_MAX_BYTES }));
  } catch (_error) {
    return null;
  }
}

// The launch's own read: the same header off the main thread, kept per file by size and mtime.
async function readEmbeddedMtpLayersAsync(modelPath, { fsImpl = fs.promises, parseHeader = parseGgufHeaderBuffer } = {}) {
  if (!modelPath) {
    return null;
  }
  let handle = null;
  try {
    handle = await fsImpl.open(modelPath, 'r');
    const { size, mtimeMs } = await handle.stat();
    const known = mtpLayerCache.get(modelPath);
    if (known && known.size === size && known.mtimeMs === mtimeMs) {
      return known.layers;
    }
    const buffer = Buffer.alloc(Math.min(size, MTP_HEADER_MAX_BYTES));
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const layers = layersFromHeader(parseHeader(buffer.subarray(0, offset)));
    mtpLayerCache.delete(modelPath);
    mtpLayerCache.set(modelPath, { size, mtimeMs, layers });
    while (mtpLayerCache.size > MTP_LAYER_CACHE_MAX) mtpLayerCache.delete(mtpLayerCache.keys().next().value);
    return layers;
  } catch (_error) {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function normalizeResult(result) {
  return {
    mode: ['off', 'mtp', 'ngram'].includes(result && result.mode) ? result.mode : 'off',
    extraArgs: Array.isArray(result && result.extraArgs) ? result.extraArgs : [],
    vramHeadroomMb: Number.isFinite(result && result.vramHeadroomMb)
      ? result.vramHeadroomMb
      : 0,
    reason: String(result && result.reason || 'resolve_error'),
    drafter: String(result && result.drafter || ''),
  };
}

// Async: the build probe (two child processes the first time) and the header read stay off the main thread.
async function resolveLaunchAcceleration({
  settings = {},
  // The executable this launch spawns, resolved once by the manager
  // (llama-server-runtime.js), so the probe and the spawn can never disagree.
  // Empty means none was found: the probe fails and acceleration stays off.
  binaryPath = '',
  profile = null,
  // The model's own saved launch options (row 205 S5b), after the profile's.
  modelExtraArgs = [],
  featureFlags = {},
  shellAcceleration = null,
  repoRoot = process.cwd(),
  userDataPath = '',
  probeCapabilitiesImpl = probeCapabilitiesAsync,
  loadAccelerationCatalogImpl = loadAccelerationCatalog,
  resolveAccelerationArgsImpl = resolveAccelerationArgs,
  resolveGgufPathImpl = resolveGgufPath,
  readEmbeddedMtpLayersImpl = readEmbeddedMtpLayersAsync,
  fsImpl = fs,
} = {}) {
  try {
    if (featureFlags.llama_server_acceleration !== true) {
      return offResult('flag_off');
    }
    const requested = profile && profile.acceleration
      ? profile.acceleration
      : (shellAcceleration || { mode: 'off' });
    if (requested.mode === 'off') {
      return offResult('disabled');
    }

    const modelTag = profile ? profile.modelTag : DEFAULT_MANAGED_SHELL_MODEL;
    // Started first, awaited with the header read below: the build probe is the slow part.
    const probing = Promise.resolve(probeCapabilitiesImpl({ binaryPath }));
    probing.catch(() => {}); // a throw in the lines below must not leave this rejection unhandled
    const loadedCatalog = loadAccelerationCatalogImpl({ repoRoot });
    const catalog = loadedCatalog && !loadedCatalog.error ? loadedCatalog.catalog : null;
    const resolvedModel = settings.modelPathOverride
      ? { path: settings.modelPathOverride }
      : resolveGgufPathImpl({ modelTag, userDataPath, repoRoot });
    const modelDir = resolvedModel && resolvedModel.path
      ? path.dirname(resolvedModel.path)
      : '';
    const [capabilities, embeddedMtpLayers] = await Promise.all([
      probing,
      readEmbeddedMtpLayersImpl(resolvedModel && resolvedModel.path),
    ]);

    const result = normalizeResult(resolveAccelerationArgsImpl({
      modelTag,
      mode: requested.mode,
      draftNMax: requested.draftNMax || undefined,
      allowUnverified: requested.allowUnverified,
      catalog,
      capabilities,
      profileExtraArgs: modelExtraArgs.length ? [...(profile ? profile.extraArgs : []), ...modelExtraArgs] : (profile ? profile.extraArgs : []),
      modelDir,
      modelFile: resolvedModel && resolvedModel.path ? path.basename(resolvedModel.path) : '',
      embeddedMtpLayers,
      fsImpl,
    }));
    // A projector's residency is not an acceleration cost.
    // No free-VRAM measurement exists at this point.
    return result;
  } catch (_error) {
    return offResult('resolve_error');
  }
}

function shouldRetryWithoutAcceleration({ error, accelExtraArgs, aborted } = {}) {
  const message = String(error && error.message || error);
  // Deterministic pre-spawn failures (missing binary / missing model) cannot be
  // caused by the acceleration args, so retrying without them just doubles the
  // failure. Child-exit and readiness-timeout failures stay retryable — bad
  // accel args ARE a plausible cause of those. So does model_unsupported: the
  // file the build cannot read may be the MTP drafter, which the retry leaves out.
  const deterministic = message.startsWith('llama_server_binary_not_found')
    || message.startsWith('llama_server_model_not_found:')
    || message === 'vram_in_use'; // the free-VRAM check refused before any spawn
  return Array.isArray(accelExtraArgs)
    && accelExtraArgs.length > 0
    && aborted !== true
    && !deterministic
    && message !== 'readiness_aborted';
}

module.exports = {
  readEmbeddedMtpLayers,
  readEmbeddedMtpLayersAsync,
  resolveLaunchAcceleration,
  shouldRetryWithoutAcceleration,
};
