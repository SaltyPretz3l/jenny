'use strict';
// new-test-file: a writing helper's approvals against the real sidecar (row 257 Wave 4). parked-approval-stdio.test.js
// covers an ordinary chat's; here the turn that asks belongs to a helper session.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { ROOT, waitFor, createBackend } = require('../helpers/session-runtime-stdio-fixture');
const { createSubagentControlService } = require('../../services/backend/subagent-control-service');
const { createHelperSessionRetention } = require('../../services/backend/helper-session-retention');

const call = (tool_id, args) => ({ tool_calls: [{ tool_id, arguments: args }] });
const edit = (from, to) => call('edit_file', { file_path: 'fixture.txt', old_string: from, new_string: to });
const DONE = { text: 'Finished.' };
// The replay engine picks its entry from how many user and tool messages the chat holds, so a parent chat with nine
// earlier prompts plays entries 9 and up while its helper, a new session, plays from 0.
const PARENT_PROMPTS = 9;

async function openCase(t, calls) {
  const artifacts = path.join(ROOT, 'artifacts');
  const root = fs.mkdtempSync(path.join(artifacts, 'helper-approval-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile'); const workspace = path.join(root, 'workspace');
  fs.mkdirSync(profile); fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, 'fixture.txt'), 'alpha beta gamma\n');
  const script = path.join(root, 'replay.json');
  fs.writeFileSync(script, JSON.stringify({ version: 1, delay_ms: 0, calls }));
  const prior = process.env.JENNY_REPLAY_SCRIPT;
  process.env.JENNY_REPLAY_SCRIPT = script;
  t.after(() => { if (prior === undefined) delete process.env.JENNY_REPLAY_SCRIPT; else process.env.JENNY_REPLAY_SCRIPT = prior; });
  const seen = []; const logs = [];
  const backend = createBackend(profile, workspace, seen, logs, 'helper');
  Object.assign(backend.featureFlags, { subagent_unified_runtime: true, subagent_background: true, subagent_write_helpers: true });
  backend.chatMessages = { convertReport: async () => ({ ok: true }), notify() {} };
  backend.subagentControl = createSubagentControlService({ backendService: backend, emit: () => {},
    log: (level, event, details) => logs.push({ level, event, details }) });
  await backend.start();
  const sessionId = (await backend.createSession({ title: 'Parent' })).data.id;
  const project = backend.ensureWorkspaceProject(workspace, 'test_fixture');
  assert.equal(backend.projectApplicationService.assignSessionProject({ session_id: sessionId, project_id: project.project.id }).ok, true);
  const env = { backend, seen, logs, workspace, sessionId, projectId: project.project.id, runtime: backend.sessionRuntime,
    text: () => fs.readFileSync(path.join(workspace, 'fixture.txt'), 'utf8'),
    parked: () => backend.listParkedApprovals().parked.filter(row => row.status === 'parked'),
    status: id => backend.sessionRuntime.store.get(id).status,
    results: id => backend.sessionStore.getSession(id).turn_events.filter(row => row.kind === 'tool_result')
      .map(row => [row.payload.tool_name, row.payload.success]) };
  env.nextParked = (not = '') => waitFor(() => env.parked().find(row => row.parked_id !== not), 20_000);
  env.ended = async (id) => {
    await waitFor(() => ['completed', 'failed', 'cancelled'].includes(env.status(id)), 20_000);
    assert.equal(env.status(id), 'completed', JSON.stringify(seen.filter(event => event.type === 'error').map(event => event.message)));
  };
  // What a refused or answered request may leave behind: a stored record, a live card, or a call whose latest row
  // still waits (the attempt that asked keeps its own row; the attempt that got the answer writes the outcome).
  env.assertNoGhosts = (id) => {
    assert.deepEqual(backend.parkedDecisions.list({ statuses: ['parking', 'parked', 'approved', 'closing'] }), []);
    assert.equal(backend.pendingToolApprovals.size, 0);
    const latest = new Map(backend.sessionStore.getSessionMessages(id).filter(message => message.kind === 'tool_use')
      .map(message => [message.tool_call.call_id, message.tool_call.approval_state]));
    assert.deepEqual([...latest].filter(([, state]) => state === 'pending'), []);
  };
  env.run = async (body) => {
    try { await body(env); }
    catch (error) {
      t.diagnostic(JSON.stringify({ work: env.runtime.store.listSummaries({ limit: 10 }).items.map(item => [item.purpose, item.status]),
        logs: logs.filter(row => /parked|approval|helper|child|subagent/.test(row.event)).slice(-12) }).slice(0, 4000));
      throw error;
    } finally { backend.subagentControl.dispose(); await backend.stop(); backend.dispose(); }
  };
  return env;
}

// A helper the owner starts, but whose folder is not confirmed: what a helper Jenny starts looks like.
async function launchUnconfirmed(env, confirmed = false) {
  const { helperWorktrees } = env.backend;
  const { confirmShared } = helperWorktrees;
  if (!confirmed) helperWorktrees.confirmShared = () => false;
  try {
    const answer = await env.backend.subagentControl.launchHelper({ sessionId: env.sessionId, launchId: 'launch_0001',
      task: 'Edit the fixture', title: 'Editor', mode: 'write', confirmedShared: true });
    assert.equal(answer.ok, true, JSON.stringify(answer));
    return answer;
  } finally { helperWorktrees.confirmShared = confirmShared; }
}

test('the first edit of the project folder waits without holding the model; one Allow covers the later edits', { timeout: 90_000 }, async (t) => {
  const env = await openCase(t, [call('read_file', { path: 'fixture.txt' }), edit('alpha', 'first'), edit('beta', 'second'), DONE, DONE, DONE]);
  await env.run(async ({ backend }) => {
    const { helperSessionId, workId } = await launchUnconfirmed(env);
    const row = await env.nextParked();
    assert.deepEqual([row.session_id, row.tool_name, row.trigger], [helperSessionId, 'edit_file', 'away']);
    assert.equal(env.status(workId), 'paused');
    assert.equal(env.runtime.scheduler.active.size, 0, 'the waiting helper holds no turn');
    assert.match(row.helper.reason, /edits the project folder itself \(.+\)\. Allow covers its other file edits/u);
    assert.deepEqual({ ...row.helper, reason: '' }, { parent_session_id: env.sessionId, title: 'Editor', write: 'shared', branch: '', reason: '' });
    assert.deepEqual(backend.subagentControl.listHelpers({ sessionId: env.sessionId }).helpers[0].approval, { parkedId: row.parked_id, tool: 'edit_file' });

    // The one local slot is free: an unrelated chat runs to its end while the request waits.
    const other = (await backend.createSession({ title: 'Unrelated' })).data.id;
    for (let i = 0; i < 4; i += 1) backend.sessionStore.appendMessage(other, { id: `filler_${i}`, role: 'user', kind: 'message', content: 'Hi', timestamp: new Date().toISOString() });
    const sent = await env.runtime.submit({ sessionId: other, prompt: 'Say something' }, { idempotencyKey: 'unrelated' });
    await env.ended(sent.work_id);
    assert.equal(env.parked().length, 1);
    assert.equal(env.text(), 'alpha beta gamma\n');

    assert.equal((await backend.answerParkedApproval({ parked_id: row.parked_id, decision: 'approve' })).ok, true);
    await env.ended(workId);
    assert.equal(env.text(), 'first second gamma\n', 'the second edit asked nobody');
    assert.ok(backend.sessionStore.peekSessionSummary(helperSessionId).helper_write_state.confirmed_at);
    const scopes = backend.sessionStore.getSession(helperSessionId).turn_events.filter(event => event.kind === 'approval_resolved')
      .map(event => event.payload.approval_scope);
    assert.deepEqual(scopes, ['once', 'helper_edits']);
    env.assertNoGhosts(helperSessionId);

    // The checkpoint it waited on does not keep its chat from being deleted, and goes with the helper's record.
    const { checkpointStore } = env.runtime;
    assert.equal(checkpointStore.canPruneWorkRecord(workId), false, 'it left one');
    assert.equal((await backend.deleteSession(env.sessionId, { helperWorktrees: 'ask' })).deleted, true, JSON.stringify(env.logs.slice(-3)));
    await createHelperSessionRetention(backend)();
    assert.equal(env.runtime.store.get(workId), null);
    assert.equal(checkpointStore.canPruneWorkRecord(workId), true);
    assert.equal(checkpointStore.readOnly, false);
  });
});

test('Deny refuses that edit only: the helper asks again, and no card is left behind (the row 186 ghost card)', { timeout: 90_000 }, async (t) => {
  const env = await openCase(t, [call('read_file', { path: 'fixture.txt' }), edit('alpha', 'refused'), edit('beta', 'allowed'), DONE]);
  await env.run(async ({ backend }) => {
    const { helperSessionId, workId } = await launchUnconfirmed(env);
    const first = await env.nextParked();
    const denied = await backend.answerParkedApproval({ parked_id: first.parked_id, decision: 'deny' });
    assert.deepEqual([denied.ok, denied.status], [true, 'denied_guided']);
    const second = await env.nextParked(first.parked_id);
    assert.notEqual(second.call_id, first.call_id);
    assert.equal(env.text(), 'alpha beta gamma\n');
    assert.equal((await backend.answerParkedApproval({ parked_id: second.parked_id, decision: 'approve' })).ok, true);
    await env.ended(workId);
    assert.equal(env.text(), 'alpha allowed gamma\n');
    assert.deepEqual(env.results(helperSessionId).map(([tool]) => tool), ['read_file', 'edit_file', 'edit_file']);
    env.assertNoGhosts(helperSessionId);
  });
});

test('an edit allowed after the file changed runs nothing, and the model\'s retry leaves no ghost card', { timeout: 90_000 }, async (t) => {
  // The app adds a line to the model's transcript after a failed edit, which moves the script on by one.
  const env = await openCase(t, [call('read_file', { path: 'fixture.txt' }), edit('alpha', 'mine'), call('read_file', { path: 'fixture.txt' }),
    { text: 'Not played.' }, edit('owner', 'mine'), DONE]);
  await env.run(async ({ backend }) => {
    const { helperSessionId, workId } = await launchUnconfirmed(env);
    const row = await env.nextParked();
    fs.writeFileSync(path.join(env.workspace, 'fixture.txt'), 'owner alpha beta\n');
    assert.equal((await backend.answerParkedApproval({ parked_id: row.parked_id, decision: 'approve' })).ok, true);
    await env.ended(workId);
    assert.deepEqual(env.results(helperSessionId), [['read_file', true], ['edit_file', false], ['read_file', true], ['edit_file', true]]);
    const refused = backend.sessionStore.getSession(helperSessionId).turn_events.filter(event => event.kind === 'tool_result')[1];
    assert.equal(refused.payload.metadata?.outcome, 'conflict', JSON.stringify(refused.payload).slice(0, 600));
    assert.equal(env.text(), 'mine alpha beta\n');
    env.assertNoGhosts(helperSessionId);
  });
});

test('an allowed request whose stored call was altered does not run', { timeout: 90_000 }, async (t) => {
  const env = await openCase(t, [call('read_file', { path: 'fixture.txt' }), edit('alpha', 'first'), DONE]);
  await env.run(async ({ backend }) => {
    const { workId } = await launchUnconfirmed(env);
    const row = await env.nextParked();
    // The stored digest no longer matches the call the turn asks for again.
    const file = backend.parkedDecisions;
    const findForCall = file.findForCall.bind(file);
    file.findForCall = (key) => { const record = findForCall(key); return record && { ...record, visible_input_sha256: 'f'.repeat(64) }; };
    assert.equal((await backend.answerParkedApproval({ parked_id: row.parked_id, decision: 'approve' })).ok, true);
    const again = await env.nextParked(row.parked_id);
    assert.equal(again.call_id, row.call_id, 'the owner is asked again');
    assert.equal(env.text(), 'alpha beta gamma\n');
    // Deleting the chat while the helper's card waits cancels the helper and leaves no card.
    assert.equal((await backend.deleteSession(env.sessionId, { helperWorktrees: 'ask' })).deleted, true, JSON.stringify(env.logs.slice(-3)));
    assert.equal(env.status(workId), 'cancelled');
    assert.deepEqual(env.parked(), []);
  });
});

test('a helper Jenny starts moves to the background when it asks, and its parent turn finishes', { timeout: 90_000 }, async (t) => {
  const env = await openCase(t, [call('read_file', { path: 'fixture.txt' }), edit('alpha', 'first'), DONE, DONE, DONE, DONE, DONE, DONE, DONE,
    call('delegate', { tasks: [{ prompt: 'Edit the fixture', mode: 'write' }] }), { text: 'It waits for you.' }]);
  await env.run(async ({ backend }) => {
    for (let i = 0; i < PARENT_PROMPTS; i += 1) {
      backend.sessionStore.appendMessage(env.sessionId, { id: `earlier_${i}`, role: 'user', kind: 'message', content: `Earlier ${i}`, timestamp: new Date().toISOString() });
    }
    await backend.setSessionPreferences(env.sessionId, { run_mode: 'auto' });
    const sent = await env.runtime.submit({ sessionId: env.sessionId, prompt: 'Have a helper edit the fixture', approvalMode: 'auto_run' }, { idempotencyKey: 'delegating' });
    const row = await env.nextParked();
    await env.ended(sent.work_id);
    const [helper] = backend.subagentControl.listHelpers({ sessionId: env.sessionId }).helpers;
    assert.equal(helper.write.kind, 'shared');
    assert.equal(row.session_id, helper.helperSessionId);
    const work = env.runtime.store.get(row.work_id);
    assert.equal(work.status, 'paused');
    assert.equal(env.runtime.children.isDetached(work), true);
    assert.equal((await backend.answerParkedApproval({ parked_id: row.parked_id, decision: 'approve' })).ok, true);
    await env.ended(row.work_id);
    assert.equal(env.text(), 'first beta gamma\n');
    env.assertNoGhosts(row.session_id);
  });
});
