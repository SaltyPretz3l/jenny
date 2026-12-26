'use strict';

// Row 38 item 1 (variant B): one reading of a classified model-load failure
// for the library row, the composer and Diagnostics.
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  causePhrase, causeSentence, engineLabel, failureDetails, readModelLoadFailure, recoveryActions, retryContext,
} = require('../renderer/shared/model-load-failure');

function backend(failure, phase = 'model_unavailable') {
  return { phase, model_lifecycle: { state: 'unavailable', requested_model: 'qwen3:8b', engine: 'ollama', failure } };
}

const OOM = { cause: 'out_of_memory', message: 'model requires more system memory', context: 40960, at: '2026-10-07T12:00:00.000Z', engine: 'ollama', model: 'qwen3:8b' };

test('readModelLoadFailure reads the failure only in the unavailable phase and only when classified', () => {
  const read = readModelLoadFailure(backend(OOM));
  assert.deepEqual(read, OOM);
  assert.equal(readModelLoadFailure(backend(OOM, 'ready')), null, 'a ready backend has no failure to tell');
  assert.equal(readModelLoadFailure(backend({ ...OOM, cause: 'bogus' })), null);
  assert.equal(readModelLoadFailure(backend(null)), null);
  assert.equal(readModelLoadFailure(null), null);
  const unnamed = readModelLoadFailure(backend({ ...OOM, model: '', context: -1 }));
  assert.equal(unnamed.model, 'qwen3:8b', 'the requested model names an unnamed failure');
  assert.equal(unnamed.context, null);
});

test('plain words and the matching recovery follow the cause', () => {
  assert.equal(causeSentence(OOM), 'Not enough memory to load it. A smaller context needs less.');
  assert.equal(causePhrase(OOM), 'not enough memory');
  assert.deepEqual(recoveryActions(OOM), ['loadSmaller', 'showFits']);
  assert.deepEqual(recoveryActions({ ...OOM, context: 4096 }), ['showFits'], 'nothing smaller than the lowest step');
  assert.deepEqual(recoveryActions({ ...OOM, context: null }), ['loadSmaller', 'showFits'], 'unknown attempt: offer 8K');
  const unreachable = { ...OOM, cause: 'engine_unreachable' };
  assert.equal(causeSentence(unreachable), "Ollama isn't responding.");
  assert.deepEqual(recoveryActions(unreachable), ['diagnostics', 'retry']);
  const timeout = { ...OOM, cause: 'timeout', engine: 'openai-compatible' };
  assert.equal(causeSentence(timeout), 'Loading took too long and was stopped.');
  assert.deepEqual(recoveryActions(timeout), ['retry']);
  const other = { ...OOM, cause: 'other', message: 'unexpected EOF' };
  assert.equal(causeSentence(other), 'Ollama: unexpected EOF');
  assert.equal(causePhrase(other), 'unexpected EOF');
  assert.deepEqual(recoveryActions(other), ['retry', 'copyDetails']);
  // Row 262 E: a build that could not read the projector also offers the model's text without it.
  assert.deepEqual(recoveryActions({ ...other, message: 'llama_server_model_unsupported:bundled:projector' }), ['retry', 'textOnce', 'copyDetails']);
  assert.deepEqual(recoveryActions({ ...other, message: 'llama_server_model_unsupported:custom:chat_template' }), ['retry', 'copyDetails']);
  assert.equal(causeSentence({ ...other, message: '', engine: 'openai-compatible' }), 'llama-server could not load it.');
  // Row 54: a stamped record names the managed server it belonged to on every surface.
  assert.equal(causeSentence({ ...other, message: '', engine: 'openai-compatible', managed: 'ninfer' }), 'NInfer could not load it.');
  assert.equal(causePhrase({ ...unreachable, engine: 'openai-compatible', managed: 'ninfer' }), "NInfer isn't responding");
  assert.equal(causeSentence({ ...unreachable, engine: 'openai-compatible', managed: 'llama-server' }), "llama-server isn't responding.");
});

test('readModelLoadFailure keeps the managed stamp and drops an unknown one', () => {
  const stamped = readModelLoadFailure(backend({ ...OOM, engine: 'openai-compatible', managed: 'ninfer' }));
  assert.equal(stamped.managed, 'ninfer');
  assert.equal(Object.hasOwn(readModelLoadFailure(backend({ ...OOM, managed: 'vllm' })), 'managed'), false);
});

test('the memory retry picks the Tune step under the attempted context, 8K when unknown or small', () => {
  assert.equal(retryContext(OOM), 32768);
  assert.equal(retryContext({ ...OOM, context: 8192 }), 4096);
  assert.equal(retryContext({ ...OOM, context: 4096 }), 8192);
  assert.equal(retryContext({ ...OOM, context: null }), 8192);
  assert.equal(retryContext({ ...OOM, context: 5000 }), 4096);
});

test('copy details lists the facts one per line and skips empty ones', () => {
  assert.equal(failureDetails(OOM), [
    'model: qwen3:8b', 'engine: ollama', 'cause: out_of_memory', 'context: 40960',
    'at: 2026-10-07T12:00:00.000Z', 'message: model requires more system memory',
  ].join('\n'));
  assert.equal(failureDetails({ ...OOM, context: null, at: '', message: '' }), 'model: qwen3:8b\nengine: ollama\ncause: out_of_memory');
});

test('engineLabel names NInfer for the openai-compatible engine only when the snapshot says it serves', () => {
  const ninfer = { runtime: { managed_server: { kind: 'ninfer', state: 'ready' } } };
  const llama = { runtime: { managed_server: { kind: 'llama-server', state: 'ready' } } };
  assert.equal(engineLabel('openai-compatible', ninfer), 'NInfer');
  assert.equal(engineLabel('openai-compatible', llama), 'llama-server');
  assert.equal(engineLabel('openai-compatible'), 'llama-server');
  assert.equal(engineLabel('openai-compatible', { runtime: { managed_server: null } }), 'llama-server');
  assert.equal(engineLabel('ollama', ninfer), 'Ollama');
  // The record's own stamp beats the live snapshot: a NInfer failure stays NInfer after a llama-server fallback.
  assert.equal(engineLabel('openai-compatible', llama, 'ninfer'), 'NInfer');
  assert.equal(engineLabel('openai-compatible', ninfer, 'llama-server'), 'llama-server');
  assert.equal(engineLabel('openai-compatible', ninfer, 'vllm'), 'NInfer', 'an unknown stamp falls back to the snapshot');
  // Row 200: a Strata stamp or snapshot is named Strata.
  assert.equal(engineLabel('openai-compatible', llama, 'strata'), 'Strata');
  assert.equal(engineLabel('openai-compatible', { runtime: { managed_server: { kind: 'strata', state: 'ready' } } }), 'Strata');
});

test('a load refused because other programs hold the card names them, and offers a retry before models that fit', () => {
  const read = readModelLoadFailure(backend({ ...OOM, gpu_holders: [{ program: 'llama-server.exe', mb: 11082 }, { program: 'game.exe', mb: 2048 }, { program: '', mb: 9 }] }));
  assert.equal(causeSentence(read), 'Other programs are using the GPU memory it needs: llama-server.exe (10.8 GB), game.exe (2.0 GB). Close them, then load it again.');
  assert.equal(causePhrase(read), 'llama-server.exe is using the GPU memory');
  assert.deepEqual(recoveryActions(read), ['retry', 'showFits']);
  assert.match(failureDetails(read), /\ngpu_holders: llama-server\.exe \(10\.8 GB\), game\.exe \(2\.0 GB\)$/);
  for (const gpu_holders of [null, 'x', [], [{}], [{ program: 'a', mb: 'b' }]]) {
    assert.deepEqual(recoveryActions(readModelLoadFailure(backend({ ...OOM, gpu_holders }))), ['loadSmaller', 'showFits']);
  }
});

test('row 197 R3b: a failure the Live tab caused names the program and offers to stop it before a retry', () => {
  const live = { ...OOM, engine: 'openai-compatible', live_run: { project_id: 'proj-1', program: 'game.exe' } };
  const read = readModelLoadFailure(backend(live));
  assert.deepEqual(read.liveRun, { projectId: 'proj-1', program: 'game.exe' });
  assert.equal(Object.hasOwn(read, 'live_run'), false);
  assert.equal(causePhrase(read), 'game.exe from the Live tab is using the GPU');
  assert.equal(causeSentence(read), 'game.exe, started from the Live tab, is using the GPU memory this model needs.');
  // A smaller context does not help when another program holds the card, whatever the cause.
  for (const cause of ['out_of_memory', 'other', 'timeout', 'engine_unreachable']) {
    assert.deepEqual(recoveryActions({ ...read, cause }), ['stopLiveRun', 'retry'], cause);
  }
  assert.match(failureDetails(read), /^model: qwen3:8b\nengine: openai-compatible\ncause: out_of_memory\n/);
  assert.match(failureDetails(read), /\nlive_run: game\.exe$/);
  // A malformed record reads as an ordinary failure.
  for (const live_run of [null, 'x', {}, { project_id: 'p' }, { program: 'a' }, { project_id: 7, program: 'a' }]) {
    const plain = readModelLoadFailure(backend({ ...OOM, live_run }));
    assert.equal(Object.hasOwn(plain, 'liveRun'), false, JSON.stringify(live_run));
    assert.deepEqual(recoveryActions(plain), ['loadSmaller', 'showFits']);
  }
});

test('row 262 D: copy details adds the managed build facts that survive the reader, after the base facts', () => {
  const failure = {
    cause: 'other', message: 'llama_server_model_unsupported:bundled:projector', at: '2026-12-21T13:51:15.000Z',
    engine: 'openai-compatible', model: 'muse-glimmer-1.5-30b-uncensored-q5_k_m',
    detail: { runtime_source: 'bundled', runtime_build: 10749, projector_type: 'muse-glimmer-1.5', exit_code: 1, path: 'C:\\x' },
  };
  const read = readModelLoadFailure(backend(failure));
  assert.deepEqual(read.detail, { runtime_source: 'bundled', runtime_build: 10749, projector_type: 'muse-glimmer-1.5', exit_code: 1 });
  assert.equal(failureDetails(read), [
    'model: muse-glimmer-1.5-30b-uncensored-q5_k_m', 'engine: openai-compatible', 'cause: other',
    'at: 2026-12-21T13:51:15.000Z', 'message: llama_server_model_unsupported:bundled:projector',
    'runtime_source: bundled', 'runtime_build: 10749', 'projector_type: muse-glimmer-1.5', 'exit_code: 1',
  ].join('\n'));
  assert.equal(readModelLoadFailure(backend({ ...failure, detail: { projector_type: '<b>' } })).detail, undefined);
  // A build reviewed to reject the chat template too: Copy details says so, and text only is not offered.
  const template = readModelLoadFailure(backend({ ...failure, detail: { runtime_build: 10749, chat_template: 'rejects' } }));
  assert.deepEqual(template.detail, { runtime_build: 10749, chat_template: 'rejects' });
  assert.match(failureDetails(template), /\nchat_template: rejects$/);
  assert.deepEqual(recoveryActions(template), ['retry', 'copyDetails']);
  assert.deepEqual(recoveryActions(read), ['retry', 'textOnce', 'copyDetails']);
  assert.equal(readModelLoadFailure(backend({ ...failure, detail: { chat_template: 'reads' } })).detail, undefined);
});

test('a cloud engine is named as a person names it, and its model without the routing prefix (owner, 2026-12-25)', () => {
  const { cloudEngineName, plainModelId } = require('../renderer/shared/model-load-failure');
  const { API_PROVIDER_PRESETS } = require('../services/backend/api-provider-presets');
  for (const preset of API_PROVIDER_PRESETS) {
    assert.equal(cloudEngineName('api-provider', `api-provider/${preset.id}/some/model`), preset.label, 'the renderer copy equals the preset');
  }
  assert.equal(cloudEngineName('api-provider', 'api-provider/gate-endpoint/gate-model'), 'Gate endpoint', 'a custom endpoint');
  assert.equal(cloudEngineName('api-provider', ''), 'API provider');
  assert.deepEqual(['chatgpt', 'codex-cli', 'ollama', ''].map((engine) => cloudEngineName(engine)), ['ChatGPT', 'Codex CLI', '', '']);
  assert.equal(plainModelId('api-provider/openrouter/openai/gpt-6-luna'), 'openai/gpt-6-luna');
  assert.equal(plainModelId('qwen3:8b'), 'qwen3:8b');
});
