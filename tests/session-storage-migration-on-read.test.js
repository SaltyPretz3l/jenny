'use strict';
// new-test-file: session-storage-migration.test.js (876 lines) and electron-session-store-split-layout.test.js (583) have no room under 600.

// JB-442: a chat opened, edited or half migrated while the split-layout migration
// is pending goes through every schema step exactly once.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ElectronSessionStore, STORE_SCHEMA_VERSION } = require('../services/backend/electron-session-store');
const { SessionStorageBackend } = require('../services/backend/session-storage-backend');
const { repairIndexEntry } = require('../services/backend/session-journal-wiring');
const { cleanupTrackedResources, trackDirectory } = require('./helpers/resource-cleanup');

test.afterEach(async () => {
  await cleanupTrackedResources();
});

const VERSION = 3;

function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-migration-on-read-'));
  trackDirectory(root);
  return root;
}

function writeOldStore(rootDir, sessions, version) {
  fs.mkdirSync(rootDir, { recursive: true });
  const summaries = {};
  for (const session of sessions) {
    summaries[session.id] = { id: session.id, title: session.title };
    fs.writeFileSync(path.join(rootDir, `${session.id}.json`), JSON.stringify({ schema_version: version, session }));
  }
  fs.writeFileSync(path.join(rootDir, '_index.json'), JSON.stringify({ schema_version: version, sessions: summaries }));
}

// Every pass through the version 3 step adds one to `steps`, so a second pass shows.
function openBackend(rootDir) {
  return new SessionStorageBackend(rootDir, {
    schemaVersion: VERSION,
    migratePayload: (payload) => ({
      schema_version: VERSION,
      sessions: Object.fromEntries(Object.entries(payload.sessions).map(([id, session]) => [
        id, payload.schema_version < VERSION ? { ...session, steps: (session.steps || 0) + 1 } : session,
      ])),
    }),
    normalizeSession: (id, record) => ({ ...record, id }),
    summarizeSession: (session) => ({ id: session.id, title: session.title }),
    journal: { append: true },
  });
}

function oldChats(count) {
  return Array.from({ length: count }, (_, index) => ({ id: `chat_${index}`, title: `Chat ${index}`, body: 'old' }));
}

function fileOf(rootDir, id) {
  return JSON.parse(fs.readFileSync(path.join(rootDir, `${id}.json`), 'utf8'));
}

function stepsOf(backend) {
  return backend.getSessionIds().map((id) => backend.getSession(id).steps);
}

test('a chat of an old real schema opened before the migration is migrated once and stays the same', async () => {
  const root = makeRoot();
  // The v17 step makes a plugin chat a plain one, so a second pass over a migrated image chat shows.
  writeOldStore(path.join(root, 'sessions'), [{
    id: 'sess_image', title: 'Picture', session_type: 'image',
    created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
    image_config: { model_id: 'z-image-turbo', width: 1024, height: 1024, steps: 8 },
    messages: [{
      id: 'imgop_1', role: 'assistant', content: '', kind: 'image_operation', timestamp: '2026-01-01T00:00:00.000Z',
      image_operation: { operation_id: 'op1', status: 'done', width: 10, height: 10 },
    }],
  }], 16);
  const storePath = path.join(root, 'sessions.json');
  const store = new ElectronSessionStore(storePath);
  const opened = store.getSession('sess_image');
  assert.equal(opened.session_type, 'plugin');
  assert.equal(opened.session_incarnation, 'inc_plugin_sess_image');
  assert.equal(opened.messages[0].plugin_operation.status, 'succeeded');
  assert.equal((await store.runPendingMigrations()).success, true);
  assert.equal(fileOf(path.join(root, 'sessions'), 'sess_image').schema_version, STORE_SCHEMA_VERSION);
  const afterRun = store.getSession('sess_image');
  store.dispose();
  for (const name of ['first', 'second']) {
    const reopened = new ElectronSessionStore(storePath);
    assert.equal(reopened.hasPendingMigrations(), false);
    assert.deepEqual(reopened.getSession('sess_image'), afterRun, `${name} reopen`);
    reopened.dispose();
  }
});

test('a chat opened before the migration is cached migrated, and the migration does not repeat the step', async () => {
  const root = makeRoot();
  writeOldStore(root, oldChats(2), 1);
  const backend = openBackend(root);
  assert.equal(backend.getSession('chat_0').steps, 1);
  assert.equal((await backend.runPendingMigrations()).success, true);
  assert.deepEqual(stepsOf(backend), [1, 1]);
  backend.dispose();
  const reopened = openBackend(root);
  assert.deepEqual(stepsOf(reopened), [1, 1]);
  reopened.dispose();
});

test('a stop between the chat writes and the index write does not repeat the step at the next start', async () => {
  const root = makeRoot();
  writeOldStore(root, oldChats(2), 1);
  const stopped = openBackend(root);
  stopped.getSession('chat_0');
  stopped._indexStore.writeImmediate = () => { throw new Error('the app stopped here'); };
  assert.equal((await stopped.runPendingMigrations()).success, false);
  assert.equal(fileOf(root, 'chat_1').schema_version, VERSION);
  assert.equal(fileOf(root, '_index').schema_version, 1);

  const next = openBackend(root);
  assert.equal(next.hasPendingMigrations(), true);
  assert.equal((await next.runPendingMigrations()).success, true);
  assert.deepEqual(stepsOf(next), [1, 1]);
  next.dispose();
});

test('a chat not reached before a stop is migrated when it is read, also when the index is already current', () => {
  const root = makeRoot();
  writeOldStore(root, oldChats(2), 1);
  const stopped = openBackend(root);
  stopped.upsertSession('chat_0', { ...stopped.getSession('chat_0'), title: 'Renamed' });
  stopped.flushSession('chat_0'); // writes the index at the current version
  assert.equal(fileOf(root, 'chat_1').schema_version, 1);

  const next = openBackend(root);
  assert.equal(next.hasPendingMigrations(), false);
  assert.deepEqual(stepsOf(next), [1, 1]);
  assert.equal(next.getSession('chat_0').title, 'Renamed');
  next.dispose();
});

test('an index rebuilt from old chat files holds migrated chats', () => {
  const root = makeRoot();
  writeOldStore(root, oldChats(2), 1);
  fs.unlinkSync(path.join(root, '_index.json'));
  const backend = openBackend(root);
  assert.deepEqual(stepsOf(backend), [1, 1]);
  backend.dispose();
});

test('an edit made while the migration runs is kept after the chat left the cache', async () => {
  const root = makeRoot();
  writeOldStore(root, oldChats(40), 1);
  const backend = openBackend(root);
  const touch = backend._touchSession.bind(backend);
  let edited = '';
  backend._touchSession = (id) => {
    touch(id);
    if (edited) return;
    // The first chat was just written; edit one the migration read but has not written yet.
    edited = backend.getSessionIds().findLast((other) => other !== id);
    backend.upsertSession(edited, { ...backend.getSession(edited), body: 'edited' });
    backend.flushSession(edited);
    for (const other of backend.getSessionIds()) if (other !== edited) backend.getSession(other);
    assert.equal(backend._loadedSessions.has(edited), false, 'precondition: evicted');
  };
  assert.equal((await backend.runPendingMigrations({ batchSize: 1 })).success, true);
  assert.deepEqual([backend.getSession(edited).body, backend.getSession(edited).steps], ['edited', 1]);
  backend.dispose();
  const reopened = openBackend(root);
  assert.equal(reopened.getSession(edited).body, 'edited');
  assert.deepEqual(new Set(stepsOf(reopened)), new Set([1]));
  reopened.dispose();
});

for (const [when, arm] of [
  ['while the chat files are read', (backend) => { setImmediate(() => backend.dispose()); }],
  ['before the first file is read', (backend) => { queueMicrotask(() => backend.dispose()); }],
  ['between two chat writes', (backend) => {
    const touch = backend._touchSession.bind(backend);
    backend._touchSession = (id) => { touch(id); backend.dispose(); };
  }],
]) {
  test(`a store disposed ${when} writes nothing more and migrates at the next start`, async () => {
    const root = makeRoot();
    writeOldStore(root, oldChats(3), 1);
    const backend = openBackend(root);
    arm(backend);
    const result = await backend.runPendingMigrations({ batchSize: 1 });
    assert.equal(result.success, false);
    const versions = ['chat_0', 'chat_1', 'chat_2'].map((id) => fileOf(root, id).schema_version);
    assert.equal(versions.filter((version) => version === VERSION).length, when.startsWith('between') ? 1 : 0);
    assert.equal(fileOf(root, '_index').schema_version, 1);

    const next = openBackend(root);
    assert.equal(next.hasPendingMigrations(), true);
    assert.equal((await next.runPendingMigrations()).success, true);
    assert.deepEqual(stepsOf(next), [1, 1, 1]);
    next.dispose();
  });
}

test('an index entry repaired from an old chat file is that chat brought up to date', async () => {
  const root = makeRoot();
  const [chat] = oldChats(1);
  writeOldStore(root, [chat], VERSION);
  const backend = openBackend(root);
  backend._summarizeSession = (session) => ({ id: session.id, title: session.title, steps: session.steps });
  fs.writeFileSync(path.join(root, 'late.json'), JSON.stringify({ schema_version: VERSION - 1, session: { id: 'late', title: 'Late' } }));
  assert.equal(repairIndexEntry(backend, path.join(root, 'late.json')), true);
  assert.equal(backend._cachedIndex.sessions.late.steps, 1);
  backend.dispose?.();
});
