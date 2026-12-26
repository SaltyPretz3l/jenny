'use strict';

// Row 145 E1: admin-only "Prepare dependencies" on a Team host. Stages a project's package lists (five fixed names,
// from the top folder, or from the one folder directly under it that has them; plain files only) into the profile, audits the start first, then runs the one networked build
// container (services/execution/docker-dep-builder.js) in the background and keeps one state document per project.
// Nothing here spawns a process: only the launcher's `_run` does, and only `docker`. A failed or interrupted prepare
// is never re-run by itself. Logs and audit entries carry ids, counts and reason words only.

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const { hostFailure } = require('../../api-contract');
const { LIMITS } = require('../collab-contract');
const { ID_PATTERNS } = require('../ids');
const { isProjectId } = require('../member-schema');
const { createKeyedJsonStore } = require('../project-doc-store');
const { safeLogger } = require('../safe-logger');
const { logCode } = require('../../../services/host/durable-json');
const { removeTree } = require('../../../services/fs-remove-no-follow');
const { runDepBuilder } = require('../../../services/execution/docker-dep-builder');

const SCHEMA_VERSION = 1;
const STATE_MAX_BYTES = 8 * 1024;
const MANIFEST_NAMES = Object.freeze(['package.json', 'package-lock.json', 'requirements.txt', 'requirements-dev.txt', 'pyproject.toml']);
const STAGES_MAX = 32;
const CHILDREN_MAX = 256;
const STATUS_CACHE_MAX = 64;
const FOLDER_TTL_MS = 10 * 1000;
const DOCS_MAX = 4096;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const HEX64 = /^[a-f0-9]{64}$/u;
const DEPS_ID = /^[a-f0-9]{16}$/u;
const IMAGE = /^sha256:[a-f0-9]{64}$/u;
const STATE_FILE = /^(project_[A-Za-z0-9_-]{1,128})\.json$/u;
const DOC_KEYS = 'digest,kept,prepared_at,prepared_by,reason,schema_version,started_at,state';
const KEPT_KEYS = 'digest,prepared_at,prepared_by';
const DEP_REASONS = Object.freeze([
  'team_dep_busy', 'team_dep_no_manifests', 'team_dep_manifest_ambiguous', 'team_dep_manifest_invalid',
  'team_dep_manifests_too_large', 'team_dep_timeout', 'team_dep_cancelled', 'team_dep_npm_failed', 'team_dep_pip_failed', 'team_dep_setup_failed',
  'team_dep_failed', 'team_dep_too_large', 'team_dep_interrupted', 'team_dep_stage_invalid',
]);
const REASON_SET = new Set(DEP_REASONS);
const NONE = Object.freeze({ state: 'none', prepared_at: null, prepared_by: null, reason: null });

const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isTime = (value) => Number.isSafeInteger(value) && value >= 0;
const isMember = (value) => typeof value === 'string' && ID_PATTERNS.member.test(value);
const orNull = (value, check) => value === null || check(value);
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const refusal = (reason, kind = 'invalid') => Object.assign(new Error(reason), { depReason: reason, depKind: kind });

function validKept(kept) {
  return kept === null || (isRecord(kept) && Object.keys(kept).sort().join(',') === KEPT_KEYS
    && HEX64.test(kept.digest) && isTime(kept.prepared_at) && isMember(kept.prepared_by));
}

function validateState(doc) {
  if (!isRecord(doc)) return { ok: false, reason: 'shape_invalid' };
  // A newer schema is set aside like a broken file (fails closed, reads as none).
  if (doc.schema_version !== SCHEMA_VERSION) return { ok: false, reason: 'schema_unsupported' };
  const shaped = Object.keys(doc).sort().join(',') === DOC_KEYS
    && ['running', 'ready', 'failed'].includes(doc.state)
    && orNull(doc.digest, (value) => HEX64.test(value)) && orNull(doc.started_at, isTime)
    && orNull(doc.prepared_at, isTime) && orNull(doc.prepared_by, isMember)
    && orNull(doc.reason, (value) => REASON_SET.has(value)) && validKept(doc.kept);
  if (!shaped) return { ok: false, reason: 'shape_invalid' };
  const states = {
    running: doc.started_at !== null && isMember(doc.prepared_by) && doc.reason === null,
    ready: HEX64.test(doc.digest ?? '') && isTime(doc.prepared_at) && isMember(doc.prepared_by)
      && doc.reason === null && doc.kept === null,
    failed: doc.reason !== null,
  };
  return states[doc.state] ? { ok: true } : { ok: false, reason: 'shape_invalid' };
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.isFile() && b.isFile() && b.nlink === 1;
}

// One manifest read through a handle whose identity matches the lstat that admitted it. Never follows a link.
function readManifest(file, before) {
  const flags = fs.constants.O_RDONLY | (process.platform === 'win32' ? 0 : fs.constants.O_NOFOLLOW);
  const fd = fs.openSync(file, flags);
  try {
    if (!sameFile(before, fs.fstatSync(fd))) throw refusal('team_dep_manifest_invalid');
    const data = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < data.length) {
      const read = fs.readSync(fd, data, offset, data.length - offset, offset);
      if (!read) throw refusal('team_dep_manifest_invalid');
      offset += read;
    }
    if (fs.readSync(fd, Buffer.alloc(1), 0, 1, offset) !== 0) throw refusal('team_dep_manifest_invalid');
    if (!sameFile(before, fs.fstatSync(fd))) throw refusal('team_dep_manifest_invalid');
    return data;
  } finally {
    fs.closeSync(fd);
  }
}

// The package lists a build can install from: npm with its lock file, or a pip requirements file.
const installable = (has) => (has('package.json') && has('package-lock.json'))
  || has('requirements.txt') || has('requirements-dev.txt');

// Whether a folder is a candidate: it holds an installable set, or one of the five names that is not a plain
// single-link file (so the read refuses it instead of passing it by).
function probeManifests(dir) {
  const present = new Set();
  let bad = false;
  for (const name of MANIFEST_NAMES) {
    let stat;
    try { stat = fs.lstatSync(path.join(dir, name)); } catch (error) {
      if (error?.code === 'ENOENT') continue;
      throw refusal('team_dep_manifest_invalid');
    }
    present.add(name);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) bad = true;
  }
  return bad || installable((name) => present.has(name));
}

// The folder the package lists are read from: the project's top folder when it has them, otherwise the one folder
// directly under it that does (imported repositories land one level down). Two such folders are ambiguous; a link,
// a junction or anything that is not a real folder directly under the top folder is never looked into.
function manifestFolder(folder) {
  try {
    if (typeof folder !== 'string' || !path.isAbsolute(folder)) throw refusal('team_dep_manifest_invalid');
    const root = path.resolve(folder);
    const rootStat = fs.lstatSync(root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || path.resolve(fs.realpathSync(root)) !== root) {
      throw refusal('team_dep_manifest_invalid');
    }
    if (probeManifests(root)) return root;
    const hits = [];
    const listing = fs.opendirSync(root);
    try {
      for (let seen = 0, entry = listing.readSync(); entry; entry = listing.readSync()) {
        seen += 1;
        if (seen > CHILDREN_MAX) throw refusal('team_dep_manifest_invalid');
        const child = path.join(root, entry.name);
        const stat = fs.lstatSync(child);
        if (!stat.isDirectory() || stat.isSymbolicLink() || path.resolve(fs.realpathSync(child)) !== child) continue;
        if (probeManifests(child)) hits.push(child);
      }
    } finally {
      listing.closeSync();
    }
    if (hits.length > 1) throw refusal('team_dep_manifest_ambiguous');
    if (!hits.length) throw refusal('team_dep_no_manifests');
    return hits[0];
  } catch (error) {
    if (error?.depReason) throw error;
    throw refusal('team_dep_manifest_invalid');
  }
}

// The chosen folder's package lists: only the five names, only directly in it, only plain single-link files,
// at most DEP_MANIFESTS_MAX_BYTES together. Throws a refusal; anything unexpected is team_dep_manifest_invalid.
function readManifestsIn(root) {
  try {
    const files = [];
    let total = 0;
    for (const name of MANIFEST_NAMES) {
      const file = path.join(root, name);
      let before;
      try { before = fs.lstatSync(file); } catch (error) {
        if (error?.code === 'ENOENT') continue;
        throw refusal('team_dep_manifest_invalid');
      }
      if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) throw refusal('team_dep_manifest_invalid');
      total += before.size;
      if (total > LIMITS.DEP_MANIFESTS_MAX_BYTES) throw refusal('team_dep_manifests_too_large', 'limit');
      const data = readManifest(file, before);
      const after = fs.lstatSync(file);
      if (!sameFile(before, after) || after.mtimeMs !== before.mtimeMs) throw refusal('team_dep_manifest_invalid');
      files.push({ name, data });
    }
    if (!installable((name) => files.some((file) => file.name === name))) throw refusal('team_dep_no_manifests');
    const lines = files.map(({ name, data }) => `${name}\0${data.length}\0${sha256(data)}\n`).sort();
    return { files, digest: sha256(lines.join('')) };
  } catch (error) {
    if (error?.depReason) throw error;
    throw refusal('team_dep_manifest_invalid');
  }
}

const readManifests = (folder) => readManifestsIn(manifestFolder(folder));

// The chosen folder and each present package list as one comparable string, or null when any identity part is missing.
// Names only, no opens: a match means "nothing changed since the digest was taken".
function folderIdentityKey(dir) {
  const parts = [dir];
  for (const name of ['', ...MANIFEST_NAMES]) {
    let stat = null;
    try { stat = fs.lstatSync(path.join(dir, name), { bigint: true }); } catch (error) {
      if (error?.code !== 'ENOENT') return null;
    }
    if (!stat) {
      if (name === '') return null;
      parts.push(name + '-');
      continue;
    }
    const identity = [stat.dev, stat.ino, stat.size, stat.mtimeNs];
    if (identity.some((part) => part === undefined || part === null)) return null;
    parts.push(name + ':' + identity.join(':'));
  }
  return parts.join('|');
}

function createDepPrepare({
  profileDir, launcher, imageId, locate, gate, audit, announce, builder = runDepBuilder, depsIdOf,
  clock = Date.now, logger = null,
} = {}) {
  if (typeof profileDir !== 'string' || !path.isAbsolute(profileDir)) throw new TypeError('createDepPrepare requires profileDir.');
  for (const [name, value] of Object.entries({ launcher, imageId, locate, gate, audit, announce, builder, depsIdOf, clock })) {
    if (typeof value !== 'function') throw new TypeError(`createDepPrepare requires ${name}.`);
  }
  const log = safeLogger(logger);
  const executionRoot = path.join(path.resolve(profileDir), 'team-execution');
  const stageRoot = path.join(executionRoot, 'manifests');
  const store = createKeyedJsonStore({
    userDataPath: executionRoot, dir: 'deps', maxBytes: STATE_MAX_BYTES, validate: validateState,
    empty: () => null, logName: 'team_dep_prepare', logger,
  });
  let current = null;
  let disposed = false;
  // JB-018: the last digest per project, keyed by the identity of the chosen folder and its package lists, least
  // recently read out first. The chosen folder itself is reused for FOLDER_TTL_MS, so a status read does not list the
  // project's top folder each time; start always chooses and reads afresh. A copy that keeps size and mtime (cp -p)
  // can read as unchanged until the next start: the status may say ready, the build reads the files in full.
  const statusCache = new Map();
  const currentDigest = (projectId, folder) => {
    const hit = statusCache.get(projectId);
    const chosen = hit && hit.folder === folder && hit.until > clock() ? hit.chosen : manifestFolder(folder);
    const key = folderIdentityKey(chosen);
    statusCache.delete(projectId);
    if (hit && key && hit.key === key && hit.chosen === chosen) {
      statusCache.set(projectId, hit);
      return hit.digest;
    }
    const { digest } = readManifestsIn(chosen);
    if (key) {
      statusCache.set(projectId, { folder, chosen, until: clock() + FOLDER_TTL_MS, key, digest });
      while (statusCache.size > STATUS_CACHE_MAX) statusCache.delete(statusCache.keys().next().value);
    }
    return digest;
  };

  const readState = (projectId) => {
    const got = store.readDoc(projectId);
    return got.ok && got.doc ? got.doc : null;
  };
  const writeState = (projectId, doc) => store.writeDoc(projectId, { schema_version: SCHEMA_VERSION, ...doc }) === 'ok';
  const tell = (projectId) => {
    try { announce(projectId); } catch { log('WARN', 'team_dep_prepare.announce_failed', { project_id: projectId }); }
  };
  // The set still in the volume: a ready document's, or the one a failure before the container started kept.
  const inVolume = (doc) => {
    if (doc?.state === 'ready') return { digest: doc.digest, prepared_at: doc.prepared_at, prepared_by: doc.prepared_by };
    return doc?.state === 'failed' ? doc.kept : null;
  };
  const depsIdFor = (projectId) => {
    const value = depsIdOf(projectId);
    return typeof value === 'string' && DEPS_ID.test(value) ? value : null;
  };

  function ensureStageRoot() {
    fs.mkdirSync(stageRoot, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(stageRoot);
    if (!stat.isDirectory() || stat.isSymbolicLink() || path.resolve(fs.realpathSync(stageRoot)) !== stageRoot) {
      throw refusal('team_dep_stage_invalid', 'unavailable');
    }
  }

  // Readable by the container's UID 10001 (directory 0755, files 0444); the folder under it is the profile's.
  function writeStage(files) {
    ensureStageRoot();
    const directory = path.join(stageRoot, randomUUID());
    fs.mkdirSync(directory, { mode: 0o755 });
    try {
      if (process.platform !== 'win32') fs.chmodSync(directory, 0o755);
      for (const { name, data } of files) {
        const fd = fs.openSync(path.join(directory, name), 'wx', 0o444);
        try {
          for (let offset = 0; offset < data.length;) offset += fs.writeSync(fd, data, offset, data.length - offset);
          if (process.platform !== 'win32') fs.fchmodSync(fd, 0o444);
          fs.fsyncSync(fd);
        } finally { fs.closeSync(fd); }
      }
    } catch (error) {
      removeStage(directory).catch(() => {});
      throw error;
    }
    return directory;
  }

  async function removeStage(directory) {
    const resolved = path.resolve(directory);
    if (path.dirname(resolved) !== stageRoot || !UUID.test(path.basename(resolved))) throw refusal('team_dep_stage_invalid');
    let stat;
    try { stat = fs.lstatSync(resolved); } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw refusal('team_dep_stage_invalid');
    await removeTree(resolved);
  }

  async function finishAudit(job, ok) {
    try {
      const written = await audit({
        kind: 'env_prepare_finished', project_id: job.projectId, actor_member_id: job.actor,
        detail: { ok: ok ? 1 : 0, duration_ms: Math.max(0, clock() - job.startedAt), manifests: job.manifests },
      });
      if (written?.ok !== true) log('WARN', 'team_dep_prepare.audit_failed', { project_id: job.projectId });
    } catch {
      log('WARN', 'team_dep_prepare.audit_failed', { project_id: job.projectId });
    }
  }

  async function settle(job) {
    let outcome;
    let close = null; // the host's record of this build: told whether its container is confirmed gone (JB-499)
    let gone = true;
    try {
      close = job.track?.() ?? null;
      const result = await builder({
        launcher: job.launcher, imageId: job.imageId, manifestsDirectory: job.stage, depsId: job.depsId,
        signal: job.controller.signal, timeoutMs: LIMITS.DEP_PREPARE_MAX_SECONDS * 1000,
      });
      outcome = result?.status === 'ready' ? { ok: true } : { ok: false, reason: 'team_dep_failed', touched: true };
    } catch (error) {
      gone = error?.cleanupUnconfirmed !== true;
      const cause = typeof error?.reason === 'string' ? logCode(error.reason) : 'error_uncoded';
      const reason = REASON_SET.has(error?.reason) ? error.reason : 'team_dep_failed';
      log('WARN', 'team_dep_prepare.failed', { project_id: job.projectId, reason, cause });
      outcome = { ok: false, reason, touched: error?.depsTouched !== false };
    }
    try { close?.(gone); } catch { log('WARN', 'team_dep_prepare.receipt_failed', { project_id: job.projectId }); }
    try { await removeStage(job.stage); } catch (error) {
      log('WARN', 'team_dep_prepare.stage_remove_failed', { project_id: job.projectId, reason: logCode(error?.depReason ?? error) });
    }
    if (!job.removed) {
      const doc = outcome.ok
        ? { state: 'ready', digest: job.digest, started_at: job.startedAt, prepared_at: clock(), prepared_by: job.actor, reason: null, kept: null }
        : { state: 'failed', digest: null, started_at: job.startedAt, prepared_at: null, prepared_by: job.actor,
          reason: outcome.reason, kept: outcome.touched ? null : job.earlier };
      if (!writeState(job.projectId, doc)) log('WARN', 'team_dep_prepare.state_write_failed', { project_id: job.projectId });
    }
    await finishAudit(job, outcome.ok);
    if (current === job) current = null;
    if (!job.removed) tell(job.projectId);
  }

  async function start(projectId, actor) {
    const member = typeof actor === 'string' ? actor : actor?.member_id;
    if (!isProjectId(projectId) || !isMember(member)) return hostFailure('invalid', 'invalid_command_parameters');
    const gated = await gate(projectId);
    if (gated?.ok !== true) return isRecord(gated) && gated.ok === false ? gated : hostFailure('unavailable', 'team_execution_unavailable');
    const live = launcher();
    const image = imageId();
    if (disposed || !live || typeof image !== 'string' || !IMAGE.test(image)) return hostFailure('unavailable', 'team_execution_unavailable');
    if (current) return hostFailure('conflict', 'team_dep_busy');
    // Reserved before the next await: one prepare at a time on the host.
    const job = {
      projectId, actor: member, launcher: live, imageId: image, controller: new AbortController(),
      startedAt: clock(), removed: false, done: null, stage: null, manifests: 0,
    };
    current = job;
    const release = (failure) => {
      if (current === job) current = null;
      return failure;
    };
    try {
      // Asked again now that the prepare is reserved: a command admitted while the first answer was awaited refuses here.
      const again = await gate(projectId);
      if (again?.ok !== true) return release(isRecord(again) && again.ok === false ? again : hostFailure('unavailable', 'team_execution_unavailable'));
      const depsId = depsIdFor(projectId);
      const folder = await locate(projectId);
      if (!depsId || !folder) return release(hostFailure('unavailable', 'team_execution_unavailable'));
      const read = readManifests(folder);
      if (disposed) return release(hostFailure('unavailable', 'team_execution_unavailable'));
      const started = await Promise.resolve()
        .then(() => audit({ kind: 'env_prepare_started', project_id: projectId, actor_member_id: member }))
        .catch(() => null);
      if (started?.ok !== true) return release(hostFailure('unavailable', 'team_audit_unavailable'));
      // The host stopped or the project was deleted while the audit was written: no container starts.
      if (disposed || job.removed) {
        await finishAudit(job, false);
        return release(hostFailure('unavailable', 'team_execution_unavailable'));
      }
      Object.assign(job, { track: again.track, depsId, digest: read.digest, manifests: read.files.length, earlier: inVolume(readState(projectId)) });
      try {
        job.stage = writeStage(read.files);
      } catch (error) {
        log('WARN', 'team_dep_prepare.stage_failed', { project_id: projectId, reason: logCode(error?.depReason ?? error) });
        await finishAudit(job, false);
        return release(hostFailure('persistence', 'team_dep_failed', '', true));
      }
      const running = { state: 'running', digest: null, started_at: job.startedAt, prepared_at: null, prepared_by: member, reason: null, kept: job.earlier };
      if (!writeState(projectId, running)) {
        await removeStage(job.stage).catch(() => {});
        await finishAudit(job, false);
        return release(hostFailure('persistence', 'team_dep_failed', '', true));
      }
      tell(projectId);
      job.done = settle(job).catch(() => {
        if (current === job) current = null;
        log('WARN', 'team_dep_prepare.settle_failed', { project_id: projectId });
      });
      return { ok: true, deps: stateOf(projectId) };
    } catch (error) {
      if (error?.depReason) return release(hostFailure(error.depKind, error.depReason));
      log('WARN', 'team_dep_prepare.start_failed', { project_id: projectId, reason: logCode(error) });
      return release(hostFailure('unavailable', 'team_execution_unavailable'));
    }
  }

  function stateOf(projectId) {
    try {
      if (!isProjectId(projectId)) return { ...NONE };
      const doc = readState(projectId);
      if (!doc) return { ...NONE };
      if (doc.state === 'running') return { state: 'running', prepared_at: null, prepared_by: doc.prepared_by, reason: null };
      if (doc.state === 'failed') {
        return { state: 'failed', prepared_at: doc.kept?.prepared_at ?? null, prepared_by: doc.kept?.prepared_by ?? null, reason: doc.reason };
      }
      let fresh = false;
      try {
        const folder = locate(projectId);
        fresh = typeof folder === 'string' && currentDigest(projectId, folder) === doc.digest;
      } catch { fresh = false; }
      return { state: fresh ? 'ready' : 'stale', prepared_at: doc.prepared_at, prepared_by: doc.prepared_by, reason: null };
    } catch {
      return { ...NONE };
    }
  }

  function readyDeps(projectId) {
    try {
      if (!isProjectId(projectId) || !inVolume(readState(projectId))) return null;
      const live = launcher();
      const depsId = depsIdFor(projectId);
      if (!live || !depsId) return null;
      const volume = live.depsVolumeName(depsId);
      return typeof volume === 'string' && volume ? { depsId, volume } : null;
    } catch {
      return null;
    }
  }

  async function reconcile() {
    if (current) return hostFailure('conflict', 'team_dep_busy');
    let interrupted = 0;
    let entries = [];
    try { entries = fs.readdirSync(store.root, { withFileTypes: true }).slice(0, DOCS_MAX); } catch (error) {
      if (error?.code !== 'ENOENT') log('WARN', 'team_dep_prepare.list_failed', { reason: logCode(error) });
    }
    for (const entry of entries) {
      const match = entry.isFile() ? STATE_FILE.exec(entry.name) : null;
      if (!match || !isProjectId(match[1])) continue;
      const doc = readState(match[1]);
      if (doc?.state !== 'running') continue;
      const failed = { state: 'failed', digest: null, started_at: doc.started_at, prepared_at: null, prepared_by: doc.prepared_by,
        reason: 'team_dep_interrupted', kept: null };
      if (writeState(match[1], failed)) interrupted += 1;
      else log('WARN', 'team_dep_prepare.state_write_failed', { project_id: match[1] });
    }
    let removed = 0;
    try {
      let stat = null;
      try { stat = fs.lstatSync(stageRoot); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
      if (stat) {
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw refusal('team_dep_stage_invalid');
        const stages = fs.readdirSync(stageRoot, { withFileTypes: true });
        if (stages.length > STAGES_MAX) throw refusal('team_dep_stage_invalid');
        for (const entry of stages) {
          if (!UUID.test(entry.name) || !entry.isDirectory() || entry.isSymbolicLink()) throw refusal('team_dep_stage_invalid');
        }
        for (const entry of stages) {
          await removeStage(path.join(stageRoot, entry.name));
          removed += 1;
        }
      }
    } catch (error) {
      log('WARN', 'team_dep_prepare.reconcile_failed', { reason: logCode(error?.depReason ?? error), interrupted, removed });
      return hostFailure('unavailable', 'team_dep_stage_invalid');
    }
    if (interrupted || removed) log('INFO', 'team_dep_prepare.reconciled', { interrupted, removed });
    return { ok: true, interrupted, removed };
  }

  function removeProject(projectId) {
    if (!isProjectId(projectId)) return false;
    if (current?.projectId === projectId) {
      current.removed = true;
      current.controller.abort();
    }
    statusCache.delete(projectId);
    return store.remove(projectId);
  }

  async function dispose() {
    disposed = true;
    const job = current;
    if (!job) return;
    job.controller.abort();
    await job.done;
  }

  /** True while a prepare of this project is reserved or running (memory first, then its state document; any doubt is true). */
  function busyFor(projectId) {
    if (current?.projectId === projectId) return true;
    try { return readState(projectId)?.state === 'running'; } catch { return true; }
  }

  return Object.freeze({ start, stateOf, readyDeps, reconcile, removeProject, busy: () => current !== null, busyFor, dispose });
}

module.exports = { createDepPrepare, DEP_REASONS, MANIFEST_NAMES };
