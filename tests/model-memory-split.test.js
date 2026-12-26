'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseGgufHeaderBuffer } = require('../services/gguf-header');
const { estimateModelMemorySplit } = require('../services/model-memory-split');
const { createModelMemorySplitSource } = require('../services/performance/model-memory-split-source');

const GIB = 1024 ** 3;

function header(overrides = {}, architecture = 'llama') {
  const kv = {
    'general.architecture': architecture,
    [`${architecture}.block_count`]: 32,
    [`${architecture}.embedding_length`]: 4096,
    [`${architecture}.attention.head_count`]: 32,
    [`${architecture}.attention.head_count_kv`]: 8,
    ...overrides,
  };
  for (const key of Object.keys(kv)) if (kv[key] === undefined) delete kv[key];
  return { version: 3, architecture, kv };
}

function request(extra = {}) {
  return { header: header(), fileBytes: 33 * GIB, contextTokens: 8192, ...extra };
}

test('worked example: 32 layers, 8 KV heads, 8192 tokens, f16 cache is 1 GiB of context', () => {
  // Per-head size is 4096 / 32 = 128 for both keys and values.
  // One token costs (128 + 128) * 8 heads * 2 bytes = 4096 bytes per layer.
  // Across 32 layers that is 131072 bytes per token; 8192 tokens cost 1073741824 bytes (1 GiB).
  const result = estimateModelMemorySplit(request());
  assert.deepEqual(result, {
    available: true,
    weights_bytes: 33 * GIB,
    context_bytes: 1073741824,
    basis: {
      block_count: 32, embedding_length: 4096, head_count: 32, head_count_kv: 8, gpu_layers: 32, context_tokens: 8192,
    },
  });
  assert.equal(result.context_bytes, GIB);
});

test('a null or undefined gpuLayers means all layers, and offloading past the output layer is all weights', () => {
  assert.equal(estimateModelMemorySplit(request({ gpuLayers: null })).weights_bytes, 33 * GIB);
  assert.equal(estimateModelMemorySplit(request({ gpuLayers: 33 })).weights_bytes, 33 * GIB);
  const over = estimateModelMemorySplit(request({ gpuLayers: 999 }));
  assert.equal(over.weights_bytes, 33 * GIB);
  assert.equal(over.basis.gpu_layers, 32);
  assert.equal(over.context_bytes, GIB);
});

test('all block layers without the output layer holds 32/33 of the file', () => {
  const result = estimateModelMemorySplit(request({ fileBytes: 33_000_000_000, gpuLayers: 32 }));
  assert.equal(result.weights_bytes, 32_000_000_000);
  assert.equal(result.basis.gpu_layers, 32);
  assert.equal(result.context_bytes, GIB);
});

test('half the layers offloaded changes the weights fraction and the layer count together', () => {
  const result = estimateModelMemorySplit(request({ fileBytes: 33_000_000_000, gpuLayers: 16 }));
  assert.equal(result.available, true);
  assert.equal(result.weights_bytes, 16_000_000_000); // 33e9 * 16 / 33
  assert.equal(result.context_bytes, GIB / 2); // 16 layers * 8192 tokens * 4096 bytes
  assert.equal(result.basis.gpu_layers, 16);
});

test('gpuLayers 0 is the only input that yields zeros, and it is still available', () => {
  const result = estimateModelMemorySplit(request({ gpuLayers: 0 }));
  assert.equal(result.available, true);
  assert.equal(result.weights_bytes, 0);
  assert.equal(result.context_bytes, 0);
  assert.equal(result.basis.gpu_layers, 0);
});

test('two parallel slots double the context bytes and the basis token count', () => {
  const result = estimateModelMemorySplit(request({ parallelSlots: 2 }));
  assert.equal(result.context_bytes, 2 * GIB);
  assert.equal(result.basis.context_tokens, 16384);
  assert.equal(result.weights_bytes, 33 * GIB);
});

test('an 8-bit cache type halves the context bytes', () => {
  const result = estimateModelMemorySplit(request({ cacheTypeBytes: 1 }));
  assert.equal(result.context_bytes, GIB / 2);
  // A quantised cache type is a fractional number of bytes per element (q8_0 is 34 bytes per 32 values).
  assert.equal(estimateModelMemorySplit(request({ cacheTypeBytes: 1.0625 })).context_bytes, GIB / 2 * 1.0625);
});

test('explicit key_length and value_length replace the embedding-derived per-head size', () => {
  const custom = header({ 'llama.attention.key_length': 192, 'llama.attention.value_length': 128 });
  const result = estimateModelMemorySplit(request({ header: custom }));
  // (192 + 128) * 8 * 2 = 5120 bytes per token per layer; * 32 layers * 8192 tokens.
  assert.equal(result.context_bytes, 5120 * 32 * 8192);
  // Only one of the two present: fall back to embedding_length / head_count for both.
  const half = header({ 'llama.attention.key_length': 192 });
  assert.equal(estimateModelMemorySplit(request({ header: half })).context_bytes, GIB);
  const invalid = header({ 'llama.attention.key_length': 192, 'llama.attention.value_length': 0 });
  assert.equal(estimateModelMemorySplit(request({ header: invalid })).context_bytes, GIB);
});

test('a model that attends in every 4th block only counts those blocks (Qwen3.8-27B: 65 blocks, the last one draft-only)', () => {
  const kv = { 'qwen35.block_count': 65, 'qwen35.embedding_length': 5120, 'qwen35.attention.head_count': 24, 'qwen35.attention.head_count_kv': 4,
    'qwen35.attention.key_length': 256, 'qwen35.attention.value_length': 256, 'qwen35.nextn_predict_layers': 1, 'qwen35.full_attention_interval': 4 };
  const at = (extra) => estimateModelMemorySplit(request({ header: header({ ...kv, ...extra }, 'qwen35'), fileBytes: 21_980_441_504, contextTokens: 65536 }));
  assert.equal(at().context_bytes, 16 * 65536 * 512 * 4 * 2);
  assert.ok(at().weights_bytes + at().context_bytes < 26_712_612_864, 'measured on the card 2026-12-23');
  for (const interval of [1, 0, 'x']) assert.equal(at({ 'qwen35.full_attention_interval': interval }).context_bytes, 65 * 65536 * 512 * 4 * 2);
});

test('keys are read under the header architecture name', () => {
  const other = header({}, 'qwen3moe');
  const result = estimateModelMemorySplit(request({ header: other }));
  assert.equal(result.available, true);
  assert.equal(result.context_bytes, GIB);
  const wrong = { architecture: 'qwen3moe', kv: header().kv };
  assert.deepEqual(estimateModelMemorySplit(request({ header: wrong })), {
    available: false, reason: 'missing_key', missing_key: 'qwen3moe.block_count',
  });
});

test('each missing key is reported by full name, in order', () => {
  const keys = [
    'llama.block_count', 'llama.embedding_length', 'llama.attention.head_count', 'llama.attention.head_count_kv',
  ];
  keys.forEach((key, index) => {
    // Everything before this key is present; this key and every later one are absent.
    const overrides = Object.fromEntries(keys.slice(index).map((later) => [later, undefined]));
    assert.deepEqual(estimateModelMemorySplit(request({ header: header(overrides) })), {
      available: false, reason: 'missing_key', missing_key: key,
    });
  });
  // With two missing, the first in order wins even when the later one is listed first in the header.
  const both = header({ 'llama.attention.head_count_kv': undefined, 'llama.embedding_length': undefined });
  assert.equal(estimateModelMemorySplit(request({ header: both })).missing_key, 'llama.embedding_length');
});

test('a key that is a string, zero, negative, fractional or unsafe counts as missing', () => {
  for (const bad of ['32', 0, -4, 8.5, Number.MAX_SAFE_INTEGER + 2, null, true, NaN]) {
    assert.deepEqual(estimateModelMemorySplit(request({ header: header({ 'llama.attention.head_count_kv': bad }) })), {
      available: false, reason: 'missing_key', missing_key: 'llama.attention.head_count_kv',
    }, `value ${String(bad)}`);
  }
});

test('a head count stored as an array is skipped by the header reader and reported as missing', () => {
  function integer(value, bytes) {
    const buffer = Buffer.alloc(bytes);
    if (bytes === 8) buffer.writeBigUInt64LE(BigInt(value));
    else buffer.writeUInt32LE(value);
    return buffer;
  }
  const text = (value) => Buffer.concat([integer(Buffer.byteLength(value), 8), Buffer.from(value)]);
  const scalar = (key, type, data) => Buffer.concat([text(key), integer(type, 4), integer(data, 4)]);
  const perLayerHeadCountKv = Buffer.concat([
    text('llama.attention.head_count_kv'), integer(9, 4), integer(4, 4), integer(3, 8),
    integer(8, 4), integer(8, 4), integer(8, 4),
  ]);
  const pairs = [
    Buffer.concat([text('general.architecture'), integer(8, 4), text('llama')]),
    scalar('llama.block_count', 4, 32), scalar('llama.embedding_length', 4, 4096),
    scalar('llama.attention.head_count', 4, 32), perLayerHeadCountKv,
  ];
  const bytes = Buffer.concat([Buffer.from('GGUF'), integer(3, 4), integer(0, 8), integer(pairs.length, 8), ...pairs]);
  const parsed = parseGgufHeaderBuffer(bytes);
  assert.equal('llama.attention.head_count_kv' in parsed.kv, false);
  assert.deepEqual(estimateModelMemorySplit({ header: parsed, fileBytes: GIB, contextTokens: 4096 }), {
    available: false, reason: 'missing_key', missing_key: 'llama.attention.head_count_kv',
  });
  // The same header with the scalar count present is usable.
  parsed.kv['llama.attention.head_count_kv'] = 8;
  assert.equal(estimateModelMemorySplit({ header: parsed, fileBytes: GIB, contextTokens: 4096 }).available, true);
});

test('each bad input field gives bad_input with no missing key', () => {
  const bad = { available: false, reason: 'bad_input', missing_key: null };
  const cases = [
    { fileBytes: -1 }, { fileBytes: 1.5 }, { fileBytes: '100' }, { fileBytes: NaN }, { fileBytes: Infinity },
    { fileBytes: undefined }, { fileBytes: Number.MAX_SAFE_INTEGER + 2 }, { fileBytes: 0 },
    { contextTokens: 0 }, { contextTokens: -8 }, { contextTokens: 1.5 }, { contextTokens: '8192' },
    { contextTokens: undefined },
    { gpuLayers: -1 }, { gpuLayers: 1.5 }, { gpuLayers: '8' }, { gpuLayers: NaN },
    { parallelSlots: 0 }, { parallelSlots: 1.5 }, { parallelSlots: '2' }, { parallelSlots: null },
    { cacheTypeBytes: 0 }, { cacheTypeBytes: -1 }, { cacheTypeBytes: Infinity }, { cacheTypeBytes: '2' }, { cacheTypeBytes: null },
  ];
  for (const extra of cases) {
    assert.deepEqual(estimateModelMemorySplit(request(extra)), bad, JSON.stringify(extra));
  }
});

test('not_gguf is checked first, then bad_input, then the keys', () => {
  const notGguf = { available: false, reason: 'not_gguf', missing_key: null };
  const shapes = [
    null, undefined, 'llama', 42, [],
    {}, { kv: {} }, { architecture: 'llama' }, { architecture: '', kv: {} }, { architecture: '   ', kv: {} },
    { architecture: 7, kv: {} }, { architecture: 'llama', kv: null }, { architecture: 'llama', kv: 'x' },
  ];
  for (const shape of shapes) {
    assert.deepEqual(estimateModelMemorySplit(request({ header: shape })), notGguf, JSON.stringify(shape));
  }
  assert.deepEqual(estimateModelMemorySplit(undefined), notGguf);
  assert.deepEqual(estimateModelMemorySplit(null), notGguf);
  // Not GGUF wins over bad input.
  assert.equal(estimateModelMemorySplit(request({ header: null, fileBytes: -1 })).reason, 'not_gguf');
  // Bad input wins over a missing key.
  const incomplete = header({ 'llama.block_count': undefined });
  assert.equal(estimateModelMemorySplit(request({ header: incomplete, contextTokens: 0 })).reason, 'bad_input');
  assert.equal(estimateModelMemorySplit(request({ header: incomplete })).reason, 'missing_key');
});

test('a result that is not a safe integer is bad_input', () => {
  // 32 layers * 2^40 tokens * 256 bytes * 8 heads * 2 bytes = 2^57, past the safe range.
  assert.deepEqual(estimateModelMemorySplit(request({ contextTokens: 2 ** 40 })), {
    available: false, reason: 'bad_input', missing_key: null,
  });
  // The token product alone overflows.
  assert.equal(estimateModelMemorySplit(request({
    contextTokens: Number.MAX_SAFE_INTEGER, parallelSlots: 4,
  })).reason, 'bad_input');
  // Just inside the range stays available (2^40 tokens of one 1-byte layer is far below 2^53).
  const small = header({ 'llama.block_count': 1, 'llama.attention.head_count_kv': 1, 'llama.attention.head_count': 4096 });
  const ok = estimateModelMemorySplit(request({ header: small, contextTokens: 2 ** 40, cacheTypeBytes: 1 }));
  assert.equal(ok.available, true);
  assert.equal(ok.context_bytes, 2 ** 41);
});

// Row 187 W2: the snapshot's model_memory_split list, one entry per loaded local model, built from the managed
// engines' status, the model file's header and the latest GPU sample. Fakes stand in for the file system.
const GB = 1024 ** 3;
// 48 blocks, 4 KV heads of 128 (explicit lengths), q8_0 cache: 48 * 65536 * (128 + 128) * 4 * 1.0625 bytes.
const HEADER = {
  architecture: 'qwen3moe',
  kv: {
    'qwen3moe.block_count': 48, 'qwen3moe.embedding_length': 2048, 'qwen3moe.attention.head_count': 32,
    'qwen3moe.attention.head_count_kv': 4, 'qwen3moe.attention.key_length': 128, 'qwen3moe.attention.value_length': 128,
  },
};
const CONTEXT_BYTES = 48 * 65536 * 256 * 4 * 1.0625;
const FILE_BYTES = Math.round(21.2 * GB);
const LAYOUT = { placement: 'all', gpuLayers: null, cacheTypeK: 'q8_0', cacheTypeV: 'q8_0' };

function llama(patch = {}) {
  return {
    state: 'ready', pid: 4100, alias: 'Qwen4-35B-A3B', modelPath: 'D:\\models\\qwen4-35b-a3b-q4_k_m.gguf',
    servedContextSize: 65536, memoryLayout: { ...LAYOUT }, ...patch,
  };
}

function source({ llamaStatus = llama(), ninferStatus = null, header: modelHeader = HEADER, readHeader, statFile, now } = {}) {
  const reads = [];
  const split = createModelMemorySplitSource({
    getLlamaServerStatus: () => llamaStatus,
    getNinferStatus: () => ninferStatus,
    readHeader: readHeader || ((filePath) => { reads.push(filePath); return modelHeader; }),
    statFile: statFile || (() => ({ size: FILE_BYTES, mtimeMs: 1 })),
    ...(now ? { now } : {}),
  });
  return { split, reads };
}

const gpuWith = (managedPid, dedicated) => ({
  state: 'fresh',
  managed_process: { pid: managedPid, basename: 'llama-server.exe', dedicated_bytes: dedicated, engine_percent: 91.4, engine_type: 'Compute_0' },
  external_processes: [{ pid: 900, basename: 'chrome.exe', dedicated_bytes: 0.6 * GB, engine_percent: 4.9, engine_type: 'VideoDecode' }],
});

test('a ready llama-server model: weights, context, the measured total and the remainder', () => {
  const { split } = source();
  const total = Math.round(28.1 * GB);
  const [entry] = split.entries(gpuWith(4100, total));
  assert.equal(entry.model_name, 'Qwen4-35B-A3B');
  assert.equal(entry.engine, 'llama-server');
  assert.equal(entry.pid, 4100);
  assert.equal(entry.available, true);
  assert.equal(entry.weights_bytes, FILE_BYTES);
  assert.equal(entry.context_bytes, CONTEXT_BYTES);
  assert.equal(entry.total_bytes, total);
  assert.equal(entry.other_bytes, total - FILE_BYTES - CONTEXT_BYTES);
  assert.equal(entry.basis.context_tokens, 65536);
});

test('a draft and a vision model beside it have their own bytes, and only the rest is the remainder', () => {
  const sizes = { 'D:\\models\\draft.gguf': 1.5 * GB, 'D:\\models\\mmproj.gguf': 0.9 * GB };
  const statFile = (filePath) => {
    if (filePath === 'D:\\models\\gone.gguf') throw new Error('ENOENT');
    return { size: Math.round(sizes[filePath] || FILE_BYTES) };
  };
  const total = Math.round(31 * GB);
  const entry = (patch) => source({ llamaStatus: llama(patch), statFile }).split.entries(gpuWith(4100, total))[0];
  const both = entry({ memoryLayout: { ...LAYOUT, draftPath: 'D:\\models\\draft.gguf' }, mmproj: 'D:\\models\\mmproj.gguf' });
  assert.equal(both.draft_bytes, Math.round(1.5 * GB));
  assert.equal(both.vision_bytes, Math.round(0.9 * GB));
  assert.equal(both.other_bytes, total - both.weights_bytes - both.context_bytes - both.draft_bytes - both.vision_bytes);
  const offCard = entry({ memoryLayout: { ...LAYOUT, draftPath: 'D:\\models\\gone.gguf', projectorOffGpu: true }, mmproj: 'D:\\models\\mmproj.gguf' });
  assert.equal('draft_bytes' in offCard, false, 'an unread file is not 0');
  assert.equal('vision_bytes' in offCard, false, 'a vision model in system memory is not on the card');
  assert.equal(offCard.other_bytes, total - FILE_BYTES - CONTEXT_BYTES);
});

test('the remainder is never below zero, and null with no measured total', () => {
  const { split } = source();
  assert.equal(split.entries(gpuWith(4100, 10 * GB))[0].other_bytes, 0);
  assert.equal(split.entries(gpuWith(4100, 10 * GB))[0].context_bytes, null, 'no room left for it: unknown, never 0');
  const [tight] = split.entries(gpuWith(4100, FILE_BYTES + 1000)); // gate 2026-12-23: the rows added up to 1.7 GB over the total
  assert.deepEqual([tight.context_bytes, tight.other_bytes], [1000, 0], 'the calculated context gives way to the measured total');
  const [unmeasured] = split.entries({ state: 'fresh', managed_process: null, external_processes: [] });
  assert.equal(unmeasured.total_bytes, null);
  assert.equal(unmeasured.other_bytes, null);
  assert.equal(split.entries(null)[0].total_bytes, null, 'no sample at all');
});

test('the total is found on an external row too (a model engine that is not the sampled managed process)', () => {
  const { split } = source();
  const gpu = { state: 'fresh', managed_process: null, external_processes: [{ pid: 4100, dedicated_bytes: 27 * GB }] };
  assert.equal(split.entries(gpu)[0].total_bytes, 27 * GB);
});

test('a stale sample is old news: no measured total, no remainder', () => {
  const { split } = source();
  const [entry] = split.entries({ ...gpuWith(4100, 28 * GB), state: 'stale' });
  assert.deepEqual([entry.total_bytes, entry.other_bytes], [null, null]);
  assert.equal(entry.available, true, 'the estimate itself does not go stale');
});

test('a split GGUF counts every shard; a failed read is tried again after 30 s, not on every snapshot', () => {
  const stats = [];
  const shards = source({
    llamaStatus: llama({ modelPath: 'D:\\models\\big-00001-of-00003.gguf' }),
    statFile: (filePath) => { stats.push(filePath); return { size: 10 * GB }; },
  });
  assert.equal(shards.split.entries(null)[0].weights_bytes, 30 * GB);
  assert.deepEqual(stats, ['D:\\models\\big-00001-of-00003.gguf', 'D:\\models\\big-00002-of-00003.gguf', 'D:\\models\\big-00003-of-00003.gguf']);

  let time = 1000;
  let fail = true;
  let reads = 0;
  const flaky = source({ now: () => time, readHeader: () => { reads += 1; if (fail) throw new Error('locked'); return HEADER; } });
  assert.equal(flaky.split.entries(null)[0].reason, 'bad_input');
  flaky.split.entries(null);
  assert.equal(reads, 1, 'not retried on the next snapshot');
  fail = false;
  time += 30_000;
  assert.equal(flaky.split.entries(null)[0].available, true, 'tried again after 30 s');
  assert.equal(reads, 2);
});

test('the header is read once per launch, not per snapshot', () => {
  const { split, reads } = source();
  split.entries(null); split.entries(null); split.entries(gpuWith(4100, 28 * GB));
  assert.equal(reads.length, 1);
});

test('a layer count passes through; a custom or unknown placement is not available', () => {
  const layered = source({ llamaStatus: llama({ memoryLayout: { ...LAYOUT, placement: 'layers', gpuLayers: 24 } }) });
  const [entry] = layered.split.entries(null);
  assert.equal(entry.available, true);
  assert.equal(entry.basis.gpu_layers, 24);
  assert.equal(entry.weights_bytes, Math.round(FILE_BYTES * (24 / 49)));
  for (const placement of ['custom', 'unknown']) {
    const [other] = source({ llamaStatus: llama({ memoryLayout: { ...LAYOUT, placement } }) }).split.entries(null);
    assert.deepEqual([other.available, other.reason], [false, 'placement_unknown'], placement);
  }
  const [reused] = source({ llamaStatus: llama({ memoryLayout: null }) }).split.entries(null);
  assert.deepEqual([reused.available, reused.reason], [false, 'placement_unknown'], 'a reused server: launch args unknown');
});

test('not GGUF, a header the reader cannot parse, a missing key, an unknown cache type', () => {
  const notGguf = source({ llamaStatus: llama({ modelPath: 'D:\\models\\model.bin' }) }).split.entries(null)[0];
  assert.deepEqual([notGguf.available, notGguf.reason], [false, 'not_gguf']);
  const unreadable = source({ readHeader: () => { throw new Error('bad magic'); } }).split.entries(null)[0];
  assert.deepEqual([unreadable.available, unreadable.reason], [false, 'bad_input']);
  const missing = source({ header: { architecture: 'qwen3moe', kv: { 'qwen3moe.block_count': 48 } } }).split.entries(null)[0];
  assert.deepEqual([missing.available, missing.reason, missing.missing_key], [false, 'missing_key', 'qwen3moe.embedding_length']);
  const cache = source({ llamaStatus: llama({ memoryLayout: { ...LAYOUT, cacheTypeK: 'q3_k' } }) }).split.entries(null)[0];
  assert.deepEqual([cache.available, cache.reason], [false, 'bad_input']);
  const noFile = source({ statFile: () => { throw new Error('ENOENT'); } }).split.entries(null)[0];
  assert.deepEqual([noFile.available, noFile.reason], [false, 'bad_input']);
});

test('a running NInfer model is listed as not GGUF with its measured total', () => {
  const ninfer = { state: 'ready', pid: 5200, displayName: 'Qwen4 14B (NInfer)', alias: 'qwen4-14b' };
  const { split } = source({ llamaStatus: null, ninferStatus: ninfer });
  const [entry] = split.entries(gpuWith(5200, 12 * GB));
  assert.deepEqual(
    [entry.model_name, entry.engine, entry.pid, entry.available, entry.reason, entry.total_bytes, entry.other_bytes],
    ['Qwen4 14B (NInfer)', 'ninfer', 5200, false, 'not_gguf', 12 * GB, null],
  );
});

test('nothing ready, nothing listed; a starting server is not listed; a name falls back to the file name', () => {
  assert.deepEqual(source({ llamaStatus: null }).split.entries(null), []);
  assert.deepEqual(source({ llamaStatus: llama({ state: 'starting' }) }).split.entries(null), []);
  assert.deepEqual(source({ llamaStatus: llama({ pid: 0 }) }).split.entries(null), []);
  assert.equal(source({ llamaStatus: llama({ alias: '' }) }).split.entries(null)[0].model_name, 'qwen4-35b-a3b-q4_k_m');
});

test('a throwing status getter yields an empty list, never an exception', () => {
  const split = createModelMemorySplitSource({ getLlamaServerStatus: () => { throw new Error('gone'); } });
  assert.deepEqual(split.entries(null), []);
});

test('a real file whose tokenizer lists run past 4 MiB is split: only the keys before them are read', (t) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-split-')), 'big.gguf');
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; };
  const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
  const str = (v) => Buffer.concat([u64(v.length), Buffer.from(v)]);
  const numbers = Object.entries(header().kv).filter(([, v]) => typeof v === 'number');
  const tokens = 6 * 1024 * 1024; // one uint8 list, bigger than the header read ever was
  fs.writeFileSync(file, Buffer.concat([Buffer.from('GGUF'), u32(3), u64(0), u64(numbers.length + 2),
    str('general.architecture'), u32(8), str('llama'), ...numbers.flatMap(([k, v]) => [str(k), u32(4), u32(v)]),
    str('tokenizer.ggml.tokens'), u32(9), u32(0), u64(tokens), Buffer.alloc(tokens)]));
  const [entry] = createModelMemorySplitSource({ getLlamaServerStatus: () => llama({ modelPath: file }) }).entries(null);
  assert.equal(entry.available, true, entry.reason);
  assert.ok(entry.context_bytes > 0);
});
