'use strict';

/* services/performance/model-memory-split-source.js - row 187 W2. The performance snapshot's
 * `model_memory_split` list: one entry per loaded local model, saying how its GPU memory splits into weights,
 * context cache and the rest. A list so a second loaded model (row 212) needs no new shape; today at most one
 * managed engine is ready at a time.
 *
 * Entry: { model_name, engine, pid, total_bytes, ...estimateModelMemorySplit() result (available, weights_bytes,
 * context_bytes, basis.context_tokens and the rest, or available: false with reason and missing_key), other_bytes }.
 * total_bytes is the engine process's measured dedicated memory from the latest fresh or partial GPU sample (null
 * when the sample is stale or has no row for it); other_bytes = max(0, total - weights - context), null when either
 * side is unknown. A draft or vision model loaded beside the model has its own draft_bytes / vision_bytes (its file's
 * size; their working space stays in other_bytes), and is absent, never 0, when there is none or its file cannot be
 * read. A reading that cannot be worked out is "not available", never 0. Reasons beyond the estimate's
 * own: placement_unknown (a reused server, a spill plan or a hand placement: the card's share is unknown).
 *
 * The estimate needs the model file's header, its size (every shard of a split GGUF) and the launch layout (the
 * llama-server manager's status.memoryLayout); it is worked out once per launch and cached, so a snapshot costs no
 * file read. A file read that fails is tried again after RETRY_READ_MS, not on every snapshot.
 * NInfer serves compiled artifacts, not GGUF: listed as not_gguf with its measured total. */

const fs = require('fs');
const path = require('path');
const { readGgufHeader, GENERAL_ONLY } = require('../gguf-header');
const { estimateModelMemorySplit } = require('../model-memory-split');
const { cacheTypeBytes } = require('../backend/llama-server-launch-layout');

const RETRY_READ_MS = 30_000;
// The model's own keys come before the tokenizer's, whose lists alone are bigger than any sensible read of a real model.
const HEADER_READ = Object.freeze({ [GENERAL_ONLY]: true, maxBytes: 1024 * 1024 });
const SHARD = /-(\d{5})-of-(\d{5})\.gguf$/i;
const notAvailable = (reason) => ({ available: false, reason, missing_key: null });
const knownBytes = (value) => (Number.isFinite(value) && value >= 0 ? value : null);
// A managed engine's pid while it is ready, else 0 (also the performance wiring's test for a runtime identity).
const readyPid = (status) => (status && status.state === 'ready' && Number.isSafeInteger(status.pid) && status.pid > 0 ? status.pid : 0);

// The bytes of a model file; a split GGUF ("-00001-of-00003.gguf") is every shard together.
function modelFileBytes(modelPath, statFile) {
  const shard = SHARD.exec(modelPath);
  if (!shard) return statFile(modelPath).size;
  const count = Number(shard[2]);
  let total = 0;
  for (let n = 1; n <= count; n += 1) {
    total += statFile(modelPath.replace(SHARD, `-${String(n).padStart(5, '0')}-of-${shard[2]}.gguf`)).size;
  }
  return total;
}

// The measured dedicated memory of one process in a fresh or partial GPU sample, or null (a stale one is old news).
function measuredBytes(gpu, pid) {
  if (!gpu || typeof gpu !== 'object' || !['fresh', 'partial'].includes(gpu.state)) return null;
  const rows = [gpu.managed_process, ...(Array.isArray(gpu.external_processes) ? gpu.external_processes : [])];
  const row = rows.find((candidate) => candidate && candidate.pid === pid);
  return row ? knownBytes(row.dedicated_bytes) : null;
}

// The files' sizes are known and the total is measured; the context figure is the one upper bound (a model that attends
// over a sliding window keeps less). Over the total, it gives way, so the rows add up; with no room left it is unknown.
function fitContext(estimate, total) {
  if (total === null) return { context: estimate.context_bytes, other: null };
  const room = total - estimate.weights_bytes - (estimate.draft_bytes || 0) - (estimate.vision_bytes || 0);
  if (room >= estimate.context_bytes) return { context: estimate.context_bytes, other: room - estimate.context_bytes };
  return { context: room > 0 ? room : null, other: 0 };
}

function createModelMemorySplitSource({
  getLlamaServerStatus = () => null, getNinferStatus = () => null,
  readHeader = readGgufHeader, statFile = (filePath) => fs.statSync(filePath), now = Date.now,
} = {}) {
  let cached = { key: '', estimate: null, retryAt: 0 };

  function estimateFor(status) {
    const modelPath = String(status.modelPath || '');
    const layout = status.memoryLayout;
    if (!/\.gguf$/i.test(modelPath)) return notAvailable('not_gguf');
    if (!layout || (layout.placement !== 'all' && layout.placement !== 'layers')) return notAvailable('placement_unknown');
    const bytesPerValue = cacheTypeBytes(layout.cacheTypeK, layout.cacheTypeV);
    if (bytesPerValue === null) return notAvailable('bad_input');
    let header;
    let fileBytes;
    try {
      fileBytes = modelFileBytes(modelPath, statFile);
      header = readHeader(modelPath, HEADER_READ);
    } catch (_error) {
      return { ...notAvailable('bad_input'), readFailed: true };
    }
    return estimateModelMemorySplit({
      header, fileBytes, gpuLayers: layout.placement === 'layers' ? layout.gpuLayers : null,
      contextTokens: status.servedContextSize, cacheTypeBytes: bytesPerValue,
    });
  }

  // The files loaded beside the model, by size: { draft_bytes?, vision_bytes? }.
  function companionBytes(status) {
    const layout = status.memoryLayout || {};
    const vision = !layout.projectorOffGpu && /\.gguf$/i.test(String(status.mmproj || '')) ? status.mmproj : '';
    const bytes = {};
    for (const [key, filePath] of [['draft_bytes', layout.draftPath], ['vision_bytes', vision]]) {
      if (!filePath) continue;
      try {
        const size = modelFileBytes(filePath, statFile);
        if (Number.isSafeInteger(size) && size > 0) bytes[key] = size;
      } catch (_error) { /* unread: its share stays in "Other" */ }
    }
    return bytes;
  }

  function llamaEntry(status, gpu) {
    const pid = readyPid(status);
    if (!pid) return null;
    const key = JSON.stringify([pid, status.modelPath, status.servedContextSize, status.memoryLayout, status.mmproj]);
    if (cached.key !== key || (cached.retryAt && now() >= cached.retryAt)) {
      const { readFailed, ...split } = estimateFor(status);
      const estimate = split.available ? { ...split, ...companionBytes(status) } : split;
      cached = { key, estimate, retryAt: readFailed ? now() + RETRY_READ_MS : 0 };
    }
    const total = measuredBytes(gpu, pid);
    const estimate = cached.estimate;
    const { context, other } = estimate.available ? fitContext(estimate, total) : { context: null, other: null };
    const name = String(status.alias || '').trim() || path.win32.basename(String(status.modelPath || '')).replace(/\.gguf$/i, '');
    return { model_name: name, engine: 'llama-server', pid, total_bytes: total, ...estimate, ...(estimate.available ? { context_bytes: context } : {}), other_bytes: other };
  }

  function ninferEntry(status, gpu) {
    const pid = readyPid(status);
    if (!pid) return null;
    const name = String(status.displayName || status.alias || '').trim();
    return { model_name: name, engine: 'ninfer', pid, total_bytes: measuredBytes(gpu, pid), ...notAvailable('not_gguf'), other_bytes: null };
  }

  // gpu: the sampler's latest reading (or null). Never throws: the snapshot must not fail for a read-out.
  function entries(gpu) {
    try {
      return [llamaEntry(getLlamaServerStatus(), gpu), ninferEntry(getNinferStatus(), gpu)].filter(Boolean);
    } catch (_error) {
      return [];
    }
  }

  return { entries };
}

module.exports = { RETRY_READ_MS, createModelMemorySplitSource, readyPid };
