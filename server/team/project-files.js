'use strict';

// Upload into and download from a team project's folder (TEAM_PROJECTS_SPEC "Upload and download", slice
// 3-8b). The commands are team.project.upload.{begin,status,commit,discard} and team.project.download.manifest;
// the raw part routes (project-file-routes.js) call the route half of this module.
//
// - The router has already run the one authorization function for the command's row (writer to upload,
//   reader to download); begin, commit and a manifest look again after every wait. An upload id or manifest
//   id is bound to the member, device and project that made it, and every use re-checks all three; a
//   forged or foreign id answers as a missing one. `recheck()` (the project-change and membership
//   subscribers) drops every upload and manifest whose member is now refused as forbidden, missing or
//   deleting, and their staged bytes; a doubt (the store closed, an authorization error) drops nothing.
// - An upload always makes one new top-level folder (`folder_name`), absent at begin and again at install.
// - E69 (owner, 2026-11-14): a `folder_name` or any file path segment on the sensitive list (path-segments.js
//   SENSITIVE_NAMES: .git, .github, .vscode, .env, .jenny, case folded) answers `team_project_path_invalid` at
//   begin, before the measure and before a byte is staged; the download listing never offers one.
// - begin runs on the host's one project chain (team-project-commands.js `serialized`). commit hashes the
//   staged bytes off the chain, then takes it for the re-check, the turn rule, the quota re-check and the
//   install; the staging cleanup runs after the chain is released. commit is refused while a turn runs in any
//   conversation of the project: checked before the hash, on the chain, again after the measure and last before the
//   rename (a turn does not run on this chain). A project being deleted refuses everything here.
// - Quotas: project-quota.js. Manifests, their audit and the part reads: project-manifests.js.
// - `files_uploaded` is appended after an install (a failed append is logged, the upload stands).
// - `team_upload_progress` goes to the uploading member only, live (ephemeral), at most once a second.
// - Every platform offers file transfer (Windows since slice 3-8c). A host with no transfer core (no projects root,
//   a staging root refused, or a Windows volume that fails file-checks.js's probe: team-project-files.js) answers
//   `team_project_files_unavailable` everywhere.
//
// Answers, events, logs and audit entries carry ids, counts and byte totals: never a file name or path, except
// the manifest page, which hands the reader the relative paths of the files it may download, and the reader view's
// two answers below.
//
// Row 175 wave 5, the reader view (team.project.files.list and team.project.files.read, row project.files.read, a
// reader on an active team project): no receipt, no audit entry (a member who may download every file is told
// nothing new), the same availability and project gate as the manifest. The list is the download listing's files
// (its filters and caps) under an optional folder, with the folders on their way, sorted by path and paged by a
// count cursor; the read is the first 256 KiB of one such file as UTF-8 text (binary when a NUL is in its first
// 8 KiB), through the folders' `readListed`.
//
// Row 175 round 2 (D13): a PNG, JPEG, GIF or WebP file whose first bytes match the type its extension names (both: the
// extension alone never, the bytes alone never) answers { path, size, image: { mime, data_base64 } } with all of its
// bytes, up to 4 MiB; a larger one answers { path, size, too_large: true } and no bytes. The list keeps the walked
// listing of a project for 30 seconds (keyed by the project and the member store's revision, which moves on every
// project change; dropped on an install and on every recheck), so the pages of one listing come from one walk.

const crypto = require('node:crypto');

const { hostFailure } = require('../api-contract');
const { GENERAL_PROJECT_ID } = require('./member-schema');
const { isSensitiveSegment, sensitiveSegment, validateRelativePath } = require('./path-segments');
const { PATH_INVALID, ROOT_UNAVAILABLE, TARGET_EXISTS } = require('./project-folders');
const { storagePreset } = require('./storage-presets');
const { createProjectManifests } = require('./project-manifests');
const { rawAnswer, rawLimit } = require('./project-file-raw');
const { createProjectQuota } = require('./project-quota');
const { safeLogger } = require('./safe-logger');
const { TRANSFER_LIMITS, foldKey, validateManifest } = require('./transfer-manifest');

// Each operation, and whether it is a receipted mutation (the rest are answered without a receipt).
const RECEIPTED = Object.freeze({
  'team.project.upload.begin': true, 'team.project.upload.status': false, 'team.project.upload.commit': true,
  'team.project.upload.discard': false, 'team.project.download.manifest': false,
  'team.project.files.list': false, 'team.project.files.read': false,
});
const OPERATIONS = Object.freeze(Object.keys(RECEIPTED));
const UPLOAD = 'project.files.upload';
const DOWNLOAD = 'project.files.download';
const VIEW = 'project.files.read';
const PROGRESS_EVENT = 'team_upload_progress';
const MIB = 1024 * 1024;
// Decision 4 and the spec's caps; a caller may pass lower values only (a test seam).
const FILE_LIMITS = Object.freeze({
  beginFiles: 2_000, projectBytes: 2048 * MIB, projectFiles: 10_000, allBytes: 8192 * MIB, uploadsPerMember: 2,
  manifestsPerMember: 2, manifestIdleMs: 10 * 60 * 1000, pageSize: 1_000, progressMs: 1_000,
});
const FINISHED_LIMIT = 64;
// Row 175 wave 5: a list page, the bytes a read answers, the prefix searched for a NUL; a caller may pass lower
// values only (a test seam).
const VIEW_LIMITS = Object.freeze({ pageSize: 500, readBytes: 256 * 1024, sniffBytes: 8 * 1024, imageBytes: 4 * MIB });
// Row 175 round 2: how long a walked listing serves pages, and how many projects' listings are kept at once.
const LIST_CACHE_MS = 30_000;
// A first page (a new read, a Refresh, the reload after a turn wrote) takes a walk no older than this; later pages
// keep the walk they started on. A file tool's write does not move the store's revision.
const LIST_FRESH_MS = 2_000;
const LIST_CACHE_PROJECTS = 12;
const LIST_CACHE_VIEWS = 16;
// The picture types the reader view answers as an image: the type an extension names, and its signature.
const PICTURE_EXTENSIONS = Object.freeze({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' });
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SIGNATURES = Object.freeze({
  'image/png': (b) => b.length >= 8 && b.subarray(0, 8).equals(PNG_SIGNATURE),
  'image/jpeg': (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/gif': (b) => b.length >= 6 && /^GIF8[79]a$/u.test(b.toString('latin1', 0, 6)),
  'image/webp': (b) => b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP',
});

/** The picture type of a validated relative path whose first bytes `head` match its extension's type, else null. */
function pictureMime(relative, head) {
  const dot = relative.lastIndexOf('.');
  const extension = dot > relative.lastIndexOf('/') ? relative.slice(dot + 1).toLowerCase() : '';
  if (!Object.hasOwn(PICTURE_EXTENSIONS, extension)) return null;
  const mime = PICTURE_EXTENSIONS[extension];
  return SIGNATURES[mime](head) ? mime : null;
}

const FORBIDDEN = hostFailure('forbidden', 'team_not_found').error.code;
const notFound = () => hostFailure('forbidden', 'team_not_found');
const stale = () => hostFailure('conflict', 'team_upload_stale');
const BUSY = 'team_project_busy';
const busy = () => hostFailure('conflict', BUSY);
const DENIED = 'upload_denied'; // the install's stop when the member lost the right; the member reads the refusal itself
const uploadLimit = () => hostFailure('limit', 'team_upload_limit');
const forbidden = (failure) => failure?.error?.code === FORBIDDEN;

function resolveLimits(limits = {}, caps = FILE_LIMITS) {
  const resolved = { ...caps };
  for (const [key, value] of Object.entries(limits)) {
    if (!Object.hasOwn(caps, key) || !Number.isSafeInteger(value) || value < 1 || value > caps[key]) {
      throw new RangeError('invalid_project_file_limit');
    }
    resolved[key] = value;
  }
  return Object.freeze(resolved);
}

const byPath = (a, b) => {
  if (a.path === b.path) return 0;
  return a.path < b.path ? -1 : 1;
};

// The reader view's rows: every listed file under `dir` (all of them without one) and every folder on its way below
// `dir`, as { path, size, kind } sorted by path (code units), so a count cursor stays stable between pages.
function viewEntries(files, dir) {
  const prefix = dir === undefined ? '' : `${dir}/`;
  const first = dir === undefined ? 1 : dir.split('/').length + 1;
  const rows = new Map();
  for (const file of files) {
    if (!file.path.startsWith(prefix)) continue;
    rows.set(file.path, { path: file.path, size: file.size, kind: 'file' });
    const segments = file.path.split('/');
    for (let depth = first; depth < segments.length; depth += 1) {
      const folder = segments.slice(0, depth).join('/');
      if (!rows.has(folder)) rows.set(folder, { path: folder, size: 0, kind: 'dir' });
    }
  }
  return [...rows.values()].sort(byPath);
}

/**
 * core: the transfer core (null on a host with no file transfer). folders: project-folders.js. store: the member
 * store (project rows). serialized(fn): the host's project chain. audit(): the shared ProjectAudit or null.
 * turnRunning(projectId): true while a turn runs in any of its conversations (and on any doubt).
 * publish(type, payload, options). roots: the staging and projects roots for the disk reserve.
 */
function createProjectFiles({
  core = null, folders, store, authorize, serialized, audit = () => null, turnRunning = () => true,
  publish = () => {}, onPlaced = () => {}, roots = [], statfs, clock = Date.now,
  randomBytes = crypto.randomBytes, logger = null, limits, viewLimits, storage,
} = {}) {
  if (typeof authorize !== 'function' || typeof serialized !== 'function' || !store || !folders) {
    throw new TypeError('createProjectFiles requires folders, store, authorize and serialized.');
  }
  // Row 225: the owner's storage preset sets what a project and all projects may hold; `limits` may only lower it.
  const { projectFiles, projectBytes, allBytes } = storagePreset(storage);
  const config = resolveLimits(limits, { ...FILE_LIMITS, projectFiles, projectBytes, allBytes });
  const view = resolveLimits(viewLimits, VIEW_LIMITS);
  const log = safeLogger(logger);
  const uploads = new Map();
  const finished = new Map();
  // Row 175 round 2: project id -> { key, at, listed, views: Map(dir -> sorted rows) }, oldest first.
  const listings = new Map();
  const walking = new Map(); // project id -> { key, walk }: the walk now running

  // Each entry point calls it once.
  function filesUnavailable() {
    if (!core) return hostFailure('unavailable', 'team_project_files_unavailable');
    return null;
  }

  // null while this device may take `action` on the project, else the refusal (an error is a missing one).
  const denial = (deviceId, action, projectId) => {
    try {
      const verdict = authorize({ device_id: deviceId }, action, { kind: 'project', id: projectId });
      return verdict?.ok === true ? null : (verdict?.error ? verdict : notFound());
    } catch {
      return notFound();
    }
  };

  // null for an active project, else the refusal: a row that is not there or one being deleted (forbidden), or a
  // store that cannot answer (unavailable).
  function projectGate(projectId) {
    if (projectId === GENERAL_PROJECT_ID) return notFound();
    let row;
    try { row = store.getProject(projectId); } catch { return hostFailure('unavailable', 'team_unavailable'); }
    if (!row) return notFound();
    if (row.state === 'deleting') return hostFailure('forbidden', 'team_project_deleting');
    return row.state === 'active' ? null : notFound();
  }
  const refusalFor = (deviceId, action, projectId) => denial(deviceId, action, projectId) || projectGate(projectId);

  const ownerKey = (memberId, deviceId, projectId) => crypto.createHash('sha256')
    .update(`${memberId}\u0000${deviceId}\u0000${projectId}`).digest('base64url');
  const bound = (record, memberId, deviceId, projectId) => record.memberId === memberId
    && record.deviceId === deviceId && record.projectId === projectId;
  const ids = (record) => ({ uploadId: record.id, ownerId: record.ownerId });

  // Forgets the record now; true when it was live. `done`: the caller finished it (answers stale for an hour).
  function forgetUpload(record, { done = false } = {}) {
    if (uploads.get(record.id) !== record) return false;
    uploads.delete(record.id);
    if (done) {
      finished.set(record.id, { memberId: record.memberId, deviceId: record.deviceId, projectId: record.projectId, at: clock() });
      while (finished.size > FINISHED_LIMIT) finished.delete(finished.keys().next().value);
    }
    return true;
  }
  // A lapsed upload is no longer the core's to discard by id: its sweep removes it.
  const removeStaging = (record) => Promise.resolve(core?.discard(ids(record)))
    .then((answer) => (answer?.ok === false ? core.sweep() : answer)).catch(() => {});
  // Forgets the record and removes its staging; a caller that must answer at once leaves the promise.
  function dropUpload(record, options) {
    forgetUpload(record, options);
    return removeStaging(record);
  }

  // A live upload for this caller, or a refusal: missing for a forged, foreign or lapsed id, stale for one
  // this caller finished (committed or discarded) within the last hour.
  function uploadFor(uploadId, memberId, deviceId, projectId) {
    const record = typeof uploadId === 'string' ? uploads.get(uploadId) : undefined;
    if (record && bound(record, memberId, deviceId, projectId)) {
      if (core.alive(ids(record))) return { record };
      dropUpload(record); // lapsed in the core: its slot and staging go
      return { failure: notFound() };
    }
    const done = typeof uploadId === 'string' ? finished.get(uploadId) : undefined;
    if (done && bound(done, memberId, deviceId, projectId) && clock() - done.at < TRANSFER_LIMITS.idleMs) {
      return { failure: stale() };
    }
    return { failure: notFound() };
  }

  const quota = createProjectQuota({ folders, store, limits: config, openUploads: () => [...uploads.values()],
    held: () => core.resources(), roots, statfs, clock, log });

  // One audit entry; true only when the shared log answered ok.
  function appended(entry) {
    try {
      return audit()?.append(entry)?.ok === true;
    } catch {
      return false;
    }
  }

  const manifests = createProjectManifests({ folders, limits: config, appended, clock, randomBytes, log,
    stillAllowed: (deviceId, projectId) => refusalFor(deviceId, DOWNLOAD, projectId) });

  // ---------------------------------------------------------------- upload commands

  async function begin({ params, actor }) {
    const { project_id: projectId, folder_name: folderName, files } = params;
    const merge = params.merge === true;
    const refused = refusalFor(actor.device_id, UPLOAD, projectId);
    if (refused) return refused;
    if (!Array.isArray(files) || files.length === 0) return hostFailure('invalid', 'team_upload_manifest_invalid');
    if (files.length > config.beginFiles) return hostFailure('limit', 'team_upload_file_limit');
    // E69: a folder name or a path segment on the sensitive list is refused before any measure or staging.
    const carried = folders.carried?.(projectId); // row 225 wave 4: the two names this project's admin switched on are let through
    if (isSensitiveSegment(folderName) || files.some((entry) => sensitiveSegment(entry?.path, carried) !== null)) {
      return hostFailure('invalid', PATH_INVALID);
    }
    if ([...uploads.values()].filter((record) => record.memberId === actor.member_id).length >= config.uploadsPerMember) {
      return uploadLimit();
    }
    const child = folders.childState(projectId, folderName);
    if (!child.ok) return hostFailure(child.reason === PATH_INVALID ? 'invalid' : 'unavailable', child.reason);
    const key = foldKey(folderName);
    // Row 225: a merge upload may name a folder that is there; one open upload per folder either way.
    if ((child.state !== 'absent' && !(merge && child.state === 'present'))
      || [...uploads.values()].some((record) => record.projectId === projectId && record.folderKey === key)) {
      return hostFailure('conflict', TARGET_EXISTS);
    }
    // The manifest is checked (closed entries, non-negative whole sizes, names, hashes) before the quota walk, which
    // the core would otherwise only reach after: a manifest that cannot be valid costs no walk.
    const checked = validateManifest(files, undefined, carried);
    if (!checked.ok) return checked;
    const declared = checked.totalBytes;
    if (merge) {
      // Every path free under the folder as it is now; the install checks again before it places anything.
      const free = folders.mergeCheck(projectId, folderName, files.map((entry) => entry.path));
      if (!free.ok) return installRefusal(free.reason);
    }
    const over = await quota.refusal(projectId, files.length, declared) || quota.diskRefusal(declared);
    if (over) return over;
    const ownerId = ownerKey(actor.member_id, actor.device_id, projectId);
    const begun = await core.begin({ ownerId, files, carried });
    if (!begun.ok) return begun;
    // The measure and the staging mkdir awaited: the caller is checked again before the upload exists.
    const again = refusalFor(actor.device_id, UPLOAD, projectId);
    if (again) {
      await Promise.resolve(core.discard({ uploadId: begun.uploadId, ownerId })).catch(() => {});
      return again;
    }
    const record = { id: begun.uploadId, ownerId, memberId: actor.member_id, deviceId: actor.device_id, projectId,
      folderName, folderKey: key, merge, fileCount: files.length, totalBytes: declared, partSize: begun.partSize,
      filesDone: files.filter((entry) => entry.size === 0).length, bytesDone: 0, progressAt: -Infinity };
    uploads.set(record.id, record);
    log('INFO', 'team.project_files.upload_begun', { project_id: projectId, upload_id: record.id, files: files.length,
      bytes: declared });
    return { ok: true, upload_id: record.id, part_size: record.partSize };
  }

  function status({ params, actor }) {
    const found = uploadFor(params.upload_id, actor.member_id, actor.device_id, params.project_id);
    if (found.failure) return found.failure;
    const answer = core.status(ids(found.record));
    return answer.ok ? { ok: true, upload_id: found.record.id, verified: answer.verified, files: answer.files } : answer;
  }

  async function discard({ params, actor }) {
    const found = uploadFor(params.upload_id, actor.member_id, actor.device_id, params.project_id);
    if (found.failure) return found.failure;
    await dropUpload(found.record, { done: true });
    log('INFO', 'team.project_files.upload_discarded', { project_id: found.record.projectId, upload_id: found.record.id });
    return { ok: true, upload_id: found.record.id };
  }

  function installRefusal(reason) {
    const kind = { [TARGET_EXISTS]: 'conflict', [BUSY]: 'conflict', [ROOT_UNAVAILABLE]: 'unavailable', [PATH_INVALID]: 'invalid' }[reason]
      || 'persistence';
    return hostFailure(kind, kind === 'persistence' ? 'team_upload_install_failed' : reason);
  }

  // On the chain: everything that must not interleave with another begin or install. `cleanup` asks the caller
  // to remove the staging once the chain is released.
  async function installVerified(record, actor) {
    if (uploads.get(record.id) !== record) return { answer: notFound() };
    const again = refusalFor(actor.device_id, UPLOAD, record.projectId);
    if (again) return { answer: again, cleanup: forgetUpload(record) };
    // A busy project or a full quota leaves the upload verified: a later commit installs it without a new hash.
    if (turnRunning(record.projectId) !== false) return { answer: busy() };
    const over = await quota.refusal(record.projectId, 0, 0);
    if (over) return { answer: over };
    // The measure awaited, and a turn does not run on this chain (review round two, R15-F03): the turn rule again,
    // with nothing awaited between it and the take. A turn that starts during the build stops the rename (`ready`).
    if (turnRunning(record.projectId) !== false) return { answer: busy() };
    const taken = core.take(record.id, record.ownerId);
    if (!taken.ok) return { answer: taken, cleanup: forgetUpload(record, { done: true }) };
    const kept = folders.carried?.(record.projectId); // wave 4: a name un-carried since begin is not installed
    if (taken.files.some((entry) => sensitiveSegment(entry.path, kept) !== null)) { forgetUpload(record, { done: true }); return { answer: hostFailure('invalid', PATH_INVALID), cleanup: true }; }
    // The build awaits: the member's right is asked again with the turn rule, right before anything lands (JB-440).
    let denied = null;
    const ready = () => {
      denied = refusalFor(actor.device_id, UPLOAD, record.projectId);
      if (denied) return DENIED;
      return turnRunning(record.projectId) !== false ? BUSY : null;
    };
    const installed = await (record.merge ? folders.mergeInstall : folders.install)(record.projectId, record.folderName,
      record.id, taken.files.map((entry) => ({ path: entry.path, size: entry.size, stagedPath: entry.stagedPath })),
      { ready });
    forgetUpload(record, { done: true });
    // Row 225: a merge that stopped part-way keeps the files it placed. They are counted, audited and answered as
    // placed, with the reason it stopped (`stopped`); the member's import sends the rest later.
    const part = !installed.ok && installed.placed?.files > 0 ? installed.placed : null;
    // Deliberate (row 201): a failed install, a late busy one included (a turn that started during the build), ends the
    // upload and removes its staging. The build links the staged files into the install folder and unlinks the staged
    // names, so the verified bytes are no longer in the staging to keep; the member's upload ends with the same
    // reason word, and the client discards and starts again (it never sends a second commit).
    if (!installed.ok && part === null) return { answer: denied ?? installRefusal(installed.reason), cleanup: true };
    const { files: placedFiles, bytes: placedBytes } = part ?? installed;
    quota.installed(record.projectId, placedBytes, placedFiles);
    listings.delete(record.projectId);
    walking.delete(record.projectId);
    onPlaced(record.projectId, taken.files.slice(0, placedFiles).map((entry) => `${record.folderName}/${entry.path}`)); // row 271: the open viewers look again
    if (!appended({ kind: 'files_uploaded', project_id: record.projectId, actor_member_id: record.memberId,
      detail: { files: placedFiles, bytes: placedBytes, skipped: part ? record.fileCount - placedFiles : 0 } })) {
      log('WARN', 'team.project_files.upload_unrecorded', { project_id: record.projectId, upload_id: record.id });
    }
    if (!part) log('INFO', 'team.project_files.installed', { project_id: record.projectId, upload_id: record.id, files: placedFiles, bytes: placedBytes, linked: installed.linked });
    return { answer: { ok: true, upload_id: record.id, files: placedFiles, bytes: placedBytes,
      ...(part ? { stopped: installRefusal(installed.reason).error.reason } : {}) }, cleanup: true };
  }

  async function commit({ params, actor }) {
    const found = uploadFor(params.upload_id, actor.member_id, actor.device_id, params.project_id);
    if (found.failure) return found.failure;
    const { record } = found;
    const refused = refusalFor(actor.device_id, UPLOAD, record.projectId);
    if (refused) return refused;
    if (turnRunning(record.projectId) !== false) return busy();
    // The hash pass, off the chain (skipped for an upload a busy or full answer left verified).
    if (core.status(ids(record)).verified !== true) {
      const verified = await core.commit(ids(record));
      if (!verified.ok) {
        // A hash mismatch or a staging failure removed the upload in the core; an incomplete one stays open.
        if (!core.alive(ids(record))) dropUpload(record, { done: true });
        return verified;
      }
    }
    const outcome = await serialized(() => installVerified(record, actor));
    if (outcome.cleanup) await removeStaging(record);
    return outcome.answer;
  }

  // ---------------------------------------------------------------- download manifest

  async function downloadManifest({ params, actor }) {
    const refused = projectGate(params.project_id);
    if (refused) return refused;
    if (params.manifest_id === undefined) return manifests.build(params.project_id, actor.member_id, actor.device_id);
    const manifest = manifests.manifestFor(params.manifest_id, actor.member_id, actor.device_id, params.project_id);
    return manifest ? manifests.page(manifest, params.cursor) : notFound();
  }

  // ---------------------------------------------------------------- row 175 wave 5: the reader view

  // A folders refusal as the member reads it: a bad path, a root the host cannot use, else a missing file.
  function viewFailure(refusal) {
    if (refusal?.reason === PATH_INVALID) return hostFailure('invalid', PATH_INVALID);
    if (refusal?.reason === ROOT_UNAVAILABLE) return hostFailure('unavailable', ROOT_UNAVAILABLE);
    return notFound();
  }

  // The member store's revision (it moves on every project change), or null when the store cannot say.
  function storeRevision() {
    try { return typeof store.rev === 'function' ? store.rev() : 0; } catch { return null; }
  }

  // The project's walked listing: the kept one while it is younger than LIST_CACHE_MS and the store has not moved,
  // else a new walk (kept when it succeeded).
  async function listing(projectId, firstPage = false) {
    const revision = storeRevision(); // row 225 wave 4: the carried names are part of the key, so a kept walk never outlives a change to them
    const key = revision === null ? null : `${revision}:${[...(folders.carried?.(projectId) ?? [])].sort().join(',')}`;
    const held = listings.get(projectId);
    if (held && key !== null && held.key === key && clock() - held.at < (firstPage ? LIST_FRESH_MS : LIST_CACHE_MS)) return held;
    // Members reloading at once (a turn wrote a file) share one walk.
    const going = walking.get(projectId);
    if (going && going.key === key) return going.walk;
    const walk = walkListing(projectId, key).finally(() => { if (walking.get(projectId)?.walk === walk) walking.delete(projectId); });
    if (key !== null) walking.set(projectId, { key, walk });
    return walk;
  }

  async function walkListing(projectId, key) {
    const listed = await folders.listFiles(projectId);
    listings.delete(projectId);
    const entry = { key, at: clock(), listed, views: new Map() };
    if (!listed.ok || key === null) return entry;
    listings.set(projectId, entry);
    while (listings.size > LIST_CACHE_PROJECTS) listings.delete(listings.keys().next().value);
    return entry;
  }

  // The sorted rows under `dir` of one kept listing, sorted once per folder asked for.
  function rowsOf(entry, dir) {
    const key = dir === undefined ? '' : `/${dir}`;
    if (entry.views.has(key)) return entry.views.get(key);
    const rows = viewEntries(entry.listed.files, dir);
    if (entry.views.size >= LIST_CACHE_VIEWS) entry.views.delete(entry.views.keys().next().value);
    entry.views.set(key, rows);
    return rows;
  }

  // The walk and the read await: the caller is asked again before anything is answered, as a manifest build does.
  async function listView({ params, actor }) {
    const refused = projectGate(params.project_id);
    if (refused) return refused;
    const { dir, cursor = 0 } = params;
    if (dir !== undefined && (!validateRelativePath(dir).ok || sensitiveSegment(dir, folders.carried?.(params.project_id)) !== null)) {
      return hostFailure('invalid', PATH_INVALID);
    }
    const held = await listing(params.project_id, cursor === 0);
    const again = refusalFor(actor.device_id, VIEW, params.project_id);
    if (again) return again;
    const { listed } = held;
    if (!listed.ok) return viewFailure(listed);
    const entries = rowsOf(held, dir);
    if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > entries.length) {
      return hostFailure('invalid', 'team_cursor_invalid');
    }
    const end = cursor + view.pageSize;
    return { ok: true, entries: entries.slice(cursor, end), next_cursor: end < entries.length ? end : null,
      total: entries.length, capped: listed.capped };
  }

  async function readView({ params, actor }) {
    const refused = projectGate(params.project_id);
    if (refused) return refused;
    // A picture is read whole up to the image cap (not at all past it); anything else as before. Row 271: `raw`, any file.
    const pictureLimit = (head, size) => (!pictureMime(params.path, head) ? view.readBytes : (size <= view.imageBytes ? size : 0));
    const read = await folders.readListed(params.project_id, params.path, view.readBytes, { limitFor: params.raw === true ? rawLimit : pictureLimit });
    const again = refusalFor(actor.device_id, VIEW, params.project_id);
    if (again) return again;
    if (!read.ok) return viewFailure(read);
    if (params.raw === true) return rawAnswer(params.path, read) ?? viewFailure(read);
    const mime = pictureMime(params.path, read.head);
    if (mime && read.size > view.imageBytes) return { ok: true, path: params.path, size: read.size, too_large: true };
    if (mime) return { ok: true, path: params.path, size: read.size, image: { mime, data_base64: read.bytes.toString('base64') } };
    const truncated = read.size > read.bytes.length;
    const binary = read.bytes.subarray(0, view.sniffBytes).includes(0);
    // A character the cut splits is left out (a streamed decode), not replaced; invalid UTF-8 elsewhere is replaced.
    const text = binary ? '' : new TextDecoder('utf-8').decode(read.bytes, { stream: truncated });
    return { ok: true, path: params.path, size: read.size, text, truncated, binary };
  }

  // ---------------------------------------------------------------- the route half

  function progress(record, force) {
    const now = clock();
    if (!force && now - record.progressAt < config.progressMs) return;
    record.progressAt = now;
    try {
      publish(PROGRESS_EVENT, { upload_id: record.id, files_done: record.filesDone, bytes_done: record.bytesDone },
        { audience: new Set([record.memberId]), bucket: `project:${record.projectId}`, ephemeral: true });
    } catch { /* transport is best effort */ }
  }

  // One part of a bound upload: part `n` is offset `n * partSize`.
  async function writePart(record, index, n, bytes) {
    if (uploads.get(record.id) !== record) return notFound();
    const written = await core.writePart({ ...ids(record), index, offset: n * record.partSize, bytes });
    if (!written.ok) {
      if (!core.alive(ids(record))) dropUpload(record);
      return written;
    }
    record.bytesDone += bytes.length;
    if (written.complete) record.filesDone += 1;
    progress(record, record.bytesDone === record.totalBytes);
    return { ok: true, index: written.index, received: written.received, complete: written.complete };
  }

  // Every upload and manifest whose member is now refused as forbidden, missing or deleting goes, with its staged
  // bytes (the project-change and membership subscribers). A project being deleted loses its measure.
  function recheck(event = null) {
    if (event && ['deleting', 'deleted'].includes(event.reason) && typeof event.project_id === 'string') {
      quota.forget(event.project_id);
    }
    listings.clear();
    walking.clear();
    let open;
    try { open = store.open().ok === true; } catch { open = false; }
    if (!open) {
      log('WARN', 'team.project_files.recheck_skipped', { reason: 'team_unavailable' });
      return 0;
    }
    const gone = (deviceId, action, projectId) => {
      let verdict;
      try { verdict = authorize({ device_id: deviceId }, action, { kind: 'project', id: projectId }); } catch { return false; }
      return (verdict?.ok !== true && forbidden(verdict)) || forbidden(projectGate(projectId));
    };
    let dropped = 0;
    for (const record of [...uploads.values()]) {
      if (!gone(record.deviceId, UPLOAD, record.projectId)) continue;
      dropUpload(record);
      dropped += 1;
    }
    dropped += manifests.retain((manifest) => !gone(manifest.deviceId, DOWNLOAD, manifest.projectId));
    if (dropped > 0) log('INFO', 'team.project_files.revoked', { count: dropped });
    return dropped;
  }

  // The idle sweep: lapsed uploads (one hour) and manifests (ten minutes).
  async function sweep() {
    if (!core) return;
    await core.sweep();
    for (const record of [...uploads.values()]) if (!core.alive(ids(record))) dropUpload(record);
    manifests.sweep();
  }

  const HANDLERS = {
    'team.project.upload.begin': (call) => serialized(() => begin(call)),
    'team.project.upload.status': status,
    'team.project.upload.commit': commit,
    'team.project.upload.discard': discard,
    'team.project.download.manifest': downloadManifest,
    'team.project.files.list': listView,
    'team.project.files.read': readView,
  };

  // `call` is { params, actor: { member_id, owner, device_id } } from team-commands.js.
  async function dispatch(command, call) {
    const unavailable = filesUnavailable();
    if (unavailable) return unavailable;
    if (!Object.hasOwn(HANDLERS, command.operation) || typeof call?.actor?.device_id !== 'string') {
      return hostFailure('invalid', 'unsupported_operation');
    }
    return HANDLERS[command.operation](call);
  }

  return Object.freeze({
    handles: (operation) => Object.hasOwn(RECEIPTED, operation),
    isRead: (operation) => RECEIPTED[operation] === false,
    dispatch,
    // The route half (project-file-routes.js).
    caps: () => ({ files: config.projectFiles, bytes: config.projectBytes }),
    filesUnavailable, projectGate, uploadFor, manifestFor: manifests.manifestFor, writePart, readPart: manifests.readPart,
    recheck, sweep,
    // Row 223 Phase 6: one file written in place (project-changes.js): the gate, room in the quota, the measure and listing.
    single: Object.freeze({ gate: (projectId) => filesUnavailable() || projectGate(projectId),
      room: async (projectId, files, bytes) => (await quota.refusal(projectId, files, bytes)) || quota.diskRefusal(bytes),
      wrote: (projectId, bytes, files) => { quota.installed(projectId, bytes, files); listings.delete(projectId); walking.delete(projectId); },
      // Row 223 Phase 7 (unified-search.js): the kept listing's files, or null; the caller authorizes before and after.
      names: async (projectId) => (filesUnavailable() || projectGate(projectId) ? null : (await listing(projectId)).listed.files ?? null) }),
    resources: () => ({ uploads: uploads.size, manifests: manifests.size(), measured: quota.size() }),
  });
}

module.exports = { FILE_LIMITS, OPERATIONS, VIEW_LIMITS, createProjectFiles };
