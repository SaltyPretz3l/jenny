'use strict';

const { after, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ElectronSessionStore } = require('../services/backend/electron-session-store');
const {
  SessionExecutionAuthority,
  getTrustedExecutionBinding,
} = require('../services/backend/session-execution-authority');
const { initializeApplicationProjects } = require('../services/projects/application-project-scope');
const { ProjectApplicationService } = require('../services/projects/project-application-service');
const { assignSessionProjectDurably } = require('../services/projects/session-project-assignment');
const { ToolResourceOperations } = require('../services/session-runtime/resource-operations');
const { InferenceOperations } = require('../services/session-runtime/inference-operations');
const { captureRuntimeRoute } = require('../services/session-runtime/lanes');
const { ToolExecutor } = require('../services/tools/tool-executor');
const { createDefaultRegistry } = require('../services/tools');
const { WorktreeService } = require('../services/worktree-service');
const { WorktreeRegistryService } = require('../services/worktree-registry-service');
const { buildManagedStatusSnapshot } = require('../services/backend/managed-sidecar-status');
const { buildEnvironmentSection } = require('../services/chat-workspace-summary-sections');

const tempDirs = [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGitSync(cwd, args) {
  execFileSync('git', args, { cwd, stdio: 'pipe' });
}

function createRepoWithExternalWorktree() {
  const repoRoot = makeTempDir('jenny-sess-wt-repo-');
  runGitSync(repoRoot, ['init', '-b', 'main']);
  runGitSync(repoRoot, ['config', 'user.email', 'test@jenny.local']);
  runGitSync(repoRoot, ['config', 'user.name', 'Jenny Test']);
  fs.writeFileSync(path.join(repoRoot, 'app.txt'), 'main-version\n', 'utf8');
  runGitSync(repoRoot, ['add', 'app.txt']);
  runGitSync(repoRoot, ['commit', '-m', 'init']);

  const wtParent = makeTempDir('jenny-sess-wt-ext-');
  const wtRoot = path.join(wtParent, 'row236-int');
  runGitSync(repoRoot, ['worktree', 'add', '-b', 'wt/row236-int', wtRoot, 'HEAD']);
  return { repoRoot: fs.realpathSync.native(repoRoot), wtRoot: fs.realpathSync.native(wtRoot) };
}

function buildWiredHarness(t, { hostMode = 'desktop', commandSandboxEnabled = false } = {}) {
  const userDataPath = makeTempDir('jenny-sess-wt-profile-');
  const sessionStore = new ElectronSessionStore(path.join(userDataPath, 'sessions.json'));
  t.after(() => sessionStore.dispose());

  const worktreeService = new WorktreeService({
    registryService: new WorktreeRegistryService(path.join(userDataPath, 'worktrees.json')),
  });
  const service = {
    hostMode,
    commandSandbox: { enabled: commandSandboxEnabled },
    sessionStore,
    worktreeService,
    featureFlags: { workspace_git: true },
    configService: { getState: () => ({ commandSandbox: { enabled: commandSandboxEnabled } }) },
    _emitServiceLog() {},
  };
  initializeApplicationProjects(service, { userDataPath, hostMode });
  const permissionStore = {
    getSnapshot: () => ({ version: 1, legacy_policies: {}, rules: [] }),
  };
  const knowledgeService = { getSidecarConfig: () => ({}) };
  const sessionExecutionAuthority = new SessionExecutionAuthority({
    projectAuthority: service.projectAuthority,
    permissionStore,
    knowledgeService,
    resolveProjectWorkspaceServices: service.resolveProjectWorkspaceServices,
  });
  service.sessionExecutionAuthority = sessionExecutionAuthority;
  const toolExecutor = new ToolExecutor({
    registry: createDefaultRegistry({ toolsWorktreeEnabled: true }),
    permissionStore,
    worktreeService,
    logger: () => {},
  });
  return { service, sessionStore, sessionExecutionAuthority, toolExecutor, worktreeService };
}

after(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('per-chat worktree authority, scoped wiring, and persistence (Row 237)', () => {
  test('ToolExecutor + scoped workspace services wire worktree_list and worktree_select end to end', async (t) => {
    const { repoRoot, wtRoot } = createRepoWithExternalWorktree();
    const { service, sessionStore, sessionExecutionAuthority, toolExecutor } = buildWiredHarness(t);

    const createdProject = service.projectService.create({ name: 'jenny' });
    assert.equal(createdProject.ok, true);
    const boundProject = service.projectService.bindRoot(createdProject.project.id, repoRoot);
    assert.equal(boundProject.ok, true);
    const project = boundProject.project;
    const session = sessionStore.createSession({
      title: 'Row 236',
      projectId: project.id,
      preferences: { run_mode: 'auto' },
    });
    assert.ok(session);

    const binding = sessionExecutionAuthority.captureSession(session.id, {
      requestId: 'req_1',
      mode: 'assist',
      approvalMode: 'auto_run',
    });
    const beforeEc = sessionExecutionAuthority.toExecutionContext(binding);
    assert.equal(beforeEc.root_path, repoRoot);

    // 1. worktree_list runs through real ToolExecutor with trustedExecution (previously returned unavailable!)
    const listResult = await toolExecutor.executePreApproved(
      { callId: 'call_list', toolName: 'worktree_list', input: {} },
      {
        sessionId: session.id,
        workingDirectory: beforeEc.root_path,
        executionAuthority: binding,
        projectAuthority: beforeEc,
        backendService: service,
      }
    );
    assert.equal(listResult.isError, false, listResult.content);
    assert.match(listResult.content, /wt\/row236-int/u);

    // 2. worktree_select rebinds THIS chat to the external worktree & returns transient transition
    const selectResult = await toolExecutor.executePreApproved(
      { callId: 'call_select', toolName: 'worktree_select', input: { branch: 'wt/row236-int' } },
      {
        sessionId: session.id,
        workingDirectory: beforeEc.root_path,
        executionAuthority: binding,
        projectAuthority: beforeEc,
        backendService: service,
      }
    );
    assert.equal(selectResult.isError, false);
    assert.equal(selectResult.metadata.active_root_changed, true);
    assert.ok(selectResult.worktreeRootTransition);
    assert.equal(selectResult.worktreeRootTransition.call_id, 'call_select');
    assert.equal(selectResult.worktreeRootTransition.execution_context.root_path, wtRoot);
    assert.notEqual(
      selectResult.worktreeRootTransition.execution_context.authority_revision,
      beforeEc.authority_revision
    );

    // 3. Live binding, runtime.operation admission, and fresh captures all follow the worktree
    const afterEc = sessionExecutionAuthority.toExecutionContext(binding);
    assert.equal(afterEc.root_path, wtRoot);
    assert.equal(sessionExecutionAuthority.currentRootPath(binding), wtRoot, 'the IO-free root read follows the switch');
    assert.equal(sessionStore.getSessionWorktreePath(session.id), wtRoot);

    // Public listSessions/getSessionSummary strip raw worktree_path and expose worktree_active: true
    const publicSummary = sessionStore.getSessionSummary(session.id);
    assert.equal(Object.hasOwn(publicSummary, 'worktree_path'), false);
    assert.equal(publicSummary.worktree_active, true);

    // Renderer updateSession cannot spoof worktree_path
    sessionStore.updateSession(session.id, { worktree_path: 'C:/Windows/System32', title: 'Renamed' });
    assert.equal(sessionStore.getSessionWorktreePath(session.id), wtRoot);

    // Runtime operation admission accepts the NEW authority_revision and rejects the OLD one
    const oldAdmit = sessionExecutionAuthority.checkRuntimeOperation(binding, {
      api_version: '2026-10-15',
      schema_version: 1,
      phase: 'check',
      request_id: 'req_1',
      session_id: session.id,
      authority_revision: beforeEc.authority_revision,
      operation_id: 'op_old',
      tool_name: 'read_file',
      arguments: { path: 'app.txt' },
    });
    assert.equal(oldAdmit.status, 'rejected');

    const newAdmit = sessionExecutionAuthority.checkRuntimeOperation(binding, {
      api_version: '2026-10-15',
      schema_version: 1,
      phase: 'check',
      request_id: 'req_1',
      session_id: session.id,
      authority_revision: afterEc.authority_revision,
      operation_id: 'op_new',
      tool_name: 'read_file',
      arguments: { path: 'app.txt' },
    });
    assert.equal(newAdmit.status, 'granted');

    // Environment section lights up worktree_id for external Git worktrees
    const envSection = buildEnvironmentSection({
      sampledAt: new Date().toISOString(),
      session: publicSummary,
      authority: service.projectAuthority.captureSession(session.id),
      project,
      branch: 'wt/row236-int',
      worktreeEntries: [],
      executionEnvironment: 'local',
    });
    assert.equal(envSection.data.worktree_id, 'linked');
    assert.equal(envSection.data.display_path, wtRoot);

    // Moving or re-assigning the chat clears worktree_path cleanly
    const assigned = assignSessionProjectDurably({
      sessionStore,
      sessionId: session.id,
      projectId: project.id,
    });
    assert.equal(assigned.ok, true);
    assert.equal(sessionStore.getSessionWorktreePath(session.id), null);
    assert.equal(service.projectAuthority.captureSession(session.id).root_path, repoRoot);

    sessionExecutionAuthority.close(binding);
  });

  test('fails closed with session_worktree_missing when bound worktree disappears on disk', (t) => {
    const { repoRoot, wtRoot } = createRepoWithExternalWorktree();
    const { service, sessionStore } = buildWiredHarness(t);

    const createdProject = service.projectService.create({ name: 'jenny' });
    const boundProject = service.projectService.bindRoot(createdProject.project.id, repoRoot);
    const session = sessionStore.createSession({ title: 'Deleted WT', projectId: boundProject.project.id });
    sessionStore.setSessionWorktreePath(session.id, wtRoot);

    // Valid while present
    const captured = service.projectAuthority.captureSession(session.id);
    assert.equal(captured.root_path, wtRoot);

    // Remove the worktree on disk; captureSession and requireCurrent must fail closed (never fall back to main!)
    runGitSync(repoRoot, ['worktree', 'remove', '--force', wtRoot]);
    assert.throws(
      () => service.projectAuthority.captureSession(session.id),
      (err) => err?.reason === 'session_worktree_missing'
    );
    assert.throws(
      () => service.projectAuthority.requireCurrent(captured),
      (err) => err?.reason === 'project_authority_stale'
    );
  });

  test('availability reports worktree tools unavailable in hosted or command-sandbox mode', (t) => {
    const { repoRoot } = createRepoWithExternalWorktree();
    const { service, sessionStore, sessionExecutionAuthority } = buildWiredHarness(t, {
      hostMode: 'desktop',
      commandSandboxEnabled: true,
    });

    const createdProject = service.projectService.create({ name: 'jenny' });
    const boundProject = service.projectService.bindRoot(createdProject.project.id, repoRoot);
    const session = sessionStore.createSession({ title: 'Sandboxed', projectId: boundProject.project.id });
    const binding = sessionExecutionAuthority.captureSession(session.id, {
      requestId: 'req_sandbox',
      mode: 'assist',
    });

    const baseStatus = {
      worktree_list: { available: true, reason: null },
      worktree_select: { available: true, reason: null },
      read_file: { available: true, reason: null },
    };
    const snapshot = buildManagedStatusSnapshot(service, {
      tools_status: baseStatus,
    });
    assert.equal(snapshot.tools_status.worktree_list.available, false);
    assert.equal(snapshot.tools_status.worktree_select.available, false);
    assert.equal(snapshot.tools_status.read_file.available, true);

    const trusted = getTrustedExecutionBinding(binding);
    const scoped = trusted.describeToolAvailability(baseStatus);
    assert.equal(scoped.tools_status.worktree_list.available, false);
    assert.equal(scoped.tools_status.worktree_select.available, false);
    assert.equal(scoped.tools_status.read_file.available, true);

    sessionExecutionAuthority.close(binding);
  });

  test('ToolResourceOperations and InferenceOperations follow rotated authority revision and live workspacePath (C1)', async (t) => {
    const { repoRoot, wtRoot } = createRepoWithExternalWorktree();
    const { service, sessionStore, sessionExecutionAuthority, toolExecutor } = buildWiredHarness(t);

    const project = service.projectService.bindRoot(
      service.projectService.create({ name: 'jenny' }).project.id,
      repoRoot
    ).project;
    const session = sessionStore.createSession({
      title: 'C1 Runtime Gate',
      projectId: project.id,
      preferences: { run_mode: 'auto' },
    });
    const binding = sessionExecutionAuthority.captureSession(session.id, {
      requestId: 'req_c1',
      mode: 'assist',
      approvalMode: 'auto_run',
    });
    const trusted = getTrustedExecutionBinding(binding);
    const rev1 = trusted.authorityRevision;

    const resolvedPaths = [];
    const broker = {
      tryAcquire({ validate, resources }) {
        if (!validate()) return { status: 'rejected', reason: 'policy_rejected' };
        return { status: 'granted', lease: { id: `lease_${resolvedPaths.length}`, resources } };
      },
      release() { return true; },
      confirmCleanup() { return true; },
    };
    const pathResolver = {
      resolve(workspacePath) {
        resolvedPaths.push(workspacePath);
        return `id:${workspacePath}`;
      },
    };
    const resourceOps = new ToolResourceOperations({
      broker,
      pathResolver,
      executionAuthority: sessionExecutionAuthority,
      binding,
    });

    const route = captureRuntimeRoute({
      configuration_revision: 'cfg_1',
      engine_type: 'openai-compatible',
      provider_id: 'local_openai',
      requires_gpu: true,
      resource_class: 'local',
    });
    const lanes = {
      tryAcquireInference() { return { status: 'granted', lease: { id: 'inf_lease' } }; },
      release() { return true; },
    };
    const inferenceOps = new InferenceOperations({
      lanes,
      route,
      requestId: 'req_c1',
      sessionId: session.id,
      authorityRevision: rev1,
      getAuthorityRevision: () => trusted.authorityRevision,
      assertCurrent: () => sessionExecutionAuthority.requireCurrent(binding),
    });

    // Run worktree_select through real ToolExecutor while ToolResourceOperations is bound:
    // ToolExecutor admits under rev1, worktree_select rotates to rev2, ToolExecutor settles under rev1!
    const selectRes = await toolExecutor.executePreApproved(
      { callId: 'call_select_c1', toolName: 'worktree_select', input: { branch: 'wt/row236-int' } },
      {
        sessionId: session.id,
        workingDirectory: repoRoot,
        executionAuthority: binding,
        projectAuthority: trusted.authority,
        backendService: service,
      }
    );
    assert.equal(selectRes.isError, false, selectRes.content);
    const rev2 = trusted.authorityRevision;
    assert.notEqual(rev2, rev1);
    assert.equal(resourceOps.identity.authorityRevision, rev2);
    assert.equal(resourceOps.identity.workspacePath, wtRoot);
    assert.equal(resourceOps.snapshot().settled, 1);
    assert.equal(resourceOps.snapshot().active, 0);

    // Stale rev1 is rejected for new tool/inference admissions; rev2 succeeds with live wtRoot!
    const staleTool = resourceOps.handle({
      api_version: '2026-10-15',
      schema_version: 1,
      kind: 'tool',
      request_id: 'req_c1',
      session_id: session.id,
      authority_revision: rev1,
      operation_id: 'op_stale',
      phase: 'admit',
      tool_name: 'edit_file',
      arguments: { path: 'app.txt' },
    });
    assert.equal(staleTool.status, 'rejected');
    assert.equal(staleTool.reason, 'tool_resource_authority_mismatch');

    resolvedPaths.length = 0;
    const freshTool = resourceOps.handle({
      api_version: '2026-10-15',
      schema_version: 1,
      kind: 'tool',
      request_id: 'req_c1',
      session_id: session.id,
      authority_revision: rev2,
      operation_id: 'op_fresh',
      phase: 'admit',
      tool_name: 'edit_file',
      arguments: { path: 'app.txt' },
    });
    assert.equal(freshTool.status, 'granted');
    assert.equal(resolvedPaths.includes(wtRoot), true);

    const staleInf = inferenceOps.handle({
      api_version: '2026-10-15',
      schema_version: 1,
      kind: 'inference',
      request_id: 'req_c1',
      session_id: session.id,
      authority_revision: rev1,
      operation_id: 'inf_stale',
      phase: 'admit',
      engine_type: 'openai-compatible',
    });
    assert.equal(staleInf.status, 'rejected');
    assert.equal(staleInf.reason, 'inference_authority_mismatch');

    const freshInf = inferenceOps.handle({
      api_version: '2026-10-15',
      schema_version: 1,
      kind: 'inference',
      request_id: 'req_c1',
      session_id: session.id,
      authority_revision: rev2,
      operation_id: 'inf_fresh',
      phase: 'admit',
      engine_type: 'openai-compatible',
    });
    assert.equal(freshInf.status, 'granted');

    resourceOps.close({ producerSettled: true });
    inferenceOps.close({ producerSettled: true });
    sessionExecutionAuthority.close(binding);
  });

  test('a mid-turn worktree switch drops continuation from a wait reply in step with the sidecar and restores it on rollback', (t) => {
    const { repoRoot, wtRoot } = createRepoWithExternalWorktree();
    const { service, sessionStore, sessionExecutionAuthority } = buildWiredHarness(t);
    const project = service.projectService.bindRoot(
      service.projectService.create({ name: 'jenny' }).project.id,
      repoRoot
    ).project;
    const session = sessionStore.createSession({ title: 'Wait after switch', projectId: project.id, preferences: { run_mode: 'auto' } });
    const binding = sessionExecutionAuthority.captureSession(session.id, { requestId: 'req_wait', mode: 'assist', approvalMode: 'auto_run' });
    const trusted = getTrustedExecutionBinding(binding);
    const rev1 = trusted.authorityRevision;
    // A busy work lease: the broker answers every admission with a classed wait.
    const broker = {
      tryAcquire: () => ({ status: 'waiting', reason: 'resource_capacity', resource_class: 'work' }),
      release: () => true,
      confirmCleanup: () => true,
    };
    const resourceOps = new ToolResourceOperations({
      broker, pathResolver: { resolve: (workspacePath) => `id:${workspacePath}` },
      executionAuthority: sessionExecutionAuthority, binding, continuationEnabled: true,
    });
    const admit = (revision, operationId) => resourceOps.handle({
      api_version: '2026-10-15', schema_version: 1, kind: 'tool', request_id: 'req_wait', session_id: session.id,
      authority_revision: revision, operation_id: operationId, phase: 'admit', tool_name: 'edit_file',
      arguments: { path: 'app.txt' },
    });
    const plainWait = (operationId) => ({ schema_version: 1, operation_id: operationId, status: 'waiting', reason: 'resource_capacity' });

    assert.equal(admit(rev1, 'op_wait_1').resource_class, 'work', 'continuation is on until the switch');

    const transition = sessionExecutionAuthority.prepareWorktreeTransition(binding, {
      operationId: 'op_select', toolName: 'worktree_select', arguments: { branch: 'wt/row236-int' }, nextWorktreePath: wtRoot,
    })();
    const rev2 = trusted.authorityRevision;
    assert.notEqual(rev2, rev1);
    // The sidecar turned continuation off at the switch: a wait reply carrying wait fields is malformed to it.
    assert.deepEqual(admit(rev2, 'op_wait_2'), plainWait('op_wait_2'));
    assert.equal(resourceOps.getResourceWait('op_wait_2'), null);

    assert.equal(transition.rollback(), true);
    assert.equal(trusted.authorityRevision, rev1);
    assert.equal(admit(rev1, 'op_wait_3').resource_class, 'work', 'a rolled-back switch restores continuation');
    resourceOps.close({ producerSettled: true });
    sessionExecutionAuthority.close(binding);
  });

  test('public session mutations strip raw worktree_path (H2) and ProjectApplicationService clears bindings (H3)', (t) => {
    const { repoRoot, wtRoot } = createRepoWithExternalWorktree();
    const otherRepo = makeTempDir('jenny-sess-wt-other-');
    const { service, sessionStore } = buildWiredHarness(t);

    const project = service.projectService.bindRoot(
      service.projectService.create({ name: 'jenny' }).project.id,
      repoRoot
    ).project;
    const session = sessionStore.createSession({ title: 'Bound Chat', projectId: project.id });
    sessionStore.setSessionWorktreePath(session.id, wtRoot, { durable: true });

    // H2: every public store mutation returns sanitized summary without raw worktree_path
    const metaRes = sessionStore.setSessionMeta(session.id, { pinned: true, title: 'Renamed' });
    assert.equal(Object.hasOwn(metaRes, 'worktree_path'), false);
    assert.equal(metaRes.worktree_active, true);
    const noopMeta = sessionStore.setSessionMeta(session.id, {});
    assert.equal(Object.hasOwn(noopMeta, 'worktree_path'), false);
    assert.equal(noopMeta.worktree_active, true);
    const prefRes = sessionStore.setSessionPreferences(session.id, { reasoning_effort: 'high' });
    assert.equal(Object.hasOwn(prefRes, 'worktree_path'), false);
    assert.equal(prefRes.worktree_active, true);
    const updRes = sessionStore.updateSession(session.id, { title: 'Updated' });
    assert.equal(Object.hasOwn(updRes, 'worktree_path'), false);
    assert.equal(updRes.worktree_active, true);
    assert.equal(sessionStore.getSessionWorktreePath(session.id), wtRoot);

    // H3: ProjectApplicationService.assignSessionProject on SAME project clears worktree_path
    const appService = new ProjectApplicationService({
      projectService: service.projectService,
      projectStore: service.projectStore,
      projectAuthority: service.projectAuthority,
      sessionStore,
      permissionStore: {
        getReviewState: () => ({ pending: [] }),
        resolvePendingReview: () => ({ ok: true }),
      },
      isSessionBusy: () => false,
    });
    const reassigned = appService.assignSessionProject({
      session_id: session.id,
      project_id: project.id,
    });
    assert.equal(reassigned.ok, true);
    assert.equal(reassigned.unchanged, false);
    assert.equal(sessionStore.getSessionWorktreePath(session.id), null);

    // H3: bindProjectRoot changing the project root clears bound worktrees on its sessions
    sessionStore.setSessionWorktreePath(session.id, wtRoot, { durable: true });
    assert.equal(sessionStore.getSessionWorktreePath(session.id), wtRoot);
    const rebound = appService.bindProjectRoot({
      project_id: project.id,
      root_path: otherRepo,
      expected_root_revision: project.root_revision,
    });
    assert.equal(rebound.ok, true);
    assert.equal(sessionStore.getSessionWorktreePath(session.id), null);
  });

  test('worktree_delete pruned_missing resets active deleted worktree to primary and consumes approval once (H3+L2)', (t) => {
    const { repoRoot, wtRoot } = createRepoWithExternalWorktree();
    const { service, sessionStore, sessionExecutionAuthority } = buildWiredHarness(t);

    const project = service.projectService.bindRoot(
      service.projectService.create({ name: 'jenny' }).project.id,
      repoRoot
    ).project;
    const session = sessionStore.createSession({ title: 'Active Deleted', projectId: project.id });
    sessionStore.setSessionWorktreePath(session.id, wtRoot, { durable: true });

    const binding = sessionExecutionAuthority.captureSession(session.id, {
      requestId: 'req_del_missing',
      mode: 'assist',
      approvalMode: 'prompt',
    });
    sessionExecutionAuthority.noteApproved(binding, {
      operationId: 'op_del_1',
      toolName: 'worktree_delete',
      arguments: { worktree_id: 'wt_gone' },
      decision: 'approved',
    });

    // Worktree disappears on disk before reset commits (simulates pruned_missing race)
    runGitSync(repoRoot, ['worktree', 'remove', '--force', wtRoot]);
    const commit = sessionExecutionAuthority.prepareWorktreeTransition(binding, {
      operationId: 'op_del_1',
      toolName: 'worktree_delete',
      arguments: { worktree_id: 'wt_gone' },
      nextWorktreePath: null,
    });
    const transition = commit();
    assert.equal(transition.activeRootChanged, true);
    assert.equal(transition.authority.root_path, repoRoot);
    assert.equal(sessionStore.getSessionWorktreePath(session.id), null);

    // L2: single-use approval consumed on commit, cannot replay same operationId
    assert.throws(() => sessionExecutionAuthority.prepareWorktreeTransition(binding, {
      operationId: 'op_del_1',
      toolName: 'worktree_delete',
      arguments: { worktree_id: 'wt_gone' },
      nextWorktreePath: null,
    }), /approval/u);

    sessionExecutionAuthority.close(binding);
  });
});
