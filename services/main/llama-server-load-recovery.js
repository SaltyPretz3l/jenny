'use strict';

// Row 262 D and E: the managed llama-server's state for recovering a model its build
// could not read (llama-server-manager.js owns when each is set or cleared).
//   D: the main-only record of that failed launch (it holds paths) for a bound
//      "Use build and retry", and the bounded facts the status may carry for Copy details.
//   E: "Load text only once", an arm that names one model for a short while; the next
//      launch of that model takes it and runs without the projector. Never persisted.

const crypto = require('crypto');
const { managedModelKey } = require('../shell-config-engines');

// How long a "Load text only once" waits for its load to start.
const TEXT_ONCE_ARM_MS = 2 * 60 * 1000;

// Null record and detail for any failure that is not a build refusing the model.
function launchFailureRecord({ message, error, launchOptions, modelPath, runtimeChooser, now }) {
  if (!/^llama_server_model_unsupported:/.test(message)) return { record: null, detail: null };
  const record = {
    attempt: crypto.randomBytes(8).toString('hex'),
    modelKey: managedModelKey(launchOptions.modelTag),
    reason: message,
    projectorType: String(error?.projectorType || ''),
    exitCode: Number.isSafeInteger(error?.exitCode) ? error.exitCode : null,
    runtimeSource: launchOptions.runtimeSource,
    binaryPath: launchOptions.binaryPath,
    modelPath: modelPath || launchOptions.modelPath || '',
    projectorPath: launchOptions.projectorPath || '',
    at: now(),
  };
  // A reviewed row may say this build cannot parse the chat template either.
  if (/:projector$/.test(message) && runtimeChooser.chatTemplateVerdict?.({
    binaryPath: record.binaryPath, modelPath: record.modelPath, projectorType: record.projectorType,
  }) === 'rejects') record.chatTemplate = 'rejects';
  const failedBuild = runtimeChooser.buildOf?.(record.binaryPath) || 0;
  const detail = {
    runtimeSource: record.runtimeSource,
    ...(failedBuild ? { runtimeBuild: failedBuild } : {}),
    ...(record.projectorType ? { projectorType: record.projectorType } : {}),
    ...(record.exitCode !== null ? { exitCode: record.exitCode } : {}),
    ...(record.chatTemplate === 'rejects' ? { chatTemplate: 'rejects' } : {}),
  };
  return { record, detail };
}

function createTextOnceArm({ now = Date.now } = {}) {
  let armed = null;
  return {
    arm(modelTag) {
      const modelKey = managedModelKey(modelTag);
      armed = modelKey ? { modelKey, until: now() + TEXT_ONCE_ARM_MS } : null;
      return Boolean(armed);
    },
    // Takes the arm for this model's launch; an arm for another model, or a stale one,
    // is dropped (a switch or a load that never came).
    take(modelTag) {
      const current = armed;
      armed = null;
      return Boolean(current && current.until >= now() && current.modelKey === managedModelKey(modelTag));
    },
    clear() {
      armed = null;
    },
  };
}

module.exports = {
  TEXT_ONCE_ARM_MS,
  createTextOnceArm,
  launchFailureRecord,
};
