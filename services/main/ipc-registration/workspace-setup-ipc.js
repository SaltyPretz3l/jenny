'use strict';
// The IPC behind Settings > "Tools on this PC" (the IDE setup check spec):
// one read-only method, `workspaceSetup.describe`, that answers with every tool the IDE can
// use on this PC (services/workspace-setup-check.js).
//
// The handler reads the Workspace's active root here; the renderer sends only `fresh` (search again now). The check
// runs only when asked (never at startup), starts no process and keeps nothing: two calls for
// the same root at the same moment share one run, and an answer is reused for five seconds. The view re-types every field: a tool the
// check does not know is dropped, and no environment value or CLI argument is in it. With the
// flag `ide_setup_check` off (`JENNY_ENABLE_IDE_SETUP_CHECK=0`) nothing is searched.

const { registerIpcInvokeHandlers } = require('../../ipc-contract');
const { rootKey } = require('../../workspace-project-environment');
const {
  MAX_NAME_CHARS, MAX_WHERE_CHARS, SOURCES, TOOL_IDS, checkSetup, clean, cleanVersion,
} = require('../../workspace-setup-check');

const NO_PROJECT = Object.freeze({ open: false, name: '' });
const DISABLED = Object.freeze({ ok: true, enabled: false, project: NO_PROJECT, tools: Object.freeze([]) });
const UNAVAILABLE = Object.freeze({ ok: false, code: 'unavailable' });
const RECENT_MS = 5000;

const { isRecord: isPlainObject } = require('../../value-utils');

function toolView(tool) {
  return {
    id: tool.id,
    found: tool.found === true,
    where: clean(tool.where, MAX_WHERE_CHARS),
    version: cleanVersion(tool.version),
    source: SOURCES.includes(tool.source) ? tool.source : '',
    needs: tool.needs === 'node' ? 'node' : '',
    uses: tool.uses === true,
  };
}

function viewOf(answer) {
  const seen = new Set();
  const tools = [];
  for (const tool of Array.isArray(answer?.tools) ? answer.tools : []) {
    if (!isPlainObject(tool) || !TOOL_IDS.includes(tool.id) || seen.has(tool.id)) continue;
    seen.add(tool.id);
    tools.push(toolView(tool));
    if (tools.length >= TOOL_IDS.length) break;
  }
  const open = answer?.project?.open === true;
  return { ok: true, enabled: true, project: { open, name: open ? clean(answer.project.name, MAX_NAME_CHARS) : '' }, tools };
}

/**
 * @param {object} deps
 * @param {{ setupContext?: (root: string) => object }} [deps.toolchain] the holder from createWorkspaceToolchain
 * @param {() => string} deps.getRoot the Workspace's active root
 * @param {() => boolean} [deps.isEnabled] the `ide_setup_check` flag
 * @param {string} [deps.platform]
 * @param {(level: string, event: string, fields: object) => void} [deps.logger]
 * @param {Function} [deps.check] tests
 */
function createWorkspaceSetupHandlers({
  toolchain, getRoot, isEnabled = () => true, platform = process.platform, logger = () => {}, check = checkSetup, now = Date.now,
}) {
  const inFlight = new Map();
  // The last answer per root, kept a few seconds: the status bar and Settings ask within moments
  // of each other. "Check again" asks with `fresh` and always searches.
  const recent = new Map();

  function enabled() {
    try {
      return isEnabled() !== false;
    } catch (_error) {
      return false;
    }
  }

  // What the holder knows (the PATH the tools would run with, the owner's own programs); with no
  // project open, this PC's own environment.
  function contextOf(root) {
    let known = null;
    try {
      known = toolchain?.setupContext?.(root) || null;
    } catch (_error) {
      // No holder answer: this PC's environment and no owner programs.
    }
    return {
      env: root && isPlainObject(known?.env) ? known.env : process.env,
      overrides: isPlainObject(known?.overrides) ? known.overrides : {},
      adapterOverrides: isPlainObject(known?.adapterOverrides) ? known.adapterOverrides : {},
      helperAvailable: typeof known?.helperAvailable === 'function' ? known.helperAvailable : () => false,
    };
  }

  // `refresh`: "Check again" searches for every tool again instead of reusing the checker's 60 s answers.
  async function run(root, refresh) {
    try {
      return viewOf(await check({ root, platform, refresh, ...contextOf(root) }));
    } catch (_error) {
      logger('WARN', 'workspace_setup.describe_failed', {});
      return UNAVAILABLE;
    }
  }

  async function describe(payload) {
    if (!enabled()) return DISABLED;
    const root = String(getRoot() || '');
    const key = rootKey(root, platform);
    const kept = recent.get(key);
    if (kept && payload?.fresh !== true && now() - kept.at < RECENT_MS) return kept.answer;
    const fresh = payload?.fresh === true;
    // A "Check again" never joins a run that may still be answered from the checker's memo.
    if (!inFlight.has(key) || (fresh && !inFlight.get(key).fresh)) {
      const pending = run(root, fresh).then((answer) => {
        recent.clear();
        if (answer.ok) recent.set(key, { answer, at: now() });
        return answer;
      }).finally(() => { if (inFlight.get(key)?.pending === pending) inFlight.delete(key); });
      inFlight.set(key, { pending, fresh });
    }
    return inFlight.get(key).pending;
  }

  return Object.freeze({ describe });
}

/** Registers `workspaceSetup.describe`; returns the handlers. */
function registerWorkspaceSetupIpc(ipcMain, deps, authorization) {
  const handlers = createWorkspaceSetupHandlers(deps);
  registerIpcInvokeHandlers(ipcMain, { 'workspaceSetup.describe': (_event, payload) => handlers.describe(payload) }, authorization);
  return handlers;
}

module.exports = { createWorkspaceSetupHandlers, registerWorkspaceSetupIpc };
