'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  SessionExecutionAuthority,
  getTrustedExecutionBinding,
  validateRuntimeOperation,
} = require('../../services/backend/session-execution-authority');
const { executeElectronToolRequest } = require('../../services/backend/electron-tool-bridge');
const { approveToolCall } = require('../../services/backend/backend-chat-stream');
const { setSessionPreferences } = require('../../services/backend/backend-sessions');
const { ElectronSessionStore } = require('../../services/backend/electron-session-store');
const { ToolExecutor } = require('../../services/tools/tool-executor');
const homeTool = require('../../services/tools/builtin/home-tool');

const ROOT_A = Object.freeze({
  project_id: 'project_alpha',
  root_path: 'G:\\projects\\alpha',
  root_id: 'root-alpha',
  root_revision: 3,
  device_id: '7',
  inode: '11',
});
const ROOT_B = Object.freeze({ ...ROOT_A, root_path: 'G:\\projects\\beta',
  root_id: 'root-beta', root_revision: 4, inode: '12' });
const PLUGIN_TOOL = 'plugin:acme-labs:widgets:compute';
const REA_TOOL = 'mcp__rea__binary_session';
const { externalMcpExecutionDescriptor } = require('../../services/backend/execution-tool-descriptors');

// The composition's resolver, with the host-side facts injected (row 53).
function externalResolver({ toolsStatus = {}, approved = ['rea'] } = {}) {
  return (toolName) => externalMcpExecutionDescriptor(toolName, {
    statusEntry: toolsStatus[toolName], approvedServerNames: new Set(approved),
  });
}

function reaStatus({ sideEffecting = true, available = true, serverName = 'rea' } = {}) {
  return { [REA_TOOL]: { available, reason: null, display_name: REA_TOOL, source_kind: 'mcp',
    tool_family: 'other', server_name: serverName, side_effecting: sideEffecting } };
}

function createHarness({ decision = 'auto', mode = 'assist', readOnly = false,
  approvalMode = 'prompt', resolveExternalToolDescriptor = null, runMode = '' } = {}) {
  let currentAuthority = ROOT_A;
  let readOnlyCommandsOn = true;
  let currentDecision = decision;
  let currentRules = [];
  let legacyShell = null;
  const controller = new AbortController();
  const checkpointCalls = [];
  const scopedGit = { createCheckpoint: async (options) => {
    checkpointCalls.push(options);
    return { ok: true, created: true,
      ref: 'refs/jenny/checkpoints/session-alpha/1', sequence: 1 };
  } };
  const scopedArtifact = { identity: 'scoped-artifact' };
  const lspCalls = [];
  let lspAnswer = { status: 'ready', errors: [], errorCount: 0 };
  const scopedLsp = { fileErrors: async (relative, options) => {
    lspCalls.push({ relative, options });
    if (lspAnswer instanceof Error) throw lspAnswer;
    return lspAnswer;
  } };
  const projectAuthority = {
    _sessionStore: runMode ? { getSessionSummary: () => ({ run_mode: runMode }) } : undefined,
    captureSession(sessionId) {
      if (sessionId !== 'session-alpha') throw new Error('session not found');
      return currentAuthority;
    },
    requireCurrent(authority) {
      if (authority.root_id !== currentAuthority.root_id
        || authority.root_revision !== currentAuthority.root_revision) {
        throw new Error('Project authority is stale.');
      }
      return authority;
    },
  };
  const permissionStore = {
    getSnapshot(authority) {
      assert.equal(authority.project_id, 'project_alpha');
      return { version: 3, legacy_policies: { read_file: currentDecision,
        write_file: currentDecision, jenny_status: currentDecision, create_artifact: currentDecision,
        [PLUGIN_TOOL]: currentDecision, ...(legacyShell ? { run_command: legacyShell } : {}) },
        rules: currentRules };
    },
  };
  const authorityService = new SessionExecutionAuthority({
    projectAuthority,
    permissionStore,
    knowledgeService: { getSidecarConfig: ({ projectId }) => ({
      tools_knowledge_enabled: true,
      knowledge_roots: [`G:\\knowledge\\${projectId}`],
    }) },
    skillsService: { getSidecarConfig: ({ authority }) => ({
      skills_bundled_root: 'G:\\app\\skills',
      skills_user_root: 'G:\\user\\skills',
      skills_project_root: `${authority.root_path}\\.jenny\\skills`,
      skills_bundled_enabled: true,
      skills_user_enabled: true,
      skills_project_enabled: true,
      skills_disabled_ids: ['unsafe-skill'],
      skills_auto_index: 'auto',
    }) },
    resolveProjectWorkspaceServices: (authority, { sessionId }) => {
      assert.deepEqual(authority, currentAuthority);
      assert.equal(sessionId, 'session-alpha');
      return { workspaceGitService: scopedGit, artifactService: scopedArtifact, workspaceLspService: scopedLsp,
        configService: { getToolsWorkspaceRoot: () => authority.root_path } };
    },
    resolveExternalToolDescriptor,
    isReadOnlyCommandsEnabled: () => readOnlyCommandsOn,
    randomUUID: () => '8f04ce56-3fd5-4f3f-907c-3a0a6ea83580',
  });
  const binding = authorityService.captureSession('session-alpha', {
    requestId: 'request-alpha', signal: controller.signal, mode, readOnly, approvalMode,
  });
  return {
    authorityService,
    binding,
    checkpointCalls,
    lspCalls,
    setLspAnswer(value) { lspAnswer = value; },
    controller,
    scopedArtifact,
    scopedGit,
    setAuthority(value) { currentAuthority = value; },
    setDecision(value) { currentDecision = value; },
    setReadOnlyCommands(value) { readOnlyCommandsOn = value; },
    setLegacyShell(value) { legacyShell = value; },
    setRules(value) { currentRules = value; },
  };
}

function operation(overrides = {}) {
  return {
    api_version: '2026-10-15',
    schema_version: 1,
    request_id: 'request-alpha',
    session_id: 'session-alpha',
    authority_revision: '8f04ce56-3fd5-4f3f-907c-3a0a6ea83580',
    operation_id: 'tool-call-1',
    phase: 'check',
    tool_name: 'read_file',
    arguments: { path: 'README.md' },
    ...overrides,
  };
}

test('live tool disables grow only for open bindings of the selected session', () => {
  const authority = new SessionExecutionAuthority({
    projectAuthority: { captureSession: () => ROOT_A, requireCurrent: () => ROOT_A },
    permissionStore: { getSnapshot: () => ({ version: 3,
      legacy_policies: { read_file: 'auto', jenny_status: 'auto' }, rules: [] }) },
    knowledgeService: { getSidecarConfig: () => ({ knowledge_roots: [] }) },
    resolveProjectWorkspaceServices: () => ({}),
    randomUUID: () => operation().authority_revision,
  });
  const bind = sessionId => authority.captureSession(sessionId, { requestId: 'request-alpha' });
  const first = bind('session-alpha');
  const second = bind('session-alpha');
  const closed = bind('session-alpha');
  const other = bind('session-other');
  authority.close(closed);
  assert.equal(authority.checkRuntimeOperation(first, operation()).status, 'granted');
  assert.equal(authority.disableToolsForSession('unknown', ['read_file']), 0);
  assert.equal(authority.disableToolsForSession('session-alpha', [null, 42, {}, '']), 0);
  assert.equal(authority.disableToolsForSession('session-alpha', ['read_file', 'jenny_status']), 2);
  for (const binding of [first, second]) {
    const denied = authority.checkRuntimeOperation(binding, operation());
    assert.equal(denied.status, 'rejected');
    assert.equal(denied.error.reason, 'tool_disabled');
    assert.equal(denied.error.message, 'The tool is disabled for this request.');
    assert.equal(authority.checkRuntimeOperation(binding,
      operation({ tool_name: 'jenny_status', arguments: {} })).status, 'granted');
  }
  assert.equal(authority.checkRuntimeOperation(other,
    operation({ session_id: 'session-other' })).status, 'granted');
  assert.equal(authority.disableToolsForSession('session-alpha', []), 0);
  assert.equal(authority.disableToolsForSession('session-alpha', ['read_file']), 0);
  authority.noteApproved(first, { operationId: 'tool-call-1', toolName: 'read_file',
    arguments: operation().arguments });
  assert.equal(authority.checkRuntimeOperation(first, operation()).error.reason, 'tool_disabled');
  const next = bind('session-alpha');
  assert.equal(authority.checkRuntimeOperation(next, operation()).status, 'granted');
  for (const binding of [first, second, next]) authority.close(binding);
  assert.equal(authority.disableToolsForSession('session-alpha', ['write_file']), 0);
  authority.close(other);
});

test('a binding captured later in the turn starts from the chat\'s current tool switches', () => {
  let stored = [];
  let fail = false;
  const authority = new SessionExecutionAuthority({
    projectAuthority: { captureSession: () => ROOT_A, requireCurrent: () => ROOT_A },
    permissionStore: { getSnapshot: () => ({ version: 3,
      legacy_policies: { read_file: 'auto', jenny_status: 'auto' }, rules: [] }) },
    knowledgeService: { getSidecarConfig: () => ({ knowledge_roots: [] }) },
    resolveProjectWorkspaceServices: () => ({}),
    resolveSessionDisabledTools: (sessionId) => {
      assert.equal(sessionId, 'session-alpha');
      if (fail) throw new Error('session store unavailable');
      return stored;
    },
    randomUUID: () => operation().authority_revision,
  });
  const capture = () => authority.captureSession('session-alpha', { requestId: 'request-alpha' });
  const first = capture();
  assert.equal(authority.checkRuntimeOperation(first, operation()).status, 'granted');

  // The user switches Files off mid-turn; the turn pauses and resumes on a new binding.
  stored = ['read_file', 'jenny_status'];
  authority.close(first);
  const resumed = capture();
  assert.equal(authority.checkRuntimeOperation(resumed, operation()).error.reason, 'tool_disabled');
  assert.equal(authority.checkRuntimeOperation(resumed,
    operation({ tool_name: 'jenny_status', arguments: {} })).status, 'granted', 'always-on tools stay on');
  const availability = getTrustedExecutionBinding(resumed).describeToolAvailability({
    read_file: { available: true }, jenny_status: { available: true },
  });
  assert.equal(availability.tools_status.read_file.available, false);
  assert.equal(availability.tools_status.read_file.reason, 'disabled for this request');
  assert.equal(availability.tools_status.jenny_status.available, true);
  authority.close(resumed);

  // A failing lookup never blocks the capture; the request's own preferences still apply.
  fail = true;
  const fallback = capture();
  assert.equal(authority.checkRuntimeOperation(fallback, operation()).status, 'granted');
  authority.close(fallback);
});

test('live tool disables retain at most 512 names per binding', () => {
  const { authorityService: authority, binding } = createHarness();
  const names = Array.from({ length: 512 }, (_, i) => `unknown_${i}`);
  assert.equal(authority.disableToolsForSession('session-alpha', names), 1);
  assert.equal(authority.disableToolsForSession('session-alpha', ['read_file']), 0);
  assert.equal(authority.checkRuntimeOperation(binding, operation()).status, 'granted');
  authority.close(binding);
});

test('captures an immutable closed execution context with scoped knowledge and skills', () => {
  const { authorityService, binding } = createHarness();
  const context = authorityService.toExecutionContext(binding);

  assert.deepEqual(Object.keys(context).sort(), [
    'authority_revision', 'device_id', 'inode', 'knowledge_roots', 'project_id',
    'root_id', 'root_path', 'root_revision', 'schema_version', 'skills_config',
    'tool_policy_snapshot',
  ]);
  assert.equal(context.project_id, 'project_alpha');
  assert.deepEqual(context.knowledge_roots, ['G:\\knowledge\\project_alpha']);
  assert.equal(context.skills_config.skills_project_enabled, true);
  assert.equal(Object.isFrozen(context), true);
  assert.equal(Object.isFrozen(context.tool_policy_snapshot), true);
  assert.equal(getTrustedExecutionBinding(binding).services.artifactService.identity,
    'scoped-artifact');
  assert.equal(getTrustedExecutionBinding({}), null);
});

test('Jenny status reports the calling project and Plan gates instead of global availability', async () => {
  const harness = createHarness();
  harness.setAuthority({ ...ROOT_A, root_path: null, root_id: null, root_revision: 0,
    device_id: null, inode: null });
  const binding = harness.authorityService.captureSession('session-alpha', {
    requestId: 'request-status', mode: 'plan',
    toolPreferences: { disabled_tools: ['web_search'] },
  });
  const source = { engine: 'replay', tools_status: {
    write_file: { available: true, reason: null },
    read_file: { available: true, reason: null },
    exit_plan_mode: { available: false, reason: 'tool is available only in plan mode' },
    todo_read: { available: true, reason: null },
    web_search: { available: true, reason: null },
    verify: { available: false, reason: 'config disabled' },
  } };
  const { getJennyStatus } = require('../../services/backend/jenny-status-composer');
  const service = { currentStatus: source, getBackendStatus: () => ({ phase: 'ready' }) };
  let options;
  const result = await require('../../services/tools/builtin/jenny-status-tool').execute({ section: 'runtime' }, {
    executionAuthority: binding, sessionId: 'session-alpha',
    backendService: { getJennyStatus: value => { options = value; return getJennyStatus(service, value); } },
  });
  const runtime = JSON.parse(result.content).runtime;
  assert.equal(options.session_id, 'session-alpha');
  assert.equal(runtime.tools_status_scope, 'request');
  assert.equal(runtime.workspace_configured, false);
  assert.equal(runtime.plan_mode, true);
  assert.equal(runtime.tools_status.read_file.available, false);
  assert.equal(runtime.tools_status.write_file.available, false);
  assert.equal(runtime.tools_status.exit_plan_mode.available, true);
  assert.equal(runtime.tools_status.todo_read.available, true);
  assert.equal(runtime.tools_status.web_search.available, false);
  assert.equal(runtime.tools_status.verify.available, false);
  assert.equal(source.tools_status.read_file.available, true, 'global status remains unchanged');
  harness.authorityService.close(binding);
  assert.equal((await getJennyStatus(service, { executionAuthority: binding })).runtime.available, false);
});

test('runtime operation rejects cross-session, forged-token, cancellation, and stale-root callbacks', () => {
  const harness = createHarness();

  assert.equal(harness.authorityService.checkRuntimeOperation(harness.binding,
    operation({ session_id: 'session-other' })).status, 'rejected');
  assert.equal(harness.authorityService.checkRuntimeOperation(harness.binding,
    operation({ authority_revision: 'forged' })).status, 'rejected');

  harness.setAuthority(ROOT_B);
  const stale = harness.authorityService.checkRuntimeOperation(harness.binding, operation());
  assert.equal(stale.status, 'rejected');
  assert.equal(stale.error.reason, 'project_authority_stale');

  const cancelled = createHarness();
  cancelled.controller.abort(new Error('cancelled'));
  assert.equal(cancelled.authorityService.checkRuntimeOperation(
    cancelled.binding, operation()).error.reason, 'authority_mismatch');
});

test('switching a live Auto session to Plan revokes a prepared Home mutation', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-authority-mode-'));
  const sessionStore = new ElectronSessionStore(path.join(root, 'sessions.json'), {
    writeDebounceMs: 0,
  });
  t.after(() => {
    sessionStore.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  sessionStore.createSessionWithId('session-alpha', {
    projectId: 'project_alpha', preferences: { run_mode: 'auto' },
  });
  let writes = 0;
  const homeAssistantService = {
    listCalendar: () => ({ instances: [] }),
    upsertEvent: () => {
      writes += 1;
      return { event: { id: 'event-one' }, journaled: true };
    },
  };
  const permissionStore = { getSnapshot: () => ({ version: 3,
    legacy_policies: { home: 'auto' }, rules: [] }) };
  const projectAuthority = {
    _sessionStore: sessionStore,
    captureSession: () => ROOT_A,
    requireCurrent: () => ROOT_A,
  };
  const authorityService = new SessionExecutionAuthority({
    projectAuthority,
    permissionStore,
    knowledgeService: { getSidecarConfig: () => ({ knowledge_roots: [] }) },
    resolveProjectWorkspaceServices: () => ({ homeAssistantService }),
  });
  const binding = authorityService.captureSession('session-alpha', {
    requestId: 'request-mode-change', mode: 'assist', approvalMode: 'auto_run',
  });
  await setSessionPreferences({
    sessionStore,
    activeStreams: new Map(),
  }, 'session-alpha', { run_mode: 'plan' });
  const executor = new ToolExecutor({
    registry: { getTool: name => name === 'home' ? homeTool : null },
    permissionStore,
    pathPolicy: {},
    logger() {},
  });

  const result = await executor.executePreApproved({
    callId: 'home-call', toolName: 'home', input: {
      action: 'event_upsert', title: 'Must not be written', start: '2026-09-15T10:00',
    },
  }, { executionAuthority: binding, sessionId: 'session-alpha' });

  assert.equal(result.isError, true);
  assert.equal(writes, 0);
});

test('switching a live Auto session to Ask revokes an unapproved Home mutation', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-authority-auto-'));
  const sessionStore = new ElectronSessionStore(path.join(root, 'sessions.json'), {
    writeDebounceMs: 0,
  });
  t.after(() => {
    sessionStore.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  sessionStore.createSessionWithId('session-alpha', {
    projectId: 'project_alpha', preferences: { run_mode: 'auto' },
  });
  let writes = 0;
  const homeAssistantService = {
    listCalendar: () => ({ instances: [] }),
    upsertEvent: () => {
      writes += 1;
      return { event: { id: 'event-one' }, journaled: true };
    },
  };
  const permissionStore = { getSnapshot: () => ({ version: 3,
    legacy_policies: { home: 'ask' }, rules: [] }) };
  const projectAuthority = {
    _sessionStore: sessionStore,
    captureSession: () => ROOT_A,
    requireCurrent: () => ROOT_A,
  };
  const authorityService = new SessionExecutionAuthority({
    projectAuthority,
    permissionStore,
    knowledgeService: { getSidecarConfig: () => ({ knowledge_roots: [] }) },
    resolveProjectWorkspaceServices: () => ({ homeAssistantService }),
  });
  const binding = authorityService.captureSession('session-alpha', {
    requestId: 'request-auto-change', mode: 'assist', approvalMode: 'auto_run',
  });
  await setSessionPreferences({
    sessionStore,
    activeStreams: new Map(),
  }, 'session-alpha', { run_mode: 'ask' });
  const executor = new ToolExecutor({
    registry: { getTool: name => name === 'home' ? homeTool : null },
    permissionStore,
    pathPolicy: {},
    logger() {},
  });

  const result = await executor.executePreApproved({
    callId: 'home-ask-call', toolName: 'home', input: {
      action: 'event_upsert', title: 'Must not be written', start: '2026-09-15T11:00',
    },
  }, { executionAuthority: binding, sessionId: 'session-alpha' });

  assert.equal(result.isError, true);
  assert.equal(writes, 0);
});

test('runtime operation honors scoped approval and observes live policy revocation', () => {
  const harness = createHarness({ decision: 'ask' });
  assert.equal(harness.authorityService.checkRuntimeOperation(harness.binding, operation()).status,
    'rejected');
  assert.equal(harness.authorityService.noteApproved(harness.binding, {
    operationId: 'tool-call-1', toolName: 'read_file', arguments: { path: 'README.md' },
  }), true);
  assert.equal(harness.authorityService.checkRuntimeOperation(harness.binding, operation()).status,
    'granted');
  assert.equal(harness.authorityService.checkRuntimeOperation(harness.binding,
    operation({ arguments: { path: 'secrets.txt' } })).status, 'rejected');

  harness.setDecision('deny');
  const revoked = harness.authorityService.checkRuntimeOperation(harness.binding, operation());
  assert.equal(revoked.status, 'rejected');
  assert.equal(revoked.error.reason, 'policy_rejected');
});

test('an "Ask before" rule needs a recorded answer in Auto and over a saved Always allow (row 252)', () => {
  const harness = createHarness({ approvalMode: 'auto_run' });
  const run = (command, id = 'tool-call-1') => harness.authorityService.checkRuntimeOperation(harness.binding,
    operation({ tool_name: 'run_command', operation_id: id, arguments: { command } })).status;
  assert.equal(run('git push'), 'granted');
  const saved = { id: 'grant', decision: 'auto', match: { tool_id: 'run_command', command_prefix: 'git push' } };
  harness.setRules([saved, { id: 'ptr_1', decision: 'ask', fresh_approval: true, match: { command_start: 'git push' } }]);
  assert.equal(run('git status'), 'granted');
  for (const command of ['git push', 'git push origin main', 'npm test && git push', 'echo $(date)']) assert.equal(run(command), 'rejected', command);
  assert.equal(harness.authorityService.needsFreshApproval(harness.binding, 'run_command', { command: 'git push' }), true);
  assert.equal(harness.authorityService.needsFreshApproval(harness.binding, 'run_command', { command: 'git status' }), false);
  harness.authorityService.noteApproved(harness.binding, { operationId: 'tool-call-1', toolName: 'run_command', arguments: { command: 'git push' } });
  assert.equal(run('git push'), 'granted');
  assert.equal(run('git push', 'tool-call-2'), 'rejected', 'the answer was for one call');
  harness.setRules([{ id: 'ptr_1', decision: 'deny', match: { command_start: 'git push' } }]);
  assert.equal(run('git push'), 'rejected', 'a Never saved later stops an approved call');
});

test('Plan exit changes the live binding only after exact consent and successful persistence', async () => {
  const harness = createHarness({ mode: 'plan' });
  const plan = { title: 'Fixture plan', steps: ['Write the fixture'] };
  const trusted = getTrustedExecutionBinding(harness.binding);
  const write = operation({ tool_name: 'write_file', arguments: { path: 'test.txt', content: 'ok' } });
  assert.equal(harness.authorityService.checkRuntimeOperation(harness.binding, write).error.reason, 'read_only');
  const options = { operationId: 'plan-call', arguments: plan, decision: 'approved' };
  assert.throws(() => harness.authorityService.preparePlanExit(harness.binding, options), /exact approved/);
  harness.authorityService.noteApproved(harness.binding, { ...options, toolName: 'exit_plan_mode' });
  assert.throws(() => harness.authorityService.preparePlanExit(harness.binding,
    { ...options, decision: 'approved_auto' }), /exact approved/);
  const exitTool = require('../../services/tools/builtin/exit-plan-mode-tool');
  let writes = 0;
  const context = {
    callId: 'plan-call', streamId: 'request-alpha', sessionId: 'session-alpha',
    planDecision: 'approved', planMode: true, readOnly: true, executionAuthority: harness.binding,
    backendService: { sessionExecutionAuthority: harness.authorityService,
      setSessionPreferences: async () => { writes += 1; return false; } },
  };
  assert.equal((await exitTool.execute(plan, context)).isError, true);
  assert.equal(trusted.mode, 'plan');
  assert.equal(trusted.readOnly, true);
  context.backendService.setSessionPreferences = async () => true;
  assert.equal((await exitTool.execute(plan, context)).isError, false);
  assert.equal(writes, 1);
  assert.equal(trusted.mode, 'assist');
  assert.equal(trusted.readOnly, false);
  assert.equal(harness.authorityService.checkRuntimeOperation(harness.binding, write).status, 'granted');
  assert.throws(() => harness.authorityService.preparePlanExit(harness.binding, options), /exact approved/);
  harness.setDecision('deny');
  assert.equal(harness.authorityService.checkRuntimeOperation(harness.binding, write).error.reason, 'policy_rejected');
});

test('Plan consent cannot lift independent read-only restrictions or survive cancellation', () => {
  for (const restricted of [true, false]) {
    const harness = createHarness({ mode: 'plan', readOnly: restricted });
    const options = { operationId: 'plan-call', arguments: { title: 'Plan', steps: ['One'] }, decision: 'approved' };
    harness.authorityService.noteApproved(harness.binding, { ...options, toolName: 'exit_plan_mode' });
    if (!restricted) harness.controller.abort();
    assert.throws(() => harness.authorityService.preparePlanExit(harness.binding, options));
    assert.equal(getTrustedExecutionBinding(harness.binding).readOnly, true);
  }
});

test('Plan permits inert documents but cannot lift independent read-only or live denies', () => {
  const document = { artifact_kind: 'document', title: 'Plan', content: '# Plan', language: 'markdown' };
  const h = createHarness({ mode: 'plan', decision: null });
  const check = args => h.authorityService.checkRuntimeOperation(h.binding,
    operation({ tool_name: 'create_artifact', arguments: args }));
  assert.equal(check(document).status, 'granted');
  for (const patch of [{ artifact_kind: 'html' }, { language: 'javascript' },
    { extension: '.html' }, { file_name: 'plan.js' }, { extension: '.json' },
    { content: 'a'.repeat(512 * 1024 + 1) }, { language: null }]) {
    assert.equal(check({ ...document, ...patch }).error.reason, 'read_only');
  }
  for (const decision of ['ask', 'deny']) {
    h.setRules([{ id: 'artifact-policy', decision, match: { tool_id: 'create_artifact' } }]);
    assert.equal(check(document).error.reason, 'policy_rejected');
  }
  const restricted = createHarness({ mode: 'plan', readOnly: true });
  assert.equal(restricted.authorityService.checkRuntimeOperation(restricted.binding,
    operation({ tool_name: 'create_artifact', arguments: document })).error.reason, 'read_only');
});

test('Plan keeps the todo list writable unless a live rule or read-only capture says no', () => {
  const todos = { todos: [{ content: 'Outline', status: 'pending' }] };
  const h = createHarness({ mode: 'plan', decision: null });
  const check = () => h.authorityService.checkRuntimeOperation(h.binding,
    operation({ tool_name: 'todo_write', arguments: todos }));
  assert.equal(check().status, 'granted');
  h.setRules([{ id: 'todo-policy', decision: 'deny', match: { tool_id: 'todo_write' } }]);
  assert.equal(check().error.reason, 'policy_rejected');
  const restricted = createHarness({ mode: 'plan', readOnly: true });
  assert.equal(restricted.authorityService.checkRuntimeOperation(restricted.binding,
    operation({ tool_name: 'todo_write', arguments: todos })).error.reason, 'read_only');
});

test('Plan lets memory remember through but keeps update and forget read-only', () => {
  const h = createHarness({ mode: 'plan', decision: null });
  const check = args => h.authorityService.checkRuntimeOperation(h.binding,
    operation({ tool_name: 'memory', arguments: args }));
  assert.equal(check({ action: 'remember', text: 'Uses tabs' }).status, 'granted');
  assert.equal(check({ action: 'recall', query: 'tabs' }).status, 'granted');
  for (const args of [{ action: 'update', id: 3, text: 'Uses spaces' }, { action: 'forget', id: 3 }]) {
    assert.equal(check(args).error.reason, 'read_only');
  }
  const restricted = createHarness({ mode: 'plan', readOnly: true });
  assert.equal(restricted.authorityService.checkRuntimeOperation(restricted.binding,
    operation({ tool_name: 'memory', arguments: { action: 'remember', text: 'x' } })).error.reason,
  'read_only');
});

test('automatic Plan consent covers ordinary asks while live policy denies still win', () => {
  const harness = createHarness({ mode: 'plan', decision: 'ask' });
  const options = { operationId: 'plan-call', arguments: { title: 'Plan', steps: ['One'] }, decision: 'approved_auto' };
  harness.authorityService.noteApproved(harness.binding, { ...options, toolName: 'exit_plan_mode' });
  harness.authorityService.preparePlanExit(harness.binding, options)();
  const write = operation({ tool_name: 'write_file', arguments: { path: 'test.txt', content: 'ok' } });
  assert.equal(harness.authorityService.checkRuntimeOperation(harness.binding, write).status, 'granted');
  harness.setDecision('deny');
  assert.equal(harness.authorityService.checkRuntimeOperation(harness.binding, write).error.reason, 'policy_rejected');
});

test('ordinary automatic permission comes from captured request options, not tool arguments', () => {
  const write = operation({ tool_name: 'write_file', arguments: { path: 'test.txt', content: 'ok' } });
  for (const approvalMode of ['prompt', 'auto_run']) {
    const harness = createHarness({ decision: 'ask', approvalMode });
    assert.equal(harness.authorityService.checkRuntimeOperation(harness.binding, write).status,
      approvalMode === 'auto_run' ? 'granted' : 'rejected');
    assert.equal(harness.authorityService.checkRuntimeOperation(harness.binding,
      { ...write, approval_mode: 'auto_run' }).error.reason, 'invalid_schema');
    harness.setDecision('deny');
    assert.equal(harness.authorityService.checkRuntimeOperation(harness.binding, write).error.reason, 'policy_rejected');
  }
});

test('runtime operation refuses a tool name that is not a built-in descriptor (no dynamic tool authority)', () => {
  const harness = createHarness();
  assert.equal(typeof harness.authorityService.bindPluginTools, 'undefined');
  const unknown = operation({ tool_name: PLUGIN_TOOL, arguments: { value: 21 } });
  const result = harness.authorityService.checkRuntimeOperation(harness.binding, unknown);
  assert.equal(result.status, 'rejected');
  assert.equal(result.error.reason, 'tool_unavailable');
});

test('runtime operation admits an approved standalone MCP tool with the sidecar classification', () => {
  // Astra W2 F1: before row 53 every mcp__<server>__* call was tool_unavailable here.
  const call = (harness, overrides = {}) => harness.authorityService.checkRuntimeOperation(
    harness.binding, operation({ tool_name: REA_TOOL, arguments: {}, ...overrides })
  );
  const sideEffecting = createHarness({ decision: 'ask',
    resolveExternalToolDescriptor: externalResolver({ toolsStatus: reaStatus() }) });
  assert.equal(call(sideEffecting).error.reason, 'policy_rejected');
  sideEffecting.authorityService.noteApproved(sideEffecting.binding, {
    operationId: 'tool-call-1', toolName: REA_TOOL, arguments: {}, decision: 'approved' });
  assert.equal(call(sideEffecting).status, 'granted');
  // read_only_auto_allow: the sidecar reports side_effecting false, so with no
  // per-tool policy the read-only default (auto) applies without an approval.
  const readOnly = createHarness({ decision: 'ask', resolveExternalToolDescriptor:
    externalResolver({ toolsStatus: reaStatus({ sideEffecting: false }) }) });
  assert.equal(call(readOnly).status, 'granted');
  // Tool names carry the cleaned server name, so a hyphen or a capital in the saved name still matches.
  const named = 'mcp__my_docs__look_up';
  const { [REA_TOOL]: named_status } = reaStatus({ sideEffecting: false, serverName: 'My-Docs' });
  assert.equal(externalMcpExecutionDescriptor(named, { statusEntry: named_status, approvedServerNames: new Set(['My-Docs']) }).name, named);
  // Captured read-only mode still blocks a side-effecting MCP tool.
  const readOnlyMode = createHarness({ readOnly: true,
    resolveExternalToolDescriptor: externalResolver({ toolsStatus: reaStatus() }) });
  assert.equal(call(readOnlyMode).error.reason, 'read_only');
  // Fail closed: server not forwarded by the store, tool not available, wrong
  // namespace, missing status, resolver throwing, or no resolver at all.
  for (const [label, resolver] of [
    ['unapproved server', externalResolver({ toolsStatus: reaStatus(), approved: ['docs'] })],
    ['unavailable tool', externalResolver({ toolsStatus: reaStatus({ available: false }) })],
    ['foreign namespace', externalResolver({ toolsStatus: reaStatus({ serverName: 'docs' }),
      approved: ['docs'] })],
    ['no status', externalResolver({ toolsStatus: {} })],
    ['throwing resolver', () => { throw new Error('boom'); }],
    ['no resolver', null],
  ]) {
    const harness = createHarness({ resolveExternalToolDescriptor: resolver });
    assert.equal(call(harness).error.reason, 'tool_unavailable', label);
  }
  // A built-in name never routes through the resolver, and the resolver cannot
  // rename a tool.
  const spoofing = createHarness({ resolveExternalToolDescriptor: () => ({
    name: 'read_file', source_kind: 'mcp', side_effecting: false, read_only: true }) });
  assert.equal(call(spoofing).error.reason, 'tool_unavailable');
  assert.equal(externalMcpExecutionDescriptor('read_file', { statusEntry: reaStatus()[REA_TOOL],
    approvedServerNames: new Set(['rea']) }), undefined);
  // Diagnostics mirror the same descriptor: read-only mode names the block.
  const availability = getTrustedExecutionBinding(readOnlyMode.binding).describeToolAvailability({
    [REA_TOOL]: { available: true, reason: null } });
  assert.equal(availability.tools_status[REA_TOOL].reason, 'read-only mode blocks side-effecting tools');
});

test('runtime operation never lets policy or approval override captured read-only mode', () => {
  const harness = createHarness({ decision: 'auto', mode: 'plan' });
  const write = operation({
    operation_id: 'tool-call-write',
    tool_name: 'write_file',
    arguments: { path: 'README.md', content: 'changed' },
  });

  assert.equal(harness.authorityService.noteApproved(harness.binding, {
    operationId: write.operation_id,
    toolName: write.tool_name,
    arguments: write.arguments,
  }), true);
  const rejected = harness.authorityService.checkRuntimeOperation(harness.binding, write);
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.error.reason, 'read_only');
  assert.equal(harness.authorityService.checkRuntimeOperation(
    harness.binding, operation()).status, 'granted');
});

test('null-root captures permit conversation but block every workspace tool', () => {
  const harness = createHarness();
  harness.setAuthority(Object.freeze({ ...ROOT_A, root_path: null, root_id: null,
    root_revision: 4, device_id: null, inode: null }));
  const binding = harness.authorityService.captureSession('session-alpha', {
    requestId: 'request-null',
  });
  const context = harness.authorityService.toExecutionContext(binding);
  assert.deepEqual(context.knowledge_roots, []);
  assert.equal(context.skills_config.skills_project_root, null);
  assert.equal(context.skills_config.skills_project_enabled, false);
  const result = harness.authorityService.checkRuntimeOperation(binding, operation({
    request_id: 'request-null',
    authority_revision: context.authority_revision,
  }));
  assert.equal(result.status, 'rejected');
  assert.equal(result.error.reason, 'tool_unavailable');
});

test('ToolExecutor selects branded scoped services and ignores forged authority fields', async () => {
  const harness = createHarness();
  let observed = null;
  const presentationFacades = [];
  const registry = { getTool: () => ({
    name: 'jenny_status', category: 'builtin', workspaceRequired: false, readOnly: true,
    sideEffecting: false, summarize: () => 'status',
    execute: async (_input, context) => {
      observed = context;
      return { content: 'ok', isError: false };
    },
  }) };
  const globalArtifact = { identity: 'global-artifact' };
  const executor = new ToolExecutor({ registry, permissionStore: {
    getSnapshot: (authority) => ({ version: 1,
      legacy_policies: { jenny_status: authority ? 'auto' : 'deny' }, rules: [] }),
  }, artifactService: globalArtifact, workspacePresentationService: {
    forSessionAuthority(authority, sessionId) {
      presentationFacades.push({ authority, sessionId });
      return { identity: 'scoped-presentation' };
    },
  }, browserSessionService: {
    reserveSlot: () => ({ ok: true }),
  }, logger: () => {} });

  const scoped = await executor.executePreApproved({
    callId: 'call-scoped', toolName: 'jenny_status', input: {},
  }, { executionAuthority: harness.binding });
  assert.equal(scoped.isError, false);
  assert.equal(observed.artifactService, harness.scopedArtifact);
  // Row 224 C8c: the `lsp` tool gets the language servers of the captured project only.
  await observed.workspaceLspService.fileErrors('src/a.c');
  assert.equal(harness.lspCalls.length, 1);
  assert.equal(observed.workingDirectory, ROOT_A.root_path);
  assert.deepEqual(observed.projectAuthority, ROOT_A);
  assert.equal(observed.workspacePresentationService.identity, 'scoped-presentation');
  assert.equal(typeof observed.browserSessionService.open, 'function');
  assert.deepEqual(presentationFacades, [{ authority: ROOT_A, sessionId: 'session-alpha' }]);

  const forged = await executor.executePreApproved({
    callId: 'call-forged', toolName: 'jenny_status', input: {},
  }, { executionAuthority: {}, projectAuthority: ROOT_A, workingDirectory: ROOT_A.root_path });
  assert.equal(forged.isError, true);
  assert.equal(observed.artifactService, harness.scopedArtifact);
});

test('ToolExecutor cannot fall back to globals after its execution binding is closed', async () => {
  const harness = createHarness({ decision: 'ask' });
  let executions = 0;
  const executor = new ToolExecutor({
    registry: { getTool: () => ({
      name: 'write_file', category: 'builtin', workspaceRequired: true, readOnly: false,
      sideEffecting: true, summarize: () => 'write',
      execute: async () => { executions += 1; return { content: 'bad', isError: false }; },
    }) },
    permissionStore: { getSnapshot: () => ({ version: 3,
      legacy_policies: { write_file: 'ask' }, rules: [] }) },
    logger: () => {},
  });
  harness.authorityService.close(harness.binding);
  const result = await executor.executePreApproved({
    callId: 'write-after-close', toolName: 'write_file', input: { path: 'README.md' },
  }, { executionAuthority: harness.binding, streamId: 'request-alpha' });
  assert.equal(result.isError, true);
  assert.equal(executions, 0);
});

test('Electron bridge uses the captured Git owner for internal checkpoints', async () => {
  const harness = createHarness();
  let globalCalls = 0;
  const result = await executeElectronToolRequest({
    workspaceGitService: { createCheckpoint: async () => { globalCalls += 1; return {}; } },
  }, {
    executionAuthority: harness.binding,
    sessionId: 'forged-session',
    params: { tool_name: '__jenny_git_checkpoint' },
  });
  assert.equal(result.success, true);
  assert.equal(result.metadata.ref, 'refs/jenny/checkpoints/session-alpha/1');
  assert.equal(globalCalls, 0);
  assert.equal(harness.checkpointCalls[0].session, 'session-alpha');

  harness.setAuthority(ROOT_B);
  const stale = await executeElectronToolRequest({}, {
    executionAuthority: harness.binding,
    params: { tool_name: '__jenny_git_checkpoint' },
  });
  assert.equal(stale.success, false);
  assert.equal(harness.checkpointCalls.length, 1);
});

test('C8a: the internal language-server op asks the captured project service for a relative path only', async () => {
  const harness = createHarness();
  const turn = new AbortController();
  const run = (args, service = {}) => executeElectronToolRequest(service, {
    executionAuthority: harness.binding, abortSignal: turn.signal, params: { tool_name: '__jenny_lsp_file_errors', arguments: args },
  });
  const result = await run({ path: 'src/a.c' });
  assert.equal(result.success, true);
  assert.deepEqual(JSON.parse(result.output), { status: 'ready', errors: [], errorCount: 0 });
  assert.deepEqual(result.metadata, { result_kind: 'lsp_file_errors', status: 'ready' });
  assert.equal(harness.lspCalls[0].relative, 'src/a.c');
  assert.equal(harness.lspCalls[0].options.signal, turn.signal, 'a cancelled turn ends the wait');
  assert.deepEqual(JSON.parse((await run({})).output), { status: 'unavailable', reason: 'bad_path' });
  harness.setLspAnswer(new Error('boom'));
  assert.deepEqual(JSON.parse((await run({ path: 'a.c' })).output), { status: 'unavailable', reason: 'failed' });
  // No session binding: nothing to ask.
  const unbound = await executeElectronToolRequest({}, { params: { tool_name: '__jenny_lsp_file_errors', arguments: { path: 'a.c' } } });
  assert.deepEqual(JSON.parse(unbound.output), { status: 'unavailable', reason: 'no_project' });
  // Hosted and sandbox hosts refuse it before it is asked.
  assert.equal((await run({ path: 'a.c' }, { hostMode: 'server' })).success, false);
  assert.equal((await run({ path: 'a.c' }, { commandSandbox: { enabled: true } })).success, false);
  assert.equal(harness.lspCalls.length, 2);
  harness.setAuthority(ROOT_B);
  assert.equal((await run({ path: 'a.c' })).success, false, 'a stale root is refused');
  assert.equal(harness.lspCalls.length, 2);
});

test('approval rejects a stale captured root before settlement or persistent grant', () => {
  const harness = createHarness({ decision: 'ask' });
  const settlements = [];
  const grants = [];
  const service = {
    sessionExecutionAuthority: harness.authorityService,
    toolPermissionStore: {
      grantAlwaysAllow(toolName, input, authority) { grants.push({ toolName, input, authority }); },
    },
    pendingToolApprovals: new Map([['approval-1', {
      approvalId: 'approval-1',
      callId: 'tool-call-1',
      toolName: 'read_file',
      toolInput: { path: 'README.md' },
      executionAuthority: harness.binding,
      resolve(...args) { settlements.push(args); },
    }]]),
    _emitServiceLog() {},
  };
  harness.setAuthority(ROOT_B);

  assert.equal(approveToolCall(service, 'approval-1', { alwaysAllow: true }), false);
  assert.deepEqual(settlements, [[false, 'cancelled']]);
  assert.deepEqual(grants, []);
  assert.equal(service.pendingToolApprovals.size, 0);
});

// Row 102: a read-only shell command the sidecar classified ALLOWED carries
// `grant: 'read_only_command'`; Electron admits the tool-default ask only.
const RO_GRANT = 'read_only_command';
const roCommand = (overrides = {}) => {
  const op = operation({ operation_id: 'tool-call-ro', tool_name: 'run_command',
    arguments: { command: 'git log -5' }, grant: RO_GRANT, ...overrides });
  if (op.grant === undefined) delete op.grant; // the wire drops absent keys
  return op;
};

test('a read-only command grant admits the tool-default ask in Ask mode', () => {
  const h = createHarness();
  const check = (op) => h.authorityService.checkRuntimeOperation(h.binding, op);
  assert.deepEqual(check(roCommand()), { schema_version: 1, status: 'granted', operation_id: 'tool-call-ro' });
  const bare = check(roCommand({ grant: undefined, operation_id: 'tool-call-bare' }));
  assert.equal(bare.status, 'rejected');
  assert.equal(bare.error.reason, 'policy_rejected');
});

test('a read-only command grant passes the read-only check in Plan, Propose and read-only captures', () => {
  const captures = [{ mode: 'plan' }, { runMode: 'propose' }, { readOnly: true }, { mode: 'plan', readOnly: true }];
  for (const options of captures) {
    const h = createHarness(options);
    const label = JSON.stringify(options);
    assert.equal(h.authorityService.checkRuntimeOperation(h.binding, roCommand()).status, 'granted', label);
    const bare = h.authorityService.checkRuntimeOperation(h.binding,
      roCommand({ grant: undefined, operation_id: 'tool-call-bare' }));
    assert.equal(bare.error.reason, 'read_only', label);
  }
});

test('the read-only command grant is per request: a Plan handoff child and an Ask wake both admit', () => {
  const h = createHarness({ mode: 'plan' });
  const child = h.authorityService.captureSession('session-alpha', { requestId: 'request-child', mode: 'plan' });
  const wake = h.authorityService.captureSession('session-alpha', { requestId: 'request-wake', mode: 'assist' });
  for (const [binding, requestId] of [[child, 'request-child'], [wake, 'request-wake']]) {
    assert.equal(h.authorityService.checkRuntimeOperation(binding, roCommand({ request_id: requestId })).status,
      'granted', requestId);
  }
});

test('a read-only command grant never widens another tool, a user rule, or a disabled flag', () => {
  const h = createHarness({ decision: 'ask' });
  const reason = (op) => h.authorityService.checkRuntimeOperation(h.binding, op).error?.reason;
  assert.equal(reason(roCommand({ tool_name: 'write_file', arguments: { path: 'a.txt', content: 'x' } })),
    'policy_rejected');
  for (const decision of ['ask', 'deny']) {
    h.setRules([{ id: 'user-shell', decision, match: { tool_id: 'run_command' } }]);
    assert.equal(reason(roCommand()), 'policy_rejected', decision);
  }
  h.setRules([]);
  h.setReadOnlyCommands(false);
  assert.equal(reason(roCommand()), 'policy_rejected');
  const plan = createHarness({ mode: 'plan' });
  plan.setReadOnlyCommands(false);
  assert.equal(plan.authorityService.checkRuntimeOperation(plan.binding, roCommand()).error.reason, 'read_only');
  const planWrite = createHarness({ mode: 'plan', decision: 'ask' });
  assert.equal(planWrite.authorityService.checkRuntimeOperation(planWrite.binding, roCommand({
    tool_name: 'write_file', arguments: { path: 'a.txt', content: 'x' } })).error.reason, 'read_only');
});

test('a read-only command grant does not lift a disabled tool', () => {
  const h = createHarness();
  h.authorityService.disableToolsForSession('session-alpha', ['run_command']);
  assert.equal(h.authorityService.checkRuntimeOperation(h.binding, roCommand()).error.reason, 'tool_disabled');
});

test('a malformed grant or an unknown extra key is an invalid runtime operation schema', () => {
  const h = createHarness();
  for (const patch of [{ grant: null }, { grant: 'yes' }, { grant: true }, { grant: 'READ_ONLY_COMMAND' },
    { extra: 1 }, { grant: RO_GRANT, extra: 1 }]) {
    const result = h.authorityService.checkRuntimeOperation(h.binding, roCommand(patch));
    assert.equal(result.status, 'rejected', JSON.stringify(patch));
    assert.equal(result.error.reason, 'invalid_schema', JSON.stringify(patch));
  }
  assert.equal(validateRuntimeOperation(operation({ schema_version: 2, grant: RO_GRANT })).reason, 'invalid_schema');
  assert.equal(validateRuntimeOperation(roCommand()).grant, RO_GRANT);
  assert.equal(validateRuntimeOperation(operation()).grant, null);
});

test('a recorded read-only grant admits the identical re-check without the key, until close', () => {
  const h = createHarness({ mode: 'plan' });
  const check = (op) => h.authorityService.checkRuntimeOperation(h.binding, op);
  const recheck = (overrides) => check(roCommand({ grant: undefined, ...overrides }));
  assert.equal(recheck().error.reason, 'read_only');
  assert.equal(check(roCommand()).status, 'granted');
  assert.equal(recheck().status, 'granted');
  assert.equal(recheck({ arguments: { command: 'git log -50' } }).status, 'rejected');
  assert.equal(recheck({ operation_id: 'tool-call-other' }).status, 'rejected');
  h.setRules([{ id: 'user-shell', decision: 'ask', match: { tool_id: 'run_command' } }]);
  assert.equal(recheck().error.reason, 'policy_rejected');
  h.setRules([]);
  h.setReadOnlyCommands(false);
  assert.equal(recheck().status, 'rejected');
  h.setReadOnlyCommands(true);
  assert.equal(recheck().status, 'granted');
  h.authorityService.close(h.binding);
  assert.equal(recheck().status, 'rejected');
});

test('a read-only grant admitted under a saved auto rule is recorded for the lease re-check in Plan', () => {
  const h = createHarness({ mode: 'plan' });
  h.setRules([{ id: 'user-shell', decision: 'auto', match: { tool_id: 'run_command' } }]);
  const check = (op) => h.authorityService.checkRuntimeOperation(h.binding, op);
  assert.equal(check(roCommand()).status, 'granted');
  assert.equal(check(roCommand({ grant: undefined })).status, 'granted');
});

test('a stored v1 run_command policy is not the untouched default for the grant', () => {
  const h = createHarness();
  h.setLegacyShell('ask');
  const result = h.authorityService.checkRuntimeOperation(h.binding, roCommand());
  assert.equal(result.error?.reason, 'policy_rejected');
});

test('a read-only command grant fails closed when the host passes no flag accessor', () => {
  const bare = new SessionExecutionAuthority({
    projectAuthority: { captureSession: () => ROOT_A, requireCurrent: () => ROOT_A },
    permissionStore: { getSnapshot: () => ({ version: 3, legacy_policies: {}, rules: [] }) },
    knowledgeService: { getSidecarConfig: () => ({ knowledge_roots: [] }) },
    resolveProjectWorkspaceServices: () => ({}),
    randomUUID: () => '8f04ce56-3fd5-4f3f-907c-3a0a6ea83580',
  });
  const binding = bare.captureSession('session-alpha', { requestId: 'request-alpha' });
  assert.equal(bare.checkRuntimeOperation(binding, roCommand()).error.reason, 'policy_rejected');
});
