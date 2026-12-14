const test = require('node:test');
const assert = require('node:assert/strict');

const {
  applyFeatureSettingsPatch,
  applyWebSearchSecret,
  buildFeatureStatePayload,
  buildWebSearchSecretStatus,
  registerFeatureIpcHandlers,
} = require('../services/feature-settings-service');
const { WEB_SEARCH_PROVIDER_KEY_IDS } = require('../services/backend/secure-store');

test('feature settings payload exposes declarative tool config fields', () => {
  const payload = buildFeatureStatePayload({
    shellConfigService: {
      getState() {
        return {
          tools: {
            web: true,
          },
          featureOverrides: {},
        };
      },
      getWorkspaceRootStatus() {
        return {
          state: 'missing',
          message: 'No workspace root is configured.',
        };
      },
    },
    backendService: {},
    env: {},
    platform: 'win32',
  });

  assert.equal(payload.toolConfig.schemaVersion, 2);
  assert.deepEqual(payload.tools, {
    imageRead: true,
    fileTools: true,
    web: true,
    pythonRuntime: false,
    bash: true,
    worktree: false,
    richFiles: true,
    subagents: true,
    lsp: true,
    computer: true,
    dataset: true,
  });
  const web = payload.toolConfig.fields.find((field) => field.key === 'web');
  assert.ok(web);
  assert.equal(web.label, 'Web tools');
  assert.equal(web.fieldType, 'toggle');
  assert.deepEqual(web.toolIds, ['web_search', 'fetch_url']);
  for (const field of payload.toolConfig.fields) {
    assert.ok(payload.availability.tools[field.key], `missing availability for ${field.key}`);
  }
  assert.deepEqual(payload.availability.tools.web, {
    managedSidecarRequired: true,
    enabled: true,
  });
  assert.deepEqual(payload.availability.tools.pythonRuntime, {
    managedSidecarRequired: true,
    platforms: ['win32', 'linux'],
    enabled: true,
  });
  assert.equal(payload.availability.runtime.platform, 'win32');
  assert.equal(payload.availability.runtime.windowsOnly, true);
  assert.deepEqual(payload.availability.tools.worktree, {
    managedSidecarRequired: false,
    electronOnly: true,
    workspaceRootRequired: true,
    enabled: false, blockedBy: 'workspace_root',
  });
  assert.deepEqual(payload.availability.tools.richFiles, {
    managedSidecarRequired: true,
    workspaceRootRequired: true,
    enabled: false, blockedBy: 'workspace_root',
  });
  assert.deepEqual(payload.availability.tools.subagents, {
    managedSidecarRequired: true,
    workspaceRootRequired: true,
    enabled: false, blockedBy: 'workspace_root',
  });
  assert.deepEqual(payload.availability.tools.lsp, {
    managedSidecarRequired: true,
    workspaceRootRequired: true,
    enabled: false, blockedBy: 'workspace_root',
  });
});

function buildPlatformAvailability(platform, workspaceRootStatus = { state: 'missing' }) {
  return buildFeatureStatePayload({
    shellConfigService: {
      getState: () => ({ tools: {}, featureOverrides: {} }),
      getWorkspaceRootStatus: () => workspaceRootStatus,
    },
    env: {},
    platform,
  }).availability;
}

test('python runtime is available on Linux', () => {
  const availability = buildPlatformAvailability('linux');

  assert.deepEqual(availability.tools.pythonRuntime, {
    managedSidecarRequired: true,
    platforms: ['win32', 'linux'],
    enabled: true,
  });
  assert.equal(availability.runtime.platform, 'linux');
  assert.equal(availability.runtime.windowsOnly, false);
});

test('python runtime is unavailable on macOS', () => {
  const availability = buildPlatformAvailability('darwin');

  assert.deepEqual(availability.tools.pythonRuntime, {
    managedSidecarRequired: true,
    platforms: ['win32', 'linux'],
    enabled: false, blockedBy: 'platform',
  });
  assert.equal(availability.runtime.platform, 'darwin');
  assert.equal(availability.runtime.windowsOnly, false);
});

test('feature settings payload includes the webSearch provider slice', () => {
  const payload = buildFeatureStatePayload({
    shellConfigService: {
      getState() {
        return {
          tools: {},
          featureOverrides: {},
          webSearch: { provider: 'brave', searxngUrl: 'http://127.0.0.1:8080' },
        };
      },
      getWorkspaceRootStatus() {
        return { state: 'missing', message: 'No workspace root is configured.' };
      },
    },
    backendService: {},
    env: {},
    platform: 'win32',
  });

  assert.deepEqual(payload.webSearch, { provider: 'brave', searxngUrl: 'http://127.0.0.1:8080' });
});

test('feature settings payload defaults the webSearch slice when unset', () => {
  const payload = buildFeatureStatePayload({
    shellConfigService: {
      getState() {
        return { tools: {}, featureOverrides: {} };
      },
      getWorkspaceRootStatus() {
        return { state: 'missing', message: 'No workspace root is configured.' };
      },
    },
    backendService: {},
    env: {},
    platform: 'win32',
  });

  assert.deepEqual(payload.webSearch, { provider: 'duckduckgo', searxngUrl: '' });
  assert.deepEqual(payload.memory, { takeNotes: true, askBeforeSaving: false, pauseSaving: false, useInChats: true });
});

test('memory-only feature settings persist without reconfiguring the sidecar', async () => {
  const harness = createFeaturePatchHarness();
  const calls = [];
  const payload = await applyFeatureSettingsPatch({
    patch: { memory: { pauseSaving: true } },
    shellConfigService: harness.shellConfigService,
    backendService: {
      setFeatureFlags() { calls.push('flags'); },
      refreshManagedConfig() { calls.push('refresh'); },
    },
    env: {},
    platform: 'win32',
  });

  assert.deepEqual(calls, []);
  assert.deepEqual(payload.memory, { takeNotes: true, askBeforeSaving: false, pauseSaving: true, useInChats: true });
  assert.equal(harness.getState().memory.pauseSaving, true);
});

function createFeaturePatchHarness() {
  let state = {
    tools: {},
    webSearch: { provider: 'duckduckgo', searxngUrl: '' },
    featureOverrides: {},
    subagentRouting: { codex: { defaultEffort: '' } },
  };
  return {
    shellConfigService: {
      getState() { return structuredClone(state); },
      getWorkspaceRootStatus() { return { state: 'missing', message: 'Missing.' }; },
      updateFeatureSettings(patch) {
        state = {
          ...state,
          ...patch,
          tools: { ...state.tools, ...(patch.tools || {}) },
          webSearch: { ...state.webSearch, ...(patch.webSearch || {}) },
          featureOverrides: { ...state.featureOverrides, ...(patch.featureOverrides || {}) },
          subagentRouting: { ...state.subagentRouting, ...(patch.subagentRouting || {}) },
          memory: { ...state.memory, ...(patch.memory || {}) },
        };
        return structuredClone(state);
      },
      replaceState(next) { state = structuredClone(next); },
    },
    getState() { return structuredClone(state); },
  };
}

test('routing-only feature settings persist without reconfiguring the sidecar', async () => {
  const harness = createFeaturePatchHarness();
  const calls = [];
  await applyFeatureSettingsPatch({
    patch: { subagentRouting: { codex: { defaultEffort: 'high' } } },
    shellConfigService: harness.shellConfigService,
    backendService: {
      setFeatureFlags() { calls.push('flags'); },
      refreshManagedConfig() { calls.push('refresh'); },
    },
    env: {},
    platform: 'win32',
  });

  assert.deepEqual(calls, []);
  assert.deepEqual(harness.getState().subagentRouting, { codex: { defaultEffort: 'high' } });
});

// A transient lock on shell-config.json (an outside program) is retried by the real commitWithRetry, waits stubbed.
test('a save lock is retried and the update resolves; a lasting one rejects with the coded error', async () => {
  const { commitWithRetry } = require('../services/shell-config-persist-retry');
  const locked = () => Object.assign(new Error('Settings could not be saved.'), { code: 'CMP-CONFIG-0002', transient: true });
  const apply = (harness, patch) => applyFeatureSettingsPatch({ patch, shellConfigService: harness.shellConfigService, backendService: {}, env: {}, platform: 'win32' });
  const harness = createFeaturePatchHarness();
  const realUpdate = harness.shellConfigService.updateFeatureSettings;
  const waits = [];
  let attempts = 0;
  harness.shellConfigService.updateFeatureSettings = (patch) => { attempts += 1; if (attempts < 3) throw locked(); return realUpdate(patch); };
  harness.shellConfigService.commitWithRetry = (mutate) => commitWithRetry(mutate, { sleep: async (ms) => { waits.push(ms); } });
  assert.equal(typeof await apply(harness, { subagentRouting: { codex: { defaultEffort: 'high' } } }), 'object');
  assert.equal(attempts, 3);
  assert.deepEqual(waits, [250, 500]);
  assert.deepEqual(harness.getState().subagentRouting, { codex: { defaultEffort: 'high' } });

  const stuck = createFeaturePatchHarness();
  stuck.shellConfigService.updateFeatureSettings = () => { throw locked(); };
  stuck.shellConfigService.commitWithRetry = (mutate) => commitWithRetry(mutate, { sleep: async () => {} });
  await assert.rejects(() => apply(stuck, { tools: { worktree: true } }), (error) => error.code === 'CMP-CONFIG-0002' && !/EBUSY/.test(error.message));
});

test('mixed routing and runtime feature settings retain managed refresh behavior', async () => {
  const harness = createFeaturePatchHarness();
  const calls = [];
  await applyFeatureSettingsPatch({
    patch: { subagentRouting: { codex: { defaultEffort: 'high' } }, tools: { web: true } },
    shellConfigService: harness.shellConfigService,
    backendService: {
      setFeatureFlags() { calls.push('flags'); },
      refreshManagedConfig(reason) { calls.push(reason); },
    },
    env: {},
    platform: 'win32',
  });

  assert.deepEqual(calls, ['flags', 'feature_settings_updated']);
});

test('mixed routing and runtime feature settings roll back both slices when refresh fails', async () => {
  const harness = createFeaturePatchHarness();
  const flagCalls = [];
  const broadcasts = [];
  await assert.rejects(
    () => applyFeatureSettingsPatch({
      patch: { subagentRouting: { codex: { defaultEffort: 'high' } }, tools: { web: true } },
      shellConfigService: harness.shellConfigService,
      backendService: {
        setFeatureFlags(flags) { flagCalls.push(flags); },
        async refreshManagedConfig() { throw new Error('refresh failed'); },
      },
      sendToWindow(_channel, payload) { broadcasts.push(payload); },
      env: {},
      platform: 'win32',
    }),
    /refresh failed/i
  );

  assert.equal(flagCalls.length, 2, 'next and restored flags must both reach the backend');
  assert.deepEqual(harness.getState().tools, {});
  assert.deepEqual(harness.getState().subagentRouting, { codex: { defaultEffort: '' } });
  assert.deepEqual(broadcasts.at(-1).memory, { takeNotes: true, askBeforeSaving: false, pauseSaving: false, useInChats: true });
});

test('failed managed feature refresh reapplies restored config and preserves the original error', async () => {
  const harness = createFeaturePatchHarness();
  const refreshReasons = [];
  const diagnostics = [];
  let runtimeTools = {};
  const originalError = new Error('apply refresh failed');
  const backendService = {
    setFeatureFlags() {},
    async refreshManagedConfig(reason) {
      refreshReasons.push(reason);
      runtimeTools = structuredClone(harness.getState().tools);
      throw refreshReasons.length === 1 ? originalError : new Error('rollback refresh failed');
    },
    _emitServiceLog(level, event, details) {
      diagnostics.push({ level, event, details });
    },
  };

  await assert.rejects(
    () => applyFeatureSettingsPatch({
      patch: { tools: { web: true } },
      shellConfigService: harness.shellConfigService,
      backendService,
      env: {},
      platform: 'win32',
    }),
    (error) => error === originalError
  );

  assert.deepEqual(refreshReasons, ['feature_settings_updated', 'feature_settings_rollback']);
  assert.deepEqual(runtimeTools, {});
  assert.deepEqual(diagnostics, [{
    level: 'ERROR',
    event: 'feature_settings.rollback_failed',
    details: {
      status: 'degraded',
      reason: 'rollback_refresh_failed',
      errorName: 'Error',
    },
  }]);
});

function createFakeSecureStore(configuredKeyValues = {}) {
  const store = new Map(Object.entries(configuredKeyValues));
  return {
    getWebSearchProviderKey(keyId) {
      return store.get(keyId) || '';
    },
    setWebSearchProviderKey(keyId, value) {
      const trimmed = String(value || '').trim();
      if (!trimmed) {
        store.delete(keyId);
        return;
      }
      store.set(keyId, trimmed);
    },
    getStatus() {
      return { status: 'ready', ready: true };
    },
  };
}

test('buildWebSearchSecretStatus reports configured booleans per key id and never leaks values', () => {
  const secureStore = createFakeSecureStore({ brave: 'brave-secret-value' });
  const status = buildWebSearchSecretStatus({ backendService: { secureStore } });

  assert.deepEqual(Object.keys(status.configured).sort(), [...WEB_SEARCH_PROVIDER_KEY_IDS].sort());
  assert.equal(status.configured.brave, true);
  assert.equal(status.configured.tavily, false);
  assert.equal(status.configured.serper, false);
  assert.deepEqual(status.storeStatus, { status: 'ready', ready: true });
  assert.equal(JSON.stringify(status).includes('brave-secret-value'), false);
});

test('buildWebSearchSecretStatus treats a missing secure store as nothing configured', () => {
  const status = buildWebSearchSecretStatus({ backendService: {} });
  for (const keyId of WEB_SEARCH_PROVIDER_KEY_IDS) {
    assert.equal(status.configured[keyId], false);
  }
  assert.equal(status.storeStatus, null);
});

test('buildWebSearchSecretStatus treats a throwing secure store read as not configured for that key', () => {
  const secureStore = {
    getWebSearchProviderKey(keyId) {
      if (keyId === 'brave') {
        throw new Error('safeStorage is not ready');
      }
      return '';
    },
  };
  const status = buildWebSearchSecretStatus({ backendService: { secureStore } });
  assert.equal(status.configured.brave, false);
});

test('applyWebSearchSecret rejects an unknown key id', async () => {
  const secureStore = createFakeSecureStore();
  await assert.rejects(
    () => applyWebSearchSecret({
      backendService: { secureStore },
      payload: { keyId: 'not-a-real-provider', value: 'x' },
    }),
    /unknown web search provider key id/i
  );
});

test('applyWebSearchSecret saves the key and refreshes managed config', async () => {
  const secureStore = createFakeSecureStore();
  const refreshCalls = [];
  const managedBackendService = {
    secureStore,
    async refreshManagedConfig(reason) {
      refreshCalls.push(reason);
    },
  };

  const status = await applyWebSearchSecret({
    backendService: managedBackendService,
    payload: { keyId: 'brave', value: 'brave-secret-value' },
  });

  assert.equal(secureStore.getWebSearchProviderKey('brave'), 'brave-secret-value');
  assert.deepEqual(refreshCalls, ['web_search_provider_keys_updated']);
  assert.equal(status.configured.brave, true);
  assert.equal(status.configRefreshed, true);
});

test('applyWebSearchSecret resolves success with configRefreshed:false when the key persisted but the managed-config refresh throws', async () => {
  const secureStore = createFakeSecureStore();
  const managedBackendService = {
    secureStore,
    async refreshManagedConfig() {
      throw new Error('sidecar unreachable');
    },
  };

  const status = await applyWebSearchSecret({
    backendService: managedBackendService,
    payload: { keyId: 'brave', value: 'brave-secret-value' },
  });

  // The key persisted despite the refresh failure.
  assert.equal(secureStore.getWebSearchProviderKey('brave'), 'brave-secret-value');
  assert.equal(status.ok !== false, true, 'must not resolve as a failure');
  assert.equal(status.configRefreshed, false);
  assert.equal(status.configured.brave, true);
});

test('applyWebSearchSecret rejects an oversized secret without echoing it or touching the store', async () => {
  const secureStore = createFakeSecureStore();
  const value = `secret-${'x'.repeat(4096)}`;
  await assert.rejects(
    () => applyWebSearchSecret({
      backendService: { secureStore, async refreshManagedConfig() {} },
      payload: { keyId: 'brave', value },
    }),
    (error) => /too long/i.test(error.message) && !error.message.includes('secret-'),
  );
  assert.equal(secureStore.getWebSearchProviderKey('brave'), '');
  const atLimit = 'y'.repeat(4096);
  await applyWebSearchSecret({
    backendService: { secureStore, async refreshManagedConfig() {} },
    payload: { keyId: 'brave', value: atLimit },
  });
  assert.equal(secureStore.getWebSearchProviderKey('brave'), atLimit);
});

test('applyWebSearchSecret with an empty value clears the stored key', async () => {
  const secureStore = createFakeSecureStore({ serper: 'existing-secret' });
  const backendService = { secureStore, async refreshManagedConfig() {} };

  const status = await applyWebSearchSecret({
    backendService,
    payload: { keyId: 'serper', value: '' },
  });

  assert.equal(secureStore.getWebSearchProviderKey('serper'), '');
  assert.equal(status.configured.serper, false);
});

test('registerFeatureIpcHandlers registers the web search secret handlers only when deps are provided', () => {
  const registeredWithDeps = {};
  registerFeatureIpcHandlers({
    ipcMainLike: {
      handle(channel, handler) {
        registeredWithDeps[channel] = handler;
      },
    },
    getState: () => ({}),
    updateSettings: () => ({}),
    getWebSearchSecretStatus: () => ({ configured: {}, storeStatus: null }),
    setWebSearchSecret: () => ({ configured: {}, storeStatus: null }),
  });
  assert.ok('features:get-web-search-secret-status' in registeredWithDeps);
  assert.ok('features:set-web-search-secret' in registeredWithDeps);

  const registeredWithoutDeps = {};
  registerFeatureIpcHandlers({
    ipcMainLike: {
      handle(channel, handler) {
        registeredWithoutDeps[channel] = handler;
      },
    },
    getState: () => ({}),
    updateSettings: () => ({}),
  });
  assert.equal('features:get-web-search-secret-status' in registeredWithoutDeps, false);
  assert.equal('features:set-web-search-secret' in registeredWithoutDeps, false);
  assert.ok('features:get-state' in registeredWithoutDeps);
  assert.ok('features:update-settings' in registeredWithoutDeps);
});

test('registerFeatureIpcHandlers applies authorization before settings writes', async () => {
  const registered = new Map();
  const updates = [];
  registerFeatureIpcHandlers({
    ipcMainLike: { handle: (channel, handler) => registered.set(channel, handler) },
    getState: () => ({}),
    updateSettings: (patch) => { updates.push(patch); return { updated: patch }; },
    authorization: {
      authorize: (event) => event?.trusted === true,
      unauthorizedResult: () => ({ ok: false, authorized: false, code: 'ipc_sender_unauthorized' }),
    },
  });

  const handler = registered.get('features:update-settings');
  assert.deepEqual(await handler({ trusted: false }, { tools: { web: false } }), {
    ok: false, authorized: false, code: 'ipc_sender_unauthorized',
  });
  assert.deepEqual(updates, []);
  assert.deepEqual(await handler({ trusted: true }, { tools: { web: true } }), {
    updated: { tools: { web: true } },
  });
  assert.deepEqual(updates, [{ tools: { web: true } }]);
});

test('E50 the payload says whether there is team data on disk only while the team flag is on, read at each payload', async () => {
  const shellConfigService = { getState: () => ({ featureOverrides: {} }), getWorkspaceRootStatus: () => ({ state: 'missing', message: '' }) };
  let onDisk = false;
  let asked = 0;
  const hasTeamData = () => { asked += 1; return onDisk; };
  const build = (env, check = hasTeamData) => buildFeatureStatePayload({ shellConfigService, backendService: {}, env, platform: 'win32', hasTeamData: check });
  const off = build({ JENNY_ENABLE_TEAM: '0' }); // team defaults on since 2026-11-15 (owner)
  assert.equal(Object.hasOwn(off, 'teamData'), false, 'flag off: no key');
  assert.equal(asked, 0, 'flag off: not even asked');
  const env = { JENNY_ENABLE_TEAM: '1' };
  assert.equal(build(env).teamData, false);
  onDisk = true; // a join in main wrote its team directory
  assert.equal(build(env).teamData, true);
  assert.equal(Object.hasOwn(build(env, null), 'teamData'), false,
    'no check passed: it cannot tell, so no key');
  const harness = createFeaturePatchHarness();
  const pushed = [];
  onDisk = false;
  const payload = await applyFeatureSettingsPatch({ patch: { memory: { pauseSaving: true } }, shellConfigService: harness.shellConfigService,
    backendService: {}, env, platform: 'win32', hasTeamData, sendToWindow: (_channel, value) => pushed.push(value) });
  assert.equal(payload.teamData, false);
  assert.equal(pushed[0].teamData, false, 'the push carries it too');
});

test('the subagent catalog lists every enabled API provider model by namespaced id with efforts from its limits', () => {
  const apiProviders = { instances: [
    { id: 'anthropic-api', presetId: 'anthropic-api', label: 'Anthropic API', models: [
      { id: 'claude-sonnet-5-5', enabled: true }, { id: 'claude-off', enabled: false }] },
    { id: 'my-router', presetId: 'custom', label: 'My router', endpoint: 'https://example.com/v1', transport: 'openai_chat_completions_v1',
      authProfile: 'api_key_bearer', tokenLimitField: 'max_tokens', models: [
        { id: 'vendor/plain', enabled: true, pin: { reasoning: false } }] },
  ] };
  const build = (backendService) => buildFeatureStatePayload({
    shellConfigService: { getState: () => ({ featureOverrides: {} }), getWorkspaceRootStatus: () => ({ state: 'missing', message: '' }) },
    backendService, env: {}, platform: 'win32',
  }).subagentModelCatalogs['api-provider'];
  const catalog = build({ configService: { getState: () => ({ apiProviders }) }, featureFlags: { api_providers: true } });
  assert.equal(catalog.available, true);
  assert.equal(catalog.stale, false);
  const ids = catalog.models.map((row) => row.id);
  assert.ok(ids.includes('api-provider/anthropic-api/claude-sonnet-5-5'));
  assert.ok(ids.includes('api-provider/my-router/vendor/plain'));
  assert.ok(!ids.includes('api-provider/anthropic-api/claude-off'));
  const sonnet = catalog.models.find((row) => row.id === 'api-provider/anthropic-api/claude-sonnet-5-5');
  assert.equal(sonnet.label, 'Anthropic API \u00b7 claude-sonnet-5-5');
  assert.deepEqual(sonnet.reasoning_efforts, ['default', 'none', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(catalog.models.find((row) => row.id.endsWith('vendor/plain')).reasoning_efforts, ['default']);
  for (const unavailable of [{ configService: { getState: () => ({ apiProviders }) }, featureFlags: { api_providers: false } },
    { configService: { getState: () => ({ apiProviders }) }, hostMode: 'server' }, {}]) {
    assert.deepEqual(build(unavailable), { models: [], stale: false, available: false });
  }
});

test('data file queries are greyed out off Windows and with no project folder, never hidden (row 238)', () => {
  const ready = { state: 'ready' };
  assert.deepEqual(buildPlatformAvailability('win32', ready).tools.dataset, {
    managedSidecarRequired: true,
    platforms: ['win32'],
    workspaceRootRequired: true,
    enabled: true,
  });
  assert.equal(buildPlatformAvailability('linux', ready).tools.dataset.enabled, false, 'Windows only');
  assert.equal(buildPlatformAvailability('darwin', ready).tools.dataset.enabled, false, 'Windows only');
  assert.equal(buildPlatformAvailability('win32').tools.dataset.enabled, false, 'needs a project folder');
});
