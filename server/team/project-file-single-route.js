'use strict';

// Row 223 Phase 6: one file into a team project's folder, new or in place of one that is there (the Files pane's
// Upload file and drop, TEAM_PROJECT_CHANGES_SPEC_2026-12-07.md):
//
//   PUT /api/v1/projects/<project_id>/files/single     the file's bytes as the body (at most SINGLE_FILE_MAX_BYTES)
//
// Headers: `X-Jenny-File-Path` (the project-relative path, URI-encoded), `X-Jenny-File-Sha256` (the body's sha256,
// lowercase hex) and optionally `X-Jenny-Expected-Sha256` (`absent`: the file must not exist; a sha256: the file must
// be exactly that; none: whatever is there is replaced, after the member confirmed). The path passes the folder
// upload's rules (path-segments.js, the sensitive list) before a byte is read. The guard runs with the row's action
// (`project.files.upload`) before the body, after it and just before the write (JB-440); the file is read before the body arrives and must be
// the same file at the write (a change while the bytes arrived refuses with team_change_conflict). The write is
// project-changes.js `writeOne`: on the project chain, refused while an approval waits on the file, the quota, the
// audit (`files_uploaded`), a pre-edit copy, written whole. At most one request per member and two per host in flight
// (`team_upload_limit`, retryable). Refusals before the body drain or stop it as the part routes do
// (raw-route-body.js). Logs carry the route word and a reason only.

const { hostFailure } = require('../api-contract');
const { json } = require('../http-server');
const { LIMITS } = require('./collab-contract');
const { PROJECT_ID_PATTERN } = require('./member-schema');
const { CARRIABLE_KEYS, isOpenPath } = require('./path-segments');
const { sha256 } = require('./project-changes-track');
const { LENGTH, authorized, bodyRule, createInFlight, createRefuser, readExactly } = require('./raw-route-body');
const { routeDenial } = require('./route-guard');
const { safeLogger } = require('./safe-logger');

const ACTION = 'project.files.upload';
const SINGLE_PATH = /^\/api\/v1\/projects\/([^/]{1,200})\/files\/single$/u;
const SHA = /^[0-9a-f]{64}$/u;
const PATH_HEADER_MAX = 4096;
const IN_FLIGHT_PER_MEMBER = 1;
const IN_FLIGHT_PER_HOST = 2;
const HOST_KEY = '\u0000host';
// A whole file takes longer to arrive than a command: the receive deadline grows by 4 s for each declared MiB (a
// minimum speed of 256 KiB/s), up to ten minutes. The member client waits by the same rule (services/team/http-client.js).
const RECEIVE_MS_PER_MIB = 4_000;
const RECEIVE_MAX_MS = 600_000;

/** How long this request may take to arrive: `base` for anything that is not a single-file upload. */
function singleReceiveMs(request, base) {
  const declared = request?.headers?.['content-length'];
  if (request?.method !== 'PUT' || !SINGLE_PATH.test(String(request.url)) || typeof declared !== 'string' || !LENGTH.test(declared)) return base;
  const bytes = Math.min(Number(declared), LIMITS.SINGLE_FILE_MAX_BYTES);
  return Math.max(base, Math.min(RECEIVE_MAX_MS, base + Math.ceil(bytes / (1024 * 1024)) * RECEIVE_MS_PER_MIB));
}

const header = (ctx, name) => {
  const value = ctx.request?.headers?.[name];
  return typeof value === 'string' ? value : null;
};

// The path header decoded and checked, or null.
function pathOf(text) {
  if (text === null || text.length > PATH_HEADER_MAX) return null;
  let decoded;
  try { decoded = decodeURIComponent(text); } catch { return null; }
  // The project is not known to this check: a name a project may carry passes here and the write decides (row 225).
  return isOpenPath(decoded, CARRIABLE_KEYS) ? decoded : null;
}

// `absent` -> null, a sha256 -> itself, no header -> undefined; anything else is refused (false).
function expectedOf(text) {
  if (text === null) return undefined;
  if (text === 'absent') return null;
  return SHA.test(text) ? text : false;
}

/** single(): the project files' one-file port ({ gate }). changes(): project-changes.js. */
function createProjectFileSingleRoute({ single, changes, logger = null, maxBytes = LIMITS.SINGLE_FILE_MAX_BYTES } = {}) {
  if (typeof single !== 'function' || typeof changes !== 'function') throw new TypeError('The single-file route needs its ports.');
  const log = safeLogger(logger);
  const perMember = createInFlight(IN_FLIGHT_PER_MEMBER);
  const perHost = createInFlight(IN_FLIGHT_PER_HOST);
  const refuse = createRefuser(log, 'team.project_files.single_refused');

  function check(ctx, projectId) {
    if (!authorized(ctx)) return hostFailure('forbidden', 'client_required');
    const port = single();
    return routeDenial(ctx, ACTION, { kind: 'project', id: projectId }, { guardRequired: true })
      || (port ? port.gate(projectId) : hostFailure('unavailable', 'team_project_files_unavailable'));
  }

  async function put(ctx, projectId, relative, bodySha, expected, declared) {
    const before = await changes().stateOf(projectId, relative);
    const body = await readExactly(ctx.request, declared);
    if (!body) return refuse(ctx, hostFailure('limit', 'team_upload_size_limit'), { close: true });
    if (sha256(body) !== bodySha) return refuse(ctx, hostFailure('invalid', 'team_upload_hash_mismatch'));
    // Removed, re-roled or revoked while the body arrived: refused, and nothing is written.
    const after = check(ctx, projectId);
    if (after) return refuse(ctx, after);
    const written = await changes().writeOne({ projectId, path: relative, bytes: body, expected, memberId: ctx.actor.member_id,
      source: 'upload', recheck: () => check(ctx, projectId), audit: { kind: 'files_uploaded', detail: { files: 1, bytes: body.length, skipped: 0 } },
      same: (now) => before.ok && now.existed === before.existed && now.sha256 === before.sha256 });
    if (!written.ok) return refuse(ctx, written);
    json(ctx.response, 200, written);
    return true;
  }

  return async function projectFileSingleRoute(ctx = {}) {
    const match = SINGLE_PATH.exec(String(ctx.pathname || ''));
    if (!match || String(ctx.request?.method || '').toUpperCase() !== 'PUT') return false;
    const early = (failure) => refuse(ctx, failure, { close: true, body: bodyRule(ctx, maxBytes) });
    try {
      if (!authorized(ctx)) return early(hostFailure('forbidden', 'client_required'));
      if (changes()?.enabled() !== true) return early(hostFailure('unavailable', 'team_changes_off'));
      const projectId = match[1];
      if (!PROJECT_ID_PATTERN.test(projectId)) return early(hostFailure('forbidden', 'team_not_found'));
      const before = check(ctx, projectId);
      if (before) return early(before);
      const relative = pathOf(header(ctx, 'x-jenny-file-path'));
      if (relative === null) return early(hostFailure('invalid', 'team_project_path_invalid'));
      const bodySha = header(ctx, 'x-jenny-file-sha256');
      const expected = expectedOf(header(ctx, 'x-jenny-expected-sha256'));
      if (bodySha === null || !SHA.test(bodySha) || expected === false) return early(hostFailure('invalid', 'team_upload_manifest_invalid'));
      const declaredText = header(ctx, 'content-length');
      if (declaredText === null || !LENGTH.test(declaredText)) return early(hostFailure('invalid', 'team_upload_manifest_invalid'));
      const declared = Number(declaredText);
      if (declared > maxBytes) return early(hostFailure('limit', 'team_upload_size_limit'));
      const full = () => early(hostFailure('limit', 'team_upload_limit', '', true));
      return await perHost(HOST_KEY, full, () => perMember(ctx.actor?.member_id, full,
        () => put(ctx, projectId, relative, bodySha, expected, declared)));
    } catch {
      log('WARN', 'team.project_files.single_failed', {});
      if (ctx.response?.headersSent) ctx.response.destroy();
      else refuse(ctx, hostFailure('unavailable', 'host_unavailable'), { close: true });
      return true;
    }
  };
}

module.exports = { createProjectFileSingleRoute, singleReceiveMs };
