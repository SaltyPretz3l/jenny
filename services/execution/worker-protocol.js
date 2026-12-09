'use strict';

// Pure command-worker wire validation. Filesystem and socket access belongs to
// services/host/worker-transport.js, allowing desktop transports to reuse this
// exact HMAC/frame contract without importing a hosted adapter.
const { createHmac, timingSafeEqual } = require('node:crypto');
const { HOST_ERROR_CODES } = require('../backend/error-codes');

const PROTOCOL_VERSION = 1;
const MAX_REQUEST_BYTES = 128 * 1024;
const MAX_OUTPUT_BYTES = 256 * 1024;
const MAX_RESPONSE_BYTES = 3 * 1024 * 1024;
const MAX_COMMAND_BYTES = 16 * 1024;
const MAX_CWD_BYTES = 1024;
const MAX_CWD_DEPTH = 32;
const MAX_REASON_BYTES = 1024;
const CONTROLLER_KEY_BYTES = 32;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const ERROR = /^[a-z_]{1,80}$/u;
const PHASES = new Set(['starting', 'ready', 'running', 'recycling']);
const RESULTS = new Set(['completed', 'cancelled', 'timed_out', 'output_limit', 'interrupted', 'failed']);
const OPERATIONS = new Set(['status', 'submit', 'cancel', 'output']);
// Live output is a pull: one response carries at most this much raw data, never more than a chunk's worth.
const MAX_OUTPUT_PULL_BYTES = 64 * 1024;
const OUTPUT_STREAMS = new Set(['stdout', 'stderr']);

function workerError(reason, code = HOST_ERROR_CODES.UNAVAILABLE) {
  return Object.assign(new Error(reason), { code, reason });
}

function record(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

function closed(value, keys) {
  return record(value) && Object.keys(value).every((key) => keys.includes(key));
}

function boundedText(value, field, limit) {
  if (typeof value !== 'string' || value.includes('\0') || Buffer.byteLength(value, 'utf8') > limit) {
    throw workerError(`${field}_invalid`, HOST_ERROR_CODES.INVALID);
  }
  return value;
}

function validateCwd(value) {
  boundedText(value, 'cwd', MAX_CWD_BYTES);
  if (!value || value.startsWith('/') || /[\\]/u.test(value)) {
    throw workerError('sandbox_cwd_invalid', HOST_ERROR_CODES.INVALID);
  }
  const parts = value.split('/');
  if (parts.length > MAX_CWD_DEPTH || (value !== '.' && parts.some((part) => ['', '.', '..'].includes(part)))
    || parts[0].includes(':')) {
    throw workerError('sandbox_cwd_invalid', HOST_ERROR_CODES.INVALID);
  }
  return value;
}

function validateTimeout(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0.1 || value > 120) {
    throw workerError('sandbox_timeout_invalid', HOST_ERROR_CODES.INVALID);
  }
  return value;
}

function validateExitCodes(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 16
    || value.some((code) => !Number.isInteger(code) || code < 0 || code > 255)
    || new Set(value).size !== value.length) {
    throw workerError('sandbox_exit_codes_invalid', HOST_ERROR_CODES.INVALID);
  }
  return [...value];
}

// The project's `.env` variables one job may be given (row 224 slice 0.2b). The same
// bounds as the worker's protocol.py; a request with a full command and a full
// environment stays under MAX_REQUEST_BYTES.
const MAX_ENV_VARS = 64;
const MAX_ENV_VALUE_BYTES = 4 * 1024;
const MAX_ENV_BYTES = 32 * 1024;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;

function validateEnv(value) {
  const names = record(value) ? Object.keys(value) : [];
  if (names.length < 1 || names.length > MAX_ENV_VARS) throw workerError('sandbox_env_invalid', HOST_ERROR_CODES.INVALID);
  let total = 0;
  for (const name of names) {
    const item = value[name];
    if (!ENV_NAME.test(name) || typeof item !== 'string' || item.includes('\0')
      || Buffer.byteLength(item, 'utf8') > MAX_ENV_VALUE_BYTES) throw workerError('sandbox_env_invalid', HOST_ERROR_CODES.INVALID);
    total += name.length + Buffer.byteLength(item, 'utf8');
  }
  if (total > MAX_ENV_BYTES) throw workerError('sandbox_env_invalid', HOST_ERROR_CODES.INVALID);
  return { ...value };
}

// What fits of a set of variables, or null for none: one that does not fit is left out, never cut.
function fitEnv(vars) {
  if (!record(vars)) return null;
  const env = {};
  let count = 0;
  let total = 0;
  for (const [name, item] of Object.entries(vars)) {
    if (count >= MAX_ENV_VARS) break;
    if (!ENV_NAME.test(name) || typeof item !== 'string' || item.includes('\0')) continue;
    const size = name.length + Buffer.byteLength(item, 'utf8');
    if (size - name.length > MAX_ENV_VALUE_BYTES || total + size > MAX_ENV_BYTES) continue;
    env[name] = item;
    count += 1;
    total += size;
  }
  return count ? env : null;
}

function validateCommand(input) {
  if (!record(input)) throw workerError('sandbox_arguments_invalid', HOST_ERROR_CODES.INVALID);
  const allowed = ['command', 'cwd', 'inputRoot', 'timeoutSeconds', 'expectedExitCodes'];
  if (Object.keys(input).some((key) => !allowed.includes(key))) {
    throw workerError('sandbox_arguments_invalid', HOST_ERROR_CODES.INVALID);
  }
  if (typeof input.command !== 'string' || !input.command.trim()) {
    throw workerError('sandbox_command_invalid', HOST_ERROR_CODES.INVALID);
  }
  boundedText(input.command, 'sandbox_command', MAX_COMMAND_BYTES);
  const cwd = input.cwd === undefined ? '.' : input.cwd;
  const timeoutSeconds = input.timeoutSeconds === undefined ? 10 : input.timeoutSeconds;
  const expectedExitCodes = input.expectedExitCodes === undefined ? [0] : input.expectedExitCodes;
  const inputRoot = input.inputRoot === undefined ? '.' : input.inputRoot;
  try { validateCwd(inputRoot); } catch {
    throw workerError('sandbox_input_root_invalid', HOST_ERROR_CODES.INVALID);
  }
  validateCwd(cwd);
  validateTimeout(timeoutSeconds);
  validateExitCodes(expectedExitCodes);
  return { command: input.command, cwd, inputRoot, timeoutSeconds, expectedExitCodes: [...expectedExitCodes] };
}

function validateRequest(request) {
  if (!record(request) || request.schema_version !== PROTOCOL_VERSION
    || !UUID.test(request.request_id) || !OPERATIONS.has(request.operation)) {
    throw workerError('worker_request_invalid', HOST_ERROR_CODES.INVALID);
  }
  const required = request.operation === 'status'
    ? ['schema_version', 'request_id', 'operation']
    : request.operation === 'submit'
      ? ['schema_version', 'request_id', 'operation', 'incarnation', 'job_id', 'command', 'cwd', 'input_root', 'timeout_seconds']
      : request.operation === 'output'
        ? ['schema_version', 'request_id', 'operation', 'incarnation', 'job_id', 'after_seq']
        : ['schema_version', 'request_id', 'operation', 'incarnation', 'job_id'];
  // `env` is the one optional key, on submit only.
  const keys = Object.keys(request).filter((key) => !(key === 'env' && request.operation === 'submit'));
  if (keys.length !== required.length || keys.some((key) => !required.includes(key))) {
    throw workerError('worker_request_keys_invalid', HOST_ERROR_CODES.INVALID);
  }
  if (request.operation !== 'status'
    && (!UUID.test(request.incarnation) || !UUID.test(request.job_id))) {
    throw workerError('worker_request_identity_invalid', HOST_ERROR_CODES.INVALID);
  }
  if (request.operation === 'output' && !(Number.isSafeInteger(request.after_seq) && request.after_seq >= 0)) {
    throw workerError('worker_request_after_seq_invalid', HOST_ERROR_CODES.INVALID);
  }
  if (request.operation === 'submit') {
    boundedText(request.command, 'command', MAX_COMMAND_BYTES);
    if (!request.command.trim()) throw workerError('command_invalid', HOST_ERROR_CODES.INVALID);
    validateCwd(request.cwd);
    validateCwd(request.input_root);
    validateTimeout(request.timeout_seconds);
    if ('env' in request) validateEnv(request.env);
  }
  return request;
}

function encodeEnvelope(value, key, { response = false } = {}) {
  if (!Buffer.isBuffer(key) || key.length !== CONTROLLER_KEY_BYTES) {
    throw workerError('worker_key_invalid', HOST_ERROR_CODES.INVALID);
  }
  const payloadText = JSON.stringify(value);
  const limit = response ? MAX_RESPONSE_BYTES : MAX_REQUEST_BYTES;
  if (Buffer.byteLength(payloadText, 'utf8') > limit) throw workerError('worker_request_limit', HOST_ERROR_CODES.LIMIT);
  const payload = Buffer.from(payloadText, 'utf8').toString('base64');
  const mac = createHmac('sha256', key).update(payload).digest('hex');
  const envelope = JSON.stringify({ payload, mac });
  if (Buffer.byteLength(envelope, 'utf8') + 1 > limit) throw workerError('worker_request_limit', HOST_ERROR_CODES.LIMIT);
  return envelope + '\n';
}

function decodeEnvelope(line, key, { response = false } = {}) {
  if (!Buffer.isBuffer(key) || key.length !== CONTROLLER_KEY_BYTES) {
    throw workerError('worker_key_invalid', HOST_ERROR_CODES.INVALID);
  }
  if (typeof line !== 'string' && !Buffer.isBuffer(line)) throw workerError('worker_response_invalid');
  const bytes = Buffer.isBuffer(line) ? line : Buffer.from(line, 'utf8');
  const limit = response ? MAX_RESPONSE_BYTES : MAX_REQUEST_BYTES;
  if (bytes.length > limit) throw workerError(response ? 'worker_response_limit' : 'worker_request_limit', HOST_ERROR_CODES.LIMIT);
  const text = bytes.toString('utf8').replace(/\n$/u, '');
  let envelope;
  try { envelope = JSON.parse(text); } catch { throw workerError('worker_response_invalid'); }
  if (!closed(envelope, ['payload', 'mac']) || typeof envelope.payload !== 'string'
    || envelope.payload.length % 4 !== 0 || /[^A-Za-z0-9+/=]/u.test(envelope.payload)
    || typeof envelope.mac !== 'string' || !/^[a-f0-9]{64}$/u.test(envelope.mac)
    || Buffer.from(envelope.payload, 'base64').toString('base64') !== envelope.payload) {
    throw workerError('worker_response_invalid');
  }
  const expected = createHmac('sha256', key).update(envelope.payload).digest();
  if (!timingSafeEqual(expected, Buffer.from(envelope.mac, 'hex'))) throw workerError('worker_authentication_failed');
  try {
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(envelope.payload, 'base64'));
    const value = JSON.parse(decoded);
    if (!record(value)) throw new Error('object required');
    return value;
  } catch (error) {
    throw workerError(response ? 'worker_response_invalid' : 'worker_request_invalid');
  }
}

function validateResult(value) {
  if (!closed(value, ['schema_version', 'incarnation', 'job_id', 'status', 'exit_code',
    'stdout', 'stderr', 'output_truncated', 'reason']) || value.schema_version !== PROTOCOL_VERSION
    || !UUID.test(value.incarnation) || !UUID.test(value.job_id) || !RESULTS.has(value.status)
    || !(value.exit_code === null || Number.isInteger(value.exit_code))
    || typeof value.stdout !== 'string' || typeof value.stderr !== 'string'
    || Buffer.byteLength(value.stdout, 'utf8') + Buffer.byteLength(value.stderr, 'utf8') > MAX_OUTPUT_BYTES
    || typeof value.output_truncated !== 'boolean'
    || !(value.reason === null || (typeof value.reason === 'string' && ERROR.test(value.reason)
      && Buffer.byteLength(value.reason, 'utf8') <= MAX_REASON_BYTES))) {
    throw workerError('worker_result_invalid');
  }
  return value;
}

// Canonical base64 only: a re-encode must reproduce the text, so padding and alphabet tricks are refused.
function decodeCanonicalBase64(text) {
  if (typeof text !== 'string' || !text || text.length % 4 !== 0 || /[^A-Za-z0-9+/=]/u.test(text)) return null;
  const bytes = Buffer.from(text, 'base64');
  return bytes.toString('base64') === text ? bytes : null;
}

function outputInvalid() { return workerError('worker_output_invalid'); }

function validateOutputResponse(value, request) {
  if (!closed(value, ['schema_version', 'request_id', 'ok', 'job_id', 'chunks', 'next_seq', 'done'])
    || value.job_id !== request.job_id || typeof value.done !== 'boolean'
    || !Array.isArray(value.chunks) || !Number.isSafeInteger(value.next_seq)) throw outputInvalid();
  let seq = request.after_seq;
  let total = 0;
  for (const chunk of value.chunks) {
    if (!closed(chunk, ['seq', 'stream', 'data_b64']) || !Number.isSafeInteger(chunk.seq) || chunk.seq !== seq + 1
      || !OUTPUT_STREAMS.has(chunk.stream)) throw outputInvalid();
    const bytes = decodeCanonicalBase64(chunk.data_b64);
    if (!bytes || bytes.length > MAX_OUTPUT_PULL_BYTES) throw outputInvalid();
    total += bytes.length;
    seq = chunk.seq;
  }
  if (total > MAX_OUTPUT_PULL_BYTES || value.next_seq !== seq) throw outputInvalid();
  return value;
}

// The chunks of an output response that validateResponse accepted, as raw bytes in seq order. They are a
// live view only: the final result stays authoritative and is never rebuilt from them.
function decodeOutputChunks(response) {
  if (!record(response) || !Array.isArray(response.chunks)) throw outputInvalid();
  return response.chunks.map((chunk) => {
    const bytes = closed(chunk, ['seq', 'stream', 'data_b64']) ? decodeCanonicalBase64(chunk.data_b64) : null;
    if (!bytes || !Number.isSafeInteger(chunk.seq) || !OUTPUT_STREAMS.has(chunk.stream)) throw outputInvalid();
    return { seq: chunk.seq, stream: chunk.stream, bytes };
  });
}

function validateResponse(value, request) {
  if (!record(value) || value.schema_version !== PROTOCOL_VERSION
    || value.request_id !== request.request_id || typeof value.ok !== 'boolean') {
    throw workerError('worker_response_invalid');
  }
  if (!value.ok) {
    if (!closed(value, ['schema_version', 'request_id', 'ok', 'error'])
      || typeof value.error !== 'string' || !ERROR.test(value.error)) throw workerError('worker_response_invalid');
    throw workerError(value.error);
  }
  if (request.operation === 'status') {
    if (!closed(value, ['schema_version', 'request_id', 'ok', 'incarnation', 'phase', 'job_id', 'previous_result'])
      || !UUID.test(value.incarnation) || !PHASES.has(value.phase)
      || !(value.job_id === null || UUID.test(value.job_id)) || !Object.hasOwn(value, 'previous_result')) {
      throw workerError('worker_status_invalid');
    }
    if ((['starting', 'ready'].includes(value.phase) && value.job_id !== null)
      || (value.phase === 'running' && !UUID.test(value.job_id))) throw workerError('worker_status_invalid');
    if (value.previous_result !== null) {
      validateResult(value.previous_result);
      if (value.previous_result.incarnation === value.incarnation) throw workerError('worker_status_invalid');
    }
  } else if (request.operation === 'output') {
    validateOutputResponse(value, request);
  } else if (!closed(value, ['schema_version', 'request_id', 'ok', 'accepted']) || value.accepted !== true) {
    throw workerError('worker_acknowledgement_invalid');
  }
  return value;
}

module.exports = {
  MAX_ENV_VARS, MAX_ENV_VALUE_BYTES, MAX_ENV_BYTES, validateEnv, fitEnv,
  PROTOCOL_VERSION, MAX_REQUEST_BYTES, MAX_OUTPUT_BYTES, MAX_RESPONSE_BYTES,
  MAX_COMMAND_BYTES, MAX_CWD_BYTES, MAX_CWD_DEPTH, CONTROLLER_KEY_BYTES,
  MAX_OUTPUT_PULL_BYTES, UUID, PHASES, RESULTS, OPERATIONS, workerError, record, closed, validateCommand,
  validateRequest, encodeEnvelope, decodeEnvelope, validateResponse, validateResult, decodeOutputChunks,
};
