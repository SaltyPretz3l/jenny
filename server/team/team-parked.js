'use strict';

// Row 223 Phase 5 (TEAM_COLLABORATION_OVERHAUL_2026-12-07.md 3.5): durable approvals on a team host, built on row 186's
// parked approvals (services/backend/parked-approval-service.js), not a copy of them. Built once by team-collab-host.js.
//
// Park. Row 186 is attached to the team backend with `team: true` once the port `teamParking` is set. A card of a team
// project conversation stays live for PARK_GRACE_MS (the waiter's grace timer), or until the last writer stops viewing
// it (team-approvals.js `onUnattended`), then row 186 pauses its turn: the turn's send ends, so its GPU lease goes back.
// `onParked` then writes this host's record (team-parked-store.js): the prompter, the project, the target path and
// the SHA-256 of the file as it was when the live card opened (`cardDigest`: a teammate's edit while the card was live
// is a changed file, JB-441; with none, no record is written), who was asked to review, the review mode, and the
// project's wait limit.
//
// Answer. `answer` takes `approval.resolve` for a waiting card (decision-revision = row 186's parked id). The review
// checks run against the answering member's live role (the router's authorize and approval-review.js `check`). A Deny
// ends the turn (row 186 deny; D2 A: guidance is not sent, the member keeps it to send). An Allow, in this order: the
// file is hashed again on the host (a different file: approval_target_changed audited, the wait closed as changed,
// nothing runs and no GPU is asked for); the pool is asked whether any GPU could run the chat now (a read, nothing
// queued); then `approval_decided` is audited and row 186 resumes the turn, whose re-asked approval its stored Allow
// answers. With no eligible GPU the Allow is kept as `ready_waiting_gpu` and nothing runs until a member presses Resume
// now (`resume`, which runs the same checks again). Nothing is replayed by itself; nobody is asked twice.
//
// Expire. A sweep (start, then every minute while a record exists) closes a wait past its project's limit (row 186
// expired, `approval_expired` audited), drops a record whose row 186 wait has gone, and closes a row 186 wait of this
// host with no record of its own (a lost file: no member may answer it without its prompter and digest).
// Logs and audit entries carry ids and reason words only: never a path, a digest or a name.

const path = require('node:path');

const { hostFailure } = require('../api-contract');
const { LIMITS } = require('./collab-contract');
const { createStateReader } = require('./project-changes-track');
const { safeLabel } = require('./review-text');
const { isRuleTool } = require('./project-rules-match');
const { safeLogger } = require('./safe-logger');
const { startSweeps } = require('./sweep-timer');
const { createTeamParkedStore } = require('./team-parked-store');

const SWEEP_MS = 60_000;
// A row 186 wait this young may still be getting its record (row 186's own sweep can confirm it before `onParked`).
const ORPHAN_GRACE_MS = 2 * 60_000;
const TARGET_MAX = 1024;
const SUMMARY_MAX = 240;
const OPEN_STATES = new Set(['parked', 'ready_waiting_gpu']);
const iso = (ms) => new Date(ms).toISOString();

/**
 * userDataPath: the host profile. review: approval-review.js. approvals: team-approvals.js (prompterFor, projectOf,
 * append, log). isWriter(projectId, memberId): active now with at least the writer role (a stored Allow). folders: { readListed } (the confined project read).
 * cardDigest(approvalId): what the live card took of its file (project-changes-track.js). pool(), backend(): lazily. publish(type, payload):
 * the host's events. service: the row 186 functions (a test seam).
 */
function createTeamParked({
  userDataPath, review, approvals, isWriter = () => false, folders = null, pool = () => null, backend = () => null, publish = () => {},
  clock = Date.now, logger = null, enabled = true, timers = { setInterval, clearInterval }, onAllowed = () => {}, cardDigest = () => null,
  service = require('../../services/backend/parked-approval-service'),
  createStore = (options) => createTeamParkedStore(options),
}) {
  const say = safeLogger(logger);
  const store = createStore({ userDataPath, logger, now: clock });
  // Approval ids whose record is being written (the file hash is read first): the sweep leaves their wait alone.
  const capturing = new Set();
  // Approval ids an answer or a Resume is working on: a second one is stale, and the sweep leaves them alone.
  const answering = new Set();
  let host = null;
  let timer = null;
  const attempt = (fn, fallback) => { try { return fn(); } catch { return fallback; } };
  const projectOf = (sessionId) => attempt(() => approvals.projectOf(sessionId), undefined);
  const row186 = (parkedId) => attempt(() => host?.parkedDecisions?.get?.(parkedId) ?? null, null);
  const changed = (sessionId) => attempt(() => publish('session_changed', { session_id: sessionId, reason: 'review' }), null);

  // The file as it is now: { existed, sha256 } (the hash of all of it, through the changes' one reader), or
  // { unverifiable: true } when the confined read refuses a file that is there (a link, a hard link, a sensitive name,
  // an I/O error): such a wait is never resumed.
  const reader = createStateReader(folders);
  async function digestOf(projectId, relative) {
    if (relative === null || typeof folders?.readListed !== 'function') return { existed: null, sha256: null };
    const now = await reader.digest(projectId, relative);
    return now.ok ? { existed: now.existed, sha256: now.sha256 } : { unverifiable: true, existed: null, sha256: null };
  }
  const sameTarget = (meta, now) => now.unverifiable !== true && now.existed === meta.target_existed && now.sha256 === meta.target_sha256;

  // ---------------------------------------------------------------- the backend port

  function mayPark({ sessionId, toolName, input } = {}) {
    if (!enabled || !store.available()) return false;
    const projectId = projectOf(sessionId);
    if (typeof projectId !== 'string') return false;
    // A write is parked only when its target can be checked again before it runs, and named to members as it is.
    if (!isRuleTool(toolName)) return true;
    const target = review.targetPathOf(projectId, toolName, input);
    return target !== null && target.length <= TARGET_MAX && safeLabel(target, TARGET_MAX) === target;
  }

  async function capture({ approvalId, streamId, parked, toolInput }) {
    const sessionId = parked.session_id;
    const projectId = projectOf(sessionId);
    const prompter = attempt(() => approvals.prompterFor(sessionId, approvalId), null);
    if (typeof projectId !== 'string' || !prompter) return false;
    const targetPath = isRuleTool(parked.tool_name) ? review.targetPathOf(projectId, parked.tool_name, toolInput) : null;
    const target = targetPath === null ? { existed: null, sha256: null } : await cardDigest(approvalId);
    if (targetPath !== null && (target?.ok !== true || target.path !== targetPath)) return false; // no record: the sweep closes the wait (fail closed)
    const policy = review.policy(projectId);
    const ttl = Number.isSafeInteger(policy.approval_ttl_ms) ? policy.approval_ttl_ms : LIMITS.APPROVAL_TTL_DEFAULT_MS;
    return store.put({ approval_id: approvalId, parked_id: parked.parked_id, session_id: sessionId, stream_id: streamId,
      call_id: parked.call_id, project_id: projectId, prompter_member_id: prompter, tool_name: parked.tool_name,
      target_path: targetPath, target_sha256: target.sha256, target_existed: target.existed,
      requested_reviewer: review.reviewerOf(approvalId, sessionId), review_mode: policy.review_mode === 'second_eyes'
        ? 'second_eyes' : 'any_writer', state: 'parked', decision: null, parked_at: iso(parked.parked_at),
      expires_at: iso(Math.min(parked.expires_at, parked.parked_at + ttl)) });
  }

  function onParked(input) {
    const approvalId = input?.approvalId;
    if (typeof approvalId !== 'string' || !input.parked?.parked_id) return;
    capturing.add(approvalId);
    capture(input).then((written) => {
      if (!written) say('WARN', 'team_parked.record_unwritten', { session_id: input.parked.session_id });
    }, () => say('WARN', 'team_parked.record_unwritten', { session_id: input.parked.session_id })).finally(() => {
      capturing.delete(approvalId);
      review.untag(approvalId);
      changed(input.parked.session_id);
      keepSweeping();
    });
  }

  // ---------------------------------------------------------------- closing

  // Closes the row 186 wait (`closingAs`: denied, expired or changed) and drops this host's record.
  async function close(meta, closingAs) {
    const record = row186(meta.parked_id);
    if (record) await service.closeParked(host, record, closingAs).catch(() => null);
    store.remove(meta.approval_id);
    changed(meta.session_id);
  }

  function auditExpired(meta) {
    const written = approvals.append({ kind: 'approval_expired', project_id: meta.project_id, session_id: meta.session_id,
      prompter_member_id: meta.prompter_member_id, tool_name: meta.tool_name, approval_id: meta.approval_id, call_id: meta.call_id });
    if (written?.ok !== true) say('WARN', 'team_approval.expired_unrecorded', { session_id: meta.session_id, reason: 'team_audit_unavailable' });
  }

  // ---------------------------------------------------------------- answers

  // This host's open record a member's answer names, or null (the answer is stale).
  function waitingRecord(sessionId, { approvalId, parkedId, streamId = null }) {
    const meta = store.get(approvalId);
    if (!meta || meta.session_id !== sessionId || meta.parked_id !== parkedId || (streamId !== null && meta.stream_id !== streamId)) {
      return null;
    }
    return meta;
  }

  const reviewOf = (meta, decider) => review.check({ projectId: meta.project_id, memberId: decider, prompter: meta.prompter_member_id,
    toolName: meta.tool_name, input: meta.target_path === null ? null : { path: meta.target_path }, approved: true });
  const allowStands = (meta) => isWriter(meta.project_id, meta.decision.by) && !reviewOf(meta, meta.decision.by);

  // The pre-resume checks, in order; null when the turn may resume now. `decider` is the member whose Allow it is.
  // Whether a team GPU could run the conversation now (the pool's read-only probe; no lease is taken). No pool: true.
  function gpuReady(meta) {
    const route = attempt(() => pool()?.turnRoute ?? null, null);
    if (!route || typeof route.eligible !== 'function') return true;
    const summary = attempt(() => host?.sessionStore?.peekSessionSummary?.(meta.session_id) ?? null, null);
    return attempt(() => route.eligible({ sessionId: meta.session_id, memberId: meta.prompter_member_id,
      model: typeof summary?.preferred_model === 'string' ? summary.preferred_model : '',
      allowedNodes: Array.isArray(summary?.allowed_nodes) ? summary.allowed_nodes : null }) === true, false);
  }

  // `gpuFirst` (Resume now): no GPU answers before the file is read, since nothing can run anyway; the digest still runs
  // before any lease. An Allow reads the file first, so a changed file ends the wait without asking the pool. After the
  // read the caller, the decider's role and the review checks are asked again (JB-441): `team_approval_not_ready` says
  // the decider is no writer any more.
  async function preResume(meta, decider, recheck, { gpuFirst = false } = {}) {
    const reviewRefusal = () => reviewOf(meta, decider);
    const refused = reviewRefusal();
    if (refused) return refused;
    if (gpuFirst && !gpuReady(meta)) return hostFailure('conflict', 'team_approval_waiting_gpu');
    const now = await digestOf(meta.project_id, meta.target_path);
    const again = recheck() || (isWriter(meta.project_id, decider) ? null : hostFailure('conflict', 'team_approval_not_ready')) || reviewRefusal();
    if (again) return again;
    if (meta.target_path !== null && !sameTarget(meta, now)) return hostFailure('conflict', 'team_approval_target_changed');
    return gpuReady(meta) ? null : hostFailure('conflict', 'team_approval_waiting_gpu');
  }

  async function targetChanged(meta, memberId) {
    const written = approvals.append({ kind: 'approval_target_changed', project_id: meta.project_id, session_id: meta.session_id,
      actor_member_id: memberId, prompter_member_id: meta.prompter_member_id, tool_name: meta.tool_name,
      approval_id: meta.approval_id, call_id: meta.call_id });
    if (written?.ok !== true) say('WARN', 'team_parked.target_changed_unrecorded', { session_id: meta.session_id });
    await close(meta, 'changed');
    return hostFailure('conflict', 'team_approval_target_changed');
  }

  // Row 186 resumes the turn on the stored Allow. Answers { ok } or the refusal; drops the record once it applied.
  // Row 223 Phase 6: `by` allowed it (the Changes tab's approver), noted before the turn can write.
  async function resumeTurn(meta, by) {
    attempt(() => onAllowed({ sessionId: meta.session_id, callId: meta.call_id, memberId: by }), null);
    // The resumed turn is still the recorded prompter's, not the message author's (JB-498).
    const unseed = attempt(() => host.sessionTurnActors?.seedResumeCaller(meta.session_id, meta.prompter_member_id,
      row186(meta.parked_id)?.turn_id), null);
    const resumed = await service.answerParkedApproval(host, { parked_id: meta.parked_id, decision: 'approve' }).catch(() => null);
    if (resumed?.ok !== true) {
      attempt(() => unseed?.()); // else a later turn would be put down to this one's prompter (JB-595)
      return hostFailure('conflict', 'decision_stale');
    }
    store.remove(meta.approval_id);
    changed(meta.session_id);
    return { ok: true };
  }

  /**
   * `approval.resolve` for a card that waits here. `command` is the router's; `memberId` answers; `recheck()` runs the
   * router's identity and viewing gate again after an await. Answers null when no waiting card matches (the caller
   * answers stale), else { ok, state? } or a host failure.
   */
  // One answer at a time per card: a second while one runs is stale (the first decides; nothing is audited twice).
  async function serial(approvalId, run) {
    if (answering.has(approvalId)) return hostFailure('conflict', 'decision_stale');
    answering.add(approvalId);
    try { return await run(); } finally { answering.delete(approvalId); }
  }

  // An audited decision that did not apply: the second entry names the first (as the live path does).
  function notApplied(first, entry) {
    const second = approvals.append({ ...entry, kind: 'approval_not_applied', detail: { ref_seq: first.seq } });
    if (second?.ok !== true) say('WARN', 'team_approval.not_applied_unrecorded', { session_id: entry.session_id, ref_seq: first.seq });
  }

  async function answer({ command, memberId, recheck }) {
    const { params } = command;
    const meta = waitingRecord(command.session_id, { approvalId: params.approval_id, parkedId: params.decision_revision,
      streamId: params.stream_id });
    if (!meta || !OPEN_STATES.has(meta.state)) return null;
    if (params.always !== undefined || params.plan_decision !== undefined || params.feedback !== undefined) {
      return hostFailure('invalid', 'invalid_command_parameters');
    }
    // An Allow kept for a GPU is resumed with Resume now; it can still be denied (a stale or mistaken Allow is withdrawn).
    // Unless the policy or the giver's role now forbids that Allow: it can never run, so a peer may answer (JB-526).
    if (meta.state === 'ready_waiting_gpu' && params.approved === true && allowStands(meta)) {
      return hostFailure('conflict', 'team_approval_not_waiting');
    }
    return serial(meta.approval_id, () => decideWaiting(meta, params, memberId, recheck));
  }

  async function decideWaiting(meta, params, memberId, recheck) {
    const record = row186(meta.parked_id);
    if (record?.status !== 'parked') { store.remove(meta.approval_id); return null; }
    if (clock() >= Date.parse(meta.expires_at)) { auditExpired(meta); await close(meta, 'expired'); return null; }
    const entryFor = (decision, detail = null) => ({ kind: 'approval_decided', project_id: meta.project_id,
      session_id: meta.session_id, actor_member_id: memberId, prompter_member_id: meta.prompter_member_id, tool_name: meta.tool_name,
      decision, approval_id: meta.approval_id, call_id: meta.call_id, plan_decision: null, detail });
    if (params.approved !== true) {
      const guidance = typeof params.guidance === 'string' ? [...params.guidance].length : 0;
      const entry = entryFor('denied', guidance ? { guidance_chars: guidance } : null);
      const first = approvals.append(entry);
      if (first?.ok !== true) return hostFailure('unavailable', 'team_audit_unavailable');
      const denied = await service.answerParkedApproval(host, { parked_id: meta.parked_id, decision: 'deny' }).catch(() => null);
      store.remove(meta.approval_id);
      changed(meta.session_id);
      if (denied?.ok === true) return { ok: true, state: 'denied' };
      notApplied(first, entry);
      return hostFailure('conflict', 'decision_stale');
    }
    const refused = await preResume(meta, memberId, recheck);
    if (refused?.error?.reason === 'team_approval_target_changed') return targetChanged(meta, memberId);
    if (refused && refused.error.reason !== 'team_approval_waiting_gpu') return refused;
    const entry = entryFor('approved');
    const first = approvals.append(entry);
    if (first?.ok !== true) return hostFailure('unavailable', 'team_audit_unavailable');
    if (refused) {
      // Kept, never dropped and never asked again: Resume now picks it up. The record as it is now: a reviewer may have
      // been asked, or the wait ended, during the read.
      const held = store.get(meta.approval_id);
      if (!held) { notApplied(first, entry); return hostFailure('conflict', 'decision_stale'); }
      if (!store.put({ ...held, state: 'ready_waiting_gpu', decision: { verdict: 'allow', by: memberId, at: iso(clock()), guidance_present: false } })) {
        notApplied(first, entry);
        return hostFailure('unavailable', 'team_audit_unavailable');
      }
      changed(meta.session_id);
      keepSweeping();
      return { ok: true, state: 'ready_waiting_gpu' };
    }
    const resumed = await resumeTurn(meta, memberId);
    if (resumed.ok !== true) notApplied(first, entry);
    return resumed;
  }

  /** `team.project.approval.resume`: Resume now for an Allow that waits for a GPU. Same answers as `answer`. */
  async function resume({ command, memberId, recheck }) {
    const meta = waitingRecord(command.session_id, { approvalId: command.params.approval_id, parkedId: command.params.decision_revision });
    if (!meta || meta.state !== 'ready_waiting_gpu') return hostFailure('conflict', 'team_approval_not_ready');
    return serial(meta.approval_id, () => resumeWaiting(meta, memberId, recheck));
  }

  async function resumeWaiting(meta, memberId, recheck) {
    if (row186(meta.parked_id)?.status !== 'parked') { store.remove(meta.approval_id); return hostFailure('conflict', 'team_approval_not_ready'); }
    // The Allow is only as good as its giver's role now: one who left or is no longer a writer sends it back to waiting.
    const backToWaiting = () => {
      const held = store.get(meta.approval_id); // as it is now: a reviewer may have been asked during a read
      if (held) store.put({ ...held, state: 'parked', decision: null });
      changed(meta.session_id);
      return hostFailure('conflict', 'team_approval_not_ready');
    };
    if (!isWriter(meta.project_id, meta.decision.by)) return backToWaiting();
    if (clock() >= Date.parse(meta.expires_at)) { auditExpired(meta); await close(meta, 'expired'); return hostFailure('conflict', 'team_approval_not_ready'); }
    const refused = await preResume(meta, meta.decision.by, recheck, { gpuFirst: true });
    if (refused?.error?.reason === 'team_approval_target_changed') return targetChanged(meta, memberId);
    if (refused?.error?.reason === 'team_approval_not_ready') return backToWaiting();
    // Second Eyes turned on since the Allow: it can never run, so the card waits for a peer again (JB-526).
    if (refused?.error?.reason?.startsWith('team_second_eyes')) backToWaiting();
    if (refused) return refused;
    return resumeTurn(meta, meta.decision.by);
  }

  // ---------------------------------------------------------------- reads

  /** The snapshot's `parked_approvals` of one conversation, oldest first. */
  function listFor(sessionId) {
    if (!store.available()) return [];
    const out = [];
    for (const meta of store.list({ sessionId })) {
      const record = row186(meta.parked_id);
      if (!OPEN_STATES.has(meta.state) || record?.status !== 'parked') continue;
      out.push({ approval_id: meta.approval_id, decision_revision: meta.parked_id, stream_id: meta.stream_id, call_id: meta.call_id,
        tool_name: meta.tool_name, summary: safeLabel(record.preview || '', SUMMARY_MAX),
        prompter_member_id: meta.prompter_member_id, requested_reviewer: meta.requested_reviewer,
        protected_path: meta.target_path === null ? null : review.protectedPathOf(meta.project_id, meta.tool_name, { path: meta.target_path }),
        state: meta.state, decision: meta.decision ? { verdict: meta.decision.verdict, by: meta.decision.by, at: meta.decision.at } : null,
        parked_at: meta.parked_at, expires_at: meta.expires_at, target_path: meta.target_path });
    }
    return out;
  }

  /** Asking a teammate about a waiting card names them on its record too. True when the record took it. */
  function tagParked({ approvalId, sessionId, reviewer }) {
    const meta = store.get(approvalId);
    if (!meta || meta.session_id !== sessionId || !OPEN_STATES.has(meta.state)) return false;
    const done = store.put({ ...meta, requested_reviewer: reviewer });
    if (done) changed(sessionId);
    return done;
  }
  const isParked = (approvalId, sessionId) => store.get(approvalId)?.session_id === sessionId;
  /** Row 223 Phase 6: the open waits of a project on a file, [{ session_id, target_path }] (the collision guard). */
  const targetsIn = (projectId) => (store.available() ? store.list() : [])
    .filter((meta) => meta.project_id === projectId && meta.target_path !== null && OPEN_STATES.has(meta.state))
    .map((meta) => ({ session_id: meta.session_id, target_path: meta.target_path }));

  // ---------------------------------------------------------------- the sweep

  async function sweep() {
    if (!host || !store.available()) return;
    const now = clock();
    for (const meta of store.list()) {
      if (answering.has(meta.approval_id)) continue;
      const record = row186(meta.parked_id);
      if (!record || record.status === 'closing' || !OPEN_STATES.has(meta.state)) { store.remove(meta.approval_id); changed(meta.session_id); continue; }
      if (record.status === 'parked' && now >= Date.parse(meta.expires_at)) { auditExpired(meta); await close(meta, 'expired'); }
    }
    const known = new Set(store.list().map((meta) => meta.parked_id));
    const orphans = attempt(() => host.parkedDecisions.list({ statuses: ['parked'] }), []);
    let young = 0;
    for (const record of orphans) {
      if (known.has(record.parked_id)) continue;
      if (capturing.size > 0 || !(now - record.parked_at >= ORPHAN_GRACE_MS)) { young += 1; continue; }
      await service.closeParked(host, record, 'expired').catch(() => null);
      say('WARN', 'team_parked.orphan_closed', { session_id: record.session_id });
    }
    if (young > 0) keepSweeping(); // a young orphan is looked at again
    else if (store.list().length === 0) stopSweeping();
  }
  function keepSweeping() {
    if (timer !== null || !host) return;
    timer = startSweeps({ tasks: [['team_parked.sweep_failed', sweep]], intervalMs: SWEEP_MS, timers, immediate: false,
      warn: (event) => say('WARN', event) });
  }
  function stopSweeping() {
    if (timer !== null) timers.clearInterval(timer);
    timer = null;
  }

  // ---------------------------------------------------------------- attach

  /** The backend's port and row 186's records; answers the functions that take them back. */
  function attach(backendHost, { directory } = {}) {
    host = backendHost;
    if (!enabled || !store.open()) {
      say('WARN', 'team_parked.unavailable');
      return [];
    }
    const port = Object.freeze({ graceMs: LIMITS.PARK_GRACE_MS, mayPark, onParked });
    host.teamParking = port;
    const detach = service.attachParkedApprovals(host, { directory: directory ?? path.join(userDataPath, 'session-runtime'), team: true });
    attempt(() => pool()?.bindProjectModel?.((sessionId) => {
      const projectId = projectOf(sessionId);
      return typeof projectId === 'string' ? review.policy(projectId).default_model ?? null : null;
    }), null);
    if (store.list().length > 0) keepSweeping(); // an idle host starts no timer; a park or a young orphan starts it
    sweep().catch(() => say('WARN', 'team_parked.sweep_failed'));
    return [() => { stopSweeping(); detach(); if (host?.teamParking === port) delete host.teamParking; }];
  }

  return Object.freeze({ attach, answer, resume, listFor, tagParked, isParked, targetsIn, sweep, onParked });
}

module.exports = { createTeamParked };
