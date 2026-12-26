'use strict';

// new-test-file: row 223 Phase 5 client surface; tests/team-project-ipc.test.js is at its 600-line cap
//
// Row 223 Phase 5 (collaborative approvals) on the member client: the Deny guidance, the Ask a teammate note and tag,
// Resume now, the widened project settings, the parked approvals and the review part of a conversation snapshot, and
// the sentences of the Phase 5 reason words. Payloads run through the real validator; answers through the real
// project-answers.js; the sends through the real team projects client over a fake manager.

const assert = require('node:assert/strict');
const test = require('node:test');

const { validatePayload, PROJECT_OPERATIONS } = require('../services/team/ipc-methods');
const { checkedEvent, projectAnswer } = require('../services/team/project-answers');
const { PROJECT_REASONS } = require('../services/team/project-reasons');
const { createTeamProjects } = require('../services/team/team-projects');
const { reasons } = require('../renderer/shell/renderer-settings-team-reasons');
const { LIMITS } = require('../server/team/collab-contract');

const TEAM = 'team_fakeTeam000000000';
const PROJECT = 'project_alpha';
const SESSION = 'sess_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const ME = 'member_aaaaaaaaaaaaaaaaaaaaaaaa';
const OTHER = 'member_bbbbbbbbbbbbbbbbbbbbbbbb';
const AT = '2026-12-07T10:00:00.000Z';
const LATER = '2026-12-14T10:00:00.000Z';

const ok = (method, payload) => validatePayload(method, payload);
const refused = (answer, reason = 'team_answer_invalid') => answer.ok === false && answer.error.reason === reason;
const memberId = (letter) => `member_${letter.repeat(24)}`;

const DECIDE = { team_id: TEAM, session_id: SESSION, stream_id: 'stream_1', approval_id: 'approval_x', decision_revision: 'rev_1', approved: false };
const ASK = { team_id: TEAM, project_id: PROJECT, session_id: SESSION, member_id: OTHER };
const SET = { team_id: TEAM, project_id: PROJECT, expected_rev: 2 };
const RESUME = { team_id: TEAM, project_id: PROJECT, session_id: SESSION, approval_id: 'approval_x', decision_revision: 'parked_abc-123_X' };

function fakeProjects(answer = () => ({ ok: true })) {
  const sent = [];
  const manager = { snapshot: () => ({ state: 'online', member_state: 'active', role: 'member' }),
    onEvent: () => () => {},
    command: async (operation, params, options) => { sent.push({ operation, params, envelope: options?.envelope }); return answer(operation, params); } };
  const timers = { setTimeout: () => ({ unref() {} }), clearTimeout() {} };
  const projects = createTeamProjects({ push: () => {}, log: () => {}, timers });
  projects.connectionChanged(TEAM, manager);
  return { projects, sent };
}

// ----------------------------------------------------------------------------- conversationDecide guidance

test('conversationDecide guidance: a Deny only, 1 to 800 code points, not blank, tab and line breaks kept', () => {
  assert.equal(ok('conversationDecide', DECIDE).ok, true);
  for (const guidance of ['Use the other folder.', 'two\nlines\tand a tab\r\n', 'x'.repeat(800), '😀'.repeat(800), ' a ']) {
    assert.deepEqual(ok('conversationDecide', { ...DECIDE, guidance }), { ok: true, value: { ...DECIDE, guidance } }, guidance.slice(0, 20));
  }
  const bad = [
    { ...DECIDE, guidance: '' }, { ...DECIDE, guidance: '   \n\t' }, { ...DECIDE, guidance: 'x'.repeat(801) }, { ...DECIDE, guidance: '😀'.repeat(801) },
    { ...DECIDE, guidance: 'bell\u0007' }, { ...DECIDE, guidance: 'null\u0000' }, { ...DECIDE, guidance: 'a\ud800' }, { ...DECIDE, guidance: 5 },
    { ...DECIDE, guidance: null },
    // Only with approved === false and none of always, plan_decision, feedback.
    { ...DECIDE, approved: true, guidance: 'Use the other folder.' },
    { ...DECIDE, guidance: 'x', always: 'ask' }, { ...DECIDE, guidance: 'x', plan_decision: 'rejected' }, { ...DECIDE, guidance: 'x', feedback: 'y' },
  ];
  for (const payload of bad) assert.equal(ok('conversationDecide', payload).ok, false, JSON.stringify(payload).slice(0, 120));
  // Every earlier shape still holds.
  assert.equal(ok('conversationDecide', { ...DECIDE, approved: true, always: 'rule' }).ok, true);
  assert.equal(ok('conversationDecide', { ...DECIDE, approved: true, plan_decision: 'accepted', feedback: 'ok' }).ok, true);
  assert.equal(ok('conversationDecide', { ...DECIDE, approved: false, always: 'ask' }).ok, false);
});

test('conversationDecide sends approval.resolve with the same keys plus the guidance', async () => {
  const f = fakeProjects();
  await f.projects.call('conversationDecide', { ...DECIDE, guidance: 'Use the other folder.' });
  await f.projects.call('conversationDecide', DECIDE);
  const base = { stream_id: 'stream_1', approval_id: 'approval_x', decision_revision: 'rev_1', approved: false };
  assert.deepEqual(f.sent.filter((one) => one.operation === 'approval.resolve').map((one) => [one.operation, one.params, one.envelope]), [
    ['approval.resolve', { ...base, guidance: 'Use the other folder.' }, { session_id: SESSION }],
    ['approval.resolve', base, { session_id: SESSION }],
  ]);
  await f.projects.stopAll();
});

// ----------------------------------------------------------------------------- projectAskTeammate note and tag

test('projectAskTeammate note and tag_approval: a one-line note of 0 to 200, a tag only with an approval', () => {
  assert.equal(ok('projectAskTeammate', ASK).ok, true);
  const withApproval = { ...ASK, approval_id: 'approval_x' };
  for (const extra of [{ note: 'Could you look at this?' }, { note: '' }, { note: 'x'.repeat(200) }, { note: '😀'.repeat(200) },
    { tag_approval: true },{ tag_approval: false }, { note: 'Please', tag_approval: true }]) {
    assert.deepEqual(ok('projectAskTeammate', { ...withApproval, ...extra }), { ok: true, value: { ...withApproval, ...extra } }, JSON.stringify(extra));
  }
  assert.equal(ok('projectAskTeammate', { ...ASK, note: 'no approval needed for a note' }).ok, true);
  const bad = [
    { ...ASK, tag_approval: true }, { ...ASK, tag_approval: false }, { ...withApproval, tag_approval: 'yes' }, { ...withApproval, tag_approval: 1 },
    { ...ASK, note: 'x'.repeat(201) }, { ...ASK, note: '😀'.repeat(201) }, { ...ASK, note: 'two\nlines' }, { ...ASK, note: 'cr\r' }, { ...ASK, note: 'a\tb' },{ ...ASK, note: 'bell\u0007' },
    { ...ASK, note: 'sep ' }, { ...ASK, note: 'para ' }, { ...ASK, note: 'a\ud800' }, { ...ASK, note: 5 }, { ...ASK, note: null },
  ];
  for (const payload of bad) assert.equal(ok('projectAskTeammate', payload).ok, false, JSON.stringify(payload).slice(0, 120));
});

test('projectAskTeammate sends team.project.ask with the note and the tag', async () => {
  const f = fakeProjects();
  const payload = { ...ASK, approval_id: 'approval_x', note: 'Please look', tag_approval: true };
  assert.deepEqual(await f.projects.call('projectAskTeammate', payload), { ok: true });
  const { team_id: _team, ...params } = payload;
  assert.deepEqual(f.sent.filter((one) => one.operation === 'team.project.ask').map((one) => [one.operation, one.params]), [['team.project.ask', params]]);
  await f.projects.stopAll();
});

// ----------------------------------------------------------------------------- conversationResume

test('conversationResume payload: project, conversation, approval and the parked decision id, closed', () => {
  assert.deepEqual(ok('conversationResume', RESUME), { ok: true, value: RESUME });
  const bad = [
    { ...RESUME, approval_id: undefined }, { ...RESUME, decision_revision: undefined }, { ...RESUME, project_id: undefined },
    { ...RESUME, session_id: 'nope' }, { ...RESUME, approval_id: '' }, { ...RESUME, approval_id: 'has space' }, { ...RESUME, approval_id: 'x'.repeat(513) },
    { ...RESUME, decision_revision: '' }, { ...RESUME, decision_revision: 'has space' }, { ...RESUME, decision_revision: 'x'.repeat(129) },
    { ...RESUME, extra: 1 }, { ...RESUME, stream_id: 'stream_1' }, null, [], 'text',
  ];
  for (const payload of bad) assert.equal(ok('conversationResume', payload).ok, false, JSON.stringify(payload));
});

test('conversationResume sends team.project.approval.resume with the approval and revision, the conversation on the envelope', async () => {
  assert.equal(PROJECT_OPERATIONS.conversationResume, 'team.project.approval.resume');
  const f = fakeProjects();
  assert.deepEqual(await f.projects.call('conversationResume', RESUME), { ok: true });
  assert.deepEqual(f.sent.filter((one) => one.operation === 'team.project.approval.resume'), [{ operation: 'team.project.approval.resume',
    params: { approval_id: 'approval_x', decision_revision: 'parked_abc-123_X' }, envelope: { session_id: SESSION } }]);
  const failed = fakeProjects(() => ({ ok: false, error: { code: 'CMP-HOST-0001', reason: 'team_approval_not_ready', x: 1 } }));
  assert.deepEqual(await failed.projects.call('conversationResume', RESUME),
    { ok: false, error: { code: 'CMP-HOST-0001', reason: 'team_approval_not_ready' } });
  await f.projects.stopAll();
  await failed.projects.stopAll();
});

// ----------------------------------------------------------------------------- project settings

test('projectSettingsSet: at least one of pulse, review_mode, protected_paths, approval_ttl_ms and default_model', () => {
  const pulse = { enabled: true, events: ['plan'] };
  for (const extra of [{ pulse }, { review_mode: 'second_eyes' }, { review_mode: 'any_writer' }, { protected_paths: [] },
    { protected_paths: ['config', 'src/secrets'] }, { approval_ttl_ms: LIMITS.APPROVAL_TTL_MIN_MS }, { approval_ttl_ms: LIMITS.APPROVAL_TTL_MAX_MS },
    { default_model: null }, { default_model: 'qwen3:8b' }, { default_model: 'm'.repeat(200) },
    { pulse, review_mode: 'second_eyes', protected_paths: ['docs'], approval_ttl_ms: 3_600_000, default_model: null }]) {
    assert.deepEqual(ok('projectSettingsSet', { ...SET, ...extra }), { ok: true, value: { ...SET, ...extra } }, JSON.stringify(extra));
  }
  const bad = [
    SET, { ...SET, extra: 1 }, { ...SET, expected_rev: -1 }, { team_id: TEAM, project_id: PROJECT, review_mode: 'second_eyes' },
    { ...SET, review_mode: 'everyone' }, { ...SET, review_mode: null }, { ...SET, review_mode: 2 },
    { ...SET, protected_paths: ['.git'] }, { ...SET, protected_paths: ['/abs'] }, { ...SET, protected_paths: ['../up'] }, { ...SET, protected_paths: ['CONFI~1'] },
    { ...SET, protected_paths: ['a', 'A'] }, { ...SET, protected_paths: [null] }, { ...SET, protected_paths: 'config' },
    { ...SET, protected_paths: Array.from({ length: 33 }, (_, index) => `dir${index}`) },
    { ...SET, approval_ttl_ms: LIMITS.APPROVAL_TTL_MIN_MS - 1 }, { ...SET, approval_ttl_ms: LIMITS.APPROVAL_TTL_MAX_MS + 1 }, { ...SET, approval_ttl_ms: 0 },
    { ...SET, approval_ttl_ms: 1.5 * LIMITS.APPROVAL_TTL_MIN_MS + 0.5 }, { ...SET, approval_ttl_ms: '3600000' }, { ...SET, approval_ttl_ms: null },
    { ...SET, default_model: '' }, { ...SET, default_model: ' padded ' }, { ...SET, default_model: 'm'.repeat(201) }, { ...SET, default_model: 'two\nlines' },
    { ...SET, default_model: 5 }, { ...SET, default_model: undefined, pulse: { enabled: true } },
  ];
  for (const payload of bad) assert.equal(ok('projectSettingsSet', payload).ok, false, JSON.stringify(payload).slice(0, 140));
});

test('projectSettingsSet sends team.project.settings.set with exactly the fields given', async () => {
  const f = fakeProjects((operation) => (operation === 'team.project.settings.set' ? { ok: true, settings: HOST_SETTINGS() } : { ok: true }));
  const payload = { ...SET, review_mode: 'second_eyes', protected_paths: ['config'], approval_ttl_ms: 3_600_000, default_model: null };
  const answer = await f.projects.call('projectSettingsSet', payload);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  const { team_id: _team, ...params } = payload;
  assert.deepEqual(f.sent.filter((one) => one.operation === 'team.project.settings.set').map((one) => [one.operation, one.params]), [['team.project.settings.set', params]]);
  await f.projects.stopAll();
});

const HOST_SETTINGS = (extra = {}) => ({ project_id: PROJECT, rev: 3, review_mode: 'second_eyes', protected_paths: ['config', 'src/secrets'],
  approval_ttl_ms: 3_600_000, default_model: 'qwen3:8b', pulse: { enabled: true, events: ['plan', 'upload'] }, execution_mode: 'off',
  updated_by: ME, updated_at: AT, ...extra });
const answered = (change) => projectAnswer('team.project.settings.get', { ok: true, settings: HOST_SETTINGS(change) }, { project_id: PROJECT });

test('the settings answer carries the four review fields, the host\'s execution_mode and a default deps report (row 145 E1)', () => {
  const answer = answered();
  assert.deepEqual(answer, { ok: true, settings: { project_id: PROJECT, rev: 3, review_mode: 'second_eyes', protected_paths: ['config', 'src/secrets'],
    approval_ttl_ms: 3_600_000, default_model: 'qwen3:8b', pulse: { enabled: true, events: ['plan', 'upload'] }, execution_mode: 'off',
    deps: { state: 'none', prepared_at: null, prepared_by: null, reason: null }, updated_by: ME, updated_at: AT } });
  assert.equal(answered({ default_model: null, review_mode: 'any_writer', protected_paths: [] }).settings.default_model, null);
});

test('a settings answer with a bad review field is refused whole', () => {
  const bad = [
    { review_mode: 'everyone' }, { review_mode: undefined }, { protected_paths: undefined }, { protected_paths: 'config' }, { protected_paths: ['.git'] },
    { protected_paths: [3] }, { protected_paths: Array.from({ length: 33 }, (_, index) => `dir${index}`) },
    { approval_ttl_ms: LIMITS.APPROVAL_TTL_MIN_MS - 1 }, { approval_ttl_ms: LIMITS.APPROVAL_TTL_MAX_MS + 1 }, { approval_ttl_ms: 1.5 },
    { approval_ttl_ms: undefined }, { default_model: undefined }, { default_model: '' }, { default_model: 'x'.repeat(201) }, { default_model: 'a\nb' },
    { default_model: 7 },
  ];
  for (const change of bad) assert.ok(refused(answered(change)), JSON.stringify(change).slice(0, 120));
});

// ----------------------------------------------------------------------------- snapshot

const baseSnapshot = (extra = {}) => ({ cursor: 4, session: { session_id: SESSION, title: 'T', revision: 'r1', plan_mode: false }, messages: [],
  message_count: 0, has_more: false, active_turn: null, pending_approvals: [], pending_questions: [], ...extra });
const snapshotOf = (extra) => projectAnswer('sessions.snapshot', { ok: true, snapshot: baseSnapshot(extra) });
const REVIEWER = { member_id: OTHER, by: ME, at: AT, note: 'Could you look?' };
const PARKED = (extra = {}) => ({ approval_id: 'approval_x', decision_revision: 'parked_abc-123_X', stream_id: 'stream_1', call_id: 'call_1',
  tool_name: 'write_file', summary: 'Write notes.md', prompter_member_id: ME, requested_reviewer: REVIEWER, protected_path: 'config',
  state: 'parked', decision: null, parked_at: AT, expires_at: LATER, target_path: 'notes.md', ...extra });

test('a snapshot without parked_approvals or review answers an empty list and a null review', () => {
  const answer = snapshotOf();
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual([answer.snapshot.parked_approvals, answer.snapshot.review], [[], null]);
});

test('a snapshot carries its parked approvals and its review mode', () => {
  const waiting = PARKED({ state: 'ready_waiting_gpu', decision: { verdict: 'allow', by: OTHER, at: AT } });
  const nothing = PARKED({ approval_id: 'approval_y', decision_revision: 'parked_2', prompter_member_id: null, requested_reviewer: null,
    protected_path: null, target_path: null });
  const answer = snapshotOf({ parked_approvals: [PARKED(), waiting, nothing], review: { mode: 'second_eyes', sole_writer: false } });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual(answer.snapshot.parked_approvals, [PARKED(), waiting, nothing]);
  assert.deepEqual(answer.snapshot.review, { mode: 'second_eyes', sole_writer: false });
});

test('a pending approval may name its requested reviewer and its protected path', () => {
  const pending = { approval_id: 'approval_x', decision_revision: 'rev_1', stream_id: 'stream_1', tool_name: 'write_file', call_id: 'call_1',
    summary: 'Write notes.md', prompter_member_id: ME };
  const withReviewer = snapshotOf({ pending_approvals: [{ ...pending, requested_reviewer: REVIEWER, protected_path: 'config' }] });
  assert.equal(withReviewer.ok, true, JSON.stringify(withReviewer));
  assert.deepEqual([withReviewer.snapshot.pending_approvals[0].requested_reviewer, withReviewer.snapshot.pending_approvals[0].protected_path],
    [REVIEWER, 'config']);
  const nulls = snapshotOf({ pending_approvals: [{ ...pending, requested_reviewer: null, protected_path: null }] });
  assert.equal(nulls.ok, true);
  assert.equal(snapshotOf({ pending_approvals: [pending] }).ok, true);
  for (const change of [{ requested_reviewer: 'x' }, { requested_reviewer: { ...REVIEWER, note: 'a\nb' } }, { protected_path: '' }, { protected_path: 'p'.repeat(513) }]) {
    assert.ok(refused(snapshotOf({ pending_approvals: [{ ...pending, ...change }] })), JSON.stringify(change).slice(0, 100));
  }
});

test('a parked approval with an extra key, a bad state or any bad field refuses the whole snapshot', () => {
  const bad = [
    { extra: 1 }, { state: 'resumed' }, { state: 'live' }, { state: 'nope' }, { state: undefined }, { decision_revision: 'rev_1' }, { decision_revision: 'parked_' },
    { decision_revision: `parked_${'a'.repeat(121)}` }, { stream_id: 'has space' }, { tool_name: 'x'.repeat(129) }, { summary: 'x'.repeat(241) },
    { summary: 'a\nb' }, { prompter_member_id: 'someone' }, { requested_reviewer: { ...REVIEWER, extra: 1 } }, { requested_reviewer: { ...REVIEWER, note: 'x'.repeat(201) } },
    { requested_reviewer: { member_id: OTHER, by: ME, at: AT } }, { protected_path: '' }, { protected_path: 'x'.repeat(513) },
    { decision: { verdict: 'maybe', by: OTHER, at: AT } }, { decision: { verdict: 'allow', by: OTHER } }, { decision: { verdict: 'deny', by: OTHER, at: AT, extra: 1 } },
    { parked_at: 'yesterday' }, { expires_at: undefined }, { target_path: '' }, { target_path: 'x'.repeat(1025) }, { approval_id: undefined },
  ];
  for (const change of bad) assert.ok(refused(snapshotOf({ parked_approvals: [PARKED(change)] })), JSON.stringify(change).slice(0, 100));
  assert.ok(refused(snapshotOf({ parked_approvals: Array.from({ length: 33 }, () => PARKED()) })));
  assert.equal(snapshotOf({ parked_approvals: Array.from({ length: 32 }, () => PARKED()) }).ok, true);
  assert.ok(refused(snapshotOf({ parked_approvals: 'x' })));
  assert.ok(refused(snapshotOf({ review: { mode: 'second_eyes' } })));
  assert.ok(refused(snapshotOf({ review: { mode: 'second_eyes', sole_writer: true, extra: 1 } })));
  assert.ok(refused(snapshotOf({ review: { mode: 'everyone', sole_writer: false } })));
});

// ----------------------------------------------------------------------------- the collision record (row 223 Phase 6)

test('a pending or parked approval may carry a closed collision record; an older host sends none', () => {
  const edited = { session_id: SESSION, title: 'Fix the build', source: 'edit_file', prompter_member_id: ME, approver_member_id: null, rule: false, at: AT };
  const collisions = [{ path: 'notes.md', edited, pending: null }, { path: 'notes.md', edited: null, pending: { session_id: SESSION, title: null } },
    { path: 'notes.md', edited: { ...edited, session_id: null, title: null, source: 'inline_edit' }, pending: { session_id: SESSION, title: 'Other chat' } }];
  const pending = { approval_id: 'approval_x', decision_revision: 'rev_1', stream_id: 'stream_1', tool_name: 'write_file', call_id: 'call_1',
    summary: 'Write notes.md', prompter_member_id: ME };
  for (const collision of [...collisions, null]) {
    const live = snapshotOf({ pending_approvals: [{ ...pending, collision }] });
    assert.equal(live.ok, true, JSON.stringify(live));
    assert.deepEqual(live.snapshot.pending_approvals[0].collision, collision);
    const parked = snapshotOf({ parked_approvals: [PARKED({ collision })] });
    assert.deepEqual(parked.snapshot.parked_approvals[0].collision, collision);
  }
  assert.equal(snapshotOf({ pending_approvals: [pending] }).ok, true, 'no collision key (an older host)');
  assert.equal(snapshotOf({ parked_approvals: [PARKED()] }).ok, true);
  const good = collisions[2];
  const bad = [{ ...good, extra: 1 }, { ...good, path: '' }, { ...good, path: 'p'.repeat(1025) }, { ...good, path: 'a\u0007b' }, { path: 'x' },
    { ...good, edited: { ...edited, extra: 1 } }, { ...good, edited: { ...edited, source: 'nope' } }, { ...good, edited: { ...edited, rule: 'no' } },
    { ...good, edited: { ...edited, at: 'yesterday' } }, { ...good, edited: { ...edited, title: '' } }, { ...good, edited: { ...edited, title: 'a\nb' } },
    { ...good, edited: { ...edited, prompter_member_id: 'someone' } }, { ...good, pending: { session_id: null, title: null } },
    { ...good, pending: { session_id: SESSION } }, { ...good, pending: { session_id: SESSION, title: 'x'.repeat(121) } }, 'x', []];
  for (const collision of bad) {
    assert.ok(refused(snapshotOf({ pending_approvals: [{ ...pending, collision }] })), `pending ${JSON.stringify(collision).slice(0, 80)}`);
    assert.ok(refused(snapshotOf({ parked_approvals: [PARKED({ collision })] })), `parked ${JSON.stringify(collision).slice(0, 80)}`);
  }
});

// ----------------------------------------------------------------------------- the teammate_asked event

test('teammate_asked may carry a one-line note and a tag of true only', () => {
  const asked = { session_id: SESSION, project_id: PROJECT, asker_member_id: ME, asked_member_id: OTHER, approval_id: 'approval_x' };
  assert.deepEqual(checkedEvent('teammate_asked', asked), asked);
  assert.deepEqual(checkedEvent('teammate_asked', { ...asked, note: 'Please look', tagged: true }), { ...asked, note: 'Please look', tagged: true });
  assert.deepEqual(checkedEvent('teammate_asked', { ...asked, note: '' }), { ...asked, note: '' });
  for (const change of [{ note: 'a\nb' }, { note: 'x'.repeat(201) }, { note: 5 }, { tagged: false }, { tagged: 'yes' }, { tagged: 1 }]) {
    assert.equal(checkedEvent('teammate_asked', { ...asked, ...change }), null, JSON.stringify(change));
  }
});

// ----------------------------------------------------------------------------- reason words

const PHASE5_REASONS = {
  team_policy_needs_two_writers: 'Second Eyes needs at least two writers or admins in this project. Add a writer first.',
  team_second_eyes_self_approval: 'Second Eyes is on in this project: someone other than you must allow your turn’s changes.',
  team_second_eyes_single_writer: 'Second Eyes is on, but you are the only writer in this project. Add another writer, or let any writer allow changes (Changing files, in the project’s settings).',
  team_protected_path: 'That path is protected in this project, so no rule can always allow it.',
  team_protected_path_invalid: 'A protected path is a folder or file inside the project: no hidden folders (starting with a dot), no ~ short names, no .. and no absolute paths.',
  team_approval_target_changed: 'Not run: the file changed while this approval waited. Nothing was written and no GPU time was used.',
  team_approval_waiting_gpu: 'Allowed. No team GPU can run this chat right now. Press Resume now when one is online.',
  team_approval_not_waiting: 'That approval is no longer waiting.',
  team_approval_not_ready: 'That approval has not been allowed yet.',
  team_project_model_offline: 'This project’s model is not offered by any PC right now. Pick a model for this chat, or ask an admin to change the project’s model.',
  team_guidance_invalid: 'A note for Jenny goes with Deny only, up to 800 characters.',
  team_reviewer_unavailable: 'That teammate cannot answer approvals in this project.',
};

test('every Phase 5 reason word is in the project client\'s closed list and has its sentence', () => {
  const table = reasons((_key, fallback) => fallback);
  for (const [word, sentence] of Object.entries(PHASE5_REASONS)) {
    assert.ok(PROJECT_REASONS.includes(word), `${word} is not in PROJECT_REASONS`);
    assert.equal(typeof table[word], 'function', `${word} has no sentence`);
    assert.equal(table[word](), sentence, word);
  }
});

test('gate P5-3: the answer to a waiting Allow says it is held for a team GPU, so its card stays', () => {
  const answer = (extra) => projectAnswer('approval.resolve', { ok: true, revision: 'boot:2', ...extra });
  assert.equal(answer({ state: 'ready_waiting_gpu' }).state, 'ready_waiting_gpu');
  assert.equal(answer({}).ok, true);
  assert.ok(refused(answer({ state: 'resumed' })));
});
