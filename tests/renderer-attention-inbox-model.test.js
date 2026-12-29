'use strict';

/**
 * tests/renderer-attention-inbox-model.test.js
 *
 * Runtime UX A3 (JEN-045) gate — the "Needs you" model. The model is the only
 * place that decides what is waiting on the person, across every session,
 * opened or not. It is pure: no DOM, no bridge, no clock. Honesty rules it
 * must not break — an approval row always carries its tool, its argument
 * preview and the writes-or-not facts; "Always allow" is never offered for an
 * approval the transcript would refuse to offer it for; an approval belonging
 * to a session that is gone is dropped rather than rendered against a title
 * the model had to invent.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { buildAttentionInbox, rowNote, waitingStates, sourceFingerprint } = require('../renderer/shell/renderer-attention-inbox-model');

function factsStub() {
  const calls = [];
  return {
    calls,
    getApprovalFacts(toolName, input) {
      calls.push(['facts', toolName, input]);
      if (input?.command) return [{ kind: 'execute', label: 'Jenny cannot check what this does' }];
      return input?.path ? [{ kind: 'write', label: `Writes ${input.path}` }] : [];
    },
    getApprovalCommandPreview(toolName, input) {
      calls.push(['preview', toolName, input]);
      return String(input?.command || input?.path || '');
    },
  };
}

function session(id, extra = {}) {
  return { id, title: `Chat ${id}`, pending_question_batch: null, ...extra };
}

function questionBatch(batchId, count = 1, introText = 'Pick one') {
  return {
    batch_id: batchId,
    round_index: 1,
    intro_text: introText,
    questions: Array.from({ length: count }, (_value, index) => ({
      id: `q${index + 1}`,
      prompt: `Question ${index + 1}`,
      options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }],
    })),
  };
}

/* The live producer (renderer-stream-handler-tools.js) writes every field. */
function liveApproval(overrides = {}) {
  return {
    approvalId: 'appr-1',
    callId: 'call-1',
    toolName: 'Write',
    input: { path: 'notes.md' },
    streamId: 'stream-1',
    sessionId: 's1',
    summary: 'Write notes.md',
    policyScope: 'session',
    policyConsequence: 'writes',
    oneOffOnly: false,
    ...overrides,
  };
}

/* The session-open rehydration producer (renderer-session-lifecycle-utils.js)
 * writes the seven base fields plus the policy fields it can read off the
 * persisted approval; the shape below is what a persisted call with no policy
 * yields. */
function rehydratedApproval(overrides = {}) {
  return {
    approvalId: 'appr-r',
    callId: 'call-r',
    toolName: 'Bash',
    input: { command: 'ls -la' },
    streamId: 'stream-r',
    sessionId: 's1',
    summary: 'Run ls',
    ...overrides,
  };
}

function build(options = {}) {
  return buildAttentionInbox({
    sessions: options.sessions || [],
    pendingToolApprovals: options.pendingToolApprovals || new Map(),
    currentSessionId: options.currentSessionId || '',
    facts: 'facts' in options ? options.facts : factsStub(),
    stuckSends: options.stuckSends,
    questionCards: options.questionCards,
    currentSessionOnScreen: options.currentSessionOnScreen,
    team: options.team,
  });
}

function approvalMap(entries) {
  return new Map(entries.map((entry) => [entry.approvalId || entry.callId, entry]));
}

test('nothing waiting is a hidden inbox with zero counts and no rows', () => {
  const inbox = build({ sessions: [session('s1')] });
  assert.equal(inbox.hidden, true);
  assert.deepEqual(inbox.rows, []);
  assert.deepEqual({ ...inbox.counts }, { approvals: 0, planReviews: 0, questions: 0, deliveryFailures: 0, stuckSends: 0, answerable: 0 });
});

test('the whole result, its rows and its counts are frozen', () => {
  const inbox = build({
    sessions: [session('s1', { pending_question_batch: questionBatch('b1') })],
    pendingToolApprovals: approvalMap([liveApproval()]),
  });
  assert.equal(Object.isFrozen(inbox), true);
  assert.equal(Object.isFrozen(inbox.rows), true);
  assert.equal(Object.isFrozen(inbox.counts), true);
  inbox.rows.forEach((row) => assert.equal(Object.isFrozen(row), true, `${row.key} must be frozen`));
  assert.equal(Object.isFrozen(inbox.rows[0].facts), true, 'facts travel frozen too');
});

test('an approval row carries the tool, the argument preview and the facts from the injected helper', () => {
  const facts = factsStub();
  const inbox = build({
    sessions: [session('s1')],
    pendingToolApprovals: approvalMap([liveApproval()]),
    facts,
  });
  assert.equal(inbox.hidden, false);
  assert.equal(inbox.rows.length, 1);
  const row = inbox.rows[0];
  assert.equal(row.kind, 'approval');
  assert.equal(row.sessionId, 's1');
  assert.equal(row.sessionTitle, 'Chat s1');
  assert.equal(row.callId, 'call-1');
  assert.equal(row.approvalId, 'appr-1');
  assert.equal(row.toolName, 'Write');
  assert.equal(row.preview, 'notes.md');
  assert.deepEqual(row.facts, [{ kind: 'write', label: 'Writes notes.md' }]);
  assert.equal(row.canAlwaysAllow, true);
  assert.equal(row.order, 0);
  assert.equal(facts.calls.length, 2, 'the model asks the helper once for facts and once for the preview');
});

test('both producer shapes render: the rehydrated entry has no policy fields and still gets a full row', () => {
  const inbox = build({
    sessions: [session('s1')],
    pendingToolApprovals: approvalMap([liveApproval(), rehydratedApproval()]),
  });
  assert.equal(inbox.rows.length, 2);
  const rehydrated = inbox.rows.find((row) => row.callId === 'call-r');
  assert.equal(rehydrated.toolName, 'Bash');
  assert.equal(rehydrated.preview, 'ls -la');
  assert.deepEqual(rehydrated.facts, [{ kind: 'execute', label: 'Jenny cannot check what this does' }]);
  assert.equal(rehydrated.canAlwaysAllow, true, 'a missing oneOffOnly is not a one-off');
});

test('oneOffOnly, in either spelling, withholds Always allow exactly as the transcript block does', () => {
  const inbox = build({
    sessions: [session('s1')],
    pendingToolApprovals: approvalMap([
      liveApproval({ approvalId: 'a-camel', callId: 'c-camel', oneOffOnly: true }),
      { ...rehydratedApproval({ approvalId: 'a-snake', callId: 'c-snake' }), one_off_only: true },
    ]),
  });
  assert.deepEqual(inbox.rows.map((row) => row.canAlwaysAllow), [false, false]);
});

test('one row per call id: the same approval filed under two keys is not two waits', () => {
  const entry = liveApproval();
  const map = new Map([
    ['appr-1', entry],
    ['call-1', { ...entry, approvalId: 'call-1' }],
    ['appr-1-again', { ...entry, approvalId: 'appr-1-again' }],
  ]);
  const inbox = build({ sessions: [session('s1')], pendingToolApprovals: map });
  assert.equal(inbox.rows.length, 1);
  assert.equal(inbox.rows[0].approvalId, 'appr-1', 'the first entry seen wins, so the oldest wait keeps its place');
  assert.equal(inbox.counts.approvals, 1);
});

test('an approval whose session is gone is dropped rather than rendered against an invented title', () => {
  const inbox = build({
    sessions: [session('s1')],
    pendingToolApprovals: approvalMap([liveApproval(), liveApproval({ approvalId: 'a2', callId: 'c2', sessionId: 'finalized' })]),
  });
  assert.deepEqual(inbox.rows.map((row) => row.sessionId), ['s1']);
  assert.equal(inbox.counts.approvals, 1);
});

test('exit_plan_mode is a plan review, never an approval row', () => {
  const inbox = build({
    sessions: [session('s1')],
    pendingToolApprovals: approvalMap([liveApproval({ approvalId: 'p1', callId: 'plan-1', toolName: 'exit_plan_mode', input: { plan: 'do it' } })]),
  });
  assert.equal(inbox.rows.length, 1);
  assert.equal(inbox.rows[0].kind, 'plan_review');
  assert.equal(inbox.rows[0].callId, 'plan-1');
  assert.equal(inbox.counts.planReviews, 1);
  assert.equal(inbox.counts.approvals, 0);
});

test('a session with a pending question batch gets one question row, with a bounded intro', () => {
  const longIntro = 'x'.repeat(200);
  const inbox = build({
    sessions: [session('s1', { pending_question_batch: questionBatch('b1', 3, longIntro) })],
  });
  assert.equal(inbox.rows.length, 1);
  const row = inbox.rows[0];
  assert.equal(row.kind, 'question');
  assert.equal(row.batchId, 'b1');
  assert.equal(row.questionCount, 3);
  assert.equal(row.introText.length, 121, 'the intro is clipped to 120 characters plus the ellipsis');
  assert.equal(row.introText.endsWith('…'), true, 'a clipped intro never reads as a whole sentence');
  assert.equal(row.callId, undefined, 'a question row has no approval to answer in place');
  assert.equal(inbox.counts.questions, 1);
});

test('a null or empty question batch is not a wait', () => {
  const inbox = build({
    sessions: [
      session('s1'),
      session('s2', { pending_question_batch: { batch_id: 'b2', questions: [] } }),
      session('s3', { pending_question_batch: {} }),
    ],
  });
  assert.equal(inbox.hidden, true);
  assert.equal(inbox.rows.length, 0);
});

test('approvals and questions in the same session are two different waits', () => {
  const inbox = build({
    sessions: [session('s1', { pending_question_batch: questionBatch('b1', 2) })],
    pendingToolApprovals: approvalMap([liveApproval()]),
  });
  assert.deepEqual(inbox.rows.map((row) => row.kind), ['approval', 'question']);
  assert.deepEqual({ ...inbox.counts }, { approvals: 1, planReviews: 0, questions: 1, deliveryFailures: 0, stuckSends: 0, answerable: 2 });
});

test('ordering is approvals, then plan reviews, then questions, oldest first inside each kind', () => {
  const inbox = build({
    sessions: [
      session('s1', { pending_question_batch: questionBatch('b1') }),
      session('s2', { pending_question_batch: questionBatch('b2') }),
    ],
    pendingToolApprovals: approvalMap([
      liveApproval({ approvalId: 'p-old', callId: 'plan-old', toolName: 'exit_plan_mode' }),
      liveApproval({ approvalId: 'a-old', callId: 'call-old' }),
      liveApproval({ approvalId: 'a-new', callId: 'call-new', sessionId: 's2' }),
      liveApproval({ approvalId: 'p-new', callId: 'plan-new', toolName: 'exit_plan_mode', sessionId: 's2' }),
    ]),
  });
  assert.deepEqual(inbox.rows.map((row) => row.key), [
    'approval:call-old', 'approval:call-new',
    'plan_review:plan-old', 'plan_review:plan-new',
    'question:s1:b1', 'question:s2:b2',
  ]);
  assert.deepEqual(inbox.rows.map((row) => row.order), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual({ ...inbox.counts }, { approvals: 2, planReviews: 2, questions: 2, deliveryFailures: 0, stuckSends: 0, answerable: 6 });
});

test('the conversation on screen keeps its rows but sorts last inside its kind', () => {
  const inbox = build({
    currentSessionId: 's1',
    sessions: [
      session('s1', { pending_question_batch: questionBatch('b1') }),
      session('s2', { pending_question_batch: questionBatch('b2') }),
    ],
    pendingToolApprovals: approvalMap([
      liveApproval({ approvalId: 'a-here', callId: 'call-here', sessionId: 's1' }),
      liveApproval({ approvalId: 'a-there', callId: 'call-there', sessionId: 's2' }),
    ]),
  });
  assert.deepEqual(inbox.rows.map((row) => row.key), [
    'approval:call-there', 'approval:call-here',
    'question:s2:b2', 'question:s1:b1',
  ]);
});

test('a session with no title still names itself rather than rendering an empty row', () => {
  const inbox = build({
    sessions: [{ id: 's1', title: '   ', pending_question_batch: null }],
    pendingToolApprovals: approvalMap([liveApproval()]),
  });
  assert.equal(inbox.rows[0].sessionTitle, 'Untitled chat');
});

test('no facts helper still yields a row, with an empty fact list rather than a thrown build', () => {
  const inbox = build({
    sessions: [session('s1')],
    pendingToolApprovals: approvalMap([liveApproval()]),
    facts: null,
  });
  assert.equal(inbox.rows.length, 1);
  assert.deepEqual(inbox.rows[0].facts, []);
  assert.equal(inbox.rows[0].preview, '');
});

test('a chat whose sent messages failed to deliver gets one row to open, named by its count', () => {
  const inbox = build({ sessions: [session('s1', { failed_delivery_count: 2 }), session('s2', { failed_delivery_count: 0 })] });
  assert.equal(inbox.rows.length, 1);
  assert.deepEqual({ ...inbox.rows[0] }, {
    key: 'delivery_failed:s1', kind: 'delivery_failed', sessionId: 's1', sessionTitle: 'Chat s1', failedCount: 2, order: 0, onScreen: false,
  });
  assert.deepEqual({ ...inbox.counts }, { approvals: 0, planReviews: 0, questions: 0, deliveryFailures: 1, stuckSends: 0, answerable: 1 });
  assert.equal(inbox.hidden, false);
  assert.equal(rowNote(inbox.rows[0]), "Couldn't deliver 2 messages");
  assert.equal(rowNote({ ...inbox.rows[0], failedCount: 1 }), "Couldn't deliver a message");
});

test('a malformed failed-delivery count is not a wait', () => {
  for (const failed_delivery_count of [undefined, null, -1, 0, 1.5, '2', NaN]) {
    assert.equal(build({ sessions: [session('s1', { failed_delivery_count })] }).rows.length, 0, String(failed_delivery_count));
  }
});

test('failed deliveries sort after questions and before stuck sends, the chat on screen last', () => {
  const inbox = build({
    currentSessionId: 's1',
    sessions: [
      session('s1', { failed_delivery_count: 1 }),
      session('s2', { failed_delivery_count: 3, pending_question_batch: questionBatch('b2') }),
    ],
    stuckSends: [{ key: 'w1', sessionId: 's2' }],
  });
  assert.deepEqual(inbox.rows.map((row) => row.key), [
    'question:s2:b2', 'delivery_failed:s2', 'delivery_failed:s1', 'stuck_send:w1',
  ]);
  assert.deepEqual({ ...inbox.counts }, { approvals: 0, planReviews: 0, questions: 1, deliveryFailures: 2, stuckSends: 1, answerable: 4 });
});

test('junk input builds an empty inbox instead of throwing', () => {
  assert.equal(buildAttentionInbox().hidden, true);
  assert.equal(buildAttentionInbox({ sessions: null, pendingToolApprovals: null }).rows.length, 0);
  assert.equal(buildAttentionInbox({ sessions: [null, 'x', { id: '' }], pendingToolApprovals: [] }).rows.length, 0);
});

test('the argument preview is bounded, and the clip says how much it hid in the transcript card\'s words', () => {
  const command = 'python scripts/refresh.py ' + 'x'.repeat(500);
  const show = (text) => build({
    sessions: [session('s1')],
    pendingToolApprovals: approvalMap([liveApproval({ input: { command: text } })]),
  }).rows[0];
  const row = show(command);
  assert.equal(row.preview.startsWith('python scripts/refresh.py '), true);
  assert.equal(row.preview.length < 300, true, 'a 500-character payload is not a 500-character row');
  assert.match(row.preview, /… \(\+\d+ more chars\)$/, 'the clip names the hidden length');
  // sanitizeToolInput's cut of a much longer command: how much it hid is not known here.
  assert.match(show(`${'x'.repeat(512)}...`).preview, /^x+…$/);
  assert.equal(show('ls  -la\n\n/tmp').preview, 'ls -la /tmp', 'a short payload is shown whole, on one line');
});

test('an approval row carries the backend\'s scope and consequence, and a stated reason outranks the consequence', () => {
  const inbox = build({
    sessions: [session('s1')],
    pendingToolApprovals: approvalMap([
      liveApproval({ policyScope: 'Workspace files', policyConsequence: 'May change data in this scope.' }),
      liveApproval({
        approvalId: 'appr-2', callId: 'call-2', policyScope: 'Local command execution',
        policyConsequence: 'May run a local command and change local state.',
        reason: 'This command can delete or overwrite files (rm). Approve to continue.',
      }),
      { ...rehydratedApproval({ approvalId: 'appr-3', callId: 'call-3' }), policy_scope: 'Requested tool' },
    ]),
  });
  assert.deepEqual(inbox.rows.map((row) => [row.policyScope, row.consequence]), [
    ['Workspace files', 'May change data in this scope.'],
    ['Local command execution', 'This command can delete or overwrite files (rm). Approve to continue.'],
    ['Requested tool', ''],
  ]);
});

test('an approval with no call id cannot be answered, so it is not listed', () => {
  const inbox = build({
    sessions: [session('s1')],
    pendingToolApprovals: approvalMap([liveApproval({ approvalId: 'a-blank', callId: '' })]),
  });
  assert.equal(inbox.rows.length, 0);
});

test('onScreen marks only the current sessions rows, and only when the chat view is on screen', () => {
  const sessions = [session('s1'), session('s2', { pending_question_batch: questionBatch('b1') }), session('s3', { failed_delivery_count: 1 })];
  const pendingToolApprovals = approvalMap([
    liveApproval(),
    liveApproval({ approvalId: 'appr-2', callId: 'call-2', sessionId: 's2' }),
  ]);
  const onScreen = build({ sessions, pendingToolApprovals, currentSessionId: 's2', currentSessionOnScreen: true });
  assert.deepEqual(onScreen.rows.map((row) => [row.key, row.onScreen]), [
    ['approval:call-1', false],
    ['approval:call-2', true],
    ['question:s2:b1', true],
    ['delivery_failed:s3', false],
  ], 'every row kind carries the flag; the key order is the models own');
  assert.equal(onScreen.counts.answerable, 4, 'an on-screen row still counts');
  const elsewhere = build({ sessions, pendingToolApprovals, currentSessionId: 's2', currentSessionOnScreen: false });
  assert.equal(elsewhere.rows.every((row) => row.onScreen === false), true, 'another view means nothing is on screen');
  const unspecified = build({ sessions, pendingToolApprovals, currentSessionId: 's2' });
  assert.equal(unspecified.rows.every((row) => row.onScreen === false), true);
  assert.deepEqual(elsewhere.rows.map((row) => row.key), onScreen.rows.map((row) => row.key), 'the flag never changes the order');
});

test('waitingStates maps each kind to its dot and lets approval beat plan review beat input needed', () => {
  const inbox = build({
    sessions: [
      session('s1'),
      session('s2', { pending_question_batch: questionBatch('b1') }),
      session('s3', { failed_delivery_count: 2 }),
      session('s4'),
      session('s5'),
    ],
    pendingToolApprovals: approvalMap([
      liveApproval(),
      liveApproval({ approvalId: 'p1', callId: 'plan-1', toolName: 'exit_plan_mode', sessionId: 's4' }),
      liveApproval({ approvalId: 'appr-5', callId: 'call-5', sessionId: 's5' }),
      liveApproval({ approvalId: 'p5', callId: 'plan-5', toolName: 'exit_plan_mode', sessionId: 's5' }),
    ]),
    stuckSends: [{ key: 'k1', sessionId: 's4' }],
  });
  const states = waitingStates(inbox.rows);
  assert.equal(states.size, 5);
  assert.equal(states.get('s1'), 'approval');
  assert.equal(states.get('s2'), 'input_needed', 'a question batch is input needed');
  assert.equal(states.get('s3'), 'input_needed', 'a failed delivery is input needed');
  assert.equal(states.get('s4'), 'plan_review', 'a plan review beats the stuck send in the same chat');
  assert.equal(states.get('s5'), 'approval', 'an approval beats a plan review in the same chat');
  assert.equal(waitingStates([]).size, 0);
  assert.equal(waitingStates(undefined).size, 0);
  const stuckOnly = waitingStates(build({ sessions: [session('s1')], stuckSends: [{ key: 'k', sessionId: 's1' }] }).rows);
  assert.equal(stuckOnly.get('s1'), 'input_needed', 'a stuck send is input needed');
});

test('a live question card (ask_user) is a question wait, next to an approval in another chat (G7)', () => {
  const inbox = build({
    sessions: [session('s1'), session('s2')],
    pendingToolApprovals: approvalMap([liveApproval()]),
    questionCards: [{ sessionId: 's2', callId: 'ask-1', questionCount: 2, introText: 'Which format?' },
      { sessionId: 'gone', callId: 'ask-2', questionCount: 1, introText: 'x' }],
  });
  assert.deepEqual(inbox.rows.map((row) => row.key), ['approval:call-1', 'question:s2:ask-1']);
  const row = inbox.rows[1];
  assert.deepEqual([row.kind, row.source, row.sessionTitle, row.questionCount, row.introText], ['question', 'card', 'Chat s2', 2, 'Which format?']);
  assert.equal(inbox.counts.questions, 1);
  assert.equal(inbox.counts.answerable, 2);
  assert.equal(waitingStates(inbox.rows).get('s2'), 'input_needed');
  const base = { collapsed: false, stuckSends: [], verdicts: [] };
  const state = { sessions: [session('s2')], pendingToolApprovals: new Map() };
  assert.notEqual(sourceFingerprint(state, { ...base, questionCards: [] }),
    sourceFingerprint(state, { ...base, questionCards: [{ sessionId: 's2', callId: 'ask-1', questionCount: 1, introText: '' }] }),
    'a card arriving or leaving must rebuild the inbox');
});

test('a chat with a structured question batch does not also get a live-card row (review)', () => {
  const s2 = { ...session('s2'), pending_question_batch: { batch_id: 'b1', questions: [{ prompt: 'Which format?' }], intro_text: 'Pick' } };
  const inbox = build({ sessions: [session('s1'), s2], questionCards: [{ sessionId: 's2', callId: 'ask-1', questionCount: 1, introText: 'Which format?' }] });
  assert.deepEqual(inbox.rows.map((row) => row.key), ['question:s2:b1']);
  assert.equal(inbox.counts.answerable, 1);
});

// Row 175 F10 (D16): Team rows from the Team notifier's accessor.
const teamItem = (over = {}) => ({ kind: 'approval', unattended: false, teamId: 'team_one', projectId: 'project_p1',
  sessionId: 'sess_' + 'a'.repeat(32), title: 'Palette cleanup', where: 'Palette', count: 1, onScreen: false, ...over });

test('Team rows follow the local rows of their kind, in arrival order, with the Team line and no decisions', () => {
  const inbox = build({
    sessions: [session('s1'), session('s2')],
    pendingToolApprovals: approvalMap([liveApproval()]),
    questionCards: [{ sessionId: 's2', callId: 'ask-1', questionCount: 1, introText: '' }],
    team: { key: 'k', notices: [], waiting: [
      teamItem({ kind: 'question', sessionId: 'sess_q1', title: 'Q one' }),
      teamItem({ sessionId: 'sess_a1', title: 'A one' }),
      teamItem({ sessionId: 'sess_a2', title: 'A two', unattended: true, where: 'Docs' }),
    ] },
  });
  assert.deepEqual(inbox.rows.map((row) => row.key), ['approval:call-1', 'team_approval:sess_a1', 'team_approval:sess_a2',
    'question:s2:ask-1', 'team_question:sess_q1'], 'kind first, then local before Team, then arrival');
  const [local, ownApproval, unattended, , question] = inbox.rows;
  assert.equal(local.source, undefined);
  assert.deepEqual([ownApproval.source, ownApproval.canAllow, ownApproval.canAlwaysAllow, ownApproval.teamId, ownApproval.projectId],
    ['team', false, false, 'team_one', 'project_p1']);
  assert.deepEqual(inbox.rows.filter((row) => row.source === 'team').map(rowNote), ['Team · Palette · Your turn',
    'Team · Docs · Nobody is viewing', 'Team · Palette · 1 question waiting']);
  assert.equal(rowNote(unattended), 'Team · Docs · Nobody is viewing');
  assert.equal(question.sessionTitle, 'Q one');
  assert.equal(inbox.counts.answerable, 5, 'the badge counts Team rows');
  assert.equal(inbox.counts.approvals, 3);
});

test('a Team row names the prompter when it is known, pluralises its questions and keeps an unnamed project quiet', () => {
  const inbox = build({ team: { key: 'k', notices: [], waiting: [
    teamItem({ unattended: true, prompterName: 'Maya', sessionId: 'sess_a1' }),
    teamItem({ kind: 'question', count: 3, where: '', sessionId: 'sess_q1' }),
    teamItem({ sessionId: 'sess_a2', title: '' }),
  ] } });
  assert.deepEqual(inbox.rows.map(rowNote), ["Team · Palette · Maya's turn · Nobody is viewing", 'Team · Palette · Your turn', 'Team · 3 questions waiting']);
  assert.equal(inbox.rows[1].sessionTitle, 'A project conversation');
});

test('a Team row says it is on screen when the notifier does, and malformed Team items are dropped', () => {
  const inbox = build({ team: { key: 'k', notices: [], waiting: [
    teamItem({ sessionId: 'sess_a1', onScreen: true }), teamItem({ sessionId: 'sess_a2' }),
    null, { kind: 'plan_review', teamId: 't', sessionId: 's' }, { kind: 'approval', teamId: '', sessionId: 's' }, { kind: 'approval', teamId: 't' },
  ] } });
  assert.deepEqual(inbox.rows.map((row) => [row.sessionId, row.onScreen]), [['sess_a1', true], ['sess_a2', false]]);
  assert.deepEqual(build({ team: null }).rows, []);
  assert.deepEqual(build({ team: { waiting: 'x' } }).rows, []);
});

test('the source fingerprint moves with the Team key, so an arriving or leaving Team row rebuilds the inbox', () => {
  const base = { collapsed: false, stuckSends: [], questionCards: [], verdicts: [] };
  const state = { sessions: [], pendingToolApprovals: new Map() };
  assert.notEqual(sourceFingerprint(state, { ...base, team: { key: 'a' } }), sourceFingerprint(state, { ...base, team: { key: 'b' } }));
  assert.equal(sourceFingerprint(state, { ...base, team: null }), sourceFingerprint(state, { ...base, team: { key: '' } }));
});

// ---- the session half of the fingerprint is cached by a sessions-store revision (row 236 W2.3) ----

const FINGERPRINT_EXTRAS = { collapsed: false, stuckSends: [], questionCards: [], team: null, verdicts: [new Set(), new Set()] };

function countedSummary(id, title) {
  const reads = { title: 0 };
  const summary = { id, pending_question_batch: null };
  Object.defineProperty(summary, 'title', { enumerable: true, get() { reads.title += 1; return title; } });
  return { summary, reads };
}

test('sourceFingerprint reads each summary once per sessions revision, not once per frame', () => {
  const a = countedSummary('a', 'Alpha');
  const b = countedSummary('b', 'Beta');
  const state = { sessions: [a.summary, b.summary], sessionsRevision: 1, pendingToolApprovals: new Map(), currentSessionId: 'a', ui: { activeView: 'chat' } };
  const first = sourceFingerprint(state, FINGERPRINT_EXTRAS);
  for (let frame = 0; frame < 50; frame += 1) sourceFingerprint(state, FINGERPRINT_EXTRAS);
  assert.equal(a.reads.title + b.reads.title, 2, 'the summaries were walked once for fifty frames');
  assert.equal(sourceFingerprint(state, FINGERPRINT_EXTRAS), first);

  // The other halves still move per frame: the conversation on screen is not cached.
  assert.notEqual(sourceFingerprint({ ...state, currentSessionId: 'b' }, FINGERPRINT_EXTRAS), first);

  // A revision bump, an array replacement and a length change each re-walk and show the new title.
  state.sessions[0] = { id: 'a', title: 'Renamed', pending_question_batch: null };
  state.sessionsRevision += 1;
  const bumped = sourceFingerprint(state, FINGERPRINT_EXTRAS);
  assert.notEqual(bumped, first);
  state.sessions = [{ id: 'a', title: 'Replaced', pending_question_batch: null }, { id: 'b', title: 'Beta', pending_question_batch: null }];
  const replaced = sourceFingerprint(state, FINGERPRINT_EXTRAS);
  assert.notEqual(replaced, bumped);
  state.sessions.push({ id: 'c', title: 'Gamma', pending_question_batch: null });
  assert.notEqual(sourceFingerprint(state, FINGERPRINT_EXTRAS), replaced);
});

// A writer that changes a summary without bumping state.sessionsRevision would leave the cached
// fingerprint stale: this drives each writer the fingerprint depends on and asserts the bump.
test('every session-summary writer bumps the sessions revision', async () => {
  const { createSessionManager } = require('../renderer/shell/renderer-session-utils');
  const { createSessionLifecycleController } = require('../renderer/shell/renderer-session-lifecycle-utils');
  const state = {
    sessions: [{ id: 'one', title: 'One' }, { id: 'two', title: 'Two' }],
    messagesBySession: new Map(), sessionMessageAccessOrder: new Map(), interactiveDraftsBySession: new Map(),
    queuedSendBySession: new Map(), sendOutboxBySession: new Map(), pendingToolApprovals: new Map(),
    ui: { composerV2: { draftsBySession: new Map(), lifecycleBySession: new Map(), modeListeners: new Map() } },
    currentSessionId: 'one', sendPreflight: null, auth: { authenticated: true },
  };
  const manager = createSessionManager({
    state,
    constants: { INTERACTIVE_SEQUENCE_IDLE: 'idle', MAX_INTERACTIVE_ROUNDS: 4, MAX_INTERACTIVE_QUESTIONS: 4 },
    callbacks: {
      normalizeChatMessage: (message) => message, normalizeChatMessages: (messages) => messages,
      isInteractiveOtherTrigger: () => false, getActiveSession: () => null, patchSessionSummary() {},
      rekeySessionArtifacts() {}, clearProjectionContextCacheForSession() {},
      rekeyProjectionContextCache: (_source, target) => target, appendClientLog() {}, notifySessionMessagesReplaced() {},
    },
  });
  let revision = state.sessionsRevision || 0;
  const bumped = (writer) => {
    writer();
    assert.ok((state.sessionsRevision || 0) > revision, `${writer.name || 'writer'} bumps the sessions revision`);
    revision = state.sessionsRevision;
  };
  bumped(function upsertExisting() { manager.upsertSessionSummary({ id: 'one', title: 'Renamed' }); });
  bumped(function upsertPrepend() { manager.upsertSessionSummary({ id: 'three', title: 'Three' }); });
  bumped(function upsertAppend() { manager.upsertSessionSummary({ id: 'four', title: 'Four' }, { prepend: false }); });
  bumped(function rekeyToNewId() { manager.rekeySessionState('four', 'four-real'); });
  bumped(function rekeyOntoExisting() { manager.rekeySessionState('three', 'two'); });
  bumped(function removeSession() { manager.removeSessionState('two'); });

  const lifecycle = createSessionLifecycleController({
    state,
    sessionCacheController: { async evictColdSessionCaches() {} },
    thinkingController: { resumeAutoScroll() {} },
    jennyShell: { sessions: { async list() { return { data: [{ id: 'listed', title: 'Listed' }] }; } } },
    callbacks: {},
  });
  const before = state.sessionsRevision;
  await lifecycle.refreshSessionSummaries('listed');
  assert.ok(state.sessionsRevision > before, 'the list refresh bumps the sessions revision');
  assert.deepEqual(state.sessions.map((session) => session.id), ['listed']);
});
