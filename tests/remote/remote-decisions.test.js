'use strict';

// Remote Control live and parked approvals, questions and plan decisions (row 229): binding, races, ceiling.

const assert = require('node:assert/strict');
const test = require('node:test');

const { createRemoteDecisionAdapter } = require('../../services/remote/remote-decision-adapter');
const { createSessionAccess } = require('../../services/remote/remote-session-access');
const { createDeviceActor, DESKTOP_ONLY_TOOLS } = require('../../services/remote/remote-policy');
const { RemoteError } = require('../../services/remote/remote-errors');
const { buildExactApprovalPresentation } = require('../../services/backend/chat-stream-exact-approval');
const { visibleInputDigest } = require('../../services/backend/parked-approval-gate');

const ZEROS = '0'.repeat(64);
const PHONE = createDeviceActor({ deviceId: 'rdev_AAAAAAAAAAAAAAAA', transport: 'loopback_https', sessionEpoch: 'e1' });
const PHONE_B = createDeviceActor({ deviceId: 'rdev_BBBBBBBBBBBBBBBB', transport: 'lan_http', sessionEpoch: 'e2' });

// A backend with the real pending-map semantics: an answered card leaves the map and a second answer is false.
function fakeBackend() {
  const sessions = new Map();
  const calls = { approve: [], deny: [], answer: [], decline: [], parked: [] };
  const state = { parked: [], parkedAnswer: { ok: true, status: 'approved' } };
  const backend = {
    featureFlags: {},
    pendingToolApprovals: new Map(),
    pendingUserQuestions: new Map(),
    sessionStore: {
      getSessionSummary: (id) => (sessions.has(id) ? { ...sessions.get(id) } : null),
      listSessions: () => [...sessions.values()].map((row) => ({ ...row })),
      getSession: () => null,
    },
    approveToolCall(ref, options) {
      const effective = backend.pendingToolApprovals.delete(ref);
      calls.approve.push({ ref, options, effective });
      return effective;
    },
    denyToolCall(ref, options) {
      const effective = backend.pendingToolApprovals.delete(ref);
      calls.deny.push({ ref, options, effective });
      return effective;
    },
    answerUserQuestions(ref, payload) {
      const effective = backend.pendingUserQuestions.delete(ref);
      calls.answer.push({ ref, payload, effective });
      return effective;
    },
    declineUserQuestions(ref) {
      const effective = backend.pendingUserQuestions.delete(ref);
      calls.decline.push({ ref, effective });
      return effective;
    },
    listParkedApprovals({ session_id: sessionId } = {}) {
      return { ok: true, parked: state.parked.filter((row) => !sessionId || row.session_id === sessionId).map((row) => ({ ...row })) };
    },
    async answerParkedApproval(answer) {
      calls.parked.push(answer);
      return state.parkedAnswer;
    },
  };
  return { backend, sessions, calls, state };
}

function addSession(fx, id, extra = {}) {
  fx.sessions.set(id, { id, title: `Chat ${id}`, run_mode: 'ask', ...extra });
}

function addApproval(fx, { sessionId = 's1', streamId = 'st1', callId = 'c1', toolName = 'run_command',
  toolInput = { command: 'ls' }, summary = 'Run a command' } = {}) {
  const approvalId = `approval_${sessionId}_${streamId}_${callId}`;
  const exact = buildExactApprovalPresentation(toolName, toolInput);
  fx.backend.pendingToolApprovals.set(approvalId, {
    approvalId, streamId, sessionId, callId, toolName, toolInput, summary, requestId: 'r1', messageId: 'm1',
    ...(exact ? { exactApproval: exact, exactApprovalSha256: exact.sha256 || '' } : {}),
  });
  return approvalId;
}

function addQuestions(fx, { sessionId = 's1', streamId = 'st1', callId = 'q1' } = {}) {
  const questionRef = `question_${sessionId}_${streamId}_${callId}_ask`;
  fx.backend.pendingUserQuestions.set(questionRef, {
    questionId: 'ask', questionRef, sessionId, streamId, callId, toolName: 'ask_user',
    questions: [{ id: 'color', prompt: 'Which colour?', options: ['red', 'blue'] }],
  });
  return questionRef;
}

function parkedRow({ parkedId = 'parked_1', sessionId = 's1', callId = 'pc1', toolName = 'run_command',
  sha = 'b'.repeat(64), status = 'parked' } = {}) {
  return {
    parked_id: parkedId, kind: 'tool_approval', status, closing_as: null, trigger: 'away', session_id: sessionId,
    work_id: 'w1', turn_id: 't1', call_id: callId, tool_name: toolName, project_id: 'project_general',
    preview: 'Run ls', parked_at: 1_800_000_000_000, expires_at: 1_800_604_800_000,
    exact_approval: sha ? { schema_version: 1, fields: [{ name: 'command', text: 'ls' }], bytes: 9, sha256: sha } : null,
  };
}

function setup(options = {}) {
  const fx = fakeBackend();
  addSession(fx, 's1');
  addSession(fx, 'locked', { lockdown: true });
  const sessionAccess = createSessionAccess({ backendService: fx.backend });
  const adapter = createRemoteDecisionAdapter({ backendService: fx.backend, sessionAccess, ...options });
  return { ...fx, adapter, h: adapter.handlers };
}

async function refusal(promise) {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof RemoteError, `expected a RemoteError, got ${err && err.stack}`);
    return err;
  }
  assert.fail('expected a refusal');
}

function resolveParams(card, overrides = {}) {
  return {
    session_id: 's1', stream_id: card.stream_id, approval_id: card.approval_id, call_id: card.call_id,
    decision_revision: card.decision_revision, input_digest: card.input_digest, decision: 'approve_once', ...overrides,
  };
}

function onlyCard(fx, sessionId = 's1') {
  const { approvals } = fx.adapter.listPending(sessionId);
  assert.equal(approvals.length, 1);
  return approvals[0];
}

test('listPending binds the exact-approval digest, or the visible-input digest, and returns a raw input only as the exact text of a command', () => {
  const fx = setup();
  const exactInput = { command: 'echo MARKER_SECRET_123' };
  addApproval(fx, { callId: 'c1', toolInput: exactInput });
  addApproval(fx, { callId: 'c2', toolName: 'read_file', toolInput: { path: 'MARKER_SECRET_123.txt' } });
  addQuestions(fx);
  const pending = fx.adapter.listPending('s1');
  const byCall = Object.fromEntries(pending.approvals.map((row) => [row.call_id, row]));
  assert.equal(byCall.c1.input_digest, buildExactApprovalPresentation('run_command', exactInput).sha256);
  assert.equal(byCall.c2.input_digest, visibleInputDigest({ path: 'MARKER_SECRET_123.txt' }));
  assert.equal(byCall.c1.can_allow, true);
  assert.equal(byCall.c1.is_plan, false);
  assert.equal(byCall.c1.diff, null);
  assert.match(byCall.c1.decision_revision, /^dec_/);
  assert.equal(pending.questions.length, 1);
  assert.deepEqual(Object.keys(byCall.c1).sort(), ['approval_id', 'call_id', 'can_allow', 'decision_revision', 'diff',
    'exact', 'input_digest', 'is_plan', 'stream_id', 'summary', 'tool_name']);
  // A command card shows the exact text it is bound to, so a one-tap answer is never blind.
  assert.deepEqual(byCall.c1.exact, { fields: [{ name: 'command', text: 'echo MARKER_SECRET_123' }], complete: true });
  assert.equal(Object.hasOwn(byCall.c2, 'exact'), false);
  const { c1: _shown, ...rest } = byCall;
  assert.ok(!JSON.stringify({ rest, questions: pending.questions, parked: pending.parked }).includes('MARKER_SECRET_123'));
});

test('a command too long to show whole, or too large to bind, is marked incomplete (no one-tap answer)', () => {
  const fx = setup();
  addApproval(fx, { callId: 'c1', toolInput: { command: `echo ${'x'.repeat(9000)}` } });
  addApproval(fx, { callId: 'c2', toolInput: { command: `echo ${'y'.repeat(70000)}` } });
  fx.state.parked = [{ ...parkedRow(), exact_approval: { schema_version: 1, fields: [{ name: 'command', text: 'ls -la' }], bytes: 8, sha256: 'b'.repeat(64) } }];
  const pending = fx.adapter.listPending('s1');
  const byCall = Object.fromEntries(pending.approvals.map((row) => [row.call_id, row]));
  assert.equal(byCall.c1.exact.complete, false);
  assert.equal(byCall.c1.exact.fields[0].text.length, 8192);
  assert.deepEqual(byCall.c2.exact, { fields: [], complete: false });
  assert.deepEqual(pending.parked[0].exact, { fields: [{ name: 'command', text: 'ls -la' }], complete: true });
});

test('the injected diff projector is the only path a tool input takes out', () => {
  const seen = [];
  const fx = setup({ projectToolDiff: (tool, input) => { seen.push([tool, input]); return { path_label: 'a.txt', unified: '+MARKER', added: 1, removed: 0, truncated: false }; } });
  addApproval(fx, { toolName: 'write_file', toolInput: { path: 'a.txt', content: 'MARKER' } });
  const card = onlyCard(fx);
  assert.deepEqual(card.diff, { path_label: 'a.txt', unified: '+MARKER', added: 1, removed: 0, truncated: false });
  assert.equal(seen[0][0], 'write_file');
  const withoutDiff = { ...card, diff: null };
  assert.ok(!JSON.stringify(withoutDiff).includes('MARKER'));
});

test('Desktop answers first, then the phone: one wins, the phone gets stale_approval', async () => {
  const fx = setup();
  const approvalId = addApproval(fx);
  const card = onlyCard(fx);
  assert.equal(fx.backend.approveToolCall(approvalId, { decision: 'approved' }), true);
  const err = await refusal(fx.h['approval.resolve'](PHONE, resolveParams(card)));
  assert.equal(err.reason, 'stale_approval');
  assert.equal(fx.calls.approve.filter((call) => call.effective).length, 1);
});

test('the phone answers first, then Desktop: Desktop finds nothing to settle', async () => {
  const fx = setup();
  const approvalId = addApproval(fx);
  const card = onlyCard(fx);
  assert.deepEqual(await fx.h['approval.resolve'](PHONE, resolveParams(card)), { resolved: true, decision: 'approve_once' });
  assert.equal(fx.backend.approveToolCall(approvalId, { decision: 'approved' }), false);
  assert.equal(fx.calls.approve.filter((call) => call.effective).length, 1);
});

test('two phones at once: exactly one resolves', async () => {
  const fx = setup();
  addApproval(fx);
  const card = onlyCard(fx);
  const results = await Promise.allSettled([
    fx.h['approval.resolve'](PHONE, resolveParams(card)),
    fx.h['approval.resolve'](PHONE_B, resolveParams(card, { decision: 'deny' })),
  ]);
  const won = results.filter((r) => r.status === 'fulfilled');
  const lost = results.filter((r) => r.status === 'rejected');
  assert.equal(won.length, 1);
  assert.equal(lost.length, 1);
  assert.equal(lost[0].reason.reason, 'stale_approval');
  const effective = [...fx.calls.approve, ...fx.calls.deny].filter((call) => call.effective);
  assert.equal(effective.length, 1);
});

test('a wrong digest, call id, revision or stream answers stale_approval and settles nothing', async () => {
  const fx = setup();
  addApproval(fx);
  const card = onlyCard(fx);
  for (const wrong of [
    { input_digest: 'f'.repeat(64) },
    { call_id: 'c9' },
    { decision_revision: `dec_${'x'.repeat(24)}` },
    { stream_id: 'st9' },
  ]) {
    for (const decision of ['approve_once', 'deny']) {
      const err = await refusal(fx.h['approval.resolve'](PHONE, resolveParams(card, { ...wrong, decision })));
      assert.equal(err.reason, 'stale_approval', JSON.stringify(wrong));
    }
  }
  assert.equal(fx.calls.approve.length, 0);
  assert.equal(fx.calls.deny.length, 0);
});

test('approve_once on a desktop-only tool is desktop_only; deny on it works', async () => {
  for (const toolName of DESKTOP_ONLY_TOOLS) {
    const fx = setup();
    addApproval(fx, { toolName, toolInput: { what: toolName } });
    const card = onlyCard(fx);
    assert.equal(card.can_allow, false, toolName);
    const err = await refusal(fx.h['approval.resolve'](PHONE, resolveParams(card)));
    assert.equal(err.reason, 'desktop_only', toolName);
    assert.equal(fx.calls.approve.length, 0);
    assert.deepEqual(await fx.h['approval.resolve'](PHONE, resolveParams(card, { decision: 'deny' })),
      { resolved: true, decision: 'deny' });
    assert.equal(fx.calls.deny.length, 1);
  }
});

test('the approve options carry only what the hosted adapter sets: no standing grant', async () => {
  const fx = setup();
  addApproval(fx);
  await fx.h['approval.resolve'](PHONE, resolveParams(onlyCard(fx)));
  const { options } = fx.calls.approve[0];
  assert.deepEqual(options, { decision: 'approved' });
  for (const key of ['alwaysAllow', 'remember', 'round', 'scope']) assert.ok(!(key in options), key);
});

test('deny and guided deny: guidance reaches tools that honour it, never session_message', async () => {
  const fx = setup();
  addApproval(fx, { callId: 'c1' });
  await fx.h['approval.resolve'](PHONE, resolveParams(onlyCard(fx), { decision: 'deny' }));
  assert.equal(fx.calls.deny[0].options, undefined);
  addApproval(fx, { callId: 'c2' });
  const guided = await fx.h['approval.resolve'](PHONE, resolveParams(onlyCard(fx), {
    decision: 'deny_guided', guidance: '  use npm ci instead  ',
  }));
  assert.deepEqual(guided, { resolved: true, decision: 'deny_guided' });
  assert.match(fx.calls.deny[1].options.guidance, /use npm ci instead$/);
  addApproval(fx, { callId: 'c3', toolName: 'session_message', toolInput: { text: 'x' } });
  await fx.h['approval.resolve'](PHONE, resolveParams(onlyCard(fx), { decision: 'deny_guided', guidance: 'no' }));
  assert.equal(fx.calls.deny[2].options, undefined);
});

test('an unknown decision word never settles anything', async () => {
  const fx = setup();
  addApproval(fx);
  const err = await refusal(fx.h['approval.resolve'](PHONE, resolveParams(onlyCard(fx), { decision: 'always_allow' })));
  assert.equal(err.reason, 'desktop_only');
  assert.equal(fx.calls.approve.length + fx.calls.deny.length, 0);
});

test('exit_plan_mode: refused through approval.resolve, decided through plan.decide', async () => {
  const fx = setup();
  addApproval(fx, { toolName: 'exit_plan_mode', toolInput: { plan: 'x' } });
  const card = onlyCard(fx);
  assert.equal(card.is_plan, true);
  const err = await refusal(fx.h['approval.resolve'](PHONE, resolveParams(card)));
  assert.equal(err.reason, 'invalid_request');
  assert.equal(err.detail, 'use_plan_decide');
  const expected = {
    approve: { decision: 'approved' },
    hold: { decision: 'accepted' },
    revise: { decision: 'rejected', feedback: 'split step two' },
  };
  for (const [decision, options] of Object.entries(expected)) {
    const id = addApproval(fx, { callId: `plan_${decision}`, toolName: 'exit_plan_mode', toolInput: { plan: decision } });
    const planCard = fx.adapter.listPending('s1').approvals.find((row) => row.approval_id === id);
    const result = await fx.h['plan.decide'](PHONE, {
      session_id: 's1', stream_id: planCard.stream_id, approval_id: id, decision_revision: planCard.decision_revision,
      decision, ...(decision === 'revise' ? { feedback: ' split step two ' } : {}),
    });
    assert.deepEqual(result, { resolved: true, decision });
    assert.deepEqual(fx.calls.approve.at(-1).options, options);
  }
});

test('plan.decide refuses another tool, approve_auto and a stale card', async () => {
  const fx = setup();
  addApproval(fx);
  const card = onlyCard(fx);
  const base = { session_id: 's1', stream_id: card.stream_id, approval_id: card.approval_id, decision_revision: card.decision_revision };
  const notPlan = await refusal(fx.h['plan.decide'](PHONE, { ...base, decision: 'approve' }));
  assert.equal(notPlan.detail, 'not_a_plan');
  addApproval(fx, { callId: 'p1', toolName: 'exit_plan_mode', toolInput: {} });
  const plan = fx.adapter.listPending('s1').approvals.find((row) => row.call_id === 'p1');
  const planBase = { session_id: 's1', stream_id: plan.stream_id, approval_id: plan.approval_id, decision_revision: plan.decision_revision };
  const auto = await refusal(fx.h['plan.decide'](PHONE, { ...planBase, decision: 'approve_auto' }));
  assert.equal(auto.reason, 'desktop_only');
  const stale = await refusal(fx.h['plan.decide'](PHONE, { ...planBase, decision_revision: `dec_${'z'.repeat(20)}`, decision: 'approve' }));
  assert.equal(stale.reason, 'stale_approval');
  assert.equal(fx.calls.approve.length, 0);
});

test('questions: answer, decline, stale and invalid answers', async () => {
  const fx = setup();
  const ref = addQuestions(fx);
  const bad = await refusal(fx.h['questions.answer'](PHONE, {
    session_id: 's1', stream_id: 'st1', question_ref: ref, answers: [{ question_id: 'color', answer: 'green' }],
  }));
  assert.equal(bad.detail, 'bad_answer');
  assert.deepEqual(await fx.h['questions.answer'](PHONE, {
    session_id: 's1', stream_id: 'st1', question_ref: ref, answers: [{ question_id: 'color', answer: 'red' }],
  }), { answered: true });
  assert.deepEqual(fx.calls.answer[0].payload, { answers: [{ id: 'color', value: 'red' }] });
  const stale = await refusal(fx.h['questions.answer'](PHONE, {
    session_id: 's1', stream_id: 'st1', question_ref: ref, answers: [{ question_id: 'color', answer: 'red' }],
  }));
  assert.equal(stale.reason, 'stale_approval');
  const ref2 = addQuestions(fx, { callId: 'q2' });
  assert.deepEqual(await fx.h['questions.decline'](PHONE, { session_id: 's1', stream_id: 'st1', question_ref: ref2 }),
    { declined: true });
  const again = await refusal(fx.h['questions.decline'](PHONE, { session_id: 's1', stream_id: 'st1', question_ref: ref2 }));
  assert.equal(again.reason, 'stale_approval');
});

test('a locked-down chat is not_found everywhere and absent from inbox and counts', async () => {
  const fx = setup();
  addApproval(fx, { sessionId: 'locked' });
  addQuestions(fx, { sessionId: 'locked' });
  fx.state.parked = [parkedRow({ sessionId: 'locked' })];
  const approvalId = 'approval_locked_st1_c1';
  const card = { stream_id: 'st1', approval_id: approvalId, call_id: 'c1', decision_revision: `dec_${'a'.repeat(24)}`, input_digest: ZEROS };
  const ops = [
    ['approval.resolve', { ...resolveParams(card), session_id: 'locked' }],
    ['plan.decide', { session_id: 'locked', stream_id: 'st1', approval_id: approvalId, decision_revision: card.decision_revision, decision: 'approve' }],
    ['questions.answer', { session_id: 'locked', stream_id: 'st1', question_ref: 'question_locked_st1_q1_ask', answers: [{ question_id: 'color', answer: 'red' }] }],
    ['questions.decline', { session_id: 'locked', stream_id: 'st1', question_ref: 'question_locked_st1_q1_ask' }],
    ['parked.resolve', { parked_id: 'parked_1', call_id: 'pc1', input_digest: 'b'.repeat(64), decision: 'deny' }],
  ];
  for (const [op, params] of ops) {
    const err = await refusal(fx.h[op](PHONE, params));
    assert.equal(err.reason, 'not_found', op);
  }
  assert.deepEqual(fx.adapter.listPending('locked'), { approvals: [], questions: [], parked: [] });
  assert.deepEqual(await fx.h['inbox.list'](PHONE, {}), { items: [] });
  assert.deepEqual(fx.adapter.countPending(), { approvals: 0, questions: 0, parked: 0 });
  assert.equal(fx.calls.approve.length + fx.calls.deny.length + fx.calls.answer.length + fx.calls.decline.length
    + fx.calls.parked.length, 0);
});

test('inbox.list and countPending cover approvals, questions and parked rows of visible chats', async () => {
  const fx = setup();
  addSession(fx, 's2', { title: 'T'.repeat(300) });
  addApproval(fx);
  addQuestions(fx, { sessionId: 's2' });
  fx.state.parked = [parkedRow({ parkedId: 'parked_old', sessionId: 's1' }), { ...parkedRow({ parkedId: 'parked_new', sessionId: 's2', callId: 'pc2' }), parked_at: 1_800_000_500_000 },
    parkedRow({ parkedId: 'parked_done', status: 'approved' })];
  const { items } = await fx.h['inbox.list'](PHONE, {});
  assert.deepEqual(items.map((row) => row.kind).sort(), ['approval', 'parked', 'parked', 'question']);
  const parked = items.filter((row) => row.kind === 'parked');
  assert.deepEqual(parked.map((row) => row.parked_id), ['parked_new', 'parked_old']);
  const question = items.find((row) => row.kind === 'question');
  assert.equal(question.session_id, 's2');
  assert.equal(question.session_title.length, 200);
  assert.deepEqual(fx.adapter.countPending(), { approvals: 1, questions: 1, parked: 2 });
});

test('R5.2: countPending(sessionId) counts one chat without building a card, a diff or an exact text', () => {
  const diffs = [];
  const fx = setup({ projectToolDiff: (tool, input) => { diffs.push([tool, input]); return null; } });
  addSession(fx, 's2');
  addApproval(fx, { toolName: 'write_file', toolInput: { path: 'a.txt', content: 'x' } });
  addApproval(fx, { callId: 'c2' });
  addApproval(fx, { sessionId: 's2', callId: 'c3' });
  addApproval(fx, { sessionId: 'locked', callId: 'c4' });
  addQuestions(fx);
  addQuestions(fx, { sessionId: 's2' });
  fx.state.parked = [parkedRow(), parkedRow({ parkedId: 'parked_2', callId: 'pc2' }), parkedRow({ parkedId: 'parked_3', sessionId: 's2' }),
    parkedRow({ parkedId: 'parked_4', status: 'approved' }), parkedRow({ parkedId: 'parked_5', sessionId: 'locked' })];
  const filters = [];
  const listParked = fx.backend.listParkedApprovals;
  fx.backend.listParkedApprovals = (filter) => { filters.push(filter); return listParked(filter); };
  assert.deepEqual(fx.adapter.countPending('s1'), { approvals: 2, questions: 1, parked: 2 });
  assert.deepEqual(fx.adapter.countPending('s2'), { approvals: 1, questions: 1, parked: 1 });
  assert.deepEqual(fx.adapter.countPending('locked'), { approvals: 0, questions: 0, parked: 0 });
  assert.deepEqual(fx.adapter.countPending('nope'), { approvals: 0, questions: 0, parked: 0 });
  assert.deepEqual(diffs, [], 'no diff is built to show a count');
  assert.ok(filters.length > 0 && filters.every((filter) => filter.exact === false), 'parked rows are read without their stored step');
  // Without a chat it is still the total over every visible chat.
  assert.deepEqual(fx.adapter.countPending(), { approvals: 3, questions: 2, parked: 3 });
});

test('parked: approve and deny pass exactly { parked_id, decision }', async () => {
  const fx = setup();
  fx.state.parked = [parkedRow()];
  const listed = fx.adapter.listPending('s1').parked[0];
  assert.equal(listed.input_digest, 'b'.repeat(64));
  assert.equal(listed.can_allow, true);
  const params = { parked_id: 'parked_1', call_id: 'pc1', input_digest: 'b'.repeat(64) };
  assert.deepEqual(await fx.h['parked.resolve'](PHONE, { ...params, decision: 'approve_once' }), { resolved: true, decision: 'approve_once' });
  assert.deepEqual(fx.calls.parked[0], { parked_id: 'parked_1', decision: 'approve' });
  assert.deepEqual(await fx.h['parked.resolve'](PHONE, { ...params, decision: 'deny' }), { resolved: true, decision: 'deny' });
  assert.deepEqual(fx.calls.parked[1], { parked_id: 'parked_1', decision: 'deny' });
});

test('parked: deny_guided passes labelled, bounded guidance; a tool that takes no guidance gets a plain deny (R5.3)', async () => {
  const fx = setup();
  fx.state.parked = [parkedRow(), parkedRow({ parkedId: 'parked_2', callId: 'pc2', toolName: 'session_message' })];
  const params = { parked_id: 'parked_1', call_id: 'pc1', input_digest: 'b'.repeat(64), decision: 'deny_guided' };
  fx.state.parkedAnswer = { ok: true, status: 'denied_guided' };
  assert.deepEqual(await fx.h['parked.resolve'](PHONE, { ...params, guidance: '  Use the copy in /tmp. ' }),
    { resolved: true, decision: 'deny_guided' });
  assert.equal(fx.calls.parked[0].parked_id, 'parked_1');
  assert.equal(fx.calls.parked[0].decision, 'deny');
  assert.match(fx.calls.parked[0].guidance, /from their phone/u);
  assert.ok(fx.calls.parked[0].guidance.endsWith('Use the copy in /tmp.'));
  await fx.h['parked.resolve'](PHONE, { ...params, parked_id: 'parked_2', call_id: 'pc2', guidance: 'x' });
  assert.deepEqual(fx.calls.parked[1], { parked_id: 'parked_2', decision: 'deny' });
});

test('parked: digest or call mismatch, a non-parked status and an unknown id settle nothing', async () => {
  const fx = setup();
  fx.state.parked = [parkedRow(), parkedRow({ parkedId: 'parked_2', status: 'approved' })];
  const base = { parked_id: 'parked_1', call_id: 'pc1', input_digest: 'b'.repeat(64), decision: 'approve_once' };
  assert.equal((await refusal(fx.h['parked.resolve'](PHONE, { ...base, input_digest: 'c'.repeat(64) }))).reason, 'stale_approval');
  assert.equal((await refusal(fx.h['parked.resolve'](PHONE, { ...base, call_id: 'pc9' }))).reason, 'stale_approval');
  assert.equal((await refusal(fx.h['parked.resolve'](PHONE, { ...base, parked_id: 'parked_2' }))).reason, 'stale_approval');
  assert.equal((await refusal(fx.h['parked.resolve'](PHONE, { ...base, parked_id: 'parked_9' }))).reason, 'not_found');
  assert.equal(fx.calls.parked.length, 0);
});

test('parked: a null exact digest cannot be approved but can be denied; desktop-only tools cannot be approved', async () => {
  const fx = setup();
  fx.state.parked = [parkedRow({ sha: null }), parkedRow({ parkedId: 'parked_2', callId: 'pc2', toolName: 'terminal_run' })];
  const listed = fx.adapter.listPending('s1').parked;
  assert.equal(listed[0].input_digest, ZEROS);
  assert.equal(listed[0].can_allow, false);
  assert.equal(listed[1].can_allow, false);
  const noAllow = await refusal(fx.h['parked.resolve'](PHONE, { parked_id: 'parked_1', call_id: 'pc1', input_digest: ZEROS, decision: 'approve_once' }));
  assert.equal(noAllow.reason, 'invalid_request');
  const desk = await refusal(fx.h['parked.resolve'](PHONE, { parked_id: 'parked_2', call_id: 'pc2', input_digest: 'b'.repeat(64), decision: 'approve_once' }));
  assert.equal(desk.reason, 'desktop_only');
  assert.equal(fx.calls.parked.length, 0);
  await fx.h['parked.resolve'](PHONE, { parked_id: 'parked_1', call_id: 'pc1', input_digest: ZEROS, decision: 'deny' });
  assert.deepEqual(fx.calls.parked, [{ parked_id: 'parked_1', decision: 'deny' }]);
});

test('R5.2 review: a parked file change is allowed only over its whole exact text, never a preview', async () => {
  const fx = setup();
  const short = buildExactApprovalPresentation('write_file', { path: 'a.txt', content: 'hello' });
  const long = buildExactApprovalPresentation('write_file', { path: 'b.txt', content: `harmless ${'x'.repeat(20000)}` });
  fx.state.parked = [
    { ...parkedRow({ toolName: 'write_file' }), exact_approval: short },
    { ...parkedRow({ parkedId: 'parked_2', callId: 'pc2', toolName: 'write_file' }), exact_approval: long },
  ];
  const [whole, cut] = fx.adapter.listPending('s1').parked;
  assert.deepEqual(whole.exact, { fields: [{ name: 'path', text: 'a.txt' }, { name: 'content', text: 'hello' }], complete: true });
  assert.equal(whole.can_allow, true);
  assert.equal(cut.exact.complete, false);
  assert.equal(cut.can_allow, false);
  const refused = await refusal(fx.h['parked.resolve'](PHONE, { parked_id: 'parked_2', call_id: 'pc2', input_digest: long.sha256, decision: 'approve_once' }));
  assert.equal(`${refused.reason}/${refused.detail}`, 'invalid_request/cannot_allow');
  assert.equal(fx.calls.parked.length, 0);
  await fx.h['parked.resolve'](PHONE, { parked_id: 'parked_1', call_id: 'pc1', input_digest: short.sha256, decision: 'approve_once' });
  await fx.h['parked.resolve'](PHONE, { parked_id: 'parked_2', call_id: 'pc2', input_digest: long.sha256, decision: 'deny' });
  assert.deepEqual(fx.calls.parked, [{ parked_id: 'parked_1', decision: 'approve' }, { parked_id: 'parked_2', decision: 'deny' }]);
});

test('R5.2 review: the server refuses Allow once over a cut command or a cut file change, not only the page', async () => {
  const { projectToolDiff } = require('../../services/remote/remote-diff-projector');
  const fx = setup({ projectToolDiff });
  addApproval(fx, { callId: 'c1', toolInput: { command: `echo ${'z'.repeat(9020)}` } });
  const big = Array.from({ length: 1000 }, (_, i) => `line-number-${i}`).join('\n');
  addApproval(fx, { callId: 'c2', toolName: 'edit_file', toolInput: { file_path: 'a.txt', old_string: 'a', new_string: big } });
  // replace_all cannot be drawn as one hunk, so the card shows the exact text instead, which says it.
  addApproval(fx, { callId: 'c3', toolName: 'edit_file', toolInput: { file_path: 'a.txt', old_string: 'a', new_string: 'b', replace_all: true } });
  const byCall = Object.fromEntries(fx.adapter.listPending('s1').approvals.map((row) => [row.call_id, row]));
  assert.equal(byCall.c1.can_allow, false);
  assert.equal(byCall.c2.diff.truncated, true);
  assert.equal(byCall.c2.exact.complete, false);
  assert.equal(byCall.c2.can_allow, false);
  assert.equal(byCall.c3.diff, null);
  assert.ok(byCall.c3.exact.fields.some((field) => field.name === 'replace_all' && field.text === 'true'));
  assert.equal(byCall.c3.can_allow, true);
  for (const call of ['c1', 'c2']) {
    const err = await refusal(fx.h['approval.resolve'](PHONE, resolveParams(byCall[call])));
    assert.equal(`${err.reason}/${err.detail}`, 'invalid_request/cannot_allow', call);
  }
  assert.equal(fx.calls.approve.length, 0);
  await fx.h['approval.resolve'](PHONE, resolveParams(byCall.c1, { decision: 'deny' }));
  await fx.h['approval.resolve'](PHONE, resolveParams(byCall.c3));
  assert.deepEqual(fx.calls.approve.map((call) => call.ref), [byCall.c3.approval_id]);
  assert.equal(fx.calls.deny.length, 1);
});

test('M1: a file change whose path is cut for the phone is allowable only over the whole exact path', async () => {
  const { projectToolDiff } = require('../../services/remote/remote-diff-projector');
  const fx = setup({ projectToolDiff });
  const longPath = `src/${'d'.repeat(243)}.js`;
  assert.equal(longPath.length, 250);
  const bare = addApproval(fx, { callId: 'c1', toolName: 'edit_file', toolInput: { file_path: longPath, old_string: 'a', new_string: 'b' } });
  delete fx.backend.pendingToolApprovals.get(bare).exactApproval;
  delete fx.backend.pendingToolApprovals.get(bare).exactApprovalSha256;
  const bareWrite = addApproval(fx, { callId: 'c2', toolName: 'write_file', toolInput: { file_path: longPath, content: 'x' } });
  delete fx.backend.pendingToolApprovals.get(bareWrite).exactApproval;
  delete fx.backend.pendingToolApprovals.get(bareWrite).exactApprovalSha256;
  // With exact text the phone is shown the verbatim path, so Allow once is honest; without it the cut diff is all it has.
  addApproval(fx, { callId: 'c3', toolName: 'edit_file', toolInput: { file_path: longPath, old_string: 'a', new_string: 'b' } });
  const byCall = Object.fromEntries(fx.adapter.listPending('s1').approvals.map((row) => [row.call_id, row]));
  for (const call of ['c1', 'c2']) {
    assert.equal(byCall[call].diff.truncated, true, call);
    assert.equal(byCall[call].can_allow, false, call);
    const err = await refusal(fx.h['approval.resolve'](PHONE, resolveParams(byCall[call])));
    assert.equal(`${err.reason}/${err.detail}`, 'invalid_request/cannot_allow', call);
  }
  assert.equal(fx.calls.approve.length, 0);
  assert.equal(byCall.c3.can_allow, true);
  assert.equal(byCall.c3.diff, null);
  assert.equal(byCall.c3.exact.fields.find((field) => field.name === 'file_path').text, longPath);
});

test('R5.2 review: in a chat with Computer Use or the browser on, a phone cannot allow or guide; it can deny', async () => {
  const fx = setup();
  fx.sessions.set('s1', { ...fx.sessions.get('s1'), tool_category_overrides: { computer_use: true } });
  addApproval(fx);
  fx.state.parked = [parkedRow()];
  const pending = fx.adapter.listPending('s1');
  assert.equal(pending.approvals[0].can_allow, false);
  assert.equal(pending.parked[0].can_allow, false);
  const inbox = await fx.h['inbox.list'](PHONE, {});
  assert.ok(inbox.items.every((item) => item.can_allow === false));
  const card = pending.approvals[0];
  for (const extra of [{}, { decision: 'deny_guided', guidance: 'click it instead' }]) {
    const err = await refusal(fx.h['approval.resolve'](PHONE, resolveParams(card, extra)));
    assert.equal(`${err.reason}/${err.detail}`, 'desktop_only/computer_use');
  }
  const parked = { parked_id: 'parked_1', call_id: 'pc1', input_digest: 'b'.repeat(64) };
  const err = await refusal(fx.h['parked.resolve'](PHONE, { ...parked, decision: 'approve_once' }));
  assert.equal(`${err.reason}/${err.detail}`, 'desktop_only/computer_use');
  assert.equal(fx.calls.approve.length + fx.calls.parked.length, 0);
  await fx.h['approval.resolve'](PHONE, resolveParams(card, { decision: 'deny' }));
  await fx.h['parked.resolve'](PHONE, { ...parked, decision: 'deny' });
  assert.equal(fx.calls.deny.length, 1);
  assert.deepEqual(fx.calls.parked, [{ parked_id: 'parked_1', decision: 'deny' }]);
});

test('R5.2 review: another tool is allowed only over a summary or preview that was not cut for the phone', async () => {
  const fx = setup();
  addApproval(fx, { callId: 'c1', toolName: 'web_fetch', toolInput: { url: 'https://a.example' }, summary: 'Fetch a.example' });
  addApproval(fx, { callId: 'c2', toolName: 'web_fetch', toolInput: { url: 'https://b.example' }, summary: `Fetch ${'b'.repeat(400)}` });
  fx.state.parked = [{ ...parkedRow({ toolName: 'web_fetch' }), preview: `Fetch ${'p'.repeat(300)}` }];
  const pending = fx.adapter.listPending('s1');
  const byCall = Object.fromEntries(pending.approvals.map((row) => [row.call_id, row]));
  assert.equal(byCall.c1.can_allow, true);
  assert.equal(byCall.c2.can_allow, false);
  assert.equal(pending.parked[0].can_allow, false);
  const err = await refusal(fx.h['approval.resolve'](PHONE, resolveParams(byCall.c2)));
  assert.equal(`${err.reason}/${err.detail}`, 'invalid_request/cannot_allow');
  const parked = await refusal(fx.h['parked.resolve'](PHONE, { parked_id: 'parked_1', call_id: 'pc1', input_digest: 'b'.repeat(64), decision: 'approve_once' }));
  assert.equal(`${parked.reason}/${parked.detail}`, 'invalid_request/cannot_allow');
  await fx.h['approval.resolve'](PHONE, resolveParams(byCall.c1));
  assert.deepEqual(fx.calls.approve.map((call) => call.ref), [byCall.c1.approval_id]);
});

test('parked: each failure reason maps to its refusal', async () => {
  const cases = [
    ['not_found', 'stale_approval', null],
    ['stale', 'stale_approval', null],
    ['invalid_request', 'invalid_request', null],
    ['capacity', 'not_reachable', 'parked_unavailable'],
    ['unavailable', 'not_reachable', 'parked_unavailable'],
  ];
  for (const [backendReason, reason, detail] of cases) {
    const fx = setup();
    fx.state.parked = [parkedRow()];
    fx.state.parkedAnswer = { ok: false, code: 'X', reason: backendReason };
    const err = await refusal(fx.h['parked.resolve'](PHONE, { parked_id: 'parked_1', call_id: 'pc1', input_digest: 'b'.repeat(64), decision: 'deny' }));
    assert.equal(err.reason, reason, backendReason);
    if (detail) assert.equal(err.detail, detail);
  }
});
