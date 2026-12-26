'use strict';

// The production wiring in services/projects/application-execution-composition.js:
// a chat move re-stamps its agent tasks, and a project delete re-homes the
// project's remaining agent tasks to General and deletes the project's note.
// Every other hook test injects fakes; this one drives a real BackendService.

const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');

const { BackendService } = require('../services/backend/backend-service');
const { ShellConfigService } = require('../services/shell-config-service');
const { GENERAL_PROJECT_ID } = require('../services/projects/project-schema');
const { createFakeSafeStorage } = require('./helpers/fake-safe-storage');
const { cleanupTrackedResources, trackDirectory } = require('./helpers/resource-cleanup');

test.afterEach(async () => {
  await cleanupTrackedResources();
});

function stampOf(configService, id) {
  return configService.getState().followUps.find((entry) => entry.id === id)?.projectId;
}

test('moving a chat re-stamps its agent tasks and deleting a project re-homes tasks and deletes the note', async () => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-project-hooks-'));
  trackDirectory(userDataPath);
  const configService = new ShellConfigService({ userDataPath });
  const backend = new BackendService({ userDataPath, safeStorage: createFakeSafeStorage(), configService });
  try {
    const application = backend.projectApplicationService;
    const created = application.createProject({ name: 'Hooks' });
    assert.equal(created.ok, true, JSON.stringify(created));
    const projectId = created.project.id;
    const session = backend.sessionStore.createSession({ title: 'Hooked chat' });
    configService.upsertFollowUp({ id: 'chat-task', label: 'From chat', sourceKind: 'agent_task', sessionId: session.id });
    configService.upsertFollowUp({ id: 'rail-task', label: 'From rail', sourceKind: 'agent_task', sessionId: '', projectId });

    const moved = application.assignSessionProject({ session_id: session.id, project_id: projectId });
    assert.equal(moved.ok, true, JSON.stringify(moved));
    assert.equal(stampOf(configService, 'chat-task'), projectId);

    // The delete moves the project's memories through the sidecar; a bare host has none.
    backend.sidecarClient = { connected: true, dispose() {}, request: async () => ({ moved: 0, merged: 0, pending_moved: 0 }) };
    const deletedNotes = [];
    backend.projectNotesService = { deleteProjectNotes: (id) => { deletedNotes.push(id); return { ok: true }; } };
    const deletedRuns = []; // row 197: the Live tab's run stops and its saved command goes
    backend.runView = { onProjectDeleted: async (id) => { deletedRuns.push(id); return { ok: true }; } };
    const deleted = await application.deleteProject({ project_id: projectId });
    assert.equal(deleted.ok, true, JSON.stringify(deleted));
    assert.equal(stampOf(configService, 'chat-task'), GENERAL_PROJECT_ID);
    assert.equal(stampOf(configService, 'rail-task'), GENERAL_PROJECT_ID);
    assert.deepEqual(deletedNotes, [projectId]);
    assert.deepEqual(deletedRuns, [projectId]);
  } finally {
    backend.dispose();
  }
});

test('D13: deleting a project moves its boards to General through the board service', async () => {
  const { createBoardStore } = require('../services/boards/board-store');
  const { createBoardService } = require('../services/boards/board-service');
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-project-hooks-boards-'));
  trackDirectory(userDataPath);
  const configService = new ShellConfigService({ userDataPath });
  const backend = new BackendService({ userDataPath, safeStorage: createFakeSafeStorage(), configService });
  try {
    const application = backend.projectApplicationService;
    const projectId = application.createProject({ name: 'Boarded' }).project.id;
    let n = 0;
    const boards = createBoardService({ store: createBoardStore({ userDataPath }), makeId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
      projectExists: (id) => Boolean(backend.projectService.get(id)) });
    const moved = [];
    boards.on('changed', (event) => { if (event.kind === 'moved') moved.push(event); });
    const board = (await boards.create({ projectId, name: 'Plan' })).board;
    backend.getBoardService = () => boards;
    backend.sidecarClient = { connected: true, dispose() {}, request: async () => ({ moved: 0, merged: 0, pending_moved: 0 }) };
    const deleted = await application.deleteProject({ project_id: projectId });
    assert.equal(deleted.ok, true, JSON.stringify(deleted));
    assert.equal((await boards.get({ boardId: board.id })).board.project_id, GENERAL_PROJECT_ID);
    assert.deepEqual(moved, [{ boardId: board.id, projectId: GENERAL_PROJECT_ID, kind: 'moved', rev: 1 }]);
    assert.deepEqual((await boards.list({ projectId: GENERAL_PROJECT_ID })).boards.map((b) => b.id), [board.id]);

    backend.getBoardService = () => null; // project_boards off: the delete still succeeds and moves nothing
    const other = application.createProject({ name: 'Unboarded' }).project.id;
    assert.equal((await application.deleteProject({ project_id: other })).ok, true);
  } finally {
    backend.dispose();
  }
});

test('a failing task re-stamp does not keep the note alive, and a refused note delete does not fail the project delete', async () => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-project-hooks-fail-'));
  trackDirectory(userDataPath);
  const configService = new ShellConfigService({ userDataPath });
  const backend = new BackendService({ userDataPath, safeStorage: createFakeSafeStorage(), configService });
  try {
    const application = backend.projectApplicationService;
    const projectId = application.createProject({ name: 'Fragile' }).project.id;
    backend.sidecarClient = { connected: true, dispose() {}, request: async () => ({ moved: 0, merged: 0, pending_moved: 0 }) };
    configService.restampAgentTasksForProject = () => { throw new Error('restamp exploded'); };
    const deletedNotes = [];
    backend.projectNotesService = { deleteProjectNotes: (id) => { deletedNotes.push(id); return { ok: false, reason: 'write_failed' }; } };
    const deleted = await application.deleteProject({ project_id: projectId });
    assert.equal(deleted.ok, true, JSON.stringify(deleted));
    assert.deepEqual(deletedNotes, [projectId], 'the note delete still ran after the re-stamp threw');
    assert.equal(backend.projectService.get(projectId), null);
  } finally {
    backend.dispose();
  }
});

// Live gate 2026-12-23: every write in a General chat was refused, because the resource claim knew only a project root.
test('a General chat\'s file tools claim its own folder; an empty chat moved to General gets one, a used chat does not', async (t) => {
  const { getTrustedExecutionBinding } = require('../services/backend/session-execution-authority');
  const { PhysicalPathResolver } = require('../services/session-runtime/physical-paths');
  const { ResourceBroker } = require('../services/session-runtime/resource-broker');
  const { ToolResourceOperations } = require('../services/session-runtime/resource-operations');
  const { admit } = require('./helpers/resource-operations-harness');
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-general-claims-'));
  trackDirectory(userDataPath);
  const backend = new BackendService({ userDataPath, safeStorage: createFakeSafeStorage(), configService: new ShellConfigService({ userDataPath }) });
  t.after(() => backend.dispose?.());
  // This backend has no tool services, so its permission store refuses everything; the claim is what is tested.
  backend.sessionExecutionAuthority._permissionStore = { getSnapshot: () => ({ version: 3, legacy_policies: { write_file: 'auto' }, rules: [] }) };
  const broker = new ResourceBroker();
  const pathResolver = new PhysicalPathResolver();
  const write = (sessionId) => {
    const authority = backend.sessionExecutionAuthority;
    const binding = authority.captureSession(sessionId, { requestId: `request-${sessionId}` });
    const gateway = new ToolResourceOperations({ broker, pathResolver, executionAuthority: authority, binding });
    const call = { tool_name: 'write_file', arguments: { path: 'a.txt', content: 'x' } };
    const answer = gateway.handle(admit(getTrustedExecutionBinding(binding), call));
    const claim = gateway.getHeldOperationLease('operation-1')?.resources.at(-1).identity.comparison_path || '';
    gateway.close({ producerSettled: true });
    return { status: answer.status, reason: answer.reason || '', claim: claim.toLowerCase() };
  };
  const folderOf = (id) => path.join(fs.realpathSync.native(userDataPath), 'general-scratch', id).toLowerCase();

  const general = backend.sessionStore.createSession({ title: 'General chat' });
  const own = write(general.id);
  assert.deepEqual([own.status, own.reason], ['granted', '']);
  assert.equal(path.normalize(own.claim), folderOf(general.id));

  const application = backend.projectApplicationService;
  const projectId = application.createProject({ name: 'Site' }).project.id;
  const empty = backend.sessionStore.createSession({ title: 'New chat', projectId });
  assert.equal(application.assignSessionProject({ session_id: empty.id, project_id: 'project_general' }).ok, true);
  assert.equal(write(empty.id).status, 'granted');

  const used = backend.sessionStore.createSession({ title: 'Used chat', projectId });
  backend.sessionStore.appendMessage(used.id, { role: 'user', content: 'hello' });
  assert.equal(application.assignSessionProject({ session_id: used.id, project_id: 'project_general' }).ok, true);
  assert.equal(write(used.id).reason, 'tool_unavailable', 'no file authority is given to an old conversation by moving it');
});
