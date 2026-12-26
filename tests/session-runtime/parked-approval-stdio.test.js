'use strict';
// new-test-file: parked approvals are a new surface (row 186); the stdio fixture helper is reused
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { ROOT, waitFor, createBackend } = require('../helpers/session-runtime-stdio-fixture');
const { APPLICATION_TURN_SCHEDULED_CHECK } = require('../../services/backend/application-turns');
const { RETENTION_MS } = require('../../services/session-runtime/terminal-retention-contract');
const { projectTurn } = require('../../renderer/chat/renderer-stream-rehydrate');
const { createChatMessagingService } = require('../../services/chat-messaging-wiring');
const { closeReplacedRequests } = require('../../services/backend/parked-approval-service');
const { createSessionMailStore } = require('../../services/backend/session-mail-store');
const { makeSpawnedFrom } = require('../helpers/session-mail-fixtures');

// Row 186 W0: the end-to-end scenario the parked-approval program builds against. A scheduled check asks
// for read_file; nobody answers; the card parks; the app restarts; a later Approve runs the call once.
// The first case pins what exists today (a restorable card and a pause that survives a restart). The
// second is written against the W1/W2 API and is a todo until that API exists.

const FILES = { 'fixture.txt': 'Saved approval result.' };
const CALLS = [
  { tool_calls: [{ tool_id: 'list_dir', arguments: { path: '.' } }] },
  { tool_calls: [{ tool_id: 'read_file', arguments: { path: 'fixture.txt' } }] },
  { text: 'Finished after the approval.' },
];

// Own profile, workspace and replay script per case, made the way decision-stdio's non-shared branch does.
async function openCase(t, calls = CALLS) {
  const artifacts = path.join(ROOT, 'artifacts'); fs.mkdirSync(artifacts, { recursive: true });
  const root = fs.mkdtempSync(path.join(artifacts, 'parked-approval-'));
  const profile = path.join(root, 'profile'); fs.mkdirSync(profile);
  const workspace = path.join(root, 'workspace'); fs.mkdirSync(workspace);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [file, content] of Object.entries(FILES)) fs.writeFileSync(path.join(workspace, file), content);
  const script = path.join(root, 'replay.json');
  fs.writeFileSync(script, JSON.stringify({ version: 1, calls }));
  const prior = process.env.JENNY_REPLAY_SCRIPT;
  process.env.JENNY_REPLAY_SCRIPT = script;
  t.after(() => { if (prior === undefined) delete process.env.JENNY_REPLAY_SCRIPT; else process.env.JENNY_REPLAY_SCRIPT = prior; });
  const env = { profile, workspace, seen: [], logs: [], backend: null };
  env.open = () => { env.backend = createBackend(profile, workspace, env.seen, env.logs, 'approval'); return env.backend; };
  env.restart = async () => {
    await env.backend.stop(); env.backend.dispose();
    await env.open().start();
    return env.backend;
  };
  env.close = async () => { if (env.backend) { await env.backend.stop(); env.backend.dispose(); } };
  return env;
}

// Submit the turn the way a scheduled check does (services/primary-scheduled-check.js), under the authority
// fields wakeAuthority adds for a chat in prompt mode.
async function submitScheduledCheck(env, name, existingSessionId = null, { approvalMode = 'prompt', beforeSubmit = null } = {}) {
  const { backend, workspace } = env;
  let sessionId = existingSessionId;
  if (!sessionId) {
    await backend.start();
    sessionId = (await backend.createSession({ title: 'Parked approval' })).data.id;
    const created = backend.ensureWorkspaceProject(workspace, 'test_fixture');
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(backend.projectApplicationService.assignSessionProject({ session_id: sessionId, project_id: created.project.id }).ok, true);
  }
  if (beforeSubmit) await beforeSubmit(sessionId);
  const sent = await backend.sessionRuntime.submitApplicationTurn({
    sessionId,
    prompt: 'List and read the fixture.',
    visiblePrompt: 'Scheduled check: probe',
    applicationTurn: APPLICATION_TURN_SCHEDULED_CHECK,
    attachments: [],
    preferredModel: '',
    planMode: false,
    approvalMode,
  }, { idempotencyKey: `parked_approval_${name}` });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  return { sessionId, sent };
}

async function waitForCard(backend, workId) {
  return waitFor(() => {
    const work = backend.sessionRuntime.store.get(workId);
    if (work.status !== 'running' && work.status !== 'pending') {
      throw new Error(JSON.stringify({ status: work.status,
        events: backend.sessionStore.getSession(work.session_id).turn_events
          .filter(row => row.kind === 'tool_result').map(row => row.payload) }));
    }
    return [...backend.pendingToolApprovals.entries()][0];
  });
}

const closedRecords = backend => backend.parkedDecisions.list({ statuses: ['parking', 'parked', 'approved', 'closing'] });
const resolutionsFor = (backend, sessionId, callId) => backend.sessionStore.getSession(sessionId).turn_events
  .filter(row => row.kind === 'approval_resolved' && row.tool_call_id === callId)
  .map(row => [row.payload.approval_state, row.payload.approval_scope || '', row.payload.approved]);

function diagnose(t, env) {
  const { backend } = env;
  t.diagnostic(JSON.stringify({ work: backend.sessionRuntime.store.listSummaries({ limit: 10 }),
    errors: env.seen.filter(event => event.type === 'error'),
    pending: [...backend.pendingToolApprovals.keys()],
    parked: env.logs.filter(row => /parked|approval_park/.test(row.event)) }));
}

test('a scheduled-check turn asks with a restorable card and its pause survives a restart', { timeout: 55_000 }, async t => {
  const env = await openCase(t);
  env.open();
  try {
    const { sessionId, sent } = await submitScheduledCheck(env, 'asks');
    const [, waiter] = await waitForCard(env.backend, sent.work_id);
    assert.equal(waiter.requireExactRef, true, 'Python must offer a restorable decision');
    const runtime = env.backend.sessionRuntime;
    const work = runtime.store.get(sent.work_id);
    assert.equal(env.backend.runtimeApplicationService.pause({ work_id: sent.work_id, expected_revision: work.revision }).ok, true);
    await waitFor(() => runtime.store.get(sent.work_id).status !== 'running');
    const paused = runtime.store.get(sent.work_id);
    assert.equal(paused.status, 'paused', JSON.stringify(paused));
    assert.ok(paused.checkpoint_ref);
    const checkpoint = runtime.checkpointStore.read(paused.checkpoint_ref, paused);
    assert.equal(checkpoint.kind, 'before_decision_wait');
    assert.equal(checkpoint.decision.kind, 'approval');
    await env.restart();
    assert.equal(env.backend.sessionRuntime.store.get(sent.work_id).status, 'paused');
    assert.equal(env.backend.pendingToolApprovals.size, 0);
    // The stored tool row is what the card is rebuilt from: no restart or repair sweep may settle it.
    const asked = env.backend.sessionStore.getSessionMessages(sessionId)
      .filter(message => message.kind === 'tool_use' && message.tool_call.tool_name === 'read_file');
    assert.deepEqual(asked.map(message => [message.tool_call.status, message.tool_call.approval_state]),
      [['pending_approval', 'pending']]);
  } catch (error) { diagnose(t, env); throw error; } finally { await env.close(); }
});

// D2 lets up to four requests wait in one chat, so an older one is answered after later turns have run.
// The replay engine picks its call from the history length, so the later turn may or may not ask for itself.
test('an older paused request is still answerable after a later turn in the same chat finished', { timeout: 55_000 }, async t => {
  const done = { text: 'Finished after the approval.' };
  const env = await openCase(t, [CALLS[0], CALLS[1], done, done, done, done, done, done]);
  env.open();
  try {
    const { sessionId, sent } = await submitScheduledCheck(env, 'older');
    const [olderRef] = await waitForCard(env.backend, sent.work_id);
    const runtime = env.backend.sessionRuntime;
    const pending = () => [...env.backend.pendingToolApprovals.keys()];
    assert.equal(env.backend.runtimeApplicationService.pause({ work_id: sent.work_id,
      expected_revision: runtime.store.get(sent.work_id).revision }).ok, true);
    await waitFor(() => runtime.store.get(sent.work_id).status === 'paused');

    const later = await submitScheduledCheck(env, 'later', sessionId);
    const laterDone = () => runtime.store.get(later.sent.work_id).status === 'completed';
    const laterRef = await waitFor(() => pending().find(ref => ref !== olderRef) || (laterDone() && 'none'));
    if (laterRef !== 'none') assert.equal(env.backend.approveToolCall(laterRef), true);
    await waitFor(laterDone);
    assert.equal(runtime.store.get(sent.work_id).status, 'paused');

    assert.equal(env.backend.runtimeApplicationService.resume({ work_id: sent.work_id,
      expected_revision: runtime.store.get(sent.work_id).revision }).ok, true);
    const askedAgain = await waitFor(() => pending().find(ref => ref !== olderRef && ref !== laterRef));
    assert.equal(env.backend.approveToolCall(askedAgain), true);
    await waitFor(() => runtime.store.get(sent.work_id).status === 'completed');
    const turnId = runtime.store.get(sent.work_id).turn_id;
    const results = env.backend.sessionStore.getSession(sessionId).turn_events
      .filter(row => row.kind === 'tool_result' && row.turn_id === turnId);
    assert.deepEqual(results.map(row => [row.payload.tool_name, row.payload.success]),
      [['list_dir', true], ['read_file', true]], JSON.stringify(results));
  } catch (error) { diagnose(t, env); throw error; } finally { await env.close(); }
});

test('a parked approval survives a restart and Approve runs the call once without a second card', { timeout: 55_000 }, async t => {
  const env = await openCase(t);
  env.open();
  try {
    const { sessionId, sent } = await submitScheduledCheck(env, 'parks');
    const [approvalId, waiter] = await waitForCard(env.backend, sent.work_id);
    const parkedResult = await env.backend.parkToolApproval(approvalId, { trigger: 'timeout' });
    assert.equal(parkedResult.ok, true, JSON.stringify(parkedResult));
    const record = parkedResult.parked;
    assert.equal(typeof record.parked_id, 'string');
    assert.equal(record.session_id, sessionId);
    assert.equal(record.work_id, sent.work_id);
    assert.equal(record.call_id, waiter.callId);
    assert.equal(record.tool_name, 'read_file');
    assert.equal(record.status, 'parked');
    assert.equal(record.trigger, 'timeout');
    assert.equal(typeof record.parked_at, 'number');
    assert.equal(typeof record.expires_at, 'number');
    assert.ok(record.parked_at < record.expires_at);

    await waitFor(() => env.backend.sessionRuntime.store.get(sent.work_id).status === 'paused');
    assert.equal(env.backend.pendingToolApprovals.size, 0);
    assert.equal(env.backend.approveToolCall(approvalId), false, 'the live reference is dead');
    const listed = env.backend.listParkedApprovals();
    assert.equal(listed.ok, true);
    assert.deepEqual(listed.parked.map(row => row.parked_id), [record.parked_id]);

    await env.restart();
    const relisted = env.backend.listParkedApprovals();
    assert.deepEqual(relisted.parked.map(row => row.parked_id), [record.parked_id]);
    assert.equal(env.backend.sessionRuntime.store.get(sent.work_id).status, 'paused');

    const seenBefore = env.seen.length;
    const answered = await env.backend.answerParkedApproval({ parked_id: record.parked_id, decision: 'approve' });
    assert.equal(answered.ok, true, JSON.stringify(answered));
    await waitFor(() => env.backend.sessionRuntime.store.get(sent.work_id).status === 'completed');

    assert.deepEqual(env.seen.slice(seenBefore).filter(event => event.type === 'tool_approval_needed'), [],
      'the approved call runs without a second card');
    const results = env.backend.sessionStore.getSession(sessionId).turn_events.filter(row => row.kind === 'tool_result');
    assert.deepEqual(results.map(row => row.payload.tool_name), ['list_dir', 'read_file'], JSON.stringify(results));
    assert.equal(results[1].payload.success, true);
    assert.deepEqual(env.backend.listParkedApprovals().parked, []);
    const again = await env.backend.answerParkedApproval({ parked_id: record.parked_id, decision: 'approve' });
    assert.equal(again.ok, false, 'an answered record cannot be answered twice');
  } catch (error) { diagnose(t, env); throw error; } finally { await env.close(); }
});

// Row 212: a timed-out reply leaves its restart to the last reply still running, which may pause instead of ending.
test('a reply that pauses makes the sidecar restart it was left, once, and is answered on the new process', { timeout: 55_000 }, async t => {
  const env = await openCase(t);
  env.open();
  try {
    const { sent } = await submitScheduledCheck(env, 'owed-restart');
    const [approvalId] = await waitForCard(env.backend, sent.work_id);
    const timedOut = env.backend.sidecarManager.process;
    env.backend._restartWhenIdleProcess = timedOut;
    const { parked } = await env.backend.parkToolApproval(approvalId, { trigger: 'timeout' });
    await waitFor(() => env.backend.sessionRuntime.store.get(sent.work_id).status === 'paused');
    assert.notEqual(env.backend.sidecarManager.process, timedOut);
    const answered = await env.backend.answerParkedApproval({ parked_id: parked.parked_id, decision: 'approve' });
    assert.equal(answered.ok, true, JSON.stringify(answered));
    await waitFor(() => env.backend.sessionRuntime.store.get(sent.work_id).status === 'completed');
    assert.deepEqual(env.logs.filter(row => row.event === 'sidecar.restart_requested').map(row => row.details?.reason ?? row.reason),
      ['chat.timeout']);
  } catch (error) { diagnose(t, env); throw error; } finally { await env.close(); }
});

// Row 248, defect 7: the start-up report repair took a turn that waits for the owner for one the restart ended.
for (const [decision, report] of [
  ['approve', ['completed', 'Finished after the approval.']],
  ['deny', ['cancelled', 'The turn was cancelled before it produced an answer.']],
]) {
  test(`a linked chat that waits across a restart reports once, after the owner's ${decision}`, { timeout: 55_000 }, async t => {
    const env = await openCase(t);
    const open = env.open;
    env.open = () => {
      const backend = open();
      backend.chatMessages = createChatMessagingService({ backendService: backend });
      return backend;
    };
    env.open();
    try {
      await env.backend.start();
      const parent = (await env.backend.createSession({ title: 'Parent' })).data.id;
      const store = env.backend.sessionStore;
      const child = store.createSessionWithId('sess_linked', { title: 'Linked', spawnedFrom: makeSpawnedFrom({
        parent_session_id: parent, parent_session_incarnation: store.getSession(parent).session_incarnation }) }).id;
      const project = env.backend.ensureWorkspaceProject(env.workspace, 'test_fixture').project;
      assert.equal(env.backend.projectApplicationService.assignSessionProject({ session_id: child, project_id: project.id }).ok, true);
      assert.ok(createSessionMailStore(store).mutate(child, ({ mail }) => ({ mail: { ...mail, reporting_enabled: true } })).ok);
      const { sent } = await submitScheduledCheck(env, `linked_${decision}`, child);
      const [approvalId] = await waitForCard(env.backend, sent.work_id);
      const { parked } = await env.backend.parkToolApproval(approvalId, { trigger: 'timeout' });

      await env.restart();
      const mailOf = id => createSessionMailStore(env.backend.sessionStore).read(id).mail;
      const reports = () => mailOf(parent).inbox.map(row => [row.envelope.report.outcome, row.envelope.body]);
      env.backend.chatMessages.reconcileOnStartup();
      assert.deepEqual(reports(), [], 'nothing is reported while the request waits');
      assert.equal(mailOf(child).report_reservations.length, 1);

      const answered = await env.backend.answerParkedApproval({ parked_id: parked.parked_id, decision });
      assert.equal(answered.ok, true, JSON.stringify(answered));
      await waitFor(() => reports().length > 0);
      assert.deepEqual(reports(), [report]);
      assert.equal(mailOf(child).report_reservations.length, 0);
    } catch (error) { diagnose(t, env); throw error; } finally { await env.close(); }
  });
}

// The idle guard's path: it flags the stream and the backend stores the card that is already waiting. Deny
// then ends the paused turn without running anything, and only then records the outcome.
test('a card stored when the owner is away is denied later: the turn ends, the outcome reads denied, nothing runs', { timeout: 55_000 }, async t => {
  const env = await openCase(t);
  env.open();
  try {
    const changed = [];
    env.backend.onParkedApprovalsChanged = ids => changed.push(ids);
    const { sessionId, sent } = await submitScheduledCheck(env, 'denies');
    const [, waiter] = await waitForCard(env.backend, sent.work_id);
    const runtime = env.backend.sessionRuntime;
    assert.equal(env.backend.parkWaitingApprovals(runtime.store.get(sent.work_id).attempt.stream_id, 'away'), 1);
    const [view] = await waitFor(() => { const { parked } = env.backend.listParkedApprovals(); return parked.length ? parked : null; });
    assert.deepEqual([view.trigger, view.call_id, view.origin.application_turn], ['away', waiter.callId, APPLICATION_TURN_SCHEDULED_CHECK]);
    assert.equal(runtime.store.get(sent.work_id).status, 'paused');
    assert.deepEqual(changed, [[sessionId]], 'the window is told once the request waits');

    const seenBefore = env.seen.length;
    const denied = await env.backend.answerParkedApproval({ parked_id: view.parked_id, decision: 'deny' });
    assert.deepEqual(denied, { ok: true, status: 'denied', work_id: sent.work_id });
    const work = runtime.store.get(sent.work_id);
    assert.deepEqual([work.status, work.transition.reason], ['cancelled', 'parked_approval_denied']);
    const asked = env.backend.sessionStore.getSessionMessages(sessionId)
      .filter(message => message.kind === 'tool_use' && message.tool_call.tool_name === 'read_file');
    assert.deepEqual(asked.map(message => [message.tool_call.status, message.tool_call.approval_state]), [['pending_approval', 'pending']],
      'the stored step is left as a stopped paused turn leaves it');
    const events = env.backend.sessionStore.getSession(sessionId).turn_events;
    assert.deepEqual(events.filter(row => row.kind === 'approval_resolved' && row.tool_call_id === waiter.callId)
      .map(row => [row.payload.approval_state, row.payload.approved]), [['denied', false]]);
    assert.deepEqual(events.filter(row => row.kind === 'tool_result').map(row => row.payload.tool_name), ['list_dir']);
    // The saved chat is drawn from these events: the request reads as denied, not as a card still waiting.
    const gap = projectTurn({ turn_id: work.turn_id, events: events.filter(row => row.turn_id === work.turn_id) },
      { deterministicRowId: true }).rows.find(row => row.kind === 'approval_gap');
    assert.deepEqual([gap?.payload.state, gap?.payload.decision], ['resolved', 'denied']);
    assert.deepEqual(env.seen.slice(seenBefore).filter(event => event.type === 'error' || event.type === 'tool_approval_needed'), [],
      'no error and no card reach the chat');
    assert.deepEqual(closedRecords(env.backend), []);
    assert.equal((await env.backend.answerParkedApproval({ parked_id: view.parked_id, decision: 'approve' })).reason, 'not_found');

    // A turn cancelled from its pause used to keep its checkpoint for good (W0, E1). Retention retires it
    // 30 days on, like any other ended turn's.
    const checkpoints = runtime.checkpointStore;
    assert.equal(checkpoints.snapshot().record_count, 1);
    await waitFor(() => env.backend.sessionStore.hasPendingWrites() === false);
    runtime.store.now = () => new Date(Date.parse(work.transition.at) + RETENTION_MS - 1);
    runtime.maintainTerminalDetail();
    assert.equal(checkpoints.snapshot().record_count, 1, 'not before 30 days');
    runtime.store.now = () => new Date(Date.parse(work.transition.at) + RETENTION_MS);
    runtime.maintainTerminalDetail();
    assert.equal(checkpoints.snapshot().record_count, 0, JSON.stringify(env.logs.filter(row => row.event === 'session_runtime.retention_deferred')));
    assert.equal(runtime.store.get(sent.work_id).checkpoint_ref, null);
    assert.equal(env.backend.sessionStore.getSession(sessionId).runtime_continuations.entries.length, 0);
  } catch (error) { diagnose(t, env); throw error; } finally { await env.close(); }
});

// A paused turn can only be cancelled once nothing else runs in its chat, so a Deny given while the chat is
// busy is finished when that other turn ends.
test('a Deny given while another turn runs in the chat is finished when that turn ends', { timeout: 55_000 }, async t => {
  const read = { tool_calls: [{ tool_id: 'read_file', arguments: { path: 'fixture.txt' } }] };
  const env = await openCase(t, [CALLS[0], ...Array.from({ length: 12 }, () => read)]);
  env.open();
  try {
    const { sessionId, sent } = await submitScheduledCheck(env, 'busy');
    const [olderRef, waiter] = await waitForCard(env.backend, sent.work_id);
    const runtime = env.backend.sessionRuntime;
    const stored = await env.backend.parkToolApproval(olderRef, { trigger: 'timeout' });
    assert.equal(stored.ok, true, JSON.stringify(stored));
    const later = await submitScheduledCheck(env, 'busy_later', sessionId);
    await waitFor(() => [...env.backend.pendingToolApprovals.keys()].find(ref => ref !== olderRef));

    const denied = await env.backend.answerParkedApproval({ parked_id: stored.parked.parked_id, decision: 'deny' });
    assert.deepEqual(denied, { ok: true, status: 'closing', work_id: sent.work_id });
    assert.equal(runtime.store.get(sent.work_id).status, 'paused', 'the cancel waits for the chat to go idle');
    assert.deepEqual(env.backend.listParkedApprovals().parked, [], 'an answered request leaves the list at once');

    runtime.cancel(later.sent.work_id, { expectedRevision: runtime.store.get(later.sent.work_id).revision, reason: 'user' });
    await waitFor(() => closedRecords(env.backend).length === 0);
    const work = runtime.store.get(sent.work_id);
    assert.deepEqual([work.status, work.transition.reason], ['cancelled', 'parked_approval_denied']);
    assert.deepEqual(resolutionsFor(env.backend, sessionId, waiter.callId), [['denied', '', false]]);
  } catch (error) { diagnose(t, env); throw error; } finally { await env.close(); }
});

// Live look 2026-12-25: Regenerate cut the waiting turn's messages out of the chat, the checkpoint could no
// longer be proven against them, and neither the sweep nor Discard could ever end the turn.
test('a waiting turn whose message was edited or regenerated is ended, and its request goes with it', { timeout: 55_000 }, async t => {
  const env = await openCase(t);
  env.open();
  try {
    const { sessionId, sent } = await submitScheduledCheck(env, 'replaced');
    const [ref] = await waitForCard(env.backend, sent.work_id);
    const stored = await env.backend.parkToolApproval(ref, { trigger: 'timeout' });
    assert.equal(stored.ok, true, JSON.stringify(stored));
    const runtime = env.backend.sessionRuntime;
    const store = env.backend.sessionStore;
    const asked = store.getSessionMessages(sessionId).find(message => message.role === 'user');
    assert.ok(store.truncateAfterMessage(sessionId, asked.id, { replaceMessageContent: 'Again.', replaceMessageTurnId: 'turn_replacement' }));
    const paused = runtime.store.get(sent.work_id);
    assert.throws(() => runtime.checkpointStore.read(paused.checkpoint_ref, paused), 'nothing can resume from it');

    closeReplacedRequests(env.backend, sessionId);
    assert.deepEqual(env.backend.listParkedApprovals().parked, [], 'it leaves the list at once');
    await waitFor(() => closedRecords(env.backend).length === 0);
    const work = runtime.store.get(sent.work_id);
    assert.deepEqual([work.status, work.transition.reason], ['cancelled', 'parked_approval_changed']);
  } catch (error) { diagnose(t, env); throw error; } finally { await env.close(); }
});

// The owner allows an edit, but the file was changed on disk while the request waited. The stored Allow is
// used for the call that was asked about, and the edit tool itself refuses a file that is no longer the one
// the model read: the file is left as it was found and the turn carries on. This is also the one case here
// that resumes an edit after a read. Until the resume compared the read snapshot at the precision the stored
// copy keeps, it stopped such a turn about three times in four, changed file or not
// (tests/sidecar/runtime/test_chat_continuation_resume.py pins the comparison).
test('an allowed edit whose file changed while it waited is refused by the edit tool; the file is left as found', { timeout: 55_000 }, async t => {
  const env = await openCase(t, [
    { tool_calls: [{ tool_id: 'read_file', arguments: { path: 'fixture.txt' } }] },
    { tool_calls: [{ tool_id: 'edit_file', arguments: { path: 'fixture.txt', old_string: 'Saved', new_string: 'Stored' } }] },
    { text: 'Finished after the approval.' },
  ]);
  env.open();
  try {
    const { sessionId, sent } = await submitScheduledCheck(env, 'changed');
    const [readRef] = await waitForCard(env.backend, sent.work_id);
    assert.equal(env.backend.approveToolCall(readRef), true);
    const [editRef, waiter] = await waitFor(() => [...env.backend.pendingToolApprovals.entries()].find(([ref]) => ref !== readRef));
    assert.equal(waiter.toolName, 'edit_file');
    const stored = await env.backend.parkToolApproval(editRef, { trigger: 'timeout' });
    assert.equal(stored.ok, true, JSON.stringify(stored));
    const target = path.join(env.workspace, 'fixture.txt');
    const changed = 'Saved approval result. And a line added while the request waited.';
    fs.writeFileSync(target, changed);

    const answered = await env.backend.answerParkedApproval({ parked_id: stored.parked.parked_id, decision: 'approve' });
    assert.equal(answered.ok, true, JSON.stringify(answered));
    const runtime = env.backend.sessionRuntime;
    await waitFor(() => !['pending', 'running'].includes(runtime.store.get(sent.work_id).status));
    const work = runtime.store.get(sent.work_id);
    assert.equal(work.status, 'completed', JSON.stringify(env.seen.filter(event => event.type === 'error').map(event => event.message)));
    assert.equal(fs.readFileSync(target, 'utf8'), changed);
    const events = env.backend.sessionStore.getSession(sessionId).turn_events.filter(row => row.turn_id === work.turn_id);
    assert.deepEqual(events.filter(row => row.kind === 'tool_result').map(row => [row.payload.tool_name, row.payload.success]),
      [['read_file', true], ['edit_file', false]]);
    assert.deepEqual(resolutionsFor(env.backend, sessionId, waiter.callId).map(([state, , approved]) => [state, approved]), [['approved', true]]);
    assert.deepEqual(closedRecords(env.backend), []);
  } catch (error) { diagnose(t, env); throw error; } finally { await env.close(); }
});

// W3 audit: the model asks for two tools in one step and only the second needs the owner. The checkpoint's
// pending call is then the first call, not the one on the card.
test('a card on the second call of a batch waits, and Allow runs both calls once', { timeout: 55_000 }, async t => {
  const env = await openCase(t, [
    { tool_calls: [{ tool_id: 'list_dir', arguments: { path: '.' } },
      { tool_id: 'write_file', arguments: { path: 'new.txt', content: 'Written after the wait.' } }] },
    // The replay engine moves on one step per tool result, so two results skip this entry.
    { text: 'Not reached.' },
    { text: 'Finished after the approval.' },
  ]);
  env.open();
  try {
    const { sessionId, sent } = await submitScheduledCheck(env, 'batch');
    const [ref, waiter] = await waitForCard(env.backend, sent.work_id);
    assert.equal(waiter.toolName, 'write_file');
    const stored = await env.backend.parkToolApproval(ref, { trigger: 'timeout' });
    assert.equal(stored.ok, true, JSON.stringify(stored));
    const runtime = env.backend.sessionRuntime;
    const paused = runtime.store.get(sent.work_id);
    const checkpoint = runtime.checkpointStore.read(paused.checkpoint_ref, paused);
    assert.notEqual(checkpoint.pending_call.call_id, waiter.callId, 'the case this test is for');

    const answered = await env.backend.answerParkedApproval({ parked_id: stored.parked.parked_id, decision: 'approve' });
    assert.equal(answered.ok, true, JSON.stringify(answered));
    await waitFor(() => !['pending', 'running'].includes(runtime.store.get(sent.work_id).status));
    const work = runtime.store.get(sent.work_id);
    assert.equal(work.status, 'completed', JSON.stringify(env.seen.filter(event => event.type === 'error').map(event => event.message)));
    assert.equal(env.backend.pendingToolApprovals.size, 0, 'no second card');
    assert.equal(fs.readFileSync(path.join(env.workspace, 'new.txt'), 'utf8'), 'Written after the wait.');
    const events = env.backend.sessionStore.getSession(sessionId).turn_events.filter(row => row.turn_id === work.turn_id);
    assert.deepEqual(events.filter(row => row.kind === 'tool_result').map(row => [row.payload.tool_name, row.payload.success]),
      [['list_dir', true], ['write_file', true]]);
    assert.deepEqual(resolutionsFor(env.backend, sessionId, waiter.callId), [['approved', 'once', true]]);
    assert.deepEqual(closedRecords(env.backend), []);
  } catch (error) { diagnose(t, env); throw error; } finally { await env.close(); }
});

// Lane L1 owner gate (gates sweep 2026-12-08): a card asked in an Auto turn (the idle guard's pause, or the
// streak cap) was saved, but the resumed turn ran as Auto again, so Python found no card to restore and the
// turn ended with decision_approval_changed. A resume from a saved card asks for the rest of the turn.
test('a card asked in an Auto chat waits across a restart, and Allow runs the call', { timeout: 55_000 }, async t => {
  const env = await openCase(t, [
    { tool_calls: [{ tool_id: 'write_file', arguments: { path: 'first.txt', content: 'Auto ran this.' } }] },
    { tool_calls: [{ tool_id: 'write_file', arguments: { path: 'late.txt', content: 'Written after the late Allow.' } }] },
    { text: 'Finished after the approval.' },
  ]);
  env.open();
  try {
    const { sessionId, sent } = await submitScheduledCheck(env, 'auto', null, {
      approvalMode: 'auto_run',
      beforeSubmit: async id => {
        env.backend.configService.updateChatUiSettings({ autoApproveStreakCap: 1 });
        await env.backend.setSessionPreferences(id, { run_mode: 'auto' });
      },
    });
    const [ref, waiter] = await waitForCard(env.backend, sent.work_id);
    assert.equal(waiter.toolName, 'write_file');
    const stored = await env.backend.parkToolApproval(ref, { trigger: 'away' });
    assert.equal(stored.ok, true, JSON.stringify(stored));
    await waitFor(() => env.backend.sessionRuntime.store.get(sent.work_id).status === 'paused');
    await env.restart();

    const answered = await env.backend.answerParkedApproval({ parked_id: stored.parked.parked_id, decision: 'approve' });
    assert.equal(answered.ok, true, JSON.stringify(answered));
    const runtime = env.backend.sessionRuntime;
    await waitFor(() => !['pending', 'running'].includes(runtime.store.get(sent.work_id).status));
    const work = runtime.store.get(sent.work_id);
    assert.equal(work.status, 'completed', JSON.stringify(env.seen.filter(event => event.type === 'error').map(event => event.message)));
    assert.equal(fs.readFileSync(path.join(env.workspace, 'late.txt'), 'utf8'), 'Written after the late Allow.');
    const events = env.backend.sessionStore.getSession(sessionId).turn_events.filter(row => row.turn_id === work.turn_id);
    assert.deepEqual(events.filter(row => row.kind === 'tool_result').map(row => [row.payload.tool_name, row.payload.success]),
      [['write_file', true], ['write_file', true]]);
    assert.deepEqual(resolutionsFor(env.backend, sessionId, waiter.callId), [['approved', 'once', true]]);
  } catch (error) { diagnose(t, env); throw error; } finally { await env.close(); }
});
