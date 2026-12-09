'use strict';

const { hostFailure } = require('../api-contract');
const { isFeatureEnabledByDefault } = require('../../services/feature-flags');
const { ACTIVE_STATUS, readTeamLifecycle, writeTeamLifecycle } = require('../../services/backend/session-team-lifecycle');
const { createWritePipeline } = require('./conversation-shared');

/**
 * Row 223 Phase 7 (C1): a project conversation's status and pin on a team host, built beside the message handlers
 * (conversation-messages.js). One operation on the registry row `conversation.lifecycle` (a writer of the project):
 *
 * - `team.project.conversation.status` { project_id, session_id[, status, pinned] } (one of the two at least): sets
 *   the status (`active`, `needs_review`, `resolved`) and/or the pin for everyone in the project. The conversation
 *   must be in the named project and equal the envelope's (conversation-gate.js), else it reads as not existing.
 *   Answers { session_id, team_status, team_pinned, revision }.
 *
 * A status that crosses `resolved` is written to the project audit first, as `conversation_resolved` or
 * `conversation_reopened` (the member and the conversation, nothing else); a failed audit write leaves the status as
 * it was (`team_audit_unavailable`). A pin and a review mark are not audited. Nothing here starts a turn, holds a
 * lease, moves the conversation's revision or its recency; a resolved conversation is not read-only.
 *
 * A change publishes `session_changed` { reason: 'status' } to the conversation's audience; values that are already
 * stored write and publish nothing. Off: `JENNY_ENABLE_TEAM_COLLAB=0` builds no handler, so the operation is unsupported.
 */
const OPERATION = 'team.project.conversation.status';
const RESOLVED = 'resolved';

const conversationLifecycleEnabled = (env = process.env) => isFeatureEnabledByDefault(env.JENNY_ENABLE_TEAM_COLLAB, true);

function createConversationLifecycle({
  backend, conversationGate, receipts, runReceipt, queue, trustedAuthor, publish, currentRevision, audit,
}) {
  const store = () => backend.sessionStore;
  const failure = (kind, reason, command, retryable = false) => hostFailure(kind, reason, command.request_id, retryable);

  // The router's check again, the conversation's project and its envelope id: { memberId } or { failure }.
  function admission(command, context) {
    const refused = conversationGate.gate(command, context);
    if (refused) return { failure: refused };
    const memberId = trustedAuthor(context)?.member_id;
    return memberId ? { memberId } : { failure: failure('forbidden', 'member_author_required', command) };
  }

  function change(command, { memberId }) {
    const { session_id: sessionId, project_id: projectId, status, pinned } = command.params;
    const current = readTeamLifecycle(store(), sessionId);
    const was = { team_status: current.team_status ?? ACTIVE_STATUS, team_pinned: current.team_pinned === true };
    const next = { team_status: status ?? was.team_status, team_pinned: pinned ?? was.team_pinned };
    const answer = () => ({ ok: true, session_id: sessionId, ...next, revision: currentRevision(sessionId) });
    if (next.team_status === was.team_status && next.team_pinned === was.team_pinned) return answer();
    if ((next.team_status === RESOLVED) !== (was.team_status === RESOLVED)) {
      let audited;
      try {
        audited = audit({ kind: next.team_status === RESOLVED ? 'conversation_resolved' : 'conversation_reopened',
          project_id: projectId, session_id: sessionId, actor_member_id: memberId });
      } catch { audited = null; }
      if (audited?.ok !== true) return failure('unavailable', 'team_audit_unavailable', command, true);
    }
    if (!writeTeamLifecycle(store(), sessionId, next)) return failure('persistence', 'team_message_write_failed', command, true);
    publish('session_changed', { session_id: sessionId, revision: currentRevision(sessionId), reason: 'status' });
    return answer();
  }

  // The conversations' one write order: a receipt's answer, the gate, the member's rate, the receipt, then the gate again
  // inside the conversation's queue (conversation-shared.js). A status change grows nothing, so disk room is not asked.
  const dispatch = createWritePipeline({ receipts, runReceipt, queue, canAdmit: () => true, admission,
    writes: { [OPERATION]: change }, grows: [] });

  return Object.freeze({ handles: (operation) => operation === OPERATION, dispatch });
}

module.exports = { OPERATION, conversationLifecycleEnabled, createConversationLifecycle };
