'use strict';

// Row 187 W2: how a managed llama-server's memory is laid out, read back from the argv it was launched with
// (profile, memory plan and acceleration args together), for the GPU memory split
// (services/performance/model-memory-split-source.js). Pure; never throws. llama.cpp lets a later flag override
// an earlier one, so the last occurrence wins here too.
//
// placement: 'all' every layer on the GPU; 'layers' a layer count (gpuLayers); 'custom' tensors or experts placed
// by hand or split across cards, so the weights on this card cannot be worked out; 'unknown' llama.cpp chose
// (no -ngl, or 'auto'), so neither can they. Slots (-np) are not read: llama-server's context size is the whole
// cache, shared by its slots.
//
// draftPath (only when there is one): the draft model's file, on the GPU beside the model. projectorOffGpu (only when
// true): the vision file is kept in system memory. The file itself is status.mmproj, which the launcher adds later.

const { gpuDraftModelPath } = require('./llama-server-memory-fit');

const GPU_LAYER_FLAGS = new Set(['-ngl', '--gpu-layers', '--n-gpu-layers']);
const CACHE_K_FLAGS = new Set(['-ctk', '--cache-type-k']);
const CACHE_V_FLAGS = new Set(['-ctv', '--cache-type-v']);
// Flags that take a value and move tensors off the plain layer split.
const CUSTOM_VALUE_FLAGS = new Set(['-ot', '--override-tensor', '-ncmoe', '--n-cpu-moe', '-ts', '--tensor-split']);
// The cache kept in system memory, or experts kept on the CPU: the card's share cannot be worked out either.
const CUSTOM_SWITCHES = new Set(['-cmoe', '--cpu-moe', '-nkvo', '--no-kv-offload']);
// A device list: one device is the plain case, several split the model across cards.
const DEVICE_FLAGS = new Set(['-dev', '--device']);
const VALUE_FLAGS = [GPU_LAYER_FLAGS, CACHE_K_FLAGS, CACHE_V_FLAGS, CUSTOM_VALUE_FLAGS, DEVICE_FLAGS];
const takesValue = (flag) => VALUE_FLAGS.some((set) => set.has(flag));
// llama.cpp treats any count at or above the model's block count as every layer; 999 is the usual spelling.
const ALL_LAYERS_AT = 999;

// Bytes per cached element for the cache types llama-server accepts (ggml block size and bytes per block).
const CACHE_TYPE_BYTES = Object.freeze({
  f32: 4, f16: 2, bf16: 2,
  q8_0: 34 / 32, q4_0: 18 / 32, q4_1: 20 / 32, q5_0: 22 / 32, q5_1: 24 / 32, iq4_nl: 18 / 32,
});

function readArgs(args) {
  const pairs = [];
  const list = Array.isArray(args) ? args : [];
  for (let i = 0; i < list.length; i += 1) {
    if (typeof list[i] !== 'string') continue;
    const arg = list[i];
    const eq = arg.startsWith('-') ? arg.indexOf('=') : -1;
    if (eq > 0) {
      // --flag=value: only the flags this reader knows; any other (--fit=off, a template's kwargs) is not ours.
      if (takesValue(arg.slice(0, eq))) pairs.push([arg.slice(0, eq), arg.slice(eq + 1)]);
      continue;
    }
    const next = typeof list[i + 1] === 'string' && !/^-[a-z-]/i.test(list[i + 1]) ? list[i + 1] : null;
    if (takesValue(arg)) {
      if (next !== null) { pairs.push([arg, next]); i += 1; } // '-1' is a value: the pattern only skips a flag
    } else if (CUSTOM_SWITCHES.has(arg)) {
      pairs.push([arg, '']);
    }
  }
  return pairs;
}

function launchMemoryLayout(args, binaryPath = '') {
  let layers = null;
  let cacheK = 'f16';
  let cacheV = 'f16';
  let custom = false;
  for (const [flag, value] of readArgs(args)) {
    if (GPU_LAYER_FLAGS.has(flag)) layers = String(value).trim().toLowerCase();
    else if (CACHE_K_FLAGS.has(flag)) cacheK = String(value).trim().toLowerCase();
    else if (CACHE_V_FLAGS.has(flag)) cacheV = String(value).trim().toLowerCase();
    else if (DEVICE_FLAGS.has(flag)) custom = custom || String(value).includes(',');
    else custom = true;
  }
  let placement = 'unknown';
  let gpuLayers = null;
  if (layers === 'all' || layers === '-1' || (/^\d+$/.test(layers || '') && Number(layers) >= ALL_LAYERS_AT)) placement = 'all';
  else if (/^\d+$/.test(layers || '')) { placement = 'layers'; gpuLayers = Number(layers); }
  if (custom && placement !== 'unknown') { placement = 'custom'; gpuLayers = null; }
  const draftPath = gpuDraftModelPath(args, binaryPath);
  const projectorOffGpu = Array.isArray(args) && args.includes('--no-mmproj-offload');
  return {
    placement, gpuLayers, cacheTypeK: cacheK, cacheTypeV: cacheV,
    ...(draftPath ? { draftPath } : {}), ...(projectorOffGpu ? { projectorOffGpu } : {}),
  };
}

// The split takes one figure for keys and values together; the mean is exact when key and value rows are the
// same length, as they are in the models Jenny runs. null for a type this table does not know.
function cacheTypeBytes(typeK, typeV) {
  const k = CACHE_TYPE_BYTES[String(typeK || '').toLowerCase()];
  const v = CACHE_TYPE_BYTES[String(typeV || '').toLowerCase()];
  return Number.isFinite(k) && Number.isFinite(v) ? (k + v) / 2 : null;
}

module.exports = { cacheTypeBytes, launchMemoryLayout };
