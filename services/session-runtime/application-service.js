'use strict';

const controls = require('./application-controls');
const { projectWorkCoordination, projectCanonicalResult, projectRunItems } = require('./work-details');

const { normalizeSubmission, normalizeStartSubmission, normalizeResumeRequest } = require('./submission-contract');
const { RUNTIME_ERROR_CODES } = require('../backend/error-codes');
const { normalizeMessageAuthor } = require('../backend/message-author');
const {
  RuntimeProjectionError,
  normalizeSnapshotRequest,
  normalizeWorkRequest,
  projectRuntimeSnapshot,
  projectWorkRecord,
} = require('./projections');

function failure(code, reason) {
  return Object.freeze({ ok: false, error: Object.freeze({ code, reason }) });
}

function invalid(reason) {
  return failure(RUNTIME_ERROR_CODES.INVALID_REQUEST, reason);
}

function unavailable(reason = 'runtime_inspection_unavailable') {
  return failure(RUNTIME_ERROR_CODES.UNAVAILABLE, reason);
}

/* The composer can only explain a refusal it can name, so the runtime's own
 * closed vocabulary passes through: `_assertSubmissionOpen` and the submission
 * ceiling in `service.js`, `pendingCapacityReason` in `contracts.js`, and the
 * transcript/session admission guards in `services/backend/`. Anything outside
 * this set stays the opaque `runtime_submission_refused` so raw failure text
 * never reaches the renderer. */
const PASSTHROUGH_SUBMISSION_REASONS = new Set([
  'runtime_closing',
  'runtime_disabled',
  'runtime_submission_capacity',
  'host_pending_capacity',
  'project_pending_capacity',
  'session_pending_capacity',
  'pending_input_capacity',
  'runtime_transcript_cache_pressure',
  'session_busy',
  'command_sandbox_transition',
  // chat-turn-admission.js: a linked child waits for its handoff first turn (row 59).
  'linked_first_turn_pending',
  // chat-turn-admission.js: an image render holds the GPU lease.
  'gpu_busy_plugin',
  'gpu_render_unproven',
]);

function submissionRefusalReason(error) {
  /* The invoked skill is not in this chat's catalog (local-engine-requests). */
  if (error?.code === 'SKILL_NOT_AVAILABLE') return 'skill_not_available';
  if (error?.code === 'FORCE_LOCAL_UNUSABLE') return 'force_local_unusable';
  /* The durable run store latched read-only (store.js `_setReadOnly`). */
  if (error?.code === 'store_read_only') return 'runtime_store_read_only';
  /* `_assertSubmissionOpen` throws plain Errors whose MESSAGE is the code. */
  for (const value of [error?.code, error?.message]) {
    if (typeof value === 'string' && PASSTHROUGH_SUBMISSION_REASONS.has(value)) return value;
  }
  return 'runtime_submission_refused';
}

/* Team slice 3-5: the author is a trusted option beside the payload, passed only
 * by the host's chat.send and sessionRuntime.start from the authenticated actor.
 * The payload stays a closed field set, so a renderer or IPC payload that names
 * `author` is refused, and the desktop IPC handlers pass no options at all. */
function withTrustedAuthor(request, author) {
  const trusted = normalizeMessageAuthor(author);
  return trusted ? { ...request, author: trusted } : request;
}

function runtimeOwner(getRuntime, operation) {
  let runtime;
  try { runtime = getRuntime(); } catch (_error) { return null; }
  if (!runtime || typeof runtime !== 'object' || !runtime.store) return null;
  if (operation === 'snapshot' && (typeof runtime.store.getStatus !== 'function'
    || typeof runtime.store.listSummaries !== 'function'
    || typeof runtime.lanes?.snapshot !== 'function'
    || typeof runtime.resourceBroker?.snapshot !== 'function'
    || !runtime.scheduler || typeof runtime.scheduler !== 'object')) return null;
  if (operation === 'work' && typeof runtime.store.get !== 'function') return null;
  return runtime;
}

function caughtSnapshotFailure(error) {
  const reason = String(error?.code || '');
  if (reason === 'stale_cursor') {
    return failure(RUNTIME_ERROR_CODES.STALE, 'runtime_snapshot_cursor_stale');
  }
  if (['invalid_cursor', 'invalid_page_request', 'cursor_scope_mismatch'].includes(reason)) {
    return invalid('runtime_snapshot_request_invalid');
  }
  return unavailable(error instanceof RuntimeProjectionError
    ? 'runtime_projection_unavailable' : undefined);
}

// Row 257 1D: a hidden helper blocker has no chat to name or open, so the wait carries its
// display title instead (the renderer cannot look a helper up).
function withHelperBlocker(admissionWait, describeBlocker) {
  const blocker = admissionWait?.blocking_session_id;
  if (!blocker || typeof describeBlocker !== 'function') return admissionWait;
  const holder = (() => { try { return describeBlocker(blocker); } catch (_error) { return null; } })();
  return holder?.holderKind === 'helper'
    ? { ...admissionWait, blocking_helper_title: String(holder.holderTitle || '') } : admissionWait;
}

function withAdmissionWait(runtime, summary, describeBlocker) {
  let admissionWait = null;
  if (summary.status === 'pending' && typeof runtime.scheduler?.admissionWait === 'function') {
    try { admissionWait = runtime.scheduler.admissionWait(summary.work_id) ?? null; }
    catch (_error) { admissionWait = null; }
  }
  return { ...summary, admission_wait: withHelperBlocker(admissionWait, describeBlocker) };
}

// One record read per paused row, still no prompt: only a paused row needs its
// resume and start facts. Every other row stays index-only, so a long queue
// costs no disk reads per snapshot.
function readRecord(runtime, summary, record) {
  if (record) return record;
  if (summary.status !== 'paused' || typeof runtime.store?.get !== 'function') return null;
  try { return runtime.store.get(summary.work_id) || null; } catch (_error) { return null; }
}

// A paused row says whether Resume can move it, by the scheduler's own rule
// (restart-paused work with no checkpoint for its attempt cannot continue).
// Every other status, and a runtime whose scheduler cannot answer, carries null.
function withResumable(runtime, summary, work) {
  if (summary.status !== 'paused' || typeof runtime.scheduler?.canResume !== 'function') {
    return { ...summary, resumable: null };
  }
  let resumable;
  try { resumable = Boolean(work) && runtime.scheduler.canResume(work) === true; }
  catch (_error) { resumable = false; }
  return { ...summary, resumable };
}

// F2 (2026-12-14 review): a reply a restart interrupted already ran (it has an
// attempt), so the renderer must not draw its delivered prompt as a queued
// message. Null when the record was not read.
function withStartFacts(summary, work) {
  return { ...summary, started: work ? Boolean(work.attempt) : null,
    recovery_kind: work?.recovery?.kind || null };
}

function decorateSummary(runtime, summary, record = null, describeBlocker = null) {
  const work = readRecord(runtime, summary, record);
  return withStartFacts(withResumable(runtime, withAdmissionWait(runtime, summary, describeBlocker), work), work);
}

class RuntimeApplicationService {
  constructor({ getRuntime, describeBlocker = null } = {}) {
    if (typeof getRuntime !== 'function') {
      throw new TypeError('runtime_application_service_dependencies_invalid');
    }
    this.getRuntime = getRuntime;
    this.describeBlocker = typeof describeBlocker === 'function' ? describeBlocker : null;
  }

  async submit(payload, { beforeCommit, author } = {}) {
    const normalized = normalizeSubmission(payload);
    if (!normalized) return { ...invalid('runtime_submission_request_invalid'), acceptance: 'rejected' };
    const runtime = runtimeOwner(this.getRuntime, 'submit');
    if (typeof runtime?.submit !== 'function') return { ...unavailable('runtime_unavailable'), acceptance: 'rejected' };
    const guard = controls.createCommitGuard(beforeCommit);
    try {
      return await runtime.submit(withTrustedAuthor(normalized.request, author),
        { idempotencyKey: normalized.idempotencyKey, beforeCommit: guard.check });
    } catch (error) {
      guard.rethrow(error);
      if (error?.code === 'idempotency_conflict') return { ...failure(RUNTIME_ERROR_CODES.STALE, 'idempotency_conflict'), acceptance: 'unknown' };
      return { ...unavailable(submissionRefusalReason(error)),
        acceptance: error?.submissionOutcome === 'rejected' ? 'rejected' : 'unknown' };
    }
  }

  async start(payload, { beforeCommit, author } = {}) {
    const normalized = normalizeStartSubmission(payload);
    if (!normalized) return invalid('runtime_start_request_invalid');
    const runtime = runtimeOwner(this.getRuntime, 'start');
    if (typeof runtime?.start !== 'function') return unavailable('runtime_unavailable');
    const { request, ...options } = normalized;
    const guard = controls.createCommitGuard(beforeCommit);
    try { return await runtime.start(withTrustedAuthor(request, author), { ...options, beforeCommit: guard.check }); }
    catch (error) {
      guard.rethrow(error);
      if (error?.code === 'idempotency_conflict') return failure(RUNTIME_ERROR_CODES.STALE, 'idempotency_conflict');
      return unavailable('runtime_start_refused');
    }
  }

  pause(payload) {
    const normalized = normalizeResumeRequest(payload);
    if (!normalized) return invalid('runtime_pause_request_invalid');
    const runtime = runtimeOwner(this.getRuntime, 'pause');
    if (typeof runtime?.pause !== 'function') return unavailable('runtime_unavailable');
    try {
      if (runtime.store.get(normalized.workId)?.revision !== normalized.expectedRevision) {
        return failure(RUNTIME_ERROR_CODES.STALE, 'revision_conflict');
      }
      const result = runtime.pause(normalized.workId, { expectedRevision: normalized.expectedRevision });
      return ['requested', 'paused'].includes(result.status)
        ? Object.freeze({ ok: true, work_id: normalized.workId, status: result.status })
        : unavailable('runtime_pause_refused');
    } catch (error) {
      return error?.code === 'revision_conflict' ? failure(RUNTIME_ERROR_CODES.STALE, 'revision_conflict')
        : unavailable('runtime_pause_refused');
    }
  }

  resume(payload) {
    const normalized = normalizeResumeRequest(payload);
    if (!normalized) return invalid('runtime_resume_request_invalid');
    const runtime = runtimeOwner(this.getRuntime, 'resume');
    if (typeof runtime?.resume !== 'function') return unavailable('runtime_unavailable');
    try {
      if (runtime.store.get(normalized.workId)?.revision !== normalized.expectedRevision) {
        return failure(RUNTIME_ERROR_CODES.STALE, 'revision_conflict');
      }
      const result = runtime.resume(normalized.workId, normalized.expectedRevision);
      // Surface the runtime's own reason so callers can tell a transient refusal apart.
      return result.status === 'accepted' ? Object.freeze({ ok: true, work_id: normalized.workId })
        : unavailable(String(result.reason || 'runtime_resume_refused'));
    } catch (error) {
      return error?.code === 'revision_conflict' ? failure(RUNTIME_ERROR_CODES.STALE, 'revision_conflict')
        : unavailable(String(error?.code || 'runtime_resume_refused'));
    }
  }

  cancel(payload) { return controls.cancel(runtimeOwner(this.getRuntime, 'cancel'), payload); }

  updatePending(payload, { beforeCommit, author } = {}) {
    // `author` is the trusted editor (team host only); the runtime refuses another member's queued prompt.
    const runtime = runtimeOwner(this.getRuntime, 'update');
    const editing = runtime && { updatePending: async (workId, options) => {
      try { return await runtime.updatePending(workId, { ...options, editor: author }); }
      catch (error) { if (error?.code === 'pending_update_forbidden') return failure(RUNTIME_ERROR_CODES.ADMISSION_REJECTED, error.code); throw error; }
    } };
    return controls.updatePending(editing, payload, { beforeCommit });
  }

  updateLimits(payload) { return controls.updateLimits(runtimeOwner(this.getRuntime, 'limits'), payload); }

  getResult(payload) {
    const request = normalizeWorkRequest(payload);
    if (!request || Object.keys(payload).some(key => key !== 'work_id')) return invalid('runtime_result_request_invalid');
    const runtime = runtimeOwner(this.getRuntime, 'work');
    if (!runtime) return unavailable('runtime_unavailable');
    try { return projectCanonicalResult(runtime, runtime.store.get(request.workId)); }
    catch (_error) { return unavailable('runtime_result_unavailable'); }
  }

  getSnapshot(payload = {}) {
    const request = normalizeSnapshotRequest(payload);
    if (!request) return invalid('runtime_snapshot_request_invalid');
    const runtime = runtimeOwner(this.getRuntime, 'snapshot');
    if (!runtime) return unavailable('runtime_unavailable');
    try {
      const runs = request.view === 'runs' && typeof runtime.store.listRunSummaries === 'function'
        ? runtime.store.listRunSummaries({ limit: request.limit, projectId: request.projectId,
          finishedSince: request.finishedSince }) : null;
      if (request.view === 'runs' && !runs) return unavailable('runtime_runs_view_unavailable');
      const listed = runs ? null : runtime.store.listSummaries(request);
      const page = listed ? { ...listed,
        items: listed.items.map(summary => decorateSummary(runtime, summary, null, this.describeBlocker)) } : null;
      return projectRuntimeSnapshot({
        runtime,
        page,
        runs: runs ? { ...runs, items: projectRunItems(runtime,
          runs.items.map(summary => decorateSummary(runtime, summary, null, this.describeBlocker))) } : null,
        storeStatus: runtime.store.getStatus(),
        laneSnapshot: runtime.lanes.snapshot(),
        resourceSnapshot: runtime.resourceBroker.snapshot(),
      });
    } catch (error) {
      return caughtSnapshotFailure(error);
    }
  }

  getWork(payload = {}) {
    const request = normalizeWorkRequest(payload);
    if (!request) return invalid('runtime_work_request_invalid');
    const runtime = runtimeOwner(this.getRuntime, 'work');
    if (!runtime) return unavailable('runtime_unavailable');
    try {
      const work = runtime.store.get(request.workId);
      if (!work) return failure(RUNTIME_ERROR_CODES.NOT_FOUND, 'runtime_work_not_found');
      const projected = projectWorkRecord(decorateSummary(runtime, work, work, this.describeBlocker));
      return { ...projected, coordination: projectWorkCoordination(runtime, work, request) };
    } catch (error) {
      return unavailable(error instanceof RuntimeProjectionError
        ? 'runtime_projection_unavailable' : undefined);
    }
  }
}

module.exports = { RuntimeApplicationService };
