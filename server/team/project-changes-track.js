'use strict';

// Row 223 Phase 6 (TEAM_COLLABORATION_OVERHAUL_2026-12-07.md 3.6): what the team host hears about Jenny's file changes,
// built by project-changes.js. The sidecar writes a file after the host answers its approval; the host learns of it in
// two places:
// - `beforeWrite` (the backend port `teamChanges`, awaited by services/backend/electron-tool-bridge.js once a
//   write_file or edit_file in a team project is approved by any route: a live Allow, a project rule, a resumed durable
//   approval): the file as it is now is read through the confined project read (folders.readListed: no link, no hard
//   link, no sensitive name) and held, with who asked. It never throws and never stops the write: a file it cannot read
//   is written but not listed, so it cannot be reverted.
// - the backend's `chat-stream` events: `tool_result` of that call reads the file again; a change is added to the
//   project's snapshots (project-snapshots-store.js) with its earlier bytes, the post-edit hash, who asked, who allowed
//   (`noteApprover`, from the router's Allow and the parked resume) or the rule that allowed it (`tool_use`'s
//   `teamRuleSeq`), and its line counts; an unchanged file (a denied or failed call) adds nothing.
//   `tool_approval_needed` takes the file's digest when a card opens, so an Allow can be checked against it
//   (`targetChanged`, the router's live digest check); a card that parks keeps the same digest (`cardDigest`, JB-441).
// - `collisionFor`: whether a waiting write's file was changed in another conversation (or in Files) within
//   COLLISION_WINDOW_MS and not reverted, or another approval waits on the same file (live cards and parked records).
//   Computed from the snapshots and the approvals, so it holds across a restart.
// A file is hashed whole: one within KEEP_MAX_BYTES from its bytes, a larger one by the confined read as it streams it
// (its bytes are not kept). `createStateReader` is the one reader (team-parked.js uses it too): `digest` answers from
// the last read of a file that is still the very file it read (device, inode, size and modification time), so an Allow
// and a parked wait do not read an unchanged file again.
// `beforeWrite` runs on the host's project chain: a person's write of the file that is already running finishes first,
// and writes allowed together are counted against HELD_MAX_BYTES one after another.
// Logs carry ids, counts and reason words only, never a path, a name or file text.

const crypto = require('node:crypto');

const { buildScopedApprovalId } = require('../../services/backend/chat-stream-tool-payload-utils');
const { structuredDiff } = require('../../services/execution/sandbox-change-review');
const { LIMITS } = require('./collab-contract');
const { newCollabId } = require('./collab-schemas');
const { foldKey } = require('./path-segments');
const { isRuleTool } = require('./project-rules-match');
const { safeLabel } = require('./review-text');
const { safeLogger } = require('./safe-logger');
const { turnStarter } = require('./turn-starter');

const MIB = 1024 * 1024;
const KEEP_MAX_BYTES = 32 * MIB;
// Writes approved and not yet finished, and the earlier bytes they hold in memory together.
const PENDING_MAX = 64;
const HELD_MAX_BYTES = 256 * MIB;
const PENDING_AGE_MS = 30 * 60 * 1000;
// How long an allowed write that has not reported its result holds off a person's write or a revert of that file.
const IN_FLIGHT_MS = 2 * 60 * 1000;
const NOTES_MAX = 512;
const DIGESTS_MAX = 256;
const STATES_MAX = 256;
const PENDING_SCAN_MAX = 256;
// Line counts and diffs are worked out for text no larger than this on either side.
const DIFF_MAX_BYTES = 2 * MIB;
const SNIFF_BYTES = 8 * 1024;
const TITLE_MAX = 120;
const PATH_MAX = 1024;

const attempt = (fn, fallback = null) => { try { return fn(); } catch { return fallback; } };
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const keyOf = (sessionId, callId) => `${sessionId}\u0000${callId}`;
// A path's case-folded key, kept per path string (a list, a card's collision line and a revert check compare one path
// against every change; folding is per character). Bounded: emptied when full.
const KEYS_MAX = 8192;
const keys = new Map();
function pathKey(value) {
  let key = keys.get(value);
  if (key === undefined) {
    if (keys.size >= KEYS_MAX) keys.clear();
    key = foldKey(value);
    keys.set(value, key);
  }
  return key;
}
const sameFile = (left, right) => typeof left === 'string' && typeof right === 'string' && pathKey(left) === pathKey(right);

/**
 * The file as it is now through the confined read: { ok: true, existed, sha256, bytes (whole, or null past
 * KEEP_MAX_BYTES), size, identity } ({ ok: true, existed: false } for a file that is not there), or { ok: false } when
 * the read refuses a file that is there (a link, a hard link, a sensitive name, an I/O error).
 */
async function readState(folders, projectId, relative) {
  const read = await Promise.resolve(folders?.readListed?.(projectId, relative, KEEP_MAX_BYTES, { digest: true })).catch(() => null);
  if (read?.ok !== true) {
    return read?.absent === true ? { ok: true, existed: false, sha256: null, bytes: null, size: 0, identity: null } : { ok: false };
  }
  const whole = read.size <= KEEP_MAX_BYTES && read.bytes?.length === read.size; // past the keep limit no bytes are read, only hashed
  const digest = whole ? sha256(read.bytes) : read.sha256;
  if (typeof digest !== 'string') return { ok: false };
  return { ok: true, existed: true, sha256: digest, bytes: whole ? read.bytes : null, size: read.size, identity: read.identity ?? null };
}

const sameIdentity = (left, right) => Boolean(left && right) && left.dev === right.dev && left.ino === right.ino
  && left.size === right.size && left.mtimeNs === right.mtimeNs;

/**
 * The reader of one host: `state(projectId, relative)` is `readState`; `digest(projectId, relative)` answers
 * { ok, existed, sha256 } without reading the bytes again while the file is still the one last read.
 */
function createStateReader(folders) {
  const seen = new Map(); // project and path -> { identity, sha256 }
  const keyFor = (projectId, relative) => `${projectId}\u0000${relative}`;
  async function state(projectId, relative) {
    const now = await readState(folders, projectId, relative);
    const key = keyFor(projectId, relative);
    seen.delete(key);
    if (now.ok && now.existed && now.identity) {
      seen.set(key, { identity: now.identity, sha256: now.sha256 });
      while (seen.size > STATES_MAX) seen.delete(seen.keys().next().value);
    }
    return now;
  }
  async function digest(projectId, relative) {
    const held = seen.get(keyFor(projectId, relative));
    if (held) {
      const look = await Promise.resolve(folders?.readListed?.(projectId, relative, 0)).catch(() => null);
      if (look?.ok === true && sameIdentity(look.identity, held.identity)) return { ok: true, existed: true, sha256: held.sha256 };
    }
    const now = await state(projectId, relative);
    return { ok: now.ok, existed: now.existed ?? null, sha256: now.sha256 ?? null };
  }
  return Object.freeze({ state, digest });
}

// Text both sides can be compared as: a NUL in the first bytes or too large is not.
const textOf = (bytes) => (bytes && bytes.length <= DIFF_MAX_BYTES && !bytes.subarray(0, SNIFF_BYTES).includes(0)
  ? new TextDecoder('utf-8').decode(bytes) : null);

/**
 * The diff between two versions (`before` null for a file that did not exist, `after` null for one that was removed):
 * structuredDiff's answer (status, additions, deletions, hunks, truncated), or null when either side is not text.
 */
function diffOf(before, after) {
  const oldText = before === null ? '' : textOf(before);
  const newText = after === null ? '' : textOf(after);
  if (oldText === null || newText === null) return null;
  let status = 'modified';
  if (before === null) status = 'created';
  else if (after === null) status = 'deleted';
  return attempt(() => structuredDiff(oldText, newText, status), null);
}

/**
 * One change as the manifest keeps it. `before`: the file before ({ existed, sha256, bytes }), `kept` whether its bytes
 * are kept, `after` the bytes after (null: removed, or too large to hold) and `postSha` their hash.
 */
function changeEntry({ id, sessionId = null, source, path, before, kept, after, postSha, prompter, approver = null, ruleSeq = null, at }) {
  const diff = before.existed && before.bytes === null ? null : diffOf(before.existed ? before.bytes : null, after);
  return {
    snapshot_id: id, session_id: sessionId, source, path, existed: before.existed, pre_sha256: before.sha256, post_sha256: postSha,
    size_bytes: before.existed && kept ? before.bytes.length : 0, prompter_member_id: prompter,
    approver_member_id: ruleSeq === null ? approver : null, at: new Date(at).toISOString(), reverted: null, kept,
    rule_seq: Number.isSafeInteger(ruleSeq) && ruleSeq > 0 ? ruleSeq : null,
    lines_added: diff ? diff.additions : null, lines_removed: diff ? diff.deletions : null,
  };
}

/**
 * approvals: team-approvals.js (projectOf, prompterFor). review: approval-review.js (targetPathOf). folders: the
 * confined read. snapshots: project-snapshots-store.js. backend(): lazily (pending approvals, session titles, the
 * running turn). parkedTargets(projectId): the open parked waits on files. onChanged(projectId, sessionId): a change
 * was added. onRecorded(projectId, entry): the change itself, for a ticket's own copy (row 272). enabled: the kill switch.
 */
function createProjectChangesTrack({
  approvals, review, folders, snapshots, backend = () => null, parkedTargets = () => [], onChanged = () => {}, onRecorded = () => {},
  clock = Date.now, logger = null, enabled = true, randomBytes = crypto.randomBytes, heldMaxBytes = HELD_MAX_BYTES,
}) {
  const log = safeLogger(logger);
  const reader = createStateReader(folders);
  const onChain = (fn) => (typeof folders?.serialized === 'function' ? folders.serialized(fn) : fn());
  const pending = new Map(); // key(session, call) -> the file before the write
  let heldBytes = 0;
  const approvers = new Map(); // key(session, call) -> member id
  const rules = new Map(); // key(session, call) -> rule seq
  const digests = new Map(); // approval id -> Promise<{ path, existed, sha256, ok }>
  const projectOf = (sessionId) => attempt(() => approvals.projectOf(sessionId), undefined);
  const targetOf = (projectId, toolName, input) => attempt(() => review.targetPathOf(projectId, toolName, input), null);

  function remember(map, key, value, max) {
    map.delete(key);
    map.set(key, value);
    while (map.size > max) map.delete(map.keys().next().value);
  }
  function take(map, key) {
    const value = map.get(key);
    map.delete(key);
    return value;
  }
  function forget(key) {
    const record = pending.get(key);
    if (!record) return null;
    pending.delete(key);
    heldBytes -= record.bytes?.length ?? 0;
    return record;
  }
  function expire() {
    const cutoff = clock() - PENDING_AGE_MS;
    for (const [key, record] of [...pending]) if (record.atMs < cutoff) forget(key);
  }

  /** True while an allowed write of this file has not reported its result (its card is gone, the write is not done). */
  function inFlight(projectId, target) {
    const cutoff = clock() - IN_FLIGHT_MS;
    for (const record of pending.values()) if (record.projectId === projectId && record.atMs >= cutoff && sameFile(record.path, target)) return true;
    return false;
  }

  /** The router's Allow and the parked resume: who allowed this call (keyed by conversation and call). */
  function noteApprover({ sessionId, callId, memberId }) {
    if (!enabled || typeof sessionId !== 'string' || typeof callId !== 'string' || typeof memberId !== 'string') return;
    remember(approvers, keyOf(sessionId, callId), memberId, NOTES_MAX);
  }

  /** The backend port: holds the file as it is before an approved write. Never throws; answers null. */
  async function beforeWrite({ sessionId, streamId, callId, toolName, input } = {}) {
    try {
      if (!enabled || !isRuleTool(toolName) || typeof sessionId !== 'string' || typeof callId !== 'string' || !callId) return null;
      const projectId = projectOf(sessionId);
      if (typeof projectId !== 'string') return null;
      const target = targetOf(projectId, toolName, input);
      if (target === null || target.length > PATH_MAX || safeLabel(target, PATH_MAX) !== target) return null;
      const prompter = attempt(() => approvals.prompterFor(sessionId, buildScopedApprovalId({ sessionId, streamId, callId })), null)
        || attempt(() => turnStarter(backend(), sessionId), null);
      await onChain(async () => {
        expire();
        const key = keyOf(sessionId, callId);
        forget(key);
        if (pending.size >= PENDING_MAX) { log('WARN', 'team_changes.pending_full', { project_id: projectId }); return; }
        const state = await reader.state(projectId, target);
        if (!state.ok) { log('INFO', 'team_changes.unverifiable', { project_id: projectId }); return; }
        const fits = state.bytes !== null && heldBytes + state.bytes.length <= heldMaxBytes;
        const kept = !state.existed || fits;
        const record = { projectId, sessionId, callId, toolName, path: target, existed: state.existed, preSha: state.sha256,
          bytes: state.existed && kept ? state.bytes : null, kept, prompter: typeof prompter === 'string' ? prompter : null,
          atMs: clock() };
        pending.set(key, record);
        heldBytes += record.bytes?.length ?? 0;
      });
    } catch {
      log('WARN', 'team_changes.before_write_failed', {});
    }
    return null;
  }

  // The change one finished call made, if any: added to the project's snapshots.
  async function finalize(event) {
    const key = keyOf(event.sessionId, event.callId);
    const record = forget(key);
    const approver = take(approvers, key) ?? null;
    const ruleSeq = take(rules, key) ?? null;
    if (!record) return;
    const now = await reader.state(record.projectId, record.path);
    if (!now.ok || !now.existed || (record.existed && now.sha256 === record.preSha)) return;
    const entry = changeEntry({ id: newCollabId('snap_', clock(), randomBytes), sessionId: record.sessionId, source: record.toolName,
      path: record.path, before: { existed: record.existed, sha256: record.preSha, bytes: record.bytes }, kept: record.kept,
      after: now.bytes, postSha: now.sha256, prompter: record.prompter, approver, ruleSeq, at: clock() });
    const added = snapshots.add(record.projectId, entry, record.existed && record.kept ? record.bytes : null);
    if (added.ok !== true) { log('WARN', 'team_changes.record_failed', { project_id: record.projectId, reason: added.error?.reason }); return; }
    attempt(() => onChanged(record.projectId, record.sessionId, [entry.path]));
    attempt(() => onRecorded(record.projectId, entry));
  }

  // A card opened: the file's digest now, for the live check at Allow.
  function cardOpened(event) {
    if (!isRuleTool(event.toolName) || typeof event.approvalId !== 'string') return;
    const projectId = projectOf(event.sessionId);
    if (typeof projectId !== 'string') return;
    const raw = attempt(() => backend()?.pendingToolApprovals?.get?.(event.approvalId)?.toolInput, null) ?? event.input;
    const target = targetOf(projectId, event.toolName, raw);
    if (target === null) return;
    const read = reader.digest(projectId, target).then((state) => ({ ...state, path: target }), () => ({ ok: false }));
    remember(digests, event.approvalId, read, DIGESTS_MAX);
  }

  /** The `chat-stream` listener. Never throws. */
  function onStream(event) {
    if (!enabled || !event || typeof event.sessionId !== 'string') return;
    try {
      if (event.type === 'tool_result' && typeof event.callId === 'string') {
        expire(); // a turn that ended without its result frees its held bytes here, not at the next write
        finalize(event).catch(() => log('WARN', 'team_changes.finalize_failed', {}));
      } else if (event.type === 'tool_approval_needed') {
        cardOpened(event);
      } else if (event.type === 'tool_use' && typeof event.callId === 'string') {
        if (Number.isSafeInteger(event.teamRuleSeq)) remember(rules, keyOf(event.sessionId, event.callId), event.teamRuleSeq, NOTES_MAX);
        // An answered card's digest is no longer needed (the router took it before the answer applied).
        if (typeof event.approvalId === 'string' && event.status && event.status !== 'pending') digests.delete(event.approvalId);
      }
    } catch {
      log('WARN', 'team_changes.stream_hook_failed', {});
    }
  }

  /**
   * The router's live check at an Allow: true when the card's file is no longer what it was when the card opened (or
   * could not be read then or now, as for a card that waits). A file write whose digest is not held any more counts as
   * changed, since nobody can tell (JB-597). False for a call that writes no file, or with the feature off.
   */
  async function targetChanged({ approvalId, projectId, toolName, input }) {
    if (!enabled || !isRuleTool(toolName) || typeof approvalId !== 'string') return false;
    const target = targetOf(projectId, toolName, input);
    const captured = digests.get(approvalId);
    if (!captured) return target !== null;
    const before = await captured;
    if (!before?.ok || target === null || target !== before.path) return true;
    const now = await reader.digest(projectId, target);
    return !now.ok || now.existed !== before.existed || now.sha256 !== before.sha256;
  }

  /**
   * What the live card took of its file: a promise of { ok, path, existed, sha256 } ({ ok: false } for a file the read
   * refused), or null when nothing was. A card withdrawn to wait durably reports no answer, so it is still here then.
   */
  const cardDigest = (approvalId) => digests.get(approvalId) ?? null;

  const titleOf = (sessionId) => {
    if (typeof sessionId !== 'string') return null;
    const title = attempt(() => backend()?.sessionStore?.peekSessionSummary?.(sessionId)?.title, null);
    // One line on the client: line and paragraph separators too, not only control characters.
    return safeLabel(typeof title === 'string' ? title : '', TITLE_MAX).replace(/[\p{Zl}\p{Zp}]/gu, ' ').trim() || null;
  };

  /**
   * The conversation of a write waiting on this file (a live card, else a parked wait), or null; `exceptSessionId`'s
   * own waits are passed over.
   */
  function waitingSession(projectId, target, exceptSessionId = null) {
    const live = attempt(() => [...(backend()?.pendingToolApprovals?.values?.() ?? [])].slice(0, PENDING_SCAN_MAX), []);
    for (const entry of live) {
      if (typeof entry?.sessionId !== 'string' || entry.sessionId === exceptSessionId || projectOf(entry.sessionId) !== projectId) continue;
      if (sameFile(targetOf(projectId, entry.toolName, entry.toolInput), target)) return entry.sessionId;
    }
    const parked = attempt(() => parkedTargets(projectId), []) || [];
    return parked.find((item) => item.session_id !== exceptSessionId && sameFile(item.target_path, target))?.session_id ?? null;
  }

  /**
   * The collision warning of a waiting write in `sessionId`, or null: { path, edited: { session_id, title, source,
   * prompter_member_id, approver_member_id, rule, at } | null, pending: { session_id, title } | null }.
   */
  function collisionFor(projectId, sessionId, toolName, input) {
    if (!enabled || !isRuleTool(toolName) || typeof projectId !== 'string') return null;
    try {
      const target = targetOf(projectId, toolName, input);
      if (target === null) return null;
      const since = clock() - LIMITS.COLLISION_WINDOW_MS;
      const change = snapshots.newest(projectId,
        (entry) => entry.session_id !== sessionId && entry.reverted === null && entry.source !== 'revert' && sameFile(entry.path, target),
        (entry) => Date.parse(entry.at) < since);
      const waiting = waitingSession(projectId, target, sessionId);
      if (!change && !waiting) return null;
      return {
        path: safeLabel(target, PATH_MAX),
        edited: change ? { session_id: change.session_id, title: titleOf(change.session_id), source: change.source,
          prompter_member_id: change.prompter_member_id, approver_member_id: change.approver_member_id,
          rule: change.rule_seq !== null, at: change.at } : null,
        pending: waiting ? { session_id: waiting, title: titleOf(waiting) } : null,
      };
    } catch {
      return null;
    }
  }

  /** Hands the backend its port and the stream listener; answers the removers. */
  function attach(host) {
    const port = Object.freeze({ beforeWrite });
    host.teamChanges = port;
    host.on?.('chat-stream', onStream);
    return [() => { if (host.teamChanges === port) delete host.teamChanges; }, () => host.off?.('chat-stream', onStream)];
  }

  return Object.freeze({ beforeWrite, onStream, noteApprover, targetChanged, cardDigest, collisionFor, titleOf, inFlight, attach,
    digestOf: reader.digest, waitingSession });
}

module.exports = { changeEntry, createProjectChangesTrack, createStateReader, diffOf, pathKey, readState, sha256 };
