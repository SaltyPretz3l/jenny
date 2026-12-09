'use strict';
// Row 224 Track A, slice A4 (the workspace IDE toolchains plan,
// section 5): the IPC between the status-bar environment item and the main-process
// toolchain holder (services/main/workspace-toolchain-composition.js).
//
// Every handler acts on the Workspace's active root, read here from the main process's
// own state; the renderer never sends a root path. Every payload is checked before it
// is used, and a bad one answers `{ ok: false, code: 'bad_request' }`. The renderer is
// given variable NAMES only (`ownerView`): a value never leaves the toolchain holder, and
// no error text or file content is passed on, only short codes.
//
// A file the owner picks is checked here before it is stored: it must be a plain file
// whose real path stays inside the root (a link out of the root is refused). The trust
// store checks the same again when it hashes a setup script.

const fs = require('node:fs');
const path = require('node:path');

const { registerIpcInvokeHandlers } = require('../../ipc-contract');
const { SHELLS, normalizeEnvironment, normalizeRelativePath } = require('../../workspace-project-trust');
const { rootKey } = require('../../workspace-project-environment');

const BAD_REQUEST = Object.freeze({ ok: false, code: 'bad_request' });
const NO_ROOT = Object.freeze({ ok: false, code: 'no_root' });
const MAX_CANDIDATES = 50;
const MAX_NAME_CHARS = 200;
const KINDS = Object.freeze(['none', 'dotenv', 'script']);
const SHA256_RE = /^[0-9a-f]{64}$/;
// Folders a person keeps an environment file or setup script in, root first.
const CANDIDATE_DIRS = Object.freeze(['', 'scripts', 'tools', '.venv/Scripts', '.venv/bin']);
const DOTENV_RE = /^\.env(\.[^\\/]+)?$/;
const SCRIPT_RE = /\.(ps1|bat|cmd|sh)$/i;

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
// eslint-disable-next-line no-control-regex
const hasControl = (text) => /[\u0000-\u001f]/.test(text);

// The shape of a `set` payload; what the setting means is the trust store's to decide.
function readSetRequest(payload) {
  if (!isPlainObject(payload) || !KINDS.includes(payload.kind)) return null;
  if (payload.kind === 'none') return { kind: 'none' };
  if (typeof payload.path !== 'string' || payload.path === '' || payload.path.length > 1024) return null;
  const request = { kind: payload.kind, path: payload.path };
  if (payload.shell !== undefined && (typeof payload.shell !== 'string' || !SHELLS.includes(payload.shell))) return null;
  if (payload.args !== undefined) {
    const { args } = payload;
    if (!Array.isArray(args) || args.length > 16) return null;
    if (args.some((arg) => typeof arg !== 'string' || arg.length > 256 || hasControl(arg))) return null;
  }
  if (payload.kind === 'script') {
    if (payload.shell !== undefined) request.shell = payload.shell;
    if (payload.args !== undefined) request.args = payload.args;
  }
  return request;
}

function isWithin(base, target, platform) {
  const impl = platform === 'win32' ? path.win32 : path.posix;
  const relative = impl.relative(base, target);
  const leaves = relative === '..' || relative.startsWith(`..${impl.sep}`);
  return relative === '' || (!leaves && !impl.isAbsolute(relative));
}

/**
 * @param {object} deps
 * @param {object} deps.toolchain the holder from createWorkspaceToolchain
 * @param {() => string} deps.getRoot the Workspace's active root
 * @param {(methodPath: string, payload: object) => void} [deps.sendEvent] pushes to the renderer
 * @param {object} [deps.fsImpl] node:fs (tests)
 * @param {string} [deps.platform]
 * @param {(level: string, event: string, fields: object) => void} [deps.logger]
 */
function createWorkspaceEnvironmentHandlers({
  toolchain, getRoot, sendEvent = () => {}, fsImpl = fs, platform = process.platform, logger = () => {},
}) {
  const activeRoot = () => String(getRoot() || '');

  // `true` when the file is a plain file inside the root once links are resolved, else the refusal code.
  async function containedFile(root, relative) {
    let realRoot;
    let realFile;
    try {
      realRoot = await fsImpl.promises.realpath(root);
      realFile = await fsImpl.promises.realpath(path.resolve(realRoot, relative));
    } catch (error) {
      return error?.code === 'ENOENT' ? 'not_found' : 'unreadable';
    }
    if (!isWithin(realRoot, realFile, platform)) return 'outside_root';
    try {
      return (await fsImpl.promises.stat(realFile)).isFile() ? true : 'not_a_file';
    } catch (_error) {
      return 'unreadable';
    }
  }

  // Files a person would pick, as root-relative paths: never followed out of the root.
  async function listCandidates(root) {
    let realRoot;
    try {
      realRoot = await fsImpl.promises.realpath(root);
    } catch (_error) {
      return [];
    }
    const dotenv = [];
    const scripts = [];
    for (const folder of CANDIDATE_DIRS) {
      let entries;
      try {
        const real = await fsImpl.promises.realpath(path.join(realRoot, ...folder.split('/').filter(Boolean)));
        if (!isWithin(realRoot, real, platform)) continue;
        entries = await fsImpl.promises.readdir(real, { withFileTypes: true });
      } catch (_error) {
        continue;
      }
      for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
        // A link is neither a file nor a folder to Dirent: skipped, so none can lead out.
        if (!entry.isFile() || entry.name.length > MAX_NAME_CHARS) continue;
        const relative = normalizeRelativePath(folder ? `${folder}/${entry.name}` : entry.name);
        if (!relative) continue;
        if (folder === '' && DOTENV_RE.test(entry.name)) dotenv.push({ path: relative, kind: 'dotenv' });
        else if (SCRIPT_RE.test(entry.name)) scripts.push({ path: relative, kind: 'script' });
      }
    }
    // `.env` itself first, then the other `.env.*` files, then scripts.
    dotenv.sort((a, b) => (a.path === '.env' ? -1 : b.path === '.env' ? 1 : 0));
    return [...dotenv, ...scripts].slice(0, MAX_CANDIDATES);
  }

  async function view(root) {
    try {
      return await toolchain.ownerView(root);
    } catch (_error) {
      logger('WARN', 'workspace_environment.view_failed', {});
      return { ok: false, code: 'unavailable' };
    }
  }

  async function describe() {
    const root = activeRoot();
    return root ? view(root) : NO_ROOT;
  }

  async function set(payload) {
    const request = readSetRequest(payload);
    if (!request) return BAD_REQUEST;
    const root = activeRoot();
    if (!root) return NO_ROOT;
    const normalized = normalizeEnvironment(request);
    if (!normalized.ok) return { ok: false, code: normalized.code };
    if (normalized.value.kind !== 'none') {
      const contained = await containedFile(root, normalized.value.path);
      if (contained !== true) return { ok: false, code: contained };
    }
    const result = await toolchain.setEnvironment(root, normalized.value);
    return result?.ok ? view(root) : { ok: false, code: String(result?.code || 'failed') };
  }

  // Confirms only the bytes the prompt showed: a file that changed since is refused, and nothing is captured.
  async function confirmScript(payload) {
    if (!isPlainObject(payload) || typeof payload.sha256 !== 'string' || !SHA256_RE.test(payload.sha256)) {
      return BAD_REQUEST;
    }
    const root = activeRoot();
    if (!root) return NO_ROOT;
    const check = await toolchain.checkSetupScript(root);
    if (typeof check?.sha256 !== 'string') return { ok: false, code: String(check?.reason || 'unreadable') };
    // The whole hash the prompt was drawn from, never a prefix, and that same hash is what is confirmed.
    if (check.sha256 !== payload.sha256) return { ok: false, code: 'changed' };
    const result = await toolchain.confirmSetupScript(root, payload.sha256);
    if (!result?.ok) return { ok: false, code: result?.code === 'hash_mismatch' ? 'changed' : String(result?.code || 'failed') };
    return view(root);
  }

  async function recapture() {
    const root = activeRoot();
    if (!root) return NO_ROOT;
    await toolchain.refresh(root);
    return view(root);
  }

  async function turnOff() {
    const root = activeRoot();
    if (!root) return NO_ROOT;
    const result = await toolchain.setEnvironment(root, { kind: 'none' });
    return result?.ok ? view(root) : { ok: false, code: String(result?.code || 'failed') };
  }

  async function candidates() {
    const root = activeRoot();
    if (!root) return NO_ROOT;
    return { ok: true, files: await listCandidates(root) };
  }

  // Pushes the new description when the change is the active root's. Changes that arrive
  // while one description is being built fold into one more push.
  let pushing = false;
  let again = false;
  async function push() {
    if (pushing) {
      again = true;
      return;
    }
    pushing = true;
    try {
      do {
        again = false;
        const root = activeRoot();
        if (root) sendEvent('workspaceEnvironment.onChange', await view(root));
      } while (again);
    } catch (_error) {
      // A window that is gone must not turn a capture into an unhandled rejection.
      logger('WARN', 'workspace_environment.push_failed', {});
    } finally {
      pushing = false;
    }
  }

  const stopListening = typeof toolchain.onChange === 'function'
    ? toolchain.onChange((root) => {
      if (rootKey(root, platform) === rootKey(activeRoot(), platform)) void push();
    })
    : () => {};

  return Object.freeze({ describe, set, confirmScript, recapture, turnOff, candidates, dispose: stopListening });
}

/** Registers the `workspaceEnvironment.*` invoke handlers; returns the handlers (with `dispose`). */
function registerWorkspaceEnvironmentIpc(ipcMain, deps, authorization) {
  const handlers = createWorkspaceEnvironmentHandlers(deps);
  registerIpcInvokeHandlers(ipcMain, {
    'workspaceEnvironment.describe': () => handlers.describe(),
    'workspaceEnvironment.set': (_event, payload) => handlers.set(payload),
    'workspaceEnvironment.confirmScript': (_event, payload) => handlers.confirmScript(payload),
    'workspaceEnvironment.recapture': () => handlers.recapture(),
    'workspaceEnvironment.turnOff': () => handlers.turnOff(),
    'workspaceEnvironment.candidates': () => handlers.candidates(),
  }, authorization);
  return handlers;
}

module.exports = { createWorkspaceEnvironmentHandlers, registerWorkspaceEnvironmentIpc };
