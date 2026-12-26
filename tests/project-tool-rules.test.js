'use strict';
// new-test-file: row 252 command and MCP tool rules are a new surface (store, snapshot, Settings IPC).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const COMMANDS = require('./fixtures/command-start-cases.json');
const PRECEDENCE = require('./fixtures/project-rule-precedence-cases.json');
const { matchCommandCall, matchCommandStart, normalizeCommandStart } = require('../services/tools/command-start');
const { evaluatePolicy, normalizePolicySnapshot } = require('../services/tools/tool-policy-evaluator');
const { ProjectToolRuleStore } = require('../services/tools/project-tool-rules');
const { McpDiscoveryService } = require('../services/mcp-discovery-service');
const { ToolPermissionStore } = require('../services/tools/tool-permission-store');
const { projectToolRuleHandlers } = require('../services/main/ipc-registration/project-tool-rules-ipc');

const ROOT = { project_id: 'project_alpha', root_path: 'D:\\work\\app', root_id: 'root_1', root_revision: 1, device_id: '7', inode: '11' };
const OTHER = { ...ROOT, project_id: 'project_beta', root_path: 'D:\\work\\other', root_id: 'root_2', inode: '12' };
const SEARCH = 'mcp__docs__search';
const descriptorOf = (tool) => (tool.startsWith('mcp__')
  ? { name: tool, side_effecting: true, read_only: false, tool_family: 'other', source_kind: 'mcp', server_name: 'docs' }
  : { name: tool, side_effecting: true, read_only: false, tool_family: 'shell', source_kind: 'builtin' });

function harness() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-ptr-'));
  const state = { protection: 'host', saves: 0, authority: ROOT,
    server: { name: 'docs', enabled: true, approved: true, configuration_digest: 'a'.repeat(64), tools_digest: 'b'.repeat(64) },
    tools: [{ name: SEARCH, label: 'search' }] };
  const file = path.join(directory, 'project-tool-rules.json');
  const permissions = new ToolPermissionStore(path.join(directory, 'tool-permissions.json'), { currentProtection: () => state.protection });
  const open = () => {
    permissions.projectToolRules = new ProjectToolRuleStore(file, { protection: () => state.protection,
      mcpServers: () => [state.server], onChange: () => permissions.notifyChange() });
    return permissions.projectToolRules;
  };
  open();
  const handlers = projectToolRuleHandlers({ toolPermissionStore: permissions, onSaved: () => { state.saves += 1; },
    backendService: { projectAuthority: { captureProject: () => state.authority } },
    mcpDiscoveryService: { settingsToolServers: () => [{ name: 'docs', reviewed: true, enabled: state.server.enabled, tools: state.tools }] } });
  const call = (name, request = {}) => handlers[`tools.${name}`]({}, { projectId: ROOT.project_id, expectedRevision: permissions.projectToolRules.revision, ...request });
  const decide = (tool, args, authority = ROOT) => evaluatePolicy({ descriptor: descriptorOf(tool), args, snapshot: permissions.getSnapshot(authority) });
  return { state, file, permissions, open, call, decide,
    run: (command, extra) => decide('run_command', { command, ...extra }).decision,
    save: (decision, command, extra) => call('saveProjectToolRule', { kind: 'command', command, decision, ...extra }),
    saveTool: (decision, extra) => call('saveProjectToolRule', { kind: 'mcp', server: 'docs', tool: SEARCH, decision, ...extra }) };
}

test('a typed rule and a command match as the shared cases say', () => {
  for (const [typed, state, start] of COMMANDS.rules) {
    assert.deepEqual(normalizeCommandStart(typed), start === null ? { state } : { state, start }, typed);
  }
  for (const [command, start, answer] of COMMANDS.matches) assert.equal(matchCommandStart(command, start), answer, `${command} / ${start}`);
  for (const [tool, args, answer] of COMMANDS.calls) assert.equal(matchCommandCall(tool, args, 'git push'), answer, `${tool} ${JSON.stringify(args)}`);
  assert.equal(normalizeCommandStart('x'.repeat(1025)).state, 'too_long');
  assert.equal(matchCommandStart('x'.repeat(32_769), 'git push'), 'unclear');
});

test('project rules rank as the shared cases say, before and after normalizing twice', () => {
  for (const entry of PRECEDENCE.cases) {
    const once = normalizePolicySnapshot({ version: 3, legacy_policies: {}, rules: entry.rules.map((name) => PRECEDENCE.rules[name]) });
    for (const snapshot of [once, normalizePolicySnapshot(JSON.parse(JSON.stringify(once)))]) {
      const decision = evaluatePolicy({ descriptor: descriptorOf(entry.tool), args: entry.args, mode: 'assist', snapshot });
      assert.deepEqual([decision.decision, decision.stage, decision.matched_rule_id], [entry.decision, entry.stage, entry.rule], JSON.stringify(entry));
    }
  }
});

test('command rules apply to their project only, survive a restart, and one command has one rule', () => {
  const h = harness();
  const never = h.save('deny', '  Git Push ');
  assert.deepEqual([never.ok, never.revision, never.rule.command, never.rule.status], [true, 1, 'git push', 'ok']);
  assert.equal(h.run('git push origin main'), 'deny');
  assert.equal(h.decide('run_command', { command: 'git push' }, OTHER).decision, 'ask');
  h.open();
  assert.equal(h.run('npm test && git push'), 'deny');
  const asked = h.save('ask', 'git push');
  assert.notEqual(asked.rule.id, never.rule.id);
  assert.equal(h.call('listProjectToolRules').rules.length, 1, 'the later word replaced it');
  assert.equal(h.decide('run_command', { command: 'git push' }).stage, 'user_ask_fresh');
  const edited = h.save('deny', 'git push --force', { id: asked.rule.id });
  assert.equal(edited.rule.id, asked.rule.id);
  assert.equal(h.run('git push'), 'ask');
  assert.equal(h.save('ask', 'x', { expectedRevision: 0 }).error.code, 'stale_revision');
  assert.equal(h.save('ask', 'x', { id: 'ptr_nope' }).error.code, 'not_found');
  assert.equal(h.save('ask', 'a && b').error.code, 'command_joined');
  assert.equal(h.save('maybe', 'x').error.code, 'invalid');
  assert.equal(h.state.saves, 3, 'only a stored change is pushed to the sidecar');
});

test('Always allow is the exact text, in the project folder, where commands ran when it was given', () => {
  const h = harness();
  assert.equal(h.save('auto', 'npm test').ok, true);
  assert.equal(h.run('npm test'), 'auto');
  assert.equal(h.run('npm test --fix'), 'ask');
  assert.equal(h.run('npm test', { cwd: 'packages/web' }), 'ask');
  assert.equal(h.run('npm test && npm run deploy'), 'ask');
  const status = () => h.call('listProjectToolRules').rules[0].status;
  h.state.protection = 'copy';
  assert.deepEqual([h.run('npm test'), status()], ['ask', 'protection_changed']);
  h.state.protection = 'host';
  assert.deepEqual([h.run('npm test'), status()], ['auto', 'ok']);
  const moved = { ...ROOT, root_id: 'root_9', root_path: 'E:\\app' };
  h.state.authority = moved;
  assert.deepEqual([h.decide('run_command', { command: 'npm test' }, moved).decision, status()], ['ask', 'folder_changed']);
  h.state.authority = ROOT;
  h.state.protection = 'unknown';
  assert.equal(h.save('auto', 'npm run lint').error.code, 'protection_unknown');
  assert.equal(h.save('auto', 'npm test > out.txt').error.code, 'command_unreadable');
});

test('a tool-wide Never still wins over a project Always allow', () => {
  const h = harness();
  h.save('auto', 'npm test');
  h.permissions.setPolicy('run_command', 'deny');
  assert.equal(h.run('npm test'), 'deny');
});

test('an MCP Always allow stops when the server changes; Ask and Never do not', () => {
  const h = harness();
  assert.equal(h.saveTool('auto').ok, true);
  const decision = () => h.decide(SEARCH, {}).decision;
  assert.equal(decision(), 'auto');
  assert.equal(h.decide('mcp__docs__write', {}).decision, 'ask');
  for (const change of [{ tools_digest: 'c'.repeat(64) }, { configuration_digest: 'c'.repeat(64) }, { approved: false }]) {
    const before = h.state.server;
    h.state.server = { ...before, ...change };
    assert.equal(decision(), 'ask', JSON.stringify(change));
    assert.equal(h.call('listProjectToolRules').rules[0].status, 'server_changed');
    h.state.server = before;
    assert.equal(decision(), 'auto');
  }
  h.state.server.enabled = false;
  assert.equal(h.call('listProjectToolRules').rules[0].status, 'ok', 'switched off is not changed');
  h.state.server.approved = false;
  h.state.tools = [];
  const { id } = h.call('listProjectToolRules').rules[0];
  assert.equal(h.saveTool('auto', { id }).error.code, 'server_unavailable');
  assert.equal(h.saveTool('deny').error.code, 'unknown_tool');
  const never = h.saveTool('deny', { id });
  assert.deepEqual([never.rule.server, never.rule.tool_label], ['docs', 'search']);
  assert.equal(decision(), 'deny');
});

test('Remove says what happens next, and Undo never renews a stale Allow', () => {
  const h = harness();
  h.permissions.grantAlwaysAllow('run_command', { command: 'git push' }, ROOT);
  const { rule } = h.save('ask', 'git push');
  const removed = h.call('removeProjectToolRule', { id: rule.id });
  assert.deepEqual([removed.after, removed.rule.command], ['auto', 'git push']);
  assert.equal(h.call('restoreProjectToolRule', { id: rule.id }).ok, true);
  assert.equal(h.run('git push'), 'ask');
  const allowed = h.saveTool('auto').rule;
  assert.equal(h.call('removeProjectToolRule', { id: allowed.id }).after, 'ask');
  h.state.server.tools_digest = 'c'.repeat(64);
  assert.equal(h.call('restoreProjectToolRule', { id: allowed.id }).ok, true);
  assert.equal(h.decide(SEARCH, {}).decision, 'ask');
  assert.equal(h.call('restoreProjectToolRule', { id: allowed.id }).error.code, 'not_found');
  assert.equal(h.call('removeProjectToolRule', { id: rule.id, projectId: 'project_alpha', expectedRevision: 0 }).error.code, 'stale_revision');
});

test('the preview reads a command as Save does', () => {
  const h = harness();
  const preview = (command) => { const { state, can_allow: canAllow } = h.call('previewProjectToolRule', { command }); return [state, canAllow]; };
  assert.deepEqual(preview(''), ['empty', false]);
  assert.deepEqual(preview('npm test'), ['ok', true]);
  assert.deepEqual(preview('npm test && ls'), ['joined', false]);
  assert.deepEqual(preview('echo $HOME'), ['unreadable', false]);
  assert.equal(h.call('listProjectToolRules').protection, 'host');
});

test('an unreadable or newer file makes every command and MCP tool ask, and takes no change', () => {
  const h = harness();
  h.permissions.grantAlwaysAllow('run_command', { command: 'npm test' }, ROOT);
  h.save('deny', 'git push');
  const saved = JSON.parse(fs.readFileSync(h.file, 'utf8'));
  for (const broken of ['{', JSON.stringify({ ...saved, schema_version: 2 }), JSON.stringify({ ...saved, extra: 1 }),
    JSON.stringify({ ...saved, rules: [{ ...saved.rules[0], decision: 'auto' }] })]) {
    fs.writeFileSync(h.file, broken);
    h.open();
    assert.ok(h.call('listProjectToolRules').read_only_reason);
    assert.equal(h.decide('run_command', { command: 'npm test' }).stage, 'user_ask_fresh');
    assert.equal(h.decide(SEARCH, {}).stage, 'user_ask_fresh');
    assert.equal(h.decide('write_file', { path: 'a.md' }).stage, 'tool_default');
    assert.equal(h.save('deny', 'x').error.code, 'read_only');
    assert.equal(fs.readFileSync(h.file, 'utf8'), broken, 'the file is left as it was');
  }
});

test('a changed rule reaches listeners of the permission store, and a changed server drops its old grants', () => {
  const h = harness();
  let heard = 0;
  h.permissions.onChange(() => { heard += 1; });
  h.save('ask', 'git push');
  assert.equal(heard, 1);
  h.permissions.grantAlwaysAllow(SEARCH, {}, ROOT);
  h.permissions.grantAlwaysAllow('mcp__docs2__search', {}, ROOT);
  h.permissions.forgetToolGrants('mcp__docs__');
  assert.deepEqual(h.permissions.listStoredDecisions().scoped_grants.map((grant) => grant.tool_name), ['mcp__docs2__search']);
});

test('a window without the store refuses instead of throwing', () => {
  const handlers = projectToolRuleHandlers({ toolPermissionStore: {}, backendService: null });
  for (const name of Object.keys(handlers)) assert.equal(handlers[name]({}, {}).error.code, 'unavailable', name);
});

test('a changed server clears its old Always allow grants when approved again, and rules bind to what was reviewed (row 252)', async () => {
  let digest = 'b';
  const backendService = { currentStatus: {}, sidecarClient: { connected: true, async request() {
    return { ok: true, identity: { name: 'My-Docs' }, transport: 'stdio', tools: [{ name: 'Search-All' }], tools_digest: digest.repeat(64), tool_count: 1, latency_ms: 1 };
  } }, async refreshManagedConfig() {} };
  const service = new McpDiscoveryService({ confirmStdio: async () => true, userDataPath: fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-ptr-')), backendService });
  const cleared = [];
  service.onToolsReReviewed = (prefix) => cleared.push(prefix);
  await service.createServer({ name: 'My-Docs', transport: 'stdio', command: 'node', args: ['server.js'] });
  assert.deepEqual(service.settingsToolServers(), [{ name: 'My-Docs', reviewed: false, enabled: false, tools: [] }]);
  const review = async () => { await service.testServer({ name: 'My-Docs' }); return service.approveServer({ name: 'My-Docs' }); };
  assert.equal((await review()).ok, true);
  assert.deepEqual(cleared, ['mcp__my_docs__']);
  assert.equal((await review()).ok, true);
  assert.equal(cleared.length, 1, 'the same server reviewed again keeps its grants');
  digest = 'c';
  assert.equal((await review()).ok, true);
  assert.equal(cleared.length, 2);
  const [server] = service.policyServers();
  assert.deepEqual([server.approved, server.enabled, server.tools_digest], [true, false, 'c'.repeat(64)]);
  assert.deepEqual(service.settingsToolServers()[0].tools, [{ name: 'mcp__my_docs__search_all', label: 'search_all' }]);
  service.onToolsReReviewed = () => { throw new Error('read-only'); };
  digest = 'd';
  assert.equal((await review()).error.code, 'grants_not_cleared');
});
