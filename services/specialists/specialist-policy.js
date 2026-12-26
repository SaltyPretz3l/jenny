'use strict';

// Row 257 Wave 5 (D10): what a helper that runs as a specialist may use. One pure function decides it for the picker,
// the launch and the gate on every call. The ceiling is what the chat has now, less what no helper may ever have; the
// definition can only take from it. A name that is not in the ceiling is reported with its reason and never offered.

const { MANIFEST_TOOLS } = require('../tools/tool-manifest-index');

// Offered to every helper. The second list is offered only to a specialist that names the tool.
const HELPER_FAMILIES = new Set(['filesystem', 'git', 'code_intelligence']);
const NAMED_FAMILIES = new Set(['web', 'data']);
const NAMED_TOOLS = new Set(['knowledge_search', 'knowledge_view']);
// Lockstep with READ_ONLY_DISABLED_TOOLS (sidecar/ai/routing/sub_agent_invocation.py). `report_findings` draws a card
// in the chat it runs in: a helper that used it left its parent a report without the findings (live run, Wave 6).
const NEVER = new Set(['worktree_create', 'worktree_select', 'worktree_delete', 'propose_change', 'report_findings']);
// Wave 6, where the owner lets helpers have it: messages to the others of its run.
const MESSAGE = 'message_helper';
const MCP_RE = /^mcp__/u;
const MAX_TOOLS = 256;
const MAX_HIDDEN_SKILLS = 1024;

const BUILTIN_CATALOG = MANIFEST_TOOLS.map((tool) => Object.freeze({ name: tool.name, family: tool.tool_family || '',
  sideEffecting: tool.side_effecting === true, server: '' }));

/** The live tools of the servers the owner added, from the sidecar's own status (`tools_status`). */
function mcpCatalog(toolsStatus) {
  return Object.entries(toolsStatus && typeof toolsStatus === 'object' ? toolsStatus : {})
    .filter(([name, row]) => MCP_RE.test(name) && row?.source_kind === 'mcp' && row.server_name && row.available !== false)
    .map(([name, row]) => ({ name, family: row.tool_family || '', server: row.server_name,
      // A server that does not say a tool only reads is taken to change things.
      sideEffecting: row.side_effecting !== false }));
}

const setOf = (value) => new Set(Array.isArray(value) ? value : []);

// Why this tool is outside the ceiling, or ''.
function refused(tool, { named, writes, peers, denied, families, enabled }) {
  const helper = tool.name === MESSAGE ? peers : HELPER_FAMILIES.has(tool.family) && !NEVER.has(tool.name);
  const extra = NAMED_FAMILIES.has(tool.family) || NAMED_TOOLS.has(tool.name);
  if (!helper && !(extra && named)) return 'not_for_helpers';
  if (tool.sideEffecting && !writes) return 'read_only';
  if (denied.has(tool.name) || families.has(tool.family) || (enabled.size > 0 && !enabled.has(tool.name))) return 'not_in_chat';
  return '';
}

function mcpAccess(definition, { catalog, servers, writes, chat, denied }) {
  const tools = [];
  const missing = [];
  for (const server of definition.mcpServers || []) {
    const row = servers.find((entry) => entry.name === server);
    if (!row || row.enabled !== true) { missing.push({ kind: 'server', name: server, reason: row ? 'off' : 'unknown' }); continue; }
    if (writes) { missing.push({ kind: 'server', name: server, reason: 'not_for_writers' }); continue; }
    const own = catalog.filter((tool) => tool.server === server);
    const picked = (definition.tools || []).filter((name) => own.some((tool) => tool.name === name));
    const usable = own.filter((tool) => !tool.sideEffecting && !denied.has(tool.name) && !chat.denied.has(tool.name)
      && !chat.families.has(tool.family) && (chat.enabled.size === 0 || chat.enabled.has(tool.name))
      && (!picked.length || picked.includes(tool.name)));
    tools.push(...usable.map((tool) => tool.name));
    if (!usable.length) missing.push({ kind: 'server', name: server, reason: 'no_read_tools' });
  }
  return { tools, missing };
}

// The enabled skills of this chat the definition names, by full id. A bare name takes every enabled skill of that name.
function skillAccess(definition, skills) {
  if (!definition.skills) return { ids: null, hidden: [], missing: [] };
  const on = skills.filter((skill) => skill.enabled);
  const matches = (name) => on.filter((skill) => skill.id === name || skill.id.slice(skill.id.indexOf('/') + 1) === name);
  const ids = new Set();
  const missing = [];
  for (const name of definition.skills) {
    const found = matches(name);
    if (!found.length) missing.push({ kind: 'skill', name, reason: skills.some((skill) => skill.id.endsWith(name)) ? 'off' : 'unknown' });
    for (const skill of found) ids.add(skill.id);
  }
  return { ids: [...ids], hidden: on.filter((skill) => !ids.has(skill.id)).map((skill) => skill.id).slice(0, MAX_HIDDEN_SKILLS), missing };
}

/**
 * @param {object} input
 * @param {object} input.definition a parsed specialist
 * @param {boolean} [input.writes] the helper runs with a write plan
 * @param {object} [input.preferences] the chat's tool preferences (disabled_tools, disabled_tool_families, enabled_tools)
 * @param {object} [input.toolsStatus] the sidecar's live tool status
 * @param {{ name: string, enabled: boolean }[]} [input.servers] the MCP servers the owner added and whether each may run
 * @param {{ id: string, enabled: boolean }[]} [input.skills] the chat's skills
 * @param {boolean} [input.memory] the helper may keep notes
 * @param {boolean} [input.peers] helpers of one run may message each other here
 * @returns {{ tools: string[], skills: string[]|null, hiddenSkills: string[], missing: object[] }}
 */
function specialistAccess({ definition, writes = false, preferences = null, toolsStatus = null, servers = [], skills = [], memory = false,
  peers = false }) {
  const mayWrite = writes && definition.mode !== 'read';
  const chat = { denied: setOf(preferences?.disabled_tools), families: setOf(preferences?.disabled_tool_families),
    enabled: setOf(preferences?.enabled_tools) };
  const denied = setOf(definition.disallowedTools);
  const named = definition.tools ? new Set(definition.tools) : null;
  const mcpTools = mcpCatalog(toolsStatus);
  const missing = [];
  const tools = [];
  for (const tool of BUILTIN_CATALOG) {
    if (named && !named.has(tool.name)) continue;
    if (denied.has(tool.name)) continue;
    const reason = refused(tool, { named: Boolean(named), writes: mayWrite, peers, ...chat });
    if (!reason) tools.push(tool.name);
    else if (named) missing.push({ kind: 'tool', name: tool.name, reason });
  }
  const known = new Set([...BUILTIN_CATALOG, ...mcpTools].map((tool) => tool.name));
  for (const name of named || []) if (!known.has(name)) missing.push({ kind: 'tool', name, reason: 'unknown' });
  const mcp = mcpAccess(definition, { catalog: mcpTools, servers, writes: mayWrite, chat, denied });
  const skill = skillAccess(definition, skills);
  const extra = [
    ...(skill.ids?.length && !denied.has('load_skill') && !chat.denied.has('load_skill') ? ['load_skill'] : []),
    ...(memory && definition.memoryScope && !denied.has('memory') ? ['memory'] : []),
  ];
  return { tools: [...tools, ...mcp.tools, ...extra].slice(0, MAX_TOOLS), skills: skill.ids, hiddenSkills: skill.hidden,
    missing: [...missing, ...mcp.missing, ...skill.missing] };
}

/** The tools a definition may name, for the editor: what any helper gets, and what one gets only by name. */
function helperToolNames() {
  return BUILTIN_CATALOG.filter((tool) => HELPER_FAMILIES.has(tool.family) || NAMED_FAMILIES.has(tool.family)
    || NAMED_TOOLS.has(tool.name) || tool.name === MESSAGE)
    .filter((tool) => !NEVER.has(tool.name)).map((tool) => ({ name: tool.name, writes: tool.sideEffecting }));
}

/** Whether a `load_skill` call names a skill this specialist may use and the chat still has on. */
function skillCallAllowed(args, allowed, skills) {
  const scope = typeof args?.scope === 'string' ? args.scope.trim() : '';
  const name = typeof args?.name === 'string' ? args.name.trim() : '';
  if (!name) return false;
  const on = skills.filter((skill) => skill.enabled).map((skill) => skill.id);
  const bare = (id) => id.slice(id.indexOf('/') + 1);
  const hits = scope ? on.filter((id) => id === `${scope}/${name}`) : on.filter((id) => bare(id) === name || id === name);
  // Two skills of one name: the reader picks by scope, so every one it could pick must be allowed.
  return hits.length > 0 && hits.every((id) => allowed.includes(id));
}

module.exports = { helperToolNames, skillCallAllowed, specialistAccess };
