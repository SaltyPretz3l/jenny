'use strict';

// Row 224 Track D, slice D1b: the per-project dev container service.
//
// The owner's own `devcontainer` CLI and Docker make the container; the jenny-toolchain
// helper runs them (`devcontainer.read|up|exec|down`, reached through the toolchain
// client). This service keeps the one container Jenny holds, in memory only, and answers
// four questions: can this project open one (`describe`), did the owner confirm exactly
// this `devcontainer.json` (`trust`), what is its state, and what did it log.
//
// One container at a time across all roots. A config runs project code on the host
// (`initializeCommand`) and in the container, so `open` starts nothing until the trust
// store says the owner confirmed these bytes, and the helper checks the hash again.
// Everything the helper returns is untrusted and re-validated here. The logger gets
// codes, states and counts only: never a path, an environment value, a label or a line.
// Nothing is written to disk. The words the owner reads belong to the UI slice.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const CONFIG_PATHS = Object.freeze(['.devcontainer/devcontainer.json', '.devcontainer.json']);
const OTHER_KEYS = Object.freeze(['securityOpt', 'containerUser', 'remoteUser', 'appPort', 'overrideCommand', 'init']);
// A variable's value on a command line the container tool prints (`-e NAME=value`) is never kept or shown.
const ENV_VALUE_RE = /((?:^|\s)(?:-e|--env|--remote-env|--build-arg)[=\s]+[A-Za-z_][A-Za-z0-9_]*=)(?:"[^"]*"|'[^']*'|\S*)/g;
const CONTAINER_COMMANDS = Object.freeze(['onCreateCommand', 'updateContentCommand', 'postCreateCommand', 'postStartCommand', 'postAttachCommand']);
const KINDS = Object.freeze(['image', 'dockerfile', 'compose', 'unknown']);
const CONTAINER_ID_RE = /^[0-9a-f]{12,64}$/u;
const USER_RE = /^[A-Za-z0-9._-]{1,64}$/u;
const RUN_RE = /^[A-Za-z0-9_-]{1,64}$/u;
const SHA256_RE = /^[0-9a-f]{64}$/u;
const MAX_LOG_LINES = 500;
const MAX_LOG_LINE_CHARS = 2000;
const MAX_REMEMBERED_ROOTS = 16;
// The helper's own bounds for `up` (20 min by default, 60 at most) and `down` (a 15 s
// listing and a 30 s stop); the client waits a little longer than each.
const UP_REQUEST_TIMEOUT_MS = 1_260_000;
const DOWN_REQUEST_TIMEOUT_MS = 75_000;
const EXEC_DEFAULT_MS = 15_000;
const EXEC_REQUEST_SLACK_MS = 15_000;
const CANCEL_REQUEST_TIMEOUT_MS = 10_000;
const MAX_EXEC_ARGS = 64;
const TRUST_NONE = Object.freeze({ trusted: false, reason: 'no_subject' });

const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
const textList = (value, count, max) => (Array.isArray(value)
  ? value.filter((item) => typeof item === 'string').slice(0, count).map((item) => item.slice(0, max))
  : []);
const sha16 = (value) => crypto.createHash('sha256').update(value).digest('hex').slice(0, 16);

// A POSIX path inside the container: absolute, bounded, no `.` or `..` segment, no control character.
function isContainerPath(value) {
  return typeof value === 'string' && value.startsWith('/') && Buffer.byteLength(value, 'utf8') <= 1024
    && ![...value].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f)
    && !value.split('/').some((part) => part === '.' || part === '..');
}

// The helper's `devcontainer.read` answer, checked and cut to the contract's bounds.
// Returns { state: 'none' } | { state: 'invalid' } | { state: 'valid', config } | { state: 'bad' }.
function parseRead(reply) {
  if (!reply || typeof reply !== 'object') return { state: 'bad' };
  if (reply.found === false) return { state: 'none' };
  if (reply.found !== true || !CONFIG_PATHS.includes(reply.path) || (reply.sha256 !== '' && !SHA256_RE.test(reply.sha256))) return { state: 'bad' };
  if (reply.valid !== true) return { state: 'invalid' };
  if (!SHA256_RE.test(reply.sha256)) return { state: 'bad' };
  const ports = (Array.isArray(reply.forwardPorts) ? reply.forwardPorts : [])
    .filter((port) => (Number.isInteger(port) && port >= 1 && port <= 65535) || (typeof port === 'string' && port.length <= 100))
    .slice(0, 64);
  const kind = KINDS.includes(reply.kind) ? reply.kind : 'unknown';
  return {
    state: 'valid',
    config: {
      path: reply.path,
      sha256: reply.sha256,
      name: text(reply.name, 80),
      kind,
      image: kind === 'image' ? text(reply.image, 200) : '',
      workspaceFolder: text(reply.workspaceFolder, 1024),
      initializeCommand: text(reply.initializeCommand, 2000),
      containerCommands: CONTAINER_COMMANDS.filter((name) => Array.isArray(reply.containerCommands) && reply.containerCommands.includes(name)),
      mounts: textList(reply.mounts, 32, 300),
      runArgs: textList(reply.runArgs, 64, 300),
      forwardPorts: ports,
      containerEnvNames: textList(reply.containerEnvNames, 200, 128),
      remoteEnvNames: textList(reply.remoteEnvNames, 200, 128),
      features: textList(reply.features, 32, 200),
      privileged: reply.privileged === true,
      capAdd: textList(reply.capAdd, 16, 64),
      otherKeys: OTHER_KEYS.filter((name) => Array.isArray(reply.otherKeys) && reply.otherKeys.includes(name)),
      truncated: reply.truncated === true,
    },
  };
}

// The helper's `devcontainer.up` answer, or null when any field is outside the contract.
function parseUp(reply, run) {
  if (!reply || typeof reply !== 'object') return null;
  if (typeof reply.run === 'string' && reply.run !== run) return null;
  if (typeof reply.containerId !== 'string' || !CONTAINER_ID_RE.test(reply.containerId)) return null;
  const remoteUser = reply.remoteUser ?? '';
  if (typeof remoteUser !== 'string' || (remoteUser !== '' && !USER_RE.test(remoteUser))) return null;
  if (!isContainerPath(reply.remoteWorkspaceFolder)) return null;
  return { containerId: reply.containerId, remoteUser, remoteWorkspaceFolder: reply.remoteWorkspaceFolder, configChanged: reply.configChanged === true };
}

function parseExec(reply) {
  if (!reply || typeof reply !== 'object' || !Number.isInteger(reply.code)
    || typeof reply.stdout !== 'string' || typeof reply.stderr !== 'string' || typeof reply.truncated !== 'boolean') return null;
  return { code: reply.code, stdout: reply.stdout, stderr: reply.stderr, truncated: reply.truncated };
}

const codeOf = (error) => (typeof error?.code === 'string' && error.code ? error.code.slice(0, 40) : 'helper_unavailable');

/**
 * @param {object} deps
 * @param {{ request: Function, onEvent: Function }} deps.client the jenny-toolchain client
 * @param {{ check: Function, confirm: Function }} deps.trust the project trust store
 * @param {() => { cli: object|null, docker: object|null }} deps.findTools
 * @param {(root: string) => object} deps.getEnv the base environment of the CLI process
 * @param {string} deps.profileId
 * @param {(root: string) => Promise<string>} [deps.realpath]
 * @param {() => boolean} [deps.enabled]
 * @param {string} [deps.platform]
 * @param {(level: string, event: string, fields?: object) => void} [deps.log]
 * @param {() => number} [deps.now]
 * @param {() => string} [deps.randomId]
 */
// Whether either place a dev container config may be in holds something (the helper reads and checks it).
async function defaultHasConfigFile(real) {
  for (const relative of [path.join('.devcontainer', 'devcontainer.json'), '.devcontainer.json']) {
    try { await fs.promises.lstat(path.join(real, relative)); return true; } catch (_error) { /* not there */ }
  }
  return false;
}

function createWorkspaceDevcontainer({
  client, trust, findTools, getEnv, profileId, realpath = (root) => fs.promises.realpath(root), enabled = () => true,
  hasConfigFile = defaultHasConfigFile,
  platform = process.platform, log = () => {}, now = () => Date.now(), randomId = () => crypto.randomBytes(12).toString('hex'),
} = {}) {
  const api = platform === 'win32' ? path.win32 : path.posix;
  const changeListeners = new Set();
  const logListeners = new Set();
  const infos = new Map(); // key -> { key, real, input, lastError, lines }
  const aliases = new Map(); // a root string as it was passed -> key
  const profileLabel = `jenny.devcontainer.profile=${sha16(String(profileId))}`;
  let container = null; // the one container: { key, real, input, state, run, record, tools, env, idLabels, opening, closing }
  let disposed = false;

  const safeLog = (level, event, fields) => { try { log(level, event, fields); } catch (_error) { /* a logger never breaks the service */ } };
  function notify(listeners, payload, kind) {
    for (const listener of [...listeners]) {
      try { listener(payload); } catch (_error) { safeLog('warn', 'devcontainer.listener_failed', { kind }); }
    }
  }
  const norm = (value) => {
    const normalized = api.normalize(value).replace(/[\\/]+$/u, '') || value;
    return platform === 'win32' ? normalized.toLowerCase() : normalized;
  };
  const keyOfReal = (real) => (platform === 'win32' ? real.toLowerCase() : real);

  async function resolveRoot(root) {
    if (typeof root !== 'string' || root === '') return null;
    try {
      const real = await realpath(root);
      if (typeof real !== 'string' || real === '') return null;
      const key = keyOfReal(real);
      aliases.set(root, key);
      return { key, real, input: root };
    } catch (_error) {
      return null;
    }
  }

  function infoFor({ key, real, input }) {
    let info = infos.get(key);
    if (!info) {
      info = { key, real, input, lastError: '', lines: [] };
      infos.set(key, info);
      for (const [other] of infos) {
        if (infos.size <= MAX_REMEMBERED_ROOTS) break;
        if (other !== key && other !== container?.key) infos.delete(other);
      }
    }
    info.input = input;
    return info;
  }

  // Synchronous lookups for a root string that was passed to the service before.
  function findInfo(root) {
    if (typeof root !== 'string' || root === '') return null;
    const key = aliases.get(root);
    if (key && infos.has(key)) return infos.get(key);
    for (const info of infos.values()) {
      if (norm(info.input) === norm(root) || norm(info.real) === norm(root)) return info;
    }
    return null;
  }

  function setState(entry, state) {
    entry.state = state;
    safeLog('info', 'devcontainer.state', { state });
    notify(changeListeners, { root: entry.input, state }, 'change');
  }

  function idLabelsFor(resolved) {
    return [profileLabel, `jenny.devcontainer.root=${sha16(keyOfReal(resolved.real))}`];
  }

  // What the helper says about the project's config, plus the tools: the first reason that applies.
  async function inspect(root) {
    if (!enabled()) return { reason: 'disabled', config: null };
    const resolved = await resolveRoot(root);
    if (!resolved) return { reason: 'no_root', config: null };
    // Most projects have no config: answer without starting the helper or looking for the tools.
    if (!(await hasConfigFile(resolved.real).catch(() => true))) return { reason: 'no_config', config: null, resolved, tools: { cli: null, docker: null } };
    let parsed;
    try { parsed = parseRead(await client.request('devcontainer.read', { root: resolved.real })); } catch (error) {
      safeLog('warn', 'devcontainer.read_failed', { code: codeOf(error) });
      parsed = { state: 'bad' };
    }
    let tools = { cli: null, docker: null };
    try { tools = findTools() || tools; } catch (_error) { /* no tools found */ }
    const config = parsed.state === 'valid' ? parsed.config : null;
    let reason = '';
    if (parsed.state === 'none') reason = 'no_config';
    else if (parsed.state === 'invalid') reason = 'invalid_config';
    else if (!tools.cli) reason = 'no_cli';
    else if (!tools.docker) reason = 'no_docker';
    else if (parsed.state === 'bad') reason = 'helper_unavailable';
    return { reason, config, resolved, tools };
  }

  async function checkTrust(root, config) {
    if (!config) return { ...TRUST_NONE };
    try {
      return await trust.check(root, 'dev_container', { path: config.path }) || { ...TRUST_NONE };
    } catch (_error) {
      return { trusted: false, reason: 'unavailable' };
    }
  }

  async function describe(root) {
    if (disposed) return { ok: false, code: 'disposed' };
    const found = await inspect(root);
    const trustAnswer = await checkTrust(root, found.config);
    const entry = found.resolved && container?.key === found.resolved.key ? container : null;
    const info = found.resolved ? infos.get(found.resolved.key) : null;
    const open = entry?.state === 'open' && entry.record;
    return {
      available: found.reason === '',
      reason: found.reason,
      config: found.config,
      trust: { trusted: trustAnswer.trusted === true, reason: String(trustAnswer.reason ?? '') },
      state: entry ? entry.state : 'closed',
      container: open
        ? { name: entry.record.name, id: entry.record.containerId.slice(0, 12), workspaceFolder: entry.record.remoteWorkspaceFolder, user: entry.record.remoteUser, forwardPorts: [...entry.record.forwardPorts] }
        : null,
      lastError: info?.lastError || '',
    };
  }

  async function confirmTrust(root, sha256) {
    if (disposed) return { ok: false, code: 'disposed' };
    const found = await inspect(root);
    if (!found.config) {
      // No valid config: no_cli and no_docker only outrank a read that failed.
      const unread = found.reason === 'no_cli' || found.reason === 'no_docker';
      return { ok: false, code: unread ? 'helper_unavailable' : found.reason || 'no_config' };
    }
    return trust.confirm(root, 'dev_container', { path: found.config.path, sha256 });
  }

  function fail(entry, info, code) {
    entry.record = null;
    if (code === 'cancelled') { // the owner stopped it: closed, not failed
      if (container === entry) container = null;
      setState(entry, 'closed');
      return { ok: false, code };
    }
    info.lastError = code;
    setState(entry, 'failed');
    safeLog('warn', 'devcontainer.open_failed', { code });
    return { ok: false, code };
  }

  async function downRequest(entry) {
    return client.request('devcontainer.down', {
      docker: entry.tools.docker, env: entry.env, containerId: entry.record.containerId, idLabels: entry.idLabels,
    }, { timeoutMs: DOWN_REQUEST_TIMEOUT_MS });
  }

  // An `up` that ended without an answer may have left its container running: stop what carries this
  // project's labels (the helper stops nothing else). The outcome does not change what the owner is told.
  function sweep(entry) {
    return client.request('devcontainer.down', { docker: entry.tools.docker, env: entry.env, idLabels: entry.idLabels },
      { timeoutMs: DOWN_REQUEST_TIMEOUT_MS }).catch(() => null);
  }

  function cancelEntry(entry) {
    return client.request('devcontainer.down', { cancel: entry.run }, { timeoutMs: CANCEL_REQUEST_TIMEOUT_MS }).catch(() => null);
  }

  // Ends the container of `entry`; the state is closed whatever the helper answers.
  function closeEntry(entry) {
    if (entry.closing) return entry.closing;
    entry.closing = (async () => {
      if (entry.state === 'opening') {
        await cancelEntry(entry);
        await entry.opening;
      }
      if (container !== entry) return { ok: true };
      if (!entry.record) {
        container = null;
        setState(entry, 'closed');
        return { ok: true };
      }
      setState(entry, 'closing');
      let result = { ok: true };
      try { await downRequest(entry); } catch (error) {
        result = { ok: false, code: codeOf(error) };
        safeLog('warn', 'devcontainer.close_failed', { code: result.code });
      }
      if (container === entry) container = null;
      entry.record = null;
      setState(entry, 'closed');
      return result;
    })().finally(() => { entry.closing = null; });
    return entry.closing;
  }

  // The part of `open` after the refusals: one `devcontainer.up` and what follows from its answer.
  async function runUp(entry, info, params) {
    let reply;
    try {
      reply = await client.request('devcontainer.up', params, { timeoutMs: UP_REQUEST_TIMEOUT_MS });
    } catch (error) {
      await sweep(entry);
      return fail(entry, info, codeOf(error));
    }
    const parsed = parseUp(reply, entry.run);
    if (!parsed) {
      await sweep(entry);
      return fail(entry, info, 'bad_reply');
    }
    entry.record = { ...parsed, name: entry.config.name, forwardPorts: entry.config.forwardPorts };
    if (parsed.configChanged) {
      try { await downRequest(entry); entry.record = null; } catch (_error) { /* kept so that close can try again */ }
      info.lastError = 'config_changed';
      setState(entry, 'failed');
      safeLog('warn', 'devcontainer.open_failed', { code: 'config_changed' });
      return { ok: false, code: 'config_changed' };
    }
    info.lastError = '';
    setState(entry, 'open');
    return { ok: true };
  }

  async function open(root, { rebuild = false } = {}) {
    if (disposed) return { ok: false, code: 'disposed' };
    const found = await inspect(root);
    if (found.reason) return { ok: false, code: found.reason };
    const answer = await checkTrust(root, found.config);
    if (answer.trusted !== true || typeof answer.sha256 !== 'string' || !SHA256_RE.test(answer.sha256)) return { ok: false, code: 'needs_trust' };
    const { resolved, tools } = found;
    if (container && (container.state === 'opening' || container.state === 'closing')) return { ok: false, code: 'busy' };
    if (container?.key === resolved.key && container.state === 'open' && !rebuild) return { ok: true };
    if (container && container.key !== resolved.key) {
      await closeEntry(container);
      if (container) return { ok: false, code: 'busy' };
    }
    if (disposed) return { ok: false, code: 'disposed' };
    const run = randomId();
    if (typeof run !== 'string' || !RUN_RE.test(run)) return { ok: false, code: 'internal_error' };
    let env;
    try { env = getEnv(resolved.real); } catch (_error) { env = null; }
    if (!env || typeof env !== 'object') return { ok: false, code: 'env_unavailable' };
    const info = infoFor(resolved);
    info.lastError = '';
    info.lines = [];
    const entry = {
      key: resolved.key, real: resolved.real, input: root, state: 'closed', run, record: null, tools, env: { ...env }, config: found.config,
      idLabels: idLabelsFor(resolved), opening: null, closing: null,
    };
    container = entry;
    setState(entry, 'opening');
    const params = {
      root: resolved.real, config: found.config.path, sha256: answer.sha256, cli: { ...tools.cli }, idLabels: [...entry.idLabels],
      env: { ...env }, run, rebuild: rebuild === true,
    };
    entry.opening = runUp(entry, info, params);
    return entry.opening;
  }

  async function cancelOpen(root) {
    if (disposed) return { ok: false, code: 'disposed' };
    const resolved = await resolveRoot(root);
    const entry = container;
    if (resolved && entry && entry.key === resolved.key && entry.state === 'opening') await cancelEntry(entry);
    return { ok: true };
  }

  async function close(root) {
    if (disposed) return { ok: false, code: 'disposed' };
    const resolved = await resolveRoot(root);
    const entry = container;
    if (!resolved || !entry || entry.key !== resolved.key) return { ok: true };
    return closeEntry(entry);
  }

  async function closeAll({ timeoutMs = 8000 } = {}) {
    if (disposed) return { ok: false, code: 'disposed' };
    const entry = container;
    if (!entry) return { ok: true };
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), Math.max(0, Number(timeoutMs) || 0)); });
    const done = closeEntry(entry).then(() => 'done', () => 'done');
    const outcome = await Promise.race([done, timeout]);
    clearTimeout(timer);
    if (outcome === 'timeout') safeLog('warn', 'devcontainer.close_all_timeout', {});
    return { ok: true, timedOut: outcome === 'timeout' };
  }

  function current(root) {
    const entry = container;
    if (disposed || !entry || entry.state !== 'open' || !entry.record || typeof root !== 'string' || root === '') return null;
    const matches = root === entry.input || root === entry.real || aliases.get(root) === entry.key
      || norm(root) === norm(entry.input) || norm(root) === norm(entry.real);
    if (!matches) return null;
    return Object.freeze({
      containerId: entry.record.containerId,
      remoteWorkspaceFolder: entry.record.remoteWorkspaceFolder,
      remoteUser: entry.record.remoteUser,
      cli: Object.freeze({ program: entry.tools.cli.program, args: Object.freeze([...(entry.tools.cli.args || [])]) }),
      idLabels: Object.freeze([...entry.idLabels]),
      root: entry.real,
      input: entry.input,
      name: entry.record.name,
      containerEnvNames: Object.freeze([...entry.config.containerEnvNames]),
      remoteEnvNames: Object.freeze([...entry.config.remoteEnvNames]),
    });
  }

  async function exec(root, command, { timeoutMs, remoteEnv } = {}) {
    if (disposed) return { ok: false, code: 'disposed' };
    const resolved = await resolveRoot(root);
    const entry = container;
    if (!resolved || !entry || entry.key !== resolved.key || entry.state !== 'open' || !entry.record) return { ok: false, code: 'not_open' };
    if (!Array.isArray(command) || command.length < 1 || command.length > MAX_EXEC_ARGS || command.some((arg) => typeof arg !== 'string')
      || command[0] === '' || command[0].startsWith('-')) { // never read as an option of the CLI
      return { ok: false, code: 'bad_command' };
    }
    const params = { root: entry.real, cli: { ...entry.tools.cli }, idLabels: [...entry.idLabels], env: { ...entry.env }, command };
    if (Array.isArray(remoteEnv)) params.remoteEnv = remoteEnv;
    if (Number.isFinite(timeoutMs)) params.timeoutMs = timeoutMs;
    try {
      const parsed = parseExec(await client.request('devcontainer.exec', params, { timeoutMs: (params.timeoutMs ?? EXEC_DEFAULT_MS) + EXEC_REQUEST_SLACK_MS }));
      if (!parsed) return { ok: false, code: 'bad_reply' };
      return { ok: true, ...parsed };
    } catch (error) {
      return { ok: false, code: codeOf(error) };
    }
  }

  function onHelperEvent(message) {
    if (disposed || message?.event !== 'devcontainer.log') return;
    const params = message.params;
    const entry = container;
    if (!entry || !params || typeof params !== 'object' || params.run !== entry.run) return;
    const line = params.dropped === true ? '[log truncated]' : text(params.text, MAX_LOG_LINE_CHARS).replace(ENV_VALUE_RE, '$1***');
    if (params.dropped !== true && typeof params.text !== 'string') return;
    const info = infos.get(entry.key);
    if (info) {
      info.lines.push(line);
      if (info.lines.length > MAX_LOG_LINES) info.lines.splice(0, info.lines.length - MAX_LOG_LINES);
    }
    notify(logListeners, { root: entry.input, text: line }, 'log');
  }

  const unsubscribeClient = client.onEvent(onHelperEvent);
  const subscribe = (set) => (listener) => {
    if (disposed || typeof listener !== 'function') return () => {};
    set.add(listener);
    return () => { set.delete(listener); };
  };

  return Object.freeze({
    describe,
    confirmTrust,
    open,
    cancelOpen,
    close,
    closeAll,
    current,
    exec,
    logLines: (root) => (disposed ? [] : [...(findInfo(root)?.lines || [])]),
    onChange: subscribe(changeListeners),
    onLog: subscribe(logListeners),
    dispose() {
      if (disposed) return;
      disposed = true;
      try { unsubscribeClient(); } catch (_error) { /* already gone */ }
      changeListeners.clear();
      logListeners.clear();
    },
  });
}

module.exports = { createWorkspaceDevcontainer };
