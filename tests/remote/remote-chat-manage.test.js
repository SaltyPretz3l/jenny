'use strict';

// Naming, filing and deleting chats from a phone, over the real chat store, and what runs beside a chat (row 277, G6,
// G9 to G11).
// new-test-file: two new surfaces (remote-chat-manage-adapter.js, remote-chat-work-adapter.js) that share one rig.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { ElectronSessionStore } = require('../../services/backend/electron-session-store');
const { createSessionAccess } = require('../../services/remote/remote-session-access');
const { createRemoteChatManageAdapter, UNDO_MS } = require('../../services/remote/remote-chat-manage-adapter');
const { createRemoteChatWorkAdapter } = require('../../services/remote/remote-chat-work-adapter');

const refused = (reason, detail) => (error) => error.reason === reason && (detail === undefined || error.detail === detail);
const settle = () => new Promise((resolve) => { setImmediate(resolve); });

function rig(t, { deleteAnswer = null, exportChat = undefined } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-remote-manage-'));
  const store = new ElectronSessionStore(path.join(root, 'sessions.json'), { writeDebounceMs: 0 });
  t.after(() => { store.dispose(); fs.rmSync(root, { recursive: true, force: true }); });
  const pushes = [];
  const deletes = [];
  const service = {
    activeStreams: new Map(),
    sessionStore: store,
    featureFlags: {},
    emitSessionsChanged: (payload) => pushes.push(payload),
    async renameSession(id, title) { return { data: store.renameSession(id, title) }; },
    async setSessionMeta(id, meta) { return store.setSessionMeta(id, meta); },
    async deleteSession(id, options) {
      deletes.push({ id, options });
      if (deleteAnswer) return deleteAnswer;
      store.deleteSession(id);
      return { object: 'session', id, deleted: true };
    },
  };
  const timers = [];
  const around = [];
  const access = createSessionAccess({ backendService: service });
  const adapter = createRemoteChatManageAdapter({
    backendService: service, sessionAccess: access,
    hideAround: (id, change) => { around.push([id, access.isVisible(id)]); change(); around.push([id, access.isVisible(id)]); },
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimer: (id) => { if (timers[id - 1]) timers[id - 1].fn = null; },
    ...(exportChat ? { exportChat } : {}),
  });
  const chat = (title = 'A chat') => {
    const { id } = store.createSession({ title });
    store.appendMessage(id, { id: `${id}_q`, role: 'user', content: 'Hello' });
    store.appendMessage(id, { id: `${id}_a`, role: 'assistant', content: 'Hi', status: 'complete' });
    return id;
  };
  const run = (operation, params) => adapter.handlers[operation]({}, params);
  return { store, service, access, adapter, run, chat, pushes, deletes, timers, around };
}

test('a chat is renamed, pinned and archived, and each change is told to the PC window', async (t) => {
  const h = rig(t);
  const id = h.chat();
  assert.equal((await h.run('chats.rename', { session_id: id, title: '  New\n name ' })).session.title, 'New name');
  assert.equal((await h.run('chats.pin', { session_id: id, on: true })).session.pinned, true);
  assert.equal((await h.run('chats.pin', { session_id: id, on: false })).session.pinned, false);
  assert.deepEqual(await h.run('chats.archive', { session_id: id, on: true }), { archived: true });
  assert.equal(h.access.isVisible(id), false);
  assert.deepEqual(h.access.listArchived().map((row) => row.id), [id]);
  await assert.rejects(h.run('chats.rename', { session_id: id, title: 'x' }), refused('not_found'), 'an archived chat takes nothing else');
  assert.deepEqual(await h.run('chats.archive', { session_id: id, on: false }), { archived: false });
  assert.equal(h.access.isVisible(id), true);
  assert.equal(h.pushes.length, 5);
});

test('a deleted chat is gone for every phone at once, comes back on Undo, and is deleted when the wait ends', async (t) => {
  const h = rig(t);
  const id = h.chat();
  assert.deepEqual(h.run('chats.delete', { session_id: id }), { undo_ms: UNDO_MS });
  assert.deepEqual(h.around, [[id, true], [id, false]]);
  assert.ok(h.store.getSessionSummary(id), 'nothing is deleted yet');
  assert.throws(() => h.run('chats.delete', { session_id: id }), refused('not_found'));
  assert.deepEqual(h.run('chats.delete_undo', { session_id: id }), { kept: true });
  assert.equal(h.access.isVisible(id), true);
  assert.equal(h.timers[0].fn, null);

  h.run('chats.delete', { session_id: id });
  h.timers[1].fn();
  await settle();
  assert.equal(h.deletes.length, 1);
  assert.equal(h.deletes[0].options.onlyIfIdle, true);
  assert.equal(typeof h.deletes[0].options.expectedUpdatedAt, 'string');
  assert.equal(h.store.getSessionSummary(id), null);
  assert.throws(() => h.run('chats.delete_undo', { session_id: id }), refused('not_found'));
});

test('a chat where something still waits is not deleted, and says so at once', (t) => {
  const h = rig(t);
  const id = h.chat();
  h.service.sessionRuntime = { hasSessionWork: () => true };
  assert.throws(() => h.run('chats.delete', { session_id: id }), refused('session_busy', 'waiting'));
  assert.equal(h.timers.length, 0);
  assert.equal(h.access.isVisible(id), true);
});

test('a chat the store will not delete, or whose wait Remote Control cut short, is kept and shown again', async (t) => {
  const h = rig(t, { deleteAnswer: { deleted: false, reason: 'session_changed' } });
  const id = h.chat();
  h.run('chats.delete', { session_id: id });
  h.timers[0].fn();
  await settle();
  assert.equal(h.access.isVisible(id), true);
  h.run('chats.delete', { session_id: id });
  h.adapter.dispose();
  assert.equal(h.access.isVisible(id), true);
  assert.equal(h.timers[1].fn, null);
  assert.equal(h.deletes.length, 1);
});

test("Jenny's own chat is neither archived nor deleted, and a locked-down chat does not exist", async (t) => {
  const h = rig(t);
  const id = h.chat();
  const summary = h.store.getSessionSummary.bind(h.store);
  let extra = { session_role: 'primary' };
  h.store.getSessionSummary = (wanted) => ({ ...summary(wanted), ...extra });
  await assert.rejects(h.run('chats.archive', { session_id: id, on: true }), refused('invalid_request', 'primary_chat'));
  assert.throws(() => h.run('chats.delete', { session_id: id }), refused('invalid_request', 'primary_chat'));
  extra = { lockdown: true };
  assert.throws(() => h.run('chats.delete', { session_id: id }), refused('not_found'));
  for (const [operation, params] of [['chats.rename', { title: 'x' }], ['chats.pin', { on: true }], ['chats.archive', { on: false }],
    ['chats.move', { project_id: 'p' }], ['chats.branch', { message_id: 'm' }], ['chats.export', {}]]) {
    await assert.rejects(h.run(operation, { session_id: id, ...params }), refused('not_found'), operation);
  }
});

test('a chat that is answering is not deleted or branched; moving says why it cannot', async (t) => {
  const h = rig(t);
  const id = h.chat();
  h.service.projectApplicationService = { answer: null, async assignSessionProject(payload) { this.asked = payload; return this.answer; } };
  h.service.projectApplicationService.answer = { ok: false, error: { reason: 'project_not_found' } };
  await assert.rejects(h.run('chats.move', { session_id: id, project_id: 'p1' }), refused('invalid_request', 'cannot_move'));
  h.service.projectApplicationService.answer = { ok: false, error: { reason: 'session_busy' } };
  await assert.rejects(h.run('chats.move', { session_id: id, project_id: 'p1' }), refused('session_busy'));
  h.service.projectApplicationService.answer = { ok: true };
  assert.equal((await h.run('chats.move', { session_id: id, project_id: 'p1' })).session.session_id, id);
  assert.deepEqual(h.service.projectApplicationService.asked, { project_id: 'p1', session_id: id });
  // A chat that runs in Auto gets another project's files only after the check (JB-559).
  h.store.updateSession(id, { run_mode: 'auto' });
  await assert.rejects(h.run('chats.move', { session_id: id, project_id: 'p2' }), refused('desktop_only', 'full_off'));
  assert.equal(h.service.projectApplicationService.asked.project_id, 'p1');
  h.service.activeStreams.set('s', { sessionId: id });
  h.store.getActiveTurn = () => ({ stream_id: 's', status: 'streaming', started_at: new Date().toISOString() });
  assert.throws(() => h.run('chats.delete', { session_id: id }), refused('session_busy'));
  await assert.rejects(h.run('chats.branch', { session_id: id, message_id: `${id}_a` }), refused('session_busy'));
});

test('a branch is a new chat up to that message, and a copy holds the whole chat', async (t) => {
  const h = rig(t);
  const id = h.chat('Plans: v1/2?');
  const { session } = await h.run('chats.branch', { session_id: id, message_id: `${id}_q` });
  assert.notEqual(session.session_id, id);
  assert.equal(h.store.peekSessionMessages(session.session_id).filter((row) => row.role === 'assistant').length, 0);
  await assert.rejects(h.run('chats.branch', { session_id: id, message_id: 'nope' }), refused('invalid_request', 'cannot_branch'));
  const copy = await h.run('chats.export', { session_id: id });
  assert.equal(copy.file_name, 'Plans v1 2.json');
  assert.match(copy.text, /Hello/);
  const big = rig(t, { exportChat: async () => 'x'.repeat(16 * 1024 * 1024 + 1) });
  await assert.rejects(big.run('chats.export', { session_id: big.chat() }), refused('payload_too_large'));
});

test('helpers and jobs: only what the page shows is sent, and a stop reaches only this chat\'s own', async (t) => {
  const h = rig(t);
  const id = h.chat();
  const stopped = [];
  h.service.subagentControl = {
    listHelpers: () => ({ ok: true, helpers: [{ helperSessionId: 'h1', title: 'Look', state: 'running', model: 'm', lastStep: { tool: 'read_file', summary: 'Reading' }, startedAt: '2026-12-24T10:00:00.000Z', endedAt: null, secret: 'x' }] }),
    stopHelperSession: async (payload) => { stopped.push(payload); return { ok: true }; },
  };
  h.service.backgroundJobTracker = {
    getSessionJobs: () => [{ jobId: 'j1', command: 'npm run dev', state: 'running', startedAtMs: 5, endedAtMs: null, exitCode: null, pid: 77, serving: { port: 3000, url: 'http://127.0.0.1:3000/?token=abc' } }],
    killJob: async () => ({ ok: false, reason: 'not_running' }),
  };
  const { handlers } = createRemoteChatWorkAdapter({ backendService: h.service, sessionAccess: h.access });
  const seen = handlers['chat.work']({}, { session_id: id });
  assert.deepEqual(seen.helpers, [{ helper_id: 'h1', title: 'Look', state: 'running', model: 'm', step: 'Reading', started_at: Date.parse('2026-12-24T10:00:00.000Z'), ended_at: null, can_stop: true }]);
  assert.deepEqual(seen.jobs, [{ job_id: 'j1', command: 'npm run dev', state: 'running', started_at: 5, ended_at: null, exit_code: null, address: 'localhost:3000', can_stop: true }]);
  assert.deepEqual(await handlers['chat.helper_stop']({}, { session_id: id, helper_id: 'h1' }), { stopping: true });
  await assert.rejects(handlers['chat.helper_stop']({}, { session_id: id, helper_id: 'h2' }), refused('not_found'));
  await assert.rejects(handlers['chat.job_stop']({}, { session_id: id, job_id: 'j9' }), refused('not_found'));
  await assert.rejects(handlers['chat.job_stop']({}, { session_id: id, job_id: 'j1' }), refused('invalid_request', 'not_running'));
  assert.deepEqual(stopped, [{ helperSessionId: 'h1' }]);
});

test('summarizing answers at once, is asked for once, and tells how it ended', async (t) => {
  const h = rig(t);
  const id = h.chat();
  let finish;
  let asked = 0;
  h.service.compactContextNow = () => { asked += 1; return new Promise((resolve) => { finish = resolve; }); };
  const { handlers } = createRemoteChatWorkAdapter({ backendService: h.service, sessionAccess: h.access });
  const state = () => handlers['chat.work']({}, { session_id: id }).compact;
  assert.deepEqual(state(), { state: '', reason: '' });
  assert.deepEqual(handlers['chat.compact']({}, { session_id: id }), { state: 'running' });
  handlers['chat.compact']({}, { session_id: id });
  await settle();
  assert.equal(asked, 1);
  finish({ status: 'error', reason: 'session_busy' });
  await settle();
  assert.deepEqual(state(), { state: 'failed', reason: 'session_busy' });
  handlers['chat.compact']({}, { session_id: id });
  await settle();
  finish({ status: 'ok', compacted: false, snapshot_persisted: false });
  await settle();
  assert.deepEqual(state(), { state: 'failed', reason: 'nothing_to_do' });
  handlers['chat.compact']({}, { session_id: id });
  await settle();
  finish({ status: 'ok', compacted: true, snapshot_persisted: true });
  await settle();
  assert.deepEqual(state(), { state: 'done', reason: '' });
  assert.deepEqual(h.pushes.at(-1), { session_ids: [id], messages_changed: true });
});
