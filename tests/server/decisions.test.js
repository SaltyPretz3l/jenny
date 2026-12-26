'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createDecisionAdapter } = require('../../server/decision-adapter');
const { hostFailure, validateCommand } = require('../../server/api-contract');
const { createDecisionHandlers } = require('../../server/command-router-decisions');
const { BOUNDED, STREAM, reasonOf, setup } = require('./helpers/team-approvals-fixture');

function approvalBackend() {
  const backend = {
    pendingToolApprovals: new Map(),
    approved: [],
    denied: [],
    approveToolCall(id) {
      this.approved.push(id);
      this.pendingToolApprovals.delete(id);
      return true;
    },
    denyToolCall(id) {
      this.denied.push(id);
      this.pendingToolApprovals.delete(id);
      return true;
    },
  };
  const pending = {
    approvalId: 'approval_1', streamId: 'stream_1', sessionId: 'session_1',
    callId: 'call_1', toolName: 'shell', policyScope: 'workspace',
  };
  backend.pendingToolApprovals.set('approval_1', pending);
  return { backend, pending };
}

test('approval decisions require the exact live map key and per-object revision', () => {
  const { backend, pending } = approvalBackend();
  const adapter = createDecisionAdapter({ backend });
  const listed = adapter.listApprovals('session_1', 'stream_1');
  assert.equal(listed.length, 1);
  assert.match(listed[0].decision_revision, /^dec_[A-Za-z0-9_-]+$/);
  assert.equal(adapter.resolveApproval({
    sessionId: 'session_1', streamId: 'stream_1', approvalId: 'call_1',
    decisionRevision: listed[0].decision_revision, approved: true,
  }).reason, 'decision_stale');
  assert.equal(backend.pendingToolApprovals.has('approval_1'), true);
  assert.equal(adapter.resolveApproval({
    sessionId: 'session_1', streamId: 'stream_1', approvalId: 'approval_1',
    decisionRevision: 'dec_wrong', approved: true,
  }).reason, 'decision_stale');
  const resolved = adapter.resolveApproval({
    sessionId: 'session_1', streamId: 'stream_1', approvalId: 'approval_1',
    decisionRevision: listed[0].decision_revision, approved: true,
  });
  assert.deepEqual(resolved, { ok: true, approval_id: 'approval_1', approved: true });
  assert.deepEqual(backend.approved, ['approval_1']);
  assert.equal(backend.pendingToolApprovals.has('approval_1'), false);
  assert.equal(pending.approvalId, 'approval_1');
});

test('question answers validate the exact live batch and convert to backend ids', () => {
  const calls = [];
  const backend = {
    pendingUserQuestions: new Map([['questions_1', {
      questionRef: 'questions_1', streamId: 'stream_1', sessionId: 'session_1', callId: 'call_2',
      questions: [
        { id: 'language', prompt: 'Language?', options: ['JavaScript', 'Python'] },
        { id: 'tests', prompt: 'Run tests?', options: ['yes', 'no'] },
      ],
    }]]),
    answerUserQuestions(ref, payload) { calls.push({ ref, payload }); return true; },
    declineUserQuestions() { return true; },
  };
  const adapter = createDecisionAdapter({ backend });
  const listed = adapter.listQuestions('session_1', 'stream_1');
  assert.deepEqual(listed[0].questions[0].options[0], { id: 'JavaScript', label: 'JavaScript' });
  const invalid = adapter.answerQuestions({
    sessionId: 'session_1', streamId: 'stream_1', questionRef: 'questions_1',
    answers: [{ question_id: 'language', answer: 'JavaScript' }, { question_id: 'unknown', answer: 'x' }],
  });
  assert.deepEqual(invalid, { ok: false, reason: 'question_batch_stale' });
  assert.equal(calls.length, 0);
  const answered = adapter.answerQuestions({
    sessionId: 'session_1', streamId: 'stream_1', questionRef: 'questions_1',
    answers: [{ question_id: 'tests', answer: 'yes' }, { question_id: 'language', answer: 'Python' }],
  });
  assert.deepEqual(answered, { ok: true, question_ref: 'questions_1', answered: true });
  assert.deepEqual(calls, [{
    ref: 'questions_1', payload: { answers: [{ id: 'tests', value: 'yes' }, { id: 'language', value: 'Python' }] },
  }]);
});

test('a 240-character string option keeps its id equal to its label and can be answered', () => {
  const calls = [];
  const long = `${'Rebuild the whole skeleton, '.repeat(10)}and verify it`.slice(0, 240);
  assert.equal(long.length, 240);
  const backend = {
    pendingUserQuestions: new Map([['questions_1', {
      questionRef: 'questions_1', streamId: 'stream_1', sessionId: 'session_1', callId: 'call_2',
      questions: [{ id: 'depth', prompt: 'How deep?', options: ['Shallow', long] }],
    }]]),
    answerUserQuestions(ref, payload) { calls.push({ ref, payload }); return true; },
    declineUserQuestions() { return true; },
  };
  const adapter = createDecisionAdapter({ backend });
  const [option] = adapter.listQuestions('session_1', 'stream_1')[0].questions[0].options.slice(1);
  assert.deepEqual(option, { id: long, label: long });
  assert.deepEqual(adapter.answerQuestions({
    sessionId: 'session_1', streamId: 'stream_1', questionRef: 'questions_1',
    answers: [{ question_id: 'depth', answer: long }],
  }), { ok: true, question_ref: 'questions_1', answered: true });
  assert.deepEqual(calls[0].payload, { answers: [{ id: 'depth', value: long }] });
});

test('every question with options offers Other, even one stored with allow_other false', () => {
  const calls = [];
  const backend = {
    pendingUserQuestions: new Map([['questions_1', {
      questionRef: 'questions_1', streamId: 'stream_1', sessionId: 'session_1', callId: 'call_2',
      questions: [
        { id: 'lane', prompt: 'Which lane?', options: ['Off-screen', 'Headless'], allow_other: false },
        { id: 'checks', prompt: 'Which checks?', options: ['Unit', 'Lint'], multi_select: true },
        { id: 'notes', prompt: 'Anything else?', options: [] },
      ],
    }]]),
    answerUserQuestions(ref, payload) { calls.push({ ref, payload }); return true; },
    declineUserQuestions() { return true; },
  };
  const adapter = createDecisionAdapter({ backend });
  const listed = adapter.listQuestions('session_1', 'stream_1')[0].questions;
  assert.deepEqual(listed.map(question => question.allow_other), [true, true, false]);
  assert.deepEqual(adapter.answerQuestions({
    sessionId: 'session_1', streamId: 'stream_1', questionRef: 'questions_1',
    answers: [{ question_id: 'lane', answer: '', other: 'Off-screen on port 9333' },
      { question_id: 'checks', answer: ['Unit'], other: 'Smoke' },
      { question_id: 'notes', answer: 'None' }],
  }), { ok: true, question_ref: 'questions_1', answered: true });
  assert.equal(calls.length, 1);
});

test('question ids with punctuation and Unicode round-trip through the API and live batch', () => {
  const calls = [];
  const questions = ['build.target', '目標'].map(id => ({ id, prompt: 'Target?', options: ['yes', 'no'] }));
  const backend = {
    pendingUserQuestions: new Map([['questions_1', {
      questionRef: 'questions_1', streamId: 'stream_1', sessionId: 'session_1', callId: 'call_1', questions,
    }]]),
    answerUserQuestions(ref, payload) { calls.push({ ref, payload }); return true; },
  };
  const adapter = createDecisionAdapter({ backend });
  const listed = adapter.listQuestions('session_1', 'stream_1')[0];
  assert.deepEqual(listed.questions.map(question => question.id), questions.map(question => question.id));
  const answers = listed.questions.map(question => ({ question_id: question.id, answer: 'yes' }));
  const command = { api_version: 1, operation: 'questions.answer', request_id: 'answer_1',
    client_id: 'client_1', boot_epoch: 'boot_1', session_id: 'session_1',
    params: { stream_id: listed.stream_id, question_ref: listed.question_ref, answers } };
  assert.equal(validateCommand(command).ok, true);
  assert.equal(validateCommand({ ...command, params: { ...command.params,
    answers: [{ question_id: 'x'.repeat(513), answer: 'yes' }] } }).ok, false);
  assert.deepEqual(adapter.answerQuestions({ sessionId: command.session_id,
    streamId: command.params.stream_id, questionRef: command.params.question_ref, answers }),
  { ok: true, question_ref: 'questions_1', answered: true });
  assert.deepEqual(calls, [{ ref: 'questions_1', payload: {
    answers: questions.map(question => ({ id: question.id, value: 'yes' })),
  } }]);
});

// Row 175 F5: the exact change a team approval card shows.
const exactFields = (text) => ({ schema_version: 1, fields: [{ name: 'file_path', text: 'a.md' }, { name: 'content', text }],
  bytes: 20 + Buffer.byteLength(text), sha256: 'b'.repeat(64) });

function exactBackend(entries) {
  const backend = { pendingToolApprovals: new Map() };
  for (const [id, toolName, exactApproval] of entries) {
    backend.pendingToolApprovals.set(id, { approvalId: id, streamId: 'stream_1', sessionId: 'session_1', callId: `call_${id}`,
      toolName, ...(exactApproval ? { exactApproval } : {}) });
  }
  return createDecisionAdapter({ backend, exactApprovals: true });
}

test('a single-owner host lists no exact presentation (its keys stay as before)', () => {
  const backend = exactBackend([['a1', 'write_file', null]]);
  assert.equal(Object.hasOwn(createDecisionAdapter({ backend: { pendingToolApprovals: new Map([['a1', { approvalId: 'a1', streamId: 'stream_1',
    sessionId: 'session_1', callId: 'call_a1', toolName: 'write_file' }]]) } }).listApprovals('session_1', 'stream_1')[0], 'exact_approval'), false);
  assert.equal(backend.listApprovals('session_1', 'stream_1')[0].exact_approval, null, 'a team host fails closed');
});

test('listApprovals carries the exact presentation for write_file and edit_file only', () => {
  const exact = exactFields('hello');
  const listed = exactBackend([['a1', 'write_file', exact], ['a2', 'edit_file', exact], ['a3', 'run_command', exact],
    ['a4', 'write_file', null]]).listApprovals('session_1', 'stream_1');
  const byId = Object.fromEntries(listed.map((entry) => [entry.approval_id, entry]));
  assert.deepEqual(byId.a1.exact_approval, exact);
  assert.deepEqual(byId.a2.exact_approval, exact);
  assert.equal(Object.hasOwn(byId.a3, 'exact_approval'), false, 'not a tool the team offers');
  assert.equal(byId.a4.exact_approval, null, 'none was built: null, so the card fails closed');
});

// Row 214 Q7: a credential file's presentation arrives without its contents, and the card must be able to say so.
test('listApprovals keeps the hidden-contents marker of a sensitive write and adds none otherwise', () => {
  const hidden = { kind: 'write', lines: 3 };
  const sensitive = { schema_version: 1, fields: [{ name: 'file_path', text: '.env' }], bytes: 40, sha256: 'c'.repeat(64), sensitive: true, hidden };
  const [marked, plain] = exactBackend([['a1', 'write_file', sensitive], ['a2', 'write_file', exactFields('hello')]])
    .listApprovals('session_1', 'stream_1').map((entry) => entry.exact_approval);
  assert.deepEqual(marked, { schema_version: 1, fields: [{ name: 'file_path', text: '.env' }], bytes: 13, sha256: 'c'.repeat(64), sensitive: true, hidden });
  assert.equal(Object.hasOwn(plain, 'sensitive'), false);
  assert.equal(Object.hasOwn(plain, 'hidden'), false);
});

test('listApprovals passes the too-large shape and drops a malformed presentation', () => {
  const big = { schema_version: 1, too_large: true, bytes: 40_000, limit_bytes: 32_768, extra: 'x' };
  const listed = exactBackend([['a1', 'write_file', big], ['a2', 'write_file', { ...exactFields('x'), sha256: 'zz' }],
    ['a3', 'write_file', { ...exactFields('x'), schema_version: 2 }], ['a4', 'write_file', { schema_version: 1, fields: [{ name: 'a', text: 5 }], sha256: 'c'.repeat(64) }],
  ]).listApprovals('session_1', 'stream_1');
  assert.deepEqual(listed[0].exact_approval, { schema_version: 1, too_large: true, bytes: 40_000, limit_bytes: 32_768 });
  // Fail closed: a write whose presentation is malformed carries null, so the card offers no Allow.
  for (const entry of listed.slice(1)) assert.equal(entry.exact_approval, null, entry.approval_id);
});

test('one pending list carries at most 256 KiB of presentation; later entries carry the too-large shape', () => {
  const chunk = exactFields('x'.repeat(30_000));
  const entries = Array.from({ length: 12 }, (_, index) => [`a${index}`, 'write_file', chunk]);
  const listed = exactBackend(entries).listApprovals('session_1', 'stream_1');
  const full = listed.filter((entry) => entry.exact_approval.fields);
  const large = listed.filter((entry) => entry.exact_approval.too_large === true);
  assert.equal(full.length + large.length, 12);
  assert.ok(full.length > 0 && large.length > 0);
  assert.ok(full.reduce((total, entry) => total + entry.exact_approval.bytes, 0) <= 256 * 1024);
  for (const entry of large) assert.equal(entry.exact_approval.bytes, chunk.bytes);
  assert.deepEqual(listed.slice(0, full.length), full, 'the first entries fit, the rest are over the budget');
});

// Row 175 (D14): a plan decision reaches approveToolCall for exit_plan_mode only, with approved: true.
test('plan decisions and feedback reach approveToolCall for exit_plan_mode only; anything else applies nothing', () => {
  const setup = (toolName) => {
    const { backend, pending } = approvalBackend();
    const calls = [];
    backend.approveToolCall = (id, options) => { calls.push([id, options]); backend.pendingToolApprovals.delete(id); return true; };
    pending.toolName = toolName;
    const adapter = createDecisionAdapter({ backend });
    const revision = adapter.listApprovals('session_1', 'stream_1')[0].decision_revision;
    const resolve = (extra) => adapter.resolveApproval({ sessionId: 'session_1', streamId: 'stream_1', approvalId: 'approval_1',
      decisionRevision: revision, approved: true, ...extra });
    return { adapter, backend, calls, resolve };
  };
  for (const [extra, options] of [[{ planDecision: 'accepted' }, { decision: 'accepted' }],
    [{ planDecision: 'rejected', feedback: 'Split step two' }, { decision: 'rejected', feedback: 'Split step two' }],
    [{ planDecision: 'approved' }, { decision: 'approved' }], [{}, { decision: 'approved' }]]) {
    const plan = setup('exit_plan_mode');
    assert.equal(plan.resolve(extra).ok, true, JSON.stringify(extra));
    assert.deepEqual(plan.calls, [['approval_1', options]]);
  }
  for (const [tool, extra] of [['write_file', { planDecision: 'accepted' }], ['exit_plan_mode', { planDecision: 'accepted', approved: false }],
    ['exit_plan_mode', { planDecision: 'approved_auto' }], ['exit_plan_mode', { feedback: 'no decision' }],
    ['exit_plan_mode', { planDecision: 'rejected', feedback: 'x'.repeat(801) }]]) {
    const plan = setup(tool);
    assert.deepEqual(plan.resolve(extra), { ok: false, reason: 'plan_decision_invalid' }, `${tool} ${JSON.stringify(extra)}`);
    assert.deepEqual([plan.calls, plan.backend.denied, plan.backend.pendingToolApprovals.size], [[], [], 1], 'nothing applied');
  }
  assert.equal(setup('exit_plan_mode').adapter.planDecisionValid('exit_plan_mode', { approved: true, planDecision: 'rejected',
    feedback: 'keep going' }), true);
  const params = { stream_id: 'stream_1', approval_id: 'approval_1', decision_revision: 'dec_1', approved: true };
  assert.equal(validateCommand({ api_version: 1, operation: 'approval.resolve', request_id: 'r1', client_id: 'c1', boot_epoch: 'b',
    session_id: 'session_1', params: { ...params, plan_decision: 'accepted', feedback: 'ok' } }).ok, true);
  for (const extra of [{ plan_decision: 'approved_auto' }, { feedback: 'x'.repeat(801) }]) {
    assert.equal(validateCommand({ api_version: 1, operation: 'approval.resolve', request_id: 'r1', client_id: 'c1', boot_epoch: 'b',
      session_id: 'session_1', params: { ...params, ...extra } }).ok, false, JSON.stringify(extra));
  }
});

test('peekApproval names the call id and peekQuestions the question batch\'s call id', () => {
  const { backend } = approvalBackend();
  backend.pendingUserQuestions = new Map([['questions_1', { questionRef: 'questions_1', sessionId: 'session_1', streamId: 'stream_1',
    callId: 'call_q', questions: [] }]]);
  const adapter = createDecisionAdapter({ backend });
  const revision = adapter.listApprovals('session_1', 'stream_1')[0].decision_revision;
  assert.deepEqual(adapter.peekApproval({ sessionId: 'session_1', streamId: 'stream_1', approvalId: 'approval_1',
    decisionRevision: revision }), { toolName: 'shell', callId: 'call_1' });
  assert.deepEqual(adapter.peekQuestions({ sessionId: 'session_1', streamId: 'stream_1', questionRef: 'questions_1' }), { callId: 'call_q' });
  assert.equal(adapter.peekQuestions({ sessionId: 'session_1', streamId: 'stream_1', questionRef: 'questions_2' }), null);
});

// ---- Row 223 Phase 5: guidance, Second Eyes, the parked branch and Resume now (command-router-decisions.js) ----

// The team decision handlers over a real adapter on a backend with one waiting approval; `review` is the port under test.
function teamDecisions({ review = null, rules = null, toolName = 'write_file', teamHost = true, viewing = true } = {}) {
  const backend = {
    denied: [], approved: [], pendingToolApprovals: new Map(),
    approveToolCall(id, options) { this.approved.push([id, options]); this.pendingToolApprovals.delete(id); return true; },
    denyToolCall(id, options) { this.denied.push([id, options]); this.pendingToolApprovals.delete(id); return true; },
  };
  const input = { path: 'notes/a.md', content: 'x' };
  backend.pendingToolApprovals.set('approval_1', { approvalId: 'approval_1', streamId: 'stream_1', sessionId: 'session_1',
    callId: 'call_1', toolName, toolInput: input });
  const adapter = createDecisionAdapter({ backend });
  const revision = adapter.listApprovals('session_1', 'stream_1')[0].decision_revision;
  const entries = [];
  const published = [];
  const approvals = { take: () => true, viewers: { isViewing: () => viewing }, prompterFor: () => 'member_prompter',
    prompterOf: () => 'member_prompter', projectOf: () => 'project_1', log() {},
    append: (entry) => { entries.push(entry); return { ok: true, seq: entries.length }; }, ...(review ? { review } : {}), ...(rules ? { rules } : {}) };
  const handlers = createDecisionHandlers({ decisionAdapter: adapter, identity: () => null, teamHost, approvals: teamHost ? approvals : null,
    trustedAuthor: () => ({ member_id: 'member_approver' }), mutationGuard: () => null,
    runReceipt: (_command, _context, run) => run(), assertMutationAuthority() {}, assertPostAwaitAuthority() {},
    sessionExists: () => true, bumpRevision: () => 'rev_9', publish: (type, payload) => published.push([type, payload]) });
  const command = (operation, params) => ({ operation, request_id: 'request_1', session_id: 'session_1',
    params: { stream_id: 'stream_1', approval_id: 'approval_1', decision_revision: revision, ...params } });
  const decide = (params, operation = 'approval.resolve') => handlers.decision(command(operation, params), { deviceId: 'device_1' });
  return { backend, entries, published, decide, revision, command, handlers };
}

const reviewPort = (extra = {}) => ({ check: () => null, guidanceText: (memberId, text) => `${memberId} says: ${text}`, untag() {},
  answer: async () => null, resume: async () => null, ...extra });
const hostReason = (answer) => (answer.ok ? 'ok' : answer.error.reason);

test('guidance is refused, with nothing applied or audited, unless it is a plain Deny of 1 to 800 code points', async () => {
  const cases = [
    ['an Allow', { approved: true, guidance: 'Use X' }],
    ['an always', { approved: false, guidance: 'Use X', always: 'rule' }],
    ['a plan decision', { approved: false, guidance: 'Use X', plan_decision: 'rejected' }],
    ['feedback', { approved: false, guidance: 'Use X', feedback: 'no' }],
    ['blank', { approved: false, guidance: '   ' }],
    ['a control character', { approved: false, guidance: 'a\u0000b' }],
    ['801 code points', { approved: false, guidance: 'x'.repeat(801) }],
    ['801 astral code points', { approved: false, guidance: '\u{1F642}'.repeat(801) }],
    ['a lone surrogate', { approved: false, guidance: 'a\uD800' }],
  ];
  for (const [name, params] of cases) {
    const t = teamDecisions({ review: reviewPort() });
    assert.equal(hostReason(await t.decide(params)), 'team_guidance_invalid', name);
    assert.deepEqual([t.backend.denied, t.backend.approved, t.entries], [[], [], []], `${name}: nothing applied`);
  }
  const plan = teamDecisions({ review: reviewPort(), toolName: 'exit_plan_mode' });
  assert.equal(hostReason(await plan.decide({ approved: false, guidance: 'Use X' })), 'team_guidance_invalid', 'a plan proposal takes a plain Deny');
  assert.deepEqual([plan.backend.denied, plan.entries], [[], []]);
  const message = teamDecisions({ review: reviewPort(), toolName: 'session_message' });
  assert.equal(hostReason(await message.decide({ approved: false, guidance: 'Use X' })), 'team_guidance_invalid', 'a message is never guided');
  assert.deepEqual([message.backend.denied, message.entries], [[], []]);
  const bare = teamDecisions();
  assert.equal(hostReason(await bare.decide({ approved: false, guidance: 'Use X' })), 'team_guidance_invalid', 'no review wiring');
  assert.deepEqual([bare.backend.denied, bare.entries], [[], []]);
});

test('a valid guided Deny reaches the backend as the host\'s labelled text and is audited by length only', async () => {
  for (const guidance of ['Use notes/b.md', 'x'.repeat(800), '\u{1F642}'.repeat(800), 'two\nlines\tand a tab']) {
    const texts = [];
    const t = teamDecisions({ review: reviewPort({ guidanceText: (memberId, text) => { texts.push([memberId, text]); return `LABEL ${text}`; } }) });
    const answer = await t.decide({ approved: false, guidance });
    assert.equal(answer.ok, true, JSON.stringify(answer).slice(0, 200));
    assert.deepEqual(texts, [['member_approver', guidance]]);
    assert.deepEqual(t.backend.denied, [['approval_1', { guidance: `LABEL ${guidance}` }]]);
    assert.equal(t.entries.length, 1);
    assert.deepEqual([t.entries[0].kind, t.entries[0].decision, t.entries[0].detail], ['approval_decided', 'denied', { guidance_chars: [...guidance].length }]);
    assert.equal(JSON.stringify(t.entries).includes('LABEL'), false, 'the audit holds no guidance text');
    assert.equal(JSON.stringify(t.entries).includes(guidance), false);
    assert.deepEqual(t.published.map(([type]) => type), ['session_changed', 'decision_changed']);
  }
  // A plain Deny passes no options and writes no detail.
  const plain = teamDecisions({ review: reviewPort() });
  assert.equal((await plain.decide({ approved: false })).ok, true);
  assert.deepEqual(plain.backend.denied, [['approval_1', undefined]]);
  assert.equal(Object.hasOwn(plain.entries[0], 'detail'), false);
});

test('a review check that refuses stops the Allow before the audit, with the request id', async () => {
  const seen = [];
  const refusal = hostFailure('forbidden', 'team_second_eyes_self_approval');
  const t = teamDecisions({ review: reviewPort({ check: (args) => { seen.push(args); return refusal; } }) });
  const answer = await t.decide({ approved: true });
  assert.deepEqual([answer.ok, answer.error.reason, answer.error.request_id], [false, 'team_second_eyes_self_approval', 'request_1']);
  assert.deepEqual(seen, [{ projectId: 'project_1', memberId: 'member_approver', prompter: 'member_prompter', toolName: 'write_file',
    input: { path: 'notes/a.md', content: 'x' }, approved: true, always: undefined }]);
  assert.deepEqual([t.entries, t.backend.approved, t.backend.denied, t.published], [[], [], [], []], 'nothing audited, applied or published');
  // The same check lets a Deny through and an Allow it does not refuse.
  const allowed = teamDecisions({ review: reviewPort() });
  assert.equal((await allowed.decide({ approved: true })).ok, true);
  assert.equal(allowed.entries.length, 1);
});

test('an approval that is not live goes to the parked coordinator: stale, its failure, or its answer with a new revision', async () => {
  const calls = [];
  let outcome = null;
  const t = teamDecisions({ review: reviewPort({ answer: async (args) => { calls.push(args); return outcome; } }) });
  const stale = { approved: true, decision_revision: 'dec_not_this_one' };
  assert.equal(hostReason(await t.decide(stale)), 'decision_stale', 'the coordinator knows nothing of it');
  assert.equal(calls.length, 1);
  assert.deepEqual([calls[0].command.operation, calls[0].command.params.approval_id, calls[0].memberId], ['approval.resolve', 'approval_1', 'member_approver']);
  assert.equal(calls[0].recheck(), null, 'the viewing gate passes while the member views it');
  outcome = hostFailure('conflict', 'team_parked_gone');
  const failed = await t.decide(stale);
  assert.deepEqual([failed.ok, failed.error.reason, failed.error.request_id], [false, 'team_parked_gone', 'request_1']);
  outcome = { ok: true, state: 'ready_waiting_gpu' };
  assert.deepEqual(await t.decide(stale), { ok: true, state: 'ready_waiting_gpu', revision: 'rev_9' });
  assert.deepEqual([t.entries, t.backend.approved, t.backend.denied], [[], [], []], 'the live path audited and applied nothing');
  // Nobody viewing: the coordinator's recheck says so, and the live path is refused before it.
  const away = teamDecisions({ review: reviewPort({ answer: async (args) => { calls.push(args); return null; } }), viewing: false });
  assert.equal(hostReason(await away.decide(stale)), 'approval_not_viewing');
  // No review wiring: stale as before.
  assert.equal(hostReason(await teamDecisions().decide(stale)), 'decision_stale');
});

test('Resume now goes to the parked coordinator; without it the host says it is not ready', async () => {
  const calls = [];
  let outcome = { ok: true, state: 'resumed' };
  const t = teamDecisions({ review: reviewPort({ resume: async (args) => { calls.push(args); return outcome; } }) });
  const params = { approval_id: 'approval_1', decision_revision: t.revision };
  assert.deepEqual(await t.decide(params, 'team.project.approval.resume'), { ok: true, state: 'resumed', revision: 'rev_9' });
  assert.deepEqual([calls[0].command.operation, calls[0].memberId], ['team.project.approval.resume', 'member_approver']);
  assert.equal(typeof calls[0].recheck, 'function');
  outcome = null;
  assert.equal(hostReason(await t.decide(params, 'team.project.approval.resume')), 'decision_stale');
  outcome = hostFailure('conflict', 'team_resume_not_ready');
  const refused = await t.decide(params, 'team.project.approval.resume');
  assert.deepEqual([refused.error.reason, refused.error.request_id], ['team_resume_not_ready', 'request_1']);
  assert.deepEqual([t.entries, t.backend.approved, t.backend.denied], [[], [], []]);
  const bare = teamDecisions();
  assert.equal(hostReason(await bare.decide(params, 'team.project.approval.resume')), 'team_approval_not_ready');
  assert.equal(hostReason(await teamDecisions({ viewing: false }).decide(params, 'team.project.approval.resume')), 'approval_not_viewing');
});

test('the single-owner host refuses guidance and Resume now as unknown parameters and applies nothing', async () => {
  const t = teamDecisions({ teamHost: false });
  for (const [name, params, operation] of [['guidance', { approved: false, guidance: 'Use X' }, 'approval.resolve'],
    ['resume', { approval_id: 'approval_1', decision_revision: t.revision }, 'team.project.approval.resume']]) {
    assert.equal(hostReason(await t.decide(params, operation)), 'invalid_command_parameters', name);
  }
  assert.deepEqual([t.backend.denied, t.backend.approved, t.published], [[], [], []]);
});

test('through the real team router: Resume now reaches the decision handlers, and guidance needs the review wiring', BOUNDED, async (t) => {
  const s = await setup(t);
  const approval = s.openApproval(s.sP);
  const resume = (who) => s.send(who, 'team.project.approval.resume', { approval_id: approval.approvalId, decision_revision: approval.revision },
    { session_id: s.sP });
  assert.equal(reasonOf(await resume('carl')), 'approval_not_viewing', 'the decision gate, not the team commands');
  await s.look('carl', s.sP);
  assert.equal(reasonOf(await resume('carl')), 'team_approval_not_ready', 'a viewing writer, no parked coordinator on this host');
  await s.look('rae', s.sP);
  assert.equal(reasonOf(await resume('rae')), 'role_forbidden');
  const guided = await s.send('carl', 'approval.resolve', { stream_id: STREAM, approval_id: approval.approvalId,
    decision_revision: approval.revision, approved: false, guidance: 'Use X' }, { session_id: s.sP });
  assert.equal(reasonOf(guided), 'team_guidance_invalid');
  assert.deepEqual(s.decided, []);
  assert.deepEqual(s.entries(s.P), []);
});

// Row 223 Phase 6: the live digest check at an Allow, and the approver note.
test('an Allow whose file changed since the card opened becomes a guided Deny and answers team_approval_target_changed', async () => {
  const asked = [];
  const untagged = [];
  const t = teamDecisions({ review: reviewPort({ targetChanged: async (args) => { asked.push(args); return true; }, noteApprover() { throw new Error('not here'); },
    untag: (id) => untagged.push(id) }) });
  const answer = await t.decide({ approved: true });
  assert.deepEqual([answer.ok, answer.error.reason, answer.error.request_id], [false, 'team_approval_target_changed', 'request_1']);
  assert.deepEqual(asked, [{ approvalId: 'approval_1', projectId: 'project_1', toolName: 'write_file', input: { path: 'notes/a.md', content: 'x' } }]);
  assert.deepEqual(t.backend.approved, []);
  assert.equal(t.backend.denied.length, 1);
  assert.match(t.backend.denied[0][1].guidance, /changed after you read it/u);
  assert.deepEqual(t.entries.map((entry) => [entry.kind, entry.actor_member_id, entry.prompter_member_id, entry.call_id]),
    [['approval_target_changed', 'member_approver', 'member_prompter', 'call_1']]);
  assert.deepEqual(t.published.map(([type]) => type), ['session_changed', 'decision_changed']);
  assert.deepEqual(untagged, ['approval_1'], 'its review tag is cleared');
});

test('an Allow on an unchanged file applies and notes its approver; a Deny never asks', async () => {
  const notes = [];
  const asked = [];
  const port = reviewPort({ targetChanged: async (args) => { asked.push(args); return false; }, noteApprover: (note) => notes.push(note) });
  const t = teamDecisions({ review: port });
  assert.equal((await t.decide({ approved: true })).ok, true);
  assert.deepEqual(notes, [{ sessionId: 'session_1', callId: 'call_1', memberId: 'member_approver' }]);
  assert.equal(t.backend.approved.length, 1);
  assert.deepEqual(t.entries.map((entry) => entry.kind), ['approval_decided']);
  const denied = teamDecisions({ review: port });
  assert.equal((await denied.decide({ approved: false })).ok, true);
  assert.equal(asked.length, 1, 'a Deny is not checked');
  assert.equal(notes.length, 1, 'a Deny notes no approver');
  const stale = teamDecisions({ review: port });
  stale.backend.approveToolCall = () => false;
  assert.equal((await stale.decide({ approved: true })).ok, false);
  assert.equal(notes.length, 1, 'an Allow that did not apply notes no approver');
});

// JB-439: the file read takes time, and the review policy or the approver's role can change in it.
test('an Allow asks the review checks and the Always role again after the file read, before anything is audited or applied', async () => {
  for (const changed of [false, true]) {
    let tightened = false;
    const t = teamDecisions({ review: reviewPort({ targetChanged: async () => { tightened = true; return changed; },
      check: () => (tightened ? hostFailure('forbidden', 'team_second_eyes_self_approval') : null) }) });
    const answer = await t.decide({ approved: true });
    assert.deepEqual([hostReason(answer), answer.error?.request_id], ['team_second_eyes_self_approval', 'request_1'], `file changed: ${changed}`);
    assert.deepEqual([t.entries, t.backend.approved, t.backend.denied, t.published], [[], [], [], []], 'the card waits as it was');
  }
  let admin = true;
  const recorded = [];
  const rules = { precheck: () => (admin ? null : hostFailure('forbidden', 'role_forbidden')),
    record: (extra) => { recorded.push(extra); return { ok: true, rule_seq: 1 }; } };
  const t = teamDecisions({ rules, review: reviewPort({ targetChanged: async () => { admin = false; return false; } }) });
  assert.equal(hostReason(await t.decide({ approved: true, always: 'rule' })), 'role_forbidden');
  assert.deepEqual([t.entries, t.backend.approved, recorded], [[], [], []]);
});

// ---- Row 249 D5: pending-question DTO passes bounded option decoration (description, tag, recommended) ----

test('listQuestions carries bounded option description, tag, recommended and question header/optional', () => {
  const { PENDING_QUESTIONS } = require('../../services/team/project-answers-conversation');
  const timeline = require('../../renderer/team/renderer-team-project-timeline');
  const calls = [];
  const longDesc = `${'Detailed rationale '.repeat(25)}end`;
  const backend = {
    pendingUserQuestions: new Map([['questions_1', {
      questionRef: 'questions_1', streamId: 'stream_1', sessionId: 'session_1', callId: 'call_q',
      questions: [
        {
          id: 'palette',
          prompt: 'Which palette?',
          header: 'Appearance',
          optional: true,
          options: ['Slate', 'Chalk', 'Plain'],
          option_details: [
            { description: longDesc, tag: 'Default', recommended: true, secret: 'dropped' },
            { description: '  High contrast light  ', tag: 'x'.repeat(33), recommended: 'yes', extra: 1 },
            null,
          ],
          ignored_question_field: 'dropped',
        },
        {
          id: 'mode',
          prompt: 'Which mode?',
          header: 'x'.repeat(25),
          options: [
            { id: 'fast', label: 'Fast', description: 'Skip extra checks', tag: 'Quick', recommended: true, internal: true },
            { id: 'full', label: 'Full' },
          ],
          option_details: [{ description: 'fallback ignored', tag: 'Fallback' }, { tag: 'Thorough' }],
        },
      ],
    }]]),
    answerUserQuestions(ref, payload) { calls.push({ ref, payload }); return true; },
  };
  const adapter = createDecisionAdapter({ backend });
  const listed = adapter.listQuestions('session_1', 'stream_1');
  assert.equal(listed.length, 1);
  const [q1, q2] = listed[0].questions;
  assert.equal(q1.header, 'Appearance');
  assert.equal(q1.optional, true);
  assert.equal(Object.hasOwn(q1, 'ignored_question_field'), false);
  assert.deepEqual(q1.options, [
    { id: 'Slate', label: 'Slate', description: Array.from(longDesc.trim()).slice(0, 300).join(''), tag: 'Default', recommended: true },
    { id: 'Chalk', label: 'Chalk', description: 'High contrast light' },
    { id: 'Plain', label: 'Plain' },
  ]);
  assert.equal(Object.hasOwn(q2, 'header'), false, 'header over 24 code points is dropped');
  assert.equal(Object.hasOwn(q2, 'optional'), false);
  assert.deepEqual(q2.options, [
    { id: 'fast', label: 'Fast', description: 'Skip extra checks', tag: 'Quick', recommended: true },
    { id: 'full', label: 'Full', tag: 'Thorough' },
  ]);
  // Passes the Team client's PENDING_QUESTIONS validator and renders Row 243 option decoration.
  const validated = PENDING_QUESTIONS(listed[0]);
  assert.notEqual(validated, Symbol.for('bad'));
  assert.equal(validated.questions[0].options[0].tag, 'Default');
  const html = timeline.questionHtml(validated);
  assert.match(html, /Recommended/);
  assert.match(html, /Default/);
  assert.match(html, /Thorough/);
  assert.match(html, /Skip extra checks/);
  assert.match(html, /data-optional="true"/);
  // Answering still validates against exact option ids.
  assert.deepEqual(adapter.answerQuestions({
    sessionId: 'session_1', streamId: 'stream_1', questionRef: 'questions_1',
    answers: [{ question_id: 'palette', answer: 'Slate' }, { question_id: 'mode', answer: 'fast' }],
  }), { ok: true, question_ref: 'questions_1', answered: true });
  assert.deepEqual(calls, [{
    ref: 'questions_1', payload: { answers: [{ id: 'palette', value: 'Slate' }, { id: 'mode', value: 'fast' }] },
  }]);
});
