'use strict';

// Pure, dependency-free model-fit estimator for installed local models that
// have no config/model-recommendation-catalog.json entry. Mirrors the
// predicates in sidecar/runtime/hardware_profile.py::_build_model_recommendations
// (fits_in_vram / fits_in_accelerator / fits_on_cpu) so an "estimated" fit
// reads identically to a catalog-sourced "recommendation" downstream.
//
// Calibration (see tests/model-fit-estimator.test.js): against every non-MoE
// catalog model with a vramRequiredMb entry, WEIGHT_OVERHEAD=1.12 +
// RUNTIME_OVERHEAD_MB=600 + a small KV-cache term reproduces the catalog's
// hand-tuned vramRequiredMb within +/-15%.
const WEIGHT_OVERHEAD = 1.12;
const RUNTIME_OVERHEAD_MB = 600;
const KV_MB_PER_BILLION_PER_1K_CTX = 0.5;
const KV_CACHE_CAP_MB = 4096;
// Row 205 C1: past this context the cache term no longer stops at the cap; it
// keeps growing from its value here at KV_LONG_MB_PER_BILLION_PER_1K_CTX. The
// slope rests on ONE measured model: Qwen4-35B-A3B UD-Q4_K_XL (a mixture of
// experts) on an RTX 5090, llama.cpp build 12977, q8_0 cache, one slot, vision
// loaded, used 26.1 GB at 32,768 and 30.0 GB at 262,144 (3.9 GB more; this
// slope gives 4.0 GB). Dense models and other cache types may differ; a
// measured load (resolveModelFit / estimateDivergence) still wins.
const KV_CAP_CONTEXT = 32768;
const KV_LONG_MB_PER_BILLION_PER_1K_CTX = 0.5;
const RAM_OVER_VRAM = 1.2;
const UNIFIED_MODEL_MEMORY_FRACTION = 0.5;
const DEFAULT_CONTEXT_LENGTH = 8192;
// The contexts a new llama-server model may first load with (row 205 D3).
const FIRST_LOAD_CONTEXT_STEPS = Object.freeze([8192, 16384, 32768, 65536, 131072]);

const BYTES_PER_MB = 1024 * 1024;

// Matches a leading "<number><unit>" token: "9.0B", "12B", "670M", "26B-A4B".
const PARAMS_RE = /^\s*(\d+(?:\.\d+)?)\s*([BM])/i;
// MoE params encode active params as a trailing "-A<digits>[B]" token, e.g.
// "26B-A4B" (26B total, 4B active per token).
const MOE_RE = /-A\d+(?:\.\d+)?B?/i;
// "Qwen3-14B-Q4_K_M.gguf" -> "14B", "…-30B-A3B-…" -> "30B-A3B": the size class in a file name.
const PARAMS_IN_NAME = /(?:^|[-_. ])(\d+(?:\.\d+)?[BM](?:-A\d+(?:\.\d+)?B)?)(?=[-_. ]|$)/i;

function paramsFromName(name) {
  return (PARAMS_IN_NAME.exec(String(name == null ? '' : name)) || [])[1] || '';
}

function parseParamsBillions(value) {
  const match = PARAMS_RE.exec(String(value == null ? '' : value));
  if (!match) return 0;
  const num = parseFloat(match[1]);
  if (!Number.isFinite(num) || num < 0) return 0;
  return match[2].toUpperCase() === 'M' ? num / 1000 : num;
}

function isMoeParams(value) {
  return MOE_RE.test(String(value == null ? '' : value));
}

function _toNonNegInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function _toNonNegNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

// Accepts either the raw sidecar profile shape ({gpu:{type,vram_mb,
// unified_memory_mb,...}}) or a flattened/camelCase equivalent.
function _extractGpu(hardware) {
  const source = hardware && typeof hardware === 'object' ? hardware : {};
  const gpu = source.gpu && typeof source.gpu === 'object' ? source.gpu : source;
  return {
    type: String(gpu?.type || '').trim().toLowerCase(),
    vramMb: _toNonNegInt(gpu?.vram_mb ?? gpu?.vramMb),
    unifiedMemoryMb: _toNonNegInt(gpu?.unified_memory_mb ?? gpu?.unifiedMemoryMb),
  };
}

// The VRAM a model may use, as the Library works it out (normalizeHardware in
// model-library-merge.js): a stated budget, else the unified-memory share on
// Metal or any unified-memory machine, else the card's VRAM.
function cardBudgetMb(hardware) {
  const source = hardware && typeof hardware === 'object' ? hardware : {};
  const explicit = _toNonNegNumber(source.budgetMb ?? source.budget_mb);
  if (explicit > 0) return Math.floor(explicit);
  const raw = source.gpu && typeof source.gpu === 'object' ? source.gpu : source;
  const gpu = _extractGpu(hardware);
  const unified = gpu.type === 'metal' || String(raw.memoryArchitecture || raw.memory_architecture || '') === 'unified';
  return Math.floor(unified ? gpu.unifiedMemoryMb * UNIFIED_MODEL_MEMORY_FRACTION : gpu.vramMb);
}

function _kvCacheMb(paramsBillions, ctx) {
  const atCap = Math.min(KV_CACHE_CAP_MB, KV_MB_PER_BILLION_PER_1K_CTX * paramsBillions * (Math.min(ctx, KV_CAP_CONTEXT) / 1000));
  if (ctx <= KV_CAP_CONTEXT) return atCap;
  return atCap + KV_LONG_MB_PER_BILLION_PER_1K_CTX * paramsBillions * ((ctx - KV_CAP_CONTEXT) / 1000);
}

function _extractMemory(memory) {
  const source = memory && typeof memory === 'object' ? memory : {};
  const totalMb = _toNonNegInt(source.totalMb ?? source.total_mb);
  const availableMb = _toNonNegInt(source.availableMb ?? source.available_mb);
  return { totalMb, availableMb: availableMb > 0 ? availableMb : totalMb };
}

/**
 * Estimate a recommendation-shaped fit for a model with no catalog entry.
 * Returns null when sizeBytes is not a usable positive number.
 */
function estimateModelFit({
  sizeBytes,
  params,
  quant,
  contextLength,
  hardware,
  memory,
} = {}) {
  const sizeMb = _toNonNegNumber(sizeBytes) / BYTES_PER_MB;
  if (!(sizeMb > 0)) return null;

  const paramsBillions = parseParamsBillions(params);
  const moe = isMoeParams(params);
  const ctx = _toNonNegInt(contextLength) || DEFAULT_CONTEXT_LENGTH;

  const kvMb = _kvCacheMb(paramsBillions, ctx);
  const vramRequiredMb = Math.round(sizeMb * WEIGHT_OVERHEAD + RUNTIME_OVERHEAD_MB + kvMb);
  const ramRequiredMb = Math.round(vramRequiredMb * RAM_OVER_VRAM);

  const gpu = _extractGpu(hardware);
  const mem = _extractMemory(memory);
  const unifiedBudgetMb = gpu.type === 'metal'
    ? Math.floor(gpu.unifiedMemoryMb * UNIFIED_MODEL_MEMORY_FRACTION)
    : 0;

  const fitsInVram = gpu.vramMb > 0 && vramRequiredMb > 0 && gpu.vramMb >= vramRequiredMb;
  const fitsInAccelerator = unifiedBudgetMb > 0
    && vramRequiredMb > 0
    && Math.max(vramRequiredMb, ramRequiredMb) <= unifiedBudgetMb;
  const fitsOnCpu = ramRequiredMb > 0 ? mem.availableMb >= ramRequiredMb : true;
  const fits = fitsInVram || fitsInAccelerator || fitsOnCpu;

  return {
    vramRequiredMb,
    ramRequiredMb,
    contextLength: ctx,
    fits,
    fitsInVram,
    fitsInAccelerator,
    fitsOnCpu,
    source: 'estimated',
    confidence: (paramsBillions > 0 && !moe) ? 'medium' : 'low',
    params: String(params == null ? '' : params),
    quant: String(quant == null ? '' : quant),
    paramsBillions,
  };
}

/**
 * The largest of `steps` (ascending integers) that is <= `ceiling` (when a
 * positive integer) and whose estimated vramRequiredMb is <= `budgetMb`; 0
 * when none qualifies or the budget is not positive. The budget is explicit so
 * a caller may pass the card's total or its free VRAM.
 */
function largestContextThatFits({
  sizeBytes, params, quant, hardware, memory, budgetMb, ceiling, steps,
} = {}) {
  const budget = Number(budgetMb);
  if (!(budget > 0) || !Array.isArray(steps)) return 0;
  const cap = Number.isInteger(ceiling) && ceiling > 0 ? ceiling : Infinity;
  let best = 0;
  for (const step of steps) {
    if (!Number.isInteger(step) || step <= best || step > cap) continue;
    const need = estimateModelFit({ sizeBytes, params, quant, contextLength: step, hardware, memory })?.vramRequiredMb;
    if (need > 0 && need <= budget) best = step;
  }
  return best;
}

/**
 * Single precedence point for choosing which fit to trust for a model:
 * an observed runtime measurement beats a catalog recommendation beats a
 * pure estimate. `observation` is treated as already recommendation-shaped
 * (future wave); this just tags the winner with its source/confidence.
 */
function resolveModelFit({ recommendation, observation, estimate } = {}) {
  if (observation) {
    return { ...observation, fitSource: 'observed', fitConfidence: 'high' };
  }
  if (recommendation) {
    return { ...recommendation, fitSource: 'catalog', fitConfidence: 'high' };
  }
  if (estimate) {
    return { ...estimate, fitSource: 'estimated', fitConfidence: estimate.confidence || 'low' };
  }
  return null;
}

function estimateDivergence(estimate, recommendation) {
  const estVram = _toNonNegNumber(estimate?.vramRequiredMb);
  const catVram = _toNonNegNumber(recommendation?.vramRequiredMb);
  if (!(estVram > 0) || !(catVram > 0)) return 0;
  return Math.abs(estVram - catVram) / catVram;
}

module.exports = {
  WEIGHT_OVERHEAD,
  RUNTIME_OVERHEAD_MB,
  KV_MB_PER_BILLION_PER_1K_CTX,
  KV_CACHE_CAP_MB,
  KV_CAP_CONTEXT,
  KV_LONG_MB_PER_BILLION_PER_1K_CTX,
  RAM_OVER_VRAM,
  UNIFIED_MODEL_MEMORY_FRACTION,
  DEFAULT_CONTEXT_LENGTH,
  FIRST_LOAD_CONTEXT_STEPS,
  parseParamsBillions,
  paramsFromName,
  isMoeParams,
  cardBudgetMb,
  estimateModelFit,
  largestContextThatFits,
  resolveModelFit,
  estimateDivergence,
};
