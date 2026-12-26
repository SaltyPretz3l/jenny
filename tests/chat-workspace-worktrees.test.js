'use strict';

// Row 237 Slice 3: ChatWorkspaceService per-chat Git worktree listing,
// idle-session switching, detached HEAD reporting, and missing-worktree
// environment recovery (F1, F3, F4, F5, F8).

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ChatWorkspaceService } = require('../services/chat-workspace-service');
const { createWorkspaceViewStore } = require('../services/backend/session-coordination-records');
const { ElectronSessionStore } = require('../services/backend/electron-session-store');
const { ProjectStore } = require('../services/projects/project-store');
const { ProjectService } = require('../services/projects/project-service');
const { ProjectWorkspacePool } = require('../services/projects/project-workspace-pool');
const { ApplicationProjectAuthority } = require('../services/projects/application-project-scope');
const { WorktreeService } = require('../services/worktree-service');
const { WorktreeRegistryService } = require('../services/worktree-registry-service');

function runGitSync(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function createFixture({ hostMode = 'desktop', sandbox = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-chatws-wt-'));
  const repoRoot = path.join(dir, 'repo');
  const extWtRoot = path.join(dir, 'ext-wt-row236');
  fs.mkdirSync(repoRoot, { recursive: true });
  runGitSync(repoRoot, ['init', '-b', 'main']);
  runGitSync(repoRoot, ['config', 'user.email', 'test@example.com']);
  runGitSync(repoRoot, ['config', 'user.name', 'Test User']);
  fs.writeFileSync(path.join(repoRoot, 'README.md'), 'hello\n', 'utf8');
  runGitSync(repoRoot, ['add', 'README.md']);
  runGitSync(repoRoot, ['commit', '-m', 'init']);
  runGitSync(repoRoot, ['worktree', 'add', '-b', 'wt/row236-int', extWtRoot, 'HEAD']);

  const sessionStore = new ElectronSessionStore(path.join(dir, 'sessions.json'));
  const projectStore = new ProjectStore(path.join(dir, 'projects.json'));
  const projectService = new ProjectService({ store: projectStore });
  const workspacePool = new ProjectWorkspacePool({ projectService });
  const projectAuthority = new ApplicationProjectAuthority({
    store: projectStore,
    projectService,
    workspacePool,
    sessionStore,
    restrictRoots: hostMode === 'server',
  });
  const createdProject = projectService.create({ name: 'Jenny' });
  const boundProject = projectService.bindRoot(createdProject.project.id, repoRoot);
  const project = boundProject.project;
  const session = sessionStore.createSession({ title: 'Worktree chat', projectId: project.id });

  const registryService = new WorktreeRegistryService(path.join(dir, 'worktrees.json'));
  const worktreeService = new WorktreeService({ registryService });

  let busy = false;
  let listCalls = 0;
  const origList = worktreeService.listWorktrees.bind(worktreeService);
  worktreeService.listWorktrees = async (opts) => {
    listCalls += 1;
    return origList(opts);
  };

  let changeSummaryResult = {
    state: 'available',
    reason: null,
    sampled_at: '2026-12-11T12:00:00.000Z',
    data: { workspace_id: 'root_1', scope: 'working_tree', ref: 'main', head: 'abc1234567', branch: 'main', files: [], file_count: 0, additions: 0, deletions: 0 },
  };
  const emitted = [];
  const copies = { port: null };
  const service = new ChatWorkspaceService({
    viewStore: createWorkspaceViewStore(sessionStore),
    getStore: () => sessionStore,
    captureAuthority: (id) => projectAuthority.captureSession(id),
    captureProject: (pid) => projectAuthority.captureProject(pid),
    resolveGitService: () => ({}),
    getProject: (pid) => projectService.get(pid),
    getWorktreeEntries: () => registryService.listAll(),
    getWorktreeService: () => worktreeService,
    getHelperWorktrees: () => copies.port,
    isSessionBusy: () => busy,
    getExecutionEnvironment: () => (hostMode === 'server' ? 'hosted' : (sandbox ? 'sandbox' : 'local')),
    changeSummary: { listChanges: async () => changeSummaryResult },
    emit: (event) => emitted.push(event),
    notifierOptions: { minIntervalMs: 0 },
  });

  return {
    dir, repoRoot, extWtRoot, project, session, sessionStore, worktreeService, service, emitted, copies,
    setBusy: (value) => { busy = value; },
    setChangeSummary: (next) => { changeSummaryResult = next; },
    getListCalls: () => listCalls,
    cleanup: () => {
      service.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('ChatWorkspaceService worktree switcher (Row 237 Slice 3)', () => {
  test('getSummary never runs git worktree list eagerly, and reports detached HEAD cleanly (F3, F8)', async (t) => {
    const f = createFixture();
    t.after(() => f.cleanup());

    f.setChangeSummary({
      state: 'available',
      reason: null,
      sampled_at: '2026-12-11T12:00:00.000Z',
      data: { workspace_id: 'root_1', scope: 'working_tree', ref: 'a1b2c3d4', head: 'a1b2c3d49999', branch: null, files: [], file_count: 0, additions: 0, deletions: 0 },
    });
    const res = await f.service.getSummary({ schema_version: 1, session_id: f.session.id });
    assert.equal(res.ok, true);
    assert.equal(f.getListCalls(), 0, 'getSummary must not spawn git worktree list');
    assert.equal(res.summary.environment.state, 'available');
    assert.equal(res.summary.environment.data.branch, null);
    assert.equal(res.summary.environment.data.detached, true);
    assert.equal(res.summary.environment.data.head, 'a1b2c3d49999');
  });

  test('a copy a helper left says what is in it, and its delete passes on what the owner saw', async (t) => {
    const f = createFixture();
    t.after(() => f.cleanup());
    const made = await f.worktreeService.createWorktree({ workspaceRoot: f.repoRoot, name: 'tidy-1', branch: 'jenny-helper/tidy-1' });
    const id = made.worktree.id;
    const calls = [];
    const copy = { files: 4, ignored: 0, digest: 'a'.repeat(64) };
    f.copies.port = {
      leftCopies: async (root, ids) => { calls.push(['list', root, ids]); return new Map([[id, copy]]); },
      deleteLeftCopy: async (root, request) => { calls.push(['delete', root, request]); return request.digest === copy.digest ? { ok: true } : { ok: false, reason: 'copy_changed' }; },
    };
    const request = { schema_version: 1, session_id: f.session.id };
    const { worktrees } = await f.service.listWorktrees(request);
    assert.deepEqual(worktrees.filter((row) => row.helper_copy).map((row) => [row.select_id, row.helper_copy]), [[id, copy]]);
    const ask = { ...request, worktree_id: id, digest: copy.digest };
    assert.equal((await f.service.deleteHelperWorktree(ask)).ok, true);
    assert.equal((await f.service.deleteHelperWorktree({ ...ask, digest: 'b'.repeat(64) })).reason, 'copy_changed');
    assert.equal((await f.service.deleteHelperWorktree({ ...ask, digest: 'a' })).reason, 'invalid_request');
    assert.equal((await f.service.deleteHelperWorktree({ ...ask, path: f.repoRoot })).reason, 'invalid_request');
    assert.deepEqual(calls.map((call) => call[0]), ['list', 'delete', 'delete']);
    assert.deepEqual(calls[1][2], { worktreeId: id, digest: copy.digest });
    f.copies.port.leftCopies = async () => { throw new Error('unreadable'); };
    assert.equal((await f.service.listWorktrees(request)).ok, true, 'the menu still lists');
  });

  test('listWorktrees and selectWorktree bind external worktree, emit onChanged, and return to main (F4)', async (t) => {
    const f = createFixture();
    t.after(() => f.cleanup());

    const listed = await f.service.listWorktrees({ schema_version: 1, session_id: f.session.id });
    assert.equal(listed.ok, true);
    assert.equal(listed.worktree_missing, false);
    assert.equal(listed.worktrees[0].select_id, 'main');
    assert.equal(listed.worktrees[0].source, 'primary');
    assert.equal(listed.worktrees[0].current, true);
    const ext = listed.worktrees.find((w) => w.branch === 'wt/row236-int');
    assert.ok(ext);
    assert.equal(ext.source, 'external');
    assert.equal(ext.selectable, true);
    assert.equal(ext.folder_name, 'ext-wt-row236');

    const switched = await f.service.selectWorktree({
      schema_version: 1,
      session_id: f.session.id,
      worktree_id: ext.select_id,
    });
    assert.equal(switched.ok, true);
    assert.equal(switched.unchanged, false);
    assert.equal(switched.active_select_id, ext.select_id);
    assert.equal(switched.previous_select_id, 'main');
    assert.equal(switched.branch, 'wt/row236-int');
    assert.equal(switched.kind, 'linked');
    assert.ok(f.sessionStore.getSessionWorktreePath(f.session.id));
    assert.ok(f.emitted.some((e) => e.session_id === f.session.id), 'notifyWorktreeChanged emitted onChanged');

    // Selecting the same worktree again is a clean no-op
    const again = await f.service.selectWorktree({
      schema_version: 1,
      session_id: f.session.id,
      worktree_id: ext.select_id,
    });
    assert.equal(again.ok, true);
    assert.equal(again.unchanged, true);

    // Return to main clears worktree_path
    const back = await f.service.selectWorktree({
      schema_version: 1,
      session_id: f.session.id,
      worktree_id: 'main',
    });
    assert.equal(back.ok, true);
    assert.equal(back.unchanged, false);
    assert.equal(back.active_select_id, 'main');
    assert.equal(back.previous_select_id, ext.select_id);
    assert.equal(f.sessionStore.getSessionWorktreePath(f.session.id), null);
  });

  test('deleted worktree preserves Environment with worktree_status=missing and recovers to main (F1)', async (t) => {
    const f = createFixture();
    t.after(() => f.cleanup());

    f.sessionStore.setSessionWorktreePath(f.session.id, f.extWtRoot);
    runGitSync(f.repoRoot, ['worktree', 'remove', '--force', f.extWtRoot]);

    const summaryRes = await f.service.getSummary({ schema_version: 1, session_id: f.session.id });
    assert.equal(summaryRes.ok, true);
    assert.equal(summaryRes.summary.environment.state, 'available');
    assert.equal(summaryRes.summary.environment.data.project_name, 'Jenny');
    assert.equal(summaryRes.summary.environment.data.worktree_status, 'missing');
    assert.equal(summaryRes.summary.environment.data.worktree_folder_name, 'ext-wt-row236');
    assert.equal(summaryRes.summary.environment.data.display_path, null);
    assert.equal(summaryRes.summary.changes.state, 'unavailable');
    assert.equal(summaryRes.summary.changes.reason, 'session_worktree_missing');

    const listed = await f.service.listWorktrees({ schema_version: 1, session_id: f.session.id });
    assert.equal(listed.ok, true);
    assert.equal(listed.worktree_missing, true);
    assert.equal(listed.worktrees[0].select_id, 'main');
    assert.equal(listed.worktrees[0].current, false, 'main is not current while bound to a missing worktree');

    const recovered = await f.service.selectWorktree({
      schema_version: 1,
      session_id: f.session.id,
      worktree_id: 'main',
    });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.unchanged, false);
    assert.equal(recovered.previous_select_id, null, 'cannot Undo back to a deleted worktree');
    assert.equal(f.sessionStore.getSessionWorktreePath(f.session.id), null);
  });

  test('refuses fail-closed on raw paths, unknown keys, busy chats, hosted, and sandbox modes (F4, F5)', async (t) => {
    const f = createFixture();
    t.after(() => f.cleanup());

    const rawPath = await f.service.selectWorktree({
      schema_version: 1,
      session_id: f.session.id,
      worktree_id: f.extWtRoot,
    });
    assert.equal(rawPath.ok, false);
    assert.equal(rawPath.reason, 'invalid_request');

    const extraKey = await f.service.selectWorktree({
      schema_version: 1,
      session_id: f.session.id,
      worktree_id: 'main',
      extra: true,
    });
    assert.equal(extraKey.ok, false);
    assert.equal(extraKey.reason, 'invalid_request');

    f.setBusy(true);
    const busyRes = await f.service.selectWorktree({
      schema_version: 1,
      session_id: f.session.id,
      worktree_id: 'main',
    });
    assert.equal(busyRes.ok, false);
    assert.equal(busyRes.reason, 'session_busy');

    // Race check: turn becomes busy while resolveSelectableWorktree is in flight
    f.setBusy(false);
    const listed = await f.service.listWorktrees({ schema_version: 1, session_id: f.session.id });
    const ext = listed.worktrees.find((w) => w.branch === 'wt/row236-int');
    const origResolve = f.worktreeService.resolveSelectableWorktree.bind(f.worktreeService);
    f.worktreeService.resolveSelectableWorktree = async (opts) => {
      const res = await origResolve(opts);
      f.setBusy(true);
      return res;
    };
    const raceRes = await f.service.selectWorktree({
      schema_version: 1,
      session_id: f.session.id,
      worktree_id: ext.select_id,
    });
    assert.equal(raceRes.ok, false);
    assert.equal(raceRes.reason, 'session_busy');
    assert.equal(f.sessionStore.getSessionWorktreePath(f.session.id), null);

    // Hosted & sandbox modes fail closed
    const hosted = createFixture({ hostMode: 'server' });
    t.after(() => hosted.cleanup());
    assert.equal((await hosted.service.listWorktrees({ schema_version: 1, session_id: hosted.session.id })).reason, 'hosted_unsupported');
    assert.equal((await hosted.service.selectWorktree({ schema_version: 1, session_id: hosted.session.id, worktree_id: 'main' })).reason, 'hosted_unsupported');

    const sandbox = createFixture({ sandbox: true });
    t.after(() => sandbox.cleanup());
    assert.equal((await sandbox.service.listWorktrees({ schema_version: 1, session_id: sandbox.session.id })).reason, 'sandbox_unsupported');
    assert.equal((await sandbox.service.selectWorktree({ schema_version: 1, session_id: sandbox.session.id, worktree_id: 'main' })).reason, 'sandbox_unsupported');
  });

  test('closes project-move TOCTOU, concurrent switch race, forged link, and General project (Review #1, #4, #7)', async (t) => {
    const f = createFixture();
    t.after(() => f.cleanup());

    // General / no-folder session fails closed with no_workspace
    const generalSession = f.sessionStore.createSession({ title: 'General chat', projectId: 'project_general' });
    assert.equal((await f.service.listWorktrees({ schema_version: 1, session_id: generalSession.id })).reason, 'no_workspace');
    assert.equal((await f.service.selectWorktree({ schema_version: 1, session_id: generalSession.id, worktree_id: 'main' })).reason, 'no_workspace');

    // Forged / non-existent git_* worktree selector fails closed
    const forged = await f.service.selectWorktree({
      schema_version: 1,
      session_id: f.session.id,
      worktree_id: 'git_deadbeef',
    });
    assert.equal(forged.ok, false);
    assert.equal(forged.reason, 'worktree_not_found');

    // Concurrent switch race: call 1 commits main -> ext while call 2 (main -> main) is in flight;
    // call 2 re-reads latestStoredPath and restores main instead of falsely returning unchanged=true.
    const listed = await f.service.listWorktrees({ schema_version: 1, session_id: f.session.id });
    const ext = listed.worktrees.find((w) => w.branch === 'wt/row236-int');
    const origResolve = f.worktreeService.resolveSelectableWorktree.bind(f.worktreeService);
    let releaseCall2;
    let call2InFlight = false;
    f.worktreeService.resolveSelectableWorktree = async (opts) => {
      const res = await origResolve(opts);
      if (opts.worktreeId === 'main' && !call2InFlight) {
        call2InFlight = true;
        await new Promise((r) => { releaseCall2 = r; });
      }
      return res;
    };
    const call2Promise = f.service.selectWorktree({ schema_version: 1, session_id: f.session.id, worktree_id: 'main' });
    while (!releaseCall2) await new Promise((r) => setImmediate(r));
    const call1Res = await f.service.selectWorktree({ schema_version: 1, session_id: f.session.id, worktree_id: ext.select_id });
    assert.equal(call1Res.ok, true);
    assert.ok(f.sessionStore.getSessionWorktreePath(f.session.id));
    releaseCall2();
    const call2Res = await call2Promise;
    assert.equal(call2Res.ok, true);
    assert.equal(call2Res.unchanged, false, 're-read latest binding after await instead of stale unchanged=true');
    assert.equal(call2Res.previous_select_id, ext.select_id);
    assert.equal(f.sessionStore.getSessionWorktreePath(f.session.id), null);

    // Project move TOCTOU during async resolveSelectableWorktree fails closed with root_changed
    f.worktreeService.resolveSelectableWorktree = async (opts) => {
      const res = await origResolve(opts);
      f.sessionStore.conversationStore.updateSession(f.session.id, { project_id: 'project_general', worktree_path: null }, { durable: true, bumpUpdatedAt: false });
      return res;
    };
    const movedRes = await f.service.selectWorktree({ schema_version: 1, session_id: f.session.id, worktree_id: ext.select_id });
    assert.equal(movedRes.ok, false);
    assert.equal(movedRes.reason, 'root_changed');
    assert.equal(f.sessionStore.getSessionWorktreePath(f.session.id), null);
  });
});
