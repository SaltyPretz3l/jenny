'use strict';
// Row 224 Track A, slice A1 (the workspace IDE toolchains plan,
// sections 3 and 5): the per-project record of what the owner chose and confirmed.
//
// One record per project folder, kept in Jenny's own store (never in the project: a
// clone could ship a `.jenny/` folder), keyed by the root's real path and checked
// against the folder's identity (device and file index), so another folder moved to
// the same path starts with nothing. A record holds:
// - `environment`: which file gives the project its environment
//   (`none`, a `.env` file, or a setup script with its shell and arguments);
// - `trust`: what the owner confirmed, by class (owner decision D2, review A5):
//   - `setup_script`: the script named by `environment`, by content hash, shell and
//     arguments. A changed file or setting revokes it until confirmed again;
//   - `project_tooling`: language servers and debug adapters run project code, so the
//     first one in a project asks once;
//   - `dev_container`: a `devcontainer.json`, by content hash.
//   VS Code `tasks.json` / `launch.json` entries run only from an explicit pick and
//   have no stored grant.
// - `hooks`: what the owner confirmed and switched off per project hook id (row 244).
//   The entries belong to `workspace-project-hooks.js`; this module only keeps them.
// Reading a `.env` runs nothing and needs no grant. This module runs nothing itself:
// it reads a file to hash it, after checking the real path stays inside the root.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { FileJsonStore } = require('./backend/file-json-store');
const { rootKey } = require('./workspace-project-environment');
const { countLines } = require('./workspace-file-lines');

const STORE_VERSION = 1;
const MAX_PROJECTS = 200;
const MAX_PATH_CHARS = 1024;
const MAX_ARGS = 16;
const MAX_ARG_CHARS = 256;
// Twice the hooks one file may define, so removed ones can await the owner's review.
const MAX_HOOK_ENTRIES = 32;
// Row 257 Wave 5: specialists approved for this folder (a folder holds at most 64 files, and an entry outlives its file).
const MAX_SPECIALIST_ENTRIES = 128;
// Maps of owner decisions kept beside the trust classes; Forget trust clears every one.
const SECTIONS = Object.freeze({ hooks: MAX_HOOK_ENTRIES, specialists: MAX_SPECIALIST_ENTRIES });
// A setup script or a devcontainer.json is a few KiB; the helper has the same cap.
const MAX_HASHED_BYTES = 256 * 1024;
const ENVIRONMENT_KINDS = Object.freeze(['none', 'dotenv', 'script']);
const SHELLS = Object.freeze(['auto', 'powershell', 'pwsh', 'cmd', 'bash', 'zsh']);
const TRUST_CLASSES = Object.freeze(['setup_script', 'project_tooling', 'dev_container']);
const HASHED_CLASSES = new Set(['setup_script', 'dev_container']);
const DEFAULT_DEVCONTAINER_PATH = '.devcontainer/devcontainer.json';
const SHA256_RE = /^[0-9a-f]{64}$/;

// A root-relative path with forward slashes, or null: no absolute or drive-relative
// path, no `..` segment, no control character.
function normalizeRelativePath(value) {
  if (typeof value !== 'string' || value === '' || value.length > MAX_PATH_CHARS) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(value)) return null;
  if (path.win32.isAbsolute(value) || path.posix.isAbsolute(value) || /^[A-Za-z]:/.test(value)) return null;
  const segments = value.split(/[\\/]+/).filter((segment) => segment !== '' && segment !== '.');
  if (segments.length === 0 || segments.includes('..')) return null;
  return segments.join('/');
}

function normalizeArgs(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_ARGS) return null;
  for (const arg of value) {
    // eslint-disable-next-line no-control-regex
    if (typeof arg !== 'string' || arg.length > MAX_ARG_CHARS || /[\u0000-\u001f]/.test(arg)) return null;
  }
  return [...value];
}

/** The setting as stored, or the code that says what is wrong with it. */
function normalizeEnvironment(setting) {
  if (setting === undefined || setting === null) return { ok: true, value: { kind: 'none' } };
  if (typeof setting !== 'object' || Array.isArray(setting)) return { ok: false, code: 'bad_setting' };
  const kind = setting.kind === undefined ? 'none' : setting.kind;
  if (!ENVIRONMENT_KINDS.includes(kind)) return { ok: false, code: 'bad_kind' };
  if (kind === 'none') return { ok: true, value: { kind } };
  const relative = normalizeRelativePath(setting.path);
  if (!relative) return { ok: false, code: 'bad_path' };
  if (kind === 'dotenv') return { ok: true, value: { kind, path: relative } };
  const shell = setting.shell === undefined || setting.shell === null ? 'auto' : setting.shell;
  if (!SHELLS.includes(shell)) return { ok: false, code: 'bad_shell' };
  const args = normalizeArgs(setting.args);
  if (!args) return { ok: false, code: 'bad_args' };
  return { ok: true, value: { kind, path: relative, shell, args } };
}

function sameArgs(left, right) {
  return Array.isArray(left) && Array.isArray(right)
    && left.length === right.length && left.every((arg, index) => arg === right[index]);
}

// A private copy of a stored section map; anything that is not one reads as empty.
function copySection(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return JSON.parse(JSON.stringify(value));
}

function emptyState() {
  return { version: STORE_VERSION, projects: {} };
}

/**
 * @param {object} deps
 * @param {string} [deps.filePath] the JSON file in Jenny's profile (required without `store`)
 * @param {{ readWithStatus: Function, write: Function }} [deps.store]
 * @param {(level: string, event: string, fields: object) => void} [deps.logger]
 * @param {() => number} [deps.now]
 * @param {string} [deps.platform]
 * @param {object} [deps.fsImpl] node:fs (tests)
 */
function createProjectTrustStore({
  filePath, store = null, logger = () => {}, now = () => Date.now(), platform = process.platform, fsImpl = fs,
} = {}) {
  const backing = store || new FileJsonStore(filePath, { logger });
  let state = null;

  function log(level, event, fields) {
    try {
      logger(level, event, fields);
    } catch (_error) {
      // logging never breaks a trust decision
    }
  }

  function readState() {
    if (state) return state;
    state = emptyState();
    try {
      const { value } = backing.readWithStatus(emptyState());
      if (value && typeof value === 'object' && value.version === STORE_VERSION
        && value.projects && typeof value.projects === 'object' && !Array.isArray(value.projects)) {
        state = { version: STORE_VERSION, projects: { ...value.projects } };
      }
    } catch (_error) {
      // an unreadable store is an empty one: every class asks again
    }
    return state;
  }

  function writeState() {
    const projects = readState().projects;
    const keys = Object.keys(projects);
    if (keys.length > MAX_PROJECTS) {
      keys.sort((a, b) => Number(projects[a]?.updated_at || 0) - Number(projects[b]?.updated_at || 0));
      for (const key of keys.slice(0, keys.length - MAX_PROJECTS)) delete projects[key];
    }
    try {
      backing.write(state);
    } catch (error) {
      log('WARN', 'workspace_project_trust.write_failed', { message: String(error?.message || error).slice(0, 160) });
    }
  }

  // The folder as the store knows it: real path, key and identity. Null when the
  // root is not an existing folder. `born` (JB-351): Linux file systems give a deleted
  // folder's inode to the next one, so a fresh clone at the same path is told apart by its
  // creation time. A file system that keeps none reports zero or the change time: left out.
  function resolveRoot(root) {
    if (typeof root !== 'string' || root.trim() === '') return null;
    try {
      const real = (fsImpl.realpathSync.native || fsImpl.realpathSync)(root);
      const stat = fsImpl.statSync(real, { bigint: true });
      if (!stat.isDirectory()) return null;
      return {
        real,
        key: rootKey(real, platform),
        identity: { device_id: String(stat.dev), inode: String(stat.ino),
          ...(stat.birthtimeNs > 0n && stat.birthtimeNs !== stat.ctimeNs ? { born: String(stat.birthtimeNs) } : {}) },
      };
    } catch (_error) {
      return null;
    }
  }

  // The stored record for this folder, or null. A record whose identity is another
  // folder's (the path was reused) is not this project's record.
  function recordFor(resolved) {
    const record = readState().projects[resolved.key];
    if (!record || typeof record !== 'object') return null;
    const identity = record.identity || {};
    if (identity.device_id !== resolved.identity.device_id || identity.inode !== resolved.identity.inode) return null;
    // A record saved before `born` was kept has none, and gets it at its next change.
    if (identity.born && resolved.identity.born && identity.born !== resolved.identity.born) return null;
    return record;
  }

  function environmentOf(record) {
    const normalized = normalizeEnvironment(record?.environment);
    return normalized.ok ? normalized.value : { kind: 'none' };
  }

  function grantsOf(record) {
    const trust = record?.trust;
    return trust && typeof trust === 'object' && !Array.isArray(trust) ? trust : {};
  }

  // Applies `change(record)` to this folder's record (created when absent) and saves.
  function mutate(resolved, change) {
    const existing = recordFor(resolved);
    const record = {
      root: resolved.real,
      identity: resolved.identity,
      environment: environmentOf(existing),
      trust: { ...grantsOf(existing) },
      updated_at: now(),
    };
    for (const name of Object.keys(SECTIONS)) {
      const section = copySection(existing?.[name]);
      if (Object.keys(section).length > 0) record[name] = section;
    }
    change(record);
    readState().projects[resolved.key] = record;
    writeState();
    return record;
  }

  // sha256 (and line count, for the prompt that shows the file) of a file whose real path
  // stays inside the root (symlinks and junctions resolved first), or the code that says
  // why it cannot be read.
  function containedIn(realRoot, realFile) {
    const impl = platform === 'win32' ? path.win32 : path.posix;
    const relative = impl.relative(realRoot, realFile);
    return Boolean(relative) && !relative.startsWith('..') && !impl.isAbsolute(relative);
  }

  async function hashContained(resolved, relativePath, withBytes = false) {
    let realFile;
    try {
      realFile = await fsImpl.promises.realpath(path.resolve(resolved.real, relativePath));
    } catch (error) {
      return { ok: false, code: error?.code === 'ENOENT' ? 'not_found' : 'unreadable' };
    }
    if (!containedIn(resolved.real, realFile)) return { ok: false, code: 'outside_root' };
    try {
      const stat = await fsImpl.promises.stat(realFile);
      if (!stat.isFile()) return { ok: false, code: 'not_a_file' };
      if (stat.size > MAX_HASHED_BYTES) return { ok: false, code: 'too_large' };
      const bytes = await fsImpl.promises.readFile(realFile);
      if (bytes.length > MAX_HASHED_BYTES) return { ok: false, code: 'too_large' };
      const hashed = { ok: true, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), lines: countLines(bytes) };
      return withBytes ? { ...hashed, bytes } : hashed;
    } catch (_error) {
      return { ok: false, code: 'unreadable' };
    }
  }

  // What a hashed class is about: the file, and for a setup script how it is run.
  function subjectOf(cls, record, options) {
    if (cls === 'setup_script') {
      const environment = environmentOf(record);
      return environment.kind === 'script'
        ? { path: environment.path, shell: environment.shell, args: environment.args }
        : null;
    }
    const relative = normalizeRelativePath(options?.path === undefined ? DEFAULT_DEVCONTAINER_PATH : options.path);
    return relative ? { path: relative } : null;
  }

  function grantMatchesSubject(cls, grant, subject) {
    if (grant.path !== subject.path) return false;
    return cls !== 'setup_script' || (grant.shell === subject.shell && sameArgs(grant.args, subject.args));
  }

  function dropGrant(resolved, cls, reason) {
    mutate(resolved, (record) => { delete record.trust[cls]; });
    log('INFO', 'workspace_project_trust.revoked', { cls, reason });
  }

  /** The project's environment setting; `{ kind: 'none' }` when nothing is stored. */
  function getEnvironment(root) {
    // Nothing stored for any project (every user until they choose a file): no disk
    // access for the root at all.
    if (Object.keys(readState().projects).length === 0) return { kind: 'none' };
    const resolved = resolveRoot(root);
    return resolved ? environmentOf(recordFor(resolved)) : { kind: 'none' };
  }

  function setEnvironment(root, setting) {
    const resolved = resolveRoot(root);
    if (!resolved) return { ok: false, code: 'no_root' };
    const normalized = normalizeEnvironment(setting);
    if (!normalized.ok) return normalized;
    mutate(resolved, (record) => { record.environment = normalized.value; });
    log('INFO', 'workspace_project_trust.environment_set', { kind: normalized.value.kind });
    return { ok: true, environment: normalized.value };
  }

  /**
   * Whether `cls` is trusted for this project now. For a hashed class the file is read
   * and hashed on every call; a grant whose file, shell or arguments changed is removed.
   * @returns {Promise<{ trusted: boolean, reason: string, sha256?: string, lines?: number, subject?: object }>}
   */
  async function check(root, cls, options = {}) {
    if (!TRUST_CLASSES.includes(cls)) throw new TypeError(`Unknown trust class: ${String(cls)}`);
    const resolved = resolveRoot(root);
    if (!resolved) return { trusted: false, reason: 'no_root' };
    const record = recordFor(resolved);
    const grant = grantsOf(record)[cls];
    if (!HASHED_CLASSES.has(cls)) {
      return grant ? { trusted: true, reason: 'trusted' } : { trusted: false, reason: 'never_confirmed' };
    }
    const subject = subjectOf(cls, record, options);
    if (!subject) return { trusted: false, reason: 'no_subject' };
    const hashed = await hashContained(resolved, subject.path);
    if (!hashed.ok) return { trusted: false, reason: hashed.code, subject };
    const answer = { sha256: hashed.sha256, lines: hashed.lines, subject };
    if (!grant || typeof grant !== 'object') return { trusted: false, reason: 'never_confirmed', ...answer };
    if (!grantMatchesSubject(cls, grant, subject)) {
      dropGrant(resolved, cls, 'setting_changed');
      return { trusted: false, reason: 'setting_changed', ...answer };
    }
    if (grant.sha256 !== hashed.sha256) {
      dropGrant(resolved, cls, 'hash_changed');
      return { trusted: false, reason: 'hash_changed', ...answer };
    }
    return { trusted: true, reason: 'trusted', ...answer };
  }

  /**
   * Records the owner's confirmation. For a hashed class `sha256` is the hash the
   * prompt showed: a file that changed since is refused, so the grant is always for
   * the bytes the owner was shown.
   */
  async function confirm(root, cls, options = {}) {
    if (!TRUST_CLASSES.includes(cls)) throw new TypeError(`Unknown trust class: ${String(cls)}`);
    const resolved = resolveRoot(root);
    if (!resolved) return { ok: false, code: 'no_root' };
    const grant = { at: now() };
    if (HASHED_CLASSES.has(cls)) {
      if (typeof options.sha256 !== 'string' || !SHA256_RE.test(options.sha256)) return { ok: false, code: 'bad_hash' };
      const subject = subjectOf(cls, recordFor(resolved), options);
      if (!subject) return { ok: false, code: 'no_subject' };
      const hashed = await hashContained(resolved, subject.path);
      if (!hashed.ok) return { ok: false, code: hashed.code };
      if (hashed.sha256 !== options.sha256) return { ok: false, code: 'hash_mismatch' };
      // The setting can change while the file is hashed: grant what was hashed only
      // if it is still the subject.
      const current = subjectOf(cls, recordFor(resolved), options);
      if (!current || !grantMatchesSubject(cls, subject, current)) return { ok: false, code: 'setting_changed' };
      Object.assign(grant, subject, { sha256: hashed.sha256 });
    }
    mutate(resolved, (record) => { record.trust[cls] = grant; });
    log('INFO', 'workspace_project_trust.confirmed', { cls });
    return { ok: true };
  }

  function revoke(root, cls) {
    if (!TRUST_CLASSES.includes(cls)) throw new TypeError(`Unknown trust class: ${String(cls)}`);
    const resolved = resolveRoot(root);
    if (!resolved) return { ok: false, code: 'no_root' };
    if (grantsOf(recordFor(resolved))[cls]) dropGrant(resolved, cls, 'owner');
    return { ok: true };
  }

  /** A copy of one of the folder's sections (`hooks`, `specialists`); `{}` when it is empty. */
  function readSection(root, name) {
    if (!Object.hasOwn(SECTIONS, name)) throw new TypeError(`Unknown trust section: ${String(name)}`);
    if (Object.keys(readState().projects).length === 0) return {};
    const resolved = resolveRoot(root);
    return resolved ? copySection(recordFor(resolved)?.[name]) : {};
  }

  /** Applies `change(map)` to one section and saves. */
  function updateSection(root, name, change) {
    if (!Object.hasOwn(SECTIONS, name)) throw new TypeError(`Unknown trust section: ${String(name)}`);
    const resolved = resolveRoot(root);
    if (!resolved) return { ok: false, code: 'no_root' };
    const section = copySection(recordFor(resolved)?.[name]);
    change(section);
    // Refused rather than trimmed: dropping an entry would forget a guard.
    if (Object.keys(section).length > SECTIONS[name]) return { ok: false, code: 'too_many' };
    mutate(resolved, (record) => {
      if (Object.keys(section).length > 0) record[name] = section;
      else delete record[name];
    });
    return { ok: true };
  }

  /** The contained hash of one root-relative file; `withBytes` adds the bytes that were hashed. */
  async function hashFile(root, relativePath, { withBytes = false } = {}) {
    const resolved = resolveRoot(root);
    if (!resolved) return { ok: false, code: 'no_root' };
    const relative = normalizeRelativePath(relativePath);
    return relative ? hashContained(resolved, relative, withBytes) : { ok: false, code: 'bad_path' };
  }

  /** `hashFile` for a caller that cannot wait (a specialist's status, row 257 Wave 6): the same rules, no bytes. */
  function hashFileSync(root, relativePath) {
    const resolved = resolveRoot(root);
    const relative = resolved && normalizeRelativePath(relativePath);
    if (!relative) return { ok: false, code: resolved ? 'bad_path' : 'no_root' };
    try {
      const realFile = (fsImpl.realpathSync.native || fsImpl.realpathSync)(path.resolve(resolved.real, relative));
      if (!containedIn(resolved.real, realFile)) return { ok: false, code: 'outside_root' };
      const stat = fsImpl.statSync(realFile);
      if (!stat.isFile()) return { ok: false, code: 'not_a_file' };
      const bytes = stat.size > MAX_HASHED_BYTES ? null : fsImpl.readFileSync(realFile);
      if (!bytes || bytes.length > MAX_HASHED_BYTES) return { ok: false, code: 'too_large' };
      return { ok: true, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
    } catch (error) { return { ok: false, code: error?.code === 'ENOENT' ? 'not_found' : 'unreadable' }; }
  }

  /** Forgets every confirmation for the project; the environment setting stays. */
  function forgetTrust(root) {
    const resolved = resolveRoot(root);
    if (!resolved) return { ok: false, code: 'no_root' };
    const record = recordFor(resolved);
    if (Object.keys(grantsOf(record)).length > 0 || Object.keys(SECTIONS).some((name) => record?.[name] !== undefined)) {
      mutate(resolved, (next) => { next.trust = {}; for (const name of Object.keys(SECTIONS)) delete next[name]; });
      log('INFO', 'workspace_project_trust.forgotten', {});
    }
    return { ok: true };
  }

  /** What the owner may be shown: the setting and which classes are confirmed, and when. */
  function describe(root) {
    const resolved = resolveRoot(root);
    const record = resolved ? recordFor(resolved) : null;
    const trust = {};
    for (const cls of TRUST_CLASSES) {
      const grant = grantsOf(record)[cls];
      if (grant && typeof grant === 'object') {
        trust[cls] = { at: Number(grant.at) || 0, ...(typeof grant.path === 'string' ? { path: grant.path } : {}) };
      }
    }
    return { environment: environmentOf(record), trust };
  }

  return Object.freeze({
    getEnvironment, setEnvironment, check, confirm, revoke, forgetTrust, describe,
    readHooks: (root) => readSection(root, 'hooks'), updateHooks: (root, change) => updateSection(root, 'hooks', change),
    readSection, updateSection, hashFile, hashFileSync,
  });
}

module.exports = {
  DEFAULT_DEVCONTAINER_PATH,
  ENVIRONMENT_KINDS,
  MAX_PROJECTS,
  SHELLS,
  TRUST_CLASSES,
  createProjectTrustStore,
  normalizeEnvironment,
  normalizeRelativePath,
};
