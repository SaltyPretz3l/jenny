'use strict';

// Row 187 W2: what a managed llama-server was launched with, read back from its final argv, so the
// GPU memory split can say how many layers and how big a context cache sit on the card.
const test = require('node:test');
const assert = require('node:assert/strict');

const { cacheTypeBytes, launchMemoryLayout } = require('../services/backend/llama-server-launch-layout');

test('the memory plan\'s own args for a model that fits: every layer on the GPU, q8_0 cache', () => {
  const layout = launchMemoryLayout(['-np', '1', '-ctk', 'q8_0', '-ctv', 'q8_0', '-ngl', 'all', '--fit-target', '1024']);
  assert.deepEqual(layout, { placement: 'all', gpuLayers: null, cacheTypeK: 'q8_0', cacheTypeV: 'q8_0' });
});

test('a layer count is kept; -1 and 999 mean every layer; the last occurrence wins, as in llama.cpp', () => {
  assert.deepEqual(launchMemoryLayout(['-np', '1', '--n-gpu-layers', '30']), { placement: 'layers', gpuLayers: 30, cacheTypeK: 'f16', cacheTypeV: 'f16' });
  assert.equal(launchMemoryLayout(['-np', '1', '-ngl', '-1']).placement, 'all');
  assert.equal(launchMemoryLayout(['-np', '1', '--gpu-layers', '999']).placement, 'all');
  assert.equal(launchMemoryLayout(['-np', '1', '-ngl', '20', '-ngl', '12']).gpuLayers, 12);
  assert.equal(launchMemoryLayout(['-np', '1', '-ngl=8']).gpuLayers, 8, 'the --flag=value form');
});

test('a spill plan (no -ngl, llama.cpp fits by itself), auto, or a custom placement is unknown or custom', () => {
  assert.equal(launchMemoryLayout(['-np', '1', '-ctk', 'q8_0', '-ctv', 'q8_0', '--fit-target', '1024']).placement, 'unknown');
  assert.equal(launchMemoryLayout(['-np', '1', '-ngl', 'auto']).placement, 'unknown');
  assert.equal(launchMemoryLayout(['-np', '1', '-ngl', 'all', '--n-cpu-moe', '12']).placement, 'custom');
  assert.equal(launchMemoryLayout(['-np', '1', '-ngl', 'all', '-ot', 'exps=CPU']).placement, 'custom');
  assert.equal(launchMemoryLayout(['-np', '1', '-ngl', 'all', '--tensor-split', '1,1']).placement, 'custom');
  assert.equal(launchMemoryLayout(['-np', '1', '-ngl', 'all', '-cmoe']).placement, 'custom');
  assert.equal(launchMemoryLayout(['-np', '1', '-ngl', 'lots']).placement, 'unknown');
  assert.equal(launchMemoryLayout(['-ngl', 'all', '-nkvo']).placement, 'custom', 'the cache stays in system memory');
  assert.equal(launchMemoryLayout(['-ngl', 'all', '--device', 'CUDA0,CUDA1']).placement, 'custom', 'two cards');
  assert.equal(launchMemoryLayout(['-ngl', 'all', '-dev', 'CUDA0']).placement, 'all', 'one card is the plain case');
});

test('a draft model on the GPU is named, resolved beside the engine; one kept off the card is not', () => {
  const path = require('node:path');
  const engine = path.resolve('engines', 'llama-server.exe');
  assert.equal(launchMemoryLayout(['-ngl', 'all', '-md', 'draft.gguf'], engine).draftPath, path.resolve('engines', 'draft.gguf'));
  assert.equal(launchMemoryLayout(['-ngl', 'all', '-md', 'draft.gguf']).draftPath, undefined, 'relative to an unknown engine');
  assert.equal(launchMemoryLayout(['-ngl', 'all', '--model-draft', 'draft.gguf', '-ngld', '0'], engine).draftPath, undefined);
  assert.equal(launchMemoryLayout(['-ngl', 'all', '--no-mmproj-offload']).projectorOffGpu, true);
});

test('an unrelated --flag=value is not a placement: --fit=off or a template kwarg leaves every layer on the GPU', () => {
  assert.equal(launchMemoryLayout(['-ngl', 'all', '--fit=off', '--chat-template-kwargs={"x":1}']).placement, 'all');
  assert.equal(launchMemoryLayout(['-ngl', 'all', '--n-cpu-moe=4']).placement, 'custom', 'a known flag in = form still counts');
});

test('cache types default to f16 (llama.cpp\'s default) and are lower-cased', () => {
  const layout = launchMemoryLayout(['-np', '1', '-ngl', 'all', '--cache-type-k', 'Q4_0']);
  assert.equal(layout.cacheTypeK, 'q4_0');
  assert.equal(layout.cacheTypeV, 'f16');
});

test('junk in, a layout out: never throws, a flag with no value is ignored', () => {
  assert.equal(launchMemoryLayout(null).placement, 'unknown');
  assert.equal(launchMemoryLayout(['-ngl']).placement, 'unknown');
  assert.equal(launchMemoryLayout(['-ngl', '--cache-type-k', 'q8_0']).cacheTypeK, 'q8_0', 'a flag is not taken as a value');
  assert.equal(launchMemoryLayout([42, null, '-ngl', 'all', '-np', '1']).placement, 'all');
});

test('bytes per cached value: f16 2, q8_0 34/32, q4_0 18/32; K and V averaged; an unknown type is null', () => {
  assert.equal(cacheTypeBytes('f16', 'f16'), 2);
  assert.equal(cacheTypeBytes('q8_0', 'q8_0'), 1.0625);
  assert.equal(cacheTypeBytes('q4_0', 'q4_0'), 0.5625);
  assert.equal(cacheTypeBytes('q8_0', 'f16'), (1.0625 + 2) / 2);
  assert.equal(cacheTypeBytes('f32', 'bf16'), 3);
  assert.equal(cacheTypeBytes('q3_k', 'f16'), null);
});
