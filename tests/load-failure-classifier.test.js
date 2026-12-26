'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyLoadFailure, buildLoadFailure } = require('../services/backend/load-failure-classifier');

test('load failure classification mirrors runtime causes and precedence', () => {
  for (const [message, cause] of [
    ['model requires more system memory (7.2 GiB) than is available (5.9 GiB)', 'out_of_memory'],
    ['Could not connect to Ollama at 127.0.0.1:11434', 'engine_unreachable'],
    ['request timed out', 'timeout'], ['unexpected EOF', 'other'],
    ['CUDA error', 'out_of_memory'], ['cudaMalloc failed', 'out_of_memory'], ['VRAM exhausted', 'out_of_memory'],
  ]) assert.equal(classifyLoadFailure(message), cause);
  assert.equal(classifyLoadFailure('memory', { timedOut: true, unreachable: true }), 'timeout');
  assert.equal(classifyLoadFailure('memory', { unreachable: true }), 'engine_unreachable');
});

test('failure payload bounds and redacts its message and normalizes unknown shapes', () => {
  const failure = buildLoadFailure({ cause: 'other', message: 'failed /home/private/model.gguf C:\\private\\model.gguf ' + 'x'.repeat(300), context: 8192, engine: 'ollama', model: 'qwen3:8b' });
  assert.equal(failure.message.length, 240);
  assert.equal(failure.message.includes('private'), false);
  assert.equal(failure.context, 8192);
  assert.ok(Number.isFinite(Date.parse(failure.at)));
  assert.equal(buildLoadFailure({ unknown: true }), null);
  assert.equal(buildLoadFailure(null), null);
});

test('the managed server stamp is kept only for a known kind and omitted otherwise (row 54)', () => {
  const base = { cause: 'engine_unreachable', message: 'connection refused', engine: 'openai-compatible', model: 'qwen3.8-27b-nvfp4' };
  assert.equal(buildLoadFailure({ ...base, managed: 'ninfer' }).managed, 'ninfer');
  assert.equal(buildLoadFailure({ ...base, managed: 'llama-server' }).managed, 'llama-server');
  for (const managed of ['vllm', '', 7, null, { kind: 'ninfer' }]) {
    assert.equal(Object.hasOwn(buildLoadFailure({ ...base, managed }), 'managed'), false, String(managed));
  }
  assert.equal(Object.hasOwn(buildLoadFailure(base), 'managed'), false);
});

test('row 197 R3b: a live run record is kept only when valid, and older records keep their shape', () => {
  const base = { cause: 'out_of_memory', message: 'vram_in_use', engine: 'openai-compatible', model: 'qwen3.8-27b-nvfp4', at: '2026-11-24T10:00:00.000Z' };
  const plain = buildLoadFailure(base);
  assert.deepEqual(plain, { cause: 'out_of_memory', message: 'vram_in_use', context: null, at: base.at, engine: 'openai-compatible', model: 'qwen3.8-27b-nvfp4' });
  assert.deepEqual(buildLoadFailure({ ...base, live_run: { project_id: 'p1', program: 'game.exe', extra: 1 } }).live_run, { project_id: 'p1', program: 'game.exe' });
  for (const live_run of [null, 'x', [], {}, { project_id: 'p1' }, { program: 'a' }, { project_id: '', program: 'a' },
    { project_id: 'p1', program: '  ' }, { project_id: 7, program: 'a' }, { project_id: 'p'.repeat(201), program: 'a' }, { project_id: 'p', program: 'a'.repeat(201) }]) {
    assert.deepEqual(buildLoadFailure({ ...base, live_run }), plain, JSON.stringify(live_run));
  }
});

test('row 262 D: a detail keeps only known, well-formed fields, and none at all keeps the old shape', () => {
  const base = { cause: 'other', message: 'llama_server_model_unsupported:custom:projector', engine: 'openai-compatible', model: 'glimmer' };
  assert.deepEqual(buildLoadFailure({ ...base, detail: { runtimeSource: 'saved', runtimeBuild: 13514, projectorType: 'muse-glimmer-1.5', exitCode: -1 } }).detail,
    { runtime_source: 'saved', runtime_build: 13514, projector_type: 'muse-glimmer-1.5', exit_code: -1 });
  assert.deepEqual(buildLoadFailure({ ...base, detail: { chatTemplate: 'rejects' } }).detail, { chat_template: 'rejects' });
  assert.deepEqual(buildLoadFailure({ ...base, detail: { chat_template: 'rejects' } }).detail, { chat_template: 'rejects' }, 'idempotent');
  assert.equal(buildLoadFailure({ ...base, detail: { chat_template: 'reads' } }).detail, undefined, 'only the reviewed rejection');
  assert.deepEqual(buildLoadFailure({ ...base, detail: { runtimeSource: 'C:\\evil', runtimeBuild: 0, projectorType: '<img src=x>', exitCode: 1.5, stderr: 'x' } }).detail, undefined);
  assert.deepEqual(buildLoadFailure({ ...base, detail: { projectorType: 'Muse-Glimmer' } }).detail, undefined, 'lowercase types only');
  assert.equal('detail' in buildLoadFailure(base), false);
  const built = buildLoadFailure({ ...base, detail: { runtimeSource: 'auto', runtimeBuild: 13514, exitCode: 1 } });
  assert.deepEqual(buildLoadFailure(built).detail, built.detail, 'a built failure passed through again keeps its detail');
  assert.equal('detail' in buildLoadFailure({ ...base, detail: ['bundled'] }), false);
});
