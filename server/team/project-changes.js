'use strict';

// Row 223 Phase 6 (TEAM_COLLABORATION_OVERHAUL_2026-12-07.md 3.6, TEAM_PROJECT_CHANGES_SPEC_2026-12-07.md): a team
// project's Changes, built by team-collab-host.js.
//
// | operation                       | row                  | who      |
// |---------------------------------|----------------------|----------|
// | team.project.changes.list       | project.changes.read | readers  |
// | team.project.changes.revert     | project.changes      | writers  |
// | team.project.files.write        | project.files.upload | writers  |
//
// The router has run the one authorization function for the row; a conversation-scoped list also needs the caller to
// read that conversation now, in this project (else it answers as missing).
// - list: newest first, a page of PAGE_SIZE before an optional `before`; each change with what a member sees and
//   `revert`, the manifest's verdict (an earlier change of a file a later change touched is `newer`). With
//   `snapshot_id`: that change alone, with its diff, and `revert` checked against the file as it is now.
// - revert (any writer, Second Eyes or not: spec D3 A): on the project chain, refused while an approval waits on the
//   file (team_change_pending); the file must be exactly as the change left it, its post-edit hash (or still absent for
//   a removal), else team_change_conflict, never clobbering a newer edit; it puts back the kept bytes or removes a file
//   the change created; audited `file_reverted` first; then itself a change (source `revert`, in the same conversation)
//   and the original marked reverted.
// - files.write (the Files pane's text editor) and `writeOne` (project-file-single-route.js, the single upload): on
//   the chain, refused while an approval waits on the file, `expected_sha256` (null: the file must not exist) checked
//   against the file as it is now, the quota, audited (`file_edited_inline`, `files_uploaded`), written whole
//   (project-file-write.js), then a change (`inline_edit`, `upload`) with no conversation.
// - Every write waits on the way (staging, the chain, the reads), so the member's right is asked again as the last thing
//   before its audit entry (`recheck`: null or the refusal, JB-440). A caller without one is refused with a TypeError.
// Every label a member's client gets (paths, titles) goes through safeLabel. Every change tells the project's audience
// `team_project_changes_changed` (ids, and the paths that changed), coalesced: the changes of one burst (a tool run, an upload of many files) make
// one announce per project, sent when a short window from the first of them ends. Off: `JENNY_ENABLE_TEAM_COLLAB=0` answers `team_changes_off` here and on
// the route, keeps no new copies and warns of no collision; the copies already kept stay, and stay deleted with their
// project. Logs carry ids, counts and reason words only.

const crypto = require('node:crypto');

const { hostFailure } = require('../api-contract');
const { LIMITS } = require('./collab-contract');
const { newCollabId } = require('./collab-schemas');
const { PROJECT_BUCKET } = require('./event-scope');
const { isOpenPath } = require('./path-segments');
const { changeEntry, createProjectChangesTrack, diffOf, pathKey, readState, sha256 } = require('./project-changes-track');
const { createProjectSnapshotsStore } = require('./project-snapshots-store');
const { projectAudience } = require('./project-visibility');
const { safeLabel } = require('./review-text');
const { safeLogger } = require('./safe-logger');

const OPERATIONS = Object.freeze({ list: 'team.project.changes.list', revert: 'team.project.changes.revert',
  write: 'team.project.files.write' });
const ALL = new Set(Object.values(OPERATIONS));
const CHANGED_EVENT = 'team_project_changes_changed';
const PAGE_SIZE = 100;
const PATH_MAX = 1024;
const SNIFF_BYTES = 8 * 1024;
// One announce per project per window: the viewers read the whole list again on each, so a burst needs only the last word.
const ANNOUNCE_WINDOW_MS = 200;
const ANNOUNCE_PATHS = 16;

const attempt = (fn, fallback = null) => { try { return fn(); } catch { return fallback; } };
const off = () => hostFailure('unavailable', 'team_changes_off');
const notFound = () => hostFailure('forbidden', 'team_not_found');
const conflict = () => hostFailure('conflict', 'team_change_conflict');
const sameFile = (left, right) => pathKey(left) === pathKey(right);
const mustRecheck = (recheck) => { if (typeof recheck !== 'function') throw new TypeError('A project file write needs a recheck.'); };
// The file is exactly as the change left it: its post-edit hash, or still absent after a removal.
const asLeft = (entry, now) => now.ok && (entry.post_sha256 === null ? !now.existed : now.existed && now.sha256 === entry.post_sha256);

/**
 * config: { userDataPath }. approvals: team-approvals.js (projectOf, prompterFor, append). review: approval-review.js.
 * folders: { readListed, writeFile, removeFile, serialized }. single(): the project files' one-file port ({ gate,
 * room, wrote }) or null. directory: the member directory. authorize: the one function. parkedTargets(projectId).
 */
function createProjectChanges({
  config, approvals, review, folders, single = () => null, directory, authorize, backend = () => null,
  parkedTargets = () => [], onRecorded = () => {}, publish = () => {}, clock = Date.now, logger = null, enabled = true,
  randomBytes = crypto.randomBytes, store = null, heldMaxBytes = undefined, timers = { setTimeout, clearTimeout },
}) {
  const log = safeLogger(logger);
  const snapshots = store || createProjectSnapshotsStore({ userDataPath: config.userDataPath, logger, now: clock });
  const publishNow = (projectId, sessionId, paths) => {
    try {
      publish(CHANGED_EVENT, { project_id: projectId, session_id: sessionId, paths },
        { audience: projectAudience(directory, projectId), bucket: `${PROJECT_BUCKET}${projectId}` });
    } catch {
      log('WARN', 'team_changes.publish_failed', { project_id: projectId });
    }
  };
  // The announces waiting for their window, by project. A burst across conversations names no conversation (null).
  const waitingAnnounce = new Map();
  // `paths`: what changed, newest last (row 271: the Live tab follows it). The newest ANNOUNCE_PATHS are kept.
  const announce = (projectId, sessionId = null, paths = []) => {
    const held = waitingAnnounce.get(projectId);
    const named = (list) => list.filter((one) => typeof one === 'string').slice(-ANNOUNCE_PATHS).map((one) => safeLabel(one, PATH_MAX));
    if (held) {
      if (held.sessionId !== sessionId) held.sessionId = null;
      const fresh = named(paths);
      held.paths = [...held.paths.filter((one) => !fresh.includes(one)), ...fresh].slice(-ANNOUNCE_PATHS);
      return;
    }
    const entry = { sessionId, timer: null, paths: named(paths) };
    entry.timer = timers.setTimeout(() => {
      waitingAnnounce.delete(projectId);
      publishNow(projectId, entry.sessionId, entry.paths);
    }, ANNOUNCE_WINDOW_MS);
    entry.timer?.unref?.();
    waitingAnnounce.set(projectId, entry);
  };
  const dropAnnounce = (projectId) => {
    const held = waitingAnnounce.get(projectId);
    if (held) timers.clearTimeout(held.timer);
    waitingAnnounce.delete(projectId);
  };
  const dispose = () => { for (const projectId of [...waitingAnnounce.keys()]) dropAnnounce(projectId); };
  const track = createProjectChangesTrack({ approvals, review, folders, snapshots, backend, parkedTargets,
    onChanged: announce, onRecorded, clock, logger, enabled, randomBytes, heldMaxBytes });
  const allowed = (deviceId, action, resource) => attempt(() => authorize({ device_id: deviceId }, action, resource)?.ok === true, false);
  const audited = (entry) => attempt(() => approvals.append(entry)?.ok === true, false);

  // A write any conversation is waiting to make on this file (a live card, a parked wait, or an allowed one not done).
  const waitingOn = (projectId, relative) => track.inFlight(projectId, relative) || track.waitingSession(projectId, relative) !== null;

  // ---------------------------------------------------------------- list

  function verdictOf(entry, later) {
    if (entry.reverted) return 'reverted';
    if (!entry.kept) return 'not_kept';
    if (later) return 'newer';
    return null;
  }

  function itemOf(entry, revert) {
    return {
      snapshot_id: entry.snapshot_id, session_id: entry.session_id, session_title: track.titleOf(entry.session_id),
      source: entry.source, path: safeLabel(entry.path, PATH_MAX), status: entry.existed ? 'modified' : 'created',
      prompter_member_id: entry.prompter_member_id, approver_member_id: entry.approver_member_id, rule: entry.rule_seq !== null,
      at: entry.at, reverted: entry.reverted ? { ...entry.reverted } : null, lines_added: entry.lines_added,
      lines_removed: entry.lines_removed, revert,
    };
  }

  // The bytes the change left: the file now when it still hashes to the post hash, else the next change's copy.
  async function afterBytes(projectId, entries, at, now) {
    const entry = entries[at];
    if (now.ok && now.existed && now.sha256 === entry.post_sha256) return now.bytes;
    const next = entries.slice(at + 1).find((item) => sameFile(item.path, entry.path) && item.pre_sha256 === entry.post_sha256);
    return next ? snapshots.bytesOf(projectId, next) : null;
  }

  async function one(projectId, entries, at) {
    const entry = entries[at];
    const now = await readState(folders, projectId, entry.path);
    const before = entry.existed ? snapshots.bytesOf(projectId, entry) : null;
    let revert = verdictOf(entry, false);
    if (revert === null && !asLeft(entry, now)) revert = 'changed';
    if (revert === null && entry.existed && before === null) revert = 'cleared';
    if (revert === null && waitingOn(projectId, entry.path)) revert = 'pending';
    const after = await afterBytes(projectId, entries, at, now);
    let diff = null;
    let reason = null;
    if (entry.existed && before === null) reason = entry.kept ? 'cleared' : 'too_large';
    else if (after === null) reason = 'unknown';
    else {
      const worked = diffOf(before, after);
      if (!worked) reason = 'binary';
      else if (worked.truncated) reason = 'too_large';
      else diff = { additions: worked.additions, deletions: worked.deletions, hunks: worked.hunks };
    }
    return { ok: true, change: itemOf(entry, revert), diff, diff_reason: diff ? null : reason };
  }

  async function list(params, call) {
    const projectId = params.project_id;
    const sessionId = params.scope === 'session' ? params.session_id : null;
    if (sessionId !== null) {
      const inProject = attempt(() => backend()?.sessionStore?.peekSessionSummary?.(sessionId)?.project_id) === projectId;
      if (!inProject || !allowed(call.actor.device_id, 'session.read', { kind: 'session', id: sessionId })) return notFound();
    }
    const read = snapshots.view(projectId); // read-only: items and the diff copy what they show
    if (!read.ok) return read;
    const entries = read.manifest.entries;
    if (typeof params.snapshot_id === 'string') {
      const at = entries.findIndex((entry) => entry.snapshot_id === params.snapshot_id);
      if (at < 0 || (sessionId !== null && entries[at].session_id !== sessionId)) return hostFailure('conflict', 'team_change_not_found');
      return one(projectId, entries, at);
    }
    const touched = new Set();
    const items = [];
    let started = typeof params.before !== 'string';
    let more = false;
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index];
      const key = pathKey(entry.path);
      const later = touched.has(key);
      touched.add(key);
      if (!started) { started = entry.snapshot_id === params.before; continue; }
      if (sessionId !== null && entry.session_id !== sessionId) continue;
      if (items.length >= PAGE_SIZE) { more = true; break; }
      items.push(itemOf(entry, verdictOf(entry, later)));
    }
    return { ok: true, changes: items, more, total_bytes: read.manifest.total_bytes };
  }

  // ---------------------------------------------------------------- the writes

  // The change a person's own write made, added after the file is in place; a failure is logged, the file stands.
  function record(projectId, { sessionId = null, source, path, now, after, memberId }) {
    const kept = !now.existed || now.bytes !== null;
    const entry = changeEntry({ id: newCollabId('snap_', clock(), randomBytes), sessionId, source, path, before: now, kept, after,
      postSha: after === null ? null : sha256(after), prompter: memberId, at: clock() });
    const added = snapshots.add(projectId, entry, now.existed && kept ? now.bytes : null);
    if (added.ok !== true) log('WARN', 'team_changes.record_failed', { project_id: projectId, reason: added.error?.reason });
    return added.ok === true ? entry : null;
  }

  // Puts `bytes` in place of the file `now` describes (null bytes: removes it). { ok } or the refusal.
  async function place(projectId, relative, now, bytes, staged = null) {
    const expect = now.existed ? now.identity : { absent: true };
    if (now.existed && !expect) return conflict();
    const done = bytes === null ? folders.removeFile(projectId, relative, expect) : await folders.writeFile(projectId, relative, bytes, expect, staged);
    if (done?.ok === true) return { ok: true };
    const reason = done?.reason;
    if (reason === 'team_change_conflict') return conflict();
    if (reason === 'team_project_path_invalid') return hostFailure('invalid', reason);
    if (reason === 'team_project_root_unavailable') return hostFailure('unavailable', reason);
    return hostFailure('persistence', 'team_file_write_failed', '', true);
  }

  /**
   * One person's write of one file (the text editor, the single upload): `expected` a sha256, null (must not exist) or
   * undefined (any); `same(now)`, when given, must also hold (the upload's before-and-after look). `recheck()` asks the
   * member's right again just before the audit and the write. The bytes go to
   * disk first (`stageFile`), so the chain is held for the checks and the rename, not for the write and its sync.
   */
  async function writeOne({ projectId, path: relative, bytes, expected, memberId, source, audit, recheck, same = null }) {
    if (!enabled) return off();
    mustRecheck(recheck);
    if (!isOpenPath(relative, folders.carried?.(projectId))) return hostFailure('invalid', 'team_project_path_invalid');
    const port = single();
    const gated = port ? port.gate(projectId) : hostFailure('unavailable', 'team_project_files_unavailable');
    if (gated) return gated;
    const ahead = typeof folders.stageFile === 'function' ? await Promise.resolve(folders.stageFile(bytes)).catch(() => null) : { ok: true, staged: null };
    if (ahead?.ok !== true) return hostFailure('persistence', 'team_file_write_failed', '', true);
    const staged = ahead.staged;
    const unused = () => { if (staged !== null) attempt(() => folders.dropStaged?.(staged)); };
    return folders.serialized(async () => {
      if (waitingOn(projectId, relative)) return hostFailure('conflict', 'team_change_pending');
      const now = await readState(folders, projectId, relative);
      if (!now.ok) return conflict();
      if (expected === null ? now.existed : (expected !== undefined && (!now.existed || now.sha256 !== expected))) return conflict();
      if (same && !same(now)) return conflict();
      if (source === 'inline_edit' && now.existed && (now.size > LIMITS.INLINE_EDIT_MAX_BYTES || now.bytes.subarray(0, SNIFF_BYTES).includes(0))) {
        return hostFailure('invalid', 'team_file_not_text');
      }
      const over = await port.room(projectId, now.existed ? 0 : 1, Math.max(0, bytes.length - now.size));
      if (over) return over;
      const again = recheck();
      if (again) return again;
      if (!audited({ ...audit, project_id: projectId, actor_member_id: memberId })) return hostFailure('unavailable', 'team_audit_unavailable', '', true);
      const placed = await place(projectId, relative, now, bytes, staged);
      if (!placed.ok) return placed;
      attempt(() => port.wrote(projectId, bytes.length - now.size, now.existed ? 0 : 1));
      const entry = record(projectId, { source, path: relative, now, after: bytes, memberId });
      announce(projectId, null, [relative]);
      log('INFO', 'team_changes.written', { project_id: projectId, source, bytes: bytes.length });
      return { ok: true, sha256: sha256(bytes), size: bytes.length, snapshot_id: entry?.snapshot_id ?? null };
    }).finally(unused);
  }

  function write(params, call) {
    const bytes = Buffer.from(params.text, 'utf8');
    if (bytes.length > LIMITS.INLINE_EDIT_MAX_BYTES) return hostFailure('limit', 'team_upload_size_limit');
    return writeOne({ projectId: params.project_id, path: params.path, bytes, expected: params.expected_sha256,
      memberId: call.actor.member_id, source: 'inline_edit', recheck: call.recheck, audit: { kind: 'file_edited_inline', detail: { bytes: bytes.length } } });
  }

  async function revertOn(params, call) {
    const projectId = params.project_id;
    const read = snapshots.view(projectId); // read-only: only the entry found is read, and entries are never changed in place
    if (!read.ok) return read;
    const entry = read.manifest.entries.find((item) => item.snapshot_id === params.snapshot_id);
    if (!entry) return hostFailure('conflict', 'team_change_not_found');
    if (entry.reverted || !entry.kept) return hostFailure('conflict', 'team_change_not_revertable');
    if (waitingOn(projectId, entry.path)) return hostFailure('conflict', 'team_change_pending');
    const port = single();
    const gated = port ? port.gate(projectId) : null;
    if (gated) return gated;
    const now = await readState(folders, projectId, entry.path);
    if (!asLeft(entry, now)) return conflict();
    const restored = entry.existed ? snapshots.bytesOf(projectId, entry) : null;
    if (entry.existed && restored === null) return hostFailure('conflict', 'team_change_not_revertable');
    if (restored !== null && port) {
      const over = await port.room(projectId, now.existed ? 0 : 1, Math.max(0, restored.length - now.size));
      if (over) return over;
    }
    const again = call.recheck();
    if (again) return again;
    const memberId = call.actor.member_id;
    if (!audited({ kind: 'file_reverted', project_id: projectId, actor_member_id: memberId, detail: { bytes: restored?.length ?? 0 } })) {
      return hostFailure('unavailable', 'team_audit_unavailable', '', true);
    }
    const placed = await place(projectId, entry.path, now, restored);
    if (!placed.ok) return placed;
    attempt(() => port?.wrote(projectId, (restored?.length ?? 0) - now.size, (restored ? 1 : 0) - (now.existed ? 1 : 0)));
    const own = record(projectId, { sessionId: entry.session_id, source: 'revert', path: entry.path, now, after: restored, memberId });
    const marked = snapshots.markReverted(projectId, entry.snapshot_id, { by: memberId, at: new Date(clock()).toISOString() });
    if (marked.ok !== true) log('WARN', 'team_changes.mark_failed', { project_id: projectId });
    announce(projectId, entry.session_id, [entry.path]);
    if (own) attempt(() => onRecorded(projectId, own));
    log('INFO', 'team_changes.reverted', { project_id: projectId });
    return { ok: true, snapshot_id: own?.snapshot_id ?? null };
  }

  const revert = (params, call) => { mustRecheck(call.recheck); return folders.serialized(() => revertOn(params, call)); };
  const handlers = { [OPERATIONS.list]: list, [OPERATIONS.revert]: revert, [OPERATIONS.write]: write };

  async function dispatch(command, call) {
    if (!enabled) return off();
    const handler = handlers[command.operation];
    if (!handler || typeof call?.actor?.member_id !== 'string') return hostFailure('invalid', 'unsupported_operation');
    return handler(call.params, call);
  }

  return Object.freeze({
    handles: (operation) => ALL.has(operation),
    isRead: (operation) => operation === OPERATIONS.list,
    dispatch,
    writeOne,
    enabled: () => enabled,
    // Row 271: a folder upload or a linked folder's new files are in the project (project-files.js): told, never kept as changes.
    placed: (projectId, paths) => announce(projectId, null, paths),
    // The route's look at the file before its body arrives.
    stateOf: (projectId, relative) => track.digestOf(projectId, relative),
    // The router (approvals.review) and the parked resume.
    noteApprover: track.noteApprover, targetChanged: track.targetChanged, cardDigest: track.cardDigest, collisionFor: track.collisionFor,
    attach: (host) => [...track.attach(host), dispose],
    dispose,
    removeProject: (projectId) => { dropAnnounce(projectId); return snapshots.remove(projectId); },
    prune: (isLive) => snapshots.prune(isLive),
  });
}

module.exports = { createProjectChanges };
