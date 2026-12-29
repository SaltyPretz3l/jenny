'use strict';
// Row 224 Track A, slice A3 (the workspace IDE toolchains plan,
// section 5): the production holder for the Workspace execution context.
//
// It joins the trust store (what the owner chose and confirmed), the jenny-toolchain client
// (the Rust helper), the in-memory project environment and the resolver every Workspace
// spawner asks. Everything is lazy: the trust file is read on the first refresh and the helper
// starts on its first request. Feature flag `project_env` (kill switch
// `JENNY_ENABLE_PROJECT_ENV=0`): off, every spawn gets the base environment and nothing is captured.
//
// Row 224 slice A4 adds a state per root, a change callback and `ownerView(root)`, the one
// description the renderer may be given: variable NAMES only, a value never leaves this holder.
//
// Row 224 slice C1 adds `lsp`, the language-server host. Feature flag `ide_lsp` (kill switch
// `JENNY_ENABLE_IDE_LSP=0`); also off wherever `lspAllowed` says so (a hosted or team server).
// A server starts only after the owner confirmed the project's tooling (`confirmProjectTooling`).
//
// Row 224 slices C2 and C3 add what the editor needs from it: the owner's own server
// programs (`languageServerOverrides`), `forgetProjectTooling`, `describeServers` (labels
// only, never a path) and the editor's answer to a server's edit (`setApplyEditHandler`).
//
// Row 224 C5 adds `dap`, the debug host: one session at a time, its adapter found on the
// machine and never downloaded (D6), started only after the same project-tooling grant. Flag
// `ide_debug` (`JENNY_ENABLE_IDE_DEBUG=0`). C6 adds `describeDebugger` and `breakpoints`.
//
// Row 224 Track D adds `devcontainer` (workspace-toolchain-devcontainer.js): while the
// project's container is open the resolver answers `devcontainer` for the owner's spawns, and
// language servers and debug adapters start inside it (`hostTools`).
//
// The trust store is reached only through this holder: a change to the setting or to a
// confirmation is followed by a capture, so a changed or revoked script stops being served at once.

const path = require('node:path');

const { launchArguments, resolveAdapterForLanguage, resolveDebugAdapter } = require('../workspace-dap-adapters');
const { createBreakpointStore } = require('../workspace-debug-breakpoints');
const { createDapHost } = require('../workspace-dap-host');
const { createDebugReader } = require('../workspace-debug-reader');
const { createNodeInspectorAdapter } = require('../workspace-dap-node');
const { createExecContextResolver, filterOverlay } = require('../workspace-exec-context');
const { createLspHost } = require('../workspace-lsp-host');
const { createLspAgent } = require('../workspace-lsp-agent');
const { LANGUAGES, resolveLanguageServer } = require('../workspace-lsp-servers');
const { createProjectEnvironment, rootKey } = require('../workspace-project-environment');
const { createProjectTrustStore } = require('../workspace-project-trust');
const { createToolchainClient, resolveToolchainBinary } = require('../workspace-toolchain-client');
const { createToolchainDevcontainer } = require('./workspace-toolchain-devcontainer');
const { createWorkspaceTargets } = require('../workspace-targets');

const TRUST_FILE = 'workspace-project-trust.json';
const BREAKPOINTS_FILE = 'workspace-breakpoints.json';
const NO_STORE = Object.freeze({ ok: false, code: 'no_store' });
const MAX_SLOTS = 64;
const MAX_WARNING_CODES = 8;
// Why a setup script cannot be shown or confirmed at all (the file, not the owner's say-so).
const FILE_PROBLEMS = new Set(['not_found', 'unreadable', 'outside_root', 'not_a_file', 'too_large', 'no_subject', 'no_root']);

/**
 * @param {object} deps
 * @param {() => string} deps.userDataDir Jenny's profile folder (read when the trust store is first needed)
 * @param {() => object} [deps.featureFlags]
 * @param {(level: string, event: string, fields: object) => void} [deps.logger]
 * @param {object} [deps.baseEnv]
 * @param {string} [deps.platform]
 * @param {Function} [deps.createClient] tests
 * @param {Function} [deps.resolveBinary] tests
 * @param {object} [deps.trustStore] tests
 * @param {() => boolean} [deps.lspAllowed] false where no language server may run (hosted, team)
 * @param {Function} [deps.resolveServer] tests
 * @param {() => object} [deps.languageServerOverrides] `{ language: { program } }` the owner set
 * @param {() => object} [deps.debugAdapterOverrides] `{ kind: { program } }` the owner set
 * @param {Function} [deps.resolveAdapter] tests
 * @param {Function} [deps.createNodeAdapter] tests
 * @param {() => boolean} [deps.agentInDevcontainer] the owner's setting: agent commands run in the open container
 * @param {Function} [deps.findDevcontainerTools] tests
 */
function createWorkspaceToolchain({
  userDataDir = () => '',
  featureFlags = () => ({}),
  logger = () => {},
  baseEnv = process.env,
  platform = process.platform,
  createClient = createToolchainClient,
  resolveBinary = resolveToolchainBinary,
  trustStore = null,
  lspAllowed = () => true,
  resolveServer = resolveLanguageServer,
  languageServerOverrides = () => ({}),
  debugAdapterOverrides = () => ({}),
  resolveAdapter = resolveAdapterForLanguage,
  createNodeAdapter = createNodeInspectorAdapter,
  agentInDevcontainer = () => false,
  findDevcontainerTools,
} = {}) {
  let client = null;
  let trust = trustStore;
  let disposed = false;
  // Per root: captures in flight, the last failure, and whether a confirmed script changed
  // (the trust store forgets the confirmation the first time it sees the new bytes, so the
  // "confirm again" wording is kept here).
  const slots = new Map();
  const listeners = new Set();

  function isEnabled() {
    try {
      return featureFlags()?.project_env !== false;
    } catch (_error) {
      return true;
    }
  }

  // Null while Jenny has no profile folder to keep the record in: then nothing is set
  // and nothing is trusted.
  function getTrust() {
    if (trust) return trust;
    const folder = String(userDataDir() || '');
    if (!folder) return null;
    trust = createProjectTrustStore({ filePath: path.join(folder, TRUST_FILE), logger, platform });
    return trust;
  }

  // The helper starts on its first request, not when this holder is built.
  function liveClient() {
    if (!client) client = createClient({ binaryPath: resolveBinary(), baseEnv, logger });
    return client;
  }
  const lazyClient = {
    request(method, params, options) {
      if (disposed) return Promise.reject(Object.assign(new Error('helper_stopped'), { code: 'helper_stopped' }));
      return liveClient().request(method, params, options);
    },
    onEvent: (listener) => liveClient().onEvent(listener),
    onExit: (listener) => liveClient().onExit(listener),
    hold: () => liveClient().hold(),
  };

  const environment = createProjectEnvironment({
    client: lazyClient,
    getSetting: (root) => getTrust()?.getEnvironment(root) || { kind: 'none' },
    checkTrust: async (root) => (await getTrust()?.check(root, 'setup_script')) || { trusted: false, reason: 'no_store' },
    baseEnv,
    platform,
    logger,
  });

  const devcontainer = createToolchainDevcontainer({
    client: lazyClient, getTrust, baseEnv, platform, featureFlags, allowed: lspAllowed, userDataDir, logger, findTools: findDevcontainerTools,
  });
  const execContext = createExecContextResolver({
    baseEnv, platform, getOverlay: (root) => (isEnabled() ? environment.getOverlay(root) : null),
    getContainer: devcontainer.current, agentInContainer: agentInDevcontainer,
  });

  function slotOf(root) {
    const key = rootKey(root, platform);
    let slot = slots.get(key);
    if (!slot) {
      if (slots.size >= MAX_SLOTS) {
        for (const [oldKey, old] of slots) {
          if (old.loading === 0) { slots.delete(oldKey); break; }
        }
      }
      slot = { loading: 0, last: null, changed: false };
      slots.set(key, slot);
    }
    return slot;
  }

  // Tells listeners that this root's description changed. A listener's failure stays its own.
  function notify(root) {
    for (const listener of [...listeners]) {
      try {
        listener(root);
      } catch (_error) {
        // a broken listener never blocks a capture
      }
    }
  }

  /** Captures the root's environment again; never throws. */
  async function refresh(root) {
    if (disposed) return { ok: false, code: 'disposed' };
    if (!isEnabled()) {
      environment.clear();
      return { ok: false, code: 'disabled' };
    }
    const slot = slotOf(root);
    slot.loading += 1;
    notify(root);
    let result;
    try {
      result = await environment.refresh(root);
    } finally {
      slot.loading -= 1;
    }
    // A newer capture owns the outcome: this one's answer was dropped.
    if (result.code !== 'superseded') {
      slot.last = result.ok ? null : { code: String(result.code || 'capture_failed'), reason: String(result.reason || '') };
      if (result.reason === 'hash_changed') slot.changed = true;
    }
    notify(root);
    return result;
  }

  // Applies one change to the trust store, then captures again so the change is what
  // new spawns see. The change's own answer is returned.
  async function change(root, apply) {
    const store = getTrust();
    if (!store) return NO_STORE;
    const result = await apply(store);
    if (result?.ok) {
      slotOf(root).changed = false;
      environment.forget(root);
      notify(root);
      await refresh(root);
    }
    return result;
  }

  /** Sets which file gives the project its environment. */
  const setEnvironment = (root, setting) => change(root, (store) => store.setEnvironment(root, setting));
  /** Records that the owner confirmed the setup script with the hash they were shown. */
  const confirmSetupScript = (root, sha256) => change(root, (store) => store.confirm(root, 'setup_script', { sha256 }));
  /** Forgets every confirmation for the project. */
  // Also ends the project's language servers: their grant is one of those forgotten.
  const forgetTrust = async (root) => {
    const result = await change(root, (store) => store.forgetTrust(root));
    if (result?.ok) await Promise.all([lsp.closeRoot(root), dap.stopRoot(root)]);
    return result;
  };

  /** Whether the setup script is trusted now, with the hash a prompt would show. */
  async function checkSetupScript(root) {
    return (await getTrust()?.check(root, 'setup_script')) || { trusted: false, reason: 'no_store' };
  }

  // What an agent command gets from this project's environment, `{ env, unset }` (the purpose
  // filter already dropped credential-shaped and code-steering names), or `{ container }` when
  // the owner's setting sends it into the open dev container.
  function commandOverlay(root) {
    const container = disposed ? null : devcontainer.commandContainer(execContext, root);
    if (container) return { container };
    // Most projects have no environment: answer before the resolver copies the host's.
    if (disposed || !isEnabled() || !environment.getOverlay(root)) return null;
    const context = execContext.resolve({ root, purpose: 'agent-command' });
    return { env: context.overlayVars, unset: context.removedNames };
  }

  // What the Docker command sandbox gets: the project's `.env` variables only (owner
  // decision D3), never a captured shell environment, under the agent-command name rules.
  function sandboxEnv(root) {
    if (disposed || !isEnabled() || !environment.getOverlay(root)) return null;
    return execContext.resolve({ root, purpose: 'sandbox-command' }).overlayVars;
  }

  // Row 224 C1: language servers, one per (project, language), inside the helper.
  function lspEnabled() {
    try {
      return !disposed && lspAllowed() !== false && featureFlags()?.ide_lsp !== false;
    } catch (_error) {
      return false;
    }
  }
  function overrides() {
    try {
      return languageServerOverrides() || {};
    } catch (_error) {
      return {};
    }
  }
  // The editor's answer to a server's `workspace/applyEdit`, set by the IPC that shows it.
  let applyEditHandler = null;
  const checkProjectTooling = async (root) => (await getTrust()?.check(root, 'project_tooling')) || { trusted: false, reason: 'no_store' };
  const lsp = createLspHost({
    client: lazyClient,
    resolveServer: (query) => resolveServer({ ...query, platform, overrides: overrides() }),
    onApplyEdit: (root, language, params) => (applyEditHandler
      ? applyEditHandler(root, language, params)
      : { applied: false, failureReason: 'Edits are applied from the editor.' }),
    checkTrust: checkProjectTooling,
    getEnv: (root) => execContext.resolve({ root, purpose: 'language-server' }).env,
    getContainer: devcontainer.hostTools(execContext, 'language-server'),
    isEnabled: lspEnabled, logger, platform,
  });
  // Row 224 C8a: the agent's side of the same sessions (edit errors); files read through `fs.read`.
  const lspAgent = createLspAgent({
    host: lsp,
    readFile: (root, relative) => lazyClient.request('fs.read', { root, path: relative }),
    checkTrust: checkProjectTooling,
    isEnabled: lspEnabled,
    logger,
    platform,
  });

  // Row 224 C5: the debugger. Same grant as the language servers, its own flag.
  function debugEnabled() {
    try {
      return !disposed && lspAllowed() !== false && featureFlags()?.ide_debug !== false;
    } catch (_error) {
      return false;
    }
  }
  function adapterOverrides() {
    try {
      return debugAdapterOverrides() || {};
    } catch (_error) {
      return {};
    }
  }
  const dap = createDapHost({
    client: lazyClient,
    resolveAdapter: ({ languageId, env }) => resolveAdapter({ languageId, env, platform, overrides: adapterOverrides() }),
    launchArguments,
    createNodeAdapter: (options) => createNodeAdapter({ ...options, platform }),
    checkTrust: checkProjectTooling,
    getEnv: (root) => execContext.resolve({ root, purpose: 'debug-adapter' }).env,
    getContainer: devcontainer.hostTools(execContext, 'debug-adapter'),
    isEnabled: debugEnabled, logger, platform,
  });
  // Row 282: what the agent may read of a paused session; its own flag beside the debugger's.
  const debugReader = createDebugReader({ dap, isEnabled: () => debugEnabled() && featureFlags()?.ide_debug_read !== false, platform });

  /**
   * Row 224 C6: whether the project can be debugged, and with which adapter for a language
   * id, or for `{ kind }` (Settings; null: none asked). Labels and codes only, never a path;
   * starts nothing.
   */
  async function describeDebugger(root, query) {
    const enabled = debugEnabled();
    const trusted = enabled && await projectToolingTrusted(root);
    if (!enabled || !query) return { ok: true, enabled, trusted, adapter: null };
    let found;
    try {
      const context = { env: execContext.resolve({ root, purpose: 'debug-adapter' }).env, platform, overrides: adapterOverrides() };
      found = typeof query === 'object' ? resolveDebugAdapter({ kind: query.kind, ...context }) : resolveAdapter({ languageId: query, ...context });
    } catch (_error) {
      found = { ok: false, code: 'not_found' };
    }
    const adapter = found?.ok
      ? { found: true, kind: String(found.adapter.kind), label: String(found.adapter.label || ''), source: String(found.adapter.source || 'path'), code: '', hint: null }
      : { found: false, kind: null, label: '', source: '', code: String(found?.code || 'not_found'), hint: found?.hint ? String(found.hint) : null };
    return { ok: true, enabled, trusted, adapter };
  }

  // The breakpoint store is read on first use; without a profile folder nothing is kept.
  let breakpointStore = null;
  const breakpoints = {
    get(root) {
      if (!breakpointStore && userDataDir()) breakpointStore = createBreakpointStore({ filePath: path.join(String(userDataDir()), BREAKPOINTS_FILE), platform, logger });
      return breakpointStore ? breakpointStore.get(root) : {};
    },
    set(root, relative, list) {
      breakpoints.get(root);
      return breakpointStore ? breakpointStore.set(root, relative, list) : null;
    },
  };

  /** Records that the owner agreed to language servers and debuggers running in this project; open files get theirs at once. */
  async function confirmProjectTooling(root) {
    const result = (await getTrust()?.confirm(root, 'project_tooling')) || NO_STORE;
    if (result.ok) await lsp.wake(root);
    return result;
  }

  /** Forgets only that agreement: the project's servers end, its open files wait for the question again. */
  async function forgetProjectTooling(root) {
    const store = getTrust();
    if (!store) return NO_STORE;
    const result = store.revoke(root, 'project_tooling');
    await Promise.all([lsp.stopRoot(root), dap.stopRoot(root)]);
    return result;
  }

  /** Whether a turn in this project is offered the agent's `lsp` tool: servers on and the owner's grant (read without hashing). */
  function lspToolOffered(root) {
    try {
      return lspEnabled() && Boolean(getTrust()?.describe(root)?.trust?.project_tooling);
    } catch (_error) {
      return false;
    }
  }

  /** Whether the owner agreed to the project's tooling. */
  const projectToolingTrusted = async (root) => (await checkProjectTooling(root)).trusted === true;

  /** A project switch: the other projects' language servers end, with the documents the editor held in them. */
  async function keepLspRoot(root) {
    const others = new Set(lsp.listSessions().map((session) => session.root).filter((other) => rootKey(other, platform) !== rootKey(String(root || ''), platform)));
    await Promise.all([...others].map((other) => lsp.closeRoot(other)));
  }

  /**
   * What would run for each language in the project and what runs now, for the owner's
   * eyes: state, reason, label, version and source (`project`, `path`, `custom`), or the
   * code that says why nothing was found. Finds without starting anything; never a path.
   */
  async function describeServers(root) {
    const enabled = lspEnabled();
    const trusted = enabled && await projectToolingTrusted(root);
    const env = enabled ? execContext.resolve({ root, purpose: 'language-server' }).env : {};
    const languages = LANGUAGES.map((language) => {
      const live = lsp.describe(root, language);
      let found = { ok: false, code: 'disabled' };
      if (enabled) {
        try {
          found = resolveServer({ root, language, env, platform, overrides: overrides() });
        } catch (_error) {
          found = { ok: false, code: 'not_found' };
        }
      }
      const server = found?.ok ? found.server : null;
      return {
        language,
        state: live.state,
        reason: live.reason,
        found: Boolean(server),
        code: server ? '' : String(found?.code || 'not_found'),
        label: server ? String(server.label || server.id || '') : '',
        version: server ? String(server.version || '') : '',
        source: server ? String(server.source || 'path') : '',
        pullsDiagnostics: live.pullsDiagnostics,
      };
    });
    return { ok: true, enabled, trusted, languages };
  }

  /** Starts a server that is off (memory, crash limit, failed start) again. */
  const restartServer = (root, language) => lsp.restart(root, language);
  /** The owner changed the program for a language: every project's server for it ends and starts with the new one on its next use. */
  const serverProgramChanged = (language) => lsp.stopLanguage(language);
  /** `(root, language, params) => Promise<{ applied, failureReason? }>`, or null to refuse every server edit. */
  function setApplyEditHandler(handler) {
    applyEditHandler = typeof handler === 'function' ? handler : null;
  }

  // Row 224 B6: the build, run and test targets the project's files declare (read-only; the
  // helper reads those files and starts nothing). Off with the same flag as the environment.
  const targets = createWorkspaceTargets({ client: lazyClient, logger, platform });

  /** The root's targets as `workspace-targets` reports them; `disabled` while the flag is off. */
  // Calls for one root that overlap share one scan (a model that asks twice, or two chats).
  const scans = new Map();
  async function discoverTargets(root) {
    if (disposed || !isEnabled()) return { ok: false, code: 'disabled' };
    const running = scans.get(root);
    if (running) return running;
    const scan = Promise.resolve().then(() => targets.discover(root)).finally(() => { scans.delete(root); });
    scans.set(root, scan);
    return scan;
  }

  /** Row 224 B5: one target made runnable for the root (absolute contained cwd), or null.
   * C7: `file` (project-relative) fills a launch entry's `${file}`. */
  function expandTarget(root, target, file) {
    return targets.expand(target, file ? { root, file } : { root });
  }

  /** Row 224 B5: readies a CMake preset before it is configured; advisory, never throws. */
  async function prepareConfigure(root, target) {
    if (disposed || !isEnabled()) return { ok: false, code: 'disabled' };
    try {
      return (await targets.prepareConfigure(root, target)) || { ok: false, code: 'failed' };
    } catch (_error) {
      return { ok: false, code: 'failed' };
    }
  }

  /** What the owner may be shown: the setting, the confirmations, and the captured names (never values). */
  function describe(root) {
    const stored = getTrust()?.describe(root) || { environment: { kind: 'none' }, trust: {} };
    return { ...stored, enabled: isEnabled(), captured: environment.describe(root) };
  }

  // The names the owner may be shown, each marked when an agent command would not get it.
  function capturedNames(root, captured) {
    const overlay = environment.getOverlay(root);
    const allowed = new Set(filterOverlay(overlay?.vars, 'agent-command', overlay?.kind).map(([name]) => name));
    return captured.names.map((name) => ({ name, agentHidden: !allowed.has(name) }));
  }

  // What the card says about the setup script: its hash (the prompt shows the first 12
  // characters, "Run it" confirms all of it) and the file's size in lines.
  async function scriptView(slot, root) {
    const check = await checkSetupScript(root);
    if (check.reason === 'hash_changed') {
      slot.changed = true;
      // The card says nothing from the changed script is applied: make that true now,
      // not at the next capture.
      environment.forget(root);
    }
    const sha = typeof check.sha256 === 'string' ? check.sha256 : '';
    return {
      trusted: check.trusted === true,
      reason: String(check.reason || '').slice(0, 40),
      fingerprint: sha.slice(0, 12),
      sha256: sha,
      lines: Number.isInteger(check.lines) ? check.lines : 0,
    };
  }

  // The state the status item shows, from what is known about this root.
  function stateOf(slot, script, captured) {
    if (slot.loading > 0) return { state: 'loading', code: '' };
    if (script && !script.trusted) {
      if (FILE_PROBLEMS.has(script.reason)) return { state: 'failed', code: script.reason };
      return { state: slot.changed ? 'changed' : 'needs_confirm', code: '' };
    }
    if (slot.last) return { state: 'failed', code: slot.last.code };
    return { state: captured.kind === 'none' ? 'loading' : 'ready', code: '' };
  }

  /**
   * The one description of a root's environment the renderer may be given: the setting,
   * the state, when it was captured, and variable NAMES (never values), each marked when
   * an agent command would not get it.
   */
  async function ownerView(root) {
    const stored = getTrust()?.describe(root)?.environment || { kind: 'none' };
    const view = {
      ok: true,
      enabled: isEnabled(),
      state: 'off',
      setting: { kind: stored.kind, path: stored.path || '', shell: stored.shell || '', args: [...(stored.args || [])] },
      capturedAt: 0,
      names: [],
      warnings: [],
      script: null,
      code: '',
    };
    if (!view.enabled) return { ...view, state: 'disabled' };
    if (stored.kind === 'none') return view;
    const slot = slotOf(root);
    const captured = environment.describe(root);
    view.capturedAt = Number(captured.at) || 0;
    view.names = capturedNames(root, captured);
    view.warnings = [...new Set(captured.warnings.map((warning) => warning.reason))].slice(0, MAX_WARNING_CODES);
    // While a capture runs the view says loading whatever the script's state, and the
    // capture's own check reads the file: no second read and hash here.
    if (stored.kind === 'script' && slot.loading === 0) view.script = await scriptView(slot, root);
    return { ...view, ...stateOf(slot, view.script, captured) };
  }

  /** Calls `listener(root)` whenever a capture starts or settles or the setting changes; returns the stop function. */
  function onChange(listener) {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  async function dispose() {
    const containerClosed = devcontainer.shutdown(); // its stop request goes out before requests are refused
    disposed = true;
    lspAgent.dispose();
    listeners.clear();
    slots.clear();
    environment.clear();
    lsp.dispose();
    dap.dispose();
    breakpointStore?.flush();
    await containerClosed;
    const live = client;
    client = null;
    if (live) await live.stop().catch(() => {});
  }

  return Object.freeze({
    execContext,
    isEnabled,
    commandOverlay,
    sandboxEnv,
    refresh,
    discoverTargets,
    expandTarget,
    prepareConfigure,
    setEnvironment,
    checkSetupScript,
    confirmSetupScript,
    forgetTrust, projectTrust: getTrust,
    describe,
    ownerView,
    onChange,
    lsp,
    lspAgent,
    lspEnabled,
    lspToolOffered,
    keepLspRoot,
    confirmProjectTooling,
    forgetProjectTooling,
    describeServers,
    restartServer,
    serverProgramChanged,
    setApplyEditHandler,
    dap,
    debugReader,
    debugEnabled,
    describeDebugger,
    breakpoints,
    devcontainer,
    setupContext: (root) => ({ env: execContext.resolve({ root, purpose: 'language-server' }).env, overrides: overrides(), adapterOverrides: adapterOverrides(), helperAvailable: () => Boolean(resolveBinary()) }),
    dispose,
  });
}

module.exports = { TRUST_FILE, createWorkspaceToolchain };
