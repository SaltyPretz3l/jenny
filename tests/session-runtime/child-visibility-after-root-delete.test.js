'use strict';

// Row 58 W3 limit C: a child chat stays a child after its root is deleted.
// Deleting the root retires the lineage record, so the child is recognized
// from its own runtime work record (kind `child_chat`, kept through terminal
// compaction as `original_kind`), which session deletion never removes.

const assert = require('node:assert/strict');
const test = require('node:test');
const { waitFor } = require('../helpers/session-runtime-chat-adapter-harness');
const { fixture } = require('../helpers/session-runtime-children-fixture');
const { deleteSessionWithQuiescence } = require('../../services/backend/backend-session-delete-lifecycle');
const { CHILD_WORK_PURPOSE } = require('../../services/backend/runtime-child-publication');
const {
  sessionIneligibility,
  visibleChatPredicate,
} = require('../../services/backend/memory-reflection-eligibility');
const { isRuntimeChildSession } = require('../../services/main/desktop-notifier');

const tick = () => new Promise(resolve => setImmediate(resolve));

test('a spawned child chat stays hidden and ineligible after its root chat is deleted', async t => {
  const h = await fixture(t);
  const child = await h.spawn();
  h.starts[0].complete();
  await waitFor(() => h.starts.length === 2, 'child starts');
  h.starts[1].complete();
  await waitFor(() => h.runtime.store.get(child.child_work_id).status === 'completed', 'child finishes');
  await tick();
  const childSession = () => h.service.sessionStore.getSession(child.session_id);
  assert.equal(visibleChatPredicate(h.service)(childSession()), false, 'hidden while the root exists');

  assert.equal((await deleteSessionWithQuiescence(h.service, h.sessionId)).deleted, true);
  assert.equal(h.runtime.lineageStore.snapshot().root_record_count, 0, 'the root lineage is retired');
  assert.ok(childSession(), 'the child chat itself survives');

  assert.equal(visibleChatPredicate(h.service)(childSession()), false);
  assert.equal(sessionIneligibility(h.service, childSession()), 'child_session');
});

function fakeService(works, { status = { read_only: false, revision: 1 } } = {}) {
  const store = {
    getStatus: () => status,
    listSummaries({ cursor = null } = {}) {
      const offset = cursor ? Number(cursor) : 0;
      const items = works.slice(offset, offset + 2).map(({ work_id, session_id, purpose }) => ({ work_id, session_id, purpose }));
      return { items, next_cursor: offset + 2 < works.length ? String(offset + 2) : null, revision: status.revision };
    },
    gets: 0,
    get(workId) { store.gets += 1; return works.find(work => work.work_id === workId) || null; },
  };
  return {
    featureFlags: {},
    sessionRuntime: { store, lineageStore: { snapshot: () => ({ read_only: false, root_record_count: 0 }) } },
  };
}

const chat = id => ({ id, session_type: 'chat' });

test('runtime child records: compacted tombstones count, a look-alike purpose does not, only candidates are read', () => {
  const service = fakeService([
    { work_id: 'w1', session_id: 'root', purpose: 'chat', input: { kind: 'root_chat' } },
    { work_id: 'w2', session_id: 'live_child', purpose: CHILD_WORK_PURPOSE, input: { kind: 'child_chat' } },
    { work_id: 'w3', session_id: 'old_child', purpose: CHILD_WORK_PURPOSE,
      input: { kind: 'terminal_tombstone', original_kind: 'child_chat' } },
    { work_id: 'w4', session_id: 'named_root', purpose: CHILD_WORK_PURPOSE, input: { kind: 'root_chat' } },
    { work_id: 'w5', session_id: 'plain', purpose: 'chat', input: { kind: 'immediate_chat' } },
  ]);
  const visible = visibleChatPredicate(service);
  assert.deepEqual(['root', 'live_child', 'old_child', 'named_root', 'plain'].filter(id => visible(chat(id))),
    ['root', 'named_root', 'plain']);
  assert.equal(service.sessionRuntime.store.gets, 3, 'only child-purpose records are read from disk');
  assert.equal(sessionIneligibility(service, chat('old_child')), 'child_session');
  assert.equal(sessionIneligibility(service, chat('plain')), null);
});

test('an unreadable runtime store fails closed like an unreadable lineage store', () => {
  const service = fakeService([], { status: { read_only: true, reason: 'runtime_store_corrupt', revision: 0 } });
  assert.equal(visibleChatPredicate(service)(chat('plain')), false);
  assert.equal(sessionIneligibility(service, chat('plain')), 'lineage_unavailable');
  const throwing = fakeService([]);
  throwing.sessionRuntime.store.listSummaries = () => { throw new Error('io'); };
  assert.equal(visibleChatPredicate(throwing)(chat('plain')), false);
});

// Row 257 2F (D16): a helper the owner opened as a full chat is an ordinary chat everywhere a chat is judged (memory,
// the conversation index, recap, conversations_* and toasts), though its old child_chat work stays in the runtime
// store. A helper, and a child chat of an approved run, stay children; a patch cannot forge the breadcrumb.
test('a helper opened as a chat follows chat rules; a helper and an approved-run child chat stay children', async t => {
  const crumb = (helperId, origin) => ({ helper_id: helperId, origin_session_id: origin, promoted_at: new Date().toISOString() });
  const judge = (h, id) => ({
    visible: visibleChatPredicate(h.service)(h.service.sessionStore.listSessions().find(summary => summary.id === id)),
    ineligible: sessionIneligibility(h.service, h.service.sessionStore.getSession(id)),
    toastChild: isRuntimeChildSession(h.runtime, id, { sessionStore: h.service.sessionStore }),
  });

  const run = await fixture(t);
  const child = await run.spawn();
  run.starts[0].complete();
  await waitFor(() => run.starts.length === 2, 'child starts');
  run.starts[1].complete();
  await waitFor(() => run.runtime.store.get(child.child_work_id).status === 'completed', 'child finishes');
  await tick();
  run.service.sessionStore.updateSession(child.session_id, { promoted_from: crumb('work_1', run.sessionId) });
  assert.equal(Object.hasOwn(run.service.sessionStore.getSession(child.session_id), 'promoted_from'), false, 'no patch writes the breadcrumb');
  assert.deepEqual(judge(run, child.session_id), { visible: false, ineligible: 'child_session', toastChild: true }, 'an approved-run child chat');

  const h = await fixture(t, { turn: true });
  const parentStart = h.starts[0].request.runtimeOperationGateway.inference;
  const base = { schema_version: 1, api_version: '2026-10-15', kind: 'inference', request_id: parentStart.requestId,
    session_id: h.sessionId, authority_revision: parentStart.authorityRevision };
  parentStart.handle({ ...base, operation_id: 'parent_inference', phase: 'admit', engine_type: 'mock' });
  parentStart.handle({ ...base, operation_id: 'parent_inference', phase: 'settle', status: 'succeeded', cleanup: 'confirmed',
    consumption: 'unknown', charge_consumption: true });
  const spawned = await h.batch({ action: 'spawn', call_id: 'delegate_1', ordinal: 1, count: 1, task: 'Read the project' });
  assert.equal(spawned.status, 'ok', JSON.stringify(spawned));
  const helper = spawned.helper_batch.session_id;
  await waitFor(() => h.starts.find(entry => entry.request.sessionId === helper), 'helper starts');
  h.starts.find(entry => entry.request.sessionId === helper).complete();
  await waitFor(() => h.runtime.store.get(spawned.helper_batch.child_work_id).status === 'completed', 'helper settles');
  h.starts[0].complete();
  await waitFor(() => h.runtime.store.get(h.started.work_id).status === 'completed', 'parent settles');
  await tick();
  assert.deepEqual(judge(h, helper), { visible: false, ineligible: 'helper_session', toastChild: true }, 'a helper');
  const helperId = h.service.sessionStore.getSession(helper).helper_meta.helper_id;
  // The profile omits the helper transcript, but the ordinary turn and its child grant still prove lineage.
  const { validateLineageCrosslinks } = require('../../services/data-lifecycle/runtime-lineage-archive');
  const works = new Map([h.started.work_id, helperId].map(id => [id, h.runtime.store.get(id)]));
  const context = { works, sessions: new Set([h.sessionId]), budgets: { records: [] } };
  const lineage = h.runtime.lineageStore.exportPortableSnapshot();
  assert.equal(validateLineageCrosslinks(lineage, context), true);
  works.delete(helperId);
  assert.throws(() => validateLineageCrosslinks(lineage, context), { code: 'runtime_lineage_session_missing' });
  assert.ok(h.service.sessionStore.promoteHelperToChat(helper, { promotedFrom: crumb(helperId, h.sessionId) }));
  assert.deepEqual(judge(h, helper), { visible: true, ineligible: null, toastChild: false }, 'a promoted chat is a chat');
  assert.deepEqual(judge(run, child.session_id), { visible: false, ineligible: 'child_session', toastChild: true }, 'still a child');
});
