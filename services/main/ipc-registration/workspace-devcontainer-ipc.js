'use strict';
// Row 224 Track D (the workspace IDE toolchains plan, section 8; owner
// pick D19): the IPC between the status bar's location item and the dev container service in
// the main process (services/main/workspace-toolchain-devcontainer.js).
//
// Every handler acts on the Workspace's active root, read here; the renderer never sends a
// root. The only payload fields are `sha256` (the config the trust prompt showed) and
// `rebuild`. The view names what the prompt must list (the config's host command, which
// container commands it has, mounts, run arguments, image, features, variable NAMES) and the
// container's short id, name and folder. No path on this PC, no environment value and no CLI
// argument is in it; an error is a short code.
//
// Events: `workspaceDevcontainer.onChange` carries the active root's view after any state
// change; `workspaceDevcontainer.onLog` carries one line of the CLI's output while the
// active root's container is being made.

const { registerIpcInvokeHandlers } = require('../../ipc-contract');
const { rootKey } = require('../../workspace-project-environment');

const BAD_REQUEST = Object.freeze({ ok: false, code: 'bad_request' });
const NO_ROOT = Object.freeze({ ok: false, code: 'no_root' });
const DISABLED = Object.freeze({ ok: true, enabled: false, available: false, reason: 'disabled', state: 'closed', config: null, trust: { trusted: false, reason: '' }, container: null, lastError: '' });
const SHA256_RE = /^[0-9a-f]{64}$/;
const STATES = new Set(['closed', 'opening', 'open', 'closing', 'failed']);
const MAX_LOG_LINE_CHARS = 2000;

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const strings = (value) => (Array.isArray(value) ? value.filter((item) => typeof item === 'string') : []);
const code = (value, fallback) => (typeof value === 'string' && /^[a-z0-9_]{1,40}$/.test(value) ? value : fallback);

function configView(config) {
  if (!config) return null;
  return {
    path: String(config.path || ''),
    sha256: String(config.sha256 || ''),
    name: String(config.name || ''),
    kind: String(config.kind || 'unknown'),
    image: String(config.image || ''),
    workspaceFolder: String(config.workspaceFolder || ''),
    initializeCommand: String(config.initializeCommand || ''),
    containerCommands: strings(config.containerCommands),
    mounts: strings(config.mounts),
    runArgs: strings(config.runArgs),
    forwardPorts: (Array.isArray(config.forwardPorts) ? config.forwardPorts : []).map((port) => String(port)),
    containerEnvNames: strings(config.containerEnvNames),
    remoteEnvNames: strings(config.remoteEnvNames),
    features: strings(config.features),
    privileged: config.privileged === true,
    capAdd: strings(config.capAdd),
    otherKeys: strings(config.otherKeys),
    truncated: config.truncated === true,
  };
}

function viewOf(answer) {
  if (!answer || answer.ok === false) return { ok: false, code: code(answer?.code, 'unavailable') };
  const container = answer.container
    ? {
      name: String(answer.container.name || ''),
      id: String(answer.container.id || ''),
      workspaceFolder: String(answer.container.workspaceFolder || ''),
      user: String(answer.container.user || ''),
      forwardPorts: (answer.container.forwardPorts || []).map((port) => String(port)),
    }
    : null;
  return {
    ok: true,
    enabled: true,
    available: answer.available === true,
    reason: code(answer.reason, ''),
    state: STATES.has(answer.state) ? answer.state : 'closed',
    config: configView(answer.config),
    trust: { trusted: answer.trust?.trusted === true, reason: code(answer.trust?.reason, '') },
    container,
    lastError: code(answer.lastError, ''),
  };
}

/**
 * @param {object} deps
 * @param {object} deps.toolchain the holder from createWorkspaceToolchain (`devcontainer`)
 * @param {() => string} deps.getRoot the Workspace's active root
 * @param {(methodPath: string, payload: object) => void} [deps.sendEvent]
 * @param {string} [deps.platform]
 * @param {(level: string, event: string, fields: object) => void} [deps.logger]
 */
function createWorkspaceDevcontainerHandlers({ toolchain, getRoot, sendEvent = () => {}, platform = process.platform, logger = () => {} }) {
  const service = toolchain.devcontainer;
  const activeRoot = () => String(getRoot() || '');
  const isActive = (root) => rootKey(String(root || ''), platform) === rootKey(activeRoot(), platform);

  async function view(root) {
    if (!service.enabled()) return DISABLED;
    try {
      return viewOf(await service.describe(root));
    } catch (_error) {
      logger('WARN', 'workspace_devcontainer.view_failed', {});
      return { ok: false, code: 'unavailable' };
    }
  }

  // One action on the active root, answered with its new view; a refusal keeps its code.
  async function act(run) {
    const root = activeRoot();
    if (!root) return NO_ROOT;
    if (!service.enabled()) return { ok: false, code: 'disabled' };
    let result;
    try {
      result = await run(root);
    } catch (_error) {
      result = { ok: false, code: 'unavailable' };
    }
    const next = await view(root);
    return result?.ok === false ? { ...next, ok: false, code: code(result.code, 'failed') } : next;
  }

  const describe = async () => (activeRoot() ? view(activeRoot()) : NO_ROOT);
  const open = async (payload) => {
    if (payload !== undefined && !isPlainObject(payload)) return BAD_REQUEST;
    return act((root) => service.open(root, { rebuild: payload?.rebuild === true }));
  };
  const close = async () => act((root) => service.close(root));
  const cancel = async () => act((root) => service.cancelOpen(root));
  // Confirms only the config the prompt showed: other bytes are refused by the trust store.
  const confirmTrust = async (payload) => {
    if (!isPlainObject(payload) || typeof payload.sha256 !== 'string' || !SHA256_RE.test(payload.sha256)) return BAD_REQUEST;
    return act((root) => service.confirmTrust(root, payload.sha256));
  };
  const log = async () => {
    const root = activeRoot();
    if (!root) return NO_ROOT;
    return { ok: true, lines: service.logLines(root) };
  };

  const stopChange = service.onChange((change) => {
    if (!isActive(change?.root)) return;
    void view(activeRoot()).then((next) => sendEvent('workspaceDevcontainer.onChange', next)).catch(() => {});
  });
  const stopLog = service.onLog((entry) => {
    if (!isActive(entry?.root) || typeof entry.text !== 'string') return;
    try {
      sendEvent('workspaceDevcontainer.onLog', { text: entry.text.slice(0, MAX_LOG_LINE_CHARS) });
    } catch (_error) {
      // A window that is gone must not break the helper's event loop.
    }
  });

  return Object.freeze({ describe, open, close, cancel, confirmTrust, log, dispose() { stopChange(); stopLog(); } });
}

/** Registers the `workspaceDevcontainer.*` invoke handlers; returns the handlers (with `dispose`). */
function registerWorkspaceDevcontainerIpc(ipcMain, deps, authorization) {
  const handlers = createWorkspaceDevcontainerHandlers(deps);
  registerIpcInvokeHandlers(ipcMain, {
    'workspaceDevcontainer.describe': () => handlers.describe(),
    'workspaceDevcontainer.open': (_event, payload) => handlers.open(payload),
    'workspaceDevcontainer.close': () => handlers.close(),
    'workspaceDevcontainer.cancel': () => handlers.cancel(),
    'workspaceDevcontainer.confirmTrust': (_event, payload) => handlers.confirmTrust(payload),
    'workspaceDevcontainer.log': () => handlers.log(),
  }, authorization);
  return handlers;
}

module.exports = { createWorkspaceDevcontainerHandlers, registerWorkspaceDevcontainerIpc };
