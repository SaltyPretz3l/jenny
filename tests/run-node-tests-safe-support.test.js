'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const safeRunnerSupport = require('../scripts/run-node-tests-safe-support');

test('Electron source detection is Windows-specific and catches direct imports', () => {
  assert.equal(
    safeRunnerSupport.isElectronBackedTestSource("const { app } = require('electron');", 'win32'),
    true
  );
  assert.equal(
    safeRunnerSupport.isElectronBackedTestSource("const { _electron } = require('playwright-core');", 'win32'),
    true
  );
  assert.equal(
    safeRunnerSupport.isElectronBackedTestSource("const { app } = require('electron');", 'linux'),
    false
  );
});

test('parallel-only drops hosted-unsafe suites while local runs retain sequential-risk coverage', () => {
  const hostedUnsafe = [
    'tests/attachment-asset-store.test.js',
    'tests/background-job-tracker.test.js',
    'tests/chatgpt-auth-service.test.js',
    'tests/codex-cli-runtime-service.test.js',
    'tests/desktop-shortcut.test.js',
    'tests/electron-session-store-migration.test.js',
    'tests/gui-smoke-harness-launch-failure.test.js',
    'tests/managed-sidecar/managed-model-acquisition.test.js',
    'tests/process-utils.test.js',
    'tests/renderer-chat-segment-text-blanking.test.js',
    'tests/renderer-chat-stream-repaint.test.js',
    'tests/renderer-home-followups.test.js',
    'tests/renderer-ide-editor.test.js',
    'tests/renderer-ide-map-atlas-layout.test.js',
    'tests/renderer-proactive.test.js',
    'tests/renderer-stream-handler-buffering.test.js',
    'tests/renderer-stream-reveal.test.js',
    'tests/run-node-tests-safe.test.js',
    'tests/setup/setup-orchestrator.test.js',
    'tests/sidecar-manager.test.js',
    'tests/uninstall-script.test.js',
    'tests/update-service.test.js',
    'tests/vllm-process-manager-dark-paths.test.js',
    'tests/workspace-ide-gitdir.test.js',
    'tests/workspace-pty-spawn.test.js',
    'tests/workspace-test-runner-runner.test.js',
  ];
  for (const file of hostedUnsafe) {
    assert.equal(safeRunnerSupport.isStableLaneExcludedPath(file), true, file);
  }
  assert.equal(
    safeRunnerSupport.isStableLaneExcludedPath('tests/repo-hygiene.test.js'),
    false
  );

  const childArgs = [...hostedUnsafe, 'tests/repo-hygiene.test.js'];
  const hosted = safeRunnerSupport.selectRunGroups({ childArgs, parallelOnly: true });
  assert.deepEqual(hosted.parallelArgs, ['tests/repo-hygiene.test.js']);
  assert.deepEqual(hosted.sequentialArgs, []);

  const local = safeRunnerSupport.selectRunGroups({ childArgs, parallelOnly: false });
  assert.deepEqual(local.parallelArgs, childArgs);
  assert.deepEqual(local.sequentialArgs, []);
});

test('pure-unit batch classifier accepts stateless unit tests and rejects stateful ones', () => {
  const pureBatch = require('../scripts/run-node-tests-safe-pure-batch');
  const pureSource = "const test = require('node:test');\nconst assert = require('node:assert/strict');\ntest('adds', () => assert.equal(1 + 1, 2));\n";
  assert.equal(pureBatch.isPureUnitTestSource(pureSource), true);
  assert.equal(pureBatch.isPureUnitTestSource(pureSource + "const { JSDOM } = require('jsdom');\n"), false);
  assert.equal(pureBatch.isPureUnitTestSource(pureSource + "const { spawn } = require('child_process');\n"), false);
  assert.equal(pureBatch.isPureUnitTestSource(pureSource + "process.env.FOO = '1';\n"), false);
  assert.equal(pureBatch.isPureUnitTestSource(pureSource + "globalThis.x = 1;\n"), false);
  assert.equal(pureBatch.isPureUnitTestSource(pureSource + "t.mock.timers.enable();\n"), false);
  assert.equal(pureBatch.isPureUnitTestSource(pureSource + "require('electron');\n"), false);

  const partitioned = pureBatch.partitionPureBatches(
    ['tests/log-entry-normalizer.test.js', 'tests/board-canvas-format.test.js', 'tests/run-node-tests-safe.test.js'],
    { batchSize: 2, verifyOrder: true }
  );
  assert.deepEqual(partitioned.pureFiles, ['tests/log-entry-normalizer.test.js', 'tests/board-canvas-format.test.js']);
  assert.deepEqual(partitioned.remainingArgs, ['tests/run-node-tests-safe.test.js']);
  assert.equal(partitioned.batches.length, 2);
  assert.deepEqual(partitioned.batches[0].files, ['tests/log-entry-normalizer.test.js', 'tests/board-canvas-format.test.js']);
  assert.deepEqual(partitioned.batches[1].files, ['tests/board-canvas-format.test.js', 'tests/log-entry-normalizer.test.js']);
});
