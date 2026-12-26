'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  ElectronSessionStore,
  STORE_SCHEMA_VERSION,
  normalizeSession,
  normalizeSessionType,
  sessionAllowsChatSend,
} = require('../services/backend/electron-session-store');
const {
  migrateStorePayload,
  repairSessionForV17,
  repairSessionForV18,
} = require('../services/backend/session-store-migrations');
const {
  CHAT_SESSION_TYPE,
  OFFICIAL_IMAGE_PROVIDER,
  PLUGIN_OPERATION_SESSION_MAX_BYTES,
  PLUGIN_SESSION_TYPE,
  createOfficialImagePluginSession,
  enforcePluginOperationMetadataBudget,
  normalizeImageConfig,
  normalizeHelperMeta,
  normalizeHelperWriteState,
  normalizePluginSession,
  normalizePromotedFrom,
} = require('../services/backend/session-type');
const { cleanupTrackedResources, trackDirectory } = require('./helpers/resource-cleanup');

const IMAGE_CONFIG = Object.freeze({
  model_id: 'HiDream-ai/HiDream-O1-Image',
  resolution: '2048x2048',
  steps: 50,
});

test.afterEach(async () => cleanupTrackedResources());

function makeUserDataDir(prefix) {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  trackDirectory(userDataPath);
  fs.mkdirSync(path.join(userDataPath, 'sessions'), { recursive: true });
  return userDataPath;
}

function officialPluginSession(state = IMAGE_CONFIG) {
  return createOfficialImagePluginSession(state);
}

test('only chat/plugin types remain live at the current store schema', () => {
  assert.equal(normalizeSessionType('chat'), CHAT_SESSION_TYPE);
  assert.equal(normalizeSessionType('plugin'), PLUGIN_SESSION_TYPE);
  assert.equal(normalizeSessionType('image'), PLUGIN_SESSION_TYPE);
  for (const value of [undefined, null, '', 'video', 0, {}, []]) {
    assert.equal(normalizeSessionType(value), CHAT_SESSION_TYPE);
  }
});

test('legacy image config validation remains bounded for migration/adoption only', () => {
  assert.deepEqual(normalizeImageConfig(IMAGE_CONFIG), IMAGE_CONFIG);
  assert.deepEqual(normalizeImageConfig({ modelId: 'm', resolution: '1440X2560', steps: 8 }), {
    model_id: 'm', resolution: '1440x2560', steps: 8,
  });
  for (const value of [null, [], 'bad', { ...IMAGE_CONFIG, steps: 0 },
    { ...IMAGE_CONFIG, resolution: '2048*2048' }, { ...IMAGE_CONFIG, model_id: '' }]) {
    assert.equal(normalizeImageConfig(value), null);
  }
});

test('plugin session normalization is idempotent, bounded, and future-version fail-closed', () => {
  const normalized = normalizePluginSession(officialPluginSession());
  assert.deepEqual(normalized, officialPluginSession());
  assert.deepEqual(normalizePluginSession(normalized), normalized);
  assert.equal(normalizePluginSession({ ...normalized, schema_version: 2 }), null);
  assert.equal(normalizePluginSession({ ...normalized, state: { value: 'x'.repeat(17 * 1024) } }), null);
  assert.equal(normalizePluginSession({ ...normalized, state_revision: -1 }), null);
});

test('normalization adopts a legacy image row into the official provider', () => {
  const session = normalizeSession('legacy-image', {
    title: 'Image', session_type: 'image', image_config: IMAGE_CONFIG,
  });
  assert.equal(session.session_type, PLUGIN_SESSION_TYPE);
  assert.deepEqual(session.plugin_session, officialPluginSession());
  assert.equal(Object.hasOwn(session, 'image_config'), false);
  assert.deepEqual(normalizeSession('legacy-image', session), session);
});

test('chat-send admission rejects plugin sessions and unknown input stays chat-compatible', () => {
  const chat = normalizeSession('chat', { title: 'Chat' });
  const plugin = normalizeSession('plugin', {
    title: 'Image', session_type: 'plugin', plugin_session: officialPluginSession(),
  });
  assert.equal(sessionAllowsChatSend(chat), true);
  assert.equal(sessionAllowsChatSend(plugin), false);
  assert.equal(sessionAllowsChatSend(null), true);
});

test('v17 repair remains stable and v18 converts every image terminal shape to readable text', () => {
  const base = repairSessionForV17({ title: 'Legacy', messages: [] });
  assert.equal(base.session_type, 'chat');
  const migrated = repairSessionForV18({
    title: 'Image work',
    session_type: 'image',
    image_config: IMAGE_CONFIG,
    messages: [
      { id: 'ok', role: 'assistant', kind: 'image_operation', image_operation: {
        operation_id: 'op_ok', status: 'succeeded', width: 2048, height: 2048, seed: 42,
      }, attachments: [{ id: 'image-1', kind: 'image' }] },
      { id: 'failed', role: 'assistant', image_operation: {
        operation_id: 'op_failed', status: 'failed', error_code: 'worker_failed',
      } },
      { id: 'cancelled', role: 'assistant', image_operation: {
        operation_id: 'op_cancelled', status: 'cancelled',
      } },
      { id: 'running', role: 'assistant', image_operation: {
        operation_id: 'op_running', status: 'running',
      } },
    ],
  });
  assert.equal(migrated.session_type, PLUGIN_SESSION_TYPE);
  assert.deepEqual(migrated.plugin_session.state, IMAGE_CONFIG);
  assert.match(migrated.messages[0].content, /2048.*2048.*seed 42/);
  assert.equal(migrated.messages[0].attachments[0].id, 'image-1');
  assert.match(migrated.messages[1].content, /failed \(worker_failed\)/);
  assert.equal(migrated.messages[2].content, 'Image generation was cancelled.');
  assert.equal(migrated.messages[3].content, 'Image generation was interrupted before it finished.');
  assert.deepEqual(repairSessionForV18(migrated), migrated);
});

test('v17 store migration is idempotent and preserves chat rows while adopting images', () => {
  const payload = {
    schema_version: 17,
    sessions: {
      chat: { id: 'chat', title: 'Chat', session_type: 'chat', messages: [{ id: 'm', role: 'user', content: 'hi' }] },
      image: { id: 'image', title: 'Image', session_type: 'image', image_config: IMAGE_CONFIG, messages: [] },
    },
  };
  const migrated = migrateStorePayload(payload, { normalizeMessage: (message) => message });
  assert.equal(migrated.schema_version, STORE_SCHEMA_VERSION);
  assert.equal(migrated.sessions.chat.session_type, CHAT_SESSION_TYPE);
  assert.deepEqual(migrated.sessions.chat.messages, payload.sessions.chat.messages);
  assert.equal(migrated.sessions.chat.plugin_session, null);
  assert.equal(migrated.sessions.image.session_type, PLUGIN_SESSION_TYPE);
  assert.deepEqual(migrated.sessions.image.plugin_session.state, IMAGE_CONFIG);
  assert.match(migrated.sessions.image.session_incarnation, /^inc_plugin_/);
  assert.deepEqual(migrateStorePayload(migrated), migrated);
});

test('metadata pressure strips oldest terminal metadata without deleting text or attachments', () => {
  const messages = [];
  for (let index = 0; index < 3_000; index += 1) {
    messages.push({
      id: `message-${index}`,
      role: 'assistant',
      content: `Readable result ${index}`,
      attachments: [{ id: `attachment-${index}` }],
      plugin_operation: {
        operation_id: `operation_${index}`,
        attempt: 1,
        action_id: 'generate',
        status: 'failed',
        reason_code: `failure_${index}`,
      },
    });
  }
  const bounded = enforcePluginOperationMetadataBudget(messages);
  assert.equal(bounded.length, messages.length);
  assert.equal(bounded[0].plugin_operation, undefined);
  assert.equal(bounded[0].content, 'Readable result 0');
  assert.equal(bounded[0].attachments[0].id, 'attachment-0');
  const metadataBytes = bounded.reduce((total, message) => total
    + (message.plugin_operation
      ? Buffer.byteLength(JSON.stringify(message.plugin_operation), 'utf8') : 0), 0);
  assert.ok(metadataBytes <= PLUGIN_OPERATION_SESSION_MAX_BYTES);
});

test('create and reload preserve the explicit plugin authority tuple and state', () => {
  const userDataPath = makeUserDataDir('jenny-session-type-v18-');
  const storePath = path.join(userDataPath, 'sessions.json');
  const store = new ElectronSessionStore(storePath);
  const chat = store.createSession({ title: 'Chat' });
  assert.equal(chat.session_type, CHAT_SESSION_TYPE);
  const plugin = store.createSession({
    title: 'Image', sessionType: 'plugin', pluginSession: officialPluginSession(),
  });
  assert.equal(plugin.session_type, PLUGIN_SESSION_TYPE);
  store.flush();
  store.dispose();

  const reopened = new ElectronSessionStore(storePath);
  const record = reopened.getSession(plugin.id);
  assert.deepEqual(record.plugin_session, officialPluginSession());
  assert.equal(reopened.getSession(chat.id).plugin_session, null);
  assert.deepEqual(record.plugin_session.publisher_id, OFFICIAL_IMAGE_PROVIDER.publisher_id);
  reopened.dispose();
});

// ---- Row 257 checkpoint 1A: the durable helper session type (session schema 31) ----

const HELPER_META = Object.freeze({
  schema_version: 1,
  helper_id: 'helper_1',
  parent_session_id: 'sess_parent',
  root_run_id: 'run_1',
  depth: 1,
  specialist_ref: null,
  promoted_from: null,
});

function openStore(userDataPath, options = {}) {
  return new ElectronSessionStore(path.join(userDataPath, 'sessions.json'), options);
}

test('createSessionWithId creates a helper row that keeps its type and bounded meta across reopen', () => {
  const userDataPath = makeUserDataDir('jenny-helper-session-');
  const store = openStore(userDataPath);
  const summary = store.createSessionWithId('helper_a', {
    title: 'Helper', sessionType: 'helper', helperMeta: { ...HELPER_META, ignored_key: 'x' },
  });
  assert.equal(summary.session_type, 'helper');
  assert.deepEqual(summary.helper_meta, normalizeHelperMeta(HELPER_META));
  const record = store.getSession('helper_a');
  assert.deepEqual([record.session_type, record.session_role ?? null, record.general_scratch_enabled ?? null], ['helper', null, null]);
  store.flush();
  store.dispose();

  const reopened = openStore(userDataPath);
  const loaded = reopened.getSession('helper_a');
  assert.equal(loaded.session_type, 'helper');
  assert.deepEqual(loaded.helper_meta, normalizeHelperMeta(HELPER_META));
  assert.equal(Object.hasOwn(loaded.helper_meta, 'ignored_key'), false);
  reopened.dispose();
});

test('a helper without valid helperMeta is refused and nothing is created', () => {
  const store = openStore(makeUserDataDir('jenny-helper-refused-'));
  for (const helperMeta of [undefined, null, 'x', {}, { ...HELPER_META, depth: 0 }, { ...HELPER_META, parent_session_id: '' }]) {
    assert.equal(store.createSessionWithId('helper_bad', { sessionType: 'helper', helperMeta }), null);
  }
  assert.equal(store.getSession('helper_bad'), null);
  assert.deepEqual(store.getSessionIds(), []);
  store.dispose();
});

test('createSession (the IPC path) can never create a helper and helperMeta is ignored on other types', () => {
  const store = openStore(makeUserDataDir('jenny-helper-ipc-'));
  assert.equal(store.createSession({ sessionType: 'helper' }), null);
  assert.equal(store.createSession({ sessionType: 'helper', helperMeta: HELPER_META }), null);
  const chat = store.createSession({ title: 'Chat', helperMeta: HELPER_META });
  assert.equal(chat.session_type, 'chat');
  const viaId = store.createSessionWithId('chat_b', { title: 'Chat B', helperMeta: HELPER_META });
  assert.equal(viaId.session_type, 'chat');
  assert.deepEqual(store.getSessionIds().sort(), [chat.id, 'chat_b'].sort());
  for (const id of [chat.id, 'chat_b']) assert.equal(Object.hasOwn(store.getSession(id), 'helper_meta'), false);
  store.dispose();
});

test('updateSession cannot change a session type or helper meta in either direction', () => {
  const store = openStore(makeUserDataDir('jenny-helper-update-'));
  store.createSessionWithId('helper_u', { sessionType: 'helper', helperMeta: HELPER_META });
  const chat = store.createSession({ title: 'Chat' });
  store.updateSession('helper_u', { session_type: 'chat', helper_meta: null, title: 'Renamed' });
  const helper = store.getSession('helper_u');
  assert.deepEqual([helper.session_type, helper.title], ['helper', 'Renamed']);
  assert.deepEqual(helper.helper_meta, normalizeHelperMeta(HELPER_META));
  store.updateSession(chat.id, { session_type: 'helper', helper_meta: { ...HELPER_META, helper_id: 'helper_2' } });
  const stillChat = store.getSession(chat.id);
  assert.equal(stillChat.session_type, 'chat');
  assert.equal(Object.hasOwn(stillChat, 'helper_meta'), false);
  store.dispose();
});

test('a stored helper row with garbage helper_meta loads as a helper with null meta, never a chat', () => {
  const userDataPath = makeUserDataDir('jenny-helper-garbage-');
  const store = openStore(userDataPath, { sessionJournal: false });
  store.createSessionWithId('helper_g', { sessionType: 'helper', helperMeta: HELPER_META });
  store.flush();
  store.dispose();
  const file = path.join(userDataPath, 'sessions', 'helper_g.json');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(raw.session.helper_meta.helper_id, 'helper_1');
  raw.session.helper_meta = { schema_version: 1, helper_id: ['nope'], depth: 'deep' };
  fs.writeFileSync(file, JSON.stringify(raw));

  const reopened = openStore(userDataPath, { sessionJournal: false });
  const loaded = reopened.getSession('helper_g');
  assert.equal(loaded.session_type, 'helper');
  assert.equal(loaded.helper_meta, null);
  assert.equal(normalizeSession('x', { session_type: 'helper', helper_meta: 'garbage' }).helper_meta, null);
  assert.equal(normalizeSession('x', { session_type: 'helper' }).session_type, 'helper');
  reopened.dispose();
});

test('chat and plugin rows carry no helper_meta key through a round trip', () => {
  const userDataPath = makeUserDataDir('jenny-helper-chat-keys-');
  const store = openStore(userDataPath, { sessionJournal: false });
  const chat = store.createSession({ title: 'Chat' });
  const plugin = store.createSession({ title: 'Image', sessionType: 'plugin', pluginSession: officialPluginSession() });
  store.flush();
  store.dispose();
  const reopened = openStore(userDataPath, { sessionJournal: false });
  for (const id of [chat.id, plugin.id]) {
    assert.equal(Object.hasOwn(reopened.getSession(id), 'helper_meta'), false);
    assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(path.join(userDataPath, 'sessions', `${id}.json`), 'utf8')).session, 'helper_meta'), false);
  }
  assert.equal(Object.hasOwn(normalizeSession('c', { helper_meta: HELPER_META }), 'helper_meta'), false);
  reopened.dispose();
});

test('the summary of a helper carries helper_meta and the summary of a chat or plugin does not', () => {
  const store = openStore(makeUserDataDir('jenny-helper-summary-'));
  store.createSessionWithId('helper_s', { sessionType: 'helper', helperMeta: HELPER_META });
  const chat = store.createSession({ title: 'Chat' });
  const plugin = store.createSession({ title: 'Image', sessionType: 'plugin', pluginSession: officialPluginSession() });
  const listed = new Map(store.listSessions().map((entry) => [entry.id, entry]));
  assert.deepEqual(listed.get('helper_s').helper_meta, normalizeHelperMeta(HELPER_META));
  assert.equal(Object.hasOwn(store.getSessionSummary('helper_s'), 'helper_meta'), true);
  for (const id of [chat.id, plugin.id]) {
    assert.equal(Object.hasOwn(listed.get(id), 'helper_meta'), false);
    assert.equal(Object.hasOwn(store.getSessionSummary(id), 'helper_meta'), false);
  }
  store.dispose();
});

test('the conversation-store port cannot create a helper from patch keys, only from options.helperMeta', () => {
  const store = openStore(makeUserDataDir('jenny-helper-port-'));
  const port = store.conversationStore;
  const viaPatch = port.createSession('port_patch', {
    title: 'Patch', sessionType: 'helper', session_type: 'helper', helperMeta: HELPER_META,
    helper_meta: HELPER_META, pluginSession: officialPluginSession(), plugin_session: officialPluginSession(),
  });
  assert.equal(viaPatch.ok, true);
  assert.equal(store.getSession('port_patch').session_type, 'chat');
  assert.equal(Object.hasOwn(store.getSession('port_patch'), 'helper_meta'), false);
  assert.equal(store.getSession('port_patch').plugin_session, null);

  const created = port.createSession('port_helper', { title: 'Helper' }, { helperMeta: HELPER_META });
  assert.equal(created.ok, true);
  assert.equal(store.getSession('port_helper').session_type, 'helper');
  assert.deepEqual(store.getSession('port_helper').helper_meta, normalizeHelperMeta(HELPER_META));

  for (const helperMeta of [null, {}, { ...HELPER_META, root_run_id: '' }]) {
    const refused = port.createSession('port_bad', { title: 'Bad' }, { helperMeta });
    assert.deepEqual([refused.ok, refused.reason], [false, 'helper_meta_invalid']);
  }
  assert.equal(store.getSession('port_bad'), null);
  store.dispose();
});

test('a schema 30 payload migrates to schema 31 with every existing row otherwise unchanged', () => {
  assert.equal(STORE_SCHEMA_VERSION, 31);
  const payload = {
    schema_version: 30,
    sessions: {
      c1: { id: 'c1', title: 'Chat', session_type: 'chat', linked_session_ids: [], messages: [{ id: 'm', role: 'user', content: 'hi' }] },
      p1: { id: 'p1', title: 'Image', session_type: 'plugin', session_incarnation: 'inc_plugin_p1', plugin_session: officialPluginSession(), linked_session_ids: [], messages: [] },
      h1: { id: 'h1', title: 'Helper', session_type: 'helper', helper_meta: normalizeHelperMeta(HELPER_META), linked_session_ids: [], messages: [] },
    },
  };
  const before = JSON.stringify(payload);
  const migrated = migrateStorePayload(payload);
  assert.equal(JSON.stringify(payload), before, 'the input is not mutated');
  assert.equal(migrated.schema_version, 31);
  assert.deepEqual(migrated.sessions, payload.sessions);
  assert.equal(migrated.sessions.h1.session_type, 'helper');
  for (const id of ['c1', 'p1']) assert.equal(Object.hasOwn(migrated.sessions[id], 'helper_meta'), false);
  assert.deepEqual(migrateStorePayload(migrated), migrated);
});

// ---- Row 257 checkpoint 2F: a promoted helper is a chat with an origin breadcrumb (no schema bump) ----

const PROMOTED_FROM = Object.freeze({ helper_id: 'helper_1', origin_session_id: 'sess_parent', promoted_at: '2026-12-21T10:00:00.000Z' });

test('a chat keeps a valid promoted_from; a bad one is dropped, never thrown, and other types never carry it', () => {
  assert.deepEqual(normalizeSession('c', { session_type: 'chat', promoted_from: { ...PROMOTED_FROM, extra: 'x' } }).promoted_from, PROMOTED_FROM);
  for (const bad of [null, 'x', [], {}, { ...PROMOTED_FROM, helper_id: 'bad id' }, { ...PROMOTED_FROM, origin_session_id: '' },
    { ...PROMOTED_FROM, promoted_at: 'later' }, { ...PROMOTED_FROM, promoted_at: `2026-12-21T10:00:00.000Z${'0'.repeat(40)}` }]) {
    assert.equal(Object.hasOwn(normalizeSession('c', { session_type: 'chat', promoted_from: bad }), 'promoted_from'), false, JSON.stringify(bad));
  }
  for (const type of ['helper', 'plugin']) {
    assert.equal(Object.hasOwn(normalizeSession('x', { session_type: type, helper_meta: HELPER_META, promoted_from: PROMOTED_FROM }), 'promoted_from'), false, type);
  }
  assert.equal(normalizePromotedFrom(PROMOTED_FROM).helper_id, 'helper_1');
  assert.equal(normalizePromotedFrom({ ...PROMOTED_FROM, helper_id: 'bad id' }), null);
  assert.equal(normalizeHelperMeta({ ...HELPER_META, promoted_from: { ...PROMOTED_FROM, promoted_at: 'later' } }), null, 'one validation for both');
});

test('an older reader of a promoted chat sees an ordinary chat: an unknown or bad breadcrumb is dropped on read and write', () => {
  const userDataPath = makeUserDataDir('jenny-promoted-reader-');
  const store = openStore(userDataPath, { sessionJournal: false });
  const chat = store.createSession({ title: 'Was a helper' });
  store.flush();
  store.dispose();
  const file = path.join(userDataPath, 'sessions', `${chat.id}.json`);
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  raw.session.promoted_from = { helper_id: ['nope'], origin_session_id: 7 };
  fs.writeFileSync(file, JSON.stringify(raw));
  const reopened = openStore(userDataPath, { sessionJournal: false });
  const loaded = reopened.getSession(chat.id);
  assert.deepEqual([loaded.session_type, Object.hasOwn(loaded, 'promoted_from')], ['chat', false]);
  assert.equal(Object.hasOwn(reopened.getSessionSummary(chat.id), 'promoted_from'), false);
  reopened.renameSession(chat.id, 'Renamed');
  reopened.flush();
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(file, 'utf8')).session, 'promoted_from'), false, 'a write drops it');
  reopened.dispose();
});

test('a merged helper keeps only safe relative paths, and says when its list is not whole', () => {
  const read = (extra) => normalizeHelperWriteState({ outcome: 'merged', files: 2, ...extra });
  assert.deepEqual(read({}), { confirmed_at: null, files: 2, outcome: 'merged' }, 'an older record stays as it was');
  assert.deepEqual(read({ paths: ['a.txt', 'dir/b c.txt'] }).paths, ['a.txt', 'dir/b c.txt']);
  assert.equal(read({ paths: ['a.txt'] }).paths_cut, undefined);
  const unsafe = read({ paths: ['a.txt', '/etc/passwd', '../up', 'C:/x', '\\\\host\\share', 'a//b', '', 7, 'x'.repeat(1025), 'n\0ul'] });
  assert.deepEqual([unsafe.paths, unsafe.paths_cut], [['a.txt'], true]);
  const long = read({ paths: Array.from({ length: 501 }, (_, at) => `f${at}`) });
  assert.deepEqual([long.paths.length, long.paths_cut], [500, true]);
  assert.equal(read({ paths: long.paths, paths_cut: true }).paths_cut, true, 'stays cut on the next read');
  assert.equal(normalizeHelperWriteState({ outcome: 'kept', files: 1, paths: ['a.txt'] }).paths, undefined, 'only a merge wrote');
});
