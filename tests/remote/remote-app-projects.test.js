'use strict';

// new-test-file: projects and the folder chooser from a phone (row 277, G12), over the real project service and disk.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { ElectronSessionStore } = require('../../services/backend/electron-session-store');
const { sessionsChangedPayload } = require('../../services/primary-chat-contract');
const { ApplicationProjectAuthority } = require('../../services/projects/application-project-scope');
const { ProjectApplicationService } = require('../../services/projects/project-application-service');
const { GENERAL_PROJECT_ID } = require('../../services/projects/project-schema');
const { ProjectService } = require('../../services/projects/project-service');
const { ProjectStore } = require('../../services/projects/project-store');
const { ProjectWorkspacePool } = require('../../services/projects/project-workspace-pool');
const { ensureWorkspaceProject } = require('../../services/projects/workspace-project-provisioner');
const { ToolPermissionStore } = require('../../services/tools/tool-permission-store');
const { createRemoteFolders } = require('../../services/remote/remote-folders');
const { createRemoteProjectsAdapter } = require('../../services/remote/remote-projects-adapter');
const { cleanupTrackedResources, createTrackedTempDir, trackCloseable } = require('../helpers/resource-cleanup');

test.afterEach(async () => cleanupTrackedResources());

const refused = (reason, detail = null) => (error) => {
  assert.deepEqual([error.reason, error.detail], [reason, detail]);
  return true;
};
// A Mac keeps its temporary folder under /var, which no project may use.
const options = { skip: process.platform === 'darwin' ? 'the temporary folder is a protected one there' : false };

function layout() {
  const root = fs.realpathSync.native(createTrackedTempDir('jenny-remote-projects-'));
  const at = (...parts) => path.join(root, ...parts);
  for (const folder of [['users', 'me', '.ssh'], ['users', 'me', 'Documents', 'Notes'], ['users', 'me', 'AppData', 'Local'],
    ['work', 'beta'], ['work', 'Alpha', 'src'], ['win', 'System32'], ['jenny', 'data']]) fs.mkdirSync(at(...folder), { recursive: true });
  fs.writeFileSync(at('work', 'readme.txt'), 'x');
  fs.symlinkSync(at('work', 'beta'), at('work', 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  const folders = createRemoteFolders({
    protectedPaths: () => [at('jenny'), at('win'), at('users', 'me', 'AppData')], env: {}, homedir: () => at('users', 'me'),
  });
  return { root, at, folders };
}

test('the folder list walks names only, leaves out links and private folders, and says what may be used', options, async () => {
  const { at, folders } = layout();
  const start = await folders.list();
  assert.equal(start.parent, null);
  assert.equal(start.can_use, false);
  assert.deepEqual(start.folders[0], { name: 'me', path: at('users', 'me'), home: true });
  const work = await folders.list(at('work'));
  assert.deepEqual(work.folders.map((row) => row.name), ['Alpha', 'beta'], 'no file and no link');
  assert.equal(work.can_use, true);
  const home = await folders.list(at('users', 'me'));
  assert.deepEqual([home.can_use, home.folders.map((row) => row.name)], [false, ['Documents']]);
  await assert.rejects(folders.list(at('win', 'System32')), refused('invalid_request', 'folder_not_allowed'));
  await assert.rejects(folders.list(at('users', 'me', '.ssh')), refused('invalid_request', 'folder_not_allowed'));
  await assert.rejects(folders.list(at('work', 'link')), refused('invalid_request', 'folder_is_link'));
  await assert.rejects(folders.list(at('work', 'gone')), refused('not_found'));
  for (const elsewhere of ['work', '..', '\\\\server\\share', '//server/share', '\\\\?\\C:\\']) {
    await assert.rejects(folders.list(elsewhere), refused('invalid_request', 'folder_not_allowed'), elsewhere);
  }
  await assert.rejects(folders.usable(at('users', 'me')), refused('invalid_request', 'folder_not_allowed'));
  assert.equal(await folders.usable(at('work', 'beta')), at('work', 'beta'));
});

test('a folder that opens only after the wait is over is closed again', options, async (t) => {
  const { at } = layout();
  let opened;
  let closed = 0;
  const folders = createRemoteFolders({
    env: {}, homedir: () => at('users', 'me'),
    fsPromises: { ...fs.promises, opendir: () => new Promise((resolve) => { opened = resolve; }) },
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const listing = folders.list(at('work'));
  listing.catch(() => {});
  while (!opened) await new Promise((resolve) => { setImmediate(resolve); });
  t.mock.timers.tick(5000);
  await assert.rejects(listing, refused('invalid_request', 'folder_unavailable'));
  opened({ close: async () => { closed += 1; } });
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.equal(closed, 1);
});

test('a folder list that cannot check what is protected offers nothing', options, async () => {
  const { at } = layout();
  const folders = createRemoteFolders({ protectedPaths: () => { throw new Error('unknown'); }, env: {}, homedir: () => at('users', 'me') });
  await assert.rejects(folders.list(at('work')), refused('invalid_request', 'folder_not_allowed'));
});

function rig() {
  const place = layout();
  const profile = place.at('jenny', 'data');
  const projectStore = new ProjectStore(path.join(profile, 'projects.json'));
  const projectService = new ProjectService({ store: projectStore });
  const sessionStore = trackCloseable(new ElectronSessionStore(path.join(profile, 'sessions.json'), { writeDebounceMs: 0 }));
  const permissionStore = new ToolPermissionStore(path.join(profile, 'tool-permissions.json'));
  const projectAuthority = new ApplicationProjectAuthority({
    store: projectStore, projectService, sessionStore, workspacePool: new ProjectWorkspacePool({ projectService }),
  });
  const busy = new Set();
  let current = '';
  const pushes = [];
  const backend = {
    projectService, projectStore,
    projectApplicationService: new ProjectApplicationService({
      projectService, projectStore, sessionStore, permissionStore, projectAuthority,
      isSessionBusy: (id) => busy.has(id), resolveWorkspaceRoot: () => current,
    }),
    ensureWorkspaceProject: (folder, reason) => ensureWorkspaceProject(backend, folder, { reason }),
    emitSessionsChanged: (payload) => pushes.push(payload),
  };
  const { handlers } = createRemoteProjectsAdapter({ backendService: backend, folders: place.folders });
  return { ...place, backend, sessionStore, busy, pushes, openOnPc: (folder) => { current = folder; }, run: async (operation, params = {}) => handlers[operation]({}, params) };
}

test('a phone makes, renames and deletes projects, and the PC window hears of each', options, async () => {
  const h = rig();
  const { projects } = await h.run('projects.list');
  assert.deepEqual(projects.map((row) => [row.general, row.path]), [[true, '']]);
  const plain = await h.run('projects.create', { name: 'Ideas' });
  assert.deepEqual([plain.created, plain.project.name, plain.project.path, plain.project.folder_exists], [true, 'Ideas', '', null]);
  const made = await h.run('projects.create', { path: h.at('work', 'Alpha') });
  assert.deepEqual([made.created, made.project.name, made.project.path, made.project.root_revision], [true, 'Alpha', h.at('work', 'Alpha'), 1]);
  const again = await h.run('projects.create', { path: h.at('work', 'Alpha') });
  assert.deepEqual([again.created, again.project.project_id], [false, made.project.project_id]);
  assert.equal((await h.run('projects.rename', { project_id: plain.project.project_id, name: 'Plans' })).project.name, 'Plans');
  const chat = h.sessionStore.createSession({ title: 'In it' });
  assert.equal(h.backend.projectApplicationService.assignSessionProject({ session_id: chat.id, project_id: made.project.project_id }).ok, true);
  assert.deepEqual(await h.run('projects.delete', { project_id: made.project.project_id }), { deleted: true });
  assert.equal(fs.existsSync(h.at('work', 'Alpha', 'src')), true, 'the folder stays');
  assert.equal(h.pushes.length, 4, 'finding a project that was there already changes nothing');
  assert.ok(h.pushes.every((push) => sessionsChangedPayload(push)?.projects_changed === true), 'the push reaches the window with no chat to name');
  assert.equal(sessionsChangedPayload({ session_ids: [] }), null);
});

test('a project gets a folder only once, by its present revision, and never a private one', options, async () => {
  const h = rig();
  const { project } = await h.run('projects.create', { name: 'Ideas' });
  const bind = (folder, revision) => h.run('projects.set_folder', { project_id: project.project_id, path: folder, expected_root_revision: revision });
  await assert.rejects(bind(h.at('win'), 0), refused('invalid_request', 'folder_not_allowed'));
  await assert.rejects(bind(h.at('work', 'link'), 0), refused('invalid_request', 'folder_is_link'));
  assert.equal((await bind(h.at('work', 'beta'), 0)).project.path, h.at('work', 'beta'));
  await assert.rejects(bind(h.at('work', 'Alpha'), 0), refused('stale_approval', 'revision'));
  await assert.rejects(h.run('projects.set_folder', { project_id: 'nobody', path: h.at('work', 'Alpha'), expected_root_revision: 0 }), refused('not_found'));
  await assert.rejects(h.run('projects.set_folder', { project_id: GENERAL_PROJECT_ID, path: h.at('work', 'Alpha'), expected_root_revision: 0 }), refused('invalid_request', 'general_project'));
});

test('a project that is open on the PC, busy or built in is not taken away from a phone', options, async () => {
  const h = rig();
  const { project } = await h.run('projects.create', { path: h.at('work', 'beta') });
  const id = { project_id: project.project_id };
  h.openOnPc(h.at('work', 'beta'));
  assert.equal((await h.run('projects.list')).projects.find((row) => row.project_id === id.project_id).open_on_pc, true);
  await assert.rejects(h.run('projects.delete', id), refused('invalid_request', 'project_open_on_pc'));
  await assert.rejects(h.run('projects.set_folder', { ...id, path: h.at('work', 'Alpha'), expected_root_revision: 1 }), refused('invalid_request', 'project_open_on_pc'));
  h.openOnPc('');
  const chat = h.sessionStore.createSession({ title: 'Working' });
  assert.equal(h.backend.projectApplicationService.assignSessionProject({ session_id: chat.id, ...id }).ok, true);
  h.busy.add(chat.id);
  await assert.rejects(h.run('projects.delete', id), refused('session_busy', 'project_busy'));
  await assert.rejects(h.run('projects.delete', { project_id: GENERAL_PROJECT_ID }), refused('invalid_request', 'general_project'));
});

test('JB-477: the Git folder of a project is never listed, opened or bound; the project still is', options, async () => {
  const { at, folders } = layout();
  fs.mkdirSync(at('work', 'beta', '.git', 'hooks'), { recursive: true });
  assert.equal((await folders.list(at('work', 'beta'))).folders.some((row) => row.name === '.git'), false);
  for (const inside of [at('work', 'beta', '.git'), at('work', 'beta', '.git', 'hooks')]) {
    await assert.rejects(folders.list(inside), refused('invalid_request', 'folder_not_allowed'), inside);
    await assert.rejects(folders.usable(inside), refused('invalid_request', 'folder_not_allowed'), inside);
  }
  assert.equal(await folders.usable(at('work', 'beta')), at('work', 'beta'));
});
