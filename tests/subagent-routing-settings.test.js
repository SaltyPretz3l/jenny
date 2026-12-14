const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalizeSubagentRouting, applySubagentRoutingPatch, LOCAL_SUBAGENT_ALIAS } = require('../services/subagent-routing-settings');
const { ShellConfigService } = require('../services/shell-config-service');
const { applyFeatureSettingsPatch, buildFeatureStatePayload } = require('../services/feature-settings-service');
const { buildManagedSidecarConfig } = require('../services/backend/managed-sidecar-config');

const preference = { defaultModel: 'gpt-6-astra', defaultEffort: 'high', preferredModels: ['gpt-5.6-sol', 'gpt-6-astra'], allowedModels: [], maxEffort: '' };
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-subagent-routing-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = new ShellConfigService({ userDataPath: root, env: {} });
  return { root, config, backend: { configService: config, options: { userDataPath: root }, currentEngineType: 'ollama',
    currentModel: 'test-model', defaultModel: 'test-model', async refreshManagedConfig() { throw new Error('refresh must not run'); } } };
}

test('routing defaults, read normalization and snapshots are bounded and independent', () => {
  const empty = normalizeSubagentRouting();
  assert.deepEqual(empty.chatgpt, { defaultModel: '', defaultEffort: '', preferredModels: [], allowedModels: [], maxEffort: '' });
  const result = normalizeSubagentRouting({ chatgpt: { ...preference, preferredModels: ['a', 'a', '../bad', ...Array.from({ length: 30 }, (_, i) => `model-${i}`)] } });
  assert.equal(result.chatgpt.preferredModels.length, 16);
  assert.equal(result.chatgpt.preferredModels[0], 'a');
  assert.equal(result.chatgpt.preferredModels.includes('../bad'), false);
  assert.deepEqual(normalizeSubagentRouting({ chatgpt: { defaultModel: 'x'.repeat(161), defaultEffort: 'ultra' } }).chatgpt, empty.chatgpt);
});

test('routing writes reject malformed models, efforts, providers, lengths and unknown fields atomically', () => {
  for (const patch of [null, [], { wrong: {} }, { chatgpt: { defaultModel: '../bad' } },
    { chatgpt: { defaultModel: 'x'.repeat(129) } }, { chatgpt: { defaultModel: 'codex-cli/model' } },
    { 'codex-cli': { defaultModel: 'chatgpt/model' } }, { chatgpt: { defaultEffort: 'ultra' } },
    { chatgpt: { preferredModels: [''] } }, { chatgpt: { preferredModels: Array(17).fill('model') } },
    { chatgpt: { command: 'run' } }, { chatgpt: { defaultEffort: {} } }]) {
    assert.throws(() => applySubagentRoutingPatch({}, patch), /invalid/);
  }
  const patch = applySubagentRoutingPatch({ chatgpt: preference }, { 'codex-cli': { defaultModel: 'codex-cli/default' } });
  assert.deepEqual(patch.chatgpt, preference);
  assert.equal(patch['codex-cli'].defaultModel, 'codex-cli/default');
});

test('real feature settings persist, reload, keep runtime config request-local and reset only one provider without refresh', async (t) => {
  const { root, config, backend } = fixture(t);
  const broadcasts = [];
  const payload = await applyFeatureSettingsPatch({ shellConfigService: config, backendService: backend,
    patch: { subagentRouting: { chatgpt: preference, 'codex-cli': { defaultModel: 'codex-cli/default' } } },
    sendToWindow: (_channel, value) => broadcasts.push(value), env: {} });
  assert.deepEqual(payload.subagentRouting.chatgpt, preference);
  assert.equal(broadcasts.length, 1);
  const reloaded = new ShellConfigService({ userDataPath: root, env: {} });
  assert.deepEqual(reloaded.getState().subagentRouting.chatgpt, preference);
  const raw = buildManagedSidecarConfig(backend);
  assert.equal(Object.hasOwn(raw, 'subagent_routing'), false);
  const snapshot = config.getState();
  snapshot.subagentRouting.chatgpt.preferredModels.push('mutated');
  assert.deepEqual(config.getState().subagentRouting.chatgpt, preference);
  await applyFeatureSettingsPatch({ shellConfigService: config, backendService: backend,
    patch: { subagentRouting: { chatgpt: normalizeSubagentRouting().chatgpt } }, env: {} });
  assert.equal(config.getState().subagentRouting['codex-cli'].defaultModel, 'codex-cli/default');
  assert.deepEqual(config.getState().subagentRouting.chatgpt, normalizeSubagentRouting().chatgpt);
});

test('failed persistence and invalid routing do not change settings', async (t) => {
  const { config, backend } = fixture(t);
  const before = config.getState();
  config._persistState = () => false;
  await assert.rejects(applyFeatureSettingsPatch({ shellConfigService: config, backendService: backend,
    patch: { subagentRouting: { chatgpt: preference } } }), /could not be saved/);
  assert.deepEqual(config.getState(), before);
  await assert.rejects(applyFeatureSettingsPatch({ shellConfigService: config, backendService: backend,
    patch: { tools: { web: true }, subagentRouting: { chatgpt: { defaultEffort: 'bogus' } } } }), /invalid/);
  assert.deepEqual(config.getState(), before);
});

test('mixed runtime-setting failure rolls back routing through the existing atomic transaction', async (t) => {
  const { config, backend } = fixture(t);
  backend.refreshManagedConfig = async () => { throw new Error('runtime failed'); };
  const before = config.getState();
  await assert.rejects(applyFeatureSettingsPatch({ shellConfigService: config, backendService: backend,
    patch: { tools: { web: true }, subagentRouting: { chatgpt: preference } }, env: {} }), /runtime failed/);
  assert.deepEqual(config.getState().subagentRouting, before.subagentRouting);
  assert.equal(config.getState().tools.web, before.tools.web);
});

test('catalog payload uses existing owners and exposes effort capabilities and truthful provider states', () => {
  const payload = buildFeatureStatePayload({ backendService: {
    chatgptAuthService: { hasCredential: () => true },
    chatgptModelCatalogService: { snapshot: () => ({ stale: true, models: [{ id: 'gpt-6-astra', label: 'Astra', reasoning_efforts: ['low', 'high'] }] }) },
    codexCliRuntimeService: { getModelCatalog: () => [{ id: 'codex-cli/default', available: false }] },
  }, env: {} });
  assert.equal(payload.subagentModelCatalogs.chatgpt.stale, true);
  assert.equal(payload.subagentModelCatalogs.chatgpt.available, true);
  assert.deepEqual(payload.subagentModelCatalogs.chatgpt.models[0].reasoning_efforts, ['low', 'high']);
  assert.equal(payload.subagentModelCatalogs['codex-cli'].available, false);
  assert.ok(payload.subagentModelCatalogs['codex-cli'].models[0].reasoning_efforts.includes('xhigh'));
});


test('limits validate atomically and prototype patches are refused', () => {
  const row = applySubagentRoutingPatch({}, { chatgpt: { allowedModels: ['luna', 'luna'], maxEffort: 'low' } }).chatgpt;
  assert.deepEqual(row.allowedModels, ['luna']);
  assert.equal(row.maxEffort, 'low');
  for (const patch of [JSON.parse('{"__proto__":{"polluted":true}}'), { chatgpt: { maxEffort: 'default' } },
    { chatgpt: { allowedModels: ['../bad'] } }, { chatgpt: { allowedModels: Array(17).fill('luna') } }]) {
    assert.throws(() => applySubagentRoutingPatch({}, patch), /invalid/);
  }
  assert.equal({}.polluted, undefined);
});

test('the api-provider preferences take full namespaced ids and keep the other providers unchanged', () => {
  const full = 'api-provider/anthropic-api/claude-haiku-4-5';
  const nested = 'api-provider/openrouter/openai/gpt-6-luna';
  const saved = applySubagentRoutingPatch({}, { 'api-provider': { defaultModel: full, defaultEffort: 'low', allowedModels: [full, nested], preferredModels: [nested] } });
  assert.deepEqual(saved['api-provider'], { defaultModel: full, defaultEffort: 'low', maxEffort: '', allowedModels: [full, nested], preferredModels: [nested] });
  assert.deepEqual(normalizeSubagentRouting({ 'api-provider': { defaultModel: full } })['api-provider'].defaultModel, full);
  assert.equal(normalizeSubagentRouting()['api-provider'].defaultModel, '');
  for (const bad of ['claude-haiku-4-5', 'api-provider/anthropic-api', 'api-provider//model', 'api-provider/Bad_Id/model',
    'api-provider/anthropic-api/ model', `api-provider/anthropic-api/${'m'.repeat(201)}`, 'codex-cli/default']) {
    assert.throws(() => applySubagentRoutingPatch({}, { 'api-provider': { defaultModel: bad } }), /invalid/, bad);
    assert.throws(() => applySubagentRoutingPatch({}, { 'api-provider': { allowedModels: [bad] } }), /invalid/, bad);
    assert.equal(normalizeSubagentRouting({ 'api-provider': { defaultModel: bad } })['api-provider'].defaultModel, '', bad);
  }
  assert.throws(() => applySubagentRoutingPatch({}, { chatgpt: { defaultModel: full } }), /invalid/);
  assert.throws(() => applySubagentRoutingPatch({}, { 'codex-cli': { defaultModel: full } }), /invalid/);
});

test('row 194: a one-field patch (the Model roles helper row, a limits row) keeps the other saved fields', () => {
  const saved = applySubagentRoutingPatch({}, { chatgpt: { defaultEffort: 'low', preferredModels: ['luna'], allowedModels: ['luna', 'astra'], maxEffort: 'high' } });
  const helper = applySubagentRoutingPatch(saved, { chatgpt: { defaultModel: 'astra' } });
  assert.deepEqual(helper.chatgpt, { defaultModel: 'astra', defaultEffort: 'low', maxEffort: 'high', preferredModels: ['luna'], allowedModels: ['luna', 'astra'] });
  const limit = applySubagentRoutingPatch(helper, { chatgpt: { maxEffort: 'low' } });
  assert.equal(limit.chatgpt.defaultModel, 'astra');
  assert.equal(limit.chatgpt.maxEffort, 'low');
  assert.deepEqual(limit['codex-cli'], normalizeSubagentRouting()['codex-cli']);
});

test('row 179 P5: the fixed alias local is a default and an allowed entry for every provider, never an api-provider preference', () => {
  const api = applySubagentRoutingPatch({}, { 'api-provider': { defaultModel: 'local', allowedModels: ['local'] } })['api-provider'];
  assert.equal(LOCAL_SUBAGENT_ALIAS, 'local');
  assert.equal(api.defaultModel, 'local');
  assert.deepEqual(api.allowedModels, ['local']);
  for (const provider of ['chatgpt', 'codex-cli', 'api-provider']) {
    const row = applySubagentRoutingPatch({}, { [provider]: { defaultModel: 'local', allowedModels: ['local'] } })[provider];
    assert.equal(row.defaultModel, 'local', provider);
    assert.deepEqual(row.allowedModels, ['local'], provider);
    const read = normalizeSubagentRouting({ [provider]: { defaultModel: 'local', allowedModels: ['local'] } })[provider];
    assert.equal(read.defaultModel, 'local', provider);
    assert.deepEqual(read.allowedModels, ['local'], provider);
  }
  assert.throws(() => applySubagentRoutingPatch({}, { 'api-provider': { preferredModels: ['local'] } }), /invalid/);
  assert.deepEqual(normalizeSubagentRouting({ 'api-provider': { preferredModels: ['local'] } })['api-provider'].preferredModels, []);
  const full = 'api-provider/anthropic-api/claude-haiku-4-5';
  assert.deepEqual(applySubagentRoutingPatch({}, { 'api-provider': { allowedModels: ['local', full] } })['api-provider'].allowedModels, ['local', full]);
  for (const bad of ['Local', 'local ', 'locale/x', 'api-provider/local', 'local/model']) {
    assert.throws(() => applySubagentRoutingPatch({}, { 'api-provider': { defaultModel: bad } }), /invalid/, bad);
    assert.throws(() => applySubagentRoutingPatch({}, { 'api-provider': { allowedModels: [bad] } }), /invalid/, bad);
  }
});
