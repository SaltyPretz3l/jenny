'use strict';

// new-test-file: row 175 item 6 (D7), F13 (D8) and F18 are new team host operations (server/command-router-redo.js):
// regenerate and edit-and-resend the latest turn, branch and ask a teammate (row 223 C4 retired the handed driver
// seat with the seat itself). Through the real
// router on the team project fixture: P has Alice admin, Carl writer, Rae reader; Q has Bob admin; the owner joined
// neither; Pia is pending.

const assert = require('node:assert/strict');
const test = require('node:test');

const { createRedoHandlers } = require('../../server/command-router-redo');
const { command, createFixture, createSession } = require('../helpers/command-router-fixture');
const { BOUNDED, assertNoNames, reasonOf, setup } = require('./helpers/team-approvals-fixture');
const { buildSessionSnapshot } = require('../../server/session-snapshots');
require('./helpers/no-disk-flush').stubForFile();

const OPS = ['team.project.regenerate', 'team.project.edit_resend', 'team.project.branch', 'team.project.ask'];

// A finished turn in `sessionId`: a prompt by `author` and its answer, nothing running.
function seedTurn(s, sessionId, author, id = 'message_q') {
  const store = s.h.backend.sessionStore;
  assert.ok(store.appendMessage(sessionId, { id, role: 'user', content: 'secret prompt',
    author: { kind: 'member', member_id: s.member(author) } }));
  assert.ok(store.appendMessage(sessionId, { id: `${id}_answer`, role: 'assistant', content: 'secret content' }));
}

// The backend's regenerate, recorded: it starts a turn on the anchor as the real one does.
function stubRegenerate(s) {
  const calls = [];
  calls.members = [];
  s.h.backend.editAndRegenerate = async (payload, options) => {
    calls.push(payload);
    calls.members.push(options?.author?.member_id);
    const streamId = `stream_redo_${calls.length}`;
    const now = new Date().toISOString();
    s.h.backend.sessionStore.setActiveTurn(payload.sessionId, { request_id: streamId, stream_id: streamId,
      user_message_id: payload.editedMessageId, started_at: now, last_event_at: now, status: 'awaiting_assistant' });
    return { sessionId: payload.sessionId, streamId };
  };
  return calls;
}

function spyEvents(s) {
  const events = [];
  const real = s.h.core.events.publish.bind(s.h.core.events);
  s.h.core.events.publish = (type, payload, options) => { events.push({ type, payload, options }); return real(type, payload, options); };
  return events;
}

const endTurn = (s, sessionId) => assert.ok(s.h.backend.sessionStore.clearActiveTurn(sessionId, {
  stream_id: s.h.backend.sessionStore.peekActiveTurn(sessionId)?.stream_id }));
const regen = (s, who, extra = {}) => s.send(who, 'team.project.regenerate',
  { project_id: s.P, session_id: s.sP, message_id: 'message_q', ...extra });

test('prompter regenerates the latest turn: a new turn on the same prompt as the caller, and no driver seat', BOUNDED, async (t) => {
  const s = await setup(t);
  seedTurn(s, s.sP, 'carl');
  const calls = stubRegenerate(s);
  const events = spyEvents(s);
  const answer = await regen(s, 'carl');
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.session_id, s.sP);
  assert.equal(answer.stream_id, 'stream_redo_1');
  assert.equal(typeof answer.revision, 'string');
  assert.equal(calls.length, 1);
  assert.deepEqual([calls[0].sessionId, calls[0].editedMessageId, calls[0].prompt, calls[0].approvalMode],
    [s.sP, 'message_q', 'secret prompt', 'prompt']);
  assert.deepEqual(calls.members, [s.member('carl')], 'the pool leases for the member who asked');
  // Row 223 C4: there is no driver seat to take, and the answer names none.
  assert.equal(s.h.leases, undefined);
  assert.equal(Object.hasOwn(answer, 'control_generation'), false);
  assert.equal(events.some((e) => e.type === 'control_changed'), false);
  assert.ok(events.some((e) => e.type === 'session_changed' && e.payload.reason === 'chat_saved'));
  assertNoNames(JSON.stringify(answer), 'the answer');
  // A turn runs now: a second regenerate waits for it.
  assert.equal(reasonOf(await regen(s, 'carl')), 'session_active');
});

test('D7: a writer who did not ask the latest turn is refused; a project admin may redo anyone\'s', BOUNDED, async (t) => {
  const s = await setup(t);
  seedTurn(s, s.sP, 'alice');
  const calls = stubRegenerate(s);
  assert.equal(reasonOf(await regen(s, 'carl')), 'team_redo_forbidden');
  assert.equal(reasonOf(await s.send('carl', 'team.project.edit_resend', { project_id: s.P, session_id: s.sP,
    message_id: 'message_q', prompt: 'other words' })), 'team_redo_forbidden');
  assert.equal(calls.length, 0);
  seedTurn(s, s.sP2, 'carl');
  const admin = await s.send('alice', 'team.project.regenerate', { project_id: s.P, session_id: s.sP2, message_id: 'message_q' });
  assert.equal(admin.ok, true, JSON.stringify(admin));
  assert.equal(calls.length, 1);
  assert.deepEqual(calls.members, [s.member('alice')], "an admin's redo is the admin's turn");
  // An edit stays with its author: the admin's words would sit under Carl's name.
  seedTurn(s, s.sP2, 'carl', 'message_q2');
  assert.equal(reasonOf(await s.send('alice', 'team.project.edit_resend', { project_id: s.P, session_id: s.sP2,
    message_id: 'message_q2', prompt: 'admin words' })), 'team_redo_forbidden');
  assert.equal(calls.length, 1);
});

test('D6: regenerate and edit_resend carry original stored attachments; missing attachments fail closed', BOUNDED, async (t) => {
  const fs = require('node:fs');
  const s = await setup(t);
  const store = s.h.backend.sessionStore;
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const imgUp = s.h.core.assets.upload({ deviceId: s.device('carl'), bytes: png, displayName: 'shot.png', mimeType: 'image/png' });
  const txtUp = s.h.core.assets.upload({ deviceId: s.device('carl'), bytes: Buffer.from('note body', 'utf8'), displayName: 'note.txt', mimeType: 'text/plain' });
  const initial = await s.h.core.assets.resolveAttachments([imgUp.attachment.id, txtUp.attachment.id],
    { deviceId: s.device('carl'), sessionId: s.sP });
  assert.equal(initial.ok, true);
  assert.ok(store.appendMessage(s.sP, { id: 'message_q', role: 'user', content: 'see the files',
    attachments: initial.attachments, author: { kind: 'member', member_id: s.member('carl') } }));
  assert.ok(store.appendMessage(s.sP, { id: 'message_q_answer', role: 'assistant', content: 'old answer' }));
  const calls = stubRegenerate(s);
  assert.equal(store.getSession(s.sP).messages.find((m) => m.id === 'message_q').attachments?.length, 2);

  // Author regenerates: hydrated image + text attachments ride through to editAndRegenerate.
  const redone = await regen(s, 'carl');
  assert.equal(redone.ok, true, JSON.stringify(redone));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].attachments?.length, 2);
  assert.equal(calls[0].attachments[0].kind, 'image');
  assert.equal(calls[0].attachments[0].id, imgUp.attachment.id);
  assert.equal(calls[0].attachments[1].kind, 'text');
  assert.equal(calls[0].attachments[1].id, txtUp.attachment.id);
  assert.equal(calls[0].attachments[1].text, 'note body');
  endTurn(s, s.sP);

  // Project admin regenerates another member's prompt with attachments.
  const byAdmin = await regen(s, 'alice');
  assert.equal(byAdmin.ok, true, JSON.stringify(byAdmin));
  assert.equal(calls.length, 2);
  assert.equal(calls[1].attachments?.length, 2);
  endTurn(s, s.sP);

  // Author edits and resends: new prompt text + original attachments.
  const edited = await s.send('carl', 'team.project.edit_resend', { project_id: s.P, session_id: s.sP,
    message_id: 'message_q', prompt: 'updated ask with same files' });
  assert.equal(edited.ok, true, JSON.stringify(edited));
  assert.equal(calls.length, 3);
  assert.equal(calls[2].prompt, 'updated ask with same files');
  assert.equal(calls[2].attachments?.length, 2);
  assert.equal(calls[2].attachments[1].text, 'note body');
  endTurn(s, s.sP);

  // Missing attachment file on disk fails closed with team_redo_attachments and starts no turn.
  const storedImage = store.getSession(s.sP).messages.find((m) => m.id === 'message_q').attachments[0];
  fs.unlinkSync(storedImage.assetPath);
  // Unauthorized writer is refused before attachment reads (no disk oracle).
  assert.equal(reasonOf(await s.send('alice', 'team.project.edit_resend', { project_id: s.P, session_id: s.sP,
    message_id: 'message_q', prompt: 'unauthorized' })), 'team_redo_forbidden');
  assert.equal(reasonOf(await regen(s, 'carl')), 'team_redo_attachments');
  assert.equal(reasonOf(await s.send('carl', 'team.project.edit_resend', { project_id: s.P, session_id: s.sP,
    message_id: 'message_q', prompt: 'should not drop files' })), 'team_redo_attachments');
  assert.equal(calls.length, 3, 'never drops attachments silently');
});

test('D6: revocation during async attachment resolution refuses cleanly without starting a turn', async () => {
  let release;
  let revoked = false;
  let started = 0;
  const anchor = { id: 'message_q', role: 'user', content: 'prompt', author: { kind: 'member', member_id: 'member_carl' },
    attachments: [{ id: 'att_1', kind: 'text', displayName: 'a.txt', sizeBytes: 4 }] };
  const handlers = createRedoHandlers({
    backend: {
      sessionStore: { peekSessionMessages: () => [anchor] },
      pendingToolApprovals: new Map(), pendingUserQuestions: new Map(),
      editAndRegenerate: async () => { started += 1; return { sessionId: 'session_1', streamId: 'stream_1' }; },
    },
    conversationGate: { gate: (cmd) => (revoked ? { ok: false, error: { code: 'CMP-HOST-0002', reason: 'member_revoked', request_id: cmd.request_id } } : null) },
    allows: () => true, receipts: { lookup: () => ({ found: false }) },
    runReceipt: (_c, _ctx, fn) => fn(), queue: { run: (_id, fn) => fn() },
    teamCommands: {}, trustedAuthor: () => ({ member_id: 'member_carl' }),
    publish() {}, bumpRevision: () => 'rev_1', chatOptions: () => ({ approvalMode: 'prompt' }),
    sessionBusy: () => false, canAdmit: () => true,
    resolveStoredAttachments: () => new Promise((resolve) => {
      release = () => resolve({ ok: true, attachments: [{ ...anchor.attachments[0], text: 'body' }] });
    }),
  });
  const pending = handlers.dispatch({ operation: 'team.project.regenerate', request_id: 'req_1',
    params: { project_id: 'project_1', session_id: 'session_1', message_id: 'message_q' } }, { deviceId: 'dev_1' });
  await new Promise((resolve) => setImmediate(resolve));
  revoked = true;
  release();
  assert.equal(reasonOf(await pending), 'member_revoked');
  assert.equal(started, 0);
});

test('edit and resend replaces the latest prompt; an older message or a running turn refuses', BOUNDED, async (t) => {
  const s = await setup(t);
  seedTurn(s, s.sP, 'carl', 'message_old');
  seedTurn(s, s.sP, 'carl');
  const calls = stubRegenerate(s);
  const edit = (who, messageId, prompt = 'new secret prompt') => s.send(who, 'team.project.edit_resend',
    { project_id: s.P, session_id: s.sP, message_id: messageId, prompt });
  assert.equal(reasonOf(await edit('carl', 'message_old')), 'team_turn_not_latest');
  assert.equal(reasonOf(await regen(s, 'carl', { message_id: 'message_missing' })), 'team_turn_not_latest');
  // A waiting approval or question is a turn that waits, and so is a running one.
  s.h.backend.pendingToolApprovals.set('approval_x', { approvalId: 'approval_x', sessionId: s.sP, streamId: 'stream_x' });
  assert.equal(reasonOf(await edit('carl', 'message_q')), 'session_active');
  s.h.backend.pendingToolApprovals.clear();
  s.h.backend.pendingUserQuestions.set('question_x', { questionRef: 'question_x', sessionId: s.sP, streamId: 'stream_x' });
  assert.equal(reasonOf(await edit('carl', 'message_q')), 'session_active');
  s.h.backend.pendingUserQuestions.clear();
  const now = new Date().toISOString();
  s.h.backend.sessionStore.setActiveTurn(s.sP, { request_id: 'stream_x', stream_id: 'stream_x', user_message_id: 'message_q',
    started_at: now, last_event_at: now, status: 'awaiting_assistant' });
  assert.equal(reasonOf(await edit('carl', 'message_q')), 'session_active');
  endTurn(s, s.sP);
  assert.equal(calls.length, 0);
  const answer = await edit('carl', 'message_q');
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual(calls.members, [s.member('carl')]);
  assert.deepEqual([calls[0].editedMessageId, calls[0].prompt, calls[0].visiblePrompt],
    ['message_q', 'new secret prompt', 'new secret prompt']);
});

test('branch copies the conversation up to a message into a new conversation of the same project', BOUNDED, async (t) => {
  const s = await setup(t);
  seedTurn(s, s.sP, 'alice', 'message_first');
  seedTurn(s, s.sP, 'alice');
  // The source's limits go with the branch: write switched off and Plan mode on.
  // (updateSession refuses the team fields: only their own seam writes them.)
  s.h.backend.sessionStore._updateSessionRecord(s.sP, { team_tool_switches: { read: true, write: false }, plan_mode: true });
  const answer = await s.send('carl', 'team.project.branch', { project_id: s.P, session_id: s.sP, message_id: 'message_first_answer' });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  const kept = s.h.backend.sessionStore.getSession(answer.session_id);
  assert.deepEqual([kept.team_tool_switches, kept.plan_mode], [{ read: true, write: false }, true], 'the branch keeps its limits');
  assert.deepEqual(Object.keys(answer).sort(), ['ok', 'revision', 'session_id']);
  const branch = s.h.backend.sessionStore.getSession(answer.session_id);
  assert.equal(branch.project_id, s.P);
  assert.equal(branch.title, 'Branch of Secret Title');
  assert.deepEqual(branch.messages.map((m) => m.client_message_id), ['message_first', 'message_first_answer']);
  for (const who of ['alice', 'rae']) {
    const listed = await s.send(who, 'sessions.list', {});
    assert.ok(listed.sessions.some((row) => row.session_id === answer.session_id), `${who} sees the branch`);
  }
  assert.equal(reasonOf(await s.send('bob', 'sessions.snapshot', {}, { session_id: answer.session_id })), 'team_not_found');
  assert.equal(reasonOf(await s.send('carl', 'team.project.branch', { project_id: s.P, session_id: s.sP,
    message_id: 'message_missing' })), 'team_branch_refused');
});

test('ask a teammate: one event to the asked member only, a project member, at most 6 a minute per asker', BOUNDED, async (t) => {
  const s = await setup(t);
  const events = spyEvents(s);
  const ask = (who, memberId, extra = {}) => s.send(who, 'team.project.ask',
    { project_id: s.P, session_id: s.sP, member_id: memberId, ...extra });
  const answer = await ask('carl', s.member('rae'));
  assert.equal(answer.ok, true, JSON.stringify(answer));
  const asked = events.filter((e) => e.type === 'teammate_asked');
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0].payload, { session_id: s.sP, project_id: s.P, asker_member_id: s.member('carl'),
    asked_member_id: s.member('rae') });
  assert.deepEqual([...asked[0].options.audience], [s.member('rae')]);
  assert.equal(asked[0].options.bucket, `project:${s.P}`);
  assert.equal(reasonOf(await ask('carl', s.member('bob'))), 'team_member_unavailable');
  assert.equal(reasonOf(await ask('carl', s.member('pia'))), 'team_member_unavailable');
  assert.equal(reasonOf(await ask('carl', s.member('carl'))), 'team_member_unavailable');
  assert.equal(reasonOf(await ask('carl', s.member('alice'), { approval_id: 'approval_missing' })), 'decision_stale');
  const approval = s.openApproval(s.sP);
  const withApproval = await ask('alice', s.member('carl'), { approval_id: approval.approvalId });
  assert.equal(withApproval.ok, true, JSON.stringify(withApproval));
  assert.equal(events.filter((e) => e.type === 'teammate_asked').at(-1).payload.approval_id, approval.approvalId);
  // Carl has used 5 tokens (refusals included); one more passes, the next is refused.
  assert.equal((await ask('carl', s.member('alice'))).ok, true);
  assert.equal(reasonOf(await ask('carl', s.member('alice'))), 'team_rate_limit');
  assertNoNames(JSON.stringify(events.filter((e) => e.type === 'teammate_asked').map((e) => e.payload)), 'the event');
});

test('who may: owner outside, reader, pending, another project and a conversation of another project are refused', BOUNDED, async (t) => {
  const s = await setup(t);
  seedTurn(s, s.sP, 'carl');
  stubRegenerate(s);
  const R = (await s.h.ok(s.send('alice', 'team.project.create', { name: 'Third' }))).project_id;
  const sR = (await s.h.ok(s.send('alice', 'sessions.create', { title: 'Secret Title', project_id: R }))).session.session_id;
  const paramsOf = (operation, sessionId = s.sP, projectId = s.P) => ({ project_id: projectId, session_id: sessionId,
    ...(operation === 'team.project.ask' ? { member_id: s.member('carl') }
      : { message_id: 'message_q' }), ...(operation === 'team.project.edit_resend' ? { prompt: 'x' } : {}) });
  for (const operation of OPS) {
    for (const [who, expected] of [['owner', 'team_not_found'], ['rae', 'role_forbidden'], ['pia', 'member_pending'],
      ['bob', 'team_not_found']]) {
      assert.equal(reasonOf(await s.send(who, operation, paramsOf(operation))), expected, `${operation} ${who}`);
    }
    // Alice writes both projects: a conversation of R named under P reads as not existing.
    assert.equal(reasonOf(await s.send('alice', operation, paramsOf(operation, sR))), 'team_not_found', operation);
  }
  assert.equal(s.h.backend.sessionStore.getSession(sR).project_id, R);
  const revoked = await s.h.store.revokeMember({ actorMemberId: s.member('owner'), memberId: s.member('carl') });
  assert.equal(revoked.ok, true);
  const auth = s.h.clients.register(s.device('carl'));
  for (const operation of OPS) {
    const answer = await s.h.core.router.dispatch({ api_version: 1, operation, request_id: `request_revoked_${operation.length}`,
      client_id: auth.client_id, boot_epoch: s.h.core.bootEpoch, params: paramsOf(operation) },
    { deviceId: s.device('carl'), clientToken: auth.client_token, isAuthenticated: () => true,
      actor: { member_id: s.member('carl'), device_id: s.device('carl') } });
    assert.equal(reasonOf(answer), 'member_revoked', operation);
  }
});

test('the single-owner host has none of the four operations; no host has the handed seat', BOUNDED, async (t) => {
  const fx = createFixture();
  t.after(() => fx.close());
  const sessionId = await createSession(fx);
  for (const operation of OPS) {
    const params = { project_id: 'project_alpha', session_id: sessionId,
      ...(operation === 'team.project.ask' ? { member_id: 'member_x' }
        : { message_id: 'message_1' }), ...(operation === 'team.project.edit_resend' ? { prompt: 'x' } : {}) };
    const answer = await fx.router.dispatch(command(fx.a, operation, params), fx.contextA);
    assert.equal(reasonOf(answer), 'team_not_found', operation);
  }
  const snapshot = await fx.router.dispatch(command(fx.a, 'sessions.snapshot', {}, { session_id: sessionId }), fx.contextA);
  assert.equal(Object.hasOwn(snapshot.snapshot, 'viewers'), false);
  const handed = await fx.router.dispatch(command(fx.a, 'team.project.hand_driver', { project_id: 'project_alpha',
    session_id: sessionId, member_id: 'member_x' }), fx.contextA);
  assert.equal(reasonOf(handed), 'invalid_command_envelope', 'row 223 C4: an unknown operation');
});

// H3: the branch's gate runs again inside the conversation's queue.
const turns = async (count) => { for (let i = 0; i < count; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

test('H3: a branch queued behind a redo is checked again: its member revoked meanwhile forks nothing', BOUNDED, async (t) => {
  const s = await setup(t);
  seedTurn(s, s.sP, 'alice');
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let entered = false;
  s.h.backend.editAndRegenerate = async (payload) => {
    entered = true;
    await held;
    return { sessionId: payload.sessionId, streamId: 'stream_redo_held' };
  };
  const regenerating = s.send('alice', 'team.project.regenerate', { project_id: s.P, session_id: s.sP, message_id: 'message_q' });
  for (let i = 0; i < 50 && !entered; i += 1) await turns(1);
  assert.equal(entered, true, 'the redo holds the conversation queue');
  const before = s.h.backend.sessionStore.getSessionIds().length;
  const branching = s.send('carl', 'team.project.branch', { project_id: s.P, session_id: s.sP, message_id: 'message_q_answer' });
  await turns(20);
  assert.equal((await s.h.store.revokeMember({ actorMemberId: s.member('owner'), memberId: s.member('carl') })).ok, true);
  release();
  assert.equal((await regenerating).ok, true);
  assert.equal(reasonOf(await branching), 'member_revoked');
  assert.equal(s.h.backend.sessionStore.getSessionIds().length, before, 'nothing was forked');
});

test('a redo the model has no free place for says so: another chat holds it; any other start failure keeps its word', BOUNDED, async (t) => {
  const s = await setup(t);
  seedTurn(s, s.sP, 'carl');
  // What runtime startImmediate throws (session-runtime/service.js immediateBusy).
  const failWith = (reason) => {
    s.h.backend.editAndRegenerate = async () => { throw Object.assign(new Error('busy'), { code: 'session_busy', reason }); };
  };
  for (const reason of ['lane_capacity', 'downstream_capacity']) {
    failWith(reason);
    assert.equal(reasonOf(await regen(s, 'carl')), 'team_redo_model_busy', reason);
  }
  failWith('admission_unavailable');
  assert.equal(reasonOf(await regen(s, 'carl')), 'runtime_submission_refused');
});

// ---- Row 223 Phase 5: the ask's note and the reviewer tag (command-router-redo.js) -------------------------------

// The ask handler on stubs: `roles` answers projectRoleOf, `review` is the port (null: none), `live` the waiting approval ids.
function askHarness({ roles = { member_asked: 'writer' }, review = null, live = ['approval_1'] } = {}) {
  const published = [];
  const waiting = new Map(live.map((id) => [id, { sessionId: 'session_1' }]));
  waiting.set('approval_other', { sessionId: 'session_other' });
  const handlers = createRedoHandlers({ backend: { pendingToolApprovals: waiting }, conversationGate: { gate: () => null },
    allows: () => true, receipts: null, runReceipt: null, queue: null,
    teamCommands: { projectRoleOf: (memberId) => roles[memberId] ?? null },
    trustedAuthor: () => ({ member_id: 'member_asker' }), publish: (type, payload, options) => published.push({ type, payload, options }),
    bumpRevision: () => 'rev_1', chatOptions: () => ({}), sessionBusy: () => false, canAdmit: () => true,
    approvals: review ? { review } : null });
  const ask = (extra = {}) => handlers.dispatch({ operation: 'team.project.ask', request_id: 'request_1',
    params: { project_id: 'project_1', session_id: 'session_1', member_id: 'member_asked', ...extra } }, { deviceId: 'device_1' });
  return { published, ask };
}

const reviewSpy = ({ parked = [], tagParkedAnswer = true } = {}) => {
  const calls = { tag: [], tagParked: [], isParked: [] };
  return { calls, port: { isParked: (approvalId, sessionId) => { calls.isParked.push([approvalId, sessionId]); return parked.includes(approvalId); },
    tag: (args) => { calls.tag.push(args); }, tagParked: (args) => { calls.tagParked.push(args); return tagParkedAnswer; } } };
};

test('an ask\'s note is one line of at most 200 code points; it rides on the event and nowhere else', async () => {
  const separator = `one${String.fromCharCode(0x2028)}two`;
  for (const [name, note] of [['201 characters', 'x'.repeat(201)], ['201 astral code points', '\u{1F642}'.repeat(201)],
    ['a line break', 'one\ntwo'], ['a carriage return', 'one\rtwo'], ['a tab', 'one\ttwo'], ['a separator', separator],
    ['a lone surrogate', 'one\uD800'], ['not text', 7]]) {
    const h = askHarness();
    assert.equal(reasonOf(await h.ask({ note })), 'invalid_command_parameters', name);
    assert.deepEqual(h.published, [], `${name}: nothing published`);
  }
  for (const note of ['x'.repeat(200), '\u{1F642}'.repeat(200), 'Can you look at the second file?']) {
    const h = askHarness();
    assert.equal((await h.ask({ note })).ok, true, note.slice(0, 20));
    assert.deepEqual(h.published.map((entry) => entry.type), ['teammate_asked']);
    assert.equal(h.published[0].payload.note, note);
    assert.equal(Object.hasOwn(h.published[0].payload, 'tagged'), false);
  }
  const empty = askHarness();
  assert.equal((await empty.ask({ note: '' })).ok, true);
  assert.equal(Object.hasOwn(empty.published[0].payload, 'note'), false, 'an empty note adds nothing');
});

test('tagging an approval needs its id, a reviewer who may answer it, and the review wiring', async () => {
  const spy = reviewSpy();
  const noId = askHarness({ review: spy.port });
  assert.equal(reasonOf(await noId.ask({ tag_approval: true })), 'invalid_command_parameters');
  assert.deepEqual(noId.published, []);
  for (const role of ['reader', 'viewer']) {
    const h = askHarness({ review: spy.port, roles: { member_asked: role } });
    assert.equal(reasonOf(await h.ask({ approval_id: 'approval_1', tag_approval: true })), 'team_reviewer_unavailable', role);
    assert.deepEqual(h.published, [], `${role}: no tag, no event`);
  }
  const none = askHarness({ review: null });
  assert.equal(reasonOf(await none.ask({ approval_id: 'approval_1', tag_approval: true })), 'team_reviewer_unavailable', 'no review port');
  assert.deepEqual([spy.calls.tag, spy.calls.tagParked], [[], []]);
  // Asking a reader without a tag stays an ordinary ask.
  const plain = askHarness({ review: spy.port, roles: { member_asked: 'reader' } });
  assert.equal((await plain.ask({ approval_id: 'approval_1' })).ok, true);
  assert.equal(Object.hasOwn(plain.published[0].payload, 'tagged'), false);
  assert.deepEqual([spy.calls.tag, spy.calls.tagParked], [[], []]);
});

test('tagging a live approval names the reviewer, announces a review change, then the ask with note and tagged', async () => {
  for (const role of ['writer', 'admin']) {
    const spy = reviewSpy();
    const h = askHarness({ review: spy.port, roles: { member_asked: role } });
    assert.deepEqual(await h.ask({ approval_id: 'approval_1', tag_approval: true, note: 'Please check the path' }), { ok: true });
    assert.deepEqual(spy.calls.tag, [{ approvalId: 'approval_1', sessionId: 'session_1', memberId: 'member_asked', by: 'member_asker',
      note: 'Please check the path' }]);
    assert.deepEqual(spy.calls.tagParked, []);
    assert.deepEqual(h.published.map((entry) => entry.type), ['session_changed', 'teammate_asked'], role);
    assert.deepEqual(h.published[0].payload, { session_id: 'session_1', reason: 'review' });
    assert.deepEqual(h.published[1].payload, { session_id: 'session_1', project_id: 'project_1', asker_member_id: 'member_asker',
      asked_member_id: 'member_asked', approval_id: 'approval_1', note: 'Please check the path', tagged: true });
    assert.deepEqual([...h.published[1].options.audience], ['member_asked']);
    assert.equal(h.published[1].options.bucket, 'project:project_1');
  }
  const noNote = reviewSpy();
  const bare = askHarness({ review: noNote.port });
  assert.equal((await bare.ask({ approval_id: 'approval_1', tag_approval: true })).ok, true);
  assert.equal(noNote.calls.tag[0].note, '', 'no note tags with an empty one');
});

test('tagging a parked approval goes to the parked coordinator; one it does not know is stale', async () => {
  const spy = reviewSpy({ parked: ['approval_parked'] });
  const h = askHarness({ review: spy.port, live: [] });
  assert.deepEqual(await h.ask({ approval_id: 'approval_parked', tag_approval: true, note: 'Back from lunch?' }), { ok: true });
  assert.deepEqual(spy.calls.isParked, [['approval_parked', 'session_1']]);
  assert.deepEqual(spy.calls.tag, [], 'not the live port');
  assert.equal(spy.calls.tagParked.length, 1);
  const [{ approvalId, sessionId, reviewer }] = spy.calls.tagParked;
  assert.deepEqual([approvalId, sessionId], ['approval_parked', 'session_1']);
  assert.deepEqual({ ...reviewer, at: typeof reviewer.at }, { member_id: 'member_asked', by: 'member_asker', at: 'string', note: 'Back from lunch?' });
  assert.equal(Number.isNaN(Date.parse(reviewer.at)), false);
  assert.deepEqual(h.published.map((entry) => entry.type), ['teammate_asked'], 'the parked record tells its own change');
  assert.equal(h.published[0].payload.tagged, true);
  // The coordinator no longer holds it: stale, with no event.
  const gone = reviewSpy({ parked: ['approval_parked'], tagParkedAnswer: false });
  const lost = askHarness({ review: gone.port, live: [] });
  assert.equal(reasonOf(await lost.ask({ approval_id: 'approval_parked', tag_approval: true })), 'decision_stale');
  assert.deepEqual(lost.published, []);
  // Neither live nor parked, or live in another conversation: stale, with and without a tag.
  for (const approvalId of ['approval_missing', 'approval_other']) {
    const h2 = askHarness({ review: reviewSpy().port });
    assert.equal(reasonOf(await h2.ask({ approval_id: approvalId })), 'decision_stale', approvalId);
    assert.equal(reasonOf(await h2.ask({ approval_id: approvalId, tag_approval: true })), 'decision_stale', approvalId);
    assert.deepEqual(h2.published, []);
  }
  const noReview = askHarness();
  assert.equal(reasonOf(await noReview.ask({ approval_id: 'approval_missing' })), 'decision_stale', 'without the port nothing is parked');
});

test('through the real team router: the note rides on the event; a tag needs the approval id, a writer and the review wiring', BOUNDED, async (t) => {
  const s = await setup(t);
  const events = spyEvents(s);
  const ask = (who, memberId, extra = {}) => s.send(who, 'team.project.ask', { project_id: s.P, session_id: s.sP, member_id: memberId, ...extra });
  assert.equal((await ask('carl', s.member('alice'), { note: 'Can you look at this?' })).ok, true);
  const asked = events.filter((e) => e.type === 'teammate_asked');
  assert.equal(asked[0].payload.note, 'Can you look at this?');
  assert.equal(Object.hasOwn(asked[0].payload, 'tagged'), false);
  assert.equal(reasonOf(await ask('carl', s.member('alice'), { note: 'one\ntwo' })), 'invalid_command_parameters');
  assert.equal(reasonOf(await ask('carl', s.member('alice'), { note: 'x'.repeat(401) })), 'invalid_command_parameters');
  assert.equal(reasonOf(await ask('carl', s.member('alice'), { tag_approval: true })), 'invalid_command_parameters');
  const approval = s.openApproval(s.sP);
  assert.equal(reasonOf(await ask('carl', s.member('rae'), { approval_id: approval.approvalId, tag_approval: true })), 'team_reviewer_unavailable',
    'a reader cannot be asked to review');
  assert.equal(reasonOf(await ask('carl', s.member('alice'), { approval_id: approval.approvalId, tag_approval: true })), 'team_reviewer_unavailable',
    'a host without the review wiring tags nothing');
  assert.equal(events.filter((e) => e.type === 'teammate_asked').length, 1, 'no refusal published an event');
  assert.equal(events.some((e) => e.type === 'session_changed' && e.payload.reason === 'review'), false);
});

test('only an edit that changed the words marks the prompt, the mark reaches the snapshot and a regenerate keeps it', BOUNDED, async (t) => {
  const s = await setup(t);
  seedTurn(s, s.sP, 'carl');
  stubRegenerate(s);
  const prompt = () => buildSessionSnapshot({ backend: s.h.backend, sessionId: s.sP }).messages.find((m) => m.id === 'message_q');
  const redo = async (operation, extra = {}) => {
    const answer = await s.send('carl', operation, { project_id: s.P, session_id: s.sP, message_id: 'message_q', ...extra });
    assert.equal(answer.ok, true, JSON.stringify(answer));
    endTurn(s, s.sP);
  };
  await redo('team.project.regenerate');
  await redo('team.project.edit_resend', { prompt: 'secret prompt' });
  assert.equal(Object.hasOwn(prompt(), 'prompt_edited_at'), false);
  await redo('team.project.edit_resend', { prompt: 'new words' });
  const at = prompt().prompt_edited_at;
  assert.ok(Number.isFinite(Date.parse(at)), String(at));
  await redo('team.project.regenerate');
  assert.equal(prompt().prompt_edited_at, at);
});
