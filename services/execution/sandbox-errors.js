'use strict';
const { TOOL_ERROR_CODES } = require('../backend/error-codes');
function sandboxError(reason) {
  return Object.assign(new Error(reason), { code: TOOL_ERROR_CODES.EXECUTION_FAILED, reason });
}
function digest(value) {
  return require('node:crypto').createHash('sha256').update(
    typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)
  ).digest('hex');
}
// 137 is SIGKILL as a shell reports it, -9 as Python does: what the out-of-memory killer sends.
const KILLED_EXIT_CODES = new Set([137, -9]);
// How a worker run ended, for the model, when its output alone does not say; '' for an ordinary exit.
function runEndNote(result, timeoutSeconds) {
  const status = result?.status;
  if (status === 'timed_out') return `Stopped after ${timeoutSeconds} s, its time limit.`;
  if (status === 'output_limit') return 'Stopped: it printed more than the output limit allows, so the output is cut short.';
  if (status === 'interrupted' || status === 'failed') return 'The run ended before the command finished.';
  if (status === 'completed' && KILLED_EXIT_CODES.has(result.exit_code)) {
    return 'The process was killed, most likely because it ran out of memory. Running it again unchanged will probably end the same way.';
  }
  return '';
}
module.exports = { sandboxError, digest, runEndNote };