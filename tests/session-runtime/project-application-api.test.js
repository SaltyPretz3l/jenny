'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { ElectronSessionStore } = require('../../services/backend/electron-session-store');
const {
  ApplicationProjectAuthority,
  createProjectRootCanonicalizer,
} = require('../../services/projects/application-project-scope');
const {
  ProjectApplicationService,
  projectAuthorityKey,
} = require('../../services/projects/project-application-service');
const { GENERAL_PROJECT_ID } = require('../../services/projects/project-schema');
const { ProjectService } = require('../../services/projects/project-service');
const { ProjectStore } = require('../../services/projects/project-store');
const { ProjectWorkspacePool } = require('../../services/projects/project-workspace-pool');
const {
  sanitizePermissionDocumentForImport,
} = require('../../services/tools/tool-permission-migrations');
const { ToolPermissionStore } = require('../../services/tools/tool-permission-store');
const { cleanupTrackedResources, createTrackedTempDir, trackCloseable } = require('../helpers/resource-cleanup');

test.afterEach(async () => cleanupTrackedResources());

function createFixture({ canonicalizeRoot, writeDebounceMs = 0 } = {}) {
  const root = createTrackedTempDir('jenny-project-application-');
  const profile = path.join(root, 'profile');
  fs.mkdirSync(profile);
  const projectStore = new ProjectStore(path.join(profile, 'projects.json'), {
    now: () => '2026-09-09T12:00:00.000Z',
  });
  let idCounter = 0;
  const projectService = new ProjectService({
    store: projectStore,
    idFactory: () => `project_created_${++idCounter}`,
    canonicalizeRoot,
    now: () => '2026-09-09T12:01:00.000Z',
  });
  const sessionStore = trackCloseable(new ElectronSessionStore(path.join(profile, 'sessions.json'), { writeDebounceMs }));
  const workspacePool = new ProjectWorkspacePool({ projectService });
  let physicalInode = '101';
  const projectAuthority = {
    captureProject(projectId) {
      const captured = workspacePool.capture(projectId);
      if (!captured.ok) {
        throw Object.assign(new Error('Project authority unavailable.'), {
          code: captured.reason === 'project_not_found' ? 'CMP-PROJECT-0002' : 'CMP-PROJECT-0003',
          reason: captured.reason,
        });
      }
      return captured.authority.root_path
        ? { ...captured.authority, device_id: '11', inode: physicalInode }
        : captured.authority;
    },
    requireCurrent(authority) {
      const current = this.captureProject(authority.project_id);
      if (projectAuthorityKey(current) !== projectAuthorityKey(authority)) {
        throw Object.assign(new Error('Project authority is stale.'), {
          code: 'CMP-PROJECT-0004', reason: 'project_authority_stale',
        });
      }
      return authority;
    },
  };
  let permissionStore = new ToolPermissionStore(path.join(profile, 'tool-permissions.json'));
  const busySessions = new Set();
  const createApplication = (overrides = {}) => new ProjectApplicationService({
    projectService,
    projectStore,
    projectAuthority,
    sessionStore,
    permissionStore,
    isSessionBusy: (sessionId) => busySessions.has(sessionId),
    ...overrides,
  });
  return {
    root,
    profile,
    projectStore,
    projectService,
    sessionStore,
    projectAuthority,
    busySessions,
    createApplication,
    replacePhysicalRoot: () => { physicalInode = String(Number(physicalInode) + 1); },
    replacePermissionStore(next) { permissionStore = next; },
  };
}

function installImportedReviews(fixture, authority) {
  const permissionPath = path.join(fixture.profile, 'tool-permissions.json');
  const source = new ToolPermissionStore(permissionPath);
  source.grantAlwaysAllow('read_file', {}, authority);
  source.grantAlwaysAllow('write_file', {}, authority);
  const imported = sanitizePermissionDocumentForImport(
    JSON.parse(fs.readFileSync(permissionPath, 'utf8')),
    { now: '2026-09-09T12:03:00.000Z' }
  );
  assert.equal(imported.ok, true);
  fs.writeFileSync(permissionPath, JSON.stringify(imported.document, null, 2));
  const store = new ToolPermissionStore(permissionPath);
  fixture.replacePermissionStore(store);
  return store;
}

test('project operations are closed, revisioned, root-contained, and expose opaque authority keys', () => {
  const fixture = createFixture();
  const application = fixture.createApplication();
  const initial = application.listProjects();
  assert.equal(initial.ok, true);
  assert.equal(initial.projects[0].id, GENERAL_PROJECT_ID);
  assert.equal(initial.projects[0].root_path, null);
  assert.match(initial.projects[0].authority_key, /^authority_[a-f0-9]{64}$/u);
  assert.equal(application.listProjects({ unexpected: true }).error.code, 'CMP-PROJECT-0001');

  assert.equal(application.createProject({ name: 'Alpha', unexpected: true }).ok, false);
  const created = application.createProject({ name: 'Alpha' });
  assert.equal(created.project.id, 'project_created_1');
  assert.equal(application.renameProject({
    project_id: created.project.id,
    name: 'Renamed Alpha',
  }).project.name, 'Renamed Alpha');
  assert.equal(application.bindProjectRoot({
    project_id: GENERAL_PROJECT_ID,
    root_path: fixture.root,
    expected_root_revision: 0,
  }).error.reason, 'general_root_reserved');

  const workspace = path.join(fixture.root, 'workspace');
  fs.mkdirSync(workspace);
  const bound = application.bindProjectRoot({
    project_id: created.project.id,
    root_path: workspace,
    expected_root_revision: 0,
  });
  assert.equal(bound.ok, true);
  assert.equal(bound.project.root_revision, 1);
  assert.match(bound.project.authority_key, /^authority_[a-f0-9]{64}$/u);
  assert.equal(application.bindProjectRoot({
    project_id: created.project.id,
    root_path: null,
    expected_root_revision: 0,
  }).error.reason, 'stale_root_revision');
});

test('host root containment remains enforced through the shared application service', () => {
  const hostRoot = createTrackedTempDir('jenny-host-root-');
  const outside = createTrackedTempDir('jenny-outside-root-');
  const canonicalizeRoot = createProjectRootCanonicalizer({
    restrictRoots: true,
    rootBoundary: fs.realpathSync(hostRoot),
  });
  const fixture = createFixture({ canonicalizeRoot });
  const application = fixture.createApplication();
  const project = application.createProject({ name: 'Hosted' }).project;
  const result = application.bindProjectRoot({
    project_id: project.id,
    root_path: outside,
    expected_root_revision: 0,
  });
  assert.equal(result.error.code, 'CMP-PROJECT-0001');
  assert.equal(result.error.reason, 'invalid_root');
  assert.equal(fixture.projectService.get(project.id).root_path, null);
});

test('session assignment rejects actor-busy work and persists canonical state', () => {
  const fixture = createFixture();
  const application = fixture.createApplication();
  const project = application.createProject({ name: 'Session project' }).project;
  const session = fixture.sessionStore.createSession({ title: 'Move me' });
  fixture.busySessions.add(session.id);
  assert.equal(application.assignSessionProject({
    session_id: session.id,
    project_id: project.id,
  }).error.reason, 'session_busy');
  assert.equal(fixture.sessionStore.getSessionSummary(session.id).project_id, GENERAL_PROJECT_ID);

  const indeterminate = fixture.createApplication({ isSessionBusy: () => undefined });
  assert.equal(indeterminate.assignSessionProject({
    session_id: session.id,
    project_id: project.id,
  }).error.reason, 'session_busy');

  fixture.busySessions.clear();
  const assigned = application.assignSessionProject({
    session_id: session.id,
    project_id: project.id,
  });
  assert.equal(assigned.ok, true);
  assert.equal(assigned.session.project_id, project.id);
  assert.equal(fixture.sessionStore.getSessionSummary(session.id).project_id, project.id);
});

// Owner, 2026-12-07 (Open WebUI 0.13.4 review): a move is not activity. The chat keeps its
// place in time, as pin and archive do, instead of jumping to Today.
test('moving a chat between projects keeps its updated_at in the canonical store', async () => {
  const fixture = createFixture();
  const application = fixture.createApplication();
  const project = application.createProject({ name: 'Keep my place' }).project;
  const session = fixture.sessionStore.createSession({ title: 'Old chat' });
  const original = fixture.sessionStore.getSessionSummary(session.id).updated_at;
  const pause = () => new Promise((resolve) => setTimeout(resolve, 15));

  await pause();
  assert.equal(application.assignSessionProject({ session_id: session.id, project_id: project.id }).ok, true);
  assert.equal(fixture.sessionStore.getSessionSummary(session.id).updated_at, original);

  await pause();
  assert.equal(application.assignSessionProject({ session_id: session.id, project_id: GENERAL_PROJECT_ID }).ok, true);
  assert.equal(fixture.sessionStore.getSessionSummary(session.id).project_id, GENERAL_PROJECT_ID);
  assert.equal(fixture.sessionStore.getSessionSummary(session.id).updated_at, original);
});

test('an idle chat adopts the Workspace folder project; busy or folderless chats are refused legibly', () => {
  const fixture = createFixture();
  const workspace = path.join(fixture.root, 'Ascend');
  fs.mkdirSync(workspace);
  let resolved = { ok: false, reason: 'workspace_root_unset' };
  const application = fixture.createApplication({ resolveWorkspaceProject: () => resolved });
  const session = fixture.sessionStore.createSession({ title: 'Adopt me' });

  assert.equal(application.adoptWorkspaceSession({ session_id: session.id, extra: 1 }).error.reason,
    'invalid_project_request');
  const unset = application.adoptWorkspaceSession({ session_id: session.id });
  assert.equal(unset.error.reason, 'workspace_root_unset');
  assert.equal(unset.error.code, 'CMP-PROJECT-0001');
  assert.equal(fixture.createApplication().adoptWorkspaceSession({ session_id: session.id })
    .error.reason, 'workspace_project_unavailable');

  resolved = { ok: false, reason: 'root_unavailable' };
  const unavailable = application.adoptWorkspaceSession({ session_id: session.id });
  assert.equal(unavailable.error.reason, 'workspace_project_unavailable');
  assert.equal(unavailable.error.provisioning_reason, 'root_unavailable');

  const project = application.createProject({ name: 'Ascend' }).project;
  assert.equal(application.bindProjectRoot({
    project_id: project.id, root_path: workspace, expected_root_revision: 0,
  }).ok, true);
  resolved = { ok: true, project: fixture.projectService.get(project.id), created: false };
  fixture.busySessions.add(session.id);
  assert.equal(application.adoptWorkspaceSession({ session_id: session.id }).error.reason, 'session_busy');
  assert.equal(fixture.sessionStore.getSessionSummary(session.id).project_id, GENERAL_PROJECT_ID);

  fixture.busySessions.clear();
  const adopted = application.adoptWorkspaceSession({ session_id: session.id });
  assert.equal(adopted.ok, true);
  assert.equal(adopted.session.project_id, project.id);
  assert.equal(adopted.project.id, project.id);
  assert.match(adopted.project.authority_key, /^authority_[a-f0-9]{64}$/u);
  assert.equal(fixture.sessionStore.getSessionSummary(session.id).project_id, project.id);
  assert.equal(application.adoptWorkspaceSession({ session_id: session.id }).unchanged, true);
});

test('session assignment preflights the canonical store and reports durable rollback outcomes', async (t) => {
  function assignmentFixture(options) {
    const fixture = createFixture(options);
    const application = fixture.createApplication();
    const project = application.createProject({ name: 'Durable project' }).project;
    const session = fixture.sessionStore.createSession({ title: 'Durable move' });
    return { fixture, application, project, session };
  }

  await t.test('a future canonical schema prevents mutation', () => {
    const { fixture, application, project, session } = assignmentFixture();
    fixture.sessionStore.hasNewerSchema = () => true;
    const result = application.assignSessionProject({ session_id: session.id, project_id: project.id });
    assert.equal(result.error.reason, 'session_store_future_schema');
    assert.equal(fixture.sessionStore.getSession(session.id).project_id, GENERAL_PROJECT_ID);
  });

  await t.test('a refused canonical mutation reports failure without repair needed', () => {
    const { fixture, application, project, session } = assignmentFixture();
    fixture.sessionStore.updateSession = () => null;
    const result = application.assignSessionProject({ session_id: session.id, project_id: project.id });
    assert.equal(result.error.repair.failure_store, 'canonical');
    assert.equal(result.error.repair.repair_required, false);
  });

  await t.test('a canonical throw after mutation restores the exact snapshot', () => {
    const { fixture, application, project, session } = assignmentFixture();
    const before = fixture.sessionStore.getSession(session.id);
    const originalUpdate = fixture.sessionStore.updateSession.bind(fixture.sessionStore);
    fixture.sessionStore.updateSession = (...args) => {
      originalUpdate(...args);
      throw new Error('throw after canonical mutation');
    };
    const result = application.assignSessionProject({ session_id: session.id, project_id: project.id });
    assert.equal(result.error.repair.failure_store, 'canonical');
    assert.equal(result.error.repair.canonical_restored, true);
    assert.deepEqual(fixture.sessionStore.getSession(session.id), before);
  });

  await t.test('canonical durability failure restores its exact snapshot', () => {
    const { fixture, application, project, session } = assignmentFixture({ writeDebounceMs: 60_000 });
    const before = fixture.sessionStore.getSession(session.id);
    fixture.sessionStore.flushSession = () => false;
    const result = application.assignSessionProject({ session_id: session.id, project_id: project.id });
    assert.equal(result.error.repair.failure_store, 'canonical');
    assert.equal(result.error.repair.canonical_restored, true);
    assert.deepEqual(fixture.sessionStore.getSession(session.id), before);
  });

  await t.test('failed canonical rollback is exposed as required repair', () => {
    const { fixture, application, project, session } = assignmentFixture({ writeDebounceMs: 60_000 });
    fixture.sessionStore.flushSession = () => false;
    fixture.sessionStore._backend.restoreSessionSnapshot = () => false;
    const result = application.assignSessionProject({ session_id: session.id, project_id: project.id });
    assert.equal(result.error.repair.failure_store, 'canonical');
    assert.equal(result.error.repair.canonical_restored, false);
    assert.equal(result.error.repair.repair_required, true);
    assert.equal(fixture.sessionStore.getSession(session.id).project_id, project.id);
  });
});

test('automatic permission review binds revision and physical authority while dismiss never grants', () => {
  const fixture = createFixture();
  let application = fixture.createApplication();
  const project = application.createProject({ name: 'Reviewed project' }).project;
  const workspace = path.join(fixture.root, 'reviewed-workspace');
  fs.mkdirSync(workspace);
  const bound = application.bindProjectRoot({
    project_id: project.id,
    root_path: workspace,
    expected_root_revision: 0,
  }).project;
  const permissionStore = installImportedReviews(
    fixture,
    fixture.projectAuthority.captureProject(project.id)
  );
  let refreshes = 0;
  application = fixture.createApplication({
    permissionStore,
    onPermissionChanged: () => { refreshes += 1; },
  });
  const state = application.getPermissionReviewState();
  assert.equal(state.pending_count, 2);
  assert.equal(
    application.getPermissionReviewState({ unexpected: true }).error.reason,
    'permission_review_request_invalid'
  );
  const [automatic, dismissed] = state.pending;

  fixture.replacePhysicalRoot();
  const stale = application.resolvePermissionReview({
    review_id: automatic.id,
    decision: 'auto',
    project_id: project.id,
    expected_root_revision: bound.root_revision,
    expected_authority_key: bound.authority_key,
  });
  assert.equal(stale.error.code, 'CMP-PROJECT-0004');
  assert.equal(permissionStore.getReviewState().pending_count, 2);

  const currentProject = application.listProjects().projects.find((item) => item.id === project.id);
  const approved = application.resolvePermissionReview({
    review_id: automatic.id,
    decision: 'auto',
    project_id: project.id,
    expected_root_revision: currentProject.root_revision,
    expected_authority_key: currentProject.authority_key,
  });
  assert.equal(approved.ok, true);
  const decisionsAfterAuto = permissionStore.listStoredDecisions();
  assert.equal(decisionsAfterAuto.scoped_grants.length, 1);
  assert.equal(decisionsAfterAuto.scoped_grants[0].authority.inode, '102');

  const dismissedResult = application.resolvePermissionReview({
    review_id: dismissed.id,
    decision: 'dismiss',
  });
  assert.equal(dismissedResult.ok, true);
  assert.equal(permissionStore.listStoredDecisions().scoped_grants.length, 1);
  assert.equal(permissionStore.getReviewState().history.at(-1).decision, 'dismiss');
  assert.equal(refreshes, 2);
});

test('application authority remains store-backed and never accepts caller-provided authority', () => {
  const fixture = createFixture();
  const application = fixture.createApplication();
  const state = application.getPermissionReviewState();
  assert.equal(state.pending_count, 0);
  const result = application.resolvePermissionReview({
    review_id: 'forged',
    decision: 'dismiss',
    authority: { project_id: GENERAL_PROJECT_ID },
  });
  assert.equal(result.error.reason, 'permission_review_request_invalid');
});

test('a changed session assignment notifies the project hook once; unchanged and failed ones do not', () => {
  const fixture = createFixture();
  const calls = [];
  const application = fixture.createApplication({
    onSessionProjectChanged: (change) => calls.push(change),
  });
  const project = application.createProject({ name: 'Hooked' }).project;
  const session = fixture.sessionStore.createSession({ title: 'Move me' });

  fixture.busySessions.add(session.id);
  assert.equal(application.assignSessionProject({ session_id: session.id, project_id: project.id }).ok, false);
  assert.deepEqual(calls, []);
  fixture.busySessions.clear();

  const moved = application.assignSessionProject({ session_id: session.id, project_id: project.id });
  assert.equal(moved.ok, true);
  assert.deepEqual(calls, [{ sessionId: session.id, projectId: project.id }]);

  const unchanged = application.assignSessionProject({ session_id: session.id, project_id: project.id });
  assert.equal(unchanged.unchanged, true);
  assert.equal(calls.length, 1);

  // Undo is the same IPC with the previous project, so it re-notifies.
  assert.equal(application.assignSessionProject({ session_id: session.id, project_id: GENERAL_PROJECT_ID }).ok, true);
  assert.deepEqual(calls[1], { sessionId: session.id, projectId: GENERAL_PROJECT_ID });
});

test('a throwing session-project hook never changes the assignment result', () => {
  const fixture = createFixture();
  const application = fixture.createApplication({
    onSessionProjectChanged: () => { throw new Error('hook exploded'); },
  });
  const project = application.createProject({ name: 'Hooked' }).project;
  const session = fixture.sessionStore.createSession({ title: 'Move me' });
  const result = application.assignSessionProject({ session_id: session.id, project_id: project.id });
  assert.equal(result.ok, true);
  assert.equal(result.unchanged, false);
  assert.equal(fixture.sessionStore.getSessionSummary(session.id).project_id, project.id);
});

test('row 251: New project from a folder finds or creates its project and never touches the Workspace', async () => {
  const fixture = createFixture();
  const folder = path.join(fixture.root, 'Kitchen renovation');
  fs.mkdirSync(folder);
  const application = fixture.createApplication();
  let picks = 0;
  const pickFolder = async (options) => { picks += 1; assert.deepEqual(options, {}); return { path: folder }; };

  assert.equal((await application.createProjectFromFolder({ extra: 1 }, { pickFolder })).reason, 'invalid_project_request');
  assert.equal((await application.createProjectFromFolder({}, {})).reason, 'folder_picker_unavailable');
  assert.equal(picks, 0);

  const created = await application.createProjectFromFolder({}, { pickFolder });
  assert.equal(created.ok, true);
  assert.equal(created.created, true);
  assert.equal(created.project.name, 'Kitchen renovation');
  assert.equal(created.project.is_current, false);
  assert.match(created.project.authority_key, /^authority_[a-f0-9]{64}$/u);
  assert.equal(fixture.projectService.get(created.project.id).root_revision, 1);

  // The same folder again: the existing project, no duplicate.
  const again = await application.createProjectFromFolder({}, { pickFolder });
  assert.equal(again.ok, true);
  assert.equal(again.created, false);
  assert.equal(again.project.id, created.project.id);
  assert.equal(fixture.projectService.list().filter((p) => p.name === 'Kitchen renovation').length, 1);

  // Cancel and an empty pick change nothing.
  const before = fixture.projectService.list().length;
  assert.deepEqual(await application.createProjectFromFolder({}, { pickFolder: async () => ({ canceled: true }) }),
    { ok: false, reason: 'canceled' });
  assert.equal((await application.createProjectFromFolder({}, { pickFolder: async () => ({ path: '  ' }) })).reason, 'canceled');
  assert.equal(fixture.projectService.list().length, before);
});

test('row 251: one picker at a time, a throwing picker fails closed, a failed bind leaves no project', async () => {
  const fixture = createFixture();
  const folder = path.join(fixture.root, 'Garden');
  fs.mkdirSync(folder);
  const application = fixture.createApplication();
  let release;
  const slow = application.createProjectFromFolder({}, { pickFolder: () => new Promise((resolve) => { release = resolve; }) });
  assert.equal((await application.createProjectFromFolder({}, { pickFolder: async () => ({ path: folder }) })).reason,
    'choose_in_progress');
  release({ canceled: true });
  assert.equal((await slow).reason, 'canceled');

  assert.equal((await application.createProjectFromFolder({}, { pickFolder: async () => { throw new Error('boom'); } })).reason,
    'folder_picker_unavailable');

  const before = fixture.projectService.list().length;
  const bindRoot = fixture.projectService.bindRoot;
  fixture.projectService.bindRoot = () => ({ ok: false, reason: 'root_unavailable' });
  try {
    const failed = await application.createProjectFromFolder({}, { pickFolder: async () => ({ path: folder }) });
    assert.equal(failed.ok, false);
    assert.equal(failed.reason, 'root_unavailable');
  } finally {
    fixture.projectService.bindRoot = bindRoot;
  }
  assert.equal(fixture.projectService.list().length, before);
});

test('row 251: a read-only project store refuses before the picker opens', async () => {
  const fixture = createFixture();
  const application = fixture.createApplication();
  fixture.projectStore.getStatus = () => ({ read_only: true, reason: 'newer_schema' });
  let opened = false;
  const result = await application.createProjectFromFolder({}, { pickFolder: async () => { opened = true; return { path: fixture.root }; } });
  assert.equal(result.reason, 'project_store_read_only');
  assert.equal(opened, false);
});

// JB-261: a bulk delete's Save files asks for one folder; each chat's files go into their own subfolder, and every
// chat reports its own result so only those saved are offered for deletion.
test('bulk scratch export picks one folder and exports each chat into its own subfolder', async () => {
  const fixture = createFixture();
  const exports = [];
  const generalScratchService = {
    exportScratchFiles(sessionId, dir) {
      exports.push([sessionId, dir]);
      return sessionId === 'sess_bad' ? { ok: false, reason: 'unsafe_source' } : { ok: true, exportedCount: 2, exportDir: dir };
    },
  };
  const application = fixture.createApplication({ generalScratchService });
  let picks = 0;
  const pickFolder = async () => { picks += 1; return { path: fixture.root }; };
  const result = await application.exportGeneralScratch({ session_ids: ['sess_one', 'sess_bad', 'sess_two'] }, { pickFolder });
  assert.equal(picks, 1);
  assert.deepEqual(exports, [
    ['sess_one', path.join(fixture.root, 'sess_one')],
    ['sess_bad', path.join(fixture.root, 'sess_bad')],
    ['sess_two', path.join(fixture.root, 'sess_two')],
  ]);
  assert.deepEqual(result, {
    ok: true, exportedCount: 4, exportDir: fixture.root,
    results: [
      { session_id: 'sess_one', ok: true, exportedCount: 2 },
      { session_id: 'sess_bad', ok: false, reason: 'unsafe_source' },
      { session_id: 'sess_two', ok: true, exportedCount: 2 },
    ],
  });
  for (const session_ids of [[], ['../up'], ['a', 'a'], 'sess_one', [7]]) {
    const refused = await application.exportGeneralScratch({ session_ids }, { pickFolder });
    assert.equal(refused.reason, 'invalid_project_request', JSON.stringify(session_ids));
  }
  assert.equal((await application.exportGeneralScratch({ session_ids: ['x1'], session_id: 'x1' }, { pickFolder })).reason,
    'invalid_project_request');
  assert.equal(picks, 1, 'a refused payload opens no picker');
  assert.equal((await application.exportGeneralScratch({ session_ids: ['sess_one'] }, { pickFolder: async () => ({ canceled: true }) })).reason,
    'canceled');
});

// Row 257 1E: a project's helpers do not hold its folder; the change ends their work (through the hook) instead.
test('a busy helper no longer refuses a root change, an ordinary busy chat still does, and the change reaches the hook', () => {
  const fixture = createFixture();
  const changed = [];
  const application = fixture.createApplication({ isSessionBusy: () => true, onProjectRootChanged: (id) => changed.push(id) });
  const project = application.createProject({ name: 'Helpers' }).project;
  const first = createTrackedTempDir('jenny-helper-root-a-');
  const second = createTrackedTempDir('jenny-helper-root-b-');
  const hex = 'a'.repeat(64);
  const helper = fixture.sessionStore.createSessionWithId(`sess_child_${hex}`, { title: 'Helper', projectId: project.id, sessionType: 'helper',
    helperMeta: { schema_version: 1, helper_id: `childwork_${hex}`, parent_session_id: 'parent', root_run_id: `rootrun_${hex}`, depth: 1,
      specialist_ref: null, promoted_from: null } });
  assert.equal(fixture.sessionStore.getSessionSummary(helper.id).project_id, project.id);
  const bind = (root, revision) => application.bindProjectRoot({ project_id: project.id, root_path: root, expected_root_revision: revision });
  const bound = bind(first, 0);
  assert.equal(bound.ok, true, JSON.stringify(bound));
  assert.deepEqual(changed, [project.id]);
  fixture.sessionStore.createSession({ title: 'Chat', projectId: project.id });
  const refused = bind(second, bound.project.root_revision);
  assert.equal(refused.error.reason, 'session_busy', 'an ordinary busy chat of the project still holds the folder');
  assert.equal(refused.error.busy_count, 1, 'the helper is not counted');
});
