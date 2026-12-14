'use strict';

// Row 145 E1: builds the team host's execution pieces for team-main.js, so that file grows by a few lines only: the
// coordinator (team-execution-host.js), the dependency prepare (dep-prepare.js) and the command family
// (execution-commands.js). The collab host is read lazily (it is built after this and takes the result as a port):
// the project settings answer each project's modes, the backend's project service its names.
//
// - The owner's switch change is written to the team-wide audit (`execution_changed`, chatAuditWriter); a dependency
//   prepare's start and finish go to the project audit (`env_prepare_*`, the approvals' `append`).
// - The status event goes to every active member, ephemeral, bucketless (as `team_renamed` does).
// - The dependency prepare reads the coordinator's live launcher and image (null unless ready), the project folder's
//   real path (the folders service's `locate`) and the coordinator's own checks as its gate.

const { chatAuditWriter } = require('../../../services/host/team-chat-host');
const { createDepPrepare } = require('./dep-prepare');
const { createExecutionCommands } = require('./execution-commands');
const { createTeamExecutionHost, depsIdOf } = require('./team-execution-host');

const attempt = (read, fallback = null) => { try { return read(); } catch { return fallback; } };

/**
 * config: the host config (userDataPath, team.projectsRoot, team.execution). store: the member store. publish: the
 * host's event publish. collab(): the collab host (executionOf, projectNames, announceSettings). locate(projectId):
 * the folders service's `{ ok, path }`. projectAudit(entry): the project audit (team-approvals.js `append`).
 * options: test seams passed to the coordinator (isContainer, launcherFactory, buildContext, sourceRoot) and
 * `depBuilder` for the dependency prepare.
 */
function createExecutionWiring({
  config, store, publish, logger = null, clock = Date.now, collab = () => null, locate = () => null,
  projectAudit = () => ({ ok: false }), options = {},
}) {
  const { depBuilder, ...hostOptions } = options;
  let dep = null;
  const host = createTeamExecutionHost({
    profileDir: config.userDataPath, projectsRoot: config.team?.projectsRoot ?? null, seed: config.team?.execution,
    // Live projects from the member store (a store that cannot be read lists none, so no volume is removed).
    projects: () => {
      const rows = store.snapshot()?.projects;
      if (!Array.isArray(rows)) return null;
      const names = attempt(() => collab()?.projectNames?.(), null) ?? new Map();
      return rows.filter((row) => row?.state === 'active')
        .map((row) => ({ project_id: row.project_id, name: names.get(row.project_id) ?? null }));
    },
    settingsOf: (projectId) => collab()?.executionOf?.(projectId) ?? { ok: false },
    depsOf: (projectId) => dep?.stateOf(projectId) ?? null,
    depPrepare: () => dep,
    publish, audit: chatAuditWriter(store), audience: () => new Set(store.directory.activeMemberIds()),
    logger, clock, ...hostOptions,
  });
  dep = createDepPrepare({
    profileDir: config.userDataPath, launcher: () => host.launcher(), imageId: () => host.imageId(),
    locate: (projectId) => {
      const found = attempt(() => locate(projectId));
      return found?.ok === true && typeof found.path === 'string' ? found.path : null;
    },
    gate: (projectId) => host.prepareGate(projectId), audit: (entry) => projectAudit(entry),
    announce: (projectId) => collab()?.announceSettings?.(projectId), depsIdOf, clock, logger,
    ...(depBuilder ? { builder: depBuilder } : {}),
  });
  const commands = createExecutionCommands({ host, depPrepare: () => dep });

  return Object.freeze({
    host, commands,
    enabled: () => host.enabled(),
    noteProjectMode: (projectId, mode) => host.noteProjectMode(projectId, mode),
    depsOf: (projectId) => dep.stateOf(projectId),
    removeProject: (projectId) => host.removeProject(projectId),
    start: () => host.start(),
    dispose: () => host.dispose(),
  });
}

module.exports = { createExecutionWiring };
