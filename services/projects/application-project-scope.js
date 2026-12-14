'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { PROJECT_ERROR_CODES } = require('../backend/error-codes');
const { workspaceRootId } = require('../workspace-root-identity');
const { verifyLinkedWorktreeSync } = require('../worktree-git-link');
const { ProjectDeleteJournal } = require('./project-delete-journal');
const { GENERAL_PROJECT_ID, normalizeProjectId } = require('./project-schema');
const { ProjectService, canonicalizeProjectRoot } = require('./project-service');
const { ProjectStore } = require('./project-store');
const { ProjectWorkspacePool } = require('./project-workspace-pool');
const { createProjectWorkspaceServiceResolver } = require('./project-workspace-services');

function projectError(code, reason, message) {
  const error = new Error(message);
  error.code = code;
  error.reason = reason;
  return error;
}

function sameOrWithin(parentPath, childPath) {
  const relative = path.relative(parentPath, childPath);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function createProjectRootCanonicalizer({ restrictRoots = false, rootBoundary = null } = {}) {
  return (rootPath) => {
    const canonical = canonicalizeProjectRoot(rootPath);
    if (!canonical) return null;
    if (restrictRoots && (!rootBoundary || !sameOrWithin(rootBoundary, canonical))) {
      const error = new Error('Project root is outside the configured host workspace.');
      error.code = 'invalid_root';
      throw error;
    }
    return canonical;
  };
}

class ApplicationProjectAuthority {
  constructor({ store, projectService, workspacePool, sessionStore, restrictRoots, rootBoundary, fsImpl = fs }) {
    this._store = store;
    this._workspacePool = workspacePool;
    this._sessionStore = sessionStore;
    this._restrictRoots = restrictRoots === true;
    this._rootBoundary = rootBoundary;
    this._fs = fsImpl;
  }

  captureProject(projectId = GENERAL_PROJECT_ID) {
    const id = normalizeProjectId(projectId);
    if (!id) {
      throw projectError(
        PROJECT_ERROR_CODES.INVALID,
        'invalid_project_id',
        'Project identity is invalid.'
      );
    }
    this._requireWritableStore();
    return this._acceptCaptured(this._workspacePool.capture(id));
  }

  // projects.list: the same authority as captureProject for a record taken
  // from one list snapshot, with the filesystem probe done asynchronously.
  async captureProjectRecordAsync(project) {
    const id = normalizeProjectId(project?.id);
    if (!id) {
      throw projectError(PROJECT_ERROR_CODES.INVALID, 'invalid_project_id', 'Project identity is invalid.');
    }
    this._requireWritableStore();
    return this._acceptCaptured(await this._workspacePool.captureRecordAsync(project));
  }

  _requireWritableStore() {
    const status = this._store.getStatus();
    if (status.read_only) {
      throw projectError(
        PROJECT_ERROR_CODES.UNAVAILABLE,
        status.reason || 'project_store_unavailable',
        'Project storage is unavailable.'
      );
    }
  }

  _acceptCaptured(captured) {
    if (!captured.ok) {
      const notFound = captured.reason === 'project_not_found';
      throw projectError(
        notFound ? PROJECT_ERROR_CODES.NOT_FOUND : PROJECT_ERROR_CODES.UNAVAILABLE,
        captured.reason,
        notFound ? 'Project was not found.' : 'Project authority is unavailable.'
      );
    }
    if (this._restrictRoots && captured.authority.root_path
      && (!this._rootBoundary || !sameOrWithin(this._rootBoundary, captured.authority.root_path))) {
      throw projectError(
        PROJECT_ERROR_CODES.UNAVAILABLE,
        'project_root_outside_host_workspace',
        'Project root is outside the configured host workspace.'
      );
    }
    return captured.authority;
  }

  captureSession(sessionId) {
    if (this._sessionStore.hasNewerSchema?.()) {
      throw projectError(PROJECT_ERROR_CODES.UNAVAILABLE, 'session_schema_too_new',
        'Session storage uses an unsupported version.');
    }
    const id = String(sessionId || '').trim();
    const summary = id
      ? (typeof this._sessionStore.peekSessionSummary === 'function'
        ? this._sessionStore.peekSessionSummary(id)
        : this._sessionStore.getSessionSummary(id))
      : null;
    if (!summary) {
      throw projectError(
        PROJECT_ERROR_CODES.NOT_FOUND,
        'session_not_found',
        'Session was not found.'
      );
    }
    if (!normalizeProjectId(summary.project_id)) {
      throw projectError(PROJECT_ERROR_CODES.INVALID, 'invalid_project_id',
        'Project identity is invalid.');
    }
    const primary = this.captureProject(summary.project_id);
    const rawWorktreePath = typeof this._sessionStore.getSessionWorktreePath === 'function'
      ? this._sessionStore.getSessionWorktreePath(id)
      : (typeof this._sessionStore.peekSessionSummary === 'function'
        ? this._sessionStore.peekSessionSummary(id)?.worktree_path
        : summary.worktree_path);
    const worktreePath = typeof rawWorktreePath === 'string' && rawWorktreePath.trim()
      ? rawWorktreePath.trim()
      : null;
    if (!worktreePath) {
      return primary;
    }
    if (this._restrictRoots) {
      throw projectError(
        PROJECT_ERROR_CODES.UNAVAILABLE,
        'worktree_unsupported_in_host_mode',
        'Linked Git worktree bindings are unavailable in hosted mode.'
      );
    }
    if (!primary.root_path) {
      throw projectError(
        PROJECT_ERROR_CODES.UNAVAILABLE,
        'session_worktree_missing',
        'This chat is bound to a Git worktree, but its project has no workspace folder.'
      );
    }
    const verified = verifyLinkedWorktreeSync(primary.root_path, worktreePath, { fsImpl: this._fs });
    if (!verified.ok) {
      throw projectError(
        PROJECT_ERROR_CODES.UNAVAILABLE,
        'session_worktree_missing',
        'This chat is bound to a Git worktree folder that is no longer available.'
      );
    }
    if (verified.isPrimary) {
      return primary;
    }
    return Object.freeze({
      project_id: primary.project_id,
      root_path: verified.worktreeRoot,
      root_id: workspaceRootId(verified.worktreeRoot),
      root_revision: primary.root_revision,
      device_id: verified.device_id,
      inode: verified.inode,
    });
  }

  requireCurrent(authority, { captured = null } = {}) {
    if (captured && authority && typeof authority === 'object' && !Array.isArray(authority)
      && captured.project_id === authority.project_id
      && captured.root_path === authority.root_path
      && captured.root_id === authority.root_id
      && captured.root_revision === authority.root_revision
      && captured.device_id === authority.device_id
      && captured.inode === authority.inode) {
      return authority;
    }
    let current = null;
    try {
      current = this.captureProject(authority?.project_id);
    } catch (_error) {
      // Stale captures have one public failure shape even when their project disappeared.
    }
    if (current && authority && typeof authority === 'object' && !Array.isArray(authority)
      && current.project_id === authority.project_id
      && current.root_path === authority.root_path
      && current.root_id === authority.root_id
      && current.root_revision === authority.root_revision
      && current.device_id === authority.device_id
      && current.inode === authority.inode) {
      return authority;
    }
    if (current && !this._restrictRoots && current.root_path && authority?.root_path
      && authority.root_revision === current.root_revision) {
      const verified = verifyLinkedWorktreeSync(current.root_path, authority.root_path, { fsImpl: this._fs });
      if (verified.ok && !verified.isPrimary
        && workspaceRootId(verified.worktreeRoot) === authority.root_id
        && verified.device_id === authority.device_id
        && verified.inode === authority.inode) {
        return authority;
      }
    }
    throw projectError(
      PROJECT_ERROR_CODES.STALE,
      'project_authority_stale',
      'Project authority is stale.'
    );
  }
}

function initializeApplicationProjects(service, options) {
  const logger = (level, event, details) => service._emitServiceLog(level, event, details);
  const store = new ProjectStore(path.join(options.userDataPath, 'projects.json'), { logger });
  const restrictRoots = options.hostMode === 'server';
  const rootBoundary = restrictRoots && options.projectRootBoundary
    ? canonicalizeProjectRoot(options.projectRootBoundary)
    : null;
  const projectService = new ProjectService({
    store,
    canonicalizeRoot: createProjectRootCanonicalizer({ restrictRoots, rootBoundary }),
  });
  const workspacePool = new ProjectWorkspacePool({ projectService });
  service.projectStore = store;
  // Deletions whose memory archive the sidecar has not confirmed (DPR-008).
  service.projectDeleteJournal = new ProjectDeleteJournal(
    path.join(options.userDataPath, 'project-delete-operations.json'), { logger }
  );
  service.projectService = projectService;
  service.projectWorkspacePool = workspacePool;
  service.projectAuthority = new ApplicationProjectAuthority({
    store,
    projectService,
    workspacePool,
    sessionStore: service.sessionStore,
    restrictRoots,
    rootBoundary,
  });
  service.resolveProjectWorkspaceServices = createProjectWorkspaceServiceResolver(service);
}

module.exports = {
  ApplicationProjectAuthority,
  createProjectRootCanonicalizer,
  initializeApplicationProjects,
};
