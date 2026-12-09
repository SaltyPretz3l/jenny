'use strict';

const { MANIFEST_TOOLS, manifestEntry } = require('./tool-manifest-index');

const SURFACE_FAMILIES = Object.freeze([
  { id: 'files', section: 'project', sidecarFamilies: ['filesystem'], toolNames: [] },
  { id: 'terminal', section: 'project', sidecarFamilies: ['shell'], toolNames: ['list_build_targets'] },
  { id: 'git', section: 'project', sidecarFamilies: ['git'], toolNames: [] },
  { id: 'python', section: 'project', sidecarFamilies: ['python'], toolNames: [] },
  { id: 'code', section: 'project', sidecarFamilies: ['code_intelligence'], toolNames: [] },
  { id: 'checks', section: 'project', sidecarFamilies: [], toolNames: ['workspace_present', 'preview_test', 'verify', 'run_view_look', 'run_view_restart'] },
  { id: 'artifacts', section: 'create', sidecarFamilies: ['artifact', 'diagram'], toolNames: [] },
  { id: 'images', section: 'create', sidecarFamilies: [], toolNames: ['image_generate'] },
  { id: 'web', section: 'reach', sidecarFamilies: ['web'], toolNames: [] },
  // Row 114: the model-driven browser; off unless a chat's switch says true (DEFAULT_OFF_FAMILIES below).
  { id: 'browser_use', section: 'reach', sidecarFamilies: ['browser_use'], toolNames: [] },
  // Row 196: the real mouse and keyboard in granted programs; off unless a chat's switch says true.
  { id: 'computer_use', section: 'reach', sidecarFamilies: ['computer_use'], toolNames: [] },
  { id: 'knowledge', section: 'reach', sidecarFamilies: ['knowledge'], toolNames: [] },
  { id: 'home', section: 'reach', sidecarFamilies: ['home'], toolNames: ['automation_list'] },
  // Row 69 Q6 (2026-10-20): the session directory joined Helpers when it left the always-on list.
  { id: 'helpers', section: 'reach', sidecarFamilies: [],
    toolNames: ['delegate', 'sessions_list', 'session_status', 'session_transcript', 'session_stop',
      // Row 136: Helpers, not always on, so primary-settings-tool-gate.js can deny it to every other chat.
      'session_prioritize',
      // Row 88: Helpers, not always on, so primary-settings-tool-gate.js can deny them to every other chat.
      'settings_get', 'settings_change',
      // Row 94 P1: same rule, so primary-settings-tool-gate.js can deny them to every other chat.
      'chat_organize', 'chat_configure',
      // Row 94 P2/P3: same rule for the project pair and app_view.
      'project_create', 'projects_list', 'app_view',
      // Row 94 P4: the export and the terminal pair (terminal_read also reaches project chats on the IDE's project).
      'session_export', 'terminal_read', 'terminal_run',
      // Row 85: same rule for the scheduled-check pair.
      'schedule_list', 'schedule_change',
      // Row 86: same rule for the digest read.
      'away_digest'] },
].map(family => Object.freeze({ ...family,
  sidecarFamilies: Object.freeze(family.sidecarFamilies), toolNames: Object.freeze(family.toolNames) })));

// Every other family is on until a chat switches it off. These are off until a chat switches them on,
// so a request that carries no preference (delegates, scheduled turns, CLI, hosted) never offers them.
const DEFAULT_OFF_FAMILIES = new Set(['browser_use', 'computer_use']);

// A request that names no preference still follows the chat's own switch for these.
function defaultOffFamilySwitches(overrides) {
  return Object.fromEntries([...DEFAULT_OFF_FAMILIES].map(id => [id, overrides?.[id] === true]));
}

const ALWAYS_ON_TOOL_NAMES = Object.freeze([
  'ask_user', 'suggest_next_step', 'exit_plan_mode', 'todo_write', 'todo_read', 'operation_status', 'jenny_status',
  'tool_search', 'load_skill', 'connections_list', 'session_spawn', 'session_wait', 'session_result',
  'memory', 'propose_git_action', 'propose_command', 'propose_session', 'complete_session_handoff',
  'session_message',
  // Row 69: like session_message, never stripped by the composer Tools toggle. The session directory
  // tools moved to Helpers; services/backend/session-directory-tool-gate.js decides which chats see them.
  'jenny_help',
  // Memory v2 (row 58): the memory tool's read-only look-back tools (W3, W4 search).
  'conversations_recent', 'conversation_open', 'conversations_search',
  // Row 60: the compaction recall tool for micro-compacted tool outputs.
  'recall_tool_output',
]);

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
