'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { SIDECAR_ERROR_CODES, RUNTIME_ERROR_CODES } = require('../services/backend/error-codes');
const { getOllamaModelBlob } = require('../services/backend/backend-ollama-blob');

test('getOllamaModelBlob returns null before the sidecar is ready', async () => {
  let calls = 0;
  const result = await getOllamaModelBlob({
    sidecarManager: { getStatus: () => ({ phase: 'starting' }) },
    sidecarClient: { async modelsOllamaBlob() { calls += 1; } },
  }, 'gemma4:12b');

  assert.equal(result, null);
  assert.equal(calls, 0);
});

test('getOllamaModelBlob returns null when the sidecar client is missing', async () => {
  const result = await getOllamaModelBlob({
    sidecarManager: { getStatus: () => ({ phase: 'ready' }) },
    sidecarClient: null,
  }, 'gemma4:12b');

  assert.equal(result, null);
});

test('getOllamaModelBlob returns null for unavailable or blank blob payloads', async () => {
  const service = {
    sidecarManager: { getStatus: () => ({ phase: 'ready' }) },
    sidecarClient: { async modelsOllamaBlob() { return { available: false, blob_path: 'x' }; } },
  };
  assert.equal(await getOllamaModelBlob(service, 'gemma4:12b'), null);

  service.sidecarClient.modelsOllamaBlob = async () => ({ available: true, blob_path: '   ' });
  assert.equal(await getOllamaModelBlob(service, 'gemma4:12b'), null);
});

test('getOllamaModelBlob normalizes the available sidecar payload', async () => {
  const modelIds = [];
  const result = await getOllamaModelBlob({
    sidecarManager: { getStatus: () => ({ phase: 'ready' }) },
    sidecarClient: {
      async modelsOllamaBlob(modelId) {
        modelIds.push(modelId);
        return { available: true, blob_path: ' C:\\ollama\\blob ', mmproj_path: ' C:\\ollama\\mmproj ' };
      },
    },
  }, 'gemma4:12b');

  assert.deepEqual(modelIds, ['gemma4:12b']);
  assert.deepEqual(result, {
    blobPath: 'C:\\ollama\\blob',
    mmprojPath: 'C:\\ollama\\mmproj',
  });
});

test('getOllamaModelBlob degrades to null and logs WARN on sidecar failure', async () => {
  const logs = [];
  const result = await getOllamaModelBlob({
    sidecarManager: { getStatus: () => ({ phase: 'ready' }) },
    sidecarClient: { async modelsOllamaBlob() { throw new Error('rpc failed'); } },
    _emitServiceLog(level, event, data) { logs.push({ level, event, data }); },
  }, 'gemma4:12b');

  assert.equal(result, null);
  assert.deepEqual(logs, [{
    level: 'WARN',
    event: 'backend.models_ollama_blob_failed',
    data: { message: 'rpc failed' },
  }]);
});

test('getOllamaModelBlob logs DEBUG on timeout', async () => {
  const logs = [];
  const timeout = new Error('timed out');
  timeout.error_code = SIDECAR_ERROR_CODES.TIMEOUT;
  const result = await getOllamaModelBlob({
    sidecarManager: { getStatus: () => ({ phase: 'ready' }) },
    sidecarClient: { async modelsOllamaBlob() { throw timeout; } },
    _emitServiceLog(level, event, data) { logs.push({ level, event, data }); },
  }, 'gemma4:12b');

  assert.equal(result, null);
  assert.equal(logs[0].level, 'DEBUG');
  assert.equal(logs[0].event, 'backend.models_ollama_blob_failed');
});

test('getOllamaModelBlob rethrows a worker-cap refusal at DEBUG so callers do not cache it', async () => {
  const logs = [];
  const refusal = new Error('too many active models.ollama_blob requests');
  refusal.error_code = RUNTIME_ERROR_CODES.RESOURCE_EXCEEDED;
  await assert.rejects(getOllamaModelBlob({
    sidecarManager: { getStatus: () => ({ phase: 'ready' }) },
    sidecarClient: { async modelsOllamaBlob() { throw refusal; } },
    _emitServiceLog(level, event) { logs.push({ level, event }); },
  }, 'gemma4:12b'), refusal);
  assert.deepEqual(logs, [{ level: 'DEBUG', event: 'backend.models_ollama_blob_failed' }]);
});

test('getOllamaModelBlob starts a stopped Ollama daemon before it asks the sidecar, and a failed start does not block it', async () => {
  const events = [];
  const manager = {
    _host: '127.0.0.1', _port: 11434, _ownedProcess: false,
    async _isRunning() { return false; },
    async start() { events.push('start'); throw new Error('spawn exploded'); },
  };
  const service = {
    ollamaManager: manager,
    _emitServiceLog: (level, event) => events.push(`${level}:${event}`),
    sidecarManager: { getStatus: () => ({ phase: 'ready' }) },
    sidecarClient: { async modelsOllamaBlob() { events.push('lookup'); return { available: true, blob_path: 'b' }; } },
  };

  assert.deepEqual(await getOllamaModelBlob(service, 'gemma4:12b'), { blobPath: 'b', mmprojPath: '' });
  assert.deepEqual(events, ['INFO:ollama.on_demand_start', 'start', 'WARN:ollama.on_demand_start_failed', 'lookup']);
});

test('getOllamaModelBlob starts nothing before the sidecar is ready', async () => {
  let starts = 0;
  await getOllamaModelBlob({
    ollamaManager: { async _isRunning() { return false; }, async start() { starts += 1; return { started: true }; } },
    sidecarManager: { getStatus: () => ({ phase: 'starting' }) },
    sidecarClient: {},
  }, 'gemma4:12b');
  assert.equal(starts, 0);
});
