'use strict';

/* services/chat-proposal-helper-merge.js - the merge card (row 286 slice C): what the proposal is bound to, the owner's
 * click, and keeping the card in step with the Helpers panel.
 *
 * Nothing here writes a project file. The click calls the same `helperWorktrees.merge` as the panel, with the digest of
 * the review Jenny proposed on and never with leave to merge files the owner was not shown, so edits that changed since,
 * a conflict, or a hidden file are refused there. The helper's own record says what became of the edits; a card whose
 * record could not be written afterwards still reads right.
 */

const contract = require('./chat-proposal-contract');
const { captureCommonBinding, recheckCommonBinding } = require('./chat-proposal-binding');
const { helpersOf } = require('./backend/helper-session-list');
const { isHelperSession } = require('./backend/session-type');
const { MERGE_KIND, TITLE_CHARS, acceptMerge, settleMerge } = require('./backend/chat-proposal-helper-merge-records');

const { fail, succeed } = contract;
const merging = new WeakMap(); // service -> Map of proposal id -> the merge in flight

// A worktree nobody has decided about yet. Asked before `describe`, which reads a settled helper's record from disk.
const undecided = (summary) => summary.helper_meta?.write?.kind === 'worktree' && !summary.helper_write_state?.outcome;
const isLive = (service, summary) => undecided(summary) && !service.helperWorktrees.describe(summary).needsAttention;
const attemptOf = (summary) => summary.helper_meta?.attempt?.number || 1;

// Whether a later attempt still works in this helper's worktree.
function followUpRuns(service, summary) {
  const { worktree_id: worktreeId } = summary.helper_meta.write;
  return helpersOf(service.sessionStore, summary.helper_meta.parent_session_id).some((other) => other.id !== summary.id
    && other.helper_meta.write?.worktree_id === worktreeId && attemptOf(other) > attemptOf(summary) && isLive(service, other));
}

/** What the proposal service needs of the helper worktrees, resolved lazily: they are composed after it. */
function createHelperMergePort(service) {
  return {
    // -> { gone, outcome, running }, or null when it cannot be read now.
    view(record) {
      try {
        if (!service.helperWorktrees || !service.sessionStore) return null;
        const summary = service.sessionStore.peekSessionSummary(record.normalized_input.helper_session_id);
        // Deleted, or opened as a full chat: either may leave the edits on disk, so nothing is said about them.
        if (!isHelperSession(summary) || summary.helper_meta?.parent_session_id !== record.source_session_id || !summary.helper_meta.write) {
          return { gone: true, outcome: '', running: false };
        }
        const outcome = summary.helper_write_state?.outcome || '';
        return { gone: false, outcome, running: outcome === 'taken_over' ? followUpRuns(service, summary) : isLive(service, summary) };
      } catch { return null; }
    },
    neverProposed: (sessionId) => service.sessionStore?.peekSessionSummary?.(sessionId)?.coordination_revision === 0,
    enabled: () => service.featureFlags?.subagent_merge_proposals === true && Boolean(service.helperWorktrees),
    // The chat may have moved to another project, or its folder changed, since the card was made (JB-623).
    recheck: (record) => recheckCommonBinding(record, { backendService: service }),
    merge: (record) => service.helperWorktrees.merge({ sessionId: record.source_session_id,
      helperSessionId: record.normalized_input.helper_session_id, reviewed: record.binding.helper_merge.digest }),
  };
}

const sum = (files, key) => files.reduce((total, file) => total + (Number.isSafeInteger(file[key]) ? file[key] : 0), 0);

/** The helpers of this chat whose edits wait for the owner, newest first: `[{ id, title }]`. */
function waitingHelpers(service, sessionId) {
  return helpersOf(service.sessionStore, sessionId).filter((summary) => undecided(summary) && service.helperWorktrees.describe(summary).needsAttention)
    .map((summary) => ({ id: summary.id, title: String(summary.title || '') }));
}

/**
 * Reads the helper's edits as the panel does. -> `{ ok: true, binding, review }`, or `{ ok: false, reason }` with the
 * worktree service's own reason (`outcome` with already_settled), `no_edits`, or a binding failure under `binding`.
 */
async function captureHelperMergeBinding({ backendService, sessionId, trusted = null, helperSessionId }) {
  const common = captureCommonBinding({ backendService, sessionId, trusted });
  if (!common.ok) return { ok: false, reason: 'binding', binding: common };
  const review = await backendService.helperWorktrees.review({ sessionId, helperSessionId });
  if (!review.ok) return { ok: false, reason: review.reason, outcome: review.outcome };
  if (review.live) return { ok: false, reason: 'still_running' };
  if (!review.total || review.merge?.reason === 'mode_only') return { ok: false, reason: 'no_edits' };
  if (!review.merge?.digest) return { ok: false, reason: review.merge?.reason || 'unavailable' };
  const title = String(backendService.sessionStore.peekSessionSummary(helperSessionId)?.title || '').toWellFormed();
  return { ok: true, review, binding: { ...common.binding, helper_merge: { digest: review.merge.digest, files: review.total,
    additions: sum(review.files, 'additions'), deletions: sum(review.files, 'deletions'),
    title: Array.from(title).slice(0, TITLE_CHARS).join(''), branch: review.branch || null } } };
}

// ---- the owner's click ------------------------------------------------------------------------------------------

function inFlight(svc) {
  if (!merging.has(svc)) merging.set(svc, new Map());
  return merging.get(svc);
}

// The records of this kind whose edits were settled elsewhere keep how. -> whether any changed.
function settleSession(svc, sessionId, records) {
  let settled = false;
  for (const record of records) {
    if (record.kind !== MERGE_KIND || record.execution || inFlight(svc).has(record.proposal_id)) continue;
    const view = svc._helperMerge?.view(record);
    const outcome = view?.outcome || (view?.gone ? 'gone' : '');
    if (!settleMerge(record, outcome)) continue;
    const applied = svc._apply(sessionId, record.proposal_id, (current) => {
      const next = settleMerge(current, outcome);
      return next ? { record: next } : { abort: { reason: 'noop' } };
    });
    settled = settled || Boolean(applied.record);
  }
  return settled;
}

/** A helper's worktree changed (merged, kept, discarded, taken over, ended): the chat's cards follow. Never throws. */
function helperWorktreeChanged(svc, sessionId) {
  try {
    if (svc._helperMerge?.neverProposed?.(sessionId)) return; // no read of a chat that never had a card
    const read = svc._store.read(sessionId);
    if (!read.ok || read.frozen || !read.records.some((record) => record.kind === MERGE_KIND)) return;
    if (!settleSession(svc, sessionId, read.records)) svc._notifier.notify(sessionId); // no record moved, but what a card shows did
  } catch { svc._log('WARN', 'chat_proposal.merge_settle_failed', { reason: 'exception' }); }
}

/** At start. -> true for a record of this kind: it has no other runtime work to reconcile. */
function reconcileMerge(svc, sessionId, record) {
  if (record.kind !== MERGE_KIND) return false;
  settleSession(svc, sessionId, [record]);
  return true;
}

function afterRefusal(svc, req, record, reason) {
  const { session_id: sessionId, proposal_id: proposalId } = req;
  const revision = () => svc._latest(sessionId, proposalId)?.revision ?? record.revision;
  svc._log('INFO', 'chat_proposal.merge_refused', { reason: contract.stableReason(reason) });
  if (reason === 'review_outdated') {
    svc._apply(sessionId, proposalId, (current) => {
      const next = svc._records.markStale(current, { causeCode: 'edits_changed' });
      return next ? { record: next } : { abort: { reason: 'noop' } };
    });
    return fail('authority_changed', { currentRevision: revision() });
  }
  if (reason === 'already_settled' || reason === 'not_found') {
    settleSession(svc, sessionId, [record]);
    return fail('not_pending', { currentRevision: revision() });
  }
  return fail('unavailable', { currentRevision: record.revision, retryable: true, detail: reason });
}

async function mergeOnce(svc, req, record) {
  let result;
  let bound = { ok: true };
  try {
    bound = svc._helperMerge.recheck(record);
    if (bound.ok) result = await svc._helperMerge.merge(record);
  } catch { result = { ok: false, reason: 'failed' }; }
  inFlight(svc).delete(record.proposal_id);
  if (!bound.ok) return svc._bindingFailure(req, svc._latest(req.session_id, record.proposal_id) || record, bound);
  if (result?.ok !== true) return afterRefusal(svc, req, record, result?.reason || 'failed');
  const kept = svc._persistDecision(req, svc._latest(req.session_id, record.proposal_id) || record,
    (current) => acceptMerge(current, { decisionId: req.decision_id, now: svc._now() }));
  if (kept.ok) return kept;
  // The edits are in the project whatever became of the record, so the card says so.
  svc._log('WARN', 'chat_proposal.merge_not_recorded', { reason: kept.reason });
  settleSession(svc, req.session_id, [record]);
  return succeed({ created: true, proposal: svc._project(svc._latest(req.session_id, record.proposal_id) || record) });
}

/** Merge, after the shared checks and the gate of `decide`. A second click waits for the first and reports what it did. */
async function decideMerge(svc, req, record) {
  const flights = inFlight(svc);
  const first = flights.get(record.proposal_id);
  if (first) {
    await first;
    const latest = svc._latest(req.session_id, record.proposal_id) || record;
    return svc._decisionReplay(latest, req) || svc._notPending(latest);
  }
  const flight = Promise.resolve().then(() => mergeOnce(svc, req, record)); // after it is listed, or a quick failure stays listed
  flights.set(record.proposal_id, flight);
  return flight;
}

module.exports = { captureHelperMergeBinding, createHelperMergePort, decideMerge, helperWorktreeChanged, reconcileMerge, waitingHelpers };
