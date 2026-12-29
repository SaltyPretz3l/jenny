'use strict';

// The waiting messages of a chat from a phone (row 277, G8), over the real session runtime: its store, scheduler and
// application service. A held lane stands for the reply that is running.
// new-test-file: a new surface (services/remote/remote-queue-adapter.js) that needs a runtime of its own.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createAdapterHarness, waitFor } = require('../helpers/session-runtime-chat-adapter-harness');
const { SessionRuntimeScheduler } = require('../../services/session-runtime/scheduler');
const { SessionRuntimeService } = require('../../services/session-runtime/service');
const { RuntimeApplicationService } = require('../../services/session-runtime/application-service');
const { ResourceBroker } = require('../../services/session-runtime/resource-broker');
const { ensureSessionAttachmentAuthority } = require('../../services/projects/session-attachment-authority');
const { AttachmentAssetStore } = require('../../services/attachment-asset-store');
const { RuntimeStore } = require('../../services/session-runtime/store');
const { captureSessionRuntimeProviderRoute } = require('../../services/backend/session-runtime-provider-route');
const { retainManagedRuntimeController } = require('../../services/backend/chat-lifecycle-contracts');
const { createSessionAccess } = require('../../services/remote/remote-session-access');
const { createRemoteTurnAdapter } = require('../../services/remote/remote-turn-adapter');
const { createRemoteQueueAdapter, readRuns } = require('../../services/remote/remote-queue-adapter');
const { remoteError } = require('../../services/remote/remote-errors');
const { validateParams } = require('../../services/remote/remote-contracts');

const ACTOR = { device_id: 'phone_1' };
const FULL = { isFull: () => true, isChecked: () => true, demand: () => {} };
const NOT_FULL = { isFull: () => false, isChecked: () => false, demand: ({ off }) => { throw remoteError('desktop_only', off); } };

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

function harness(t) {
  const h = createAdapterHarness(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-remote-queue-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const started = [];
  h.service._startManagedSidecarChatStream = async (request) => {
    const lease = request.turnLease;
    started.push(request.prompt);
    const controller = new AbortController();
    h.service.sessionTurnActors.attachController(lease, controller);
    controller._runtimeCompletion = Promise.resolve({ status: 'completed', producerSettled: true, canonicalSettled: true });
    const result = retainManagedRuntimeController({ sessionId: h.sessionId, streamId: lease.identity.streamId }, controller);
    h.service.sessionTurnActors.release(lease, { status: 'completed' });
    return result;
  };
  const store = new RuntimeStore(root);
  const a = h.adapter;
  const scheduler = new SessionRuntimeScheduler({
    store, lanes: h.lanes,
    resolveRoute: (work) => a.resolveRoute(work), validateWork: (work, route) => a.validateWork(work, route),
    prepareCanonical: (work, route) => a.prepareCanonical(work, route),
    claimCanonical: (work, route) => a.claimCanonical(work, route),
    startProducer: (context) => a.startProducer(context), discardPending: (work) => a.discardPending(work),
  });
  h.lanes.onChange = () => scheduler.notifyLaneAvailability();
  const { service, sessionId } = h;
  service.sessionRuntime = new SessionRuntimeService({ store, scheduler, chatAdapter: a, resourceBroker: new ResourceBroker() });
  service.runtimeApplicationService = new RuntimeApplicationService({ getRuntime: () => service.sessionRuntime });
  const pushes = [];
  service.emitSessionsChanged = (payload) => pushes.push(payload);
  const sessionAccess = createSessionAccess({ backendService: service });
  const pictures = new AttachmentAssetStore({ rootDir: path.join(root, 'pictures') });
  service.attachmentAssetStore = pictures;
  // As remote-assets.js saves an upload: in Jenny's own store, allowed for this chat.
  async function savePictures(ids) {
    const saved = await Promise.all(ids.map((id) => pictures.saveImageBuffer(PNG, { displayName: `${id}.png`, sourceKind: 'clipboard' })));
    const authority = ensureSessionAttachmentAuthority(service);
    if (saved.length) authority.registerImportedAssets(authority.captureImportScope(sessionId), saved);
    return saved;
  }
  const released = [];
  const noted = [];
  const turns = createRemoteTurnAdapter({
    backendService: service, sessionAccess, onTurnStarted: (turn) => noted.push(turn),
    assets: { take: async (_actor, ids) => ({ attachments: await savePictures(ids), appendedText: '' }), release: (rows) => released.push(rows) },
  });
  const { handlers } = createRemoteQueueAdapter({ backendService: service, sessionAccess, turns });
  const lease = h.lanes.tryAcquireTurn({ sessionId: 'lane_holder', route: captureSessionRuntimeProviderRoute(service) }).lease;
  let requests = 0;
  const add = (text, authority = FULL, requestId = `req_${++requests}`) => handlers['chat.queue_add'](ACTOR, { session_id: sessionId, text }, { authority, requestId });
  return {
    ...h, store, handlers, pushes, noted, started, add,
    queue: (full = true) => readRuns(service, sessionId, { full }).queue,
    letGo: () => h.lanes.release(lease, { producerSettled: true }),
  };
}

const refused = (reason, detail) => (error) => error.reason === reason && (detail === undefined || error.detail === detail);

test('messages wait in order, are rewritten and taken back, and the rest are sent as they stand', async (t) => {
  const h = harness(t);
  const [first, second, third] = [await h.add('one'), await h.add('two'), await h.add('three')];
  assert.deepEqual(h.queue().map((row) => [row.work_id, row.text, row.state, row.can_edit]), [
    [first.work_id, 'one', 'waiting', true], [second.work_id, 'two', 'waiting', true], [third.work_id, 'three', 'waiting', true],
  ]);
  assert.equal(readRuns(h.service, h.sessionId).work, null, 'a waiting message is not the run that Pause acts on');
  assert.deepEqual(h.pushes[0], { session_ids: [h.sessionId], queue_changed: true });
  assert.equal(h.noted.length, 3);
  const shown = h.service.runtimeApplicationService.getWork({ work_id: first.work_id }).work;
  assert.deepEqual([shown.prompt_preview, shown.waiting_text], ['one', 'one'], 'the desktop shows its words too (LMS-06)');

  const edited = await h.handlers['chat.queue_edit'](ACTOR, {
    session_id: h.sessionId, work_id: second.work_id, expected_revision: h.queue()[1].revision, text: 'two, better',
  }, { authority: FULL });
  assert.equal(h.queue()[1].text, 'two, better');
  assert.equal(h.queue()[1].revision, edited.revision);
  await assert.rejects(h.handlers['chat.queue_edit'](ACTOR, {
    session_id: h.sessionId, work_id: second.work_id, expected_revision: second.revision, text: 'late',
  }, { authority: FULL }), refused('stale_approval', 'revision'));

  assert.deepEqual(await h.handlers['chat.queue_remove'](ACTOR, {
    session_id: h.sessionId, work_id: first.work_id, expected_revision: h.queue()[0].revision,
  }), { removed: true });
  assert.deepEqual(h.queue().map((row) => row.text), ['two, better', 'three']);

  // A rewritten message may run once its answer is out, which the runtime waits one turn of the loop for.
  await new Promise((resolve) => { setImmediate(resolve); });
  h.letGo();
  await waitFor(() => h.store.get(third.work_id).status === 'completed', 'the queue never ran');
  assert.deepEqual(h.started, ['two, better', 'three']);
  assert.deepEqual(h.queue(), []);
  await assert.rejects(h.handlers['chat.queue_remove'](ACTOR, {
    session_id: h.sessionId, work_id: third.work_id, expected_revision: 1,
  }), refused('invalid_request', 'not_waiting'));
});

test('a picture without words waits too, named by its file', async (t) => {
  const h = harness(t);
  validateParams('chat.queue_add', { session_id: 's1', text: '', attachment_ids: [`rasset_${'a'.repeat(32)}`] });
  await h.handlers['chat.queue_add'](ACTOR, { session_id: h.sessionId, text: '', attachment_ids: ['cat'] }, { authority: FULL, requestId: 'req_p' });
  const [row] = h.queue();
  assert.deepEqual([row.text, row.files, row.can_edit], ['', ['cat.png'], false]);
  await assert.rejects(h.add('  '), refused('invalid_request', 'empty_prompt'));
});

test('the same request sent again is one message', async (t) => {
  const h = harness(t);
  const one = await h.add('once', FULL, 'req_same');
  const two = await h.add('once', FULL, 'req_same');
  assert.equal(two.work_id, one.work_id);
  assert.equal(h.queue().length, 1);
});

test('without Full control: its own message can be rewritten, one from the PC cannot, and either can be taken back', async (t) => {
  const h = harness(t);
  const mine = await h.add('from the phone', NOT_FULL);
  assert.equal(h.store.get(mine.work_id).input.request.remoteControl, true);
  await h.service.sessionRuntime.submit({ sessionId: h.sessionId, prompt: 'from the PC', visiblePrompt: 'from the PC', preferredModel: 'fixture-model' }, { idempotencyKey: 'pc_1' });
  assert.deepEqual(h.queue(false).map((row) => [row.text, row.can_edit]), [['from the phone', true], ['from the PC', false]]);
  assert.deepEqual(h.queue(true).map((row) => row.can_edit), [true, true]);

  const [own, pc] = h.queue(false);
  const params = (row, text) => ({ session_id: h.sessionId, work_id: row.work_id, expected_revision: row.revision, ...(text ? { text } : {}) });
  await h.handlers['chat.queue_edit'](ACTOR, params(own, 'rewritten'), { authority: NOT_FULL });
  assert.equal(h.store.get(own.work_id).input.request.remoteControl, true, 'a rewrite stays a phone turn');
  await assert.rejects(h.handlers['chat.queue_edit'](ACTOR, params(pc, 'mine now'), { authority: NOT_FULL }), refused('desktop_only'));
  assert.equal(h.queue()[1].text, 'from the PC');
  await h.handlers['chat.queue_remove'](ACTOR, params(pc));
  assert.deepEqual(h.queue().map((row) => row.text), ['rewritten']);
});

test('a run of another chat and an empty text are refused', async (t) => {
  const h = harness(t);
  const one = await h.add('one');
  const other = h.service.sessionStore.createSession({ title: 'Other' }).id;
  const params = { work_id: one.work_id, expected_revision: one.revision };
  await assert.rejects(h.handlers['chat.queue_remove'](ACTOR, { session_id: other, ...params }), refused('not_found'));
  await assert.rejects(h.handlers['chat.queue_edit'](ACTOR, { session_id: h.sessionId, ...params, text: '  ' }, { authority: FULL }), refused('invalid_request', 'empty_prompt'));
  await assert.rejects(h.add('   '), refused('invalid_request', 'empty_prompt'));
  assert.deepEqual(h.queue().map((row) => row.text), ['one']);
});

const fromPc = (h, extra, key) => h.service.sessionRuntime.submit({
  sessionId: h.sessionId, prompt: 'from the PC', visiblePrompt: 'from the PC', preferredModel: 'fixture-model', ...extra,
}, { idempotencyKey: key });
const paramsOf = (h, row, text) => ({ session_id: h.sessionId, work_id: row.work_id, expected_revision: row.revision, ...(text ? { text } : {}) });

test('a message the PC queued with the computer on needs the check to be rewritten, whatever the chat says now', async (t) => {
  const h = harness(t);
  await fromPc(h, { toolPreferences: { families: { computer_use: true } } }, 'pc_computer');
  await fromPc(h, { toolPreferences: { families: {} } }, 'pc_plain');
  const asked = [];
  const authority = { ...FULL, demand: ({ off }) => { asked.push(off); if (off === 'computer_use') throw remoteError('check_needed'); } };
  const [computer, plain] = h.queue();
  await assert.rejects(h.handlers['chat.queue_edit'](ACTOR, paramsOf(h, computer, 'click there'), { authority }), refused('check_needed'));
  assert.equal(h.queue()[0].text, 'from the PC');
  await h.handlers['chat.queue_edit'](ACTOR, paramsOf(h, plain, 'better'), { authority });
  assert.deepEqual(asked, ['full_off', 'computer_use', 'full_off']);
});

test('what Jenny queued for herself is not a waiting message, and no phone can touch it', async (t) => {
  const h = harness(t);
  const own = await h.service.sessionRuntime.submitApplicationTurn({
    sessionId: h.sessionId, prompt: 'Internal instructions', visiblePrompt: 'Scheduled check', preferredModel: 'fixture-model', applicationTurn: 'scheduled_check',
  }, { idempotencyKey: 'own_check' });
  assert.ok(own.work_id, JSON.stringify(own));
  assert.deepEqual(readRuns(h.service, h.sessionId, { full: true }), { work: null, queue: [] });
  const row = { work_id: own.work_id, revision: own.revision };
  await assert.rejects(h.handlers['chat.queue_remove'](ACTOR, paramsOf(h, row)), refused('not_found'));
  await assert.rejects(h.handlers['chat.queue_edit'](ACTOR, paramsOf(h, row, 'mine'), { authority: FULL }), refused('not_found'));
  assert.equal(h.store.get(own.work_id).status, 'pending');
});

test('a message is shown by its visible words, and cannot be rewritten when the model gets more than those', async (t) => {
  const h = harness(t);
  await fromPc(h, { prompt: 'Long instructions of a command', visiblePrompt: '/review' }, 'pc_command');
  const [row] = h.queue();
  assert.deepEqual([row.text, row.can_edit], ['/review', false]);
  await assert.rejects(h.handlers['chat.queue_edit'](ACTOR, paramsOf(h, row, 'x'), { authority: FULL }), refused('invalid_request', 'cannot_edit'));
});

test('the list reads a message from the store once, until it changes', async (t) => {
  const h = harness(t);
  for (let index = 0; index < 3; index += 1) await h.add(`message ${index}`);
  h.queue();
  const real = h.store.get.bind(h.store);
  let reads = 0;
  h.store.get = (id) => { reads += 1; return real(id); };
  assert.equal(h.queue().length, 3);
  assert.equal(reads, 0);
  const [first] = h.queue();
  await h.handlers['chat.queue_edit'](ACTOR, paramsOf(h, first, 'changed'), { authority: FULL });
  reads = 0;
  assert.equal(h.queue()[0].text, 'changed');
  assert.equal(reads, 1);
});

test('JB-546: rewriting a message the PC queued is written into the Full-control log', async (t) => {
  const h = harness(t);
  await fromPc(h, {}, 'pc_logged');
  const used = [];
  const authority = { ...FULL, demand: ({ action }) => { if (action) used.push(action); } };
  await h.handlers['chat.queue_edit'](ACTOR, paramsOf(h, h.queue()[0], 'better'), { authority });
  assert.deepEqual(used, ['chat_edit']);
});
