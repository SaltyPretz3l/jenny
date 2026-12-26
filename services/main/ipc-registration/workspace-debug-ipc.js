'use strict';
// Row 224 C6 (the workspace IDE toolchains plan, section 7; owner pick
// D18): the IPC between the Workspace's Debug tab and the debug host in the main process
// (services/main/workspace-toolchain-composition.js `dap`, services/workspace-dap-host.js).
//
// Every handler acts on the Workspace's active root, read here; the renderer never sends a
// root. It names the program, its folder and breakpoint files by project-relative path,
// which the host checks by real path. Only the methods registered below exist, and each
// rebuilds its parameters from known fields. The host already reshapes every answer (no
// absolute path, environment name or value, or adapter argument leaves it); this module
// passes on only the fields it names.
//
// A session belongs to the root it was started in. Controls and events reach the renderer
// only while that root is the active one; switching the root stops the session
// (`toolchain.dap.keepRoot`, called from the root runtime).
//
// Events (`workspaceDebug.onEvent`): the host's `state`, `stopped`, `continued`, `output`
// and `ended` events, field by field.
//
// Row 224 C7: `startTarget` takes a run target's id (and, for a launch entry that names
// `${file}`, the open file's project-relative path). Main finds the target in a fresh
// discovery of the active root and maps it to the same start (services/workspace-debug-targets.js);
// the renderer never sends the program, its arguments or its folder for a target.

const { registerIpcInvokeHandlers } = require('../../ipc-contract');
const { rootKey } = require('../../workspace-project-environment');
const { cleanRelativePath, isPlainObject } = require('../../workspace-lsp-mapping');
const { launchForTarget } = require('../../workspace-debug-targets');

const BAD_REQUEST = Object.freeze({ ok: false, code: 'bad_request' });
const NO_ROOT = Object.freeze({ ok: false, code: 'no_root' });
const NO_SESSION = Object.freeze({ ok: false, code: 'no_session' });
const MAX_ARGS = 256;
const MAX_ARG_CHARS = 4096;
const MAX_BREAKPOINTS_PER_FILE = 1000;
const MAX_CONDITION_CHARS = 1000;
const MAX_EXPRESSION_CHARS = 10000;
const MAX_LANGUAGE_ID_CHARS = 64;
const MAX_TARGET_ID_CHARS = 700;
const LANGUAGE_ID_RE = /^[a-z][a-z0-9+#-]*$/u;
const ADAPTER_KINDS = new Set(['python', 'node', 'lldb', 'gdb']);

function languageIdOf(value) {
  return typeof value === 'string' && value.length <= MAX_LANGUAGE_ID_CHARS && LANGUAGE_ID_RE.test(value) ? value : null;
}

function cleanArgs(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_ARGS
    || value.some((arg) => typeof arg !== 'string' || arg.length > MAX_ARG_CHARS || arg.includes('\u0000'))) return null;
  return [...value];
}

/** `[{ line, condition? }]`, rebuilt; null when it is not that. */
function cleanBreakpointList(value) {
  if (!Array.isArray(value) || value.length > MAX_BREAKPOINTS_PER_FILE) return null;
  const list = [];
  for (const item of value) {
    if (!isPlainObject(item) || !Number.isInteger(item.line) || item.line < 1 || item.line > 10_000_000) return null;
    const condition = typeof item.condition === 'string' && item.condition.trim() !== ''
      ? item.condition.slice(0, MAX_CONDITION_CHARS) : '';
    list.push(condition ? { line: item.line, condition } : { line: item.line });
  }
  return list;
}

const optionalInteger = (value) => (value === undefined || value === null ? undefined : (Number.isInteger(value) ? value : null));

/** The host's event, field by field; null for anything else. */
function eventFor(event) {
  switch (event?.type) {
    case 'state':
      return { type: 'state', state: String(event.state || ''), reason: String(event.reason || '') };
    case 'stopped':
      return {
        type: 'stopped', reason: String(event.reason || ''),
        threadId: Number.isInteger(event.threadId) ? event.threadId : null,
        description: String(event.description || ''),
      };
    case 'continued':
      return { type: 'continued' };
    case 'output':
      return { type: 'output', category: String(event.category || 'console'), text: String(event.text || '') };
    case 'ended':
      return { type: 'ended', reason: String(event.reason || ''), code: Number.isInteger(event.code) ? event.code : null };
    default:
      return null;
  }
}

/**
 * @param {object} deps
 * @param {object} deps.toolchain the holder from createWorkspaceToolchain (`dap`, `describeDebugger`, `breakpoints`)
 * @param {() => string} deps.getRoot the Workspace's active root
 * @param {(methodPath: string, payload: object) => void} [deps.sendEvent]
 * @param {string} [deps.platform]
 * @param {(level: string, event: string, fields: object) => void} [deps.logger]
 */
function createWorkspaceDebugHandlers({ toolchain, getRoot, sendEvent = () => {}, platform = process.platform, logger = () => {} }) {
  const { dap } = toolchain;
  const activeRoot = () => String(getRoot() || '');
  const sameRoot = (a, b) => Boolean(a) && rootKey(a, platform) === rootKey(b, platform);
  // The root the current session was started in ('' when none was started from here).
  let sessionRoot = '';
  // The last start's request, for Restart (which reads the kept breakpoints again).
  let lastStart = null;

  const owned = () => Boolean(sessionRoot) && sameRoot(sessionRoot, activeRoot());

  async function describe(payload) {
    const root = activeRoot();
    if (!root) return NO_ROOT;
    // One of: a file's language (which adapter would debug it) or an adapter kind (Settings).
    const languageId = payload?.languageId === undefined ? null : languageIdOf(payload.languageId);
    if (payload?.languageId !== undefined && !languageId) return BAD_REQUEST;
    const kind = payload?.kind === undefined ? null : (ADAPTER_KINDS.has(payload.kind) ? payload.kind : '');
    if (kind === '' || (kind && languageId)) return BAD_REQUEST;
    try {
      const described = await toolchain.describeDebugger(root, kind ? { kind } : languageId);
      const status = dap.status();
      return { ...described, state: owned() ? status.state : 'idle', kind: owned() ? status.kind : null };
    } catch (_error) {
      logger('WARN', 'workspace_debug.describe_failed', {});
      return { ok: false, code: 'unavailable' };
    }
  }

  async function start(payload) {
    if (!isPlainObject(payload)) return BAD_REQUEST;
    const languageId = languageIdOf(payload.languageId);
    const program = cleanRelativePath(payload.path);
    const cwd = payload.cwd === undefined ? undefined : cleanRelativePath(payload.cwd);
    const args = cleanArgs(payload.args);
    if (!languageId || !program || cwd === '' || cwd === null || !args) return BAD_REQUEST;
    const root = activeRoot();
    if (!root) return NO_ROOT;
    const status = dap.status();
    if (status.state !== 'idle') return { ok: false, code: 'busy', state: status.state };
    sessionRoot = root;
    lastStart = payload;
    // The project's kept breakpoints, not the renderer's copy.
    const breakpoints = toolchain.breakpoints.get(root);
    const result = await dap.start({
      root, languageId, program, args, stopOnEntry: payload.stopOnEntry === true, breakpoints,
      ...(cwd ? { cwd } : {}),
    });
    // The Workspace moved to another project while it started (keepRoot found nothing to stop yet): JB-510.
    if (!sameRoot(root, activeRoot())) {
      await dap.keepRoot(activeRoot());
      return NO_ROOT;
    }
    if (!result?.ok && dap.status().state === 'idle') sessionRoot = '';
    return result?.ok
      ? { ok: true, state: String(result.state || '') }
      : { ok: false, code: String(result?.code || 'failed'), hint: result?.hint ? String(result.hint) : null, message: String(result?.message || '') };
  }

  /** Debugs a run target of the active root by id; answers as `start`, plus `envIgnored`. */
  async function startTarget(payload) {
    if (!isPlainObject(payload)) return BAD_REQUEST;
    const { id } = payload;
    const file = payload.file === undefined ? undefined : cleanRelativePath(payload.file);
    if (typeof id !== 'string' || id === '' || id.length > MAX_TARGET_ID_CHARS || file === null) return BAD_REQUEST;
    const root = activeRoot();
    if (!root) return NO_ROOT;
    if (dap.status().state !== 'idle') return { ok: false, code: 'busy', state: dap.status().state };
    let found;
    try {
      found = await toolchain.discoverTargets(root);
    } catch (_error) {
      found = { ok: false, code: 'discover_failed' };
    }
    if (!found?.ok) return { ok: false, code: String(found?.code || 'discover_failed').slice(0, 64) };
    if (!sameRoot(root, activeRoot())) return NO_ROOT;
    const target = (Array.isArray(found.targets) ? found.targets : []).find((item) => item.id === id);
    if (!target) return { ok: false, code: 'unknown_target' };
    const launch = launchForTarget(target, toolchain.expandTarget(root, target, file), { root, platform });
    if (!launch.ok) {
      logger('INFO', 'workspace_debug.target_refused', { code: launch.code });
      return { ok: false, code: launch.code };
    }
    const answer = await start({
      path: launch.program, languageId: launch.languageId, args: launch.args,
      ...(launch.cwd ? { cwd: launch.cwd } : {}),
    });
    return { ...answer, envIgnored: launch.envIgnored === true };
  }

  // A control of the session started from the active root.
  function control(work) {
    return async (payload) => {
      if (payload !== undefined && payload !== null && !isPlainObject(payload)) return BAD_REQUEST;
      if (!owned()) return NO_SESSION;
      return work(payload || {});
    };
  }

  const threadControl = (name) => control((payload) => {
    const threadId = optionalInteger(payload.threadId);
    if (threadId === null) return BAD_REQUEST;
    return dap[name](threadId);
  });

  const handlers = {
    describe,
    start,
    startTarget,
    stop: control(() => dap.stop()),
    restart: control(async () => {
      const last = lastStart;
      const root = activeRoot();
      await dap.stop();
      if (!last) return NO_SESSION;
      if (!sameRoot(root, activeRoot())) return NO_ROOT; // the kept start names the old project's file
      return start(last);
    }),
    continue: threadControl('continue'),
    next: threadControl('next'),
    stepIn: threadControl('stepIn'),
    stepOut: threadControl('stepOut'),
    pause: threadControl('pause'),
    threads: control(() => dap.threads()),
    stackTrace: threadControl('stackTrace'),
    /** The active project's kept breakpoints, `{ path: [{ line, condition? }] }`. */
    breakpoints() {
      const root = activeRoot();
      if (!root) return NO_ROOT;
      return { ok: true, files: toolchain.breakpoints.get(root) };
    },
    /** Keeps one file's breakpoints and, while a session runs, sends them to it. */
    async setBreakpoints(payload) {
      if (!isPlainObject(payload)) return BAD_REQUEST;
      const relative = cleanRelativePath(payload.path);
      const list = cleanBreakpointList(payload.breakpoints);
      if (!relative || !list) return BAD_REQUEST;
      const root = activeRoot();
      if (!root) return NO_ROOT;
      const kept = toolchain.breakpoints.set(root, relative, list);
      if (!kept) return { ok: false, code: 'too_many' };
      const status = dap.status().state;
      if (!owned() || status === 'idle' || status === 'starting' || status === 'stopping') return { ok: true, sent: false, breakpoints: kept.map((item) => ({ ...item, verified: false })) };
      const result = await dap.setBreakpoints(relative, kept);
      return result?.ok ? { ok: true, sent: true, breakpoints: result.breakpoints } : { ok: true, sent: false, code: String(result?.code || 'failed'), breakpoints: kept.map((item) => ({ ...item, verified: false })) };
    },
    scopes: control((payload) => (Number.isInteger(payload.frameId) ? dap.scopes(payload.frameId) : BAD_REQUEST)),
    variables: control((payload) => (Number.isInteger(payload.variablesReference) && payload.variablesReference > 0
      ? dap.variables(payload.variablesReference) : BAD_REQUEST)),
    evaluate: control((payload) => {
      const { expression } = payload;
      const frameId = optionalInteger(payload.frameId);
      if (typeof expression !== 'string' || expression.trim() === '' || expression.length > MAX_EXPRESSION_CHARS || frameId === null) return BAD_REQUEST;
      return dap.evaluate(expression, frameId);
    }),
    status() {
      if (!owned()) return { ok: true, state: 'idle', kind: null };
      const status = dap.status();
      return { ok: true, state: String(status.state || 'idle'), kind: status.kind ? String(status.kind) : null };
    },
  };

  const stopListening = dap.onEvent((event) => {
    try {
      const shaped = eventFor(event);
      if (!shaped) return;
      const forward = owned();
      // The host says `ended` and then `state: idle`; the idle state must still reach the panel (gates sweep 2026-12-08).
      if (shaped.type === 'state' && shaped.state === 'idle') sessionRoot = '';
      if (forward) sendEvent('workspaceDebug.onEvent', shaped);
    } catch (_error) {
      logger('WARN', 'workspace_debug.push_failed', {});
    }
  });

  function dispose() {
    stopListening();
  }

  return Object.freeze({ ...handlers, dispose });
}

const METHODS = Object.freeze([
  'describe', 'start', 'startTarget', 'stop', 'restart', 'continue', 'next', 'stepIn', 'stepOut', 'pause',
  'threads', 'stackTrace', 'breakpoints', 'setBreakpoints', 'scopes', 'variables', 'evaluate', 'status',
]);

/** Registers the `workspaceDebug.*` invoke handlers; returns the handlers (with `dispose`). */
function registerWorkspaceDebugIpc(ipcMain, deps, authorization) {
  const handlers = createWorkspaceDebugHandlers(deps);
  const table = {};
  for (const method of METHODS) table[`workspaceDebug.${method}`] = (_event, payload) => handlers[method](payload);
  registerIpcInvokeHandlers(ipcMain, table, authorization);
  return handlers;
}

module.exports = { METHODS, createWorkspaceDebugHandlers, registerWorkspaceDebugIpc };
