const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  cleanupTrackedResources,
  trackDirectory,
} = require('../helpers/resource-cleanup');
const {
  createManagedService,
  createManagedServiceWithConfig,
} = require('../helpers/managed-sidecar-runtime-helpers');

test.afterEach(async () => {
  await cleanupTrackedResources();
});

test('managed sidecar config keeps tools blocked until a workspace root is explicitly set', () => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-managed-config-'));
  trackDirectory(userDataPath);

  const originalWorkspaceRoot = process.env.JENNY_TOOLS_WORKSPACE_ROOT;
  const originalOllamaModels = process.env.OLLAMA_MODELS;
  delete process.env.JENNY_TOOLS_WORKSPACE_ROOT;
  delete process.env.OLLAMA_MODELS;
  try {
    const service = createManagedService(userDataPath);
    const config = service._buildManagedSidecarConfig();
    assert.equal(config.tools_workspace_root, null);
    assert.equal(config.tools_shell_enabled, false);
    assert.equal(config.tools_todo_enabled, true);
    assert.equal(config.tools_workspace_manifest_enabled, true);
    assert.equal(config.ollama_models_dir, null);
  } finally {
    if (originalWorkspaceRoot == null) {
      delete process.env.JENNY_TOOLS_WORKSPACE_ROOT;
    } else {
      process.env.JENNY_TOOLS_WORKSPACE_ROOT = originalWorkspaceRoot;
    }
    if (originalOllamaModels == null) {
      delete process.env.OLLAMA_MODELS;
    } else {
      process.env.OLLAMA_MODELS = originalOllamaModels;
    }
  }
});

test('managed sidecar config prefers the persisted workspace root over env fallback', () => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-managed-config-store-'));
  trackDirectory(userDataPath);
  const ollamaModelsDir = path.join(userDataPath, 'ollama-models');
  fs.mkdirSync(ollamaModelsDir, { recursive: true });

  const originalWorkspaceRoot = process.env.JENNY_TOOLS_WORKSPACE_ROOT;
  const originalOllamaModels = process.env.OLLAMA_MODELS;
  process.env.JENNY_TOOLS_WORKSPACE_ROOT = 'C:/env/workspace';
  process.env.OLLAMA_MODELS = ollamaModelsDir;
  try {
    const service = createManagedServiceWithConfig(userDataPath, {
      getState() {
        return {
          toolsWorkspaceRoot: 'C:/persisted/workspace',
        };
      },
    });
    const config = service._buildManagedSidecarConfig();
    assert.equal(config.tools_workspace_root, 'C:/persisted/workspace');
    assert.equal(config.tools_shell_enabled, true);
    assert.equal(config.ollama_models_dir, ollamaModelsDir);
  } finally {
    if (originalWorkspaceRoot == null) {
      delete process.env.JENNY_TOOLS_WORKSPACE_ROOT;
    } else {
      process.env.JENNY_TOOLS_WORKSPACE_ROOT = originalWorkspaceRoot;
    }
    if (originalOllamaModels == null) {
      delete process.env.OLLAMA_MODELS;
    } else {
      process.env.OLLAMA_MODELS = originalOllamaModels;
    }
  }
});

test('managed sidecar config forwards tool permission snapshot', () => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-managed-policy-snapshot-'));
  trackDirectory(userDataPath);

  const snapshot = {
    version: 2,
    legacy_policies: { read_file: 'auto' },
    rules: [
      {
        id: 'deny-writes',
        decision: 'deny',
        reason: 'Writes disabled',
        match: { tool_id: 'write_file' },
      },
    ],
  };
  const service = createManagedService(userDataPath);
  service.toolPermissionStore = {
    getSnapshot() {
      return snapshot;
    },
  };

  const config = service._buildManagedSidecarConfig();

  assert.deepEqual(config.tool_policy_snapshot, snapshot);
});

test('managed runtime defaults delegate on but preserves an explicit off preference', () => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-managed-delegate-default-'));
  trackDirectory(userDataPath);
  let state = {};
  const service = createManagedServiceWithConfig(userDataPath, {
    getState() {
      return state;
    },
  });

  assert.equal(service._buildManagedSidecarConfig().tools_subagents_enabled, true);
  state = { tools: { subagents: false } };
  assert.equal(service._buildManagedSidecarConfig().tools_subagents_enabled, false);
});

test('managed sidecar memory tool follows the memory_v2 kill switch', () => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-managed-memory-flag-'));
  trackDirectory(userDataPath);
  const config = { getState() { return {}; } };

  const on = createManagedServiceWithConfig(userDataPath, config, {
    featureFlags: { memory_v2_enabled: true },
  });
  const off = createManagedServiceWithConfig(userDataPath, config, {
    featureFlags: { memory_v2_enabled: false },
  });

  assert.equal(on._buildManagedSidecarConfig().tools_memory_enabled, true);
  assert.equal(off._buildManagedSidecarConfig().tools_memory_enabled, false);
});

test('managed sidecar config always keeps ollama_allow_auto_pull disabled', () => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-managed-auto-pull-'));
  trackDirectory(userDataPath);
  const config = { getState() { return {}; } };
  const build = featureFlags => createManagedServiceWithConfig(userDataPath, config, { featureFlags })
    ._buildManagedSidecarConfig();

  assert.equal(build({}).ollama_allow_auto_pull, false);
  assert.equal(build({ no_silent_model_pull: true }).ollama_allow_auto_pull, false);
  assert.equal(build({ no_silent_model_pull: false }).ollama_allow_auto_pull, false);
});

test('managed sidecar config carries the conversation index and the hybrid recall flag (row 58 W4)', () => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-managed-conversation-index-'));
  trackDirectory(userDataPath);
  const config = { getState() { return {}; } };
  const build = featureFlags => createManagedServiceWithConfig(userDataPath, config, { featureFlags })
    ._buildManagedSidecarConfig();

  const on = build({ memory_v2_enabled: true });
  assert.deepEqual(on.conversation_index, {
    enabled: true, db_path: path.join(userDataPath, 'conversation-index.db'),
  });
  assert.equal(on.memory_hybrid_recall_enabled, false);
  assert.equal(build({ memory_v2_enabled: false }).conversation_index, undefined);
  assert.equal(build({ memory_v2_enabled: true, memory_hybrid_recall: true }).memory_hybrid_recall_enabled, true);
});

test('managed sidecar config ignores an unusable OLLAMA_MODELS path', () => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-managed-config-bad-ollama-models-'));
  trackDirectory(userDataPath);

  const originalOllamaModels = process.env.OLLAMA_MODELS;
  process.env.OLLAMA_MODELS = path.join(userDataPath, 'missing-ollama-models');
  try {
    const service = createManagedService(userDataPath);
    const config = service._buildManagedSidecarConfig();
    assert.equal(config.ollama_models_dir, null);
  } finally {
    if (originalOllamaModels == null) {
      delete process.env.OLLAMA_MODELS;
    } else {
      process.env.OLLAMA_MODELS = originalOllamaModels;
    }
  }
});

test('managed sidecar config forwards the personality workspace root when available', () => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-managed-config-personality-'));
  trackDirectory(userDataPath);

  const service = createManagedService(userDataPath);
  service.personalityWorkspace = {
    workspacePath: 'C:/Users/test/AppData/Roaming/Jenny/personality',
  };

  const config = service._buildManagedSidecarConfig();

  // Personality v3: the sidecar never read this key; Electron no longer sends it.
  assert.equal(Object.prototype.hasOwnProperty.call(config, 'personality_workspace_root'), false);
  assert.equal(
    config.background_runtime_root,
    path.join(userDataPath, 'background-memory')
  );
});

test('managed sidecar config forwards hidden tool-cap and diagnostics settings when present', () => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-managed-config-hidden-'));
  trackDirectory(userDataPath);

  const service = createManagedServiceWithConfig(userDataPath, {
    getState() {
      return {
        maxToolsPerTurn: 9,
        maxBudgetUsd: 42.75,
        modelTuning: { streamInactivitySecondsByModel: { 'mock-v1': 240 } },
        diagnosticsLogLevel: 'warning',
        diagnosticsCaptureMode: 'sanitized_snippets',
        ollamaRequestTimeoutSeconds: 420,
      };
    },
  });

  const config = service._buildManagedSidecarConfig();

  assert.equal(config.max_tools_per_turn, 9);
  assert.equal(config.max_budget_usd, 42.75);
  assert.equal(config.chunk_inactivity_seconds, 240);
  assert.equal(config.chunk_inactivity_seconds_is_override, true);
  assert.equal(config.diagnostics_log_level, 'warning');
  assert.equal(config.diagnostics_capture_mode, 'sanitized_snippets');
  assert.equal(config.ollama_request_timeout_seconds, 420);
});

test('managed sidecar config only enables the todo tool when explicitly configured', () => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-managed-config-todo-'));
  trackDirectory(userDataPath);

  const service = createManagedServiceWithConfig(userDataPath, {
    getState() {
      return {
        tools: { todo: true },
      };
    },
  });

  const config = service._buildManagedSidecarConfig();

  assert.equal(config.tools_todo_enabled, true);
});

test('managed sidecar config reads the canonical nested tools settings shape', () => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-managed-config-tools-shape-'));
  trackDirectory(userDataPath);

  const service = createManagedServiceWithConfig(userDataPath, {
    getState() {
      return {
        toolsWorkspaceRoot: userDataPath,
        tools: {
          web: true,
          browser: true,
          worktree: true,
          mermaid: true,
          lsp: true,
          imageRead: true,
          pythonRuntime: true,
          todo: true,
          fileTools: true,
        },
      };
    },
  });

  service.toolExecutor = {};
  const config = service._buildManagedSidecarConfig();

  assert.equal(config.tools_web_enabled, true);
  assert.equal(config.tools_worktree_enabled, true);
  assert.equal(config.electron_tool_bridge_enabled, true);
  assert.equal(Object.hasOwn(config, 'tools_mermaid_enabled'), false);
  assert.equal(config.tools_lsp_enabled, true);
  assert.equal(config.tools_image_read_enabled, true);
  assert.equal(config.tools_python_runtime_enabled, true);
  assert.equal(config.tools_todo_enabled, true);
});

test('the lsp tool is on unless the owner saved it off (row 224 C8c)', () => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-managed-config-lsp-'));
  trackDirectory(userDataPath);
  const enabledFor = (tools) => {
    const service = createManagedServiceWithConfig(userDataPath, {
      getState() { return { toolsWorkspaceRoot: userDataPath, ...(tools === undefined ? {} : { tools }) }; },
    });
    service.toolExecutor = {};
    return service._buildManagedSidecarConfig().tools_lsp_enabled;
  };
  assert.equal(enabledFor(undefined), true, 'nothing saved: on');
  assert.equal(enabledFor({ web: true }), true, 'other tools saved, lsp never touched: on');
  assert.equal(enabledFor({ lsp: false }), false, 'a saved off is kept');
  assert.equal(enabledFor({ lsp: true }), true);
});

test('managed sidecar config forwards runtime feature flags from Electron', () => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-managed-config-runtime-flags-'));
  trackDirectory(userDataPath);

  const service = createManagedServiceWithConfig(
    userDataPath,
    {
      getState() {
        return {};
      },
    },
    {
      featureFlags: {
        multiplexer: true,
        chat_cancel: true,
      },
    }
  );

  const config = service._buildManagedSidecarConfig();

  assert.equal(config.feature_flags.multiplexer, true);
  assert.equal(config.feature_flags.chat_cancel, true);
});

test('managed sidecar config derives sidecar feature-flag config from Electron feature flags', () => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-managed-config-feature-flags-'));
  trackDirectory(userDataPath);

  const service = createManagedServiceWithConfig(
    userDataPath,
    {
      getState() {
        return {};
      },
    },
    {
      featureFlags: {
        workspace_manifest: true,
        repo_delta_resume: true,
      },
    }
  );

  const config = service._buildManagedSidecarConfig();

  assert.equal(config.tools_workspace_manifest_enabled, true);
  assert.equal(config.feature_flags.workspace_manifest, true);
  assert.equal(config.repo_delta_resume_enabled, true);
  assert.equal(config.feature_flags.repo_delta_resume, true);
});

test('managed sidecar config does not mutate service.featureFlags when merging provider patches', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-runtime-canonical-config-'));
  trackDirectory(root);
  const service = createManagedService(root);
  const flags = { session_runtime: true, prompt_cache: true };
  service.featureFlags = { ...flags };
  service.providerIntegrationRegistry = { getManagedConfigPatch: () => ({
    feature_flags: { prompt_cache: false } }) };
  const config = service._buildManagedSidecarConfig();
  assert.equal(config.feature_flags.prompt_cache, false);
  assert.deepEqual(service.featureFlags, flags);
});

test('ChatGPT runtime config forwards only the current catalog metadata snapshot', () => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-chatgpt-catalog-config-'));
  trackDirectory(userDataPath);
  const service = createManagedService(userDataPath);
  service.currentEngineType = 'chatgpt';
  service.currentModel = 'gpt-6.1-sol';
  service.chatgptAuthService = { getAccountId: () => 'fixture-account' };
  const rows = [{ id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol', context_length: 128000,
    reasoning_efforts: ['low', 'medium'], default_reasoning_effort: 'medium', vision: false }];
  service.chatgptModelCatalogService = { snapshot: () => ({ models: rows }) };
  const config = service._buildManagedSidecarConfig();
  assert.deepEqual(config.chatgpt_model_catalog, rows);
  assert.equal(config.chatgpt_access_token, undefined);
  service.chatgptModelCatalogService = { snapshot: () => ({ models: null }) };
  assert.deepEqual(service._buildManagedSidecarConfig().chatgpt_model_catalog, []);
});

test('managed sidecar config turns the computer tool off for every chat when the Settings switch is off (row 196)', () => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-managed-config-computer-'));
  trackDirectory(userDataPath);
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    const flagged = (state, featureFlags = { tools_computer_use_enabled: true }) => createManagedServiceWithConfig(
      userDataPath,
      { getState: () => state },
      { featureFlags }
    )._buildManagedSidecarConfig().tools_computer_use_enabled;
    assert.equal(flagged({ tools: { computer: false } }), false);
    assert.equal(flagged({ tools: { computer: true } }), true);
    assert.equal(flagged({ tools: {} }), true, 'a missing value means on');
    assert.equal(flagged({}), true, 'no stored tools state means on');
    assert.equal(flagged({ tools: { computer: true } }, { tools_computer_use_enabled: false }), false, 'the feature flag still gates it');
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
});

test('managed sidecar config sends the dataset tools switch and passes the three data-query limits through (row 238)', () => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-managed-config-dataset-'));
  trackDirectory(userDataPath);
  const build = (state, featureFlags = { tools_dataset_enabled: true }) => createManagedServiceWithConfig(
    userDataPath,
    { getState: () => state },
    { featureFlags }
  )._buildManagedSidecarConfig();
  assert.equal(build({ tools: {} }).tools_dataset_enabled, true, 'a missing value means on');
  assert.equal(build({}).tools_dataset_enabled, true, 'no stored tools state means on');
  assert.equal(build({ tools: { dataset: true } }).tools_dataset_enabled, true);
  assert.equal(build({ tools: { dataset: false } }).tools_dataset_enabled, false, 'the Settings switch turns it off');
  assert.equal(build({ tools: { dataset: true } }, { tools_dataset_enabled: false }).tools_dataset_enabled, false, 'the kill switch wins over the Settings switch');
  const unset = build({ tools: {} });
  assert.equal(unset.tools_dataset_timeout_seconds, null, 'unset leaves the sidecar default (120)');
  assert.equal(unset.tools_dataset_max_memory_mb, null, 'unset leaves the sidecar default (2048)');
  assert.equal(unset.tools_dataset_max_spill_gb, null, 'unset leaves the sidecar default (8)');
  const tuned = build({ tools: {}, tools_dataset_timeout_seconds: 300, tools_dataset_max_memory_mb: 4096, tools_dataset_max_spill_gb: 16 });
  assert.equal(tuned.tools_dataset_timeout_seconds, 300);
  assert.equal(tuned.tools_dataset_max_memory_mb, 4096);
  assert.equal(tuned.tools_dataset_max_spill_gb, 16);
  const outOfRange = build({ tools: {}, tools_dataset_timeout_seconds: 4, tools_dataset_max_memory_mb: 100, tools_dataset_max_spill_gb: 65 });
  assert.equal(outOfRange.tools_dataset_timeout_seconds, null, 'out of range is dropped, never clamped');
  assert.equal(outOfRange.tools_dataset_max_memory_mb, null);
  assert.equal(outOfRange.tools_dataset_max_spill_gb, null);
});
