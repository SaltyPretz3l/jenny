'use strict';
// new-test-file: row 257 Wave 3, a new surface (subagentControl.previewResume / resumeHelper and the continuation
// identity); subagent-owner-launch.test.js covers 2G's launch and is near its own size.

const assert = require('node:assert/strict');
const test = require('node:test');
const { waitFor } = require('./helpers/session-runtime-chat-adapter-harness');
const { idleChat, inference, launchArgs, launchRunning, reply, startOf, tick } = require('./helpers/subagent-idle-chat');
const { createSubagentControlService } = require('../services/backend/subagent-control-service');
const { settleInterruptedHelpers, stopReasonOf } = require('../services/session-runtime/helper-root');
const continuation = require('../services/session-runtime/helper-continuation');
const { normalizeHelperMeta } = require('../services/backend/session-type');
const { guidanceCount } = require('../services/backend/subagent-helper-mail');
const { fixture } = require('./helpers/session-runtime-children-fixture');
const { initializeSessionRuntimeComposition } = require('../services/session-runtime/composition');
const { applyRuntimeChildSendFields } = require('../services/session-runtime/child-capabilities');

// The owner's chat with Wave 3's switches on (the harness flags start from nothing).
async function chat(t, options) {
  const h = await idleChat(t, options);
  Object.assign(h.service.featureFlags, { subagent_resume: true, subagent_model_resume: true });
  return h;
}
const resumeArgs = (h, helperSessionId, patch = {}) => ({ sessionId: h.sessionId, helperSessionId, resumeId: 'resume_0001',
  text: 'Now list the tests too.', mode: 'auto', ...patch });

// A launched helper that answered and completed.
async function finishedHelper(h, { answer: text = 'There are three modules: a, b, c.', status = 'completed', patch = {} } = {}) {
  const launched = await launchRunning(h, patch);
  reply(h, launched.work, text);
  launched.entry.complete(status);
  await waitFor(() => h.runtime.store.get(launched.work.work_id).status !== 'running'
    && ['completed', 'failed', 'cancelled'].includes(h.runtime.store.get(launched.work.work_id).status), () => JSON.stringify(h.logs.slice(-4)));
  return launched;
}
const rowsOf = (h, sessionId) => h.service.sessionStore.getSession(sessionId).messages;

test('row 257 Wave 3: Follow up on a finished helper is an exact resume, a new attempt born with its transcript', async t => {
  const h = await chat(t);
  const { answer: first, work } = await finishedHelper(h);
  const sourceRows = rowsOf(h, first.helperSessionId);
  const preview = await h.control.previewResume({ sessionId: h.sessionId, helperSessionId: first.helperSessionId });
  assert.deepEqual([preview.ok, preview.state, preview.attempt], [true, 'available', 1], JSON.stringify(preview));
  assert.match(preview.report, /three modules/);
  const resumed = await h.control.resumeHelper(resumeArgs(h, first.helperSessionId));
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.deepEqual([resumed.mode, resumed.attempt], ['exact', 2]);
  assert.notEqual(resumed.helperSessionId, first.helperSessionId);
  const summary = h.service.sessionStore.getSessionSummary(resumed.helperSessionId);
  assert.equal(summary.session_type, 'helper');
  assert.deepEqual(summary.helper_meta.attempt, { helper_id: work.work_id, number: 2, source_session_id: first.helperSessionId,
    mode: 'exact' });
  assert.equal(summary.helper_meta.parent_session_id, h.sessionId);
  await waitFor(() => startOf(h, resumed.helperSessionId), () => JSON.stringify(h.logs.slice(-4)));
  // The history is the source's rows, in order and unchanged; the follow-up is the new turn's prompt.
  const rows = rowsOf(h, resumed.helperSessionId);
  assert.deepEqual(rows.slice(0, sourceRows.length).map(row => [row.id, row.role, row.content]),
    sourceRows.map(row => [row.id, row.role, row.content]));
  const next = h.runtime.store.get(resumed.workId);
  assert.equal(next.input.request.prompt, 'Now list the tests too.');
  assert.equal(h.runtime.children.isDetached(next), true, 'a resumed attempt reports back like any background helper');
  // The source is unchanged and the chain stays one helper: a later follow-up continues from attempt 2.
  assert.deepEqual(rowsOf(h, first.helperSessionId).map(row => row.id), sourceRows.map(row => row.id));
  reply(h, next, 'Also two tests.');
  startOf(h, resumed.helperSessionId).complete();
  await waitFor(() => h.runtime.store.get(resumed.workId).status === 'completed');
  const stale = await h.control.resumeHelper(resumeArgs(h, first.helperSessionId, { resumeId: 'resume_0002' }));
  assert.deepEqual([stale.ok, stale.reason], [false, 'not_latest']);
  const third = await h.control.resumeHelper(resumeArgs(h, resumed.helperSessionId, { resumeId: 'resume_0003' }));
  assert.equal(third.ok, true, JSON.stringify(third));
  assert.deepEqual(h.service.sessionStore.getSessionSummary(third.helperSessionId).helper_meta.attempt,
    { helper_id: work.work_id, number: 3, source_session_id: resumed.helperSessionId, mode: 'exact' });
  // Logs carry ids only.
  assert.ok(!JSON.stringify(h.logs).includes('list the tests'));
});

test('row 257 Wave 3: A2, a failed attempt is never resumed silently; only Start fresh is offered', async t => {
  const h = await chat(t);
  const { answer: first } = await finishedHelper(h);
  const second = await h.control.resumeHelper(resumeArgs(h, first.helperSessionId));
  assert.equal(second.ok, true, JSON.stringify(second));
  await waitFor(() => startOf(h, second.helperSessionId));
  startOf(h, second.helperSessionId).complete('failed');
  await waitFor(() => h.runtime.store.get(second.workId).status === 'failed', () => JSON.stringify(h.logs.slice(-4)));
  // Attempt 1 is not the latest: it cannot be picked to skip the failed attempt.
  assert.equal((await h.control.resumeHelper(resumeArgs(h, first.helperSessionId, { resumeId: 'resume_skip' }))).reason, 'not_latest');
  const preview = await h.control.previewResume({ sessionId: h.sessionId, helperSessionId: second.helperSessionId });
  assert.deepEqual([preview.state, preview.reason], ['fresh_only', 'interrupted']);
  const auto = await h.control.resumeHelper(resumeArgs(h, second.helperSessionId, { resumeId: 'resume_auto' }));
  assert.deepEqual([auto.ok, auto.reason, auto.why], [false, 'fresh_only', 'interrupted']);
  for (const mode of ['changed']) {
    const refused = await h.control.resumeHelper(resumeArgs(h, second.helperSessionId, { resumeId: 'resume_chg', mode,
      confirmDigest: '0'.repeat(32) }));
    assert.equal(refused.reason, 'fresh_only');
  }
  const fresh = await h.control.resumeHelper(resumeArgs(h, second.helperSessionId, { resumeId: 'resume_fresh', mode: 'fresh' }));
  assert.equal(fresh.ok, true, JSON.stringify(fresh));
  assert.deepEqual([fresh.mode, fresh.attempt], ['fresh', 3]);
  await waitFor(() => startOf(h, fresh.helperSessionId));
  // No transcript: the new turn's prompt is the first task and the follow-up.
  const rows = rowsOf(h, fresh.helperSessionId);
  assert.deepEqual(rows.map(row => row.role), ['user']);
  assert.equal(h.runtime.store.get(fresh.workId).input.request.prompt, 'Survey the modules\n\nNow list the tests too.');
  // Start fresh again: the task is attempt 1's, so the earlier follow-up is not carried into it.
  startOf(h, fresh.helperSessionId).complete('failed');
  await waitFor(() => h.runtime.store.get(fresh.workId).status === 'failed');
  const again = await h.control.resumeHelper(resumeArgs(h, fresh.helperSessionId, { resumeId: 'resume_fresh_2', mode: 'fresh',
    text: 'Only the tests.' }));
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(h.runtime.store.get(again.workId).input.request.prompt, 'Survey the modules\n\nOnly the tests.');
  // Retention deleted every earlier attempt: the chain still knows its own task, through an exact follow-up too.
  await waitFor(() => startOf(h, again.helperSessionId));
  reply(h, h.runtime.store.get(again.workId), 'Two tests.');
  startOf(h, again.helperSessionId).complete();
  await waitFor(() => h.runtime.store.get(again.workId).status === 'completed');
  const exact = await h.control.resumeHelper(resumeArgs(h, again.helperSessionId, { resumeId: 'resume_exact_4', text: 'Name them.' }));
  assert.deepEqual([exact.ok, exact.mode], [true, 'exact'], JSON.stringify(exact));
  await waitFor(() => startOf(h, exact.helperSessionId));
  startOf(h, exact.helperSessionId).complete('failed');
  await waitFor(() => h.runtime.store.get(exact.workId).status === 'failed');
  for (const id of [first, second, fresh, again].map(answer => answer.helperSessionId)) h.service.sessionStore.deleteSession(id);
  const last = await h.control.resumeHelper(resumeArgs(h, exact.helperSessionId, { resumeId: 'resume_fresh_5', mode: 'fresh',
    text: 'Start over.' }));
  assert.equal(last.ok, true, JSON.stringify(last));
  assert.equal(h.runtime.store.get(last.workId).input.request.prompt, 'Survey the modules\n\nStart over.');
});

test('row 257 Wave 3: A4, changed settings need the owner\'s confirmation of the exact change', async t => {
  const h = await chat(t);
  const { answer: first } = await finishedHelper(h);
  // Another local model is loaded for the chat now: same provider and authority, so the change can be confirmed.
  const was = h.runtime.store.get(h.service.sessionStore.getSessionSummary(first.helperSessionId).helper_meta.helper_id);
  h.service.sessionStore.updateSession(h.sessionId, { preferred_model: 'mock-other-model' });
  assert.equal(h.service.sessionStore.getSessionSummary(h.sessionId).preferred_model, 'mock-other-model');
  const auto = await h.control.resumeHelper(resumeArgs(h, first.helperSessionId));
  assert.deepEqual([auto.ok, auto.reason, auto.changes], [false, 'settings_changed', ['model']], JSON.stringify(auto));
  assert.deepEqual([auto.change.from.model, auto.change.to.model], [was.input.request.runtimePreferredModel, 'mock-other-model']);
  assert.match(auto.confirmDigest, /^[0-9a-f]{32}$/);
  assert.deepEqual([Object.keys(auto.change).sort(), auto.change.settings], [['from', 'settings', 'to'], []]);
  assert.equal(auto.blocked, false);
  assert.equal(h.service.sessionStore.listHelperSummaries().length, 1, 'a refusal writes nothing');
  // A wrong digest is stale; under Force local or the chat's lockdown the change is refused.
  assert.equal((await h.control.resumeHelper(resumeArgs(h, first.helperSessionId, { resumeId: 'resume_bad', mode: 'changed',
    confirmDigest: 'f'.repeat(32) }))).reason, 'stale');
  h.service.offlineIntelligenceService = { getMode: () => 'local_only', getState: async () => ({ mode: 'local_only',
    preferredLocalModel: 'mock-other-model' }) };
  const forced = await h.control.resumeHelper(resumeArgs(h, first.helperSessionId, { resumeId: 'resume_lock', mode: 'changed',
    confirmDigest: auto.confirmDigest }));
  assert.ok(['changed_blocked', 'route_unavailable'].includes(forced.reason), JSON.stringify(forced));
  delete h.service.offlineIntelligenceService;
  const parentChat = h.service.sessionStore.getSessionSummary(h.sessionId);
  h.service.sessionStore.getSessionSummary = (get => id => (id === h.sessionId ? { ...parentChat, lockdown: true } : get(id)))(
    h.service.sessionStore.getSessionSummary.bind(h.service.sessionStore));
  assert.equal((await h.control.resumeHelper(resumeArgs(h, first.helperSessionId, { resumeId: 'resume_lock2', mode: 'changed',
    confirmDigest: auto.confirmDigest }))).reason, 'changed_blocked');
  delete h.service.sessionStore.getSessionSummary;
  const confirmed = await h.control.resumeHelper(resumeArgs(h, first.helperSessionId, { resumeId: 'resume_ok', mode: 'changed',
    confirmDigest: auto.confirmDigest }));
  assert.equal(confirmed.ok, true, JSON.stringify(confirmed));
  assert.equal(confirmed.mode, 'changed');
  assert.equal(h.service.sessionStore.getSessionSummary(confirmed.helperSessionId).helper_meta.attempt.mode, 'changed');
});

test('row 257 Wave 3: a follow-up takes a slot under the chat\'s cap of live owner helpers, as a launch does', async t => {
  const h = await chat(t);
  const { answer: first } = await finishedHelper(h);
  const snapshot = h.runtime.lanes.snapshot.bind(h.runtime.lanes);
  h.runtime.lanes.snapshot = () => {
    const lanes = snapshot();
    return { ...lanes, configured: Object.fromEntries(Object.entries(lanes.configured)
      .map(([name, lane]) => [name, { ...lane, descendants: 0 }])) };
  };
  const full = await h.control.resumeHelper(resumeArgs(h, first.helperSessionId));
  assert.deepEqual([full.ok, full.reason], [false, 'capacity'], JSON.stringify(full));
  assert.equal(h.service.sessionStore.listHelperSummaries().length, 1, 'nothing was written');
});

test('row 257 Wave 3: the owner may resume a helper they stopped; a busy chain and a disabled switch refuse', async t => {
  const h = await chat(t);
  const { answer: first, work } = await launchRunning(h);
  assert.equal((await h.control.resumeHelper(resumeArgs(h, first.helperSessionId))).reason, 'busy');
  assert.equal((await h.control.previewResume({ sessionId: h.sessionId, helperSessionId: first.helperSessionId })).state, 'busy');
  h.control.stopBackground({ sessionId: h.sessionId, helperSessionIds: [first.helperSessionId] });
  await waitFor(() => h.runtime.store.get(work.work_id).status === 'cancelled');
  assert.equal(stopReasonOf(h.runtime.store.get(work.work_id)), 'owner_stopped');
  h.service.featureFlags.subagent_resume = false;
  assert.deepEqual(await h.control.resumeHelper(resumeArgs(h, first.helperSessionId)), { ok: false, reason: 'disabled' });
  h.service.featureFlags.subagent_resume = true;
  const [one, two] = await Promise.all([h.control.resumeHelper(resumeArgs(h, first.helperSessionId)),
    h.control.resumeHelper(resumeArgs(h, first.helperSessionId, { resumeId: 'resume_race' }))]);
  assert.equal(one.ok, true, JSON.stringify(one));
  assert.equal(one.mode, 'exact');
  assert.deepEqual([two.ok, two.reason], [false, 'busy']);
  // The same resume id replays its answer, also after a restart; other arguments conflict.
  assert.deepEqual(await h.control.resumeHelper(resumeArgs(h, first.helperSessionId)), one);
  const fresh = createSubagentControlService({ backendService: h.service });
  t.after(() => fresh.dispose());
  const replay = await fresh.resumeHelper(resumeArgs(h, first.helperSessionId));
  assert.deepEqual([replay.ok, replay.helperSessionId], [true, one.helperSessionId]);
  assert.deepEqual(await h.control.resumeHelper(resumeArgs(h, first.helperSessionId, { text: 'other' })),
    { ok: false, reason: 'resume_id_conflict' });
});

test('row 257 Wave 3: refusals for bad input, foreign helpers and a check that fails inside the publication', async t => {
  const h = await chat(t);
  const { answer: first } = await finishedHelper(h);
  const refused = async (patch, reason) => assert.equal((await h.control.resumeHelper(resumeArgs(h, first.helperSessionId, patch))).reason,
    reason, JSON.stringify(patch));
  for (const patch of [{ resumeId: 'short' }, { text: ' ' }, { text: 'x'.repeat(16001) }, { mode: 'exact' },
    { mode: 'changed' }, { confirmDigest: 'a'.repeat(32) }, { extra: 1 }]) await refused(patch, 'invalid');
  await refused({ helperSessionId: 'sess_missing' }, 'not_found');
  const other = h.service.sessionStore.createSession({ title: 'Other chat' }).id;
  await refused({ sessionId: other }, 'not_found');
  // The identity is compared again on the attempt's own context: a difference there leaves nothing behind.
  const before = h.service.sessionStore.listHelperSummaries().length;
  h.runtime.chatAdapter.prepareImmediate = (prepare => async (...args) => {
    const prepared = await prepare(...args);
    prepared.input.request.normalizedPreferences = { ...prepared.input.request.normalizedPreferences,
      context_preferences: { include_memory: false } };
    return prepared;
  })(h.runtime.chatAdapter.prepareImmediate.bind(h.runtime.chatAdapter));
  const answer = await h.control.resumeHelper(resumeArgs(h, first.helperSessionId, { resumeId: 'resume_drift' }));
  assert.deepEqual([answer.ok, answer.reason], [false, 'stale'], JSON.stringify(answer));
  await tick();
  assert.equal(h.service.sessionStore.listHelperSummaries().length, before, 'the refused attempt left no session');
});

test('row 257 Wave 3: the copy is written in the order the source model saw, and guidance counts one turn', () => {
  const parent = 'sess_parent';
  const note = (id, turn) => ({ id, role: 'context', kind: 'session_message', turn_id: turn,
    session_message: { kind: 'user_message', source_session_id: parent, message_id: id } });
  const prompt = { id: 'p1', role: 'user', content: 'Task' };
  const answer = { id: 'a1', role: 'assistant', content: 'Done' };
  // Notes admitted ahead of the prompt move after it; a note after a tool step keeps its place.
  assert.deepEqual(continuation.wireOrder([note('n1'), note('n2'), prompt, answer], parent).map(row => row.id), ['p1', 'n1', 'n2', 'a1']);
  const tool = { id: 't1', role: 'assistant', tool_call: { name: 'read_file' } };
  assert.deepEqual(continuation.wireOrder([tool, note('n3'), prompt], parent).map(row => row.id), ['t1', 'n3', 'p1']);
  assert.deepEqual(continuation.wireOrder([prompt, answer], parent).map(row => row.id), ['p1', 'a1']);
  assert.deepEqual(continuation.wireOrder([note('n4', 'x'), { ...note('o1'), session_message: { kind: 'user_message',
    source_session_id: 'sess_other' } }, prompt], parent).map(row => row.id), ['n4', 'o1', 'p1']);
  const store = { peekSession: () => ({ messages: [{ ...note('m1', 'turn_old'), role: 'context' }, { ...note('m2', 'turn_new') }] }) };
  assert.equal(guidanceCount(store, 'sess_h', parent), 2);
  assert.equal(guidanceCount(store, 'sess_h', parent, 'turn_new'), 1);
});

test('row 257 Wave 3: a helper an app quit cancelled is interrupted, like one a crash left paused', () => {
  const summary = { id: 'sess_child_a', helper_meta: { parent_session_id: 'sess_p' } };
  const work = reason => ({ status: 'cancelled', control_request: { kind: 'cancel', reason },
    input: { route: {}, request: {} }, authority: { project_id: 'p' } });
  const reasonFor = reason => continuation.describeSource({ sessionStore: {}, summary, work: work(reason) }).freshReason;
  assert.equal(reasonFor('app_shutdown'), 'interrupted');
  assert.equal(reasonFor('user'), 'not_committed');
});

test('row 257 Wave 3: classify, the six-part identity and the attempt meta', () => {
  const route = { provider_id: 'p1', engine_type: 'mock', configuration_revision: 'r1', resource_class: 'local' };
  const request = { runtimePreferredModel: 'm1', runtimeChildReadOnly: true,
    normalizedPreferences: { reasoning_effort: 'low', plan_mode: false, context_preferences: null } };
  const authorityOf = (revision) => ({ project_id: 'g', root_path: null, root_id: null, device_id: null, inode: null,
    root_revision: revision });
  const identity = continuation.contextIdentity({ route, request, authority: authorityOf(0), fingerprint: 'f' });
  const source = { identity, seed: { contextRevision: 'x' }, freshReason: '' };
  assert.deepEqual(continuation.classify(source, identity), { outcome: 'exact', changes: [], reason: '' });
  const other = (patch) => continuation.contextIdentity({ route: { ...route, ...patch.route },
    request: { ...request, ...patch.request, normalizedPreferences: { ...request.normalizedPreferences, ...patch.prefs } },
    authority: authorityOf(patch.revision || 0), fingerprint: patch.fingerprint || 'f' });
  // Two providers on the same engine type are two routes; same model name with another config is a change.
  assert.deepEqual(continuation.classify(source, other({ route: { provider_id: 'p2' } })).changes, ['provider']);
  assert.deepEqual(continuation.classify(source, other({ route: { configuration_revision: 'r2' } })).changes, ['provider']);
  assert.deepEqual(continuation.classify(source, other({ request: { runtimePreferredModel: 'm2' } })).changes, ['model']);
  assert.deepEqual(continuation.classify(source, other({ prefs: { reasoning_effort: 'high' } })).changes, ['effort']);
  assert.deepEqual(continuation.classify(source, other({ prefs: { context_preferences: { include_memory: false } } })).changes, ['settings']);
  assert.equal(continuation.classify(source, other({ prefs: { context_preferences: { include_memory: true, x: 1 } } })).outcome, 'exact',
    'the defaults spelled out, or a key no build reads, are not a change');
  assert.equal(continuation.classify(source, other({ revision: 1 })).reason, 'authority_changed');
  assert.equal(continuation.classify(source, other({ fingerprint: 'g' })).reason, 'authority_changed');
  assert.equal(continuation.classify({ ...source, freshReason: 'pruned' }, identity).outcome, 'fresh');
  const meta = { schema_version: 1, helper_id: 'childwork_a', parent_session_id: 'sess_p', root_run_id: 'rootrun_x', depth: 1,
    specialist_ref: null, promoted_from: null };
  assert.equal(normalizeHelperMeta(meta).attempt, undefined);
  const attempt = { helper_id: 'childwork_a', number: 2, source_session_id: 'sess_child_a', mode: 'exact' };
  assert.deepEqual(normalizeHelperMeta({ ...meta, attempt }).attempt, attempt);
  for (const bad of [{ ...attempt, number: 1 }, { ...attempt, number: 65 }, { ...attempt, mode: 'other' }, { ...attempt, helper_id: '' }]) {
    assert.equal(normalizeHelperMeta({ ...meta, attempt: bad }), null, JSON.stringify(bad));
  }
});

// Jenny's own resume, through the parent turn's helper_batch spawn key `continue_from` (D12: exact only).
const spawnParams = (patch = {}) => ({ action: 'spawn', call_id: 'delegate_1', ordinal: 1, count: 1, task: 'Read the project', ...patch });
async function turnWithFinishedHelper(t, { status = 'completed', stop = false, spawn = {} } = {}) {
  const h = await fixture(t, { turn: true, resume: true });
  // The parent's first model call has ended, so its helper can take the one-slot model.
  assert.equal(inference(h.starts[0], 'parent_inference').status, 'granted');
  assert.equal(inference(h.starts[0], 'parent_inference', 'settle').status, 'settled');
  const spawned = await h.batch(spawnParams(spawn));
  assert.equal(spawned.status, 'ok', JSON.stringify(spawned));
  const receipt = spawned.helper_batch;
  await waitFor(() => startOf(h, receipt.session_id), () => JSON.stringify(h.logs.slice(-4)));
  const child = h.runtime.store.get(receipt.child_work_id);
  reply(h, child, 'Found the entry point in main.js.');
  if (stop) await h.batch({ action: 'cancel', child_work_ids: [receipt.child_work_id], reason: 'owner_stopped' });
  else startOf(h, receipt.session_id).complete(status);
  await waitFor(() => ['completed', 'failed', 'cancelled'].includes(h.runtime.store.get(receipt.child_work_id).status));
  return { h, receipt };
}

test('row 257 Wave 3: Jenny resumes a finished helper of its chat exactly with continue_from', async t => {
  // The source ran at its own effort: the resumed attempt keeps it, and its receipt names it for the sidecar's label.
  const { h, receipt } = await turnWithFinishedHelper(t, { spawn: { effort: 'low' } });
  const fields = {};
  applyRuntimeChildSendFields(fields, null, { children: { batch: () => {}, background: true, resume: true } }, null, false);
  assert.deepEqual(fields, {}, 'no execution context, no helper fields');
  const parent = h.starts[0].request;
  assert.equal(parent.runtimeOperationGateway.children.resume, true);
  const resumed = await h.batch(spawnParams({ call_id: 'delegate_2', task: 'Which file calls it?', continue_from: receipt.session_id }));
  assert.equal(resumed.status, 'ok', JSON.stringify(resumed));
  assert.equal(resumed.helper_batch.reasoning_effort, 'low');
  assert.equal(resumed.helper_batch.model, undefined, 'the same model is not named');
  const session = h.service.sessionStore.getSessionSummary(resumed.helper_batch.session_id);
  assert.deepEqual(session.helper_meta.attempt, { helper_id: receipt.child_work_id, number: 2, source_session_id: receipt.session_id,
    mode: 'exact' });
  const rows = rowsOf(h, resumed.helper_batch.session_id);
  assert.ok(rows.some(row => row.content === 'Found the entry point in main.js.'), 'the copy carries the source transcript');
  assert.equal(h.runtime.store.get(resumed.helper_batch.child_work_id).input.request.prompt, 'Which file calls it?');
  // A replay of that same call (a retried batch request, a re-run tool call) returns the same attempt, not "newer attempt".
  const replay = await h.batch(spawnParams({ call_id: 'delegate_2', task: 'Which file calls it?', continue_from: receipt.session_id }));
  assert.equal(replay.status, 'ok', JSON.stringify(replay));
  assert.equal(replay.helper_batch.session_id, resumed.helper_batch.session_id);
  // A second resume of the same helper while that attempt runs is refused as busy, in the app's own words.
  const busy = await h.batch(spawnParams({ call_id: 'delegate_3', continue_from: receipt.session_id }));
  assert.equal(busy.status, 'rejected');
  assert.match(busy.error.message, /newer attempt|still running/);
});

test('row 257 Wave 3: a model resume whose publication fails leaves no attempt behind, so the chain resumes again', async t => {
  const { h, receipt } = await turnWithFinishedHelper(t);
  const prepare = h.runtime.chatAdapter.prepareImmediate.bind(h.runtime.chatAdapter);
  let failOnce = true;
  h.runtime.chatAdapter.prepareImmediate = async (...args) => {
    if (failOnce) { failOnce = false; throw Object.assign(new Error('prepare failed'), { code: 'runtime_route_unavailable' }); }
    return prepare(...args);
  };
  const failed = await h.batch(spawnParams({ call_id: 'delegate_2', continue_from: receipt.session_id }));
  assert.equal(failed.status, 'rejected', JSON.stringify(failed));
  assert.equal(h.service.sessionStore.listHelperSummaries().length, 1, 'the seeded copy was removed');
  const retried = await h.batch(spawnParams({ call_id: 'delegate_3', continue_from: receipt.session_id }));
  assert.equal(retried.status, 'ok', JSON.stringify(retried));
  assert.equal(h.service.sessionStore.getSessionSummary(retried.helper_batch.session_id).helper_meta.attempt.number, 2);
});

test('row 257 Wave 3: Jenny never revives a helper the owner stopped, nor one that failed', async t => {
  const { h, receipt } = await turnWithFinishedHelper(t, { stop: true });
  const refused = await h.batch(spawnParams({ call_id: 'delegate_2', continue_from: receipt.session_id }));
  assert.equal(refused.status, 'rejected', JSON.stringify(refused));
  assert.equal(refused.error.reason, 'runtime_child_resume_refused');
  assert.equal(refused.error.message, 'The owner stopped that helper; only the owner can resume it.');
  assert.equal(h.service.sessionStore.listHelperSummaries().length, 1, 'nothing was written');
});

test('row 257 Wave 3: continue_from is closed without the switch, with a model or effort, or with a malformed id', async t => {
  const { h, receipt } = await turnWithFinishedHelper(t, { status: 'failed' });
  const failed = await h.batch(spawnParams({ call_id: 'delegate_f', continue_from: receipt.session_id }));
  assert.match(failed.error.message, /cannot be continued exactly/);
  for (const patch of [{ continue_from: receipt.session_id, model: 'mock' }, { continue_from: receipt.session_id, effort: 'low' },
    { continue_from: 'sess_other' }, { continue_from: 42 }]) {
    const answer = await h.batch(spawnParams({ call_id: `delegate_${JSON.stringify(patch).length}`, ...patch }));
    assert.equal(answer.status, 'rejected', JSON.stringify(patch));
    assert.equal(answer.error.reason, 'helper_batch_invalid', JSON.stringify(patch));
  }
  const unknown = await h.batch(spawnParams({ call_id: 'delegate_u', continue_from: `sess_child_${'0'.repeat(64)}` }));
  assert.equal(unknown.error.message, 'No finished helper of this chat has that id.');
});

test('row 257 Wave 3: a turn bound with the model-resume switch off offers no continue_from', async t => {
  const h = await fixture(t, { turn: true });
  assert.equal(h.starts[0].request.runtimeOperationGateway.children.resume, false);
  const answer = await h.batch(spawnParams({ continue_from: `sess_child_${'0'.repeat(64)}` }));
  assert.equal(answer.error.reason, 'helper_batch_invalid');
});

test('row 257 Wave 3: a helper an app exit left paused settles as interrupted at start, and only Start fresh follows it', async t => {
  const h = await chat(t);
  const launched = await launchRunning(h);
  reply(h, launched.work, 'Half of the modules read.');
  // The app exits with the helper running; the next start loads the runtime store again.
  h.runtime.scheduler.beginClosing();
  for (const context of [...h.runtime.chatAdapter.contexts.values()]) h.runtime.chatAdapter.discard(context);
  const starts = h.starts.length;
  const restored = initializeSessionRuntimeComposition(h.service);
  t.after(() => restored.scheduler.beginClosing());
  await tick();
  const settled = restored.store.get(launched.work.work_id);
  assert.deepEqual([settled.status, stopReasonOf(settled)], ['cancelled', 'restart_interrupted']);
  assert.ok(h.logs.some(([, event, details]) => event === 'session_runtime.helpers_interrupted' && details.settled === 1));
  assert.equal(h.starts.length, starts, 'nothing is replayed');
  assert.equal(settleInterruptedHelpers(restored), 0, 'settled once');
  const helperSessionId = launched.answer.helperSessionId;
  const preview = await h.control.previewResume({ sessionId: h.sessionId, helperSessionId });
  assert.deepEqual([preview.state, preview.reason], ['fresh_only', 'interrupted']);
  const auto = await h.control.resumeHelper(resumeArgs(h, helperSessionId));
  assert.deepEqual([auto.ok, auto.reason, auto.why], [false, 'fresh_only', 'interrupted']);
  const fresh = await h.control.resumeHelper(resumeArgs(h, helperSessionId, { resumeId: 'resume_0009', mode: 'fresh' }));
  assert.deepEqual([fresh.ok, fresh.mode], [true, 'fresh'], JSON.stringify(fresh));
  assert.deepEqual(rowsOf(h, fresh.helperSessionId).filter(row => row.role === 'assistant'), [], 'a fresh attempt has no transcript');
});

test('row 257 Wave 3: under the storage floor, owner launches, resumes and Jenny\'s background or resumed helpers are refused', async t => {
  const h = await chat(t);
  const { answer: first } = await finishedHelper(h);
  h.service.helperStorage = { isLow: () => true };
  const resumed = await h.control.resumeHelper(resumeArgs(h, first.helperSessionId));
  assert.deepEqual([resumed.ok, resumed.reason], [false, 'storage_low']);
  const launched = await h.control.launchHelper(launchArgs(h, { launchId: 'launch_0002' }));
  assert.deepEqual([launched.ok, launched.reason], [false, 'storage_low']);
  const { h: turn, receipt } = await turnWithFinishedHelper(t);
  turn.service.helperStorage = { isLow: () => true };
  for (const patch of [{ call_id: 'delegate_s1', continue_from: receipt.session_id }, { call_id: 'delegate_s2', background: true }]) {
    const answer = await turn.batch(spawnParams(patch));
    assert.equal(answer.status, 'rejected', JSON.stringify(answer));
    assert.match(answer.error.message, /Disk space is low/);
  }
});

test('row 257 Wave 3: a pruned helper keeps its task and report, lists as pruned, and offers only Start fresh', async t => {
  const h = await chat(t);
  const { answer: first } = await finishedHelper(h);
  const store = h.service.sessionStore;
  const before = store.getSessionSummary(first.helperSessionId);
  assert.ok(store.pruneHelperTranscript(first.helperSessionId, { expectedUpdatedAt: before.updated_at, report: 'Three modules.' }));
  const row = h.control.listHelpers({ sessionId: h.sessionId }).helpers.find(entry => entry.helperSessionId === first.helperSessionId);
  assert.deepEqual([row.pruned, row.attempt, row.helperId], [true, 1, first.workId]);
  const preview = await h.control.previewResume({ sessionId: h.sessionId, helperSessionId: first.helperSessionId });
  assert.deepEqual([preview.state, preview.reason, preview.report], ['fresh_only', 'pruned', 'Three modules.']);
  const fresh = await h.control.resumeHelper(resumeArgs(h, first.helperSessionId, { mode: 'fresh' }));
  assert.deepEqual([fresh.ok, fresh.mode], [true, 'fresh'], JSON.stringify(fresh));
  assert.equal(h.runtime.store.get(fresh.workId).input.request.prompt, 'Survey the modules\n\nNow list the tests too.',
    'the first task survives the prune');
});

test('row 257 audit: a changed preference or connection is named, old and new, and the digest confirms exactly it', async t => {
  const h = await chat(t);
  const { answer: first } = await finishedHelper(h);
  h.service.sessionStore.updateSession(h.sessionId, { context_preferences: { include_memory: false, memory_opt_out: true } });
  const auto = await h.control.resumeHelper(resumeArgs(h, first.helperSessionId));
  assert.deepEqual([auto.reason, auto.changes], ['settings_changed', ['settings']], JSON.stringify(auto));
  assert.deepEqual(auto.change.settings, [{ key: 'include_memory', from: true, to: false }, { key: 'memory_opt_out', from: false, to: true }]);
  h.service.sessionStore.updateSession(h.sessionId, { context_preferences: { include_memory: true, memory_opt_out: true } });
  assert.equal((await h.control.resumeHelper(resumeArgs(h, first.helperSessionId, { resumeId: 'resume_moved', mode: 'changed',
    confirmDigest: auto.confirmDigest }))).reason, 'stale', 'another change after the owner read this one is refused');
  // Settings with no value fit to show are named only; nothing opaque is sent.
  const side = (revision, engine) => ({ identity: { route: { provider_id: 'local', engine_type: engine, configuration_revision: revision,
    resource_class: 'local' }, model: { model: 'm', effort: null, engine, context_preferences: {} }, instructions: { read_only: true } } });
  const change = continuation.changeSummary(side('rev_secret_a', 'llama'), side('rev_secret_b', 'ollama').identity);
  assert.deepEqual(change.settings, [{ key: 'engine', from: 'llama', to: 'ollama' }, { key: 'connection' }]);
  assert.ok(!JSON.stringify(change).includes('rev_secret'));
});

test('JB-308: after a provider change a follow-up targets the chat\'s model, not the old provider\'s model of the source', () => {
  const allow = { validEffort: () => true, validModel: () => true };
  const source = { identity: { route: { provider_id: 'cloud_a' }, model: { model: 'a-large', effort: 'high' } } };
  const parent = (provider) => ({ route: { provider_id: provider, resource_class: 'cloud' },
    request: { runtimePreferredModel: 'chat-model', normalizedPreferences: { reasoning_effort: 'low' } } });
  assert.deepEqual(continuation.resumeOptions(source, parent('cloud_a'), allow), { model: 'a-large', effort: 'high' });
  assert.deepEqual(continuation.resumeOptions(source, parent('cloud_b'), allow), { effort: 'high' });
});
