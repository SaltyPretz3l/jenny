'use strict';
// Row 224 slice B5 (the workspace IDE toolchains plan, section 6): the
// IPC between the status-bar target picker and the main process.
//
// Every handler acts on the Workspace's active root, read here; the renderer never sends a
// root, a command line, a folder or an environment value. `list` gives the renderer what it
// may show (label, kind, source, the command as written) and never an absolute path, the
// working folder or any environment name or value. `start` takes a target id only: main
// finds the target in the discovery it kept for this root, quotes the argv for the run-task
// shell and starts it through the run-task service in the target's own folder (which that
// service checks again against the root by real path). A `${env:NAME}` in a command stays
// a reference the shell reads when the task runs; its value is put only into another
// variable of the task's environment, never into the line. Log lines carry codes, kinds
// and counts only.

const { registerIpcInvokeHandlers } = require('../../ipc-contract');
const { rootKey } = require('../../workspace-project-environment');
const { quoteArgv, shellLine, substituteEnvRefs, displayLine } = require('../../workspace-target-command');
const { t } = require('../../i18n-main');
const { debugKindOf } = require('../../workspace-debug-targets');

const MAX_SKIPPED = 20;
const MAX_ID_CHARS = 700;
const PREPARE_TIMEOUT_MS = 5000;
// The kind decides the slot: one build and one run may be active together.
const SLOT_OF_KIND = Object.freeze({ build: 'build', configure: 'build', run: 'run', test: 'run' });

// Thunks so each message keeps a literal key the i18n scanner can read.
const MESSAGES = {
  bad_request: () => t('main.workspaceTargets.badRequest', 'That target cannot be started.'),
  no_root: () => t('main.workspaceTargets.noRoot', 'Open a project folder first.'),
  disabled: () => t('main.workspaceTargets.disabled', 'Project targets are switched off.'),
  unknown_target: () => t('main.workspaceTargets.unknown', 'That target is no longer in this project. Pick it again.'),
  target_unusable: () => t('main.workspaceTargets.unusable', 'This target cannot be run as written.'),
  unquotable: () => t('main.workspaceTargets.unquotable', 'This target’s command has characters that cannot be passed safely.'),
};

function refusal(code) {
  const message = MESSAGES[code] ? MESSAGES[code]() : t('main.workspaceTargets.failed', 'The project targets could not be read ({code}).', { code });
  return { ok: false, code, message };
}

// The bounded wait for an advisory step: its answer, or a timeout code.
function withTimeout(promise, ms) {
  let timer = null;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve({ ok: false, code: 'timeout' }), ms); });
  return Promise.race([Promise.resolve(promise).catch(() => ({ ok: false, code: 'failed' })), timeout])
    .finally(() => clearTimeout(timer));
}

/**
 * @param {object} deps
 * @param {object} deps.toolchain the holder from createWorkspaceToolchain
 * @param {() => string} deps.getRoot the Workspace's active root
 * @param {object} deps.runTaskService WorkspaceRunTaskService (startResolved)
 * @param {(level: string, event: string, fields: object) => void} [deps.logger]
 * @param {string} [deps.platform]
 * @param {number} [deps.prepareTimeoutMs] tests
 */
function createWorkspaceTargetsHandlers({
  toolchain, getRoot, runTaskService, logger = () => {}, platform = process.platform, prepareTimeoutMs = PREPARE_TIMEOUT_MS,
}) {
  const activeRoot = () => String(getRoot() || '');
  // The last successful discovery, for one root at a time.
  let kept = null; // { key, root, targets }

  function log(level, event, fields) {
    try { logger(level, event, fields); } catch (_error) { /* a logger never breaks a start */ }
  }

  function keptFor(root) {
    const key = rootKey(root, platform);
    if (kept && kept.key !== key) kept = null;
    return kept;
  }

  async function discover(root) {
    let result;
    try {
      result = await toolchain.discoverTargets(root);
    } catch (_error) {
      result = { ok: false, code: 'discover_failed' };
    }
    if (!result || result.ok !== true) {
      const code = String(result?.code || 'discover_failed').slice(0, 64);
      log('WARN', 'workspace_targets.list_failed', { code });
      return { ok: false, code };
    }
    const targets = Array.isArray(result.targets) ? result.targets : [];
    kept = { key: rootKey(root, platform), root, targets };
    // The caller uses this list, not `kept`: another root's discovery may land meanwhile.
    return { ok: true, result, targets };
  }

  // Whether a target can be started as written, without starting it.
  function runnable(root, target) {
    const expanded = toolchain.expandTarget(root, target);
    if (!expanded) return false;
    return expanded.argv ? quoteArgv(expanded.argv, platform) !== null : true;
  }

  function view(root, target) {
    return {
      id: target.id,
      label: target.label,
      kind: target.kind,
      source: target.source,
      file: target.file,
      display: displayLine(target),
      dependsOn: Array.isArray(target.dependsOn) ? [...target.dependsOn] : [],
      runnable: runnable(root, target),
      // Row 224 C7: whether the debugger can start it (services/workspace-debug-targets.js).
      debuggable: debugKindOf(target).ok,
    };
  }

  async function list() {
    const root = activeRoot();
    if (!root) return { ok: false, code: 'no_root' };
    if (!toolchain.isEnabled()) return { ok: false, code: 'disabled' };
    const found = await discover(root);
    if (!found.ok) return { ok: false, code: found.code };
    const sources = Array.isArray(found.result.sources) ? found.result.sources : [];
    const skippedAll = sources.filter((entry) => entry.status === 'skipped' || entry.status === 'error');
    const skipped = skippedAll.slice(0, MAX_SKIPPED).map((entry) => ({
      source: entry.source, file: entry.file, reason: String(entry.reason || ''), name: String(entry.name || ''),
    }));
    const targets = found.targets.map((target) => view(root, target));
    log('INFO', 'workspace_targets.listed', { count: targets.length, skipped: skippedAll.length });
    return { ok: true, targets, skipped, skippedCount: skippedAll.length, truncated: found.result.truncated === true };
  }

  async function prepare(root, target) {
    const result = await withTimeout(toolchain.prepareConfigure(root, target), prepareTimeoutMs);
    log('INFO', 'workspace_targets.prepare_configure', { code: result?.ok === true ? 'ok' : String(result?.code || 'failed').slice(0, 64) });
  }

  async function start(payload) {
    const id = payload && typeof payload === 'object' ? payload.id : undefined;
    if (typeof id !== 'string' || id === '' || id.length > MAX_ID_CHARS) return refusal('bad_request');
    const root = activeRoot();
    if (!root) return refusal('no_root');
    if (!toolchain.isEnabled()) return refusal('disabled');
    let targets = keptFor(root)?.targets;
    if (!targets) {
      const found = await discover(root);
      if (!found.ok) return refusal(found.code);
      targets = found.targets;
    }
    const target = targets.find((item) => item.id === id);
    if (!target) {
      log('INFO', 'workspace_targets.start_refused', { code: 'unknown_target' });
      return refusal('unknown_target');
    }
    const named = { id: target.id, label: target.label, kind: target.kind, display: displayLine(target) };
    const slot = SLOT_OF_KIND[target.kind] || 'run';
    const expanded = toolchain.expandTarget(root, target);
    if (!expanded) {
      log('INFO', 'workspace_targets.start_refused', { code: 'target_unusable', kind: target.kind });
      return { ...refusal('target_unusable'), ...named };
    }
    let command;
    if (expanded.argv) {
      command = quoteArgv(expanded.argv, platform);
      if (command === null) {
        log('INFO', 'workspace_targets.start_refused', { code: 'unquotable', kind: target.kind });
        return { ...refusal('unquotable'), ...named };
      }
    } else {
      command = shellLine(expanded.command, platform);
    }
    // A value only ever goes into the task's environment, never into its command line.
    const own = Object.entries(expanded.env || {});
    const env = own.length ? toolchain.execContext.resolve({ root, purpose: 'run-task' }).env || {} : {};
    const extraEnv = Object.fromEntries(own.map(([name, value]) => [name, substituteEnvRefs(value, env, platform)]));
    if (target.kind === 'configure' && target.source === 'cmake-presets') {
      await prepare(root, target);
      extraEnv.CMAKE_EXPORT_COMPILE_COMMANDS = 'ON';
    }
    const result = await runTaskService.startResolved({ command, label: target.label, slot, cwd: expanded.cwd, extraEnv });
    log('INFO', 'workspace_targets.started', { kind: target.kind, slot, ok: result?.ok === true });
    const answer = { ...(result || { ok: false }), ...named };
    if (target.problemMatcher) answer.problemMatcher = target.problemMatcher;
    return answer;
  }

  return Object.freeze({ list, start });
}

/** Registers the `workspaceTargets.*` invoke handlers; returns the handlers. */
function registerWorkspaceTargetsIpc(ipcMain, deps, authorization) {
  const handlers = createWorkspaceTargetsHandlers(deps);
  registerIpcInvokeHandlers(ipcMain, {
    'workspaceTargets.list': () => handlers.list(),
    'workspaceTargets.start': (_event, payload) => handlers.start(payload),
  }, authorization);
  return handlers;
}

module.exports = { createWorkspaceTargetsHandlers, registerWorkspaceTargetsIpc };
