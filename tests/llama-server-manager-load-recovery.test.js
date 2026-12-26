'use strict';

// new-test-file: llama-server-manager-runtime.test.js reached the line cap. Row 262 inside the manager:
// the model and projector pair the runtime choice reads, the bound record of a launch the build could
// not read (services/main/llama-server-load-recovery.js), and the one-shot text-only launch.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const { cleanupTrackedResources } = require('./helpers/resource-cleanup');
const { BUNDLED, KEY, TAG, entry, makeHarness, makeRuntimes } = require('./helpers/llama-manager-runtime-harness');

test.afterEach(async () => {
  await cleanupTrackedResources();
});

// Row 262: the automatic build may depend on the projector, so the launch plan, the relaunch check and
// the options all resolve the same model and projector pair, for a tag-only spec as for an explicit file.
test('the launch and the relaunch check hand the chooser the same model and projector pair', async () => {
  const runtimes = makeRuntimes();
  const projector = path.join(path.dirname(runtimes.model), 'mmproj-BF16.gguf');
  const calls = [];
  const chooser = {
    prepare: async () => 0,
    chooseFor(args) {
      calls.push(args);
      return args.projectorPath ? { binaryPath: runtimes.fork, build: 13514, label: 'b10683', reason: 'projector' } : null;
    },
  };
  const h = makeHarness({ managed: { enabled: true, perModel: { [KEY]: entry() } }, chooser });
  h.lifecycle.resolveGgufPath = () => ({ path: runtimes.model, projectorPath: projector });
  const status = await h.manager.ensureRunning({ modelTag: TAG });
  assert.deepEqual(calls[0], { modelPath: runtimes.model, projectorPath: projector }, 'a tag-only spec reads the file it will load');
  assert.equal(h.launches[0].binaryPath, runtimes.fork);
  assert.equal(h.launches[0].runtimeSource, 'auto');
  assert.equal(h.launches[0].projectorPath, projector, 'the launch carries the projector the choice was made for');
  assert.equal(status.runtimeAuto, true);
  assert.deepEqual(h.manager.resolveModelPair(TAG, ''), { modelPath: runtimes.model, projectorPath: projector });
  await h.manager.ensureRunning({ modelTag: TAG });
  assert.equal(h.launches.length, 1, 'the relaunch check reaches the same build');
  assert.deepEqual(calls.at(-1), { modelPath: runtimes.model, projectorPath: projector });

  // An explicit file pairs its own projector the same way.
  h.lifecycle.resolveProjectorPath = ({ modelPath }) => (modelPath === runtimes.model2 ? path.join(path.dirname(runtimes.model2), 'mmproj.gguf') : '');
  await h.manager.ensureRunning({ modelTag: TAG, modelPath: runtimes.model2 });
  assert.deepEqual(calls.at(-1), { modelPath: runtimes.model2, projectorPath: path.join(path.dirname(runtimes.model2), 'mmproj.gguf') });
  assert.equal(h.launches.at(-1).binaryPath, runtimes.fork);

  // Without a projector there is no projector reason: the same check moves the model back to bundled.
  h.lifecycle.resolveProjectorPath = () => '';
  const launched = h.launches.length;
  await h.manager.ensureRunning({ modelTag: TAG, modelPath: runtimes.model2 });
  assert.equal(h.launches.length, launched + 1);
  assert.equal(h.launches.at(-1).binaryPath, BUNDLED);
  assert.equal(h.manager.getStatus().runtimeAuto, false);
});

test('a saved build or the env override is never second-guessed by the projector choice', async () => {
  const runtimes = makeRuntimes();
  const calls = [];
  const chooser = { prepare: async () => 0, chooseFor(args) { calls.push(args); return { binaryPath: runtimes.other, build: 13514 }; } };
  const pinned = makeHarness({ managed: { enabled: true, perModel: { [KEY]: entry({ runtimePath: runtimes.fork, runtimeBuild: 10683 }) } }, chooser });
  pinned.lifecycle.resolveGgufPath = () => ({ path: runtimes.model, projectorPath: path.join(path.dirname(runtimes.model), 'mmproj.gguf') });
  await pinned.manager.ensureRunning({ modelTag: TAG });
  assert.equal(pinned.launches[0].binaryPath, runtimes.fork);
  assert.equal(calls.length, 0);
  const env = makeHarness({ managed: { enabled: true, perModel: { [KEY]: entry() } }, settings: { binaryOverride: runtimes.fork }, chooser });
  await env.manager.ensureRunning({ modelTag: TAG });
  assert.equal(env.launches[0].binaryPath, runtimes.fork);
  assert.equal(calls.length, 0);
});

// Row 262 D: a launch the build could not read leaves a main-only record (for a bound recovery) and a
// bounded status detail (for Copy details); the next launch or a stop retires both.
test('a build that could not read the model leaves a bound record that the next launch or a stop clears', async () => {
  const runtimes = makeRuntimes();
  const projector = path.join(path.dirname(runtimes.model), 'mmproj-BF16.gguf');
  const failOnce = new Set([0, 2]);
  const h = makeHarness({
    managed: { enabled: true, perModel: { [KEY]: entry() } },
    onStart: (_options, index) => {
      if (!failOnce.has(index)) return;
      const error = new Error('llama_server_model_unsupported:bundled:projector');
      error.projectorType = 'muse-glimmer-1.5';
      error.exitCode = 1;
      throw error;
    },
  });
  h.lifecycle.resolveProjectorPath = () => projector;
  const failed = await h.manager.ensureRunning({ modelTag: TAG, modelPath: runtimes.model });
  assert.equal(failed.lastError, 'llama_server_model_unsupported:bundled:projector');
  assert.deepEqual(failed.failureDetail, { runtimeSource: 'bundled', projectorType: 'muse-glimmer-1.5', exitCode: 1 });
  assert.equal(JSON.stringify(failed).includes(projector), false, 'the status never names the projector file');
  const record = h.manager.getLastFailure();
  assert.match(record.attempt, /^[0-9a-f]{16}$/);
  assert.deepEqual([record.modelKey, record.modelPath, record.projectorPath, record.runtimeSource, record.binaryPath],
    [KEY, runtimes.model, projector, 'bundled', BUNDLED]);
  record.attempt = 'tampered';
  assert.notEqual(h.manager.getLastFailure().attempt, 'tampered', 'callers get a copy');

  await h.manager.ensureRunning({ modelTag: TAG, modelPath: runtimes.model });
  assert.equal(h.manager.getLastFailure(), null, 'the next launch retires it');
  assert.equal(h.manager.getStatus().failureDetail, null);
  await h.manager.stop();
  await h.manager.ensureRunning({ modelTag: TAG, modelPath: runtimes.model });
  const second = h.manager.getLastFailure();
  assert.notEqual(second.attempt, record.attempt, 'each failed launch has its own attempt');
  await h.manager.stop();
  assert.equal(h.manager.getLastFailure(), null, 'a stop retires it');
  assert.equal(h.manager.getStatus().failureDetail, null);
});

test('a launch refused before any spawn retires the earlier failure record and its detail', async () => {
  const runtimes = makeRuntimes();
  const projector = path.join(path.dirname(runtimes.model), 'mmproj-BF16.gguf');
  const h = makeHarness({
    managed: { enabled: true, perModel: { [KEY]: entry() } },
    onStart: () => {
      const error = new Error('llama_server_model_unsupported:bundled:projector');
      error.projectorType = 'muse-glimmer-1.5';
      throw error;
    },
  });
  h.lifecycle.resolveProjectorPath = () => projector;
  assert.notEqual((await h.manager.ensureRunning({ modelTag: TAG, modelPath: runtimes.model })).failureDetail, null);
  h.state.managed.perModel[KEY] = entry({ runtimePath: runtimes.missing, runtimeBuild: 10683 });
  const refused = await h.manager.ensureRunning({ modelTag: TAG });
  assert.equal(refused.lastError, 'llama_server_runtime_missing:runtime');
  assert.equal(refused.failureDetail, null, 'the missing build is not described with the projector failure');
  assert.equal(h.manager.getLastFailure(), null);
});

test('other launch failures leave no bound record, and the env override is reported to main only', async () => {
  const runtimes = makeRuntimes();
  const h = makeHarness({
    managed: { enabled: true, perModel: { [KEY]: entry() } },
    onStart: () => { throw new Error('child_exited_before_ready'); },
  });
  const status = await h.manager.ensureRunning({ modelTag: TAG, modelPath: runtimes.model });
  assert.equal(status.lastError, 'child_exited_before_ready');
  assert.equal(h.manager.getLastFailure(), null);
  assert.equal(status.failureDetail, null);
  assert.equal(h.manager.binaryOverrideActive(), false);
  const env = makeHarness({ settings: { binaryOverride: runtimes.fork } });
  assert.equal(env.manager.binaryOverrideActive(), true);
});

test('a projector failure on a build reviewed to reject the chat template says so in the record and the detail', async () => {
  const runtimes = makeRuntimes();
  const projector = path.join(path.dirname(runtimes.model), 'mmproj-BF16.gguf');
  const asked = [];
  const chooser = {
    prepare: async () => 0,
    chooseFor: () => null,
    buildOf: () => 10749,
    chatTemplateVerdict: (args) => { asked.push(args); return 'rejects'; },
  };
  let reason = 'llama_server_model_unsupported:bundled:projector';
  const h = makeHarness({
    managed: { enabled: true, perModel: { [KEY]: entry() } },
    chooser,
    onStart: () => {
      const error = new Error(reason);
      error.projectorType = 'muse-glimmer-1.5';
      error.exitCode = 1;
      throw error;
    },
  });
  h.lifecycle.resolveProjectorPath = () => projector;
  const failed = await h.manager.ensureRunning({ modelTag: TAG, modelPath: runtimes.model });
  assert.deepEqual(failed.failureDetail, { runtimeSource: 'bundled', runtimeBuild: 10749, projectorType: 'muse-glimmer-1.5', exitCode: 1, chatTemplate: 'rejects' });
  assert.equal(h.manager.getLastFailure().chatTemplate, 'rejects');
  assert.deepEqual(asked, [{ binaryPath: BUNDLED, modelPath: runtimes.model, projectorType: 'muse-glimmer-1.5' }]);
  // Only a projector failure asks: another unsupported part is its own fix.
  reason = 'llama_server_model_unsupported:bundled:chat_template';
  const other = await h.manager.ensureRunning({ modelTag: TAG, modelPath: runtimes.model });
  assert.equal(other.failureDetail.chatTemplate, undefined);
  assert.equal(asked.length, 1);
});

// Row 262 E: "Load text only once" arms the next launch of one model to run without its projector.
// A text turn keeps that server; a stop, a restart, a switch or a failure brings the projector back.
test('a text-only arm launches without the projector once and nothing persists it', async () => {
  const runtimes = makeRuntimes();
  const projector = path.join(path.dirname(runtimes.model), 'mmproj-BF16.gguf');
  const chooser = {
    prepare: async () => 0,
    chooseFor: (args) => (args.projectorPath ? { binaryPath: runtimes.fork, build: 13514, label: 'b10683', reason: 'projector' } : null),
  };
  let failNext = false;
  const h = makeHarness({
    managed: { enabled: true, perModel: { [KEY]: entry() } },
    chooser,
    onStart: () => { if (failNext) { failNext = false; throw new Error('llama_server_exited:1'); } },
  });
  h.lifecycle.resolveGgufPath = () => ({ path: runtimes.model, projectorPath: projector });
  const saved = JSON.stringify(h.state.managed);

  assert.equal(h.manager.armTextOnce(TAG), true);
  const status = await h.manager.ensureRunning({ modelTag: TAG });
  assert.equal(h.launches[0].projectorPath, '', 'an explicit empty projector, never auto-discovered');
  assert.equal(h.launches[0].binaryPath, BUNDLED, 'the build is chosen for the text launch');
  assert.deepEqual([status.textOnly, status.mmproj], [true, '']);

  // The text turns that follow keep it: no relaunch for the projector or for the projector's build.
  await h.manager.ensureRunning({ modelTag: TAG });
  await h.manager.ensureRunning(null);
  assert.equal(h.launches.length, 1);
  assert.equal(JSON.stringify(h.state.managed), saved, 'nothing is saved');

  // A stop brings the projector back.
  await h.manager.stop();
  assert.equal(h.manager.getStatus().textOnly, false);
  await h.manager.ensureRunning({ modelTag: TAG });
  assert.deepEqual([h.launches.at(-1).projectorPath, h.launches.at(-1).binaryPath, h.manager.getStatus().textOnly], [projector, runtimes.fork, false]);

  // A restart drops an arm, and so does a launch of another model.
  h.manager.armTextOnce(TAG);
  await h.manager.restart();
  assert.equal(h.launches.at(-1).projectorPath, projector);
  h.manager.armTextOnce('another-model');
  await h.manager.stop();
  await h.manager.ensureRunning({ modelTag: TAG });
  assert.equal(h.launches.at(-1).projectorPath, projector, 'an arm for another model is not this one');

  // A failed text-only launch consumes the arm: the next launch carries the projector.
  await h.manager.stop();
  h.manager.armTextOnce(TAG);
  failNext = true;
  const failed = await h.manager.ensureRunning({ modelTag: TAG });
  assert.deepEqual([failed.state, failed.textOnly, h.launches.at(-1).projectorPath], ['stopped', false, '']);
  await h.manager.ensureRunning({ modelTag: TAG });
  assert.equal(h.launches.at(-1).projectorPath, projector);
  assert.equal(JSON.stringify(h.state.managed), saved);
});
