'use strict';

// Cross-language contract: every top-level key Electron's managed config
// emits (buildManagedSidecarConfig) must be consumed by the sidecar's config
// parser. There is no shared schema between the two runtimes, so this test
// reads sidecar/ai/config.py and its section modules as TEXT and collects the
// names they read through raw_config.get("...") / raw_config["..."] or name as a
// field-table row (`"key": partial(_as_..., ...)`, read by parse_field_table). Scanning
// production source is the deliberate exception here: it is the only way to
// check a Python reader from the Node lane. Keys consumed outside the parser
// are allowlisted below with the file that reads them, and each allowlist
// entry is itself verified.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const { BackendService } = require('../services/backend/backend-service');
const { DEFAULT_MANAGED_SHELL_MODEL } = require('../services/backend/backend-config');
const { buildManagedSidecarConfig } = require('../services/backend/managed-sidecar-lifecycle');
const { createFakeSafeStorage } = require('./helpers/fake-safe-storage');
const { cleanupTrackedResources, trackDirectory } = require('./helpers/resource-cleanup');

const REPO_ROOT = path.resolve(__dirname, '..');
// parse_runtime_config (config.py) merges the engine and tool sections.
const CONFIG_PARSER_FILES = Object.freeze([
  'sidecar/ai/config.py',
  'sidecar/ai/config_sections.py',
]);
const CONFIG_PARSER = CONFIG_PARSER_FILES.join(' + ');

// Emitted keys read by a sidecar module other than the parser's raw_config reads.
const CONSUMED_ELSEWHERE = Object.freeze({
  // parse_runtime_config calls desktop_policy_from_config(raw_config), which
  // reads DESKTOP_EXECUTION_POLICY_KEY = "desktop_execution_policy_version".
  desktop_execution_policy_version: 'sidecar/ai/execution_policy.py',
  // Startup applies the trusted normal-restart transfer before request routing.
  owned_process_handoff: 'sidecar/runtime/owned_process_tracking.py',
});

test.afterEach(async () => {
  await cleanupTrackedResources();
});

function readRepoFile(relativePath) {
  return fs.readFileSync(path.join(REPO_ROOT, relativePath), 'utf8');
}

function emittedManagedConfigKeys(extraOptions = {}, prepare = () => {}) {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-managed-config-parity-'));
  trackDirectory(userDataPath);
  const service = new BackendService({
    userDataPath,
    repoRoot: process.cwd(),
    pythonExecutable: process.execPath,
    safeStorage: createFakeSafeStorage(),
    defaultModel: DEFAULT_MANAGED_SHELL_MODEL,
    ...extraOptions,
  });
  prepare(service);
  return Object.keys(buildManagedSidecarConfig(service)).sort();
}

// Row 179: a ready local subagent engine under a cloud primary adds `local_subagent_engine`.
function emittedKeysWithLocalSubagentEngine() {
  const ninfer = {
    getStatus: () => ({ state: 'ready', pid: 1, alias: 'helper-model', artifactId: 'helper-model', contextSize: 65536 }),
    getBaseUrl: () => 'http://127.0.0.1:8034/v1',
    getApiKey: () => 'helper-launch-key-0123456789',
  };
  return emittedManagedConfigKeys({
    featureFlags: { local_subagent_engine: true },
    configService: { getState: () => ({ localSubagentEngine: { engine: 'ninfer', model: 'helper-model' } }) },
    getNinferManager: () => ninfer,
  }, (service) => {
    service.currentEngineType = 'codex-cli';
    service.ninferRuntime = { artifacts: { artifacts: [{ id: 'helper-model', model_id: 'helper-model' }] } };
  });
}

function configParserReadKeys() {
  const source = CONFIG_PARSER_FILES.map(readRepoFile).join('\n');
  const pattern = /raw_config(?:\.get\(|\[)\s*"([^"]+)"|^\s*"([a-z0-9_]+)":\s*(?:partial\(\s*)?_as_\w+/gm;
  return new Set([...source.matchAll(pattern)].map((match) => match[1] || match[2]));
}

test('every managed sidecar config key is consumed by the sidecar', () => {
  const emitted = emittedManagedConfigKeys();
  const read = configParserReadKeys();
  assert.ok(emitted.length > 50, `expected the full managed config, got ${emitted.length} keys`);
  const unread = emitted.filter((key) => !read.has(key) && !Object.hasOwn(CONSUMED_ELSEWHERE, key));
  assert.deepEqual(unread, [], `emitted but never read by ${CONFIG_PARSER}`);
});

test('the local subagent engine key is consumed by the sidecar', () => {
  const emitted = emittedKeysWithLocalSubagentEngine();
  assert.equal(emitted.includes('local_subagent_engine'), true, 'a ready helper is emitted');
  const read = configParserReadKeys();
  const unread = emitted.filter((key) => !read.has(key) && !Object.hasOwn(CONSUMED_ELSEWHERE, key));
  assert.deepEqual(unread, [], `emitted but never read by ${CONFIG_PARSER}`);
});

test('the parity allowlists stay true', () => {
  const emitted = new Set(emittedManagedConfigKeys());
  const read = configParserReadKeys();
  for (const [key, reader] of Object.entries(CONSUMED_ELSEWHERE)) {
    assert.equal(emitted.has(key), true, `${key} is no longer emitted; drop it from the allowlist`);
    assert.equal(read.has(key), false, `${key} is read by ${CONFIG_PARSER}; drop it from the allowlist`);
    assert.match(readRepoFile(reader), new RegExp(`"${key}"`), `${reader} must name ${key}`);
  }
});
