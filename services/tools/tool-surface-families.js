'use strict';

const { MANIFEST_TOOLS, manifestEntry } = require('./tool-manifest-index');

// Explicit per-tool surface overrides (`surface_family`) and always-on tools
// (`always_on`) live in services/tools/tool-manifest.json (row 235 W3.3).
const SURFACE_FAMILY_SPECS = [
  { id: 'files', section: 'project', sidecarFamilies: ['filesystem'] },
  { id: 'terminal', section: 'project', sidecarFamilies: ['shell'] },
  { id: 'git', section: 'project', sidecarFamilies: ['git'] },
  { id: 'python', section: 'project', sidecarFamilies: ['python'] },
  { id: 'code', section: 'project', sidecarFamilies: ['code_intelligence'] },
  { id: 'checks', section: 'project', sidecarFamilies: [] },
  { id: 'artifacts', section: 'create', sidecarFamilies: ['artifact', 'diagram'] },
  { id: 'images', section: 'create', sidecarFamilies: [] },
  { id: 'web', section: 'reach', sidecarFamilies: ['web'] },
  // Row 114: the model-driven browser; off unless a chat's switch says true (DEFAULT_OFF_FAMILIES below).
  { id: 'browser_use', section: 'reach', sidecarFamilies: ['browser_use'] },
  // Row 196: the real mouse and keyboard in granted programs; off unless a chat's switch says true.
  { id: 'computer_use', section: 'reach', sidecarFamilies: ['computer_use'] },
  { id: 'knowledge', section: 'reach', sidecarFamilies: ['knowledge'] },
  { id: 'home', section: 'reach', sidecarFamilies: ['home'] },
  // Row 69 Q6: session directory and primary-chat helper tools.
  { id: 'helpers', section: 'reach', sidecarFamilies: [] },
];

const SURFACE_FAMILIES = Object.freeze(SURFACE_FAMILY_SPECS.map((family) => Object.freeze({
  ...family,
  sidecarFamilies: Object.freeze(family.sidecarFamilies),
  toolNames: Object.freeze(
    MANIFEST_TOOLS.filter((tool) => tool.surface_family === family.id).map((tool) => tool.name)
  ),
})));

// Every other family is on until a chat switches it off. These are off until a chat switches them on,
// so a request that carries no preference (delegates, scheduled turns, CLI, hosted) never offers them.
const DEFAULT_OFF_FAMILIES = new Set(['browser_use', 'computer_use']);

// A request that names no preference still follows the chat's own switch for these.
function defaultOffFamilySwitches(overrides) {
  return Object.fromEntries([...DEFAULT_OFF_FAMILIES].map(id => [id, overrides?.[id] === true]));
}

const ALWAYS_ON_TOOL_NAMES = Object.freeze(
  MANIFEST_TOOLS.filter((tool) => tool.always_on === true).map((tool) => tool.name)
);

const LEGACY_TOGGLE_TO_SURFACE = Object.freeze({
  web_search: 'web', Bash: 'terminal', python_execute: 'python', file_tools: 'files',
});

function surfaceFamilyForTool(name, toolFamily) {
  const explicit = SURFACE_FAMILIES.find(family => family.toolNames.includes(name));
  if (explicit) return explicit.id;
  const sidecarFamily = toolFamily || manifestEntry(name)?.tool_family;
  return SURFACE_FAMILIES.find(family => family.sidecarFamilies.includes(sidecarFamily))?.id || '';
}

// Builtin and plugin tools share these transport names, so they never identify
// a connection (plugins carry an explicit connection_id instead).
const BRIDGE_SERVER_NAMES = new Set(['jenny_local_tools', 'electron_tool_bridge']);

function connectionIdForTool(name, entry) {
  if (typeof entry?.connection_id === 'string' && entry.connection_id.trim()) return entry.connection_id;
  if (entry?.source_kind === 'mcp' && typeof entry.server_name === 'string' && entry.server_name.trim()
    && !BRIDGE_SERVER_NAMES.has(entry.server_name)) {
    return `mcp:${entry.server_name}`;
  }
  return '';
}

function resolveRequestToolPreferences(raw, catalog) {
  const families = raw?.families && typeof raw.families === 'object' && !Array.isArray(raw.families)
    ? raw.families : {};
  const connections = raw?.connections && typeof raw.connections === 'object' && !Array.isArray(raw.connections)
    ? raw.connections : {};
  const disabledFamilies = new Set(SURFACE_FAMILIES.filter(family => families[family.id] === false
    || (DEFAULT_OFF_FAMILIES.has(family.id) && families[family.id] !== true)).map(family => family.id));
  if (families.files === false && typeof families.artifacts !== 'boolean') disabledFamilies.add('artifacts');
  const disabledConnections = new Set(Object.keys(connections).filter(id => connections[id] === false));
  const disabledTools = new Set();
  for (const tool of MANIFEST_TOOLS) {
    if (disabledFamilies.has(surfaceFamilyForTool(tool.name, tool.tool_family))) disabledTools.add(tool.name);
  }
  if (catalog && typeof catalog === 'object' && !Array.isArray(catalog)) {
    for (const [name, entry] of Object.entries(catalog)) {
      const connectionId = connectionIdForTool(name, entry);
      if (disabledFamilies.has(surfaceFamilyForTool(name, entry?.tool_family))
        || (connectionId && disabledConnections.has(connectionId))) disabledTools.add(name);
    }
  }
  for (const name of ALWAYS_ON_TOOL_NAMES) disabledTools.delete(name);
  return disabledTools.size ? { disabled_tools: [...disabledTools].sort() } : undefined;
}

module.exports = { SURFACE_FAMILIES, ALWAYS_ON_TOOL_NAMES, LEGACY_TOGGLE_TO_SURFACE,
  surfaceFamilyForTool, connectionIdForTool, resolveRequestToolPreferences, defaultOffFamilySwitches };
