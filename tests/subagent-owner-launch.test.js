'use strict';
// new-test-file: row 257 checkpoint 2G, a new surface (subagentControl.launchHelper and the owner lineage root);
// subagent-control-service.test.js is at 588 lines and the session-runtime helper tests drive a parent turn.

const assert = require('node:assert/strict');
const test = require('node:test');
const { waitFor } = require('./helpers/session-runtime-chat-adapter-harness');
const { createSubagentControlService } = require('../services/backend/subagent-control-service');
const { ownerRootId, ownerRootIds, stopReasonOf } = require('../services/session-runtime/helper-root');
const { ownerIdentity } = require('../services/session-runtime/owner-root');
const { RETENTION_MS } = require('../services/session-runtime/terminal-retention-contract');
const { validateWorkRecord } = require('../services/session-runtime/contracts');
const { createOfficialImagePluginSession } = require('../services/backend/session-type');
const { initializeSessionRuntimeComposition } = require('../services/session-runtime/composition');
const { deleteSessionWithQuiescence } = require('../services/backend/backend-session-delete-lifecycle');
const { JENNY_SHELL_BRIDGE_DESCRIPTORS } = require('../services/ipc-contract');
const { CONTROL_METHODS } = require('../services/main/subagent-control-ipc');

const { tick, idleChat, launchArgs, startOf, inference, reply, launchRunning } = require('./helpers/subagent-idle-chat');

test('row 257 2G: the owner launches a read-only background helper of a chat with no turn running', async t => {
  const h = await idleChat(t);
  const submit = h.runtime.store.submit.bind(h.runtime.store);
  const slotsAtSubmit = [];
  h.runtime.store.submit = request => {
    slotsAtSubmit.push(h.service.sessionStore.getSession(request.sessionId).session_mail?.report_reservations?.length || 0);
    return submit(request);
  };
  const { answer, work, entry } = await launchRunning(h, { title: 'Module survey', effort: 'low' });
  assert.deepEqual(Object.keys(answer).sort(), ['helperSessionId', 'ok', 'workId']);
  assert.deepEqual(slotsAtSubmit, [1], 'the report slot exists before the work is submitted');
  const session = h.service.sessionStore.getSessionSummary(answer.helperSessionId);
  assert.equal(session.session_type, 'helper');
  assert.equal(session.title, 'Module survey');
  assert.equal(session.project_id, h.service.sessionStore.getSessionSummary(h.sessionId).project_id);
  const rootId = ownerRootId(h.sessionId, 'launch_0001');
  assert.deepEqual([session.helper_meta.parent_session_id, session.helper_meta.depth, session.helper_meta.root_run_id,
    session.helper_meta.helper_id], [h.sessionId, 1, rootId, answer.workId]);
  // An owner root: no root work, one read-only child at depth 1, no budget.
  const ids = ownerRootIds(rootId);
  assert.deepEqual(work.input.child_run, { ...work.input.child_run, schema_version: 2, root_kind: 'owner', root_run_id: rootId,
    root_work_id: ids.workId, parent_work_id: ids.workId, parent_turn_id: ids.turnId });
  const lineage = h.runtime.lineageStore.get(rootId);
  assert.deepEqual([lineage.root_session_id, lineage.root_work_id, lineage.children.length, lineage.children[0].state,
    lineage.children[0].depth], [h.sessionId, ids.workId, 1, 'committed', 1]);
  assert.equal(h.runtime.store.get(ids.workId), null);
  assert.equal(h.runtime.budgetStore.rootIds.has(rootId), false);
  assert.equal(work.input.request.runtimeChildReadOnly, true);
  assert.deepEqual(work.input.request.runtimeHelper, { schema_version: 1, parent_request_id: ids.workId,
    parent_session_id: h.sessionId, tool_call_id: 'launch_0001', ordinal: 1, count: 1, title: 'Module survey' });
  assert.equal(work.input.request.normalizedPreferences.reasoning_effort, 'low');
  // Detached from the start, background class, never a spawner, and running under its own grant.
  assert.equal(h.runtime.children.isDetached(work), true);
  assert.deepEqual(h.runtime.backgroundClass(work), { group: `${work.project_id}|${h.sessionId}`, wake: false });
  assert.equal(entry.request.runtimeOperationGateway.children, null);
  assert.equal(entry.request.runtimeOperationGateway.inference.budget, null);
  assert.equal(inference(entry, 'helper_inference_1').status, 'granted');
  assert.equal(inference(entry, 'helper_inference_1', 'settle').status, 'settled');
  // The monitor reads: the background list and the 2A directory (the launch id stands in for the call id).
  assert.deepEqual(h.control.listBackground({ sessionId: h.sessionId }).helpers.map(row => row.helperSessionId), [answer.helperSessionId]);
  const [row] = h.control.listHelpers({ sessionId: h.sessionId }).helpers;
  assert.deepEqual([row.helperSessionId, row.workId, row.background, row.state, row.toolCallId, row.ordinal],
    [answer.helperSessionId, answer.workId, true, 'running', 'launch_0001', 1]);
  assert.equal(row.provider, work.input.route.provider_id);
  assert.equal(h.events.filter(event => event.kind === 'helper_launched').length, 1);
  // Logs carry ids only.
  const logged = JSON.stringify(h.logs);
  assert.ok(!logged.includes('Survey the modules') && !logged.includes('Module survey'));
  assert.equal(h.logs.some(([, event]) => event === 'subagent.owner_launched'), true);
});

test('row 257 2G: a launch with no title is named by the first line of its task', async t => {
  const h = await idleChat(t);
  const { answer } = await launchRunning(h, { task: '\n  Read\tthe README\nthen the rest' });
  assert.equal(h.service.sessionStore.getSessionSummary(answer.helperSessionId).title, 'Read the README');
});

test('row 257 2G: its completion reaches the chat\'s inbox as a terminal report and asks for one wake', async t => {
  const h = await idleChat(t, { messaging: true });
  const { work, entry } = await launchRunning(h);
  reply(h, work, 'There are three modules.');
  entry.complete();
  await waitFor(() => h.coalesced.length === 1, () => JSON.stringify(h.logs.slice(-5)));
  const inbox = h.service.sessionStore.getSession(h.sessionId).session_mail.inbox;
  assert.deepEqual(inbox.map(row => [row.envelope.kind, row.envelope.source_session_id]), [['terminal_report', work.session_id]]);
  assert.match(inbox[0].envelope.body, /There are three modules\./);
  h.coalesced[0]();
  await waitFor(() => h.wakes.length === 1, () => JSON.stringify(h.logs.slice(-5)));
  assert.equal(h.wakes[0].request.sessionId, h.sessionId);
});

test('row 257 2G: Stop through stopBackground ends it as owner_stopped and its report wakes nothing', async t => {
  const h = await idleChat(t, { messaging: true });
  const { answer, work } = await launchRunning(h);
  const stopped = h.control.stopBackground({ sessionId: h.sessionId, helperSessionIds: [answer.helperSessionId] });
  assert.equal(stopped.ok, true);
  assert.ok(['stopped', 'stopping'].includes(stopped.outcomes[0].outcome), JSON.stringify(stopped));
  await waitFor(() => h.runtime.store.get(work.work_id).status === 'cancelled', () => JSON.stringify(h.logs.slice(-5)));
  assert.equal(stopReasonOf(h.runtime.store.get(work.work_id)), 'owner_stopped');
  assert.equal(h.control.wasOwnerStopped(answer.helperSessionId), true);
  await waitFor(() => (h.service.sessionStore.getSession(h.sessionId).session_mail?.inbox || []).length === 1,
    () => JSON.stringify(h.logs.slice(-5)));
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual([h.coalesced.length, h.wakes.length], [0, 0], 'the owner-stopped report is read with the next turn');
});

test('row 257 2G: the owner messages it through the 2A directory', async t => {
  const h = await idleChat(t, { messaging: true });
  const { answer } = await launchRunning(h);
  const sent = await h.control.messageHelper({ sessionId: h.sessionId, helperSessionId: answer.helperSessionId,
    actionId: 'action_1', text: 'Also count the tests.' });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.equal(sent.status, 'queued');
});

test('row 257 2G: the same launch id replays its first answer; other arguments conflict, also after a restart', async t => {
  const h = await idleChat(t);
  const [first, again] = await Promise.all([h.control.launchHelper(launchArgs(h)), h.control.launchHelper(launchArgs(h))]);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.deepEqual(again, first);
  assert.deepEqual(await h.control.launchHelper(launchArgs(h)), first);
  assert.deepEqual(await h.control.launchHelper(launchArgs(h, { task: 'Something else' })), { ok: false, reason: 'launch_id_conflict' });
  // A fresh control service (an app restart) answers from the durable lineage record.
  const fresh = createSubagentControlService({ backendService: h.service });
  t.after(() => fresh.dispose());
  assert.deepEqual(await fresh.launchHelper(launchArgs(h)), first);
  assert.deepEqual(await fresh.launchHelper(launchArgs(h, { title: 'Renamed' })), { ok: false, reason: 'launch_id_conflict' });
  assert.equal(h.service.sessionStore.listHelperSummaries().length, 1, 'one helper for one launch id');
});

test('row 257 2G: every refusal reason', async t => {
  const h = await idleChat(t);
  const refused = async (patch, reason, control = h.control) => assert.deepEqual(await control.launchHelper(launchArgs(h, patch)),
    { ok: false, reason }, JSON.stringify(patch));
  for (const patch of [{ launchId: 'short' }, { launchId: 'has space_in_it' }, { task: '   ' }, { task: 'a\u0000b' },
    { task: 'x'.repeat(16001) }, { title: '' }, { title: 'x'.repeat(81) }, { title: 'a\tb' }, { model: 'bad model' },
    { effort: 'extreme' }, { mode: 'fork' }, { extra: true }]) await refused(patch, 'invalid');
  assert.deepEqual(await h.control.launchHelper({ sessionId: h.sessionId, launchId: 'launch_0001', task: 'x' }), { ok: false, reason: 'invalid' });
  await refused({ mode: 'write' }, 'write_unavailable');
  await refused({ sessionId: 'sess_missing' }, 'not_found');
  const archived = h.service.sessionStore.createSession({ title: 'Archived' }).id;
  h.service.sessionStore.setSessionMeta(archived, { archived_at: new Date().toISOString() });
  await refused({ sessionId: archived }, 'not_found');
  const plugin = h.service.sessionStore.createSession({ title: 'Plugin', sessionType: 'plugin',
    pluginSession: createOfficialImagePluginSession() }).id;
  await refused({ sessionId: plugin }, 'not_found');
  // A local route keeps the loaded model: another one is refused before anything is written.
  await refused({ model: 'another-model' }, 'model_unavailable');
  // Force local with no local model ready: the chat's route cannot be captured now.
  h.service.offlineIntelligenceService = { getMode: () => 'local_only', getState: async () => ({ mode: 'local_only' }) };
  await refused({}, 'route_unavailable');
  delete h.service.offlineIntelligenceService;
  // The lane's descendant cap counts the chat's live owner launches.
  const snapshot = h.runtime.lanes.snapshot.bind(h.runtime.lanes);
  h.runtime.lanes.snapshot = () => { const value = snapshot(); value.configured.local.descendants = 1; return value; };
  const { answer } = await launchRunning(h, { launchId: 'launch_cap_1' });
  await refused({ launchId: 'launch_cap_2' }, 'capacity');
  const helper = answer.helperSessionId;
  await refused({ sessionId: helper, launchId: 'launch_of_helper' }, 'not_found');
  h.runtime.lanes.snapshot = snapshot;
  // Off, hosted or disposed: disabled before anything is read.
  for (const flag of ['subagent_unified_runtime', 'subagent_background']) {
    h.service.featureFlags[flag] = false;
    await refused({ launchId: 'launch_flag_off' }, 'disabled');
    h.service.featureFlags[flag] = true;
  }
  h.service.hostMode = 'server';
  await refused({ launchId: 'launch_hosted' }, 'disabled');
  h.service.hostMode = undefined;
  const disposed = createSubagentControlService({ backendService: h.service });
  disposed.dispose();
  await refused({ launchId: 'launch_disposed' }, 'disabled', disposed);
  assert.equal(h.service.sessionStore.listHelperSummaries().length, 1, 'no refusal wrote a helper');
  assert.equal(h.runtime.lineageStore.rootIds.size, 1);
});

test('row 257 2G: A3, a failed store write acknowledges nothing, dispatches nothing and leaves nothing behind', async t => {
  const h = await idleChat(t);
  h.runtime.store.submit = () => { throw Object.assign(new Error('store_write_failed'), { code: 'store_write_failed' }); };
  const before = h.starts.length;
  assert.deepEqual(await h.control.launchHelper(launchArgs(h)), { ok: false, reason: 'unavailable' });
  await tick();
  await tick();
  assert.equal(h.starts.length, before, 'zero producer calls');
  assert.equal(h.runtime.lanes.snapshot().active_leases, 0);
  assert.equal(h.runtime.lineageStore.rootIds.has(ownerRootId(h.sessionId, 'launch_0001')), false);
  assert.equal(h.runtime.lineageStore.readOnly, false);
  assert.equal(h.service.sessionStore.listHelperSummaries().length, 0, 'the empty helper session is gone');
  assert.equal(h.runtime.children.publications.size, 0);
  assert.equal(h.runtime.chatAdapter.contexts.size, 0);
  // Nothing is remembered for a refused launch: the same id may be tried again.
  delete h.runtime.store.submit;
  assert.equal((await h.control.launchHelper(launchArgs(h))).ok, true);
});

test('row 257 2G: background class, an owner-typed turn in another chat goes first on a one-slot lane', async t => {
  const h = await idleChat(t);
  assert.equal(h.runtime.lanes.snapshot().configured.local.inference_requests, 1);
  const { entry: helper } = await launchRunning(h);
  assert.equal(inference(helper, 'helper_call_1').status, 'granted');
  const other = h.service.sessionStore.createSession({ title: 'Owner chat' }).id;
  const typed = await h.runtime.submit({ sessionId: other, prompt: 'hello' }, { idempotencyKey: 'owner_turn_1' });
  // The helper's model call is never cut off: the owner's turn waits for it, by name.
  await tick();
  assert.equal(h.runtime.store.get(typed.work_id).status, 'pending');
  assert.deepEqual(h.runtime.scheduler.admissionWait(typed.work_id), { ...h.runtime.scheduler.admissionWait(typed.work_id),
    reason: 'model_busy', blocking_session_id: helper.request.sessionId });
  assert.equal(inference(helper, 'helper_call_1', 'settle').status, 'settled');
  // Between the helper's calls the owner's turn takes the lane's priority slot and the model; the helper waits.
  await waitFor(() => startOf(h, other), () => JSON.stringify(h.logs.slice(-5)));
  const owner = startOf(h, other);
  assert.equal(h.runtime.store.get(typed.work_id).status, 'running');
  assert.equal(inference(owner, 'owner_call_1').status, 'granted');
  assert.equal(inference(helper, 'helper_call_2').reason, 'lane_capacity');
  assert.equal(inference(owner, 'owner_call_1', 'settle').status, 'settled');
  assert.equal(inference(helper, 'helper_call_2').status, 'granted');
  assert.equal(inference(helper, 'helper_call_2', 'settle').status, 'settled');
});

test('row 257 2G: deleting the parent chat stops its owner-launched helper and deletes it with the chat', async t => {
  const h = await idleChat(t);
  const { answer, work } = await launchRunning(h);
  const deleted = await deleteSessionWithQuiescence(h.service, h.sessionId);
  assert.equal(deleted.deleted, true, JSON.stringify(deleted));
  assert.equal(h.runtime.store.get(work.work_id).status, 'cancelled');
  assert.equal(h.service.sessionStore.getSessionSummary(answer.helperSessionId), null);
  assert.equal(h.runtime.lineageStore.rootIds.has(ownerRootId(h.sessionId, 'launch_0001')), false);
});

test('row 257 2G and Wave 3: an app exit settles it as interrupted at the next start, never replayed', async t => {
  const h = await idleChat(t);
  const { work } = await launchRunning(h);
  h.runtime.scheduler.beginClosing();
  for (const context of [...h.runtime.chatAdapter.contexts.values()]) h.runtime.chatAdapter.discard(context);
  // The old process no longer owns an actor after restart.
  h.service.sessionTurnActors.release(startOf(h, work.session_id).request.turnLease, { status: 'cancelled' });
  const restored = initializeSessionRuntimeComposition(h.service);
  t.after(() => restored.scheduler.beginClosing());
  // Wave 3 (1B/1C limit closed): not left paused for the owner to stop, but settled before anything is dispatched.
  const after = restored.store.get(work.work_id);
  assert.deepEqual([after.status, after.transition.reason], ['cancelled', 'restart_interrupted']);
  const starts = h.starts.length;
  await tick();
  assert.equal(h.starts.length, starts);
  h.service.projectAuthority.captureProject = id => ({ project_id: id, root_id: work.authority.root_id });
  assert.deepEqual(h.control.openAsChat({ sessionId: h.sessionId, helperSessionId: work.session_id }),
    { ok: true, chatSessionId: work.session_id });
});

test('row 257 2G: a finished owner-launched helper past retention is compacted with a valid child_run tombstone', async t => {
  const h = await idleChat(t);
  const { work, entry } = await launchRunning(h);
  reply(h, work, 'There are three modules.');
  h.service.sessionStore.flushSession(work.session_id);
  entry.complete();
  await waitFor(() => !h.runtime.hasPendingOrAdmittedWork(), () => JSON.stringify(h.logs.slice(-5)));
  const ended = h.runtime.store.get(work.work_id);
  h.runtime.store.now = () => new Date(Date.parse(ended.transition.at) + RETENTION_MS);
  h.runtime.maintainTerminalDetail();
  const kept = h.runtime.store.get(work.work_id);
  assert.equal(kept.input.kind, 'terminal_tombstone', JSON.stringify(h.logs.slice(-3)));
  assert.deepEqual(kept.input.child_run, ended.input.child_run);
  assert.equal(kept.input.child_run.root_kind, 'owner');
  assert.equal(validateWorkRecord(kept).ok, true);
});
for (const crashAt of ['recordSession', 'commitSpawn']) {
  test(`row 257 2G: at start, an owner root an app exit left uncommitted (at ${crashAt}) is retired and nothing is replayed`, async t => {
    const h = await idleChat(t);
    const { rootRunId, child } = ownerIdentity(h.sessionId, 'launch_0001');
    const deleteSession = h.service.sessionStore.deleteSession;
    const gone = () => { throw Object.assign(new Error('process_gone'), { code: 'process_gone' }); };
    // The app exits mid-admission: the step fails, and nothing after it (the publication's undo included) runs.
    h.runtime.lineageStore[crashAt] = () => {
      h.runtime.scheduler.beginClosing();
      h.runtime.store.transition = gone;
      h.runtime.lineageStore.retireRoot = gone;
      h.service.sessionStore.deleteSession = gone;
      gone();
    };
    assert.equal((await h.control.launchHelper(launchArgs(h))).ok, false);
    h.service.sessionStore.deleteSession = deleteSession;
    const left = h.runtime.lineageStore.get(rootRunId).children[0];
    assert.equal(left.state, crashAt === 'recordSession' ? 'preparing' : 'session_created');
    assert.equal(h.runtime.store.get(child.work_id)?.status, crashAt === 'commitSpawn' ? 'pending' : undefined);
    assert.ok(h.service.sessionStore.getSessionSummary(child.session_id), 'its helper session was created');
    for (const context of [...h.runtime.chatAdapter.contexts.values()]) h.runtime.chatAdapter.discard(context);
    const starts = h.starts.length;
    const restored = initializeSessionRuntimeComposition(h.service);
    t.after(() => restored.scheduler.beginClosing());
    await tick();
    assert.equal(restored.lineageStore.rootIds.has(rootRunId), false);
    assert.equal(h.service.sessionStore.getSessionSummary(child.session_id), null);
    // Cancelled, and with its session gone the start's retention pass removes the record too.
    assert.equal(restored.store.get(child.work_id), null);
    assert.equal(h.starts.length, starts, 'nothing is replayed');
    assert.ok(h.logs.some(([, event, details]) => event === 'session_runtime.owner_root_recovery' && details.retired === 1));
  });
}
test('row 257 2G: launchHelper is one desktop IPC method', () => {
  assert.equal(CONTROL_METHODS['subagentControl.launchHelper'], 'launchHelper');
  assert.ok(JENNY_SHELL_BRIDGE_DESCRIPTORS['subagentControl.launchHelper']);
});

test('row 257 2G: a profile with no owner root reads no lineage at start or on chat deletion', () => {
  const { recoverOwnerRoots } = require('../services/session-runtime/owner-root');
  const { hasOwnerRoots, ownerLaunchedWork } = require('../services/session-runtime/helper-root');
  let reads = 0;
  const lineageStore = { readOnly: false, rootIds: new Set(['rootrun_a']), rootWorkIds: new Set([`work_${'a'.repeat(32)}`]),
    exportPortableSnapshot() { reads += 1; return { records: [] }; } };
  assert.equal(hasOwnerRoots(lineageStore), false);
  assert.deepEqual(recoverOwnerRoots({ lineageStore }, {}), { retired: 0 });
  assert.deepEqual(ownerLaunchedWork({ lineageStore }, 'chat_1'), []);
  assert.equal(reads, 0);
  lineageStore.rootWorkIds.add(ownerRootIds(ownerRootId('chat_1', 'launch_1')).workId);
  assert.equal(hasOwnerRoots(lineageStore), true);
  recoverOwnerRoots({ lineageStore }, {});
  assert.equal(reads, 1);
});

test('a manual helper survives profile export and restore as inert lineage with its original child proof', async t => {
  const path = require('node:path');
  const { createOfflineRuntimeArchivePort } = require('../services/data-lifecycle/runtime-coordination-archive');
  const { collectDataInventory } = require('../services/data-lifecycle/data-inventory');
  const { createArchive } = require('../services/data-lifecycle/archive-service');
  const { stageRestore, promotePendingRestore } = require('../services/data-lifecycle/restore-service');
  const { RuntimeLineageStore } = require('../services/session-runtime/lineage-store');
  const h = await idleChat(t);
  const { work, entry } = await launchRunning(h);
  entry.complete();
  await waitFor(() => !h.runtime.hasPendingOrAdmittedWork(), () => JSON.stringify(h.logs.slice(-5)));
  const { validateLineageCrosslinks } = require('../services/data-lifecycle/runtime-lineage-archive');
  const lineage = h.runtime.lineageStore.exportPortableSnapshot();
  const context = { works: new Map([[work.work_id, h.runtime.store.get(work.work_id)]]),
    sessions: new Set([h.sessionId, work.session_id]), budgets: { records: [] } };
  assert.equal(validateLineageCrosslinks(lineage, context), true);
  const forged = structuredClone(lineage);
  forged.records[0].document.root_turn_id = 'other';
  assert.throws(() => validateLineageCrosslinks(forged, context), { code: 'runtime_lineage_root_crosslink_invalid' });
  const userDataPath = h.service.options.userDataPath;
  const { sessionStore } = h.service;
  const runtimeArchivePort = createOfflineRuntimeArchivePort({ userDataPath, sessionStore });
  sessionStore.flush();
  const { entries } = collectDataInventory({ userDataPath, sessionStore, runtimeArchivePort });
  const archive = await createArchive({ destinationRoot: path.join(userDataPath, 'archives'),
    archiveName: 'Helper.jenny-archive', encrypted: false, entries });
  const destination = path.join(userDataPath, 'restored');
  await stageRestore({ archivePath: archive.archivePath, userDataPath: destination });
  assert.equal((await promotePendingRestore({ userDataPath: destination })).status, 'promoted');
  const restored = new RuntimeLineageStore(path.join(destination, 'session-runtime-lineage')).get(work.input.child_run.root_run_id);
  const { ElectronSessionStore } = require('../services/backend/electron-session-store');
  const recovered = new ElectronSessionStore(path.join(destination, 'sessions.json'));
  t.after(() => recovered.dispose());
  assert.ok(recovered.getSession(h.sessionId));
  assert.ok(!recovered.getSession(work.session_id), 'helper transcripts stay out of backups');
  assert.equal(restored.restored, true);
  assert.equal(restored.children[0].work_id, work.work_id);
});
