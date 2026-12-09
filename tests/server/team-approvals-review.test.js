'use strict';

// new-test-file: row 223 review wiring end to end (the real review policy module over a temp settings store, through the
// real router on the team project fixture); team-approvals.test.js is at the line cap.

const assert = require('node:assert/strict');
const test = require('node:test');

const { createApprovalReview } = require('../../server/team/approval-review');
const { createProjectSettings } = require('../../server/team/project-settings');
const { createProjectSettingsStore } = require('../../server/team/project-settings-store');
const { effectiveProjectRole, roleAtLeast } = require('../../server/team/project-visibility');
const { BOUNDED, reasonOf, setup } = require('./helpers/team-approvals-fixture');

// The review port the router reads, built from the real policy module as team-collab-host.js builds it: the real
// settings document under the profile, the real writer count over the member directory.
function reviewPort({ approvals, directory, config, store }) {
  const writerIn = (projectId, memberId) => roleAtLeast(effectiveProjectRole(directory, directory.memberActor(memberId), projectId), 'writer');
  const writersOf = (projectId) => directory.activeMemberIds().filter((memberId) => writerIn(projectId, memberId)).length;
  const settings = createProjectSettings({ store: createProjectSettingsStore({ userDataPath: config.userDataPath }), directory,
    writersOf, audit: (entry) => approvals.append(entry) });
  const review = createApprovalReview({ settings, writersOf, projectOf: (id) => approvals.projectOf(id),
    nameOf: (memberId) => store.getMember(memberId)?.display_name ?? null });
  return { port: Object.freeze({ check: review.check, guidanceText: review.guidanceText, tag: review.tag, untag: review.untag }),
    settings };
}

test('Second Eyes through the real router: the proposer\'s own Allow is refused, another writer\'s applies, both are in the audit', BOUNDED, async (t) => {
  let built = null;
  const s = await setup(t, { review: (parts) => { built = reviewPort(parts); return built.port; } });
  const switched = await built.settings.dispatch({ operation: 'team.project.settings.set' }, { actor: { member_id: s.member('alice') },
    params: { project_id: s.P, expected_rev: 0, review_mode: 'second_eyes' } });
  assert.equal(switched.ok, true, JSON.stringify(switched));
  // Alice started the turn, so she is the prompter of the write Jenny proposes.
  const approval = s.openApproval(s.sP);
  await s.look('alice', s.sP);
  await s.look('carl', s.sP);
  assert.equal(reasonOf(await s.resolve('alice', approval)), 'team_second_eyes_self_approval');
  assert.deepEqual(s.decided, [], 'the refused Allow applied nothing');
  assert.equal(s.entries(s.P).some((entry) => entry.kind === 'approval_decided'), false, 'and was not audited as a decision');
  const answered = await s.resolve('carl', approval);
  assert.equal(answered.ok, true, JSON.stringify(answered));
  assert.deepEqual(s.decided, [[approval.approvalId, 'approved']]);
  const decided = s.entries(s.P).filter((entry) => entry.kind === 'approval_decided');
  assert.equal(decided.length, 1);
  assert.equal(decided[0].prompter_member_id, s.member('alice'));
  assert.equal(decided[0].actor_member_id, s.member('carl'));
  assert.equal(decided[0].decision, 'approved');
});
