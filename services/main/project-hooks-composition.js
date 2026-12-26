'use strict';
// Row 244: the one holder for project hooks in the desktop app. It joins the definitions and
// trust (`workspace-project-hooks.js`) with the process runner (`workspace-hook-runner.js`)
// and answers whether hooks are on at all: feature flag `project_hooks` (kill switch
// `JENNY_ENABLE_PROJECT_HOOKS=0`), and never on a hosted or team server.

const { createHookRunner } = require('../workspace-hook-runner');
const { rootKey } = require('../workspace-project-environment');
const { createProjectHooks } = require('../workspace-project-hooks');

const MAX_LAST_RUNS = 500;

/**
 * @param {object} deps
 * @param {{ execContext: object, projectTrust: () => object|null }} deps.toolchain the holder from createWorkspaceToolchain
 * @param {() => boolean} deps.isEnabled
 * @param {(level: string, event: string, fields: object) => void} [deps.logger]
 */
function createProjectHooksHost({ toolchain, isEnabled, logger = () => {}, now = Date.now }) {
  const hooks = createProjectHooks({ getTrust: toolchain.projectTrust, logger });
  const runner = createHookRunner({ resolveContext: toolchain.execContext.resolve, logger });

  // The last run of each hook since Jenny started, for Settings: a result code and times, never output.
  const lastRuns = new Map();
  const runKey = (root, id) => `${rootKey(root)}\n${id}`;

  /** Runs one event's trusted hooks; every caller comes through here so Settings can say how each went. */
  async function runHooks(request) {
    const outcome = await runner.runHooks(request);
    for (const run of outcome.runs) {
      const key = runKey(request.root, run.id);
      lastRuns.delete(key);
      lastRuns.set(key, { at: now(), duration_ms: run.durationMs, result: run.kind, code: run.code });
      if (lastRuns.size > MAX_LAST_RUNS) lastRuns.delete(lastRuns.keys().next().value);
    }
    return outcome;
  }

  function enabled() {
    try {
      return isEnabled() === true;
    } catch (_error) {
      return false;
    }
  }

  return Object.freeze({
    isEnabled: enabled, hooks, runHooks, lastRun: (root, id) => lastRuns.get(runKey(root, id)) || null, dispose: () => runner.close(),
  });
}

module.exports = { createProjectHooksHost };
