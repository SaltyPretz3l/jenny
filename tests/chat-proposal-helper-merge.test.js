'use strict';
// new-test-file: row 286 slice C, a new surface (the merge card: its tool, its record, the owner's click and the per-turn gate).

const { after, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const R = require('../services/backend/chat-proposal-records');
const M = require('../services/backend/chat-proposal-helper-merge-records');
const { captureHelperMergeBinding, createHelperMergePort } = require('../services/chat-proposal-helper-merge');
const { createChatProposalService } = require('../services/chat-proposal-wiring');
const { withHelperMergeGate } = require('../services/backend/helper-merge-tool-gate');
const { managedToolPreferenceInput } = require('../services/backend/managed-sidecar-chat-helpers');
const { SessionExecutionAuthority } = require('../services/backend/session-execution-authority');
const { buildFeatureFlags } = require('../services/feature-flags');
const tool = require('../services/tools/builtin/propose-helper-merge-tool');
const { createFixture, gitBinding } = require('./helpers/chat-proposal-service-fixture');
const { waitFor } = require('./helpers/session-runtime-chat-adapter-harness');
const { idleChat, launchArgs, launchRunning, reply } = require('./helpers/subagent-idle-chat');
const { buildCommittedRepo, createGitTemplates } = require('./helpers/git-template-repo');
const { cleanupTrackedResources } = require('./helpers/resource-cleanup');

const templates = createGitTemplates();
after(async () => { await templates.dispose(); await cleanupTrackedResources(); });

const HELPER = 'sess_helper_1';
const DIGEST = 'a'.repeat(64);
const input = (patch = {}) => ({ schema_version: 1, helper_session_id: HELPER, summary: 'Rounds each line.', ...patch });
const bindingOf = (patch = {}) => ({ ...gitBinding(['x']), git: null, command: null,
  helper_merge: { digest: DIGEST, files: 2, additions: 5, deletions: 1, title: 'Fix totals', branch: 'jenny-helper/fix-1a2b3c4d', ...patch } });

// The real proposal service over a stand-in for the helper worktrees.
function setup(t, { merge = async () => ({ ok: true, files: 2 }) } = {}) {
  const helper = { gone: false, outcome: '', running: false };
  const calls = [];
  const state = { helper, enabled: true, merge, bound: { ok: true } };
  const fx = createFixture(t, { serviceOptions: { helperMerge: {
    view: () => state.helper && { ...state.helper }, enabled: () => state.enabled,
    recheck: () => state.bound,
    merge: async (record) => {
      calls.push(record.binding.helper_merge.digest);
      const result = await state.merge(record);
      if (result.ok) { state.helper.outcome = 'merged'; fx.service.helperWorktreeChanged(fx.sessionId); } // as `record` does, inside the merge
      return result;
    },
  } } });
  const publish = (n = 1, patch = {}) => fx.service.publish({ kind: 'helper_merge', sessionId: fx.sessionId, sessionIncarnation: fx.sessionIncarnation,
    turnId: `turn_${n}`, toolCallId: `call_${n}`, input: input(patch), binding: bindingOf() });
  return { fx, state, calls, publish };
}
const cardState = async (fx, proposal) => (await fx.get(proposal.proposal_id)).display.state;

test('the record keeps counts and the digest, and refuses anything else', () => {
  const make = (binding, value = input()) => R.createProposalRecord({ kind: 'helper_merge', sessionId: 's', sessionIncarnation: 'i', turnId: 't', toolCallId: 'c', input: value, binding });
  const made = make(bindingOf());
  assert.equal(made.ok, true, JSON.stringify(made));
  assert.deepEqual(R.normalizeProposalRecord(structuredClone(made.record)), made.record);
  for (const patch of [{ digest: 'short' }, { files: 0 }, { additions: -1 }, { title: null }, { paths: ['a.js'] }]) assert.equal(make(bindingOf(patch)).ok, false, JSON.stringify(patch));
  assert.equal(make({ ...bindingOf(), git: gitBinding(['x']).git }).ok, false);
  for (const [args, cause] of [[{ summary: 's' }, 'field_helper_session_id'], [{ helper_session_id: '../x', summary: 's' }, 'field_helper_session_id'],
    [{ helper_session_id: HELPER, summary: ' ' }, 'field_summary'], [{ ...input(), paths: [] }, 'unknown_key']]) {
    assert.equal(M.normalizeHelperMergeInput(args).cause_code, cause);
  }
});

test('Merge calls the merge once with the reviewed digest, also for a double click, and nothing else answers the card', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { fx, calls, publish } = setup(t, { merge: async () => { await gate; return { ok: true, files: 2 }; } });
  fx.store.setSessionPreferences(fx.sessionId, { run_mode: 'auto' });
  const { proposal } = await publish();
  assert.deepEqual([proposal.decision_state, proposal.display.state, proposal.actions.merge.available], ['pending', 'pending', true], 'Auto answers no card');
  assert.equal(calls.length, 0);
  const both = [fx.decide(proposal, 'merge'), fx.decide(proposal, 'merge')];
  release();
  const [first, second] = await Promise.all(both);
  assert.deepEqual(calls, [DIGEST]);
  assert.deepEqual([first.ok, first.proposal.decision_state, first.proposal.action_state, first.proposal.display.state], [true, 'accepted', 'succeeded', 'merged']);
  assert.deepEqual([second.ok, second.reason], [false, 'not_pending']);
  assert.equal((await fx.decide(proposal, 'commit')).ok, false, "another kind's choice");
});

test('the same click sent again reports the merge it made', async (t) => {
  const { fx, calls, publish } = setup(t);
  const { proposal } = await publish();
  const decision = { decision_id: randomUUID() };
  assert.equal((await fx.decide(proposal, 'merge', decision)).ok, true);
  const again = await fx.decide(proposal, 'merge', decision);
  assert.deepEqual([again.ok, again.created, again.proposal.display.state, calls.length], [true, false, 'merged', 1]);
});

test('edits that changed after Jenny asked write nothing and make the card out of date', async (t) => {
  const { fx, publish } = setup(t, { merge: async () => ({ ok: false, reason: 'review_outdated' }) });
  const { proposal } = await publish();
  assert.equal((await fx.decide(proposal, 'merge')).reason, 'authority_changed');
  assert.equal(await cardState(fx, proposal), 'stale');
});

test('JB-623: a chat that moved to another project since merges nothing; one that cannot be checked keeps its card', async (t) => {
  const { fx, state, calls, publish } = setup(t);
  const { proposal } = await publish();
  state.bound = { ok: false, cause_code: 'unavailable' };
  const refused = await fx.decide(proposal, 'merge');
  assert.deepEqual([refused.reason, refused.retryable, await cardState(fx, proposal)], ['unavailable', true, 'pending']);
  state.bound = { ok: false, cause_code: 'root_changed' };
  assert.equal((await fx.decide(proposal, 'merge')).reason, 'authority_changed');
  assert.deepEqual([await cardState(fx, proposal), calls.length], ['stale', 0]);

  const authority = { project_id: 'p1', root_id: 'r1', root_path: 'C:\\p1', root_revision: 1, device_id: '1', inode: '1' };
  const port = createHelperMergePort({ projectAuthority: { captureSession: () => authority } });
  const record = { source_session_id: fx.sessionId, binding: { source_project_id: 'p1', workspace_id: 'r1', authority_revision: 1, root_identity: { root_id: 'r1', device_id: '1', inode: '1' } } };
  assert.deepEqual(port.recheck(record), { ok: true });
  authority.project_id = 'p2';
  assert.deepEqual(port.recheck(record), { ok: false, cause_code: 'root_changed' });
});

test('a conflict or a file that was not shown leaves the card to try again, and says which', async (t) => {
  const { fx, state, publish } = setup(t);
  const { proposal } = await publish();
  for (const reason of ['conflict', 'unseen_files', 'project_changed', 'not_recorded']) {
    state.merge = async () => ({ ok: false, reason });
    const refused = await fx.decide(proposal, 'merge');
    assert.deepEqual([refused.reason, refused.detail, refused.retryable], ['unavailable', reason, true]);
  }
  state.merge = async () => { throw new Error('C:\\secret'); };
  assert.equal((await fx.decide(proposal, 'merge')).detail, 'failed');
  assert.equal(await cardState(fx, proposal), 'pending');
  state.merge = async () => ({ ok: true, files: 2 });
  assert.equal((await fx.decide(proposal, 'merge')).ok, true);
});

test('what the panel decides settles the card, which keeps it after the helper is deleted', async (t) => {
  for (const outcome of ['merged', 'kept', 'discarded', 'taken_over']) {
    const { fx, state, calls, publish } = setup(t);
    const { proposal } = await publish();
    const events = fx.events.length;
    state.helper.outcome = outcome;
    fx.service.helperWorktreeChanged(fx.sessionId);
    const record = fx.record(proposal.proposal_id);
    assert.deepEqual([record.decision_state, record.execution.status, R.isUnresolved(record)], ['withdrawn', outcome, false]);
    assert.ok(fx.events.length > events, 'the window reads the card again');
    assert.equal((await fx.decide(proposal, 'merge')).ok, false);
    assert.equal(calls.length, 0);
    state.helper = { gone: true, outcome: '', running: false };
    assert.equal(await cardState(fx, proposal), outcome);
  }
});

test('a follow-up on the edits reads as running, then as taken over', async (t) => {
  const { fx, state, publish } = setup(t);
  const { proposal } = await publish();
  Object.assign(state.helper, { outcome: 'taken_over', running: true });
  assert.equal(await cardState(fx, proposal), 'running');
  assert.equal((await fx.get(proposal.proposal_id)).actions.merge.available, false);
  fx.service.helperWorktreeChanged(fx.sessionId);
  assert.equal(await cardState(fx, proposal), 'running', 'settled, and still said to run while it does');
  state.helper.running = false;
  assert.equal(await cardState(fx, proposal), 'taken_over');
});

test('a click on a card whose helper is settled or gone is refused as over, and the card says how', async (t) => {
  const { fx, state, calls, publish } = setup(t);
  const { proposal } = await publish();
  state.helper = { gone: true, outcome: '', running: false };
  assert.equal((await fx.decide(proposal, 'merge')).reason, 'not_pending');
  assert.equal(await cardState(fx, proposal), 'gone');
  fx.service.helperWorktreeChanged(fx.sessionId);
  assert.equal(R.isUnresolved(fx.record(proposal.proposal_id)), false, 'it does not wait for ever');
  // Settled between the read and the click: the merge itself refuses, and the card follows.
  const raced = setup(t, { merge: async () => { raced.state.helper.outcome = 'kept'; return { ok: false, reason: 'already_settled', outcome: 'kept' }; } });
  const other = (await raced.publish()).proposal;
  assert.equal((await raced.fx.decide(other, 'merge')).reason, 'not_pending');
  assert.equal(await cardState(raced.fx, other), 'kept');
  assert.equal(calls.length, 0);
});

test('an exit between the merge and its record: the card reads merged, and the start-up pass settles it', async (t) => {
  const { fx, state, publish } = setup(t);
  const { proposal } = await publish();
  state.helper.outcome = 'merged';
  assert.equal(await cardState(fx, proposal), 'merged');
  assert.equal(R.isUnresolved(fx.record(proposal.proposal_id)), true);
  fx.service.reconcileOnStartup();
  assert.deepEqual([fx.record(proposal.proposal_id).execution.status, R.isUnresolved(fx.record(proposal.proposal_id))], ['merged', false]);
});

test('dismissing during the merge does not hide that it was made', async (t) => {
  let release;
  const { fx, publish } = setup(t, { merge: () => new Promise((resolve) => { release = () => resolve({ ok: true, files: 2 }); }) });
  const { proposal } = await publish();
  const click = fx.decide(proposal, 'merge');
  await waitFor(() => release, () => 'merge started');
  assert.equal((await fx.decide(proposal, 'dismiss')).ok, true);
  release();
  const merged = await click;
  assert.deepEqual([merged.ok, merged.proposal.display.state], [true, 'merged']);
});

test('Plan and read-only chats, the switch and an unreadable helper withhold Merge; Dismiss stays', async (t) => {
  const { fx, state, calls, publish } = setup(t);
  const { proposal } = await publish();
  const reasonNow = async () => (await fx.get(proposal.proposal_id)).actions.merge.reason;
  fx.store.setSessionPreferences(fx.sessionId, { run_mode: 'plan' });
  assert.equal(await reasonNow(), 'plan_mode');
  assert.equal((await fx.decide(proposal, 'merge')).reason, 'plan_mode');
  fx.store.setSessionPreferences(fx.sessionId, { run_mode: 'ask' });
  state.enabled = false;
  assert.equal(await reasonNow(), 'unsupported_capability');
  state.enabled = true;
  state.helper = null;
  assert.equal(await reasonNow(), 'unsupported_capability');
  assert.equal(calls.length, 0);
  assert.equal((await fx.decide(proposal, 'dismiss')).proposal.display.state, 'dismissed');
});

test('a new card for the same helper replaces the older one, and only that', async (t) => {
  const { fx, publish } = setup(t);
  const first = (await publish(1)).proposal;
  const other = (await publish(2, { helper_session_id: 'sess_helper_2' })).proposal;
  const git = (await fx.publishGit(3)).proposal;
  const newer = (await publish(4)).proposal;
  const states = [first, other, git, newer].map((entry) => fx.record(entry.proposal_id).decision_state);
  assert.deepEqual(states, ['withdrawn', 'pending', 'pending', 'pending']);
  assert.equal((await publish(4)).created, false, 'the same call is not a second card');
});

// ---- the gate and the tool --------------------------------------------------------------------------------------

function gateService({ flags = {}, offered = true, waiting = [], ...rest } = {}) {
  return { featureFlags: { subagent_merge_proposals: true, session_offline_lockdown: true, ...flags },
    helperWorktrees: { offered: () => offered, describe: (summary) => ({ needsAttention: waiting.includes(summary.id) }) },
    sessionStore: { listHelperSummaries: () => waiting.map((id) => ({ id, title: 'Fix totals', helper_meta: { parent_session_id: 'c', write: { kind: 'worktree' } } })) }, ...rest };
}

test('a turn is offered the tool only where a helper may write or its edits wait', () => {
  const session = { id: 'c', run_mode: 'ask' };
  const target = { sessionId: 'c', session };
  const prefs = { disabled_tools: ['browser'] };
  const DENIED = { disabled_tools: ['propose_helper_merge'] };
  assert.equal(withHelperMergeGate(gateService(), target, prefs), prefs);
  assert.equal(withHelperMergeGate(gateService({ offered: false, waiting: ['h'] }), target, prefs), prefs);
  for (const [name, service, who] of [
    ['nothing to merge and no writing helpers', gateService({ offered: false }), target],
    ['the kill switch', gateService({ flags: { subagent_merge_proposals: false } }), target],
    ['hosted', gateService({ hostMode: 'server' }), target],
    ['a phone', gateService(), { ...target, remoteDevice: true }],
    ['a helper', gateService(), { sessionId: 'h', session: { id: 'h', session_type: 'helper' } }],
    ['Plan', gateService(), { ...target, session: { ...session, run_mode: 'plan' } }],
    ['read-only', gateService(), { ...target, session: { ...session, run_mode: 'propose' } }],
    ['lockdown', gateService(), { ...target, session: { ...session, lockdown: true } }],
    ['no worktrees', gateService({ helperWorktrees: null }), target],
    ['no chat', gateService(), { sessionId: 'c', session: null }],
  ]) assert.deepEqual(withHelperMergeGate(service, who, {}), DENIED, name);
  assert.ok(managedToolPreferenceInput({}, { service: gateService(), ...target, remoteDevice: true }).disabled_tools.includes('propose_helper_merge'));
  assert.equal(managedToolPreferenceInput({}, { service: gateService(), ...target }).disabled_tools.includes('propose_helper_merge'), false);
  assert.equal(buildFeatureFlags({}).subagent_merge_proposals, true);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_SUBAGENT_MERGE_PROPOSALS: '0' }).subagent_merge_proposals, false);
});

const FILES = [{ path: 'src/a.js', status: 'modified', additions: 4, deletions: 1 }, { path: 'src/b.js', status: 'created', additions: 1, deletions: 0 }];
const REVIEW = { ok: true, live: false, branch: 'jenny-helper/fix-1', files: FILES, total: 2,
  merge: { ready: true, conflicts: [], digest: DIGEST, unseen: { hidden: [], partial: [], unlisted: 0 }, reason: '' } };

// One live call of the tool; `review` is what the worktree service answers.
function call({ review = REVIEW, summary = { id: 'c', run_mode: 'ask' }, flags = {}, waiting = [HELPER], onReview = () => {} } = {}) {
  const rootAuthority = Object.freeze({ project_id: 'p', root_path: require('os').tmpdir(), root_id: 'root_1', root_revision: 1, device_id: 'd', inode: 'i' });
  const owner = { _sessionStore: { getSessionSummary: () => summary }, captureSession: () => rootAuthority, requireCurrent: (captured) => captured };
  const authority = new SessionExecutionAuthority({ projectAuthority: owner, permissionStore: { getSnapshot: () => ({ version: 1, legacy_policies: {}, rules: [] }) },
    knowledgeService: { getSidecarConfig: () => ({ knowledge_roots: [] }) }, resolveProjectWorkspaceServices: () => ({}), randomUUID: () => 'rev_1' });
  const service = gateService({ flags, waiting });
  const published = [];
  const active = { stream_id: 'stream_1', turn_id: 'turn_1', session_incarnation: 'inc_1' };
  service.projectAuthority = owner;
  service.helperWorktrees.review = async (raw) => { onReview(active); published.reviewed = raw; return review; };
  Object.assign(service.sessionStore, { getActiveTurn: () => active, getSessionSummary: () => summary, peekSessionSummary: () => ({ id: HELPER, title: 'Fix totals' }) });
  service.chatProposals = { publish: async (request) => { published.push(request); return { ok: true, proposal: { proposal_id: `proposal_${'b'.repeat(64)}`, revision: 1, decision_state: 'pending', action_state: 'none' } }; } };
  const context = { sessionId: 'c', streamId: 'stream_1', logicalTurnId: 'turn_1', sessionIncarnation: 'inc_1', callId: 'call_1', backendService: service,
    executionAuthority: authority.captureSession('c', { requestId: 'stream_1', mode: summary.run_mode === 'plan' ? 'plan' : 'assist', approvalMode: 'prompt' }) };
  return { published, run: (args = { helper_session_id: HELPER, summary: 'Rounds each line.' }) => tool.execute(args, context) };
}

test('the tool reads the edits, records the card and gives Jenny the files with their counts', async () => {
  const { published, run } = call();
  const result = await run();
  assert.equal(result.isError, false, result.content);
  assert.deepEqual(published.reviewed, { sessionId: 'c', helperSessionId: HELPER });
  assert.equal(published[0].kind, 'helper_merge');
  assert.deepEqual(published[0].binding.helper_merge, { digest: DIGEST, files: 2, additions: 5, deletions: 1, title: 'Fix totals', branch: 'jenny-helper/fix-1' });
  assert.equal(JSON.stringify(published[0]).includes('src/a.js'), false, 'no path in the record');
  assert.match(result.content, /Merge button[^]*not in the project until[^]*2 changed files:\n- src\/a\.js \(\+4 -1\)\n- src\/b\.js \(created, \+1 -0\)/u);
  assert.deepEqual([result.metadata.result_kind, result.metadata.decision_state], ['helper_merge_proposal', 'pending']);
});

test('edits that need a look still get a card, and a file that may hold secrets is not named', async () => {
  const conflict = await call({ review: { ...REVIEW, merge: { ...REVIEW.merge, ready: false, conflicts: ['src/a.js'], reason: 'conflict' } } }).run();
  assert.match(conflict.content, /some of the same lines/u);
  const hidden = await call({ review: { ...REVIEW, files: [...FILES, { path: '.env', status: 'created', hidden: true }], total: 3, merge: { ...REVIEW.merge, unseen: { hidden: ['.env'], partial: [], unlisted: 0 } } } }).run();
  assert.equal(hidden.isError, false);
  assert.equal(hidden.content.includes('.env'), false);
  const many = Array.from({ length: 45 }, (_, index) => ({ path: `f${index}.js`, status: 'modified', additions: 1, deletions: 0 }));
  assert.match((await call({ review: { ...REVIEW, files: many, total: 60 } }).run()).content, /- and 30 more$/u);
});

test('what cannot be proposed says why in plain words and records nothing', async () => {
  for (const [review, words] of [
    [{ ok: false, reason: 'not_found' }, /Helpers whose edits wait: sess_helper_1 \("Fix totals"\)/u],
    [{ ok: false, reason: 'shared_folder' }, /already in the project/u],
    [{ ok: false, reason: 'already_settled', outcome: 'discarded' }, /The user discarded/u],
    [{ ok: false, reason: 'already_settled', outcome: 'taken_over' }, /follow-up/u],
    [{ ...REVIEW, live: true, merge: null }, /still working/u],
    [{ ...REVIEW, files: [], total: 0 }, /changed no file/u],
    [{ ...REVIEW, merge: { ready: false, reason: 'too_large' } }, /too large/u],
    [{ ...REVIEW, merge: { ready: false, reason: 'git_failed' } }, /cannot be read right now/u],
  ]) {
    const { published, run } = call({ review });
    const result = await run();
    assert.equal(result.isError, true);
    assert.match(result.content, words);
    assert.equal(published.length, 0);
  }
  assert.match((await call().run({ summary: 's' })).content, /'helper_session_id' argument/u);
});

test('the tool checks the turn itself: Plan, read-only, lockdown, the switch, and a turn that ended meanwhile', async () => {
  for (const options of [{ summary: { id: 'c', run_mode: 'plan' } }, { summary: { id: 'c', run_mode: 'propose' } },
    { summary: { id: 'c', run_mode: 'ask', lockdown: true } }, { flags: { subagent_merge_proposals: false } }]) {
    const { published, run } = call(options);
    assert.equal((await run()).errorCode, 'CMP-PROPOSAL-0009', JSON.stringify(options));
    assert.equal(published.length, 0);
  }
  const { published, run } = call({ onReview: (active) => { active.turn_id = 'turn_2'; } });
  assert.equal((await run()).errorCode, 'CMP-PROPOSAL-0007');
  assert.equal(published.length, 0);
});

// ---- a real helper worktree ---------------------------------------------------------------------------------------

test('with a real worktree: the click puts the edits in the project, and a file changed after the card stops it', async (t) => {
  const root = fs.realpathSync.native(await templates.copy('merge-card', (dir) => buildCommittedRepo(dir, { 'app.txt': 'one\ntwo\n' }), 'jenny-merge-card-'));
  const h = await idleChat(t, { project: { root } });
  h.service.featureFlags.subagent_merge_proposals = true;
  const events = [];
  h.service.chatProposals = createChatProposalService({ backendService: h.service, emit: (event) => events.push(event) });
  t.after(() => h.service.chatProposals.dispose());
  const run = await launchRunning(h, { ...launchArgs(h), mode: 'write', title: 'Fix the app' });
  const helperSessionId = run.answer.helperSessionId;
  const at = h.service.sessionStore.peekSessionSummary(helperSessionId).worktree_path;
  fs.writeFileSync(path.join(at, 'app.txt'), 'one\nTWO\n');
  const capture = () => captureHelperMergeBinding({ backendService: h.service, sessionId: h.sessionId, helperSessionId });
  assert.equal((await capture()).reason, 'still_running');
  reply(h, run.work, 'Done.');
  run.entry.complete();
  await waitFor(() => h.service.sessionStore.peekSessionSummary(helperSessionId).helper_write_state?.files === 1, () => JSON.stringify(h.logs.slice(-5)));
  let n = 0;
  const offer = async () => {
    const captured = await capture();
    assert.equal(captured.ok, true, JSON.stringify(captured));
    n += 1;
    const made = await h.service.chatProposals.publish({ kind: 'helper_merge', sessionId: h.sessionId, turnId: `turn_card_${n}`, toolCallId: `call_${n}`,
      sessionIncarnation: h.service.sessionStore.getSession(h.sessionId).session_incarnation, input: input({ helper_session_id: helperSessionId }), binding: captured.binding });
    assert.equal(made.ok, true, JSON.stringify(made));
    return made.proposal;
  };
  const click = (proposal) => h.service.chatProposals.decide({ schema_version: 1, session_id: h.sessionId, proposal_id: proposal.proposal_id,
    expected_revision: proposal.revision, decision_id: randomUUID(), choice: 'merge' });
  const first = await offer();
  assert.equal(first.display.state, 'pending');
  fs.writeFileSync(path.join(at, 'late.txt'), 'late\n');
  assert.equal((await click(first)).reason, 'authority_changed');
  assert.equal(fs.readFileSync(path.join(root, 'app.txt'), 'utf8'), 'one\ntwo\n');
  const second = await offer();
  const merged = await click(second);
  assert.deepEqual([merged.ok, merged.proposal?.decision_state, merged.proposal?.display.state], [true, 'accepted', 'merged'], JSON.stringify(merged));
  assert.equal(fs.readFileSync(path.join(root, 'app.txt'), 'utf8'), 'one\nTWO\n');
  assert.ok(fs.existsSync(path.join(root, 'late.txt')));
  assert.equal(createHelperMergePort(h.service).view({ source_session_id: h.sessionId, normalized_input: input({ helper_session_id: helperSessionId }) }).outcome, 'merged');
  assert.ok(events.some((event) => event.session_id === h.sessionId));
});
