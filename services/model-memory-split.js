'use strict';

// Row 187 lane G3: a pure estimate of how a loaded GGUF model's GPU memory splits into weights and the context
// (KV) cache, from the header's keys, the file size and the load settings. No file, process, network or clock
// access. No clamping against measured memory and no remainder: the caller owns both. A reading that cannot be
// worked out is "not available", never 0; only gpuLayers 0 produces zeros. The context figure assumes a
// full-length key and value cache in every block that attends (every Nth when the header says so, the draft-only last
// blocks left out), so it is an upper bound for a model that attends over a sliding window. cacheTypeBytes is bytes per cached element and may be fractional (q8_0 is 1.0625).

const NOT_GGUF = Object.freeze({ available: false, reason: 'not_gguf', missing_key: null });
const BAD_INPUT = Object.freeze({ available: false, reason: 'bad_input', missing_key: null });

const isPositiveSafe = (value) => Number.isSafeInteger(value) && value > 0;
const isNonNegativeSafe = (value) => Number.isSafeInteger(value) && value >= 0;
const missingKey = (key) => ({ available: false, reason: 'missing_key', missing_key: key });

function estimateModelMemorySplit(input) {
  const {
    header, fileBytes, gpuLayers, contextTokens, parallelSlots = 1, cacheTypeBytes = 2,
  } = input !== null && typeof input === 'object' ? input : {};

  const architecture = header !== null && typeof header === 'object' ? header.architecture : null;
  const kv = header !== null && typeof header === 'object' ? header.kv : null;
  if (typeof architecture !== 'string' || architecture.trim() === '' || kv === null || typeof kv !== 'object') {
    return { ...NOT_GGUF };
  }

  const layersGiven = gpuLayers !== null && gpuLayers !== undefined;
  if (!isPositiveSafe(fileBytes) || !isPositiveSafe(contextTokens)
    || (layersGiven && !isNonNegativeSafe(gpuLayers))
    || !isPositiveSafe(parallelSlots) || !(Number.isFinite(cacheTypeBytes) && cacheTypeBytes > 0)) {
    return { ...BAD_INPUT };
  }

  const read = {};
  for (const name of ['block_count', 'embedding_length', 'attention.head_count', 'attention.head_count_kv']) {
    const key = `${architecture}.${name}`;
    const value = Object.prototype.hasOwnProperty.call(kv, key) ? kv[key] : undefined;
    if (!isPositiveSafe(value)) return missingKey(key);
    read[name] = value;
  }
  const blockCount = read.block_count;
  const embeddingLength = read.embedding_length;
  const headCount = read['attention.head_count'];
  const headCountKv = read['attention.head_count_kv'];

  const explicitKey = kv[`${architecture}.attention.key_length`];
  const explicitValue = kv[`${architecture}.attention.value_length`];
  const explicitSizes = isPositiveSafe(explicitKey) && isPositiveSafe(explicitValue);
  const keyLength = explicitSizes ? explicitKey : embeddingLength / headCount;
  const valueLength = explicitSizes ? explicitValue : embeddingLength / headCount;

  const layers = layersGiven ? Math.min(gpuLayers, blockCount) : blockCount;
  const weightsFraction = !layersGiven || gpuLayers >= blockCount + 1 ? 1 : gpuLayers / (blockCount + 1);
  const totalTokens = contextTokens * parallelSlots;

  const weightsBytes = Math.round(fileBytes * weightsFraction);
  // Qwen 3.5 and later: only every Nth block attends; the others hold a small fixed state.
  const interval = kv[`${architecture}.full_attention_interval`];
  const draftBlocks = kv[`${architecture}.nextn_predict_layers`];
  const attending = isPositiveSafe(interval) && interval > 1
    ? Math.floor((blockCount - (isPositiveSafe(draftBlocks) && draftBlocks < blockCount ? draftBlocks : 0)) / interval) / blockCount : 1;
  const contextBytes = Math.round(layers * attending * totalTokens * (keyLength + valueLength) * headCountKv * cacheTypeBytes);
  if (!Number.isSafeInteger(totalTokens) || !Number.isSafeInteger(contextBytes)) {
    return { ...BAD_INPUT };
  }

  return {
    available: true,
    weights_bytes: weightsBytes,
    context_bytes: contextBytes,
    basis: {
      block_count: blockCount,
      embedding_length: embeddingLength,
      head_count: headCount,
      head_count_kv: headCountKv,
      gpu_layers: layers,
      context_tokens: totalTokens,
    },
  };
}

module.exports = { estimateModelMemorySplit };
