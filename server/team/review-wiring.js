'use strict';

// Row 223 Phase 5: the review wiring of a team host, built by team-collab-host.js. It joins the review checks
// (approval-review.js) and the durable wait (team-parked.js) and hands them out in two places:
// - `withReview(approvals)`: the approvals object the router gets (team-main.js), plus `review`, which the decision
//   handlers (command-router-decisions.js), the ask (command-router-redo.js) and the snapshot (session-snapshots.js
//   `reviewOf`) read;
// - `attach(backend)`: the backend ports `teamReview` and `teamParking`, row 186's records, and the pool's project model.
// Off: `JENNY_ENABLE_TEAM_COLLAB=0` turns the durable wait off (cards keep today's 10-minute wait). The review policy a
// project admin set is a security setting and stays enforced: Second Eyes and protected paths still apply.
// Row 223 Phase 6: the project Changes (project-changes.js) are built here too, over the same review and parked waits:
// each waiting write carries `collision` (live cards and parked records), the router's Allow notes its approver and
// checks the file against the card's digest (`noteApprover`, `targetChanged`), the parked resume notes its approver,
// and the backend gets the `teamChanges` port and the stream listener. Off with the same switch.

const { isFeatureEnabledByDefault } = require('../../services/feature-flags');
const { createApprovalReview } = require('./approval-review');
const { createProjectChanges } = require('./project-changes');
const { createTeamParked } = require('./team-parked');

function createReviewWiring({ config, settings, writersOf, isWriter, approvals, nameOf, folders, pool, backend, publish, clock, logger,
  env = process.env, directory = null, authorize = () => null, single = () => null, onChangeRecorded = () => {} }) {
  const enabled = isFeatureEnabledByDefault(env.JENNY_ENABLE_TEAM_COLLAB, true);
  const review = createApprovalReview({ settings, writersOf, projectOf: (id) => approvals.projectOf(id), nameOf, backend, clock });
  let changes = null;
  const parked = createTeamParked({ userDataPath: config.userDataPath, review, approvals, isWriter, folders, pool, backend, publish, clock,
    logger, enabled, onAllowed: (note) => changes?.noteApprover(note), cardDigest: (approvalId) => changes?.cardDigest(approvalId) ?? null });
  changes = createProjectChanges({ config, approvals, review, folders, single, directory, authorize, backend,
    parkedTargets: (projectId) => parked.targetsIn(projectId), publish, clock, logger, enabled, onRecorded: onChangeRecorded });

  // The review part of one conversation's snapshot, or null for a conversation in no team project.
  function snapshotOf(sessionId) {
    const projectId = approvals.projectOf(sessionId);
    if (typeof projectId !== 'string') return null;
    const pending = backend()?.pendingToolApprovals;
    const held = review.policy(projectId); // one read for the whole snapshot
    return {
      decorate: (entry) => {
        const input = pending?.get?.(entry.approval_id)?.toolInput;
        return { ...entry, requested_reviewer: review.reviewerOf(entry.approval_id, sessionId),
          protected_path: review.protectedPathOf(projectId, entry.tool_name, input, held),
          collision: changes.collisionFor(projectId, sessionId, entry.tool_name, input) };
      },
      parked_approvals: parked.listFor(sessionId).map((item) => ({ ...item, collision: item.target_path === null ? null
        : changes.collisionFor(projectId, sessionId, item.tool_name, { path: item.target_path }) })),
      review: review.reviewOf(projectId, held),
    };
  }

  const port = Object.freeze({
    check: review.check, guidanceText: review.guidanceText, tag: review.tag, untag: review.untag,
    isParked: parked.isParked, tagParked: parked.tagParked, answer: parked.answer, resume: parked.resume, snapshotOf,
    noteApprover: changes.noteApprover, targetChanged: changes.targetChanged,
  });

  return Object.freeze({
    withReview: (base) => Object.freeze({ ...base, review: port }),
    attach: (host) => [review.attach(host), ...parked.attach(host), ...changes.attach(host)],
    changes,
  });
}

module.exports = { createReviewWiring };
