// new-test-file: a new surface (message bookmarks, row 278) across the store, its schema step, archives and branches.
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');

const { ElectronSessionStore } = require('../services/backend/electron-session-store');
const { MAX_BOOKMARKS, automaticName, normalizeBookmarks } = require('../services/backend/session-bookmarks');
const { STORE_SCHEMA_VERSION, migrateStorePayload } = require('../services/backend/session-store-migrations');
const { exportSession, importSession } = require('../services/backend/session-export-import');
const { forkSession } = require('../services/backend/session-branching');
const { setMessageBookmark } = require('../services/backend/backend-sessions');
const { cleanupTrackedResources, trackDirectory } = require('./helpers/resource-cleanup');

test.afterEach(cleanupTrackedResources);

const AT = '2026-12-01T10:00:00.000Z';
function chat(count = 4) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-bookmarks-'));
  trackDirectory(folder);
  const storePath = path.join(folder, 'sessions.json');
  const store = new ElectronSessionStore(storePath);
  const { id } = store.createSession({ title: 'Tax' });
  for (let index = 0; index < count; index += 1) {
    store.appendMessage(id, { id: `m${index}`, role: index % 2 ? 'assistant' : 'user', content: `Message ${index}. More.`, timestamp: AT, status: 'complete' });
  }
  return { store, storePath, id, ids: () => (store.getSessionSummary(id).bookmarks || []).map((entry) => entry.message_id) };
}

test('a bookmark is stored on the chat, reaches its summary, survives a restart and does not move the chat up', () => {
  const { store, storePath, id } = chat();
  const before = store.getSessionSummary(id).updated_at;
  assert.equal(Object.hasOwn(store.getSessionSummary(id), 'bookmarks'), false, 'absent until there is one');
  const answer = store.setMessageBookmark(id, 'm1', { on: true });
  assert.equal(answer.ok, true);
  const [entry] = answer.session.bookmarks;
  assert.deepEqual({ ...entry, created_at: '' }, { message_id: 'm1', name: '', excerpt: 'Message 1.', role: 'assistant', message_at: AT, created_at: '' });
  assert.ok(Date.parse(entry.created_at));
  assert.equal(answer.session.updated_at, before);
  store.flush();
  const reopened = new ElectronSessionStore(storePath);
  assert.deepEqual(reopened.listSessions()[0].bookmarks, [entry], 'the list needs no transcript');
  assert.deepEqual(reopened.getSession(id).bookmarks, [entry]);
});

test('marking twice, renaming, going back to the automatic name, removing and Undo', () => {
  const { store, id, ids } = chat();
  store.setMessageBookmark(id, 'm1');
  store.setMessageBookmark(id, 'm1');
  assert.deepEqual(ids(), ['m1']);
  const name = (value) => store.setMessageBookmark(id, 'm1', { name: value }).session.bookmarks[0].name;
  assert.equal(name(`  Rates \n for ${'x'.repeat(100)}`).length, 80);
  assert.equal(name(''), '');
  const removed = store.getSessionSummary(id).bookmarks[0];
  assert.equal(store.setMessageBookmark(id, 'm1', { on: false }).ok, true);
  assert.equal(Object.hasOwn(store.getSessionSummary(id), 'bookmarks'), false);
  store.setMessageBookmark(id, 'm1', { on: true, name: 'Rates', created_at: removed.created_at });
  assert.deepEqual(store.getSessionSummary(id).bookmarks, [{ ...removed, name: 'Rates' }]);
});

test('an unknown message or chat, and the 101st bookmark, are refused; a generic patch cannot write the list', () => {
  const { store, id } = chat(MAX_BOOKMARKS + 1);
  assert.equal(store.setMessageBookmark(id, 'nope').reason, 'message_not_found');
  assert.equal(store.setMessageBookmark('nope', 'm1').reason, 'chat_not_found');
  for (let index = 0; index < MAX_BOOKMARKS; index += 1) assert.equal(store.setMessageBookmark(id, `m${index}`).ok, true);
  assert.equal(store.setMessageBookmark(id, `m${MAX_BOOKMARKS}`).reason, 'full');
  assert.equal(store.setMessageBookmark(id, 'm1', { name: 'Still renames' }).ok, true);
  store.updateSession(id, { bookmarks: [] });
  store.setSessionMeta(id, { bookmarks: [], pinned: true });
  assert.equal(store.getSessionSummary(id).bookmarks.length, MAX_BOOKMARKS);
});

test('editing a message drops its bookmark and those after it; sending it again unchanged keeps its own', () => {
  const { store, id, ids } = chat();
  for (const message of ['m0', 'm2', 'm3']) store.setMessageBookmark(id, message);
  store.truncateAfterMessage(id, 'm2', { replaceMessageContent: 'Message 2. More.' });
  assert.deepEqual(ids(), ['m0', 'm2']);
  const snapshot = store.conversationStore.getRollbackSnapshot(id);
  store.truncateAfterMessage(id, 'm2', { replaceMessageContent: 'Other words' });
  assert.deepEqual(ids(), ['m0']);
  store.conversationStore.restoreSnapshot(id, snapshot);
  assert.deepEqual(ids(), ['m0', 'm2'], 'a failed edit brings it back');
});

test('schema 31 opens as 32 with nothing changed', () => {
  const sessions = { s1: { id: 's1', title: 'Old', linked_session_ids: [], messages: [{ id: 'm', role: 'user' }] } };
  const migrated = migrateStorePayload({ schema_version: 31, sessions });
  assert.deepEqual([STORE_SCHEMA_VERSION, migrated.schema_version], [32, 32]);
  assert.deepEqual(migrated.sessions, sessions);
});

test('a trusted restore keeps bookmarks; an ordinary import and a branch start with none', () => {
  const { store, id } = chat();
  store.setMessageBookmark(id, 'm1', { name: 'Rates' });
  const exported = exportSession(store, id);
  assert.equal(JSON.parse(exported).session.bookmarks[0].name, 'Rates');
  const marks = (summary) => store.getSession(summary.id).bookmarks;
  assert.equal(marks(importSession(store, exported)), undefined);
  assert.equal(marks(importSession(store, exported, null, { trustedArchive: true, restoredSessionId: 'sess_restored' }))[0].name, 'Rates');
  assert.equal(marks(forkSession(store, id, 'm3')), undefined);
});

test('the kill switch refuses a change and leaves the stored ones', async () => {
  const { store, id, ids } = chat();
  const service = { sessionStore: store, featureFlags: {} };
  assert.equal((await setMessageBookmark(service, id, 'm1', { on: true })).ok, true);
  service.featureFlags.message_bookmarks = false;
  assert.deepEqual(await setMessageBookmark(service, id, 'm1', { on: false }), { ok: false, reason: 'disabled' });
  assert.deepEqual(ids(), ['m1']);
});

test('the automatic name is the first sentence as plain text', () => {
  for (const [content, name] of [
    ['## Tax rates\n\nThe rate is 24%.', 'Tax rates'],
    ['- **Pay** the [bill](https://x.test/a_b) today. Then rest.', 'Pay the bill today.'],
    ['```js\nconst a_b = 1;\n```', 'const a_b = 1;'],
    ['Version 1.15 is out! Get it.', 'Version 1.15 is out!'],
    ['   \n---\n', ''], ['', ''], [undefined, ''],
  ]) assert.equal(automaticName(content), name);
  const long = automaticName(`${'word '.repeat(40)}`);
  assert.ok(long.length <= 80 && long.endsWith('\u2026'));
});

test('a damaged list is cleaned, and a record read without its messages keeps its bookmarks', () => {
  const good = { message_id: 'a', name: '', excerpt: 'A', role: 'user', message_at: '', created_at: AT };
  assert.deepEqual(normalizeBookmarks([good, good, null, { ...good, message_id: 7 }, { ...good, message_id: 'b', role: 'tool' }]), [good]);
  assert.deepEqual(normalizeBookmarks([good], []), []);
  assert.deepEqual(normalizeBookmarks('x'), []);
});
