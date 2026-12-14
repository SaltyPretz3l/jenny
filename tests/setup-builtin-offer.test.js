'use strict';

// new-test-file: a new surface (Jenny's short model list for her built-in engine, row 191 C3). It also
// holds the renderer setup service's two row 191 additions (server-check models, getBuiltinOffer) because
// that service has no test file of its own and these cases are about the same two calls.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { validateBuiltinModels, createBuiltinOffer } = require('../services/setup-builtin-offer');
const { createSetupService } = require('../renderer/services/renderer-setup-service');

const GIB = 1024 ** 3;
const SHIPPED = path.join(__dirname, '..', 'config', 'first-run-builtin-models.json');

function entry(id, minVramBytes, extra = {}) {
  return {
    id, label: `Model ${id}`, hfAddress: `someone/${id}-GGUF`, versionId: 'Q4_K_M',
    downloadBytes: 1_000_000_000 + minVramBytes, minVramBytes, ...extra,
  };
}
const THREE = { version: 1, models: [entry('small', 0), entry('mid', 6 * GIB), entry('large', 11 * GIB)] };

function offer({ vram = null, engine = 'C:/app/llama-server.exe', models = THREE, warn = null } = {}) {
  return createBuiltinOffer({
    loadModels: () => models,
    resolveEngineBinary: () => engine,
    readVramBytes: async () => vram,
    logger: warn ? (level, event, details) => warn.push({ level, event, details }) : null,
  });
}

test('a graphics card with room picks the largest model that fits', async () => {
  const result = await offer({ vram: 12 * GIB }).getOffer();
  assert.equal(result.ok, true);
  assert.equal(result.available, true);
  assert.equal(result.reason, '');
  assert.deepEqual(result.pick, {
    id: 'large', label: 'Model large', hfAddress: 'someone/large-GGUF', versionId: 'Q4_K_M',
    downloadBytes: 1_000_000_000 + 11 * GIB, fit: 'fits', vramBytes: 12 * GIB,
  });
  assert.equal((await offer({ vram: 8 * GIB }).getOffer()).pick.id, 'mid');
});

test('with more tiers the pick is still the largest that fits, never the middle one', async () => {
  const FOUR = { version: 1, models: [entry('small', 0), entry('mid', 6 * GIB), entry('large', 10 * GIB), entry('xl', 18 * GIB)] };
  const pickFor = async (vram) => (await offer({ vram, models: FOUR }).getOffer()).pick;
  assert.deepEqual([(await pickFor(8 * GIB)).id, (await pickFor(8 * GIB)).fit], ['mid', 'fits'], 'an 8 GB card gets the second tier');
  assert.equal((await pickFor(12 * GIB)).id, 'large');
  assert.deepEqual([(await pickFor(24 * GIB)).id, (await pickFor(24 * GIB)).fit], ['xl', 'fits']);
  assert.deepEqual([(await pickFor(4 * GIB)).id, (await pickFor(4 * GIB)).fit], ['small', 'small_card'], 'only the smallest fits');
});

test('a small card picks the smallest model and carries the memory it found', async () => {
  const result = await offer({ vram: 4 * GIB }).getOffer();
  assert.equal(result.pick.id, 'small');
  assert.equal(result.pick.fit, 'small_card');
  assert.equal(result.pick.vramBytes, 4 * GIB);
});

test('an unknown card picks the smallest model', async () => {
  const result = await offer({ vram: null }).getOffer();
  assert.equal(result.pick.id, 'small');
  assert.equal(result.pick.fit, 'unknown_card');
  assert.equal('vramBytes' in result.pick, false);
});

test('a missing engine program reports engine_missing and picks nothing', async () => {
  const result = await offer({ vram: 12 * GIB, engine: '' }).getOffer();
  assert.deepEqual(result, { ok: true, available: false, pick: null, reason: 'engine_missing' });
});

test('a failing graphics-memory reader counts as an unknown card', async () => {
  const service = createBuiltinOffer({
    loadModels: () => THREE,
    resolveEngineBinary: () => 'x',
    readVramBytes: async () => { throw new Error('probe failed'); },
  });
  assert.equal((await service.getOffer()).pick.fit, 'unknown_card');
});

test('a malformed list returns builtin_offer_unavailable and logs the code only', async () => {
  const warnings = [];
  const result = await offer({ models: { version: 2, models: [] }, warn: warnings }).getOffer();
  assert.deepEqual(result, { ok: false, code: 'builtin_offer_unavailable' });
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].level, 'WARN');
  assert.deepEqual(warnings[0].details, { code: 'bad_version' });
  const throwing = createBuiltinOffer({
    loadModels: () => { throw new Error('C:/secret/path missing'); },
    resolveEngineBinary: () => 'x',
    readVramBytes: async () => null,
    logger: (...args) => warnings.push(args),
  });
  assert.equal((await throwing.getOffer()).code, 'builtin_offer_unavailable');
  assert.doesNotMatch(JSON.stringify(warnings), /secret/);
});

test('the validator names each way a list can be wrong', () => {
  const codeOf = (json) => { try { validateBuiltinModels(json); return ''; } catch (error) { return error.code; } };
  assert.equal(codeOf(null), 'not_object');
  assert.equal(codeOf([]), 'not_object');
  assert.equal(codeOf({ version: 2, models: [entry('a', 0)] }), 'bad_version');
  assert.equal(codeOf({ version: 1 }), 'bad_models');
  assert.equal(codeOf({ version: 1, models: [] }), 'bad_models');
  assert.equal(codeOf({ version: 1, models: Array.from({ length: 6 }, (_, i) => entry(`m${i}`, 0)) }), 'bad_models');
  assert.equal(codeOf({ version: 1, models: [null] }), 'bad_entry');
  assert.equal(codeOf({ version: 1, models: [entry('a', 0, { id: '' })] }), 'bad_entry');
  assert.equal(codeOf({ version: 1, models: [entry('a', 0, { label: 5 })] }), 'bad_entry');
  assert.equal(codeOf({ version: 1, models: [entry('a', 0, { hfAddress: 'not an address' })] }), 'bad_address');
  assert.equal(codeOf({ version: 1, models: [entry('a', 0, { hfAddress: 'https://evil.example/a/b' })] }), 'bad_address');
  assert.equal(codeOf({ version: 1, models: [entry('a', 0, { versionId: '../x' })] }), 'bad_version_id');
  assert.equal(codeOf({ version: 1, models: [entry('a', 0, { versionId: 'x'.repeat(97) })] }), 'bad_version_id');
  assert.equal(codeOf({ version: 1, models: [entry('a', 0, { downloadBytes: -1 })] }), 'bad_number');
  assert.equal(codeOf({ version: 1, models: [entry('a', 0, { minVramBytes: Infinity })] }), 'bad_number');
  assert.equal(codeOf({ version: 1, models: [entry('a', 0, { minVramBytes: '0' })] }), 'bad_number');
  assert.equal(codeOf({ version: 1, models: [entry('a', 0), entry('a', 1)] }), 'duplicate_id');
  assert.equal(codeOf({ version: 1, models: [entry('a', 0)] }), '');
  assert.equal(codeOf(THREE), '');
});

test('the shipped short list passes the validator: three Gemma 4 tiers and Qwen3.8 27B on top', () => {
  const shipped = JSON.parse(fs.readFileSync(SHIPPED, 'utf8'));
  const models = validateBuiltinModels(shipped);
  assert.deepEqual(models.map((model) => model.id), ['gemma-4-e2b-it-q4', 'gemma-4-e4b-it-q4', 'gemma-4-12b-it-q4', 'qwen3.8-27b-ud-q4']);
  const top = models[3];
  assert.equal(top.hfAddress, 'unsloth/Qwen3.8-27B-GGUF');
  assert.equal(top.versionId, 'UD-Q4_K_M', 'the quant label the repository listing names the single file by');
  assert.equal(top.downloadBytes, 16564259744, 'Qwen3.8-27B-UD-Q4_K_M.gguf, one file, read 2026-12-13');
  assert.equal(top.minVramBytes, 18735 * 1024 * 1024, 'the app fit estimate at a 32k context');
  assert.equal(models[0].minVramBytes, 0, 'the first entry runs almost anywhere');
  const sorted = [...models].sort((a, b) => a.minVramBytes - b.minVramBytes);
  assert.deepEqual(models.map((model) => model.id), sorted.map((model) => model.id));
});

// ---- the renderer setup service's row 191 additions
function rendererService(bridge) {
  return createSetupService({ windowRef: { jennyShell: { setup: bridge } }, appendClientLog: () => {} });
}

test('the renderer keeps the server check models, bounded and well formed', async () => {
  const many = Array.from({ length: 60 }, (_, i) => ({ id: `m${i}`, sizeBytes: i }));
  const service = rendererService({
    validateEndpoint: async () => ({
      ok: true, code: 'ok',
      models: [null, 'x', { id: '' }, { id: ' a ', sizeBytes: -5 }, { id: 'b', sizeBytes: 'big' }, { id: 'c', sizeBytes: 7 }, ...many],
    }),
  });
  const result = await service.validateEndpoint({ engineType: 'ollama' });
  assert.equal(result.models.length, 50);
  assert.deepEqual(result.models.slice(0, 3), [
    { id: 'a', sizeBytes: null }, { id: 'b', sizeBytes: null }, { id: 'c', sizeBytes: 7 },
  ]);
  const none = await rendererService({ validateEndpoint: async () => ({ ok: false, code: 'http_error' }) })
    .validateEndpoint({});
  assert.deepEqual(none.models, []);
});

test('the renderer asks for the built-in offer and falls back when the bridge is missing', async () => {
  const pick = {
    id: 'small', label: 'Small', hfAddress: 'someone/small-GGUF', versionId: 'Q4_K_M', downloadBytes: 3e9, fit: 'small_card',
    vramBytes: 4 * GIB, extra: 'dropped',
  };
  const offerPayload = { ok: true, available: true, pick, reason: '' };
  const present = await rendererService({ getBuiltinOffer: async () => offerPayload }).getBuiltinOffer();
  assert.equal(present.ok, true);
  assert.equal(present.available, true);
  assert.deepEqual(present.pick, {
    id: 'small', label: 'Small', hfAddress: 'someone/small-GGUF', versionId: 'Q4_K_M', downloadBytes: 3e9, fit: 'small_card',
    vramBytes: 4 * GIB,
  });
  const noPick = await rendererService({ getBuiltinOffer: async () => ({ ok: true, available: true, pick: { id: 'x' } }) }).getBuiltinOffer();
  assert.equal(noPick.pick, null, 'a pick without an address is dropped');
  const missing = await rendererService({}).getBuiltinOffer();
  assert.deepEqual(missing, { ok: false, code: 'bridge_unavailable', available: false, pick: null, reason: '' });
  const broken = await rendererService({ getBuiltinOffer: async () => { throw new Error('boom'); } }).getBuiltinOffer();
  assert.equal(broken.ok, false);
  assert.equal(broken.available, false);
  const unavailable = await rendererService({ getBuiltinOffer: async () => ({ ok: false, code: 'builtin_offer_unavailable' }) }).getBuiltinOffer();
  assert.equal(unavailable.code, 'builtin_offer_unavailable');
  assert.equal(unavailable.pick, null);
});

// ---- the app wiring and the bridge method
test('the app offer finds the shipped engine program and reads graphics memory from the hardware profile', async () => {
  const os = require('node:os');
  const { createAppBuiltinOffer } = require('../services/setup-builtin-offer');
  const resources = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-builtin-offer-'));
  try {
    const engineDir = path.join(resources, 'llama_server_extract');
    fs.mkdirSync(engineDir);
    fs.writeFileSync(path.join(engineDir, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server'), 'x');
    const backendService = { _hardwareProfileLast: { profile: { gpu: { type: 'cuda', vram_mb: 12288 } }, at: Date.now() } };
    const result = await createAppBuiltinOffer({
      backendService, processRef: { resourcesPath: resources }, repoRoot: path.join(resources, 'no-such-repo'),
    }).getOffer();
    assert.equal(result.available, true);
    assert.equal(result.pick.fit, 'fits');
    assert.equal(result.pick.id, 'gemma-4-12b-it-q4');
    const noEngine = await createAppBuiltinOffer({
      backendService, processRef: { resourcesPath: '' }, repoRoot: path.join(resources, 'no-such-repo'),
    }).getOffer();
    assert.deepEqual(noEngine, { ok: true, available: false, pick: null, reason: 'engine_missing' });
  } finally {
    fs.rmSync(resources, { recursive: true, force: true });
  }
});

test('setup.getBuiltinOffer answers from the offer service and falls back when it is absent', async () => {
  const { registerSetupIpcHandlers } = require('../services/main/ipc-registration/setup-ipc');
  const { getBridgeChannel } = require('../services/ipc-contract');
  const channel = getBridgeChannel('setup.getBuiltinOffer', 'invoke');
  assert.equal(channel, 'setup:get-builtin-offer');
  const run = async (deps) => {
    const handlers = new Map();
    registerSetupIpcHandlers({ handle: (name, handler) => handlers.set(name, handler), on() {} }, {
      ...deps, ipcAuthorization: { authorize: () => true, unauthorizedResult: () => null },
    });
    return handlers.get(channel)({ sender: { id: 1 } });
  };
  assert.deepEqual(await run({ builtinOfferService: { getOffer: async () => ({ ok: true, available: false, pick: null, reason: 'engine_missing' }) } }),
    { ok: true, available: false, pick: null, reason: 'engine_missing' });
  assert.deepEqual(await run({}), { ok: false, code: 'setup_unavailable' });
});
