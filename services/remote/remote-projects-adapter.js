'use strict';

// Projects from a phone with Full control (row 277, G12). ProjectApplicationService stays the owner; a phone cannot
// open its folder dialog, so the folder comes from remote-folders.js and is checked there again before it is bound.
// Every answer is built from named fields; a change tells the PC's window to read its projects again.
const { remoteError } = require('./remote-errors');
const { cleanText } = require('./remote-snapshot-projector');
const { GENERAL_PROJECT_ID } = require('../projects/project-schema');

const PROJECTS_MAX = 256;
const REFUSALS = Object.freeze({
  project_not_found: ['not_found'],
  invalid_project_id: ['not_found'],
  session_busy: ['session_busy', 'project_busy'],
  project_delete_in_progress: ['session_busy', 'project_busy'],
  stale_root_revision: ['stale_approval', 'revision'],
  invalid_name: ['invalid_request', 'invalid_name'],
  invalid_root: ['invalid_request', 'folder_not_allowed'],
  root_unavailable: ['invalid_request', 'folder_unavailable'],
  folder_already_project: ['invalid_request', 'folder_taken'],
  capacity_exceeded: ['invalid_request', 'too_many_projects'],
  general_root_reserved: ['invalid_request', 'general_project'],
  general_protected: ['invalid_request', 'general_project'],
  project_is_current: ['invalid_request', 'project_open_on_pc'],
});

function refusalOf(answer) {
  const reason = answer?.error?.reason || answer?.reason || '';
  const [word, detail] = REFUSALS[reason] || ['not_reachable', 'backend'];
  return remoteError(word, detail);
}

function createRemoteProjectsAdapter({ backendService, folders } = {}) {
  if (!backendService || !folders) throw new TypeError('the projects adapter needs the backend and the folders');

  function service() {
    const found = backendService.projectApplicationService;
    if (!found) throw remoteError('not_reachable', 'backend');
    return found;
  }

  const projectRow = (project) => ({
    project_id: String(project.id || ''),
    name: cleanText(project.name, 120),
    general: project.id === GENERAL_PROJECT_ID,
    path: typeof project.root_path === 'string' ? cleanText(project.root_path, 1024) : '',
    folder_exists: typeof project.folder_exists === 'boolean' ? project.folder_exists : null,
    open_on_pc: project.is_current === true,
    root_revision: Number.isSafeInteger(project.root_revision) ? project.root_revision : 0,
  });

  function changed() {
    try { backendService.emitSessionsChanged?.({ session_ids: [], projects_changed: true }); } catch { /* the window reads it later */ }
  }

  async function list() {
    const answer = await service().listProjectsWithStatus();
    if (answer?.ok !== true) throw refusalOf(answer);
    return { projects: answer.projects.slice(0, PROJECTS_MAX).map(projectRow), read_only: answer.storage?.read_only === true };
  }

  async function create(_actor, params) {
    if (params.path === undefined) {
      const answer = service().createProject({ name: params.name });
      if (answer?.ok !== true) throw refusalOf(answer);
      changed();
      return { project: projectRow(answer.project), created: true };
    }
    const folder = await folders.usable(params.path);
    const answer = backendService.ensureWorkspaceProject(folder, 'remote_control');
    if (answer?.ok !== true) {
      // Made but not given its folder: it is empty, so it goes again, as on the PC.
      if (answer?.project?.id) backendService.projectService?.remove?.(answer.project.id);
      throw refusalOf(answer);
    }
    if (answer.created) changed();
    return { project: projectRow(answer.project), created: answer.created === true };
  }

  function rename(_actor, params) {
    const answer = service().renameProject({ project_id: params.project_id, name: params.name });
    if (answer?.ok !== true) throw refusalOf(answer);
    changed();
    return { project: projectRow(answer.project) };
  }

  // The service refuses this only behind its folder dialog: the PC has that folder open right now.
  async function requireClosed(projectId) {
    const answer = await service().listProjectsWithStatus();
    const project = answer?.ok === true ? answer.projects.find((row) => row.id === projectId) : null;
    if (!project) throw remoteError('not_found');
    if (project.is_current === true) throw remoteError('invalid_request', 'project_open_on_pc');
  }

  async function setFolder(_actor, params) {
    const folder = await folders.usable(params.path);
    await requireClosed(params.project_id);
    const bound = service().bindProjectRoot({
      project_id: params.project_id, root_path: folder, expected_root_revision: params.expected_root_revision,
    });
    if (bound?.ok !== true) throw refusalOf(bound);
    changed();
    return { project: projectRow(bound.project) };
  }

  // Its chats go to General and its folder stays on disk, as on the PC.
  async function remove(_actor, params) {
    await requireClosed(params.project_id);
    const deleted = await service().deleteProject({ project_id: params.project_id });
    if (deleted?.ok !== true) throw refusalOf(deleted);
    changed();
    return { deleted: true };
  }

  const handlers = Object.freeze({
    'folders.list': (_actor, params) => folders.list(params.path),
    'projects.list': list,
    'projects.create': create,
    'projects.rename': rename,
    'projects.set_folder': setFolder,
    'projects.delete': remove,
  });
  return Object.freeze({ handlers });
}

module.exports = { createRemoteProjectsAdapter };
