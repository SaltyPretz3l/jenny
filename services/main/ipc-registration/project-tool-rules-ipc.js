'use strict';

// Row 252 checkpoints 3 and 4: the Settings side of command and MCP tool rules
// (services/tools/project-tool-rules.js). Only the trusted desktop window reaches these calls (the
// shared IPC authorizer). Listing never starts, tests or connects to a server: it shows the tools
// last seen. Refusals resolve `{ ok: false, error: { code, message } }`; nothing here throws.

const { evaluatePolicy } = require('../../tools/tool-policy-evaluator');
const { normalizeCommandStart } = require('../../tools/command-start');
const { ProjectToolRuleError, isAllowableCommand } = require('../../tools/project-tool-rules');
const { fromError, refusal } = require('./file-access-ipc');

function trimmed(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function toolLabel(tool) {
  return tool.split('__').slice(2).join('__') || tool;
}

function forSettings(rule) {
  const { id, kind, decision, status = 'ok' } = rule;
  return kind === 'mcp'
    ? { id, kind, decision, status, server: rule.server, tool: rule.tool, tool_label: toolLabel(rule.tool) }
    : { id, kind, decision, status, command: rule.command };
}

function projectToolRuleHandlers({ toolPermissionStore, backendService, mcpDiscoveryService, onSaved = () => {} }) {
  const mcpServers = () => mcpDiscoveryService?.settingsToolServers?.() || [];
  // One wrapper for every call: the store, the project's captured authority, and refusals as answers.
  const handler = (run) => (_, request) => {
    const store = toolPermissionStore?.projectToolRules;
    if (!store) return refusal('unavailable', 'These rules are unavailable in this window.');
    try {
      const authority = backendService?.projectAuthority?.captureProject?.(trimmed(request?.projectId));
      if (!authority?.root_path) throw new ProjectToolRuleError('project_unavailable', 'The project has no folder.');
      return { ok: true, ...run({ store, authority, request }) };
    } catch (error) {
      return fromError(error);
    }
  };
  const changing = (run, extra = () => ({})) => handler((context) => {
    const rule = run(context);
    onSaved();
    return { revision: context.store.revision, rule: forSettings(rule), ...extra(rule, context) };
  });
  // What a call the removed rule was about gets now, so Settings can say when an Allow was uncovered.
  const decisionAfter = (rule, authority) => {
    const command = rule.kind === 'command';
    return evaluatePolicy({
      descriptor: command ? { name: 'run_command', side_effecting: true, read_only: false, tool_family: 'shell', source_kind: 'builtin' }
        : { name: rule.tool, side_effecting: true, read_only: false, source_kind: 'mcp', server_name: rule.server },
      args: command ? { command: rule.command } : {}, snapshot: toolPermissionStore.getSnapshot(authority),
    }).decision;
  };
  const targetOf = ({ store, authority, request }) => {
    if (request?.kind === 'command') return { kind: 'command', command: String(request.command ?? '') };
    const server = trimmed(request?.server);
    const tool = trimmed(request?.tool);
    const listed = mcpServers().find((entry) => entry.name === server)?.tools.some((entry) => entry.name === tool);
    // An edited rule keeps its tool even when its server is off and lists none.
    const kept = store.list(authority).some((rule) => rule.id === request?.id && rule.server === server && rule.tool === tool);
    if (!listed && !kept) throw new ProjectToolRuleError('unknown_tool', 'Choose a tool from the list.');
    return { kind: 'mcp', server, tool };
  };
  return {
    'tools.listProjectToolRules': handler(({ store, authority }) => ({
      revision: store.revision, read_only_reason: store.readOnlyReason, protection: store.protection(),
      rules: store.list(authority).map(forSettings), mcp_servers: mcpServers(),
    })),
    'tools.previewProjectToolRule': (_, request) => {
      const store = toolPermissionStore?.projectToolRules;
      if (!store) return refusal('unavailable', 'These rules are unavailable in this window.');
      const typed = trimmed(request?.command);
      const { state } = normalizeCommandStart(typed);
      return { ok: true, state, command: typed.slice(0, 1024), can_allow: state === 'ok' && isAllowableCommand(typed),
        protection: store.protection() };
    },
    'tools.saveProjectToolRule': changing((context) => context.store.save({
      authority: context.authority, id: trimmed(context.request?.id), target: targetOf(context),
      decision: context.request?.decision, expectedRevision: context.request?.expectedRevision,
    })),
    'tools.removeProjectToolRule': changing(({ store, authority, request }) => store.remove({
      projectId: authority.project_id, id: trimmed(request?.id), expectedRevision: request?.expectedRevision,
    }), (rule, { authority }) => ({ after: decisionAfter(rule, authority) })),
    'tools.restoreProjectToolRule': changing(({ store, authority, request }) => store.restore({
      projectId: authority.project_id, id: trimmed(request?.id), expectedRevision: request?.expectedRevision,
    })),
  };
}

module.exports = { projectToolRuleHandlers };
