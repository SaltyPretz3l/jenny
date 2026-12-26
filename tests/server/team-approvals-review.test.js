'use strict';

// new-test-file: row 223 review wiring end to end (the real review policy module over a temp settings store, through the
// real router on the team project fixture); team-approvals.test.js is at the line cap.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createApprovalReview } = require('../../server/team/approval-review');
const { createProjectSettings } = require('../../server/team/project-settings');
const { createProjectSettingsStore } = require('../../server/team/project-settings-store');
const { effectiveProjectRole, roleAtLeast } = require('../../server/team/project-visibility');
const { createReviewWiring } = require('../../server/team/review-wiring');
const { createTeamParkedStore } = require('../../server/team/team-parked-store');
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

// JB-441 (a): the wiring hands the parked record the digest the live card took.
test('a card that parks after its file changed keeps the file as it was when the card opened', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-review-wiring-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = new Map([['a.txt', 'one']]);
  const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
  const host = Object.assign(new EventEmitter(), { hostMode: 'server', hostRootBoundary: true, pendingToolApprovals: new Map(),
    sessionStore: { peekSessionSummary: () => null } });
  const wiring = createReviewWiring({ config: { userDataPath: dir }, settings: { policyOf: () => ({ ok: true, review_mode: 'any_writer', protected_paths: [] }) },
    writersOf: () => 2, isWriter: () => true, nameOf: () => null, pool: () => null, backend: () => host, publish() {}, clock: Date.now, logger: null, env: {},
    approvals: { projectOf: () => 'project_alpha', prompterFor: () => 'member_alice', append: () => ({ ok: true, seq: 1 }), log() {} },
    folders: { serialized: (fn) => fn(), readListed: async (_project, rel) => { const bytes = Buffer.from(files.get(rel)); return { ok: true, size: bytes.length, bytes }; } },
    directory: { activeMemberIds: () => [], memberActor: () => null } });
  const detach = wiring.attach(host);
  t.after(() => detach.forEach((stop) => stop()));
  const store = createTeamParkedStore({ userDataPath: dir });
  const park = async (call, rel, { opened = true } = {}) => {
    const approvalId = `approval_sess_one_stream_1_${call}`;
    const event = { sessionId: 'sess_one', streamId: 'stream_1', callId: call, approvalId, toolName: 'write_file', input: { path: rel } };
    if (opened) host.emit('chat-stream', { type: 'tool_approval_needed', ...event });
    await new Promise((resolve) => { setImmediate(resolve); });
    files.set(rel, 'two');
    host.emit('chat-stream', { type: 'tool_approval_withdrawn', ...event, reason: 'runtime_pause' });
    host.teamParking.onParked({ approvalId, streamId: 'stream_1', toolInput: { path: rel }, parked: { parked_id: `parked_${call}`, session_id: 'sess_one',
      call_id: call, tool_name: 'write_file', parked_at: Date.now(), expires_at: Date.now() + 60_000 } });
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    store.open();
    return store.get(approvalId);
  };
  assert.equal((await park('call_1', 'a.txt')).target_sha256, sha('one'));
  assert.equal(await park('call_2', 'a.txt', { opened: false }), null, 'no digest was taken: no record');
});
