'use strict';

// Row 145 E1: the command family of three of the four execution operations (the fourth, `team.project.execution.set`,
// lives beside `team.project.settings.set` in project-settings.js). It joins the team commands through the collab host's
// family list. The router has already authorized each row (execution.read for every active member, execution.manage
// for the owner alone, project.env.prepare for a project admin); a handler adds no role check of its own.
//
// - `team.execution.status`: a read, answered from memory with no Docker call; the project list only for the owner.
// - `team.execution.set`: the owner's two switches, or `retry` (team-execution-host.js `set`).
// - `team.project.env.prepare`: the coordinator's checks first (host off, prepare off, not ready, project off), then
//   the dependency prepare port (dep-prepare.js); without the port it refuses as unavailable.

const { hostFailure } = require('../../api-contract');

const OPERATIONS = Object.freeze({
  status: 'team.execution.status', set: 'team.execution.set', prepare: 'team.project.env.prepare',
});
const ALL = Object.freeze(Object.values(OPERATIONS));

function createExecutionCommands({ host, depPrepare = () => null } = {}) {
  if (!host || typeof host.view !== 'function' || typeof host.set !== 'function') {
    throw new TypeError('createExecutionCommands requires the execution host.');
  }
  const unavailable = () => hostFailure('unavailable', 'team_execution_unavailable');

  async function prepare(params, actor) {
    const gated = host.prepareGate(params.project_id);
    if (gated?.ok !== true) return gated?.ok === false ? gated : unavailable();
    let port;
    try { port = depPrepare(); } catch { port = null; }
    if (!port || typeof port.start !== 'function') return unavailable();
    try {
      const answer = await port.start(params.project_id, actor);
      return answer && typeof answer === 'object' && typeof answer.ok === 'boolean' ? answer : unavailable();
    } catch {
      return unavailable();
    }
  }

  async function dispatch(command, call) {
    const actor = call?.actor ?? {};
    switch (command?.operation) {
      case OPERATIONS.status: return { ok: true, execution: host.view({ owner: actor.owner === true }) };
      case OPERATIONS.set: return host.set(call.params, actor);
      case OPERATIONS.prepare: return prepare(call.params, actor);
      default: return hostFailure('invalid', 'unsupported_operation');
    }
  }

  return Object.freeze({
    handles: (operation) => ALL.includes(operation),
    isRead: (operation) => operation === OPERATIONS.status,
    dispatch,
  });
}

module.exports = { EXECUTION_OPERATIONS: OPERATIONS, createExecutionCommands };
