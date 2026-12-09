'use strict';
// Row 224 Track A (the workspace IDE toolchains plan, section 5):
// each project's captured environment, held in memory only, keyed by the root.
//
// refresh(root) reads the project's setting, asks the jenny-toolchain helper to capture
// it (`env.capture`), and keeps the variables; getOverlay(root) is the synchronous read
// the exec-context resolver makes on every spawn. Values never leave this module except
// through getOverlay; refresh() and the logger report names and counts only. Nothing is
// written to disk (review A6).
//
// Reading a .env runs nothing, but its values steer the processes that receive them;
// the resolver therefore keeps code-steering and credential-shaped names away from
// agent commands, servers and adapters, and the owner chooses the file for their own
// processes. A setup script runs project code: it is captured only while the trust
// store (services/workspace-project-trust.js) says the owner confirmed these exact
// bytes, shell and arguments, and the helper is handed that hash to check again
// before it runs anything.

const path = require('node:path');

const { sanitizeSpawnEnv, JENNY_KEY_RE } = require('./backend/sanitize-spawn-env');
const { ENV_NAME_RE, MAX_OVERLAY_VARS } = require('./workspace-exec-context');

// The helper stops a setup script after 30 s; the request waits a little longer for
// its answer.
const SCRIPT_REQUEST_TIMEOUT_MS = 40_000;
// Failures that say nothing about the project's file: the helper was busy, restarting
// or missing. The last captured overlay keeps serving through these.
const TRANSIENT_FAILURES = new Set(['timeout', 'helper_exited', 'helper_stopped', 'helper_unavailable']);

// One key per folder however it is spelled: resolved, no trailing separator, and
// case-folded on Windows, where `C:\Work\` and `c:/work` are the same folder.
function rootKey(root, platform = process.platform) {
  if (typeof root !== 'string' || root === '') return '';
  const impl = platform === 'win32' ? path.win32 : path.posix;
  const resolved = impl.resolve(root);
  const trimmed = resolved.length > impl.parse(resolved).root.length
    ? resolved.replace(/[\\/]+$/, '')
    : resolved;
  return platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

function normalizeSetting(setting) {
  if (!setting || typeof setting !== 'object') return { kind: 'none' };
  const kind = String(setting.kind || 'none');
  if (kind === 'none') return { kind };
  const file = typeof setting.path === 'string' ? setting.path : '';
  if (kind !== 'script') return { kind, path: file };
  return {
    kind,
    path: file,
    shell: typeof setting.shell === 'string' ? setting.shell : 'auto',
    args: Array.isArray(setting.args) ? setting.args.filter((arg) => typeof arg === 'string') : [],
  };
}

// The helper's reply, checked: string values under valid names, in the helper's order.
function readCapture(result) {
  const source = result && typeof result.vars === 'object' && result.vars && !Array.isArray(result.vars)
    ? result.vars
    : {};
  const order = Array.isArray(result?.names) ? result.names : Object.keys(source);
  const vars = {};
  const names = [];
  for (const name of order) {
    if (names.length >= MAX_OVERLAY_VARS) break;
    if (typeof name !== 'string' || !ENV_NAME_RE.test(name) || Object.hasOwn(vars, name)) continue;
    const value = source[name];
    if (typeof value !== 'string') continue;
    vars[name] = value;
    names.push(name);
  }
  const warnings = Array.isArray(result?.warnings)
    ? result.warnings
      .filter((warning) => warning && Number.isInteger(warning.line) && typeof warning.reason === 'string')
      .slice(0, 100)
      .map((warning) => ({ line: warning.line, reason: warning.reason.slice(0, 40) }))
    : [];
  // Names a setup script unset. A name it also set is not listed: the value wins.
  const removed = [];
  const seen = new Set();
  for (const name of Array.isArray(result?.removed) ? result.removed : []) {
    if (removed.length >= MAX_OVERLAY_VARS) break;
    if (typeof name !== 'string' || !ENV_NAME_RE.test(name)) continue;
    if (Object.hasOwn(vars, name) || seen.has(name)) continue;
    seen.add(name);
    removed.push(name);
  }
  return { vars, names, warnings, removed };
}

/**
 * @param {object} deps
 * @param {{ request: (method: string, params: object) => Promise<object> }} deps.client
 * @param {(root: string) => ({ kind: 'none'|'dotenv'|'script', path?: string, shell?: string, args?: string[] } | null)} [deps.getSetting]
 * @param {(root: string) => Promise<{ trusted: boolean, reason?: string, sha256?: string }>} [deps.checkTrust]
 *   whether the owner confirmed the project's setup script as it is now (default: never)
 * @param {object} [deps.baseEnv] the environment `${NAME}` may expand from, scrubbed first
 * @param {string} [deps.platform]
 * @param {(level: string, event: string, fields: object) => void} [deps.logger]
 * @param {() => number} [deps.now] when a capture settled (shown to the owner as "captured 2 min ago")
 */
function createProjectEnvironment({
  client, getSetting = () => null, checkTrust = async () => ({ trusted: false, reason: 'never_confirmed' }),
  baseEnv = process.env, platform = process.platform, logger = () => {}, now = () => Date.now(),
} = {}) {
  const cache = new Map(); // rootKey -> { vars, names, warnings, removed, kind, path }
  const generations = new Map(); // rootKey -> the latest refresh's number
  const keyOf = (root) => rootKey(root, platform);

  function bump(key) {
    const next = (generations.get(key) || 0) + 1;
    generations.set(key, next);
    return next;
  }

  // The setting to capture, or the code that says why there is nothing to capture.
  function captureSetting(root) {
    let setting;
    try {
      setting = normalizeSetting(getSetting(root));
    } catch (_error) {
      return { code: 'setting_unreadable' };
    }
    if (setting.kind === 'none') return { none: true };
    if (setting.kind !== 'dotenv' && setting.kind !== 'script') return { code: 'unsupported_kind' };
    if (!setting.path) return { code: 'bad_path' };
    if (!client || typeof client.request !== 'function') return { code: 'helper_unavailable' };
    return { setting };
  }

  async function refresh(root) {
    const key = keyOf(root);
    if (!key) return { ok: false, code: 'no_root' };
    const generation = bump(key);
    const { none, code, setting } = captureSetting(root);
    if (none || code) {
      cache.delete(key);
      return none ? { ok: true, kind: 'none', names: [], warnings: [] } : { ok: false, code };
    }
    const params = { root, kind: setting.kind, path: setting.path };
    if (setting.kind === 'script') {
      // An unconfirmed or changed script runs nothing, and what an earlier version of
      // it set stops being served.
      let trust;
      try {
        trust = await checkTrust(root);
      } catch (_error) {
        trust = null;
      }
      if (generations.get(key) !== generation) return { ok: false, code: 'superseded' };
      if (!trust || trust.trusted !== true || typeof trust.sha256 !== 'string') {
        cache.delete(key);
        const reason = typeof trust?.reason === 'string' ? trust.reason.slice(0, 40) : 'unreadable';
        logger('INFO', 'workspace_project_env.untrusted', { reason });
        return { ok: false, code: 'untrusted', reason };
      }
      Object.assign(params, { shell: setting.shell, args: setting.args, sha256: trust.sha256 });
    }
    // The previous overlay keeps serving spawns until this capture settles.
    let capture;
    try {
      params.base = sanitizeSpawnEnv(baseEnv || {}, { extraDeny: [JENNY_KEY_RE] });
      const options = setting.kind === 'script' ? { timeoutMs: SCRIPT_REQUEST_TIMEOUT_MS } : undefined;
      capture = readCapture(await client.request('env.capture', params, options));
    } catch (error) {
      const failure = typeof error?.code === 'string' ? error.code.slice(0, 64) : 'capture_failed';
      if (!TRANSIENT_FAILURES.has(failure) && generations.get(key) === generation) cache.delete(key);
      logger('WARN', 'workspace_project_env.capture_failed', { code: failure });
      return { ok: false, code: failure };
    }
    // A newer refresh (or a forget) started while this one waited: its answer stands.
    if (generations.get(key) !== generation) return { ok: false, code: 'superseded' };
    cache.set(key, { ...capture, kind: setting.kind, path: setting.path, at: now() });
    logger('INFO', 'workspace_project_env.captured', {
      kind: setting.kind, count: capture.names.length, warnings: capture.warnings.length,
    });
    return { ok: true, kind: setting.kind, names: [...capture.names], warnings: capture.warnings };
  }

  function getOverlay(root) {
    const entry = cache.get(keyOf(root));
    return entry ? { vars: entry.vars, removed: entry.removed, kind: entry.kind } : null;
  }

  // What the owner may be shown: names, warnings and when it was captured, never values.
  function describe(root) {
    const entry = cache.get(keyOf(root));
    return entry
      ? { kind: entry.kind, path: entry.path, at: entry.at, names: [...entry.names], warnings: entry.warnings }
      : { kind: 'none', names: [], warnings: [] };
  }

  function forget(root) {
    const key = keyOf(root);
    bump(key);
    cache.delete(key);
  }

  function clear() {
    for (const key of new Set([...generations.keys(), ...cache.keys()])) bump(key);
    cache.clear();
  }

  return Object.freeze({ refresh, getOverlay, describe, forget, clear });
}

module.exports = { createProjectEnvironment, readCapture, rootKey };
