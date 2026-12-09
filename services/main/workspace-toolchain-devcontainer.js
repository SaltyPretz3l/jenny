'use strict';
// Row 224 Track D (the workspace IDE toolchains plan, section 8): the
// dev container service as the toolchain holder builds it
// (services/main/workspace-toolchain-composition.js `devcontainer`).
//
// Feature flag `devcontainer` (kill switch `JENNY_ENABLE_DEVCONTAINER=0`), and off wherever
// the holder's `allowed` says no (a hosted or team server never drives Docker for a member).
// The `devcontainer` CLI and Docker are the owner's own, found on PATH and never downloaded.
// The CLI gets the scrubbed base environment: no Jenny variable, no provider key.
//
// Jenny holds one container. `keepRoot` ends it when the Workspace moves to another project
// and `shutdown` ends it when the app closes; both stop only the container Jenny started
// (the helper checks its labels before it stops anything).

const { sanitizeSpawnEnv, JENNY_KEY_RE } = require('../backend/sanitize-spawn-env');
const { createContainerPaths } = require('../workspace-container-paths');
const { createWorkspaceDevcontainer } = require('../workspace-devcontainer');
const { findDevcontainerTools } = require('../workspace-devcontainer-cli');
const { rootKey } = require('../workspace-project-environment');

const NO_STORE = Object.freeze({ trusted: false, reason: 'no_store' });
const TOOLS_CACHE_MS = 5000;
const SHUTDOWN_CLOSE_MS = 8000;

/**
 * @param {object} deps
 * @param {object} deps.client the toolchain client (lazy: the helper starts on first use)
 * @param {() => object|null} deps.getTrust the project trust store, or null without a profile folder
 * @param {object} [deps.baseEnv]
 * @param {string} [deps.platform]
 * @param {() => object} [deps.featureFlags]
 * @param {() => boolean} [deps.allowed]
 * @param {() => string} [deps.userDataDir] names this profile in the container's label
 * @param {(level: string, event: string, fields: object) => void} [deps.logger]
 * @param {Function} [deps.findTools] tests
 * @param {Function} [deps.createService] tests
 * @param {() => number} [deps.now] tests
 */
function createToolchainDevcontainer({
  client, getTrust, baseEnv = process.env, platform = process.platform, featureFlags = () => ({}), allowed = () => true,
  userDataDir = () => '', logger = () => {}, findTools = findDevcontainerTools, createService = createWorkspaceDevcontainer,
  now = () => Date.now(),
}) {
  function enabled() {
    try {
      return allowed() !== false && featureFlags()?.devcontainer !== false;
    } catch (_error) {
      return false;
    }
  }

  // A PATH scan per status refresh is too much: the answer is kept for a few seconds.
  let tools = null;
  let toolsAt = 0;
  function cachedTools() {
    if (!tools || now() - toolsAt > TOOLS_CACHE_MS) {
      tools = findTools({ env: baseEnv, platform });
      toolsAt = now();
    }
    return tools;
  }

  // The service listens for the helper's log events from the start; the holder's client must
  // not be built until something is asked of it, so the subscription waits for the first request.
  const eventListeners = new Set();
  let unsubscribe = null;
  const lazyClient = {
    request(method, params, options) {
      if (!unsubscribe) {
        unsubscribe = client.onEvent((message) => { for (const listener of eventListeners) listener(message); });
      }
      return client.request(method, params, options);
    },
    onEvent(listener) {
      eventListeners.add(listener);
      return () => { eventListeners.delete(listener); };
    },
  };

  const service = createService({
    client: lazyClient,
    trust: {
      check: async (...args) => (await getTrust()?.check(...args)) || NO_STORE,
      confirm: async (...args) => (await getTrust()?.confirm(...args)) || { ok: false, code: 'no_store' },
    },
    findTools: cachedTools,
    getEnv: () => sanitizeSpawnEnv(baseEnv || {}, { extraDeny: [JENNY_KEY_RE] }),
    profileId: String(userDataDir() || 'default'),
    enabled,
    platform,
    log: (level, event, fields) => logger(String(level).toUpperCase(), `workspace_${event}`, fields || {}),
  });

  // The root the one container belongs to, as the Workspace named it.
  let heldRoot = '';
  async function open(root, options) {
    heldRoot = String(root || '');
    const answer = await service.open(root, options);
    // The Workspace moved to another project while it opened (keepRoot found nothing to stop yet).
    if (rootKey(heldRoot, platform) === rootKey(String(root || ''), platform) || !service.current(root)) return answer;
    await service.close(root);
    return { ok: false, code: 'cancelled' };
  }

  /** The Workspace's root is now `root`: a container held for another project is stopped. */
  async function keepRoot(root) {
    if (!heldRoot || rootKey(heldRoot, platform) === rootKey(String(root || ''), platform)) return { ok: true };
    heldRoot = '';
    return service.closeAll();
  }

  async function shutdown() {
    heldRoot = '';
    try {
      await service.closeAll({ timeoutMs: SHUTDOWN_CLOSE_MS });
    } catch (_error) {
      // The app is closing: a container that would not stop is found by its labels next time.
    }
    service.dispose();
    try { unsubscribe?.(); } catch (_error) { /* the helper is already gone */ }
  }

  /**
   * What a host (language servers, the debugger) needs to run a program in the open container:
   * `context` is the resolver's answer for that purpose with `inContainer: true`. Null on this PC.
   * `exec(command, options)` runs one short command inside and answers `{ ok, code, stdout, stderr }`;
   * `wrapSpawn(file, args, options)` is the start of a long-lived one; `paths` maps both ways.
   */
  function toolsFor(context, root) {
    if (context?.location !== 'devcontainer') return null;
    return Object.freeze({
      name: String(context.container?.name || ''),
      env: context.env,
      cwd: context.cwd,
      wrapSpawn: context.wrapSpawn,
      exec: (command, options) => service.exec(root, command, options),
      // The root as the host names it (its documents and programs are under that spelling).
      paths: createContainerPaths({ root, workspaceFolder: context.container?.workspaceFolder, platform }),
    });
  }

  /** `(root) => tools | null` for a host that starts programs of `purpose` (its `getContainer`). */
  const hostTools = (execContext, purpose) => (root) => (service.current(root)
    ? toolsFor(execContext.resolve({ root, purpose, inContainer: true }), root)
    : null);

  /**
   * The carrier for an agent command in the open container (services/backend/command-overlay.js),
   * or null when it runs on this PC: no container is open for `root`, or the owner's setting is
   * off (the resolver then answers `host` for purpose `agent-command`).
   */
  function commandContainer(execContext, root) {
    if (!service.current(root)) return null; // most commands: no resolve at all
    const context = execContext.resolve({ root, purpose: 'agent-command' });
    if (context.location !== 'devcontainer') return null;
    const wrapped = context.wrapSpawn('sh');
    return { program: wrapped.file, args: wrapped.args.slice(0, -1), root: context.cwd, folder: context.container.workspaceFolder };
  }

  return Object.freeze({ ...service, open, enabled, keepRoot, shutdown, toolsFor, hostTools, commandContainer });
}

module.exports = { createToolchainDevcontainer };
