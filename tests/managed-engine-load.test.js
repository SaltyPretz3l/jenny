'use strict';

// new-test-file: managed-engine-load.js had no test file of its own
// The model lifecycle a managed server's state changes imply (llama-server,
// NInfer, Strata) and the transition marker a model switch holds.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  beginModelTransition, claimManagedEngineLoad, isModelTransitionActive, managedLoadPatch,
} = require('../services/backend/managed-engine-load');

const STARTED_AT = Date.parse('2026-12-07T10:00:00.000Z');

function applyPatch(service, patch) {
  if (patch) service._modelLifecycle = { ...service._modelLifecycle, ...patch };
  return patch;
}

test('NInfer starting then llama-server stopped keeps the NInfer load and its clock', () => {
  const service = { _modelLifecycle: { state: 'unloaded' } };
  const loading = applyPatch(service, managedLoadPatch(service, { state: 'starting', alias: 'qwen3.8-27b', changedAt: STARTED_AT }, 'ninfer'));
  assert.equal(loading.state, 'loading');
  assert.equal(loading.engine, 'openai-compatible');
  assert.equal(managedLoadPatch(service, { state: 'stopped', alias: 'gemma4:12b', lastError: '' }, 'llama-server'), null);
  assert.equal(managedLoadPatch(service, { state: 'stopped', alias: 'gemma4:12b', lastError: 'stop_unconfirmed' }, 'llama-server'), null);
  assert.equal(service._managedEngineLoad.kind, 'ninfer');
  assert.equal(service._modelLifecycle.state, 'loading');
  assert.equal(service._modelLifecycle.requested_model, 'qwen3.8-27b');
});

test('Strata starting is not wiped by the lower servers stopping, and its own stop is', () => {
  const service = { _modelLifecycle: { state: 'unloaded' } };
  applyPatch(service, managedLoadPatch(service, { state: 'starting', alias: 'inkling-2-mini', changedAt: STARTED_AT }, 'strata'));
  assert.equal(managedLoadPatch(service, { state: 'stopped', alias: 'qwen3.8-27b' }, 'ninfer'), null);
  assert.equal(managedLoadPatch(service, { state: 'stopped', alias: 'gemma4:12b' }, 'llama-server'), null);
  assert.equal(service._managedEngineLoad.kind, 'strata');
  assert.equal(managedLoadPatch(service, { state: 'stopped', alias: 'inkling-2-mini' }, 'strata').state, 'unloaded');
  assert.equal(service._managedEngineLoad, null);
});

test('a starting status replaces a live marker of any other kind', () => {
  const service = { _modelLifecycle: { state: 'unloaded' } };
  applyPatch(service, managedLoadPatch(service, { state: 'starting', alias: 'gemma4:12b', changedAt: STARTED_AT }, 'llama-server'));
  const next = applyPatch(service, managedLoadPatch(service, { state: 'starting', alias: 'qwen3.8-27b', changedAt: STARTED_AT + 5000 }, 'ninfer'));
  assert.equal(next.requested_model, 'qwen3.8-27b');
  assert.equal(service._managedEngineLoad.kind, 'ninfer');
  assert.equal(service._managedEngineLoad.model, 'qwen3.8-27b');
});

for (const [kind, model] of [['ninfer', 'qwen3.8-27b'], ['strata', 'inkling-2-mini']]) {
  test(`${kind} starting then ready hands its started_at to the init that confirms it`, () => {
    const service = { _modelLifecycle: { state: 'unloaded' } };
    const loading = applyPatch(service, managedLoadPatch(service, { state: 'starting', alias: model, changedAt: STARTED_AT }, kind));
    assert.equal(loading.started_at, new Date(STARTED_AT).toISOString());
    assert.equal(managedLoadPatch(service, { state: 'ready', alias: model }, kind), null);
    assert.equal(service._managedEngineLoad.serverReady, true);
    const claimed = claimManagedEngineLoad(service, model, 'openai-compatible');
    assert.equal(claimed.started_at, new Date(STARTED_AT).toISOString());
    assert.equal(claimed.model, model);
    assert.equal(service._managedEngineLoad, null);
  });

  test(`${kind} starting then stopped with an error is an unavailable load`, () => {
    const service = { _modelLifecycle: { state: 'unloaded' } };
    applyPatch(service, managedLoadPatch(service, { state: 'starting', alias: model, changedAt: STARTED_AT }, kind));
    const patch = managedLoadPatch(service, { state: 'stopped', alias: model, lastError: `${kind}_readiness_timeout` }, kind);
    assert.equal(patch.state, 'unavailable');
    assert.equal(patch.failure.model, model);
    assert.equal(patch.failure.engine, 'openai-compatible');
  });
}

test('the transition marker nests, ends once, and never goes below zero', () => {
  const service = {};
  assert.equal(isModelTransitionActive(service), false);
  assert.equal(isModelTransitionActive(null), false);
  const outer = beginModelTransition(service);
  const inner = beginModelTransition(service);
  assert.equal(isModelTransitionActive(service), true);
  inner();
  inner();
  assert.equal(isModelTransitionActive(service), true);
  outer();
  assert.equal(isModelTransitionActive(service), false);
  outer();
  assert.equal(service._modelTransitionDepth, 0);
});

// Row 262 D: the managed llama-server's bounded facts ride on the failure for Copy details.
test('a build that could not read the model carries its bounded detail into the failure', () => {
  const service = { _modelLifecycle: { state: 'unloaded' } };
  applyPatch(service, managedLoadPatch(service, { state: 'starting', alias: 'glimmer', changedAt: STARTED_AT }, 'llama-server'));
  const patch = managedLoadPatch(service, {
    state: 'stopped', alias: 'glimmer', lastError: 'llama_server_model_unsupported:bundled:projector',
    failureDetail: { runtimeSource: 'bundled', runtimeBuild: 10749, projectorType: 'muse-glimmer-1.5', exitCode: 1, path: 'C:\\x' },
  }, 'llama-server');
  assert.deepEqual(patch.failure.detail, { runtime_source: 'bundled', runtime_build: 10749, projector_type: 'muse-glimmer-1.5', exit_code: 1 });
  assert.equal(JSON.stringify(patch.failure).includes('C:'), false);
});

test('a start that was called off leaves no failure behind', () => {
  const service = {};
  service._modelLifecycle = managedLoadPatch(service, { state: 'starting', alias: 'glimmer' });
  const patch = managedLoadPatch(service, { state: 'stopped', alias: 'glimmer', lastError: 'readiness_aborted' });
  assert.deepEqual(patch, { state: 'unloaded', status: '', percent: 0 });
});
