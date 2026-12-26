#!/usr/bin/env node
'use strict';

// Generates docs/inventory/catalogs/*.md from the code registries.
//   node scripts/docs/generate-inventory-catalogs.js           write every catalog
//   node scripts/docs/generate-inventory-catalogs.js --check   write nothing; exit 1 when one is stale or missing
// Output has no timestamps or machine paths: byte-identical across runs.

const fs = require('node:fs');
const path = require('node:path');

const {
  GENERATOR_PATH, cmp, code, escapeCell, formatDefault, renderCatalog, repoLink, table, yesNo,
} = require('./inventory-catalogs/common');
const { parseProtocolSets, renderJsonRpcMethods } = require('./inventory-catalogs/protocol');
const scans = require('./inventory-catalogs/scans');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const CATALOG_DIR = path.join('docs', 'inventory', 'catalogs');
const MAX_LISTED_FILES = 8;

function listFiles(files) {
  if (files.length <= MAX_LISTED_FILES) return files.join(', ');
  return `${files.slice(0, MAX_LISTED_FILES).join(', ')} and ${files.length - MAX_LISTED_FILES} more`;
}

function renderIpcBridge(entries) {
  const sorted = [...entries].sort((a, b) => cmp(a.file, b.file));
  let total = 0;
  const sections = sorted.map(({ file, descriptors }) => {
    const rows = Object.entries(descriptors).map(([method, descriptor]) => [
      code(method), escapeCell(descriptor.kind), descriptor.channel ? code(descriptor.channel) : '(none)', escapeCell(file),
    ]);
    total += rows.length;
    return [`## ${file}`, '', `Methods: ${rows.length}`, '', table(['Method', 'Kind', 'Channel', 'Descriptor file'], rows)].join('\n');
  });
  return renderCatalog({
    name: 'ipc-bridge',
    title: 'IPC bridge catalog',
    intro: 'Every method on the preload bridge, grouped by the descriptor file that defines it. A `local` method runs inside the preload context and has no channel.',
    sources: ['services/ipc-contract.js', 'services/ipc-contract/bridge-methods.js'],
    blocks: [`Bridge methods: ${total}. Descriptor files: ${sorted.length}.`, ...sections],
  });
}

function renderFeatureFlags(rows, envVars, retired = []) {
  const flagRows = rows.map((row) => [
    code(row.key), code(`JENNY_ENABLE_${row.env}`), row.default ? 'on' : 'off',
    yesNo(row.override), yesNo(row.forceDeny), row.dynamicDefault ? code(row.dynamicDefault) : '',
  ]);
  const retiredRows = retired.map(({ key, env, removeIn }) => [code(key), code(env), escapeCell(removeIn)]);
  const envRows = envVars.map(({ name, files }) => [code(name), escapeCell(listFiles([...files].sort(cmp)))]);
  const blocks = [
    `Feature flags: ${rows.length}. Retired flag env keys: ${retired.length}. Environment variables: ${envVars.length}.`,
    '## Feature flags',
    'Setting `JENNY_ENABLE_<env>=0` turns a flag off. "User override" means Settings may override the env default; "force-deny" means the `=0` kill switch also beats a stored override; "dynamic default" names the resolver in `services/feature-flags.js` that computes the default.',
    table(['Key', 'Env var', 'Default', 'User override', 'Force-deny', 'Dynamic default'], flagRows),
  ];
  if (retired.length) {
    blocks.push('## Retired flag env keys', 'Flags removed from the table. Each env name is still accepted and ignored until the release shown, so a leftover setting is harmless; nothing reads it.',
      table(['Key', 'Env var', 'Remove in'], retiredRows));
  }
  blocks.push(
    '## Environment variables',
    'Every `JENNY_*` name that tracked source (outside `tests/` and `docs/`) reads from the environment: a direct `env.JENNY_X` read or a quoted name passed to an env helper or `os.environ`. A quoted name that is not an env read would also appear here. `JENNY_ENABLE_<env>` names built from the flag table appear above and here only when code outside `services/feature-flag-table.js` names them literally.',
    table(['Name', 'Read in'], envRows),
  );
  return renderCatalog({
    name: 'feature-flags-and-env',
    title: 'Feature flags and environment variables catalog',
    intro: 'Every feature flag and every `JENNY_*` environment variable the code reads.',
    sources: ['services/feature-flag-table.js', 'services/feature-flags.js'],
    blocks,
  });
}

function renderToolIds(manifest) {
  const tools = [...manifest.tools].sort((a, b) => cmp(a.name, b.name));
  const rows = tools.map((tool) => [
    code(tool.name), escapeCell(tool.category), escapeCell(tool.owner), escapeCell(tool.tool_family),
    yesNo(tool.read_only), yesNo(tool.side_effecting), yesNo(tool.always_on), escapeCell((tool.surfaces || []).join(', ')),
  ]);
  return renderCatalog({
    name: 'tool-ids',
    title: 'Tool IDs catalog',
    intro: 'Every tool in the canonical tool manifest, sorted by name.',
    sources: ['services/tools/tool-manifest.json'],
    blocks: [
      `Tools: ${tools.length}`,
      table(['Tool', 'Category', 'Owner', 'Tool family', 'Read only', 'Side effecting', 'Always on', 'Surfaces'], rows),
    ],
  });
}

function renderErrorCodes(codes) {
  const byDomain = new Map();
  for (const row of codes) {
    const domain = row.code.split('-')[1];
    if (!byDomain.has(domain)) byDomain.set(domain, []);
    byDomain.get(domain).push(row);
  }
  const sections = [...byDomain.keys()].sort(cmp).map((domain) => {
    const rows = byDomain.get(domain).map((row) => [
      code(row.code), escapeCell(row.registryFiles.join(', ')), escapeCell(listFiles(row.otherFiles)),
    ]);
    return [`## ${domain}`, '', `Codes: ${rows.length}`, '', table(['Code', 'Registry file', 'Other source files'], rows)].join('\n');
  });
  return renderCatalog({
    name: 'error-codes',
    title: 'Error codes catalog',
    intro: 'Every `CMP-<DOMAIN>-<NNNN>` code that tracked `.js` and `.py` source names (outside `tests/` and `docs/`).',
    sources: ['services/backend/error-codes.js', 'sidecar/ai/error_codes.py', 'services/remote/remote-errors.js'],
    blocks: [
      `Error codes: ${codes.length}. Domains: ${byDomain.size}.`,
      'The prose registry with meanings is [docs/operations/error-codes.md](../../operations/error-codes.md); the drift check is [scripts/checks/check_error_codes.py](../../../scripts/checks/check_error_codes.py). "Registry file" lists the canonical constant tables that name the code; "Other source files" lists every other file that names it. An empty registry cell means only non-registry files name the code.',
      ...sections,
    ],
  });
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Nested plain objects flatten to dotted keys; arrays and empty objects are leaves.
function flattenSettings(state, prefix = '') {
  const rows = [];
  for (const [key, value] of Object.entries(state)) {
    const dotted = prefix ? `${prefix}.${key}` : key;
    if (isPlainObject(value) && Object.keys(value).length > 0) rows.push(...flattenSettings(value, dotted));
    else rows.push({ key: dotted, value: formatDefault(value) });
  }
  return rows.sort((a, b) => cmp(a.key, b.key));
}

function renderSettingsKeys(state) {
  const rows = flattenSettings(state);
  return renderCatalog({
    name: 'settings-keys',
    title: 'Settings keys catalog',
    intro: 'Every shell-config key with its default, flattened to dotted keys from `normalizeState({})`. Arrays and empty objects are single keys; long defaults are cut after 80 characters.',
    sources: ['services/shell-config-state.js'],
    blocks: [
      `Settings keys: ${rows.length}. Top-level keys: ${Object.keys(state).length}.`,
      table(['Key', 'Default'], rows.map((row) => [code(row.key), code(row.value)])),
    ],
  });
}

const README_ROWS = Object.freeze([
  ['ipc-bridge.md', 'Preload bridge methods', 'services/ipc-contract/descriptors-*.js'],
  ['feature-flags-and-env.md', 'Feature flags and `JENNY_*` environment variables', 'services/feature-flag-table.js and a source scan'],
  ['json-rpc-methods.md', 'Electron to sidecar JSON-RPC methods', 'sidecar/protocol.py and sidecar/ai/host_policy.py'],
  ['tool-ids.md', 'Tool IDs', 'services/tools/tool-manifest.json'],
  ['error-codes.md', '`CMP-*` error codes', 'error code tables and a source scan'],
  ['settings-keys.md', 'Shell-config keys and defaults', 'normalizeState({}) in services/shell-config-state.js'],
]);

function renderReadme() {
  return renderCatalog({
    name: 'README',
    title: 'Inventory catalogs',
    intro: 'Flat lists of every element in six registries, generated from the code so they cannot drift.',
    sources: ['scripts/docs/generate-inventory-catalogs.js'],
    blocks: [
      `Catalogs: ${README_ROWS.length}`,
      table(['Catalog', 'Lists', 'Source'], README_ROWS.map(([file, lists, source]) => [`[${file}](${file})`, lists, escapeCell(source)])),
      '## Commands',
      `- Regenerate: \`node ${GENERATOR_PATH}\`.\n- Check that the files are current (writes nothing, exits 1 when one is stale or missing): \`node ${GENERATOR_PATH} --check\`.`,
      'The per-system inventories in the parent folder link here instead of repeating these lists. See the [inventory index](../README.md).',
    ],
  });
}

function loadBridgeDescriptors(repoRoot) {
  const dir = path.join(repoRoot, 'services', 'ipc-contract');
  return fs.readdirSync(dir).filter((name) => /^descriptors-.*\.js$/.test(name)).sort(cmp)
    .map((file) => ({ file, descriptors: require(path.join(dir, file)) }));
}

function readText(repoRoot, relativePath) {
  return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

// Returns { 'ipc-bridge.md': text, ... } for every catalog, including the README.
function buildCatalogs(repoRoot = REPO_ROOT) {
  const files = scans.listTrackedFiles(repoRoot);
  const envSources = scans.readTrackedSources(repoRoot, files, scans.SOURCE_SUFFIXES);
  const errorSources = envSources.filter(({ file }) => scans.ERROR_CODE_SUFFIXES.has(path.posix.extname(file)));
  const { FEATURE_FLAG_TABLE, RETIRED_FEATURE_FLAG_ENV_KEYS } = require(path.join(repoRoot, 'services', 'feature-flag-table.js'));
  const retired = Object.entries(RETIRED_FEATURE_FLAG_ENV_KEYS)
    .map(([key, value]) => ({ key, env: value.env, removeIn: value.removeIn })).sort((a, b) => cmp(a.key, b.key));
  const { normalizeState } = require(path.join(repoRoot, 'services', 'shell-config-state.js'));
  const manifest = JSON.parse(readText(repoRoot, 'services/tools/tool-manifest.json'));
  return {
    'README.md': renderReadme(),
    'ipc-bridge.md': renderIpcBridge(loadBridgeDescriptors(repoRoot)),
    'feature-flags-and-env.md': renderFeatureFlags(FEATURE_FLAG_TABLE, scans.extractEnvVars(envSources), retired),
    'json-rpc-methods.md': renderJsonRpcMethods({
      protocolText: readText(repoRoot, 'sidecar/protocol.py'),
      hostPolicyText: readText(repoRoot, 'sidecar/ai/host_policy.py'),
    }),
    'tool-ids.md': renderToolIds(manifest),
    'error-codes.md': renderErrorCodes(scans.extractErrorCodes(errorSources)),
    'settings-keys.md': renderSettingsKeys(normalizeState({})),
  };
}

function readExisting(file) {
  try {
    return fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// options: { repoRoot, outDir, buildCatalogs, stdout, stderr } (all injectable for tests). Returns the exit code.
function main(argv = [], options = {}) {
  const repoRoot = options.repoRoot || REPO_ROOT;
  const outDir = options.outDir || path.join(repoRoot, CATALOG_DIR);
  const stdout = options.stdout || ((line) => process.stdout.write(`${line}\n`));
  const stderr = options.stderr || ((line) => process.stderr.write(`${line}\n`));
  const checkOnly = argv.includes('--check');
  const catalogs = (options.buildCatalogs || (() => buildCatalogs(repoRoot)))();
  const names = Object.keys(catalogs).sort(cmp);
  if (checkOnly) {
    const stale = names.filter((name) => readExisting(path.join(outDir, name)) !== catalogs[name]);
    for (const name of stale) stderr(`stale or missing: ${path.join(CATALOG_DIR, name).replace(/\\/g, '/')}`);
    if (stale.length) stderr(`${stale.length} catalog file(s) out of date. Run: node ${GENERATOR_PATH}`);
    else stdout(`ok: ${names.length} catalog files are current`);
    return stale.length ? 1 : 0;
  }
  fs.mkdirSync(outDir, { recursive: true });
  for (const name of names) {
    fs.writeFileSync(path.join(outDir, name), catalogs[name], { encoding: 'utf8' });
    stdout(`wrote ${path.join(CATALOG_DIR, name).replace(/\\/g, '/')}`);
  }
  return 0;
}

module.exports = {
  buildCatalogs,
  escapeCell,
  extractEnvVars: scans.extractEnvVars,
  extractErrorCodes: scans.extractErrorCodes,
  flattenSettings,
  formatDefault,
  main,
  parseProtocolSets,
  renderErrorCodes,
  renderFeatureFlags,
  renderIpcBridge,
  renderJsonRpcMethods,
  renderReadme,
  renderSettingsKeys,
  renderToolIds,
  repoLink,
};

if (require.main === module) process.exitCode = main(process.argv.slice(2));
